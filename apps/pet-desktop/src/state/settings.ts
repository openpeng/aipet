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
  rules: NotifyRule[];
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
  rules: [],
};

function parseClock(value: string): number | null {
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
