import { z } from "zod";
import type { PluginManifest } from "@assistant/plugin-sdk";
import { PluginError } from "./errors.js";

export const HOST_VERSION = "0.1.0";
export const PLUGIN_API_VERSION = 1;

const PERMISSIONS = [
  "store",
  "secrets",
  "network",
  "schedule",
  "routes",
  "events",
  "actions",
  "connectors",
  "channels",
  "tools",
  "extraction",
  "watch",
  "notify",
  "ui-panel",
  "flows",
  "assistant",
  "ingest",
] as const;

const ConfigPropertySchema = z.object({
  type: z.enum(["string", "number", "boolean", "array", "object"]),
  title: z.string().max(80).optional(),
  description: z.string().max(300).optional(),
  default: z.unknown().optional(),
  enum: z.array(z.unknown()).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  items: z
    .object({ type: z.enum(["string", "number", "boolean"]) })
    .optional(),
});

const ConfigSchema = z.object({
  type: z.literal("object"),
  properties: z.record(ConfigPropertySchema).optional(),
  required: z.array(z.string()).optional(),
});

const SecretSchema = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, "secrets.key 必须是大写下划线标识"),
  label: z.string().max(80).optional(),
  description: z.string().max(300).optional(),
});

export const PluginManifestSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/, "插件 id 必须是小写字母/数字/下划线（≤32 字符）"),
  name: z.string().trim().min(1).max(80),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, "version 需为 x.y.z（可带预发布后缀）"),
  apiVersion: z.number().int(),
  engines: z.object({ assistant: z.string().max(40).optional() }).optional(),
  description: z.string().max(500).optional(),
  entry: z.string().min(1).max(200).optional(),
  permissions: z.array(z.enum(PERMISSIONS)).optional(),
  config: ConfigSchema.optional(),
  secrets: z.array(SecretSchema).max(32).optional(),
  contributes: z
    .object({
      actions: z.array(z.string()).optional(),
      connectors: z.array(z.string()).optional(),
      channels: z.array(z.string()).optional(),
      flowTemplates: z.array(z.string()).optional(),
      uiPanels: z
        .array(
          z.object({
            id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
            title: z.string().min(1).max(80),
            entry: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** 极简 semver 范围判断：支持 >= > <= < = 精确 与 ^ ~（按下界处理）。 */
export function satisfiesRange(range: string, version: string): boolean {
  const v = parseSemver(version);
  if (!v) return false;
  const parts = range
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part === "*") continue;
    const m = /^(>=|<=|>|<|=|\^|~)?\s*(\d+\.\d+\.\d+.*)$/.exec(part);
    if (!m) return false;
    const target = parseSemver(m[2]);
    if (!target) return false;
    const op = m[1] ?? "=";
    const c = cmpSemver(v, target);
    if (op === ">=" || op === "^" || op === "~") {
      if (c < 0) return false;
    } else if (op === ">") {
      if (c <= 0) return false;
    } else if (op === "<=") {
      if (c > 0) return false;
    } else if (op === "<") {
      if (c >= 0) return false;
    } else if (c !== 0) {
      return false;
    }
  }
  return true;
}

/** 校验 manifest 结构、apiVersion 与引擎兼容性。 */
export function validateManifest(raw: unknown, hostVersion = HOST_VERSION): PluginManifest {
  const parsed = PluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new PluginError(
      `manifest 无效${issue?.path?.length ? `（${issue.path.join(".")}）` : ""}：${issue?.message ?? "未知错误"}`,
    );
  }
  const manifest = parsed.data as PluginManifest;
  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    throw new PluginError(
      `插件 apiVersion=${manifest.apiVersion} 不兼容（宿主支持 ${PLUGIN_API_VERSION}）`,
    );
  }
  const range = manifest.engines?.assistant;
  if (range && !satisfiesRange(range, hostVersion)) {
    throw new PluginError(
      `插件要求 assistant ${range}，当前宿主版本 ${hostVersion} 不满足`,
    );
  }
  // manifest 自报的贡献项命名约束（真正的运行时校验在注册时做）
  if (manifest.entry) {
    const e = manifest.entry.replace(/\\/g, "/");
    if (e.startsWith("/") || e.includes("..") || /^[A-Za-z]:/.test(e)) {
      throw new PluginError("manifest.entry 必须是插件目录内的相对路径");
    }
  }
  const secretKeys = new Set<string>();
  for (const s of manifest.secrets ?? []) {
    if (secretKeys.has(s.key)) throw new PluginError(`manifest.secrets 重复：${s.key}`);
    secretKeys.add(s.key);
  }
  const sections = new Set<string>();
  for (const action of manifest.contributes?.actions ?? []) {
    if (!action.startsWith(`${manifest.id}.`)) {
      throw new PluginError(`manifest.contributes.actions 必须以 "${manifest.id}." 开头：${action}`);
    }
  }
  for (const panel of manifest.contributes?.uiPanels ?? []) {
    if (sections.has(panel.id)) throw new PluginError(`manifest.contributes.uiPanels 重复：${panel.id}`);
    sections.add(panel.id);
  }
  return manifest;
}
