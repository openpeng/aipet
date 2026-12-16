export interface NotifyRule {
  id: string;
  enabled: boolean;
  /** 多个关键词用 | 分隔；留空表示只按来源匹配 */
  keyword: string;
  /** 来源过滤（App 显示名 / 服务名，多个用 | 分隔）；留空或 * 表示不限来源 */
  source: string;
  action: string;
  titlePrefix: string;
}

export interface Reminder {
  id: string;
  enabled: boolean;
  /** 间隔分钟数：进入生效时段后每隔这么久提醒一次 */
  intervalMin: number;
  /** 生效时段起 HH:MM；留空或起>=止 = 全天生效 */
  windowStart: string;
  /** 生效时段止 HH:MM */
  windowEnd: string;
  /** 提醒内容（气泡正文） */
  message: string;
  /** 触发时播放的动作 id */
  action: string;
}

export interface AppSettings {
  scale: number;
  fullscreenHide: boolean;
  muted: boolean;
  dismissSystemToast: boolean;
  idleEnabled: boolean;
  idleAfterSec: number;
  nightSleep: boolean;
  followCursor: boolean;
  dndEnabled: boolean;
  dndStart: string;
  dndEnd: string;
  /** 窗口位置（物理像素），由 Rust 侧记录 */
  windowX?: number | null;
  windowY?: number | null;
  /** 番茄钟结束时间（epoch ms） */
  pomodoroEndsAt?: number | null;
  /** 记忆开关 */
  memoryEnabled: boolean;
  /** 皮肤市场目录地址（JSON） */
  marketUrl: string;
  /** AI 聊天开关：关闭后双击退回固定台词 */
  chatEnabled: boolean;
  /** cloud / local */
  chatProvider: string;
  /** OpenAI 兼容 API 根地址 */
  chatBaseUrl: string;
  /** 模型名 */
  chatModel: string;
  /** 是否启用内置助理（随手记 / 问助理 / 打开工作台） */
  assistantEnabled: boolean;
  /** 内置助理 API 根地址（默认 127.0.0.1:19821，由 sidecar 托管） */
  assistantUrl: string;
  /** 助理工作台网页地址 */
  assistantWebUrl: string;
  rules: NotifyRule[];
  /** 定时提醒列表：到点走 pet-notify 通知链路 */
  reminders: Reminder[];
}

export const SETTINGS_FALLBACK: AppSettings = {
  scale: 1,
  fullscreenHide: true,
  muted: false,
  dismissSystemToast: false,
  idleEnabled: true,
  idleAfterSec: 150,
  nightSleep: true,
  followCursor: true,
  dndEnabled: false,
  dndStart: "23:00",
  dndEnd: "07:30",
  memoryEnabled: true,
  marketUrl: "",
  chatEnabled: false,
  chatProvider: "cloud",
  chatBaseUrl: "https://api.deepseek.com/v1",
  chatModel: "deepseek-chat",
  assistantEnabled: false,
  assistantUrl: "http://127.0.0.1:19821",
  assistantWebUrl: "http://127.0.0.1:19821",
  rules: [],
  reminders: [
    { id: "rem_activity", enabled: false, intervalMin: 45, windowStart: "09:00", windowEnd: "21:00", message: "起来活动一下，伸个懒腰吧～", action: "03_开心" },
    { id: "rem_water", enabled: false, intervalMin: 60, windowStart: "09:00", windowEnd: "21:00", message: "喝口水，休息五分钟～", action: "03_开心" },
  ],
};

export function parseClock(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 勿扰时段是否覆盖当前时刻（支持跨零点，例如 23:00 - 07:30）。 */
export function isQuietNow(settings: AppSettings | null, now = new Date()): boolean {
  if (!settings?.dndEnabled) return false;
  const start = parseClock(settings.dndStart);
  const end = parseClock(settings.dndEnd);
  if (start === null || end === null || start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end
    ? current >= start && current < end
    : current >= start || current < end;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
