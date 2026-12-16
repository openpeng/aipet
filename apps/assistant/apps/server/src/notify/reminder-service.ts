import { execFile } from "node:child_process";
import type { Channel } from "../channels/types.js";
import type { ReminderConfig } from "../config.js";
import { localDateString, type Store } from "../db/repositories.js";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function sendWindowsToast(title: string, body: string): void {
  if (process.platform !== "win32") return;
  const safeTitle = escapeXml(title).replace(/'/g, "''");
  const safeBody = escapeXml(body).replace(/'/g, "''");
  const psScript = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">${safeTitle}</text><text id="2">${safeBody}</text></binding></visual></toast>')
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('aibotnote').Show($toast)
`;
  execFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { windowsHide: true },
    () => {
      // best-effort native toast
    },
  );
}

export class ReminderService {
  private timer: NodeJS.Timeout | null = null;
  private readonly sentKeys = new Set<string>();
  private channelProvider?: () => Channel[];

  constructor(
    private readonly config: ReminderConfig,
    private readonly store: Store,
    /**
     * 出站通道（如桌宠）：在系统 toast 之外再分发一次。
     * 复用 Channel 契约，新增一种提醒出口不需要再改本文件。
     */
    private readonly extraChannels: Channel[] = [],
    /** 桌面 toast 可替换（测试里用它避免真的弹窗）。 */
    private readonly toast: (title: string, body: string) => void = sendWindowsToast,
  ) {}

  /**
   * 动态通道来源（通常是 ChannelRegistry.list()）：插件注册/注销出站通道后
   * 无需重建 ReminderService，通知立即能分发到新通道。
   */
  setChannelProvider(provider: () => Channel[]): void {
    this.channelProvider = provider;
  }

  private channels(): Channel[] {
    return this.channelProvider ? this.channelProvider() : this.extraChannels;
  }

  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 60_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async notify(title: string, body: string): Promise<void> {
    // 先分发到"送达即已看到"的通道（如小金桌宠）：它确认收到就不再弹系统 toast，
    // 否则桌宠开着 Windows 通知监听时会把这条 toast 捕获成第二个气泡。
    const replaced = await this.dispatchExtraChannels(title, body, true);
    if (!replaced) this.toast(title, body);

    // 其余出站通道：逐个尽力而为，一个失败不影响其他通道。
    await this.dispatchExtraChannels(title, body, false);
  }

  /**
   * 分发到额外通道。`replacesToastOnly` 为 true 时只跑声明了 replacesSystemToast
   * 的通道，并返回"是否至少有一个通道确认送达"。
   */
  private async dispatchExtraChannels(
    title: string,
    body: string,
    replacesToastOnly: boolean,
  ): Promise<boolean> {
    let delivered = false;
    for (const channel of this.channels()) {
      if (!channel.isConfigured() || !channel.send) continue;
      if (Boolean(channel.replacesSystemToast) !== replacesToastOnly) continue;
      try {
        // send 返回 true 才算送达；undefined（旧通道）视为未确认。
        const ok = await channel.send(title, body);
        if (ok === true) delivered = true;
      } catch (err) {
        console.warn(`[reminder] ${channel.id} push failed:`, err);
      }
    }
    return delivered;
  }

  async tick(now = new Date()): Promise<string[]> {
    const fired: string[] = [];
    const today = localDateString(now);

    // 1. Upcoming calendar events within 15 minutes
    const events = this.store.listCalendarEvents(today, today);
    for (const ev of events) {
      if (ev.allDay || ev.status !== "planned") continue;
      const startMs = Date.parse(ev.startAt);
      if (!Number.isFinite(startMs)) continue;
      const diffMin = (startMs - now.getTime()) / 60_000;
      const key = `cal:${ev.id}:${today}`;
      if (diffMin > 0 && diffMin <= 15 && !this.sentKeys.has(key)) {
        this.sentKeys.add(key);
        const msg = `${ev.title} 将在 ${Math.ceil(diffMin)} 分钟后开始`;
        await this.notify("小金助理 日程提醒", msg);
        fired.push(key);
      }
    }

    // 2. Stale pinned focus alert
    const staleMs = this.config.pinnedStaleHours * 3600_000;
    const pinned = this.store
      .listFocuses({ status: "active", includeDetails: false })
      .filter((f) => f.priority === "pinned");
    for (const f of pinned) {
      const updatedMs = Date.parse(f.updatedAt);
      const staleKey = `stale:${f.id}:${today}`;
      if (
        Number.isFinite(updatedMs) &&
        now.getTime() - updatedMs >= staleMs &&
        !this.sentKeys.has(staleKey)
      ) {
        this.sentKeys.add(staleKey);
        await this.notify(
          "小金助理 高优关注跟进",
          `「${f.title}」已超过 ${this.config.pinnedStaleHours} 小时无新进展`,
        );
        fired.push(staleKey);
      }
    }

    return fired;
  }
}
