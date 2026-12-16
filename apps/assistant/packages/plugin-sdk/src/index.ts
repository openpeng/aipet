/**
 * @assistant/plugin-sdk —— 插件作者契约（类型 + 纯声明辅助，无运行时依赖）。
 *
 * 插件入口（manifest.entry，如 dist/index.mjs）导出：
 *   export function activate(ctx: PluginContext): void | Promise<void>
 *   export function deactivate?(): void | Promise<void>
 *
 * 所有通过 ctx 注册的能力在插件禁用/卸载时由宿主统一释放（ctx 返回 Disposable）。
 * 插件是受信代码：权限声明用于宿主 API 门控与安装前展示，不是安全沙箱。
 */

export const PLUGIN_API_VERSION = 1;

export type Disposable = () => void | Promise<void>;

export type PluginPermission =
  | "store"
  | "secrets"
  | "network"
  | "schedule"
  | "routes"
  | "events"
  | "actions"
  | "connectors"
  | "channels"
  | "tools"
  | "extraction"
  | "watch"
  | "notify"
  | "ui-panel"
  | "flows"
  | "assistant"
  | "ingest";

export interface PluginConfigPropertySchema {
  type: "string" | "number" | "boolean" | "array" | "object";
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  /** array 的元素类型（用于简单校验） */
  items?: { type: "string" | "number" | "boolean" };
}

export interface PluginConfigSchema {
  type: "object";
  properties?: Record<string, PluginConfigPropertySchema>;
  required?: string[];
}

export interface PluginSecretSchema {
  key: string;
  label?: string;
  description?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  engines?: { assistant?: string };
  description?: string;
  /** 相对插件根目录的 ESM 入口；纯声明式插件可省略 */
  entry?: string;
  permissions?: PluginPermission[];
  config?: PluginConfigSchema;
  secrets?: PluginSecretSchema[];
  contributes?: {
    actions?: string[];
    connectors?: string[];
    channels?: string[];
    flowTemplates?: string[];
    uiPanels?: Array<{ id: string; title: string; entry?: string }>;
  };
}

export interface PluginModule {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

/** 纯类型辅助：让插件出入口获得上下文类型推断。 */
export function definePlugin(plugin: PluginModule): PluginModule {
  return plugin;
}

// ---------- 事件 ----------

export interface PluginEvent {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  occurredAt?: string;
  summary?: string;
  origin?: string;
  recordId?: string | null;
}

export interface PluginEventInput {
  type: string;
  payload?: Record<string, unknown>;
  summary?: string;
  occurredAt?: string;
  origin?: string;
  dedupeKey?: string;
  /** 可选：事件内容哈希去重窗口（毫秒），用于轮询源跨轮次去重。 */
  dedupeWindowMs?: number;
}

export interface PluginEventHandleResult {
  accepted?: boolean;
  reason?: string;
  job?: unknown;
  [key: string]: unknown;
}

export type PluginEventHandler = (
  event: PluginEvent,
) => void | PluginEventHandleResult | Promise<void | PluginEventHandleResult>;

/** `ctx.events.emit` 的返回：事件总线去重与各处理器结果（如流程动作的 job）。 */
export interface PluginEventResult {
  recordId: string | null;
  deduplicated: boolean;
  handled: Array<{
    accepted: boolean;
    reason?: string;
    job?: unknown;
    [key: string]: unknown;
  }>;
}

// ---------- 动作 / 工具 ----------

export interface PluginActionContext {
  event: PluginEvent;
  guard: Record<string, unknown>;
  output: Record<string, unknown>;
  runId?: string | null;
}

export interface PluginActionResult {
  ok: boolean;
  output?: Record<string, unknown>;
  error?: string;
}

export type PluginActionHandler = (
  params: Record<string, unknown>,
  ctx: PluginActionContext,
) => PluginActionResult | Promise<PluginActionResult>;

export interface PluginAgentTool {
  name: string;
  label: string;
  description: string;
  /** TypeBox schema（由宿主转交 Pi Agent）。 */
  parameters: unknown;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
    isError?: boolean;
  }>;
}

// ---------- HTTP 路由 ----------

/** Hono Context 的最小结构（宿主传入真实 Hono Context）。 */
export interface PluginHttpContext {
  req: {
    method: string;
    path: string;
    param(name: string): string;
    query(name?: string): string | undefined;
    header(name?: string): string | undefined;
    json<T = unknown>(): Promise<T>;
    text(): Promise<string>;
  };
  json(data: unknown, status?: number): Response;
  text(data: string, status?: number): Response;
  html(data: string, status?: number): Response;
  body(data: BodyInit | null, status?: number): Response;
}

export type PluginRouteHandler = (
  c: PluginHttpContext,
) => Response | Promise<Response>;

// ---------- 连接器 / 通道（沿用宿主契约的最小结构） ----------

export interface PluginNormalizedEvent {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  occurredAt?: string;
  summary?: string;
  origin?: string;
}

export interface PluginConnector {
  readonly id: string;
  readonly capabilities: { read?: boolean; write?: boolean; poll?: boolean };
  normalize?(raw: unknown, ctx: Record<string, unknown>): PluginNormalizedEvent | null;
  normalizeText?(text: string, ctx: Record<string, unknown>): PluginNormalizedEvent | null;
  poll?(ctx: Record<string, unknown>): Promise<PluginNormalizedEvent[]>;
  execute?(
    action: { type: string; params: Record<string, unknown> },
    ctx: Record<string, unknown>,
  ): Promise<PluginActionResult>;
}

export interface PluginChannelStatus {
  configured: boolean;
  state: string;
  lastError: string | null;
  receivedCount: number;
  lastMessageAt: string | null;
}

export interface PluginChannel {
  readonly id: string;
  readonly direction: "in" | "out" | "both";
  readonly replacesSystemToast?: boolean;
  isConfigured(): boolean;
  getStatus(): PluginChannelStatus;
  start(): void;
  stop(): void;
  send?(target: string, content: string): Promise<boolean | void>;
  emitMessage?(message: Record<string, unknown>): Promise<void>;
}

// ---------- 抽取扩展 ----------

export interface PluginExtractionContext {
  record: PluginRecord;
}

export interface PluginExtractionRegistration {
  pluginId: string;
  section: string;
  /** 合并进同一次 L1 抽取调用的 zod schema（宿主侧以 z.ZodTypeAny 接收） */
  schema: unknown;
  apply(value: unknown, ctx: PluginExtractionContext): void | Promise<void>;
  /** 拼进 L1 提示词的补充说明（可选） */
  promptHint?: string;
}

// ---------- 存储（宿主内核通用实体的受控子集） ----------

export interface PluginRecord {
  id: string;
  content: string;
  contentHash: string;
  source: string;
  sourceMeta: Record<string, unknown>;
  summary: string | null;
  tags: string[];
  recordType: string;
  processingStatus: string;
  errorMessage: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface PluginFocus {
  id: string;
  title: string;
  focusType: string;
  lifecycle: string;
  priority: string;
  stopCondition: string | null;
  status: string;
  currentSummary: string | null;
  dueAt: string | null;
  dueText: string | null;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface PluginStoreApi {
  createRecord(input: {
    content: string;
    source?: string;
    sourceMeta?: Record<string, unknown>;
    occurredAt?: string;
    recordType?: string;
  }): PluginRecord;
  getRecordById(id: string): PluginRecord | null;
  findRecentByContentHash(contentHash: string, sinceIso: string): PluginRecord | null;
  listRecords(opts?: { limit?: number; date?: string }): PluginRecord[];
  searchRecords(opts: {
    query?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
  }): PluginRecord[];
  createFocus(input: Record<string, unknown>): PluginFocus;
  getFocusById(id: string): PluginFocus | null;
  listFocuses(opts?: { status?: string; includeDetails?: boolean }): PluginFocus[];
  updateFocus(id: string, patch: Record<string, unknown>): PluginFocus | null;
  createCalendarEvent(input: Record<string, unknown>): { id: string };
  listCalendarEvents(fromDate: string, toDate: string): Array<Record<string, unknown>>;
  createDigest(input: Record<string, unknown>): { id: string };
  listDigests(limit?: number): Array<Record<string, unknown>>;
  listPendingActions(opts?: { status?: string; limit?: number }): Array<Record<string, unknown>>;
  getPendingActionById(id: string): Record<string, unknown> | null;
  updateRecordExtraction(id: string, patch: Record<string, unknown>): PluginRecord | null;
  findFocusByExternal(provider: string, externalId: string): PluginFocus | null;
  upsertExternalLink(input: {
    focusId: string;
    provider: string;
    externalId: string;
    externalUrl?: string | null;
    meta?: Record<string, unknown>;
  }): { id: string };
  applyFocusEvent(input: {
    focusId: string;
    recordId?: string | null;
    eventSummary: string;
    newSummary?: string | null;
    newStatus?: string;
    metricDelta?: number;
    dueAt?: string;
    dueText?: string;
  }): { id: string } | null;
  listFlowRuns(opts?: { status?: string; limit?: number }): Array<Record<string, unknown>>;
  createWatchJob(input: {
    name: string;
    check: Record<string, unknown>;
    intervalSeconds?: number;
    timeoutSeconds?: number;
    startInMinutes?: number;
  }): { id: string; status: string };
}

/** 插件贡献的流程模板（结构与内核 FlowTemplate 兼容，注册时由宿主校验）。 */
export interface PluginFlowTemplate {
  id: string;
  name: string;
  description?: string;
  category?: string;
  variables?: Array<{
    key: string;
    label?: string;
    type?: "string" | "list";
    default?: string | string[];
  }>;
  flow: Record<string, unknown>;
}

// ---------- 宿主上下文 ----------

export interface PluginContext {
  readonly id: string;
  /** 该插件独占的数据目录：<data>/plugin-data/<id> */
  readonly dataDir: string;
  /** 已应用默认值并校验过的插件配置（只读快照） */
  readonly config: Readonly<Record<string, unknown>>;
  log(level: "info" | "warn" | "error", message: string, meta?: unknown): void;

  /** 宿主内核通用实体的受控读写（不暴露核心 db 句柄）。 */
  store: PluginStoreApi;

  events: {
    on(type: string | "*", handler: PluginEventHandler): Disposable;
    emit(event: PluginEventInput): Promise<PluginEventResult>;
  };

  connectors: { register(connector: PluginConnector): Disposable };
  channels: { register(channel: PluginChannel): Disposable };
  actions: {
    register(type: string, handler: PluginActionHandler): Disposable;
    /** 将本插件 provider 加入外部动作自动执行白名单（仍需流程护栏非空；随插件停用撤销）。 */
    allowAutoApprove(): Disposable;
  };
  tools: { register(tool: PluginAgentTool): Disposable };
  routes: {
    register(method: string, path: string, handler: PluginRouteHandler): Disposable;
  };
  schedules: {
    register(
      id: string,
      spec: { everyMs?: number; at?: string },
      run: () => void | Promise<unknown>,
    ): Disposable;
  };
  extraction: {
    register(
      section: string,
      schema: unknown,
      apply: (value: unknown, ctx: PluginExtractionContext) => void | Promise<void>,
      opts?: { promptHint?: string },
    ): Disposable;
  };
  watch: {
    registerProbe(kind: string, handler: (check: Record<string, unknown>) => Promise<{
      ok: boolean;
      failed?: boolean;
      detail?: string;
    }>): Disposable;
  };
  notifications: {
    send(title: string, body: string): Promise<boolean>;
  };
  secrets: { get(key: string): string | null };
  ui: {
    registerPanel(panel: { id: string; title: string; entry?: string }): Disposable;
  };
  flows: {
    /** 注册流程模板（出现在工作台「流程模板」库，用户可按变量套用）。 */
    registerTemplate(template: PluginFlowTemplate): Disposable;
  };
  assistant: {
    chat(input: {
      message: string;
      focusId?: string;
      saveAsDigest?: boolean;
      digestTitle?: string;
    }): Promise<{ reply: string; sourceRecordIds?: string[] }>;
  };
  ingest: {
    processRecord(recordId: string): Promise<{
      updatedFocusId: string | null;
      createdFocusId: string | null;
      calendarEventId: string | null;
      l0MatchedFocusIds: string[];
      mode: string;
    }>;
    enqueueBatch(recordId: string): Promise<{
      l0MatchedFocusIds: string[];
      skippedLlm: boolean;
    }>;
    flushBatch(): Promise<{ processed: number; failed: number }>;
  };
  /** 网络出口（受信插件约定走它，便于后续在 worker 隔离中做域白名单）。 */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** 收集多个 disposer，按逆序释放（插件作者可用）。 */
export function createDisposableBag(): {
  add(d: Disposable): void;
  dispose(): Promise<void>;
} {
  const items: Disposable[] = [];
  return {
    add(d: Disposable) {
      items.push(d);
    },
    async dispose() {
      for (const d of items.reverse()) {
        try {
          await d();
        } catch {
          // best-effort
        }
      }
      items.length = 0;
    },
  };
}
