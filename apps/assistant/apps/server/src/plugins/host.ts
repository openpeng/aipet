import fs from "node:fs";
import path from "node:path";
import { unzipSync } from "fflate";
import { z } from "zod";
import type {
  Disposable,
  PluginAgentTool,
  PluginChannel,
  PluginConfigSchema,
  PluginConnector,
  PluginContext,
  PluginEvent,
  PluginEventInput,
  PluginExtractionRegistration,
  PluginFlowTemplate,
  PluginHttpContext,
  PluginManifest,
  PluginModule,
  PluginPermission,
  PluginRouteHandler,
} from "@assistant/plugin-sdk";
import type { FlowTemplate } from "@aibotnote/shared";
import { registerRecordSource, unregisterRecordSource } from "@aibotnote/shared";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ActionHandler } from "../actions/action-registry.js";
import type { ForegroundAssistant } from "../agent/assistant.js";
import type { Channel } from "../channels/types.js";
import type { Connector, NormalizedEvent } from "../connectors/types.js";
import type { Store, InstalledPluginItem } from "../db/repositories.js";
import type { ExtensionLayer } from "../extensions.js";
import type { BatchIngestQueue } from "../ingest/batch-queue.js";
import type { ExtractionExtension, IngestPipeline } from "../ingest/ingest-pipeline.js";
import type { ReminderService } from "../notify/reminder-service.js";
import { validateTemplate } from "../flow/flow-templates.js";
import { registerProbe, type ProbeHandler } from "../watch/probes.js";
import {
  applySecretPatch,
  readJsonObject,
  readStringRecord,
  resolveConfig,
  writeJsonPrivate,
} from "./config.js";
import { PluginError } from "./errors.js";
import { HOST_VERSION, validateManifest } from "./manifest.js";

const MAX_PLUGIN_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const RESERVED_TOOL_NAMES = new Set(["run_action", "search_records", "list_focuses"]);
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export type PluginStatus = "not_installed" | "disabled" | "running" | "error";

export interface PluginDescriptor {
  id: string;
  name: string;
  version: string;
  description: string;
  apiVersion: number;
  installed: boolean;
  enabled: boolean;
  installedVersion: string | null;
  source: string | null;
  status: PluginStatus;
  lastError: string | null;
  permissions: PluginPermission[];
  configSchema: PluginConfigSchema | null;
  config: Record<string, unknown>;
  secrets: Array<{ key: string; label?: string; description?: string; configured: boolean }>;
  panels: Array<{ id: string; title: string; entry?: string; from: "manifest" | "runtime" }>;
  contributes: NonNullable<PluginManifest["contributes"]>;
  catalogAvailable: boolean;
}

interface LoadedPlugin {
  id: string;
  manifest: PluginManifest;
  dir: string;
  /** 本次激活的代码运行副本目录（plugin-data/<id>/runtime/<stamp>/） */
  runtimeDir: string;
  dataDir: string;
  logFile: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  module?: PluginModule;
  disposables: Disposable[];
  routes: Array<{ method: string; path: string; handler: PluginRouteHandler }>;
  schedules: Map<string, Disposable>;
  panels: Array<{ id: string; title: string; entry?: string }>;
}

export interface PluginHostOptions {
  store: Store;
  extension: ExtensionLayer;
  assistant: ForegroundAssistant;
  reminder?: ReminderService | null;
  /** 供插件桥接的摄取管线 / 批量队列（缺省时对应 ctx 调用返回不可用错误）。 */
  ingest?: IngestPipeline | null;
  batchQueue?: BatchIngestQueue | null;
  dataDir?: string;
  pluginsDir?: string;
  pluginDataDir?: string;
  catalogDir?: string;
  hostVersion?: string;
}

function normalizeRoutePath(raw: string): string {
  const noQuery = raw.split("?")[0].trim().replace(/\\/g, "/");
  if (!noQuery.startsWith("/")) throw new PluginError(`路由路径必须以 / 开头：${raw}`);
  if (noQuery.includes("..")) throw new PluginError(`路由路径非法：${raw}`);
  const trimmed = noQuery.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** 匹配插件路由路径模板（支持 `:param` 段）；不匹配返回 null。 */
function matchRoutePath(pattern: string, actual: string): Record<string, string> | null {
  const pSegs = pattern.split("/").filter(Boolean);
  const aSegs = actual.split("/").filter(Boolean);
  if (pSegs.length !== aSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pSegs.length; i += 1) {
    const p = pSegs[i];
    const a = aSegs[i];
    if (p.startsWith(":")) {
      if (!a) return null;
      try {
        params[p.slice(1)] = decodeURIComponent(a);
      } catch {
        return null;
      }
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}

function normalizeZipName(raw: string): string {
  let name = raw.replace(/\\/g, "/");
  if (name.includes("\0")) throw new PluginError("压缩包包含非法文件名");
  while (name.startsWith("./")) name = name.slice(2);
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.includes(":")) {
    throw new PluginError(`压缩包包含绝对路径/非法路径：${raw}`);
  }
  const segments = name.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "..")) {
    throw new PluginError(`压缩包包含路径穿越：${raw}`);
  }
  return segments.join("/");
}

function readManifestFile(dir: string): PluginManifest {
  const file = path.join(dir, "manifest.json");
  if (!fs.existsSync(file)) throw new PluginError("插件缺少 manifest.json");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new PluginError("manifest.json 不是合法 JSON");
  }
  return validateManifest(raw);
}

/** 读取目录为内存文件表（用于本地内置插件目录安装）。 */
function readDirectoryFiles(dir: string, prefix = "", acc: Record<string, Uint8Array> = {}): Record<string, Uint8Array> {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      readDirectoryFiles(full, rel, acc);
    } else if (st.isFile()) {
      acc[rel] = new Uint8Array(fs.readFileSync(full));
    }
  }
  return acc;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 加载插件入口模块。
 * Node >= 24 支持 require() 同步加载 ESM（插件入口为 esbuild 单文件、无顶层 await）。
 * 走 process.getBuiltinModule("node:module") 的原生 require 可绕开打包器/Vitest
 * 对动态 import() 的改写（Windows 下 file:// 路径会被错误解析）。
 * 注意：Node 对已加载 ESM 有模块缓存，升级已启用插件代码后需重启助理进程生效。
 */
function loadPluginModule(entryPath: string): PluginModule {
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule;
  if (typeof getBuiltin !== "function") {
    throw new PluginError("当前 Node 版本不支持加载插件（需要 Node >= 24）", 500);
  }
  const nodeModule = getBuiltin.call(process, "node:module") as typeof import("node:module");
  const req = nodeModule.createRequire(entryPath);
  const mod = req(entryPath) as Partial<PluginModule> & { default?: PluginModule };
  const resolved: Partial<PluginModule> =
    typeof mod.activate === "function" ? mod : (mod.default ?? mod);
  return resolved as PluginModule;
}

export class PluginHost {
  private readonly store: Store;
  private readonly pluginsDir: string;
  private readonly pluginDataDir: string;
  private readonly catalogDir: string;
  private readonly hostVersion: string;
  private readonly loaded = new Map<string, LoadedPlugin>();
  private readonly errors = new Map<string, string>();
  private readonly manifests = new Map<string, PluginManifest>();
  private extractionExtensions: ExtractionExtension[] = [];
  private readonly flowTemplates: Array<{ pluginId: string; template: FlowTemplate }> = [];
  private eventSeq = 0;

  constructor(private readonly opts: PluginHostOptions) {
    this.store = opts.store;
    const dataDir = opts.dataDir ?? path.resolve(process.cwd(), "data");
    this.pluginsDir = opts.pluginsDir ?? path.join(dataDir, "plugins");
    this.pluginDataDir = opts.pluginDataDir ?? path.join(dataDir, "plugin-data");
    this.catalogDir = opts.catalogDir ?? path.resolve(process.cwd(), "plugins-examples");
    this.hostVersion = opts.hostVersion ?? HOST_VERSION;
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    fs.mkdirSync(this.pluginDataDir, { recursive: true });
  }

  /** 启动时加载 DB 中已启用的插件；单个失败不影响其他插件与内核。 */
  async init(): Promise<void> {
    for (const row of this.store.listInstalledPlugins()) {
      try {
        const manifest = readManifestFile(this.pluginDir(row.id));
        this.manifests.set(row.id, manifest);
      } catch (err) {
        this.errors.set(row.id, errorMessage(err));
      }
      if (!row.enabled) continue;
      try {
        await this.activateInternal(row.id);
        this.errors.delete(row.id);
        this.store.setPluginEnabled(row.id, true, null);
      } catch (err) {
        const msg = errorMessage(err);
        this.errors.set(row.id, msg);
        this.store.setPluginEnabled(row.id, true, msg);
      }
    }
  }

  /** 停掉全部运行中的插件（进程退出/测试清理），不改 DB enabled 状态。 */
  async deactivateAll(): Promise<void> {
    for (const id of Array.from(this.loaded.keys())) {
      await this.disposeLoaded(id);
    }
  }

  getExtractionExtensions(): ExtractionExtension[] {
    return this.extractionExtensions;
  }

  /** 已启用插件注册的流程模板（工作台模板库/套用接口会合并）。 */
  getFlowTemplates(): FlowTemplate[] {
    return this.flowTemplates.map((f) => f.template);
  }

  /** 运行时计数（诊断/测试用：确认禁用后无路由/定时/插件残留）。 */
  runtimeStats(): {
    loadedPlugins: number;
    routes: number;
    schedules: number;
    extractionExtensions: number;
    eventHandlers: number;
    flowTemplates: number;
  } {
    let routes = 0;
    let schedules = 0;
    for (const l of this.loaded.values()) {
      routes += l.routes.length;
      schedules += l.schedules.size;
    }
    return {
      loadedPlugins: this.loaded.size,
      routes,
      schedules,
      extractionExtensions: this.extractionExtensions.length,
      eventHandlers: this.opts.extension.eventBus.handlerCount(),
      flowTemplates: this.flowTemplates.length,
    };
  }

  private pluginDir(id: string): string {
    return path.join(this.pluginsDir, id);
  }

  private dataDirOf(id: string): string {
    return path.join(this.pluginDataDir, id);
  }

  private configFile(id: string): string {
    return path.join(this.dataDirOf(id), "config.json");
  }

  private secretsFile(id: string): string {
    return path.join(this.dataDirOf(id), "secrets.json");
  }

  private catalogPluginDir(id: string): string {
    return path.join(this.catalogDir, id);
  }

  private readManifestFor(id: string): PluginManifest | null {
    const cached = this.manifests.get(id);
    if (cached) return cached;
    const installedDir = this.pluginDir(id);
    try {
      if (fs.existsSync(path.join(installedDir, "manifest.json"))) {
        const m = readManifestFile(installedDir);
        this.manifests.set(id, m);
        return m;
      }
    } catch {
      // ignore; try catalog
    }
    const catDir = this.catalogPluginDir(id);
    try {
      if (fs.existsSync(path.join(catDir, "manifest.json"))) {
        const m = readManifestFile(catDir);
        return m;
      }
    } catch {
      // ignore
    }
    return null;
  }

  private describeOne(id: string): PluginDescriptor {
    const row = this.store.getInstalledPlugin(id);
    const manifest = this.readManifestFor(id);
    const err = this.errors.get(id) ?? row?.lastError ?? null;
    const loaded = this.loaded.get(id);
    let status: PluginStatus;
    if (!row) status = "not_installed";
    else if (loaded) status = "running";
    else if (err) status = "error";
    else status = "disabled";

    let config: Record<string, unknown> = {};
    if (row) {
      const raw = readJsonObject(this.configFile(id));
      try {
        config = manifest ? resolveConfig(manifest.config, raw) : raw;
      } catch {
        config = raw;
      }
    }
    const secretsRaw = row ? readStringRecord(this.secretsFile(id)) : {};
    const secretDecls = manifest?.secrets ?? [];
    const manifestPanels = (manifest?.contributes?.uiPanels ?? []).map((p) => ({
      ...p,
      from: "manifest" as const,
    }));
    const runtimePanels = (loaded?.panels ?? [])
      .filter((p) => !manifestPanels.some((mp) => mp.id === p.id))
      .map((p) => ({ ...p, from: "runtime" as const }));
    const catalogOk =
      fs.existsSync(path.join(this.catalogPluginDir(id), "manifest.json")) &&
      readManifestFileSafe(this.catalogPluginDir(id)) !== null;

    return {
      id,
      name: manifest?.name ?? id,
      version: manifest?.version ?? row?.version ?? "0.0.0",
      description: manifest?.description ?? "",
      apiVersion: manifest?.apiVersion ?? 1,
      installed: Boolean(row),
      enabled: row?.enabled ?? false,
      installedVersion: row?.version ?? null,
      source: row?.source ?? null,
      status,
      lastError: err,
      permissions: manifest?.permissions ?? [],
      configSchema: manifest?.config ?? null,
      config,
      secrets: secretDecls.map((s) => ({
        ...s,
        configured: Boolean(secretsRaw[s.key]),
      })),
      panels: [...manifestPanels, ...runtimePanels],
      contributes: manifest?.contributes ?? {},
      catalogAvailable: catalogOk,
    };
  }

  describe(id: string): PluginDescriptor {
    return this.describeOne(id);
  }

  list(): PluginDescriptor[] {
    const ids = new Set<string>();
    for (const row of this.store.listInstalledPlugins()) ids.add(row.id);
    for (const id of this.catalogIds()) ids.add(id);
    return Array.from(ids)
      .sort()
      .map((id) => this.describeOne(id));
  }

  private catalogIds(): string[] {
    if (!fs.existsSync(this.catalogDir)) return [];
    return fs
      .readdirSync(this.catalogDir)
      .filter((name) => !name.startsWith("."))
      .filter((name) => fs.existsSync(path.join(this.catalogPluginDir(name), "manifest.json")))
      .sort();
  }

  catalog(): PluginDescriptor[] {
    return this.catalogIds().map((id) => this.describeOne(id));
  }

  // ---------- Install / Uninstall ----------

  async installFromBuffer(_filename: string, data: Uint8Array): Promise<PluginDescriptor> {
    if (data.byteLength === 0) throw new PluginError("插件包为空");
    if (data.byteLength > MAX_PLUGIN_BYTES) {
      throw new PluginError(`插件包过大（>${Math.round(MAX_PLUGIN_BYTES / 1024 / 1024)}MB）`);
    }
    let filterError: string | null = null;
    let count = 0;
    let totalBytes = 0;
    let unzipped: Record<string, Uint8Array>;
    try {
      unzipped = unzipSync(data, {
        filter: (file) => {
          if (file.name.endsWith("/")) return false;
          if (filterError) return false;
          try {
            normalizeZipName(file.name);
          } catch (err) {
            filterError = errorMessage(err);
            return false;
          }
          count += 1;
          if (count > MAX_FILES) {
            filterError = `文件数量过多（>${MAX_FILES}）`;
            return false;
          }
          if (file.originalSize > MAX_FILE_BYTES) {
            filterError = `单个文件过大：${file.name}`;
            return false;
          }
          totalBytes += file.originalSize;
          if (totalBytes > MAX_TOTAL_BYTES) {
            filterError = `解压后总大小过大（>${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)}MB）`;
            return false;
          }
          return true;
        },
      });
    } catch (err) {
      throw new PluginError(`插件包解析失败：${errorMessage(err)}`);
    }
    if (filterError) throw new PluginError(filterError);
    return this.installFiles(unzipped, "file");
  }

  async installFromCatalog(id: string): Promise<PluginDescriptor> {
    const dir = this.catalogPluginDir(id);
    if (!fs.existsSync(dir)) throw new PluginError(`内置目录中不存在插件：${id}`, 404);
    const manifest = readManifestFile(dir);
    if (manifest.id !== id) {
      throw new PluginError(`目录 ${id} 与 manifest.id=${manifest.id} 不一致`);
    }
    const files = readDirectoryFiles(dir);
    return this.installFiles(files, "catalog");
  }

  private async installFiles(rawFiles: Record<string, Uint8Array>, source: "file" | "catalog"): Promise<PluginDescriptor> {
    const files: Record<string, Uint8Array> = {};
    let total = 0;
    let count = 0;
    for (const [rawName, bytes] of Object.entries(rawFiles)) {
      if (rawName.endsWith("/")) continue;
      if (rawName.startsWith("__MACOSX/") || rawName.endsWith(".DS_Store") || rawName.endsWith("Thumbs.db")) {
        continue;
      }
      const name = normalizeZipName(rawName);
      if (!name) continue;
      count += 1;
      if (count > MAX_FILES) throw new PluginError(`文件数量过多（>${MAX_FILES}）`);
      if (bytes.byteLength > MAX_FILE_BYTES) throw new PluginError(`单个文件过大：${name}`);
      total += bytes.byteLength;
      if (total > MAX_TOTAL_BYTES) throw new PluginError("解压后总大小过大");
      files[name] = bytes;
    }
    const manifestBytes = files["manifest.json"];
    if (!manifestBytes) throw new PluginError("插件包根目录缺少 manifest.json");
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    } catch {
      throw new PluginError("manifest.json 不是合法 JSON");
    }
    const manifest = validateManifest(rawManifest, this.hostVersion);
    if (manifest.entry) {
      const entry = normalizeZipName(manifest.entry);
      if (!files[entry]) throw new PluginError(`manifest.entry 指向的入口不存在：${manifest.entry}`);
    }

    const id = manifest.id;
    const stagingDir = path.join(this.pluginsDir, `.staging-${id}-${Date.now()}`);
    fs.mkdirSync(stagingDir, { recursive: true });
    try {
      for (const [name, bytes] of Object.entries(files)) {
        const target = path.resolve(stagingDir, name);
        if (!target.startsWith(stagingDir + path.sep)) {
          throw new PluginError(`非法文件路径：${name}`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      }

      const prevEnabled = this.store.getInstalledPlugin(id)?.enabled ?? false;
      if (this.loaded.has(id)) await this.disposeLoaded(id);

      const dest = this.pluginDir(id);
      const backup = `${dest}.prev-${Date.now()}`;
      let movedBackup = false;
      if (fs.existsSync(dest)) {
        fs.renameSync(dest, backup);
        movedBackup = true;
      }
      try {
        fs.renameSync(stagingDir, dest);
        this.manifests.set(id, manifest);
        this.errors.delete(id);
        this.store.upsertInstalledPlugin({
          id,
          version: manifest.version,
          enabled: false,
          source,
          lastError: null,
        });
        if (prevEnabled) {
          try {
            await this.activateInternal(id);
            this.store.setPluginEnabled(id, true, null);
          } catch (err) {
            const msg = errorMessage(err);
            this.errors.set(id, msg);
            this.store.setPluginEnabled(id, false, msg);
          }
        }
        if (movedBackup) fs.rmSync(backup, { recursive: true, force: true });
      } catch (err) {
        if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
        if (movedBackup && fs.existsSync(backup)) fs.renameSync(backup, dest);
        throw err;
      }
      return this.describeOne(id);
    } finally {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  // ---------- Enable / Disable / Config ----------

  async enable(id: string): Promise<PluginDescriptor> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    if (this.loaded.has(id)) return this.describeOne(id);
    try {
      await this.activateInternal(id);
      this.errors.delete(id);
      this.store.setPluginEnabled(id, true, null);
      return this.describeOne(id);
    } catch (err) {
      const msg = errorMessage(err);
      this.errors.set(id, msg);
      this.store.setPluginEnabled(id, false, msg);
      throw new PluginError(msg, 400);
    }
  }

  async disable(id: string): Promise<PluginDescriptor> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    if (this.loaded.has(id)) await this.disposeLoaded(id);
    this.errors.delete(id);
    this.store.setPluginEnabled(id, false, null);
    return this.describeOne(id);
  }

  async reload(id: string): Promise<PluginDescriptor> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    if (!row.enabled && !this.loaded.has(id)) throw new PluginError("插件未启用");
    if (this.loaded.has(id)) await this.disposeLoaded(id);
    try {
      await this.activateInternal(id);
      this.errors.delete(id);
      this.store.setPluginEnabled(id, true, null);
      return this.describeOne(id);
    } catch (err) {
      const msg = errorMessage(err);
      this.errors.set(id, msg);
      this.store.setPluginEnabled(id, false, msg);
      throw new PluginError(msg, 400);
    }
  }

  async updateConfig(
    id: string,
    body: { config?: Record<string, unknown>; secrets?: Record<string, unknown> },
  ): Promise<PluginDescriptor> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    const manifest = this.readManifestFor(id);
    if (!manifest) throw new PluginError("插件 manifest 缺失", 404);
    const dataDir = this.dataDirOf(id);
    fs.mkdirSync(dataDir, { recursive: true });

    const curConfig = readJsonObject(this.configFile(id));
    const mergedInput = { ...curConfig, ...(body.config ?? {}) };
    const resolved = resolveConfig(manifest.config, mergedInput);
    const curSecrets = readStringRecord(this.secretsFile(id));
    const nextSecrets = body.secrets
      ? applySecretPatch(manifest, curSecrets, body.secrets)
      : curSecrets;

    writeJsonPrivate(this.configFile(id), resolved);
    if (body.secrets) writeJsonPrivate(this.secretsFile(id), nextSecrets);

    if (this.loaded.has(id)) {
      await this.disposeLoaded(id);
      try {
        await this.activateInternal(id);
        this.errors.delete(id);
        this.store.setPluginEnabled(id, true, null);
      } catch (err) {
        const msg = errorMessage(err);
        this.errors.set(id, msg);
        this.store.setPluginEnabled(id, false, msg);
        throw new PluginError(`配置已保存，但重新启用失败：${msg}`, 400);
      }
    }
    return this.describeOne(id);
  }

  async uninstall(id: string, deleteData = false): Promise<{ ok: true; id: string; deletedData: boolean }> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    if (this.loaded.has(id)) await this.disposeLoaded(id);
    this.errors.delete(id);
    this.manifests.delete(id);
    const dir = this.pluginDir(id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    if (deleteData) {
      const dataDir = this.dataDirOf(id);
      if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
    }
    this.store.deleteInstalledPlugin(id);
    return { ok: true, id, deletedData: deleteData };
  }

  logs(id: string, tail = 200): string {
    const file = path.join(this.dataDirOf(id), "logs", "plugin.log");
    if (!fs.existsSync(file)) return "";
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const n = Math.min(Math.max(tail, 1), 1000);
    return lines.slice(-n).join("\n");
  }

  // ---------- Runtime ----------

  private async activateInternal(id: string): Promise<void> {
    const row = this.store.getInstalledPlugin(id);
    if (!row) throw new PluginError(`插件未安装：${id}`, 404);
    if (this.loaded.has(id)) return;
    const dir = this.pluginDir(id);
    if (!fs.existsSync(dir)) throw new PluginError(`插件代码目录不存在：${id}`);
    const manifest = readManifestFile(dir);
    if (manifest.id !== id) throw new PluginError(`manifest.id=${manifest.id} 与安装目录 ${id} 不一致`);

    const dataDir = this.dataDirOf(id);
    fs.mkdirSync(dataDir, { recursive: true });
    const config = resolveConfig(manifest.config, readJsonObject(this.configFile(id)));
    const declaredSecrets = new Set((manifest.secrets ?? []).map((s) => s.key));
    const rawSecrets = readStringRecord(this.secretsFile(id));
    const secrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawSecrets)) {
      if (declaredSecrets.has(k)) secrets[k] = v;
    }

    // 每次激活复制一份带时间戳的运行副本并从该路径加载入口：
    // Node 对已加载 ESM 有按绝对路径的模块缓存，固定路径会导致升级/重载后仍执行旧代码；
    // 唯一路径可保证重载/升级后加载的是当前磁盘上的最新代码。
    const runtimeRoot = path.join(dataDir, "runtime");
    if (fs.existsSync(runtimeRoot)) {
      fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
    const runtimeDir = path.join(runtimeRoot, `${Date.now()}`);
    fs.cpSync(dir, runtimeDir, { recursive: true });

    const loaded: LoadedPlugin = {
      id,
      manifest,
      dir,
      runtimeDir,
      dataDir,
      logFile: path.join(dataDir, "logs", "plugin.log"),
      config,
      secrets,
      disposables: [],
      routes: [],
      schedules: new Map(),
      panels: [],
    };

    const ctx = this.createContext(loaded);
    try {
      if (manifest.entry) {
        const entryRel = normalizeZipName(manifest.entry);
        const entryPath = path.resolve(runtimeDir, entryRel);
        if (!entryPath.startsWith(path.resolve(runtimeDir) + path.sep)) {
          throw new PluginError("manifest.entry 路径非法");
        }
        if (!fs.existsSync(entryPath)) {
          throw new PluginError(`插件入口不存在：${manifest.entry}`);
        }
        const mod = loadPluginModule(entryPath);
        if (typeof mod.activate !== "function") {
          throw new PluginError("插件入口必须导出 activate(ctx) 函数");
        }
        loaded.module = mod;
        await mod.activate(ctx);
      }
      this.manifests.set(id, manifest);
      this.loaded.set(id, loaded);
      this.errors.delete(id);
      this.writeLog(loaded, "info", `插件已启用 v${manifest.version}`);
    } catch (err) {
      await this.runDisposables(loaded);
      try {
        fs.rmSync(runtimeDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
      throw err;
    }
  }

  private async disposeLoaded(id: string): Promise<void> {
    const loaded = this.loaded.get(id);
    if (!loaded) return;
    this.loaded.delete(id);
    if (loaded.module?.deactivate) {
      try {
        await loaded.module.deactivate();
      } catch (err) {
        console.warn(`[plugin:${id}] deactivate failed:`, err);
      }
    }
    await this.runDisposables(loaded);
    this.writeLog(loaded, "info", "插件已停用");
    try {
      fs.rmSync(loaded.runtimeDir, { recursive: true, force: true });
      // 运行副本已清空时把空的 runtime 父目录也删掉
      const runtimeRoot = path.dirname(loaded.runtimeDir);
      if (fs.existsSync(runtimeRoot) && fs.readdirSync(runtimeRoot).length === 0) {
        fs.rmdirSync(runtimeRoot);
      }
    } catch {
      // best effort（代码副本，不影响数据目录）
    }
  }

  private writeLog(
    loaded: LoadedPlugin,
    level: "info" | "warn" | "error",
    message: string,
    meta?: unknown,
  ): void {
    const line = `${new Date().toISOString()} [${level}] ${message}${meta === undefined ? "" : ` ${safeJson(meta)}`}\n`;
    try {
      fs.mkdirSync(path.dirname(loaded.logFile), { recursive: true });
      fs.appendFileSync(loaded.logFile, line, "utf8");
    } catch {
      // best effort
    }
    if (level === "error") console.error(`[plugin:${loaded.id}] ${message}`);
  }

  private async runDisposables(loaded: LoadedPlugin): Promise<void> {
    const list = loaded.disposables.splice(0).reverse();
    for (const d of list) {
      try {
        await d();
      } catch (err) {
        console.warn(`[plugin:${loaded.id}] dispose failed:`, err);
      }
    }
    loaded.routes.length = 0;
    loaded.schedules.clear();
    loaded.panels.length = 0;
  }

  /** 分发插件自定义 HTTP 路由（挂载在 /api/plugins/<id>/* 下；路径模板支持 `:param`）。 */
  async dispatchRoute(
    pluginId: string,
    method: string,
    subPath: string,
    c: PluginHttpContext,
  ): Promise<Response> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) {
      throw new PluginError(`插件未启用或不存在：${pluginId}`, 404);
    }
    const want = normalizeRoutePath(subPath || "/");
    const m = method.toUpperCase();
    let route = loaded.routes.find((r) => r.method === m && r.path === want);
    let params: Record<string, string> = {};
    let matchedPattern = route?.path ?? want;
    if (!route) {
      const candidates = loaded.routes.filter((r) => r.method === m && r.path.includes("/:"));
      for (const candidate of candidates) {
        const matched = matchRoutePath(candidate.path, want);
        if (matched) {
          route = candidate;
          params = matched;
          matchedPattern = candidate.path;
          break;
        }
      }
    }
    if (!route) throw new PluginError(`插件 ${pluginId} 未提供路由 ${m} ${matchedPattern}`, 404);

    // 把路径参数注入 c.req.param(name)，其余 Hono Context 方法保持绑定原对象。
    const hasParams = Object.keys(params).length > 0;
    const passedContext = hasParams
      ? (new Proxy(c, {
          get(target, prop, receiver) {
            if (prop === "req") {
              const origReq = target.req;
              return new Proxy(origReq, {
                get(rt, rp) {
                  if (rp === "param") {
                    return (name: string) => params[name] ?? rt.param(name);
                  }
                  const val = Reflect.get(rt, rp);
                  return typeof val === "function" ? val.bind(rt) : val;
                },
              });
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        }) as PluginHttpContext)
      : c;
    const result = await route.handler(passedContext);
    return result;
  }

  private createContext(loaded: LoadedPlugin): PluginContext {
    const perms = loaded.manifest.permissions;
    const requirePerm = (perm: PluginPermission): void => {
      if (Array.isArray(perms) && !perms.includes(perm)) {
        throw new PluginError(`插件 ${loaded.id} 未声明权限：${perm}`, 403);
      }
    };
    const track = (dispose: () => void | Promise<void>): Disposable => {
      let done = false;
      const wrapped: Disposable = async () => {
        if (done) return;
        done = true;
        await dispose();
      };
      loaded.disposables.push(wrapped);
      return wrapped;
    };
    const pluginLog = (level: "info" | "warn" | "error", message: string, meta?: unknown) =>
      this.writeLog(loaded, level, message, meta);

    const eventBus = this.opts.extension.eventBus;
    const actionRegistry = this.opts.extension.actionRegistry;
    const connectorRegistry = this.opts.extension.registry;
    const channelRegistry = this.opts.extension.channelRegistry;
    const assistant = this.opts.assistant;

    const ctx: PluginContext = {
      id: loaded.id,
      dataDir: loaded.dataDir,
      config: Object.freeze({ ...loaded.config }),
      log: pluginLog,
      store: this.store as unknown as PluginContext["store"],

      events: {
        on: (type, handler) => {
          const handlerId = `plugin:${loaded.id}:${this.eventSeq++}`;
          eventBus.registerHandler({
            id: handlerId,
            accepts: (e: NormalizedEvent) => type === "*" || e.type === type,
            handle: async (e) => {
              try {
                const res = await handler(e as unknown as PluginEvent);
                if (res && typeof res === "object") {
                  return { accepted: true, ...(res as Record<string, unknown>) } as {
                    accepted: boolean;
                    reason?: string;
                    job?: unknown;
                    [key: string]: unknown;
                  };
                }
                return { accepted: true };
              } catch (err) {
                pluginLog("error", `事件处理器失败（${e.type}）: ${errorMessage(err)}`);
                return { accepted: false, reason: errorMessage(err) };
              }
            },
          });
          return track(() => {
            eventBus.unregisterHandler(handlerId);
          });
        },
        emit: async (input: PluginEventInput) => {
          if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(input.type)) {
            throw new PluginError(`事件 type 非法：${input.type}`);
          }
          if (!input.type.startsWith(`plugin.${loaded.id}.`)) {
            throw new PluginError(
              `插件事件 type 必须使用 plugin.${loaded.id}.* 命名空间：${input.type}`,
            );
          }
          const result = await eventBus.emit(
            {
              type: input.type,
              source: loaded.id,
              payload: input.payload ?? {},
              summary: input.summary,
              occurredAt: input.occurredAt,
              dedupeKey: input.dedupeKey,
              origin: input.origin ?? loaded.id,
            },
            input.dedupeWindowMs !== undefined
              ? { dedupeWindowMs: input.dedupeWindowMs }
              : undefined,
          );
          return {
            recordId: result.recordId,
            deduplicated: result.deduplicated,
            handled: result.handled as Array<{
              accepted: boolean;
              reason?: string;
              job?: unknown;
              [key: string]: unknown;
            }>,
          };
        },
      },

      connectors: {
        register: (connector) => {
          requirePerm("connectors");
          const conn = connector as unknown as Connector;
          if (connectorRegistry.has(conn.id)) {
            throw new PluginError(`连接器 id 已被占用：${conn.id}`);
          }
          connectorRegistry.register(conn);
          return track(() => {
            connectorRegistry.unregister(conn.id);
          });
        },
      },

      channels: {
        register: (channel) => {
          requirePerm("channels");
          const ch = channel as unknown as Channel;
          if (channelRegistry.get(ch.id)) {
            throw new PluginError(`通道 id 已被占用：${ch.id}`);
          }
          channelRegistry.register(ch);
          // 通道 id 同时可作为记录来源（入站消息落库 source=通道 id）
          try {
            registerRecordSource(ch.id);
          } catch {
            // 已注册或格式不合法时忽略（通道注册本身已校验 id 格式）
          }
          if (ch.isConfigured()) {
            try {
              ch.start();
            } catch (err) {
              pluginLog("error", `通道启动失败（${ch.id}）: ${errorMessage(err)}`);
            }
          }
          return track(() => {
            try {
              ch.stop();
            } catch {
              // ignore
            }
            channelRegistry.unregister(ch.id);
            unregisterRecordSource(ch.id);
          });
        },
      },

      actions: {
        register: (type, handler) => {
          requirePerm("actions");
          const registry = actionRegistry;
          if (!registry) throw new PluginError("动作注册表未启用", 500);
          const provider = type.split(".")[0];
          if (!type.includes(".") || provider !== loaded.id) {
            throw new PluginError(`动作 ${type} 必须以插件 id "${loaded.id}." 开头`);
          }
          if (registry.get(type)) throw new PluginError(`动作已存在：${type}`);
          registry.register(type, handler as unknown as ActionHandler);
          return track(() => {
            registry.unregister(type);
          });
        },
        allowAutoApprove: () => {
          requirePerm("actions");
          const registry = actionRegistry;
          if (!registry) throw new PluginError("动作注册表未启用", 500);
          registry.allowAutoApprove(loaded.id);
          return track(() => {
            registry.revokeAutoApprove(loaded.id);
          });
        },
      },

      tools: {
        register: (tool) => {
          requirePerm("tools");
          if (!/^[a-zA-Z][a-zA-Z0-9_]{1,40}$/.test(tool.name)) {
            throw new PluginError(`工具名非法：${tool.name}`);
          }
          if (RESERVED_TOOL_NAMES.has(tool.name)) {
            throw new PluginError(`工具名与内核保留名冲突：${tool.name}`);
          }
          const t = tool as unknown as AgentTool<any>;
          assistant.registerTool(t);
          return track(() => {
            assistant.unregisterTool(t.name);
          });
        },
      },

      routes: {
        register: (method, rawPath, handler) => {
          requirePerm("routes");
          const m = method.toUpperCase();
          if (!ALLOWED_METHODS.has(m)) throw new PluginError(`不支持的 HTTP 方法：${method}`);
          const p = normalizeRoutePath(rawPath);
          if (loaded.routes.some((r) => r.method === m && r.path === p)) {
            throw new PluginError(`路由重复：${m} ${p}`);
          }
          const entry = { method: m, path: p, handler };
          loaded.routes.push(entry);
          return track(() => {
            const idx = loaded.routes.indexOf(entry);
            if (idx >= 0) loaded.routes.splice(idx, 1);
          });
        },
      },

      schedules: {
        register: (id, spec, run) => {
          requirePerm("schedule");
          if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) {
            throw new PluginError(`定时任务 id 非法：${id}`);
          }
          if (loaded.schedules.has(id)) {
            throw new PluginError(`定时任务 id 重复：${id}`);
          }
          const runSafe = () => {
            void Promise.resolve()
              .then(run)
              .catch((err) => pluginLog("error", `定时任务 ${id} 执行失败: ${errorMessage(err)}`));
          };
          let timer: NodeJS.Timeout | null = null;
          let disposed = false;
          const everyMs = spec.everyMs;
          const at = spec.at?.trim();
          if (typeof everyMs === "number" && everyMs > 0) {
            if (everyMs < 50) throw new PluginError("schedules.everyMs 不能小于 50ms");
            timer = setInterval(runSafe, everyMs);
          } else if (at && /^([01]\d|2[0-3]):[0-5]\d$/.test(at)) {
            const [hh, mm] = at.split(":").map(Number);
            const arm = () => {
              if (disposed) return;
              const now = new Date();
              const next = new Date(now);
              next.setHours(hh, mm, 0, 0);
              if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
              timer = setTimeout(() => {
                runSafe();
                arm();
              }, next.getTime() - now.getTime());
            };
            arm();
          } else {
            throw new PluginError("schedules 需要合法的 everyMs（>=50）或 at（HH:MM）");
          }
          const dispose: Disposable = () => {
            disposed = true;
            if (timer) clearTimeout(timer as unknown as NodeJS.Timeout);
            loaded.schedules.delete(id);
          };
          loaded.schedules.set(id, dispose);
          return track(dispose);
        },
      },

      extraction: {
        register: (section, schema, apply, opts) => {
          requirePerm("extraction");
          if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(section)) {
            throw new PluginError(`extraction section 名称非法：${section}`);
          }
          const zodSchema = schema as z.ZodTypeAny;
          if (!zodSchema || typeof zodSchema.safeParse !== "function") {
            throw new PluginError("extraction.register 的 schema 必须是 Zod schema");
          }
          if (this.extractionExtensions.some((e) => e.section === section)) {
            throw new PluginError(`extraction section 已被占用：${section}`);
          }
          const ext: ExtractionExtension = {
            pluginId: loaded.id,
            section,
            schema: zodSchema,
            apply,
            promptHint: opts?.promptHint,
          };
          this.extractionExtensions.push(ext);
          return track(() => {
            const idx = this.extractionExtensions.indexOf(ext);
            if (idx >= 0) this.extractionExtensions.splice(idx, 1);
          });
        },
      },

      watch: {
        registerProbe: (kind, handler) => {
          requirePerm("watch");
          if (!/^[a-z][a-z0-9_]{0,31}$/.test(kind)) {
            throw new PluginError(`探针类型非法：${kind}`);
          }
          const dispose = registerProbe(kind, handler as unknown as ProbeHandler);
          return track(dispose);
        },
      },

      notifications: {
        send: async (title, body) => {
          requirePerm("notify");
          const reminder = this.opts.reminder;
          if (!reminder) return false;
          await reminder.notify(title, body);
          return true;
        },
      },

      secrets: {
        get: (key) => {
          const declared = (loaded.manifest.secrets ?? []).some((s) => s.key === key);
          if (!declared) return null;
          return loaded.secrets[key] ?? null;
        },
      },

      ui: {
        registerPanel: (panel) => {
          requirePerm("ui-panel");
          if (!/^[a-z][a-z0-9_-]{0,31}$/.test(panel.id)) {
            throw new PluginError(`面板 id 非法：${panel.id}`);
          }
          if (loaded.panels.some((p) => p.id === panel.id)) {
            throw new PluginError(`面板 id 重复：${panel.id}`);
          }
          const entry = { id: panel.id, title: panel.title, entry: panel.entry };
          loaded.panels.push(entry);
          return track(() => {
            const idx = loaded.panels.indexOf(entry);
            if (idx >= 0) loaded.panels.splice(idx, 1);
          });
        },
      },

      flows: {
        registerTemplate: (rawTemplate: PluginFlowTemplate) => {
          requirePerm("flows");
          let template: FlowTemplate;
          try {
            template = validateTemplate(rawTemplate, `plugin ${loaded.id}`);
          } catch (err) {
            throw new PluginError(errorMessage(err));
          }
          if (this.flowTemplates.some((t) => t.template.id === template.id)) {
            throw new PluginError(`流程模板 id 已被占用：${template.id}`);
          }
          const entry = { pluginId: loaded.id, template };
          this.flowTemplates.push(entry);
          return track(() => {
            const idx = this.flowTemplates.indexOf(entry);
            if (idx >= 0) this.flowTemplates.splice(idx, 1);
          });
        },
      },

      assistant: {
        chat: async (input) => {
          requirePerm("assistant");
          const res = await this.opts.assistant.chat(input);
          return { reply: res.reply, sourceRecordIds: res.sourceRecordIds };
        },
      },

      ingest: {
        processRecord: async (recordId) => {
          requirePerm("ingest");
          const ingest = this.opts.ingest;
          if (!ingest) throw new PluginError("摄取管线未启用", 500);
          const outcome = await ingest.processRecord(recordId);
          return {
            updatedFocusId: outcome.updatedFocusId,
            createdFocusId: outcome.createdFocusId,
            calendarEventId: outcome.calendarEventId,
            l0MatchedFocusIds: outcome.l0MatchedFocusIds,
            mode: outcome.mode,
          };
        },
        enqueueBatch: async (recordId) => {
          requirePerm("ingest");
          const batch = this.opts.batchQueue;
          if (!batch) throw new PluginError("批量摄取队列未启用", 500);
          return batch.enqueue(recordId);
        },
        flushBatch: async () => {
          requirePerm("ingest");
          const batch = this.opts.batchQueue;
          if (!batch) throw new PluginError("批量摄取队列未启用", 500);
          return batch.flushNow();
        },
      },

      fetch: (input, init) => {
        requirePerm("network");
        return globalThis.fetch(input, init);
      },
    };

    return ctx;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function readManifestFileSafe(dir: string): PluginManifest | null {
  try {
    return readManifestFile(dir);
  } catch {
    return null;
  }
}

// 引入类型以避免未使用告警（PluginExtractionRegistration 供外部扩展类型引用）
export type { PluginExtractionRegistration };
