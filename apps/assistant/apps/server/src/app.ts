import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  ChatRequestSchema,
  CreateFocusInputSchema,
  CreateRecordInputSchema,
  KNOWN_RECORD_SOURCES,
  UpdateFocusInputSchema,
  type FocusStatus,
} from "@aibotnote/shared";
import type { ForegroundAssistant } from "./agent/assistant.js";
import { createExtensionApi } from "./api/extension-api.js";
import { buildIcsCalendar } from "./calendar/ics.js";
import {
  ChannelsFileError,
  readChannelsDeclarations,
  validateChannelDeclaration,
  writeChannelsFile,
} from "./channels/channel-files.js";
import { WebhookChannel } from "./channels/webhook-channel.js";
import type { Store } from "./db/repositories.js";
import { createExtensionLayer, type ExtensionLayer } from "./extensions.js";
import { resolveEnvPlaceholders } from "./flow/flow-files.js";
import type { BatchIngestQueue } from "./ingest/batch-queue.js";
import type { IngestPipeline } from "./ingest/ingest-pipeline.js";
import type { PiRouter } from "./llm/pi-client.js";
import type { ReminderService } from "./notify/reminder-service.js";
import type { PetEventBuffer } from "./pet/pet-events.js";
import { PetInputSchema, PetInputService } from "./pet/pet-input.js";
import { mountPluginApi } from "./plugins/api.js";
import type { PluginHost } from "./plugins/host.js";

export interface AppServices {
  store: Store;
  pi: PiRouter;
  ingest: IngestPipeline;
  batchQueue: BatchIngestQueue;
  assistant: ForegroundAssistant;
  reminder?: ReminderService;
  /** Shared extension layer. When omitted, a local one is built from `store`. */
  extension?: ExtensionLayer;
  /** Version-controlled YAML file holding the flow definitions. */
  flowsFile?: string;
  /** Directory holding the reusable flow templates. */
  flowTemplatesDir?: string;
  /** Channel declaration file (channels.yaml), for the dashboard wizard. */
  channelsFile?: string;
  /** Directory holding the built web workspace (static files). */
  webDistDir?: string;
  /** 桌宠事件环（出站通道写、桌宠窗口按游标读）。未注入时该接口返回空。 */
  petEvents?: PetEventBuffer;
  /** Optional override for tests. */
  petInput?: PetInputService;
  /** 插件宿主（未注入时 /api/plugins 走 404，不影响纯内核测试）。 */
  pluginHost?: PluginHost;
}

export function createApp(services: AppServices): Hono {
  const { store, pi, ingest, batchQueue, assistant, reminder } = services;

  const extension =
    services.extension ??
    createExtensionLayer({
      store,
      reminder: reminder ?? null,
    });
  const { eventBus } = extension;

  assistant.setExtension(extension);

  const petInput =
    services.petInput ??
    new PetInputService({
      store,
      ingest,
      assistant,
      eventBus,
      flowEngine: extension.flowEngine,
    });

  const app = new Hono();

  app.use(
    "/api/*",
    cors({
      // 只放行本机来源；工作台同源访问，开发期允许本机 Vite。
      origin: (origin) =>
        /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
          ? origin
          : undefined,
    }),
  );

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: "0.1.0",
      llmConfigured: pi.isConfigured("L1"),
      chatConfigured: pi.isConfigured("L3"),
      sources: Array.from(KNOWN_RECORD_SOURCES).sort(),
    }),
  );

  app.get("/api/dashboard", (c) => {
    const summary = store.getDashboardSummary({
      llmConfigured: pi.isConfigured("L1"),
    });
    return c.json({
      ...summary,
      channels: extension.channelRegistry.listStatus(),
    });
  });

  // ---------- Channels (外部消息通道: 统一入站入口) ----------

  app.get("/api/channels", (c) => {
    return c.json(extension.channelRegistry.listStatus());
  });

  app.get("/api/channels/declared", (c) => {
    if (!services.channelsFile) return c.json({ items: [], file: null });
    return c.json({
      items: readChannelsDeclarations(services.channelsFile),
      file: services.channelsFile,
    });
  });

  /**
   * 接入向导：新增/替换一个声明条目 -> 写回 channels.yaml（占位符保留）
   * + 立即热注册到 ChannelRegistry。只写声明与注册，不做任何外部调用。
   */
  app.post("/api/channels/declared", async (c) => {
    if (!services.channelsFile) {
      return c.json({ error: "未配置 channelsFile" }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: "请求体必须是对象" }, 400);
    }
    try {
      const entry = validateChannelDeclaration(body, "channel");
      // 已注册的非 webhook 通道不能被声明条目顶掉。
      const existing = extension.channelRegistry.get(entry.id);
      if (existing && !(existing instanceof WebhookChannel)) {
        return c.json(
          { error: `channel id 已被占用（非 webhook 通道）：${entry.id}` },
          409,
        );
      }
      const entries = readChannelsDeclarations(services.channelsFile);
      const idx = entries.findIndex((e) => e.id === entry.id);
      if (idx >= 0) entries[idx] = entry;
      else entries.push(entry);
      writeChannelsFile(services.channelsFile, entries);
      // 热注册：占位符此时解析（未解析出密钥 -> isConfigured false，路由 403）。
      const resolved = resolveEnvPlaceholders(entry);
      const channel = new WebhookChannel(
        entry.id,
        {
          secret: resolved.secret,
          verify: resolved.verify,
          mapping: {
            text: resolved.mappingText,
            chat: resolved.mappingChat,
            sender: resolved.mappingSender,
          },
          defaultScope: resolved.defaultScope,
        },
        extension.eventBus,
      );
      if (existing) extension.channelRegistry.unregister(entry.id);
      extension.channelRegistry.register(channel);
      if (channel.isConfigured()) channel.start();
      return c.json({ item: entry, status: channel.getStatus() }, 201);
    } catch (err) {
      if (err instanceof ChannelsFileError) {
        return c.json({ error: err.message }, 400);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  /**
   * Generic webhook 入站入口：任何系统 POST JSON 进入笔记本。
   * 安全护栏：未知 id -> 404；未配置的通道 -> 403；验签失败 -> 401。
   */
  app.post("/api/channels/:id", async (c) => {
    const id = c.req.param("id");
    const channel = extension.channelRegistry.get(id);
    if (!channel) {
      return c.json({ error: `channel 不存在: ${id}` }, 404);
    }
    if (!channel.isConfigured()) {
      return c.json({ error: `channel 未配置: ${id}` }, 403);
    }
    if (!(channel instanceof WebhookChannel)) {
      return c.json(
        { error: `${id} 不是 webhook 通道（长连接/轮询通道走各自入口）` },
        405,
      );
    }
    const rawBody = await c.req.text();
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "请求体必须是 JSON" }, 400);
    }
    if (channel.verifyMode === "hmac") {
      const signature =
        c.req.header("x-signature") ??
        c.req.header("x-hub-signature-256") ??
        null;
      if (!channel.verifySignature(rawBody, signature)) {
        return c.json({ error: "签名校验失败" }, 401);
      }
    } else {
      if (!channel.verifyBodySecret(payload)) {
        return c.json({ error: "签名校验失败" }, 401);
      }
    }
    const message = await channel.handle(payload);
    if (!message) {
      return c.json({ error: "请求体中没有可识别的消息文本" }, 400);
    }
    return c.json({ accepted: true, message }, 202);
  });

  // ---------- Pet Input / Output (桌宠双向触点) ----------

  app.use("/api/pet/*", cors({ origin: "*" }));

  /**
   * 统一桌宠输入信封：note / ask / command / signal。
   * note 先落库后异步抽取，立即返回 202 + requestId / recordId。
   */
  app.post("/api/pet/input", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = PetInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "参数无效" },
        400,
      );
    }
    const result = petInput.accept(parsed.data);
    if (result.status === "failed" && parsed.data.kind === "command") {
      return c.json(result, 400);
    }
    if (parsed.data.kind === "command" && result.status === "failed") {
      return c.json(result, 400);
    }
    return c.json(result, 202);
  });

  /** 轮询输入处理结果（note 抽取 / ask 回复 / command 结果）。 */
  app.get("/api/pet/input/:requestId", (c) => {
    const result = petInput.getResult(c.req.param("requestId"));
    if (!result) return c.json({ error: "requestId 不存在或已过期" }, 404);
    return c.json(result);
  });

  app.get("/api/pet/events", (c) => {
    const buffer = services.petEvents;
    const since = Number(c.req.query("since") ?? "0");
    if (!buffer) return c.json({ ok: true, cursor: 0, events: [] });
    return c.json({
      ok: true,
      ...buffer.since(Number.isFinite(since) ? since : 0),
    });
  });

  // 桌宠只读摘要：今日未完成关注前 5 条、日程数、待确认数与今日整理是否存在。
  app.get("/api/pet/summary", (c) => {
    const today = new Date().toISOString().slice(0, 10);
    const activeFocuses = store
      .listFocuses({ status: "active", includeDetails: false })
      .slice(0, 5)
      .map((f) => ({
        id: f.id,
        title: f.title,
        priority: f.priority,
        dueAt: f.dueAt,
      }));
    const todayCalendarCount = store.listCalendarEvents(today, today).length;
    const pendingConfirmCount = store.listPendingActions({
      status: "pending",
    }).length;
    const todayDigest = store
      .listDigests(20)
      .some((d) => d.periodDate === today);
    const dueSoonCount = activeFocuses.filter((f) => {
      if (!f.dueAt) return false;
      const dueMs = Date.parse(f.dueAt);
      return (
        Number.isFinite(dueMs) &&
        dueMs >= Date.now() &&
        dueMs <= Date.now() + 24 * 3600 * 1000
      );
    }).length;
    return c.json({
      ok: true,
      date: today,
      activeFocuses,
      todayCalendarCount,
      dueSoonCount,
      pendingConfirmCount,
      todayDigest,
    });
  });

  // ---------- Records (记一记) ----------

  app.get("/api/records", (c) => {
    const limit = Number(c.req.query("limit") ?? "50");
    const date = c.req.query("date") || undefined;
    const q = c.req.query("q") || undefined;
    const items = q
      ? store.searchRecords({ query: q, limit })
      : store.listRecords({ limit, date });
    return c.json({ items });
  });

  app.post("/api/records", async (c) => {
    const body = await c.req.json();
    const parsed = CreateRecordInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "参数无效" },
        400,
      );
    }

    // 1. Always persist raw record first so user input is never lost
    const record = store.createRecord(parsed.data);

    // 2. Run structured L0/L1 extraction
    try {
      const outcome = await ingest.processRecord(record.id);
      return c.json(outcome, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const latest = store.getRecordById(record.id);
      return c.json(
        {
          record: latest ?? record,
          error: msg,
          updatedFocusId: null,
          createdFocusId: null,
          calendarEventId: null,
        },
        201,
      );
    }
  });

  app.post("/api/records/:id/retry", async (c) => {
    const id = c.req.param("id");
    try {
      const outcome = await ingest.processRecord(id);
      return c.json(outcome);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  // ---------- Focuses (我的关注) ----------

  app.get("/api/focuses", (c) => {
    const status = (c.req.query("status") ?? "active") as FocusStatus | "all";
    const items = store.listFocuses({ status, includeDetails: true });
    return c.json({ items });
  });

  app.post("/api/focuses", async (c) => {
    const body = await c.req.json();
    const parsed = CreateFocusInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "参数无效" },
        400,
      );
    }
    const created = store.createFocus(parsed.data);
    return c.json({ item: created }, 201);
  });

  app.patch("/api/focuses/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json();
    const parsed = UpdateFocusInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "参数无效" },
        400,
      );
    }
    const updated = store.updateFocus(id, parsed.data);
    if (!updated) return c.json({ error: "关注项不存在" }, 404);
    return c.json({ item: updated });
  });

  app.post("/api/focus-events/:eventId/revert", (c) => {
    const eventId = c.req.param("eventId");
    const reverted = store.revertFocusEvent(eventId);
    if (!reverted) {
      return c.json({ error: "无法撤销该条记录（不存在或已撤销）" }, 400);
    }
    return c.json({ item: reverted });
  });

  // ---------- Calendar Aggregation ----------

  app.get("/api/calendar", (c) => {
    const from =
      c.req.query("from") ||
      new Date(Date.now() - 15 * 86400_000).toISOString().slice(0, 10);
    const to =
      c.req.query("to") ||
      new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);

    const events = store.listCalendarEvents(from, to);
    const focuses = store
      .listFocuses({ status: "all", includeDetails: false })
      .filter(
        (f) =>
          f.dueAt &&
          f.dueAt.slice(0, 10) >= from &&
          f.dueAt.slice(0, 10) <= to,
      );
    const digests = store
      .listDigests(60)
      .filter(
        (d) =>
          d.periodDate && d.periodDate >= from && d.periodDate <= to,
      );

    return c.json({ from, to, events, focuses, digests });
  });

  app.delete("/api/calendar/:id", (c) => {
    const deleted = store.deleteCalendarEvent(c.req.param("id"));
    return c.json({ deleted });
  });

  app.get("/api/calendar.ics", (c) => {
    const from = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 90 * 86400_000).toISOString().slice(0, 10);
    const events = store.listCalendarEvents(from, to);
    const focuses = store.listFocuses({ status: "active", includeDetails: false });
    const ics = buildIcsCalendar({ events, focuses });
    return c.body(ics, 200, {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'attachment; filename="assistant.ics"',
    });
  });

  // ---------- Usage & Reminders ----------

  app.get("/api/usage", (c) => {
    return c.json(store.getUsageSummary());
  });

  app.post("/api/reminders/test", async (c) => {
    if (!reminder) {
      return c.json({ ok: false, error: "提醒服务未初始化" }, 400);
    }
    await reminder.notify(
      "小金助理 提醒测试",
      "桌面通知正常！日程前 15 分钟与高优关注跟进将通过此通道提醒你。",
    );
    return c.json({ ok: true });
  });

  // ---------- Digests & Foreground Chat (理一理) ----------

  app.get("/api/digests", (c) => {
    return c.json({ items: store.listDigests(30) });
  });

  app.post("/api/chat", async (c) => {
    const body = await c.req.json();
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "参数无效" },
        400,
      );
    }
    try {
      const res = await assistant.chat(parsed.data);
      return c.json(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  // ---------- Extension layer (actions / flows / pending actions) ----------

  app.route(
    "/api",
    createExtensionApi({
      store,
      extension,
      flowsFile: services.flowsFile,
      flowTemplatesDir: services.flowTemplatesDir,
      pluginHost: services.pluginHost,
    }),
  );

  // Unknown API route -> JSON 404 (must be declared before static SPA fallback)
  // Plugin manager + plugin custom routes are mounted before the catch-all.
  if (services.pluginHost) {
    mountPluginApi(app, services.pluginHost);
  }
  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // ---------- Static web workspace (built Vite app) ----------

  if (services.webDistDir) {
    const root = services.webDistDir;
    const indexHtml = path.join(root, "index.html");
    if (fs.existsSync(indexHtml)) {
      app.use("*", serveStatic({ root }));
      app.get("*", (c) => c.html(fs.readFileSync(indexHtml, "utf8")));
    }
  }

  return app;
}
