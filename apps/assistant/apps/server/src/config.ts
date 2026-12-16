import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 定位 assistant 根目录：从当前模块目录向上找含 pnpm-workspace.yaml 的目录。
 * - 开发/tsc 形态：apps/assistant/apps/server/src|dist → apps/assistant
 * - esbuild 单文件：apps/assistant/build/server.mjs → apps/assistant
 * - 随包形态：resources/assistant/server.mjs 无 workspace 标记，回落 cwd；
 *   且宿主会显式传入 DATA_DIR / WEB_DIST_DIR / FLOWS_FILE / CHANNELS_FILE。
 */
function findAssistantRoot(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}
const assistantRoot = findAssistantRoot(__dirname);

// .env is dev-only convenience. The desktop host injects the real settings
// (DATA_DIR / LLM_* / PORT) through the process environment.
dotenv.config({ path: path.join(assistantRoot, ".env") });

export interface LlmTierConfig {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface IngestConfig {
  batchWindowMs: number;
  batchMaxSize: number;
}

export interface ReminderConfig {
  enabled: boolean;
  pinnedStaleHours: number;
}

export interface SchedulerConfig {
  everyMinutes: number;
  at: string;
}

export interface LocalNotifyConfig {
  popup: boolean;
}

/**
 * 桌宠出站 Channel：把提醒推给桌宠的本地 Webhook（127.0.0.1:19820/notify），
 * 由桌宠统一完成规则匹配 → 收件箱 → 气泡。
 */
export interface PetDesktopConfig {
  enabled: boolean;
  url: string;
  source: string;
  /** 留空表示交给桌宠按关键词规则匹配动作。 */
  action: string;
  timeoutMs: number;
  suppressToast: boolean;
  /** 可选：工作台地址；非空时推送气泡附带「打开看板」按钮。 */
  webUrl?: string;
  redactSensitive?: boolean;
}

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  /** Version-controlled YAML file holding the flow definitions. */
  flowsFile: string;
  /** Directory holding the reusable flow templates (not auto-activated). */
  flowTemplatesDir: string;
  /** Directory holding the built web workspace (static files), if any. */
  webDistDir: string;
  /** 已安装插件的代码目录（<dataDir>/plugins/<id>/） */
  pluginsDir: string;
  /** 插件的独立数据目录（<dataDir>/plugin-data/<id>/） */
  pluginDataDir: string;
  /** 随内核分发/内置的插件目录（示例插件走 .aibotplugin 目录结构） */
  pluginCatalogDir: string;
  l1: LlmTierConfig;
  l3: LlmTierConfig;
  ingest: IngestConfig;
  reminder: ReminderConfig;
  channelsFile: string;
  scheduler: SchedulerConfig;
  localNotify: LocalNotifyConfig;
  petDesktop: PetDesktopConfig;
}

function readEnv(key: string, fallback = ""): string {
  return (process.env[key] ?? fallback).trim();
}

function resolveFromRoot(raw: string, fallbackRel: string): string {
  const value = raw.trim() || fallbackRel;
  return path.isAbsolute(value) ? value : path.resolve(assistantRoot, value);
}

export function loadConfig(): AppConfig {
  const dataDir = resolveFromRoot(readEnv("DATA_DIR"), "./data");

  const l1: LlmTierConfig = {
    provider: readEnv("LLM_L1_PROVIDER", "openai"),
    model: readEnv("LLM_L1_MODEL", "gpt-4o-mini"),
    baseUrl: readEnv("LLM_L1_BASE_URL", ""),
    apiKey: readEnv("LLM_L1_API_KEY", ""),
  };

  const l3: LlmTierConfig = {
    provider: readEnv("LLM_L3_PROVIDER") || l1.provider,
    model: readEnv("LLM_L3_MODEL") || l1.model,
    baseUrl: readEnv("LLM_L3_BASE_URL") || l1.baseUrl,
    apiKey: readEnv("LLM_L3_API_KEY") || l1.apiKey,
  };

  const ingest: IngestConfig = {
    batchWindowMs: Math.max(
      1000,
      Number(readEnv("INGEST_BATCH_WINDOW_MS", "60000")) || 60000,
    ),
    batchMaxSize: Math.max(
      1,
      Number(readEnv("INGEST_BATCH_MAX_SIZE", "20")) || 20,
    ),
  };

  const reminder: ReminderConfig = {
    enabled: readEnv("REMINDER_ENABLED", "true").toLowerCase() !== "false",
    pinnedStaleHours: Math.max(
      1,
      Number(readEnv("REMINDER_PINNED_STALE_HOURS", "4")) || 4,
    ),
  };

  const scheduler: SchedulerConfig = {
    everyMinutes: Math.max(
      0,
      Number(readEnv("SCHEDULER_EVERY_MINUTES", "0")) || 0,
    ),
    at: readEnv("SCHEDULER_AT", ""),
  };

  const localNotify: LocalNotifyConfig = {
    popup: readEnv("LOCAL_NOTIFY_POPUP", "false").toLowerCase() === "true",
  };

  const petDesktop: PetDesktopConfig = {
    enabled: readEnv("PET_DESKTOP_ENABLED", "true").toLowerCase() !== "false",
    url: readEnv("PET_DESKTOP_URL", "http://127.0.0.1:19820/notify"),
    source: readEnv("PET_DESKTOP_SOURCE", "assistant"),
    action: readEnv("PET_DESKTOP_ACTION"),
    timeoutMs: Math.max(
      300,
      Number(readEnv("PET_DESKTOP_TIMEOUT_MS", "2000")) || 2000,
    ),
    suppressToast:
      readEnv("PET_DESKTOP_SUPPRESS_TOAST", "true").toLowerCase() !== "false",
    webUrl: readEnv("PET_DESKTOP_WEB_URL"),
    redactSensitive:
      readEnv("PET_DESKTOP_REDACT", "true").toLowerCase() !== "false",
  };

  return {
    host: readEnv("HOST", "127.0.0.1"),
    port: Number(readEnv("PORT", "19821")) || 19821,
    dataDir,
    dbPath: path.join(dataDir, "aibotnote.db"),
    flowsFile: resolveFromRoot(readEnv("FLOWS_FILE"), "flows/flows.yaml"),
    flowTemplatesDir: resolveFromRoot(
      readEnv("FLOW_TEMPLATES_DIR"),
      "flows/templates",
    ),
    webDistDir: resolveFromRoot(readEnv("WEB_DIST_DIR"), "../web/dist"),
    pluginsDir: path.join(dataDir, "plugins"),
    pluginDataDir: path.join(dataDir, "plugin-data"),
    pluginCatalogDir: resolveFromRoot(readEnv("PLUGIN_CATALOG_DIR"), "plugins-examples"),
    l1,
    l3,
    ingest,
    reminder,
    channelsFile: resolveFromRoot(
      readEnv("CHANNELS_FILE"),
      "channels/channels.yaml",
    ),
    scheduler,
    localNotify,
    petDesktop,
  };
}
