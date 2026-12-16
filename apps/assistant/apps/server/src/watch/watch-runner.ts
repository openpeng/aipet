/**
 * WatchRunner —— 巡检任务调度器。
 *
 * 单个 tick（复用 deployer 的 setInterval 模式，零新依赖）：扫到期任务 ->
 * 跑探针 -> 推进状态机（succeeded / failed / timed_out / 继续轮询）-> 发事件。
 * 事件经 EventBus 给流程/模板（通知或后续动作）。
 */
import type { Store, WatchItem } from "../db/repositories.js";
import type { EventBus } from "../events/event-bus.js";
import type { ProbeRunner, WatchCheckSpec } from "./probes.js";

export interface WatchRunnerOptions {
  store: Store;
  eventBus: EventBus;
  probeRunner: ProbeRunner;
  /** 调度 tick（默认 5s）。 */
  tickMs?: number;
}

export class WatchRunner {
  private timer: NodeJS.Timeout | null = null;
  private readonly tickMs: number;

  constructor(private readonly opts: WatchRunnerOptions) {
    this.tickMs = opts.tickMs ?? 5000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 处理所有到期任务（一次一轮，串行防并发写）。 */
  async tick(): Promise<void> {
    const nowIso = new Date().toISOString();
    for (const job of this.opts.store.listDueWatchJobs(nowIso)) {
      await this.process(job);
    }
  }

  private async process(job: WatchItem): Promise<void> {
    const nowMs = Date.now();
    const startedAt = job.startedAt ?? new Date(nowMs).toISOString();
    const attempts = job.attempts + 1;

    let result;
    try {
      result = await this.opts.probeRunner(job.check as WatchCheckSpec);
    } catch (err) {
      result = { ok: false, detail: `探针异常: ${String(err)}` };
    }

    const finish = (
      status: "succeeded" | "failed" | "timed_out",
      error?: string | null,
    ) => {
      this.opts.store.updateWatchJob(job.id, {
        status,
        attempts,
        startedAt,
        finishedAt: new Date(nowMs).toISOString(),
        lastResult: { ok: result.ok, detail: result.detail ?? null },
        error: error ?? null,
      });
      // 事件类型用设计命名（watch.timeout），DB 状态是 timed_out。
      const eventType =
        status === "timed_out" ? "watch.timeout" : `watch.${status}`;
      // 事件发射失败（处理器抛错）绝不能变成未处理拒绝崩进程；
      // 状态机落库已在上一步完成，通知失败只告警。
      void this.emit(eventType, job, attempts, result.detail).catch((err) => {
        console.warn(`[watch] 事件发射失败（${job.id}）:`, err);
      });
    };

    if (result.ok) {
      finish("succeeded");
      return;
    }
    if (result.failed) {
      finish("failed", result.detail ?? null);
      return;
    }
    // 超时：从首次轮询起超过 timeoutSeconds（如最长等 10 分钟）。
    if (nowMs - Date.parse(startedAt) >= job.timeoutSeconds * 1000) {
      finish("timed_out", result.detail ?? null);
      return;
    }
    // 未完成也未超时：记录进度，安排下一次检查。
    this.opts.store.updateWatchJob(job.id, {
      status: "running",
      attempts,
      startedAt,
      nextRunAt: new Date(nowMs + job.intervalSeconds * 1000).toISOString(),
      lastResult: { ok: false, detail: result.detail ?? null },
    });
  }

  private async emit(
    type: string,
    job: WatchItem,
    attempts: number,
    detail?: string,
  ): Promise<void> {
    const durationSec =
      job.startedAt === null
        ? 0
        : Math.max(0, Math.round((Date.now() - Date.parse(job.startedAt)) / 1000));
    const payload = {
      jobId: job.id,
      name: job.name,
      attempts,
      durationSec,
      detail: detail ?? null,
      check: job.check,
    };
    await this.opts.eventBus.emit({
      type,
      source: "watch",
      payload,
      summary: `${job.name}：${detail ?? type}`,
    });
  }
}
