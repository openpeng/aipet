/**
 * 定时器 Channel —— 订阅型消息源（P0 插件规划）。
 *
 * 本地定时触发：每 N 分钟 或 每天 HH:MM，发射 `scheduler.message` 事件，
 * 流程/模板消费（如定时提醒、定时巡检）。零依赖（setTimeout 链）。
 */
import type { Channel, ChannelStatus } from "./types.js";
import type { EventBus } from "../events/event-bus.js";

export interface SchedulerChannelConfig {
  /** 每 N 分钟触发一次（0 = 关闭该分支）。 */
  everyMinutes: number;
  /** 每天 HH:MM 触发（本地时区；留空 = 关闭该分支）。 */
  at: string;
}

export class SchedulerChannel implements Channel {
  readonly id = "scheduler";
  readonly direction = "in" as const;
  private state: ChannelStatus["state"] = "disabled";
  private lastError: string | null = null;
  private receivedCount = 0;
  private lastMessageAt: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private eventBus?: EventBus;

  constructor(private readonly config: SchedulerChannelConfig) {}

  /** 共享扩展层注入（index.ts 装配时调用）。 */
  setEventBus(eventBus: EventBus): void {
    this.eventBus = eventBus;
  }

  isConfigured(): boolean {
    return this.config.everyMinutes > 0 || Boolean(this.config.at.trim());
  }

  getStatus(): ChannelStatus {
    return {
      configured: this.isConfigured(),
      state: this.state,
      lastError: this.lastError,
      receivedCount: this.receivedCount,
      lastMessageAt: this.lastMessageAt,
    };
  }

  start(): void {
    if (!this.isConfigured()) {
      this.state = "disabled";
      return;
    }
    this.state = "running";
    this.scheduleNext();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state = "disabled";
  }

  private scheduleNext(): void {
    if (this.timer) clearTimeout(this.timer);
    let delayMs: number;
    if (this.config.everyMinutes > 0) {
      delayMs = Math.max(1000, this.config.everyMinutes * 60_000);
    } else {
      delayMs = msUntilNext(this.config.at.trim());
    }
    this.timer = setTimeout(() => {
      // 处理器可能抛错：绝不能成为未处理的 Promise 拒绝（会崩进程）。
      void this.fire().catch((err) => {
        console.warn("[scheduler] 触发失败:", err);
      });
      this.scheduleNext();
    }, delayMs);
  }

  /** 触发一次：发射 scheduler.message 事件（可被流程/模板消费）。 */
  private async fire(): Promise<void> {
    this.receivedCount += 1;
    this.lastMessageAt = new Date().toISOString();
    const bus = this.eventBus;
    if (!bus) return;
    const label =
      this.config.everyMinutes > 0
        ? `每 ${this.config.everyMinutes} 分钟`
        : this.config.at.trim();
    const text = `定时触发（${label}）`;
    await bus.emit({
      type: "scheduler.message",
      source: "scheduler",
      payload: {
        text,
        signature: `scheduler ${label}`,
        at: new Date().toISOString(),
        schedule: label,
      },
      summary: text,
    });
  }
}

/** 距离下一个 HH:MM（本地时区）的毫秒数；已过则算明天。 */
export function msUntilNext(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((x) => Number(x) || 0);
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return Math.max(1000, next.getTime() - now.getTime());
}
