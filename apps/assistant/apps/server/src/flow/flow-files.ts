import fs from "node:fs";
import path from "node:path";
import type {
  FlowGuard,
  FlowItem,
  FlowStep,
  FlowTrigger,
} from "@aibotnote/shared";
import type { Store } from "../db/repositories.js";
import { parseYaml, toYaml, YamlError } from "./yaml.js";

/**
 * The version-controlled YAML file that holds the flow definitions.
/* ------------------------------------------------------------------ */
/* Schema validation (import must never accept unknown / wrong shapes) */
/* ------------------------------------------------------------------ */

export interface FlowFile {
  id: string;
  name: string;
  enabled: boolean;
  trigger: FlowTrigger;
  guard: FlowGuard;
  steps: FlowStep[];
}

export class FlowImportError extends Error {}

function fail(msg: string): never {
  throw new FlowImportError(msg);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string" || v.trim() === "") fail(`${where} 必须是非空字符串`);
  return v;
}

function optStr(v: unknown, where: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") fail(`${where} 必须是字符串`);
  return v;
}

function strArray(v: unknown, where: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) fail(`${where} 必须是字符串数组`);
  // Blank entries are dropped (an empty allowlist means "not restricted").
  return v
    .map((item, i) => {
      if (typeof item !== "string") fail(`${where}[${i}] 必须是字符串`);
      return item.trim();
    })
    .filter((item) => item.length > 0);
}

/** Validate one flow definition; throws FlowImportError on any problem. */
export function validateFlow(raw: unknown, where = "flow"): FlowFile {
  if (!isPlainObject(raw)) fail(`${where} 必须是对象`);

  const id = str(raw.id, `${where}.id`);
  const name = str(raw.name, `${where}.name`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    fail(`${where}.enabled 必须是布尔值`);
  }

  if (!isPlainObject(raw.trigger)) fail(`${where}.trigger 必须是对象`);
  const trigger: FlowTrigger = {};
  const tSource = optStr(raw.trigger.source, `${where}.trigger.source`);
  const tType = optStr(raw.trigger.type, `${where}.trigger.type`);
  if (tSource !== undefined) trigger.source = tSource;
  if (tType !== undefined) trigger.type = tType;
  if (raw.trigger.condition !== undefined && raw.trigger.condition !== null) {
    if (!isPlainObject(raw.trigger.condition)) {
      fail(`${where}.trigger.condition 必须是对象`);
    }
    trigger.condition = raw.trigger.condition;
  }

  const guard: FlowGuard = {};
  if (raw.guard !== undefined && raw.guard !== null) {
    if (!isPlainObject(raw.guard)) fail(`${where}.guard 必须是对象`);
    const branchAllow = strArray(raw.guard.branchAllow, `${where}.guard.branchAllow`);
    const authorAllow = strArray(raw.guard.authorAllow, `${where}.guard.authorAllow`);
    const scopeAllow = strArray(raw.guard.scopeAllow, `${where}.guard.scopeAllow`);
    const mode = optStr(raw.guard.mode, `${where}.guard.mode`);
    // Blank entries are dropped: an empty allowlist means "not restricted",
    // not "restricted to the empty string".
    if (branchAllow?.length) guard.branchAllow = branchAllow;
    if (authorAllow?.length) guard.authorAllow = authorAllow;
    if (scopeAllow?.length) guard.scopeAllow = scopeAllow;
    if (mode) {
      if (mode !== "auto" && mode !== "manual") {
        fail(`${where}.guard.mode 只能是 auto 或 manual`);
      }
      guard.mode = mode;
    }
  }

  if (!Array.isArray(raw.steps)) fail(`${where}.steps 必须是数组`);
  const steps: FlowStep[] = raw.steps.map((s, i) => {
    const at = `${where}.steps[${i}]`;
    if (!isPlainObject(s)) fail(`${at} 必须是对象`);
    const step: FlowStep = { action: str(s.action, `${at}.action`) };
    const approval = optStr(s.approval, `${at}.approval`);
    if (approval) {
      if (approval !== "auto" && approval !== "manual") {
        fail(`${at}.approval 只能是 auto 或 manual`);
      }
      step.approval = approval;
    }
    if (s.delayMs !== undefined && s.delayMs !== null) {
      if (typeof s.delayMs !== "number" || s.delayMs < 0) {
        fail(`${at}.delayMs 必须是非负数字`);
      }
      step.delayMs = s.delayMs;
    }
    if (s.params !== undefined && s.params !== null) {
      if (!isPlainObject(s.params)) fail(`${at}.params 必须是对象`);
      step.params = s.params;
    }
    if (s.condition !== undefined && s.condition !== null) {
      if (!isPlainObject(s.condition)) fail(`${at}.condition 必须是对象`);
      step.condition = s.condition;
    }
    return step;
  });

  return {
    id,
    name,
    enabled: raw.enabled !== false,
    trigger,
    guard,
    steps,
  };
}

/* ------------------------------------------------------------------ */
/* Export / import                                                     */
/* ------------------------------------------------------------------ */

/** Serialize stored flows into the YAML snapshot format. */
export function exportFlowsYaml(flows: FlowItem[]): string {
  const payload = {
    version: 1,
    flows: flows.map((f) => ({
      id: f.id,
      name: f.name,
      enabled: f.enabled,
      trigger: f.trigger,
      guard: f.guard,
      steps: f.steps,
    })),
  };
  const header = [
    "# aibotnote 流程定义快照",
    "# 由 GET /api/flows/export 导出，可直接编辑后用 POST /api/flows/import 导入。",
    "",
  ].join("\n");
  return header + toYaml(payload);
}

/**
 * Replace `${ENV_NAME}` placeholders with environment values.
 *
 * Flow definitions live in version control, so they must not hard-code
 * organisation-specific values (author allowlists, workspace ids). Those stay
 * in `.env` and are injected **at use time** — the stored definition keeps
 * the placeholder, so the YAML file stays free of personal/org data.
 */
export function resolveEnvPlaceholders<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === "string") {
    return value.replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (m, name) =>
      env[name] ?? "",
    ) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => resolveEnvPlaceholders(v, env)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveEnvPlaceholders(v, env);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Resolve an allowlist field: expand env placeholders, split comma-separated
 * values and drop empty entries.
 */
export function resolveAllowlist(
  list: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!list || list.length === 0) return [];
  return resolveEnvPlaceholders(list, env)
    .flatMap((item) => String(item).split(/[,，]/))
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parse a YAML snapshot into validated flow definitions.
 *
 * Placeholders are NOT resolved here: the definition keeps its template so
 * the version-controlled file never contains personal or org-specific values.
 */
export function parseFlowsYaml(text: string): FlowFile[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    if (err instanceof YamlError) {
      throw new FlowImportError(`YAML 解析失败：${err.message}`);
    }
    throw err;
  }
  if (!isPlainObject(parsed)) {
    throw new FlowImportError("YAML 顶层必须是一个对象（含 flows 数组）");
  }
  if (!Array.isArray(parsed.flows)) {
    throw new FlowImportError("YAML 缺少 flows 数组");
  }
  const flows = parsed.flows.map((raw, i) => validateFlow(raw, `flows[${i}]`));
  const seen = new Set<string>();
  for (const f of flows) {
    if (seen.has(f.id)) throw new FlowImportError(`流程 id 重复：${f.id}`);
    seen.add(f.id);
  }
  return flows;
}

export interface ImportResult {
  imported: number;
  created: number;
  updated: number;
  ids: string[];
}

/** Import validated flows into the store (upsert by id). */
export function importFlows(store: Store, flows: FlowFile[]): ImportResult {
  const result: ImportResult = {
    imported: 0,
    created: 0,
    updated: 0,
    ids: [],
  };
  for (const flow of flows) {
    const existed = Boolean(store.getFlowById(flow.id));
    store.createFlow({
      id: flow.id,
      name: flow.name,
      enabled: flow.enabled,
      trigger: flow.trigger,
      guard: flow.guard,
      steps: flow.steps,
    });
    result.imported += 1;
    if (existed) result.updated += 1;
    else result.created += 1;
    result.ids.push(flow.id);
  }
  return result;
}

/**
 * The version-controlled YAML file that holds the flow definitions.
 *
 * The file is the SOURCE OF TRUTH for definitions; the `flows` table is the
 * runtime mirror that the dashboard reads and edits. Every definition change
 * is written back to the file, and the file is loaded into the database on
 * startup — so a flow definition can live in git and travel between machines.
 */
export function writeFlowsFile(filePath: string, yamlText: string): string {
  // ":memory:" is the in-memory sentinel used by the test harness — writing
  // to it is a no-op instead of an ENOENT.
  if (!filePath || filePath === ":memory:") return filePath;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, yamlText, "utf8");
  return filePath;
}

/** Read the YAML snapshot, or null when the file does not exist yet. */
export function readFlowsFile(filePath: string): string | null {
  if (!filePath || filePath === ":memory:") return null;
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, "utf8");
}

/**
 * Write the YAML snapshot to the flows file.
 * Called after every definition change so file and database never drift.
 */
export function syncFlowsFile(store: Store, filePath: string): string {
  return writeFlowsFile(filePath, exportFlowsYaml(store.listFlows()));
}

/**
 * Load the YAML file into the database (file wins over the database).
 * Returns how many flows were imported, or 0 when there is no file yet.
 */
export function loadFlowsFile(store: Store, filePath: string): number {
  const text = readFlowsFile(filePath);
  if (!text) return 0;
  const flows = parseFlowsYaml(text);
  importFlows(store, flows);
  return flows.length;
}
