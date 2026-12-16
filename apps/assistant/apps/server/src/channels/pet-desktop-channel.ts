/**
 * 小金桌宠出站 Channel —— 把提醒直接推给 Tauri 版桌宠 apps/pet-desktop。
 *
 * 与 desktop_pet 的区别（别混）：
 *   - desktop_pet：写本地事件环，由 uTools 大肥鱼窗口按游标轮询取走；
 *   - pet_desktop：直接 POST 桌宠的本地 Webhook（127.0.0.1:19820/notify），
 *     桌宠自己完成规则匹配 → 收件箱 → 气泡 / 勿扰 / 动作切换。
 *
 * 为什么不在桌宠里加通道：桌宠的 /notify 已是唯一通知入口（AGENTS.md 规定
 * 通知不许绕过 pushInbox、不许另起通道），这里只当"发送端"。
 *
 * 尽力而为：桌宠没运行 / 端口占用 / 超时都只记状态，不抛错、不打断提醒主链路。
 */
import type { PetDesktopConfig } from "../config.js";
import type { Channel, ChannelStatus } from "./types.js";

export class PetDesktopChannel implements Channel {
  readonly id = "pet_desktop";
  readonly direction = "out" as const;
  /**
   * 送达即用户已看到：桌宠开着 Windows 通知监听时，系统 toast 会被它捕获成第二个气泡。
   * 由 PET_DESKTOP_SUPPRESS_TOAST 控制（默认开）；关掉则 toast 与气泡都会出现。
   */
  get replacesSystemToast(): boolean {
    return this.config.suppressToast;
  }
  private state: ChannelStatus["state"] = "disabled";
  private lastError: string | null = null;
  private lastMessageAt: string | null = null;
  private pushedCount = 0;

  constructor(private readonly config: PetDesktopConfig) {}

  /** 默认开启：桌宠是本地进程，没运行也只是本次推送失败，不影响其他出口。 */
  isConfigured(): boolean {
    return this.config.enabled && this.config.url !== "";
  }

  getStatus(): ChannelStatus {
    return {
      configured: this.isConfigured(),
      state: this.state,
      lastError: this.lastError,
      // 出站通道：计的是已推送条数，不是收到的消息。
      receivedCount: this.pushedCount,
      lastMessageAt: this.lastMessageAt,
    };
  }

  start(): void {
    this.state = this.isConfigured() ? "running" : "disabled";
  }

  stop(): void {
    this.state = "disabled";
  }

  /**
   * target 当标题（与 notify.push 的标题｜正文口径一致）。
   * 返回 true 表示桌宠已确认收到（HTTP 2xx），调用方据此决定不再弹系统 toast。
   */
  async send(target: string, content: string): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const rawTitle = target.trim();
    const rawBody = content.trim();
    if (rawTitle === "" && rawBody === "") return false;

    const title = this.config.redactSensitive ? redactText(rawTitle, 28) : rawTitle;
    const body = this.config.redactSensitive ? redactText(rawBody, 48) : rawBody;

    const payload: Record<string, unknown> = { body };
    if (title !== "") payload.title = title;
    // 指定了动作就带上：桌宠侧「无 action 才走规则匹配」，带 action 可跳过
    // 默认规则加的前缀（如关键词「提醒」会命中 📅 日程提醒）。
    if (this.config.action !== "") payload.action = this.config.action;
    if (this.config.source !== "") payload.source = this.config.source;
    const webUrl = this.config.webUrl?.trim() ?? "";
    if (webUrl !== "") {
      payload.actions = [{ label: "打开看板", url: webUrl }];
    }

    try {
      const res = await fetch(this.config.url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      await res.text(); // 必须读完，否则连接不释放
      if (!res.ok) {
        this.fail(`HTTP ${res.status}`);
        return false;
      }
      this.pushedCount += 1;
      this.lastMessageAt = new Date().toISOString();
      this.lastError = null;
      return true;
    } catch (err) {
      // 桌宠没启动（ECONNREFUSED）/ 超时：记录后放弃，由调用方回落到系统 toast。
      this.fail(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private fail(reason: string): void {
    this.lastError = reason;
    console.warn(`[pet_desktop] 推送未成功：${reason}`);
  }
}

/** 气泡脱敏：剥离 URL 查询参数、压缩空白与换行、截断长文本，避免工作桌面泄露细节。 */
function redactText(text: string, maxLen: number): string {
  const cleaned = text
    .replace(/https?:\/\/[^\s?#]+(\?[^\s#]*)?(#[^\s]*)?/gi, (m) => {
      try {
        const u = new URL(m);
        return `${u.origin}${u.pathname}`;
      } catch {
        return "[链接]";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}
