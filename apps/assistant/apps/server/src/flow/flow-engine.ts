import type {
  FlowGuard,
  FlowItem,
  FlowRunItem,
  FlowStatus,
  FlowStep,
  FlowTrigger,
  PendingActionItem,
} from "@aibotnote/shared";
import { ActionRegistry, type ActionResult } from "../actions/action-registry.js";
import type { NormalizedEvent } from "../connectors/types.js";
import { sha256Hex, type Store } from "../db/repositories.js";
import { resolveAllowlist } from "./flow-files.js";
import { ConditionEvaluator, type Condition, type ConditionContext, readPath } from "./condition.js";

export interface FlowStepContext {
  event: NormalizedEvent;
  guard: FlowGuard;
  /** Output accumulated by previous steps. */
  output: Record<string, unknown>;
  /** Flow run id (when executed inside a flow). */
  runId?: string | null;
}

/** Alias kept for readability at the call site. */
export type StepOutcome = ActionResult;

export interface FlowEngineOptions {
  store: Store;
  /** L4 action layer — the single place where actions are implemented. */
  registry: ActionRegistry;
}

/**
 * L3 flow layer.
 *
 * A flow is DATA (a row in `flows`), not code. The engine matches an event
 * against a flow's trigger, then executes the flow's steps in order through
 * the injected action map.
 */
export class FlowEngine {
  private readonly evaluator = new ConditionEvaluator();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: FlowEngineOptions) {}

  /** Periodic sweep for delayed steps (same pattern as the deployer). */
  start(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Match an event against enabled flows and run each match. */
  async dispatch(event: NormalizedEvent): Promise<string[]> {
    const runIds: string[] = [];
    for (const flow of this.opts.store.listFlows({ enabled: true })) {
      if (!this.matchesTrigger(flow.trigger, event)) continue;
      // Scope guard: an explicit allowlist of targets this flow may act on.
      // The event payload carries a `scope` identity (log store, project...).
      if (!this.matchesScope(flow.guard, event)) continue;
      const run = this.opts.store.createFlowRun({
        flowId: flow.id,
        input: event as unknown as Record<string, unknown>,
      });
      runIds.push(run.id);
      await this.execute(flow, run, event);
    }
    return runIds;
  }

  /**
   * Scope guard check.
   *
   * When `scopeAllow` is set, the event's payload `scope` must be in the
   * allowlist — otherwise the flow does not trigger at all.
   */
  private matchesScope(guard: FlowGuard, event: NormalizedEvent): boolean {
    const allow = resolveAllowlist(guard.scopeAllow);
    if (allow.length === 0) return true;
    const scope = event.payload.scope;
    if (typeof scope !== "string" || scope.length === 0) return false;
    return allow.includes(scope);
  }

  /** Execute flow runs whose delayed step became due. */
  async tick(now = new Date()): Promise<number> {
    const due = this.opts.store.listDueFlowRuns(now.toISOString());
    let count = 0;
    for (const run of due) {
      const flow = this.opts.store.getFlowById(run.flowId);
      if (!flow) continue;
      const event = run.input as unknown as NormalizedEvent;
      await this.execute(flow, run, event);
      count += 1;
    }
    return count;
  }

  /**
   * Execute a queued (approved) action and continue its flow run.
   *
   * This is the human-confirmation path: the action was parked in
   * `pending_actions`, a human approved it, and now it runs for real.
   */
  async approvePendingAction(
    pendingActionId: string,
    overrideParams?: Record<string, unknown>,
  ): Promise<{ item: PendingActionItem; run: FlowRunItem | null } | null> {
    const pending = this.opts.store.getPendingActionById(pendingActionId);
    if (!pending) return null;
    const run = pending.flowRunId
      ? this.opts.store.getFlowRunById(pending.flowRunId)
      : null;
    // Already settled -> nothing to execute.
    if (pending.status === "executed" || pending.status === "rejected") {
      return { item: pending, run };
    }

    const flow = run ? this.opts.store.getFlowById(run.flowId) : null;
    // 解析 {{event...}} / {{output...}} 模板时，优先用 run 的输入事件；若 run
    // 缺失或其 input 已为空（例如旧的/被清理的 run），回退到入队时快照在
    // pending.payload.event 里的事件，避免确认阶段把参数解析成空导致动作失败。
    const eventBase =
      run?.input && Object.keys(run.input).length > 0
        ? run.input
        : (pending.payload?.event ? { payload: pending.payload.event } : {});
    const event = eventBase as unknown as NormalizedEvent;
    const enqueued = (pending.payload?.params ?? {}) as Record<string, unknown>;
    // Resolve any {{event...}} / {{output...}} templates against the run's
    // event now (they were stored unresolved at enqueue time), then apply
    // the human-supplied overrides (e.g. the chosen publish target).
    const resolved = this.resolveParams(enqueued, event, run?.output ?? {});
    const params = {
      ...resolved,
      ...(overrideParams ?? {}),
    };

    this.opts.store.updatePendingAction(pendingActionId, { status: "approved" });
    const outcome = await this.opts.registry.execute(pending.actionType, params, {
      event,
      guard: flow?.guard ?? {},
      output: run?.output ?? {},
      runId: pending.flowRunId,
    });

    const updated = this.opts.store.updatePendingAction(pendingActionId, {
      status: outcome.ok ? "executed" : "failed",
      errorMessage: outcome.error ?? null,
      executedAt: outcome.ok ? new Date().toISOString() : null,
    })!;

    // Continue the flow past the approved step (or fail it).
    let resumed: FlowRunItem | null = null;
    if (run && flow) {
      resumed = outcome.ok
        ? await this.resume(run.id)
        : this.opts.store.updateFlowRun(run.id, {
            status: "failed",
            error: outcome.error ?? "待确认动作执行失败",
            finishedAt: new Date().toISOString(),
          });
    }
    return { item: updated, run: resumed };
  }

  /** Reject a queued action; the flow run fails. */
  rejectPendingAction(
    pendingActionId: string,
    reason?: string,
  ): PendingActionItem | null {
    const pending = this.opts.store.getPendingActionById(pendingActionId);
    if (!pending) return null;
    const updated = this.opts.store.updatePendingAction(pendingActionId, {
      status: "rejected",
      errorMessage: reason ?? "用户拒绝执行",
    });
    if (pending.flowRunId) {
      this.opts.store.updateFlowRun(pending.flowRunId, {
        status: "failed",
        error: reason ?? "用户拒绝执行",
        finishedAt: new Date().toISOString(),
      });
    }
    return updated;
  }

  /**
   * Queue an external write for human confirmation.
   *
   * Idempotency key: <provider>:<actionType>:<targetId>:<event fingerprint>
   * Re-queuing the same action reuses the existing row instead of
   * creating a duplicate.
   */
  private enqueuePendingAction(
    run: FlowRunItem,
    step: FlowStep,
    event: NormalizedEvent,
  ) {
    const provider = ActionRegistry.providerOf(step.action);
    // 目标 ID 优先级：显式 params.targetId > 事件负载里的 targetId / commitSha。
    const targetId = String(
      step.params?.targetId ?? event.payload.targetId ?? event.payload.commitSha ?? "",
    );
    const fingerprint = sha256Hex(
      JSON.stringify(event.payload),
    ).slice(0, 8);
    return this.opts.store.createPendingAction({
      flowRunId: run.id,
      actionType: step.action,
      provider,
      targetId: targetId || null,
      idempotencyKey: `${provider}:${step.action}:${targetId}:${fingerprint}`,
      payload: { params: step.params ?? {}, event: event.payload },
      sourceRecordIds: event.recordId ? [event.recordId] : [],
    });
  }

  /**
   * Resume a run that was waiting for human confirmation.
   * Only runs parked on approval may be resumed, and only once the queued
   * action is no longer pending.
   */
  async resume(flowRunId: string): Promise<FlowRunItem | null> {
    const run = this.opts.store.getFlowRunById(flowRunId);
    if (!run) return null;
    // Only runs parked on approval may be resumed; otherwise a finished run
    // would replay every step.
    if (run.status !== "awaiting_approval") return run;
    // The action must be settled (approved + executed) before continuing.
    const waiting = this.opts.store
      .listPendingActions({ flowRunId, status: "all" })
      .filter((a) => a.status === "pending" || a.status === "approved");
    if (waiting.length > 0) return run;

    const flow = this.opts.store.getFlowById(run.flowId);
    if (!flow) return null;
    const event = run.input as unknown as NormalizedEvent;
    // The approved step is done -> continue with the next one.
    return this.execute(flow, { ...run, stepIndex: run.stepIndex + 1 }, event);
  }

  private matchesTrigger(
    trigger: FlowTrigger,
    event: NormalizedEvent,
  ): boolean {
    if (trigger.source && trigger.source !== event.source) return false;
    if (trigger.type && trigger.type !== event.type) return false;
    if (trigger.condition) {
      return this.evaluator.evaluate(
        trigger.condition as unknown as Condition,
        {
          source: event.source,
          type: event.type,
          content: String(event.summary ?? ""),
          occurredAt: event.occurredAt ?? new Date().toISOString(),
          payload: event.payload,
          summary: event.summary,
          origin: event.origin,
        },
      );
    }
    return true;
  }

  /**
   * Guard check.
   *
   * Allowlists may contain `${ENV_NAME}` placeholders; they are resolved
   * **here** (at use time) so the stored definition — and therefore the
   * version-controlled YAML file — never contains personal/org values.
   */
  private checkGuard(
    guard: FlowGuard,
    event: NormalizedEvent,
  ): { allowed: boolean; reason?: string } {
    const origin = event.origin ?? "event";
    const branchAllow = resolveAllowlist(guard.branchAllow);
    const authorAllow = resolveAllowlist(guard.authorAllow);
    const scopeAllow = resolveAllowlist(guard.scopeAllow);

    if (branchAllow.length > 0) {
      const branch = String(event.payload.branch ?? "");
      if (!branchAllow.includes(branch)) {
        return {
          allowed: false,
          reason: `安全护栏：分支 ${branch || "未知"} 不在允许列表`,
        };
      }
    }
    if (authorAllow.length > 0 && origin !== "manual") {
      const raw = event.payload.authors ?? event.payload.author;
      const authors = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((a) =>
        String(a).toLowerCase(),
      );
      const allowed = authors.some((a) => authorAllow.includes(a));
      if (!allowed) {
        return { allowed: false, reason: "安全护栏：非本人触发" };
      }
    }
    if (scopeAllow.length > 0) {
      const scope = event.payload.scope;
      if (typeof scope !== "string" || !scopeAllow.includes(scope)) {
        return {
          allowed: false,
          reason: `安全闸门：事件来源 ${String(scope ?? "未知")} 不在流程允许的作用范围内`,
        };
      }
    }
    return { allowed: true };
  }

  /** Condition context: event + output of previous steps. */
  private conditionContext(
    event: NormalizedEvent,
    output: Record<string, unknown>,
  ): ConditionContext {
    return {
      source: event.source,
      type: event.type,
      content: String(event.summary ?? ""),
      occurredAt: event.occurredAt ?? new Date().toISOString(),
      payload: event.payload,
      summary: event.summary,
      origin: event.origin,
      output,
    };
  }

  /**
   * Resolve `{{path}}` templates inside action params.
   *
   * Supports BOTH a whole-value template ("{{event.payload.id}}") and inline
   * interpolation ("状态：{{event.payload.status}}").
   *
   * Paths are read from the event ("event.payload.signature") or from the
   * output of previous steps ("output.focusId").
   */
  private resolveParams(
    params: Record<string, unknown>,
    event: NormalizedEvent,
    output: Record<string, unknown>,
  ): Record<string, unknown> {
    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      resolved[key] = this.resolveValue(value, event, output);
    }
    return resolved;
  }

  private resolveValue(
    value: unknown,
    event: NormalizedEvent,
    output: Record<string, unknown>,
  ): unknown {
    if (typeof value === "string") {
      return this.resolveTemplate(value, event, output);
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.resolveValue(v, event, output));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.resolveValue(v, event, output);
      }
      return out;
    }
    return value;
  }

  /** Inline interpolation: replace every `{{path}}` occurrence in the text. */
  private resolveTemplate(
    value: string,
    event: NormalizedEvent,
    output: Record<string, unknown>,
  ): string {
    if (!value.includes("{{")) return value;
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath) => {
      const path = String(rawPath).trim();
      let resolved: unknown;
      if (path.startsWith("event.")) {
        resolved = readPath(event, path.slice("event.".length));
      } else if (path.startsWith("output.")) {
        resolved = readPath(output, path.slice("output.".length));
      } else {
        resolved = readPath(event.payload, path);
      }
      return resolved === undefined || resolved === null ? "" : String(resolved);
    });
  }

  private async execute(
    flow: FlowItem,
    run: FlowRunItem,
    event: NormalizedEvent,
  ): Promise<FlowRunItem | null> {
    const store = this.opts.store;

    const guard = this.checkGuard(flow.guard, event);
    if (!guard.allowed) {
      store.updateFlowRun(run.id, {
        status: "failed",
        error: guard.reason ?? "护栏拒绝",
        finishedAt: new Date().toISOString(),
      });
      return store.getFlowRunById(run.id);
    }

    const output: Record<string, unknown> = { ...run.output };
    let stepIndex = run.stepIndex;

    store.updateFlowRun(run.id, { status: "running" });

    while (stepIndex < flow.steps.length) {
      const step = flow.steps[stepIndex];

      // Delayed step: park the run and let tick() resume it.
      if (step.delayMs && step.delayMs > 0) {
        store.updateFlowRun(run.id, {
          status: "pending",
          stepIndex,
          runAt: new Date(Date.now() + step.delayMs).toISOString(),
          output,
        });
        return store.getFlowRunById(run.id);
      }

      const handler = this.opts.registry.get(step.action);
      if (!handler) {
        store.updateFlowRun(run.id, {
          status: "failed",
          stepIndex,
          error: `未知动作：${step.action}`,
          finishedAt: new Date().toISOString(),
        });
        return store.getFlowRunById(run.id);
      }

      // ---- Conditional step -------------------------------------------
      // A step with a condition only runs when the condition is true.
      // The condition is evaluated against the output accumulated BEFORE
      // this step runs, so a step can never satisfy its own condition.
      if (step.condition) {
        const pass = this.evaluator.evaluate(
          step.condition as unknown as Condition,
          this.conditionContext(event, { ...output }),
        );
        if (!pass) {
          stepIndex += 1;
          store.updateFlowRun(run.id, { stepIndex, output });
          continue;
        }
      }

      // ---- Approval gate ----------------------------------------------
      // "manual" -> queue the external write for human confirmation.
      // "auto"   -> run directly, but ONLY when the guard and the provider
      //             allowlist both allow it.
      const approval = step.approval ?? "auto";
      if (approval === "manual") {
        const pending = this.enqueuePendingAction(run, step, event);
        store.updateFlowRun(run.id, {
          status: "awaiting_approval",
          stepIndex,
          output: { ...output, pendingActionId: pending.id },
        });
        return store.getFlowRunById(run.id);
      }

      const gate = this.opts.registry.canAutoExecute(step.action, flow.guard);
      if (!gate.allowed) {
        store.updateFlowRun(run.id, {
          status: "failed",
          stepIndex,
          output,
          error: gate.reason ?? "安全闸门拒绝执行",
          finishedAt: new Date().toISOString(),
        });
        return store.getFlowRunById(run.id);
      }

      const outcome = await this.opts.registry.execute(
        step.action,
        this.resolveParams(step.params ?? {}, event, output),
        { event, guard: flow.guard, output, runId: run.id },
      );

      if (!outcome.ok) {
        store.updateFlowRun(run.id, {
          status: "failed",
          stepIndex,
          output,
          error: outcome.error ?? "步骤执行失败",
          finishedAt: new Date().toISOString(),
        });
        return store.getFlowRunById(run.id);
      }

      Object.assign(output, outcome.output ?? {});
      stepIndex += 1;
      store.updateFlowRun(run.id, { stepIndex, output });
    }

    store.updateFlowRun(run.id, {
      status: "succeeded",
      stepIndex,
      output,
      error: null,
      finishedAt: new Date().toISOString(),
    });
    return store.getFlowRunById(run.id);
  }
}
