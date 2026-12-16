import type {
  FlowGuard,
  FocusPriority,
  FocusType,
} from "@aibotnote/shared";
import type { NormalizedEvent } from "../connectors/types.js";
import type { Store } from "../db/repositories.js";
import { resolveAllowlist } from "../flow/flow-files.js";
import type { ReminderService } from "../notify/reminder-service.js";
import type { LocalNotifyChannel } from "../channels/local-notify-channel.js";
import { hasProbeHandler } from "../watch/probes.js";

export interface ActionContext {
  event: NormalizedEvent;
  guard: FlowGuard;
  /** Output accumulated by previous steps. */
  output: Record<string, unknown>;
  /** Flow run id (when executed inside a flow). */
  runId?: string | null;
}

export interface ActionResult {
  ok: boolean;
  output?: Record<string, unknown>;
  error?: string;
}

export type ActionHandler = (
  params: Record<string, unknown>,
  ctx: ActionContext,
) => Promise<ActionResult>;

/**
 * Action prefixes that only touch the LOCAL database.
 * These never write to an external system, so they are grouped under the
 * "core" provider and are exempt from the external-provider allowlist.
 */
const LOCAL_ACTION_PREFIXES = new Set([
  "record",
  "focus",
  "calendar",
  "digest",
  "notify",
  "watch",
]);

export interface ActionRegistryOptions {
  store: Store;
  reminder?: ReminderService | null;
  /** 本地通知出站 Channel（notify.push via:"local" 用）。 */
  localNotify?: LocalNotifyChannel | null;
  /**
   * Providers allowed to execute without human confirmation.
   * Defaults to [] (every external provider requires confirmation unless
   * explicitly opted in / registered by a plugin).
   */
  autoApproveProviders?: string[];
}

/**
 * L4 action layer.
 * Every builtin action is a THIN wrapper over an existing capability
 * (Store / ReminderService). External actions are contributed by plugins.
 */
export class ActionRegistry {
  private readonly handlers = new Map<string, ActionHandler>();
  private readonly autoApproveProviders: Set<string>;

  constructor(private readonly opts: ActionRegistryOptions) {
    this.autoApproveProviders = new Set(opts.autoApproveProviders ?? []);
    this.registerBuiltins();
  }

  register(actionType: string, handler: ActionHandler): void {
    this.handlers.set(actionType, handler);
  }

  /** Remove an action (used when a plugin is disabled/uninstalled). */
  unregister(actionType: string): boolean {
    return this.handlers.delete(actionType);
  }

  /** Allow an external provider to run auto steps (explicit opt-in). */
  allowAutoApprove(provider: string): void {
    this.autoApproveProviders.add(provider);
  }

  /** Revoke an external provider's auto-approval (plugin disable/uninstall cleanup). */
  revokeAutoApprove(provider: string): boolean {
    return this.autoApproveProviders.delete(provider);
  }

  list(): string[] {
    return Array.from(this.handlers.keys()).sort();
  }

  get(actionType: string): ActionHandler | undefined {
    return this.handlers.get(actionType);
  }

  /**
   * Provider part of an action id ("external.deploy" -> "external").
   * Actions that only touch the LOCAL database are grouped under "core".
   */
  static providerOf(actionType: string): string {
    const idx = actionType.indexOf(".");
    if (idx <= 0) return "core";
    const prefix = actionType.slice(0, idx);
    return LOCAL_ACTION_PREFIXES.has(prefix) ? "core" : prefix;
  }

  /**
   * Gate check for an auto-approved action.
   * External providers (writing to a system outside this app) MUST be
   * constrained by a non-empty allowlist (branch / author / scope) and be
   * explicitly opted into auto-approval.
   */
  canAutoExecute(
    actionType: string,
    guard: FlowGuard,
  ): { allowed: boolean; reason?: string } {
    const provider = ActionRegistry.providerOf(actionType);
    const hasAllowlist =
      resolveAllowlist(guard.branchAllow).length > 0 ||
      resolveAllowlist(guard.authorAllow).length > 0 ||
      resolveAllowlist(guard.scopeAllow).length > 0;

    if (provider !== "core" && !hasAllowlist) {
      return {
        allowed: false,
        reason: `安全闸门：外部动作 ${actionType} 声明 auto 执行，但流程未配置护栏（分支白名单 / 作者白名单 / 作用范围）`,
      };
    }
    if (provider !== "core" && !this.autoApproveProviders.has(provider)) {
      return {
        allowed: false,
        reason: `安全闸门：provider ${provider} 不在自动执行白名单中，动作 ${actionType} 需人工确认`,
      };
    }
    return { allowed: true };
  }

  async execute(
    actionType: string,
    params: Record<string, unknown>,
    ctx: ActionContext,
  ): Promise<ActionResult> {
    const handler = this.handlers.get(actionType);
    if (!handler) {
      return { ok: false, error: `未知动作：${actionType}` };
    }
    try {
      return await handler(params, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }

  private registerBuiltins(): void {
    const store = this.opts.store;

    this.register("record.create", async (params, ctx) => {
      // Provenance comes from the event unless explicitly overridden.
      const content = String(params.content ?? ctx.event.summary ?? "").trim();
      if (!content) return { ok: false, error: "record.create 缺少 content" };
      const record = store.createRecord({
        content,
        source: (params.source as never) ?? (ctx.event.source as never) ?? "web",
        recordType: (params.recordType as never) ?? "note",
        sourceMeta:
          (params.sourceMeta as Record<string, unknown>) ?? ctx.event.payload,
      });
      return { ok: true, output: { recordId: record.id } };
    });

    this.register("record.updateExtraction", async (params) => {
      const recordId = String(params.recordId ?? "");
      if (!recordId) return { ok: false, error: "缺少 recordId" };
      const updated = store.updateRecordExtraction(recordId, {
        summary: params.summary as string | undefined,
        tags: params.tags as string[] | undefined,
        recordType: params.recordType as never,
        processingStatus: (params.processingStatus as never) ?? "processed",
        errorMessage: (params.errorMessage as string | null) ?? null,
      });
      if (!updated) return { ok: false, error: "记录不存在" };
      return { ok: true, output: { recordId: updated.id } };
    });

    this.register("focus.create", async (params) => {
      const title = String(params.title ?? "").trim().slice(0, 200);
      if (!title) return { ok: false, error: "focus.create 缺少 title" };
      const focus = store.createFocus({
        title,
        focusType: (params.focusType as FocusType) ?? "todo",
        lifecycle: (params.lifecycle as never) ?? "until_done",
        priority: (params.priority as FocusPriority) ?? "active",
        stopCondition: (params.stopCondition as string | null) ?? null,
        currentSummary: (params.currentSummary as string | null) ?? null,
        dueAt: (params.dueAt as string | null) ?? null,
        dueText: (params.dueText as string | null) ?? null,
        config: (params.config as Record<string, unknown>) ?? {},
      });
      const recordId = String(params.recordId ?? "").trim();
      if (recordId) {
        store.applyFocusEvent({
          focusId: focus.id,
          recordId,
          eventSummary: "由事件创建关注",
          newSummary: (params.currentSummary as string | null) ?? null,
        });
      }
      // NOTE: the output key is `createdFocusId`, NOT `focusId` — a later
      // step's condition may read `focusId` from a preceding focus.match.
      return { ok: true, output: { createdFocusId: focus.id } };
    });

    this.register("focus.update", async (params) => {
      const focusId = String(params.focusId ?? "");
      if (!focusId) return { ok: false, error: "focus.update 缺少 focusId" };
      const current = store.getFocusById(focusId);
      if (!current) return { ok: false, error: "关注项不存在" };
      // Idempotency: a polled flow that re-applies the same state must not
      // create a new focus_event every round (audit noise).
      const nextStatus = (params.newStatus as never) ?? current.status;
      const nextSummary =
        params.newSummary !== undefined
          ? (params.newSummary as string)
          : current.currentSummary;
      if (nextStatus === current.status && nextSummary === current.currentSummary) {
        return { ok: true, output: { focusId, unchanged: true } };
      }
      const event = store.applyFocusEvent({
        focusId,
        recordId: (params.recordId as string | null) ?? null,
        eventSummary: String(params.eventSummary ?? "流程更新"),
        newSummary: params.newSummary as string | undefined,
        newStatus: params.newStatus as never,
        metricDelta: params.metricDelta as number | undefined,
        dueAt: params.dueAt as string | undefined,
        dueText: params.dueText as string | undefined,
      });
      if (!event) return { ok: false, error: "关注项不存在" };
      return { ok: true, output: { focusEventId: event.id, focusId } };
    });

    this.register("focus.match", async (params) => {
      // Match by external link — the reliable way to find a card that was
      // created by an external sync (provider id is plugin-defined).
      const externalId = String(params.externalId ?? "").trim();
      if (externalId) {
        const provider = String(params.provider ?? "");
        const found = provider
          ? store.findFocusByExternal(provider, externalId)
          : null;
        return {
          ok: true,
          output: { focusId: found?.id ?? null, focusTitle: found?.title ?? null },
        };
      }
      const term = String(params.term ?? params.project ?? "").toLowerCase().trim();
      if (!term) return { ok: false, error: "focus.match 缺少匹配词或 externalId" };
      const candidates = store.listFocuses({
        status: "active",
        includeDetails: true,
      });
      const matched = candidates.find(
        (f) =>
          f.title.toLowerCase().includes(term) ||
          String(f.config?.signature ?? "").toLowerCase() === term,
      );
      return {
        ok: true,
        output: { focusId: matched?.id ?? null, focusTitle: matched?.title ?? null },
      };
    });

    this.register("focus.upsertExternalLink", async (params) => {
      const focusId = String(params.focusId ?? "");
      const provider = String(params.provider ?? "");
      const externalId = String(params.externalId ?? "");
      if (!focusId || !provider || !externalId) {
        return { ok: false, error: "缺少 focusId/provider/externalId" };
      }
      const link = store.upsertExternalLink({
        focusId,
        provider,
        externalId,
        externalUrl: (params.externalUrl as string | null) ?? null,
        meta: (params.meta as Record<string, unknown>) ?? {},
      });
      return { ok: true, output: { externalLinkId: link.id } };
    });

    this.register("calendar.create", async (params) => {
      const title = String(params.title ?? "").trim();
      if (!title) return { ok: false, error: "calendar.create 缺少 title" };
      const event = store.createCalendarEvent({
        title,
        eventType: (params.eventType as never) ?? "schedule",
        startAt: String(params.startAt ?? new Date().toISOString()),
        allDay: params.allDay === true,
        dueText: (params.dueText as string | null) ?? null,
        focusId: (params.focusId as string | null) ?? null,
        sourceRecordId: (params.sourceRecordId as string | null) ?? null,
      });
      return { ok: true, output: { calendarEventId: event.id } };
    });

    this.register("digest.create", async (params) => {
      const title = String(params.title ?? "").trim();
      const contentMd = String(params.contentMd ?? "");
      if (!title || !contentMd) {
        return { ok: false, error: "digest.create 缺少 title/contentMd" };
      }
      const digest = store.createDigest({
        title,
        digestType: (params.digestType as never) ?? "topic",
        periodDate: (params.periodDate as string | null) ?? null,
        prompt: String(params.prompt ?? ""),
        contentMd,
        sourceRecordIds: (params.sourceRecordIds as string[]) ?? [],
      });
      return { ok: true, output: { digestId: digest.id } };
    });

    this.register("notify.push", async (params) => {
      const title = String(params.title ?? "").trim();
      const body = String(params.body ?? "");
      if (!title) return { ok: false, error: "notify.push 缺少 title" };
      if (String(params.via ?? "") === "local") {
        const local = this.opts.localNotify;
        if (!local) return { ok: false, error: "本地通知未启用" };
        await local.send("", `${title} — ${body}`);
        return { ok: true, output: { notified: true, via: "local" } };
      }
      const reminder = this.opts.reminder;
      if (!reminder) {
        return { ok: false, error: "提醒服务未启用" };
      }
      await reminder.notify(title, body);
      return { ok: true, output: { notified: true } };
    });

    this.register("watch.create", async (params) => {
      const name = String(params.name ?? "巡检任务").trim() || "巡检任务";
      const check = params.check as Record<string, unknown> | undefined;
      const type = String((check as { type?: unknown })?.type ?? "");
      if (!type || !hasProbeHandler(type)) {
        return {
          ok: false,
          error: `watch.create 的 check.type 不受支持（当前 ${type || "空"}；内置 http 及已启用插件注册的探针可用）`,
        };
      }
      const job = this.opts.store.createWatchJob({
        name,
        check: check as Record<string, unknown>,
        intervalSeconds: Number(params.intervalSeconds ?? 60),
        timeoutSeconds: Number(params.timeoutSeconds ?? 600),
        startInMinutes: Number(params.startInMinutes ?? 0),
      });
      return { ok: true, output: { watchJobId: job.id, status: job.status } };
    });
  }
}
