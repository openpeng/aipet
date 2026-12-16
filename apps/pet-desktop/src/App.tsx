import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  extractActionItems,
  getSpeakerName,
  groupActionItems,
  PetManifest,
} from "./state/petMachine";
import { AppSettings, Reminder, formatClock, isQuietNow, parseClock } from "./state/settings";
import {
  IconChat,
  IconCheckSquare,
  IconHeadphones,
  IconInbox,
  IconLamp,
  IconMore,
  IconNote,
  IconPin,
  IconSettings,
  IconSparkles,
  IconTimer,
  IconVolume,
  IconVolumeOff,
} from "./components/PetIcons";

interface BubbleAction {
  label: string;
  url?: string;
}

interface BubbleMsg {
  id: number;
  title: string;
  body: string;
  ttlMs?: number;
  source?: string;
  appId?: string;
  actions?: BubbleAction[];
  kind: "notify" | "chat";
}

interface InboxItem {
  id: string;
  title: string;
  body: string;
  source?: string;
  appId?: string;
  ts: number;
  actions?: BubbleAction[];
  read: boolean;
}

interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  day: string;
}

interface FloatingParticle {
  id: number;
  symbol: string;
  tone: "warm" | "angry" | "star";
  offsetX: number;
}

const TODOS_STORAGE_KEY = "xiaojin.todos.v1";

function loadTodos(): TodoItem[] {
  try {
    const raw = localStorage.getItem(TODOS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const today = dayKey();
    // 自动清理昨天以前已经完成的条目，只保留未完成或今日已完成
    return parsed
      .filter(
        (x): x is TodoItem =>
          Boolean(x && typeof x.id === "string" && typeof x.text === "string") &&
          (!x.done || x.day === today)
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

interface NotifyPayload {
  title?: string;
  body: string;
  action?: string;
  durationMs?: number;
  source?: string;
  appId?: string | null;
  actions?: BubbleAction[] | null;
}

interface ChatReply {
  reply: string;
  action?: string | null;
}

const WEBHOOK_BASE = "http://127.0.0.1:19820";
const INBOX_KEY = "xiaojin.inbox.v1";
const STATS_KEY = "xiaojin.stats.v2";
const USAGE_KEY = "xiaojin.actionUsage.v1";
const INBOX_LIMIT = 80;
const ACTION_PAGE_SIZE = 8;

function loadActionUsage(): Record<string, number> {
  try {
    const raw = localStorage.getItem(USAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out[k] = Math.floor(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function pickContextualAction(
  items: ReturnType<typeof extractActionItems>,
  stats: PetStats
): ReturnType<typeof extractActionItems>[number] | undefined {
  if (items.length === 0) return undefined;
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const findByTags = (tags: string[]) =>
    items.find((it) =>
      it.tags?.some((t) => tags.includes(t.toLowerCase()))
    );

  // 深夜或精力偏低 → 优先推荐休息/睡觉
  if (now.getHours() >= 23 || now.getHours() < 6 || stats.energy < 35) {
    const sleepy = findByTags(["sleepy", "night", "sleep"]);
    if (sleepy) return sleepy;
  }
  // 饭点（11:30~13:30 / 17:30~19:30）→ 推荐干饭
  if ((minutes >= 690 && minutes <= 810) || (minutes >= 1050 && minutes <= 1170)) {
    const eat = findByTags(["hungry", "eat", "snack"]);
    if (eat) return eat;
  }
  // 心情偏低 → 推荐安慰/开心
  if (stats.mood < 40) {
    const comfort = findByTags(["comfort", "happy", "care"]);
    if (comfort) return comfort;
  }
  return undefined;
}

interface MemoryItem {
  id: string;
  kind: string;
  text: string;
  ts: number;
  weight: number;
  recalledAt?: number | null;
}

interface PetStats {
  mood: number;
  energy: number;
  clingy: number;
  updatedAt: number;
  lastMorning: string;
  lastWrap: string;
  lastNight: string;
  lastRecall: string;
  pomodoroToday: number;
  pomodoroDate: string;
  failureToday: number;
  failureDate: string;
  nightOwlDate: string;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function dayKey(d = new Date()): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// 定时提醒的最近触发时间：id → epoch ms，用于按间隔计算下次触发
const REMINDER_LAST_KEY = "xiaojin.reminderLastFired.v1";

function loadReminderLast(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(REMINDER_LAST_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** 当前时刻是否在提醒的生效时段内；窗口留空或起>=止 = 全天 */
function reminderInWindow(r: Reminder, now: Date): boolean {
  const start = parseClock(r.windowStart);
  const end = parseClock(r.windowEnd);
  if (start === null || end === null || start >= end) return true;
  const cur = now.getHours() * 60 + now.getMinutes();
  return cur >= start && cur < end;
}

/** 今天的生效时段起点（epoch ms）；全天返回 null */
function windowStartMs(r: Reminder, now: Date): number | null {
  const start = parseClock(r.windowStart);
  const end = parseClock(r.windowEnd);
  if (start === null || end === null || start >= end) return null;
  const d = new Date(now);
  d.setHours(Math.floor(start / 60), start % 60, 0, 0);
  return d.getTime();
}

function defaultStats(): PetStats {
  return {
    mood: 62,
    energy: 70,
    clingy: 50,
    updatedAt: Date.now(),
    lastMorning: "",
    lastWrap: "",
    lastNight: "",
    lastRecall: "",
    pomodoroToday: 0,
    pomodoroDate: "",
    failureToday: 0,
    failureDate: "",
    nightOwlDate: "",
  };
}

function loadStats(): PetStats {
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (!raw) return defaultStats();
    const parsed = JSON.parse(raw) as Partial<PetStats>;
    return { ...defaultStats(), ...parsed };
  } catch {
    return defaultStats();
  }
}

/** 时间流逝让状态缓慢回归：精力下降、心情回中值、粘人度衰减 */
function decayStats(input: PetStats, now = Date.now()): PetStats {
  const minutes = clamp((now - input.updatedAt) / 60000, 0, 24 * 60);
  return {
    ...input,
    energy: clamp(input.energy - minutes * 0.25, 0, 100),
    mood: clamp(input.mood + (60 - input.mood) * Math.min(1, minutes / 180), 0, 100),
    clingy: clamp(input.clingy - minutes * 0.3, 0, 100),
    updatedAt: now,
  };
}

/** 适合镜像翻转的动作：吃东西与躺睡翻转会显得别扭 */
const MIRRORABLE = new Set([
  "00_待机",
  "03_开心",
  "04_挨打",
  "05_生气",
  "06_我是最牛的AI",
  "07_跳舞",
  "08_走路",
]);

const SINGLE_LINES = ["在的！", "嘿嘿~", "戳我干嘛？", "今天也要加油鸭", "我在看着你哦"];
const DOUBLE_LINES = [
  "我是最牛的 AI {name}！",
  "要不要起来喝口水？",
  "已经陪你很久啦，伸个懒腰吧",
];

/**
 * 空闲独白：按「时段 + L2 状态」挑一句，让待机从「随机动画」变成「偶尔嘀咕」。
 * 台词池刻意短、不带数字、不追问——像有人在旁边，而不是在提醒你。
 */
const IDLE_LINES: Array<{ tags: string[]; lines: string[] }> = [
  {
    tags: ["morning"],
    lines: ["早上好呀", "今天也慢慢来", "先喝口水再开工吧"],
  },
  {
    tags: ["noon"],
    lines: ["到饭点了，去吃点吧", "干饭时间到～", "先吃饭，代码不会跑"],
  },
  {
    tags: ["afternoon"],
    lines: ["下午有点困吧", "要不要伸个懒腰", "我在这儿陪你呢"],
  },
  {
    tags: ["evening"],
    lines: ["今天也辛苦啦", "快收工了，撑一下", "剩下的明天再说"],
  },
  {
    tags: ["night"],
    lines: ["夜深了，早点睡吧", "我有点困了…", "别熬太晚呀"],
  },
  {
    tags: ["tired"],
    lines: ["唔…我有点累了", "让我趴一会儿", "眼睛有点睁不开"],
  },
  {
    tags: ["sad"],
    lines: ["感觉不太顺利呀", "别太勉强自己", "我就在这儿"],
  },
  {
    tags: ["clingy"],
    lines: ["在忙吗？", "理我一下嘛", "我一直在看着你哦"],
  },
  {
    tags: ["neutral"],
    lines: ["在呢", "嗯…", "我陪着你", "今天怎么样？"],
  },
];

/** 按当前时段与状态挑一句独白；返回 null 表示这次不说话 */
function pickIdleLine(stats: PetStats, now = new Date()): string | null {
  const hour = now.getHours();
  const tags: string[] = [];
  if (hour >= 5 && hour < 11) tags.push("morning");
  else if (hour >= 11 && hour < 14) tags.push("noon");
  else if (hour >= 14 && hour < 18) tags.push("afternoon");
  else if (hour >= 18 && hour < 22) tags.push("evening");
  else tags.push("night");

  if (stats.energy < 30) tags.unshift("tired");
  if (stats.mood < 40) tags.unshift("sad");
  if (stats.clingy > 65) tags.unshift("clingy");

  for (const tag of [...tags, "neutral"]) {
    const bucket = IDLE_LINES.find((b) => b.tags.includes(tag));
    if (bucket) return randomOf(bucket.lines);
  }
  return null;
}

/** 时段问候：用户离开后回来时的一句话 */
function pickWelcomeBackLine(now = new Date()): string {
  const hour = now.getHours();
  if (hour >= 23 || hour < 5) return "这么晚还在呀";
  if (hour >= 5 && hour < 11) return "早上好，你回来啦";
  if (hour >= 11 && hour < 14) return "回来啦，吃点东西吧";
  if (hour >= 14 && hour < 18) return "你回来啦～";
  return "回来啦，今天辛苦了";
}

const randomOf = <T,>(list: T[]): T => list[Math.floor(Math.random() * list.length)];

function playChime() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.09);
      gain.gain.setValueAtTime(0.001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.12, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.3);
    });
  } catch {
    // ignore audio restrictions
  }
}

function loadInbox(): InboxItem[] {
  try {
    const raw = localStorage.getItem(INBOX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is InboxItem => {
      const it = item as InboxItem;
      return typeof it?.id === "string" && typeof it?.body === "string";
    });
  } catch {
    return [];
  }
}

export default function App() {
  const [manifest, setManifest] = useState<PetManifest | null>(null);
  const [packBaseUrl, setPackBaseUrl] = useState<string>("/petpack/xiaojin");
  const [currentAction, setCurrentAction] = useState<string>("00_待机");
  const [facingLeft, setFacingLeft] = useState<boolean>(false);
  const [patrolEnabled, setPatrolEnabled] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(false);
  const [scale, setScale] = useState<number>(1.0);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [pomoEndsAt, setPomoEndsAt] = useState<number | null>(null);
  const [pomoTick, setPomoTick] = useState<number>(0);
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [activeGroup, setActiveGroup] = useState<string>("");
  const [menuPage, setMenuPage] = useState<number>(0);
  const [actionUsage, setActionUsage] = useState<Record<string, number>>(() => loadActionUsage());
  const [bubbleQueue, setBubbleQueue] = useState<BubbleMsg[]>([
    {
      id: 0,
      title: "已上线",
      body: "点我一下会开心，连点会生气；双击和我说话。Webhook: 127.0.0.1:19820/notify",
      ttlMs: 7000,
      kind: "notify",
    },
  ]);
  const [inbox, setInbox] = useState<InboxItem[]>(() => loadInbox());
  const [inboxOpen, setInboxOpen] = useState<boolean>(false);
  const [chatOpen, setChatOpen] = useState<boolean>(false);
  const [chatMode, setChatMode] = useState<"chat" | "note">("chat");
  const [chatText, setChatText] = useState<string>("");
  const [chatBusy, setChatBusy] = useState<boolean>(false);
  const [todos, setTodos] = useState<TodoItem[]>(() => loadTodos());
  const [todoOpen, setTodoOpen] = useState<boolean>(false);
  const [todoDraft, setTodoDraft] = useState<string>("");
  const [ambientOn, setAmbientOn] = useState<boolean>(false);
  const [bouncing, setBouncing] = useState<boolean>(false);
  const [petHidden, setPetHidden] = useState<boolean>(false);
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  const [barVisible, setBarVisible] = useState<boolean>(false);
  const [particles, setParticles] = useState<FloatingParticle[]>([]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const quickBarRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const pomoRef = useRef<HTMLDivElement | null>(null);
  const inboxRef = useRef<HTMLDivElement | null>(null);
  const todoRef = useRef<HTMLDivElement | null>(null);
  const chatRef = useRef<HTMLDivElement | null>(null);
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const bounceTimerRef = useRef<number | undefined>(undefined);
  const barHideTimerRef = useRef<number | undefined>(undefined);
  const particleIdRef = useRef<number>(1);

  const bubble = bubbleQueue[0] ?? null;
  const unread = useMemo(() => inbox.filter((item) => !item.read).length, [inbox]);

  // 番茄钟：只存结束时间，重启/刷新都能续上
  const pomoSec = useMemo(
    () => (pomoEndsAt ? Math.max(0, Math.ceil((pomoEndsAt - Date.now()) / 1000)) : null),
    [pomoEndsAt, pomoTick]
  );

  const actionItems = useMemo(() => extractActionItems(manifest), [manifest]);
  const groupedActions = useMemo(() => groupActionItems(actionItems), [actionItems]);
  const groupNames = useMemo(() => Object.keys(groupedActions), [groupedActions]);

  // 注意：statsRef 必须先于 pinnedActions 声明（后者每次渲染都会读它，
  // 声明在后会触发 TDZ ReferenceError，导致整个 React 树崩溃、桌面全空白）
  const statsRef = useRef<PetStats>(loadStats());

  const pinnedActions = useMemo(() => {
    const picked: typeof actionItems = [];
    const seen = new Set<string>();
    const add = (item: (typeof actionItems)[number] | undefined) => {
      if (!item || seen.has(item.id) || picked.length >= 3) return;
      seen.add(item.id);
      picked.push(item);
    };

    // 1. 当前状态/时段推荐动作（动态）
    add(pickContextualAction(actionItems, statsRef.current));

    // 2. 用户最常用动作（按点击次数降序）
    const byFreq = [...actionItems]
      .filter((a) => (actionUsage[a.id] ?? 0) > 0)
      .sort((a, b) => (actionUsage[b.id] ?? 0) - (actionUsage[a.id] ?? 0));
    for (const item of byFreq) add(item);

    // 3. 回退到 manifest 声明的 quickBar，再补齐其余动作
    for (const item of actionItems.filter((a) => a.quickBar)) add(item);
    for (const item of actionItems) add(item);
    return picked;
  }, [actionItems, actionUsage, currentAction]);

  const activeGroupItems = groupedActions[activeGroup] ?? [];
  const totalMenuPages = Math.max(1, Math.ceil(activeGroupItems.length / ACTION_PAGE_SIZE));
  const pagedGroupItems = useMemo(
    () => activeGroupItems.slice(menuPage * ACTION_PAGE_SIZE, (menuPage + 1) * ACTION_PAGE_SIZE),
    [activeGroupItems, menuPage]
  );

  useEffect(() => {
    if (groupNames.length > 0 && !groupedActions[activeGroup]) {
      setActiveGroup(groupNames[0]);
    }
  }, [groupNames, groupedActions, activeGroup]);

  useEffect(() => {
    setMenuPage(0);
  }, [activeGroup, menuOpen]);

  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const ignoreCursorRef = useRef<boolean>(false);
  const restoreTimerRef = useRef<number | undefined>(undefined);
  const dragTimerRef = useRef<number | undefined>(undefined);
  const pressRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const clickStreakRef = useRef<{ count: number; at: number }>({ count: 0, at: 0 });
  const lastInteractRef = useRef<number>(Date.now());
  const lastIdlePlayRef = useRef<number>(0);
  const lastPetRef = useRef<number>(0);
  const faceSignRef = useRef<number>(0);
  const bubbleIdRef = useRef<number>(1);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** 系统空闲秒数（来自 Rust 的 system-idle 事件）：0 = 你正在操作电脑 */
  const systemIdleRef = useRef<number>(0);
  /** 独白预算：防止「陪伴」变成「刷屏」 */
  const idleTalkRef = useRef<{ lastAt: number; hourKey: string; hourCount: number; dayKey: string; dayCount: number }>({
    lastAt: 0,
    hourKey: "",
    hourCount: 0,
    dayKey: "",
    dayCount: 0,
  });
  /** 用户离开后回来：只在真正离开过（≥5 分钟无输入）时欢迎一次 */
  const awaySinceRef = useRef<number>(0);
  const lastWelcomeRef = useRef<number>(0);
  /** 连续在座时长（用于久坐提醒） */
  const activeSinceRef = useRef<number>(0);
  const lastStandRef = useRef<number>(0);

  // 事件监听里需要读取的最新值
  const settingsRef = useRef<AppSettings | null>(null);
  const manifestRef = useRef<PetManifest | null>(null);
  const speakerRef = useRef<string>("小金");
  const mutedRef = useRef<boolean>(false);
  const packBaseRef = useRef<string>("/petpack/xiaojin");
  const facingRef = useRef<boolean>(false);
  const patrolRef = useRef<boolean>(false);
  const draggingRef = useRef<boolean>(false);
  const inboxItemsRef = useRef<InboxItem[]>([]);
  const alphaMaskRef = useRef<Map<string, Uint8Array>>(new Map());
  const frameUrlRef = useRef<string>("");
  const mirrorRef = useRef<boolean>(false);
  const pomoSettledRef = useRef<number | null>(null);
  const pomoEndsAtRef = useRef<number | null>(null);
  const hiddenRef = useRef<boolean>(false);
  const reminderLastRef = useRef<Record<string, number>>(loadReminderLast());

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  useEffect(() => {
    manifestRef.current = manifest;
  }, [manifest]);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);
  useEffect(() => {
    packBaseRef.current = packBaseUrl;
  }, [packBaseUrl]);
  useEffect(() => {
    facingRef.current = facingLeft;
  }, [facingLeft]);
  useEffect(() => {
    patrolRef.current = patrolEnabled;
  }, [patrolEnabled]);
  useEffect(() => {
    inboxItemsRef.current = inbox;
  }, [inbox]);
  useEffect(() => {
    pomoEndsAtRef.current = pomoEndsAt;
  }, [pomoEndsAt]);

  useEffect(() => {
    try {
      localStorage.setItem(INBOX_KEY, JSON.stringify(inbox.slice(0, INBOX_LIMIT)));
    } catch {
      // ignore quota / privacy mode
    }
  }, [inbox]);

  // 加载序号：丢弃过期结果，避免并发加载互相覆盖（多角色闪跳的根因之一）
  const manifestLoadSeqRef = useRef(0);

  /**
   * 按角色包 id 加载。null = 内置小金。
   * 资源 URL 带 id（/petpack/lib/<id>），不用 /petpack/active 动态别名，
   * 避免切换时 manifest 读到 A、帧却从 B 目录取。
   */
  const loadPack = useCallback(async (id: string | null): Promise<PetManifest | null> => {
    const seq = ++manifestLoadSeqRef.current;
    const baseUrl = id ? `${WEBHOOK_BASE}/petpack/lib/${id}` : "/petpack/xiaojin";
    try {
      const res = await fetch(`${baseUrl}/manifest.json?t=${Date.now()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: PetManifest = await res.json();
      if (seq !== manifestLoadSeqRef.current) return null; // 已被更新的加载取代
      imageCacheRef.current.clear();
      alphaMaskRef.current.clear();
      speakerRef.current = getSpeakerName(data);
      setPackBaseUrl(baseUrl);
      setManifest(data);
      return data;
    } catch (err) {
      if (seq !== manifestLoadSeqRef.current) return null;
      // 自定义包缺失（目录被清理等）时回退内置，避免卡在空白
      if (id) {
        console.warn("Failed to load pet pack, fallback to bundled:", err);
        return loadPack(null);
      }
      console.error("Failed to load pet manifest:", err);
      return null;
    }
  }, []);

  useEffect(() => {
    invoke<AppSettings>("get_settings")
      .then((cfg) => {
        setSettings(cfg);
        setScale(cfg.scale);
        setMuted(cfg.muted);
        if (cfg.pomodoroEndsAt && cfg.pomodoroEndsAt > Date.now()) {
          setPomoEndsAt(cfg.pomodoroEndsAt);
        }
      })
      .catch(() => {});

    // 换肤持久化：先查上次角色，再只加载一次对应来源（不再先闪一下内置小金）
    invoke<string | null>("get_active_pack_id")
      .then((id) => loadPack(id))
      .catch(() => loadPack(null));
  }, [loadPack]);

  // Listen to live settings updates from settings window
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<AppSettings>("settings-updated", (event) => {
      setSettings(event.payload);
      setScale(event.payload.scale);
      setMuted(event.payload.muted);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // 自动隐藏气泡（队列里其余的通知会依次补上）
  useEffect(() => {
    if (!bubble) return;
    const t = window.setTimeout(() => {
      setBubbleQueue((q) => (q.length && q[0]?.id === bubble.id ? q.slice(1) : q));
    }, bubble.ttlMs ?? 5500);
    return () => window.clearTimeout(t);
  }, [bubble]);

  const enqueueBubble = useCallback((msg: Omit<BubbleMsg, "id">) => {
    const id = bubbleIdRef.current++;
    setBubbleQueue((q) => {
      const next: BubbleMsg = { ...msg, id };
      // 说话气泡可以顶掉上一条说话气泡，但不打断正在展示的通知
      if (msg.kind === "chat" && q.length > 0 && q[0].kind === "chat") {
        return [next, ...q.slice(1)];
      }
      return [...q, next].slice(-6);
    });
  }, []);

  const say = useCallback(
    (text: string, ttlMs = 2600) => {
      const who = speakerRef.current;
      const body = text.split("{name}").join(who);
      enqueueBubble({ title: who, body, ttlMs, kind: "chat" });
    },
    [enqueueBubble]
  );

  const playStateAudio = useCallback((action?: string) => {
    if (mutedRef.current || !action) return;
    const spec = manifestRef.current?.states[action];
    if (!spec?.audio) return;
    try {
      audioRef.current?.pause();
      const el = new Audio(`${packBaseRef.current}/${spec.audio}`);
      el.volume = Math.min(1, Math.max(0, spec.volume ?? 0.7));
      audioRef.current = el;
      void el.play().catch(() => {});
    } catch {
      // ignore autoplay failures
    }
  }, []);

  const playAction = useCallback(
    (action: string | undefined, durationMs: number, opts?: { silent?: boolean }) => {
      const states = manifestRef.current?.states;
      if (!states) return;
      const fallback = states["00_待机"] ? "00_待机" : Object.keys(states)[0];
      const target = action && states[action] ? action : fallback;
      if (!target || !states[target]) return;
      if (target !== "08_走路") setPatrolEnabled(false);
      setCurrentAction(target);
      if (!opts?.silent) playStateAudio(target);
      if (restoreTimerRef.current) window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = window.setTimeout(() => {
        setCurrentAction(fallback ?? "00_待机");
      }, durationMs);
    },
    [playStateAudio]
  );

  const selectAction = useCallback(
    (id: string) => {
      if (restoreTimerRef.current) window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = undefined;
      lastInteractRef.current = Date.now();
      const walking = id === "08_走路";
      setPatrolEnabled(walking);
      setCurrentAction(id);
      playStateAudio(id);
      setActionUsage((prev) => {
        const next = { ...prev, [id]: (prev[id] ?? 0) + 1 };
        try {
          localStorage.setItem(USAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore storage quota
        }
        return next;
      });
      setMenuOpen(false);
      setInboxOpen(false);
    },
    [playStateAudio]
  );

  /** 投递随手记到内置助理（/api/pet/input：先落库 202，再轮询抽取结果） */
  const sendNoteToAssistant = useCallback(
    async (raw: string) => {
      const s = settingsRef.current;
      if (!s?.assistantEnabled || !s.assistantUrl?.trim()) {
        say("请先在设置里开启内置助理～", 3600);
        return;
      }
      try {
        const resText = await invoke<string>("assistant_send_note", {
          baseUrl: s.assistantUrl,
          content: raw,
        });
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(resText) as Record<string, unknown>;
        } catch {
          // ignore non-JSON
        }
        if (parsed.queued) {
          playAction("04_挨打", 2400);
          say("助理暂时离线，这条已暂存，恢复后自动送达～", 4600);
          return;
        }
        const requestId =
          typeof parsed.requestId === "string" ? parsed.requestId : "";
        playAction("03_开心", 2200);
        say("记好啦，正在整理…", 3200);
        if (!requestId) return;

        // 轮询异步抽取结果（最多约 16 秒）
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 800));
          try {
            const resultText = await invoke<string>("assistant_input_result", {
              baseUrl: s.assistantUrl,
              requestId,
            });
            const result = JSON.parse(resultText) as {
              status?: string;
              error?: string;
              outcome?: {
                calendarEventId?: string | null;
                createdFocusId?: string | null;
                updatedFocusId?: string | null;
                record?: { summary?: string | null };
              };
            };
            if (result.status === "pending") continue;
            if (result.status === "failed") {
              playAction("04_挨打", 2400);
              say(
                `记下了，但整理没成功：${(result.error || "未知原因").slice(0, 60)}`,
                5200
              );
              return;
            }
            const extracted: string[] = [];
            if (result.outcome?.calendarEventId) extracted.push("日程");
            if (result.outcome?.createdFocusId || result.outcome?.updatedFocusId)
              extracted.push("关注事项");
            if (extracted.length > 0) {
              playAction("03_开心", 2400);
              say(`还顺便提取了${extracted.join("、")}～`, 4200);
            } else if (result.outcome?.record?.summary) {
              say(`已整理：${String(result.outcome.record.summary).slice(0, 40)}`, 4200);
            }
            return;
          } catch {
            // 网络抖动：继续轮询
          }
        }
      } catch (err) {
        const msg = String(err);
        console.warn("assistant_send_note failed:", msg);
        playAction("04_挨打", 2600);
        say(`没连上助理：${msg}`, 6000);
      }
    },
    [say, playAction]
  );

  /** 双击或按钮输入框发送：支持 AI 聊天与随手记投递 */
  const sendChat = useCallback(async () => {
    const value = chatText.trim();
    if (!value || chatBusy) return;
    setChatBusy(true);
    setChatOpen(false);
    setChatText("");
    try {
      const s = settingsRef.current;
      const forceNote = chatMode === "note";
      const prefixNote =
        Boolean(s?.assistantEnabled) &&
        (value.startsWith("记：") || value.startsWith("记:") || value.startsWith("# "));
      if (forceNote || prefixNote) {
        const cleaned = prefixNote
          ? value.replace(/^(记：|记:|#\s+)/, "").trim()
          : value;
        if (cleaned) {
          await sendNoteToAssistant(cleaned);
        }
        return;
      }
      const got = await invoke<ChatReply>("chat_with_pet", { text: value });
      const reply = got.reply.trim();
      if (reply) say(reply, 4200);
      if (got.action) playAction(got.action, 3400);
    } catch (err) {
      // 之前这里静默降级，导致「配置好了但没效果」；现在把原因说出来
      const msg = String(err);
      console.warn("chat_with_pet failed:", msg);
      playAction("04_挨打", 2600);
      say(`唔…${msg}`, 6000);
    } finally {
      setChatBusy(false);
    }
  }, [chatText, chatBusy, chatMode, say, playAction, sendNoteToAssistant]);

  const pushInbox = useCallback((item: Omit<InboxItem, "id" | "ts" | "read">) => {
    setInbox((prev) =>
      [
        {
          ...item,
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          ts: Date.now(),
          read: false,
        },
        ...prev,
      ].slice(0, INBOX_LIMIT)
    );
  }, []);

  const triggerTemporaryAction = useCallback(
    (
      action: string | undefined,
      durationMs: number,
      title: string,
      body: string,
      extra?: { actions?: BubbleAction[]; source?: string; appId?: string }
    ) => {
      if (!mutedRef.current) playChime();
      lastInteractRef.current = Date.now();
      enqueueBubble({
        title,
        body,
        ttlMs: durationMs,
        kind: "notify",
        actions: extra?.actions,
        source: extra?.source,
        appId: extra?.appId,
      });
      playAction(action, durationMs);
    },
    [enqueueBubble, playAction]
  );

  const patchSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      invoke<AppSettings>("save_settings", { next }).catch(() => {});
      return next;
    });
  }, []);

  // —— L2 状态与记忆 ——
  const persistStats = useCallback((mut: (s: PetStats) => void) => {
    const next = decayStats(statsRef.current);
    mut(next);
    statsRef.current = next;
    try {
      localStorage.setItem(STATS_KEY, JSON.stringify(next));
    } catch {
      // ignore quota / privacy mode
    }
  }, []);

  const recordMemory = useCallback((kind: string, text: string, weight = 1) => {
    invoke("memory_add", { kind, text, weight }).catch(() => {});
  }, []);

  const startPomodoro = useCallback(() => {
    const ends = Date.now() + 25 * 60 * 1000;
    setPomoEndsAt(ends);
    invoke("set_pomodoro_ends_at", { value: ends }).catch(() => {});
  }, []);

  const cancelPomodoro = useCallback(() => {
    setPomoEndsAt(null);
    invoke("set_pomodoro_ends_at", { value: null }).catch(() => {});
  }, []);

  const triggerBounce = useCallback(() => {
    window.clearTimeout(bounceTimerRef.current);
    setBouncing(false);
    window.requestAnimationFrame(() => {
      setBouncing(true);
      bounceTimerRef.current = window.setTimeout(() => setBouncing(false), 380);
    });
  }, []);

  const spawnParticle = useCallback(
    (symbol: string, tone: FloatingParticle["tone"] = "warm") => {
      const id = particleIdRef.current++;
      const offsetX = Math.round((Math.random() - 0.5) * 38);
      setParticles((prev) => [...prev.slice(-4), { id, symbol, tone, offsetX }]);
      window.setTimeout(() => {
        setParticles((prev) => prev.filter((p) => p.id !== id));
      }, 900);
    },
    []
  );

  const keepBarVisible = useCallback(() => {
    window.clearTimeout(barHideTimerRef.current);
    setBarVisible(true);
  }, []);

  const scheduleBarHide = useCallback(() => {
    window.clearTimeout(barHideTimerRef.current);
    barHideTimerRef.current = window.setTimeout(() => {
      setBarVisible(false);
    }, 420);
  }, []);

  // 持久化微待办
  useEffect(() => {
    try {
      localStorage.setItem(TODOS_STORAGE_KEY, JSON.stringify(todos));
    } catch {
      // 忽略存储限制
    }
  }, [todos]);

  // 番茄钟白噪音（Web Audio 合成柔和雨声/暖风，零外部文件、受静音/隐身控制）
  useEffect(() => {
    const shouldPlay =
      pomoSec !== null && ambientOn && !muted && !petHidden && !isQuietNow(settings);
    if (!shouldPlay) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    let closed = false;
    const ctx = new AudioCtx();
    const bufferSize = ctx.sampleRate * 2;
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    // 粉红/布朗混合噪声，听感接近轻柔雨声
    let lastOut = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.03 * white) / 1.03;
      data[i] = lastOut * 2.4;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 720;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.05, ctx.currentTime + 1.0);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start();

    return () => {
      if (closed) return;
      closed = true;
      try {
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
        window.setTimeout(() => {
          try {
            src.stop();
            void ctx.close();
          } catch {
            // ignore
          }
        }, 280);
      } catch {
        try {
          void ctx.close();
        } catch {
          // ignore
        }
      }
    };
  }, [pomoSec !== null, ambientOn, muted, petHidden, settings]);

  // 番茄钟：每秒刷新一次显示，归零时结算（只结算一次）
  useEffect(() => {
    if (!pomoEndsAt) return;
    const id = window.setInterval(() => setPomoTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [pomoEndsAt]);

  useEffect(() => {
    if (!pomoEndsAt || pomoSec === null || pomoSec > 0) return;
    if (pomoSettledRef.current === pomoEndsAt) return;
    pomoSettledRef.current = pomoEndsAt;
    setPomoEndsAt(null);
    invoke("set_pomodoro_ends_at", { value: null }).catch(() => {});
    persistStats((s) => {
      if (s.pomodoroDate !== dayKey()) {
        s.pomodoroDate = dayKey();
        s.pomodoroToday = 0;
      }
      s.pomodoroToday += 1;
      s.mood = clamp(s.mood + 6, 0, 100);
      s.energy = clamp(s.energy + 4, 0, 100);
      if (s.pomodoroToday === 3) {
        recordMemory("pomodoro", "今天你已经完成 3 个番茄钟了。", 2);
      }
    });
    triggerTemporaryAction("03_开心", 7000, "番茄钟完成", "专注时间到！起来喝口水休息一下吧~");
  }, [pomoSec, pomoEndsAt, patchSettings, persistStats, recordMemory, triggerTemporaryAction]);

  // Webhook 通知：静默时段只入箱，不弹气泡不发音
  const handleNotify = useCallback(
    (payload: NotifyPayload) => {
      const quiet = isQuietNow(settingsRef.current);
      if (payload.action === "05_生气") {
        persistStats((s) => {
          if (s.failureDate !== dayKey()) {
            s.failureDate = dayKey();
            s.failureToday = 0;
          }
          s.failureToday += 1;
          s.mood = clamp(s.mood - 3, 0, 100);
          if (s.failureToday === 3) {
            recordMemory("failure_streak", "今天已经有 3 次出问题了。", 2);
          }
        });
      }
      const appId = payload.appId ?? undefined;
      pushInbox({
        title: payload.title ?? "桌面提醒",
        body: payload.body,
        source: payload.source,
        appId,
        actions: payload.actions ?? undefined,
      });
      if (quiet || hiddenRef.current) return;
      triggerTemporaryAction(
        payload.action ?? "06_我是最牛的AI",
        payload.durationMs ?? 6000,
        payload.title ?? "桌面提醒",
        payload.body,
        { actions: payload.actions ?? undefined, source: payload.source, appId }
      );
    },
    [pushInbox, triggerTemporaryAction, persistStats, recordMemory]
  );

  // Listen to Webhook notifications & Tray actions
  useEffect(() => {
    const unlisteners: Array<() => void> = [];

    listen<NotifyPayload>("pet-notify", (event) => {
      handleNotify(event.payload);
    }).then((fn) => unlisteners.push(fn));

    listen<string>("tray-action", async (event) => {
      const act = event.payload;
      if (act === "test_notify") {
        handleNotify({
          title: "测试提醒",
          body: "Webhook 提醒通道、收件箱与提示音工作正常！",
          action: "03_开心",
          durationMs: 5500,
          source: "tray",
          actions: [{ label: "打开系统通知设置", url: "ms-settings:notifications" }],
        });
      } else if (act === "win_notify") {
        try {
          const st = await invoke<{ supported: boolean; status: string; message: string }>(
            "enable_win_notify"
          );
          enqueueBubble({
            title: "Windows 系统通知接管",
            body: st.message,
            ttlMs: 6000,
            kind: "notify",
          });
        } catch (err) {
          enqueueBubble({ title: "系统通知接管", body: String(err), ttlMs: 5000, kind: "notify" });
        }
      } else if (act === "toggle_pomodoro") {
        const running = pomoEndsAtRef.current !== null;
        if (running) {
          cancelPomodoro();
        } else {
          startPomodoro();
        }
        enqueueBubble({
          title: "番茄钟",
          body: running ? "已取消番茄钟。" : "已开启 25 分钟专注计时！",
          ttlMs: 3000,
          kind: "notify",
        });
      } else if (act === "reset_pack") {
        // 与换肤共用 pack-changed 通道，避免重复加载
        try {
          await invoke("reset_bundled_petpack");
        } catch (err) {
          enqueueBubble({ title: "恢复失败", body: String(err), ttlMs: 3000, kind: "notify" });
        }
      } else if (act === "toggle_patrol") {
        setPatrolEnabled((prev) => {
          const next = !prev;
          setCurrentAction(next ? "08_走路" : "00_待机");
          enqueueBubble({
            title: "巡逻模式",
            body: next
              ? `${speakerRef.current}开始在桌面巡逻啦~`
              : `${speakerRef.current}停下来休息了。`,
            ttlMs: 3000,
            kind: "notify",
          });
          return next;
        });
      } else if (manifestRef.current?.states[act]) {
        selectAction(act);
      }
    }).then((fn) => unlisteners.push(fn));

    listen("pet-hidden", () => {
      hiddenRef.current = true;
      setPetHidden(true);
    }).then((fn) => unlisteners.push(fn));

    // 从隐身/全屏隐藏恢复时，把积压的通知说一句
    listen("pet-restored", () => {
      hiddenRef.current = false;
      setPetHidden(false);
      const pending = inboxItemsRef.current.filter((item) => !item.read).length;
      if (pending > 0) {
        enqueueBubble({
          title: `${speakerRef.current}回来了`,
          body: `隐身期间收到 ${pending} 条通知，都在收件箱里。`,
          ttlMs: 5000,
          kind: "notify",
        });
      }
    }).then((fn) => unlisteners.push(fn));

    // 角色切换唯一通道：设置窗口导入/切换/删除、拖入、市场安装都汇聚到这里。
    // 后端切换成功后统一发出 pack-changed（载荷为角色 id，空串表示回到内置），
    // 前端只在这里加载 manifest 与提示，其他入口不再各自 load，避免多通道竞态。
    listen<string>("pack-changed", async (event) => {
      const id = event.payload;
      const custom = Boolean(id) && id !== "__bundled__";
      const loaded = await loadPack(custom ? id : null);
      if (!loaded) return; // 被更新的加载取代，或加载失败
      setPatrolEnabled(false);
      // 动作兜底：优先 00_待机，否则取新 manifest 的第一个动作，不硬编码
      const fallback = loaded.states["00_待机"] ? "00_待机" : Object.keys(loaded.states)[0];
      setCurrentAction(fallback ?? "00_待机");
      const name = getSpeakerName(loaded);
      enqueueBubble({
        title: `${name}换装完成`,
        body: custom ? `已换上「${name}」，看看合不合身。` : `已回到内置的${name}。`,
        ttlMs: 3200,
        kind: "notify",
      });
    }).then((fn) => unlisteners.push(fn));

    // Drag & drop .petpack hot-reload
    getCurrentWindow()
      .onDragDropEvent(async (event) => {
        if (event.payload.type === "drop") {
          const file = event.payload.paths.find((p) => p.toLowerCase().endsWith(".petpack"));
          if (file) {
            try {
              // 只负责导入；加载/切动作/气泡统一由 pack-changed 处理，避免双通道竞态
              await invoke("import_petpack", { path: file });
            } catch (err) {
              enqueueBubble({ title: "导入失败", body: String(err), ttlMs: 4500, kind: "notify" });
            }
          }
        }
      })
      .then((fn) => unlisteners.push(fn));

    return () => {
      unlisteners.forEach((fn) => fn());
    };
  }, [
    enqueueBubble,
    handleNotify,
    loadPack,
    selectAction,
    startPomodoro,
    cancelPomodoro,
  ]);

  // Preload & play sprite animation loop on Canvas
  useEffect(() => {
    if (!manifest) return;
    const spec = manifest.states[currentAction] ?? manifest.states["00_待机"];
    if (!spec) return;

    let cancelled = false;
    let timer: number | undefined;
    let frameIdx = 0;
    const mirror = facingLeft && MIRRORABLE.has(currentAction);

    const getImg = (url: string): Promise<HTMLImageElement> => {
      const cached = imageCacheRef.current.get(url);
      if (cached && cached.complete) return Promise.resolve(cached);
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => {
          imageCacheRef.current.set(url, img);
          resolve(img);
        };
        img.onerror = reject;
        img.src = url;
      });
    };

    const renderLoop = async () => {
      if (cancelled) return;
      const file = spec.frames[frameIdx % spec.frames.length];
      const url = `${packBaseUrl}/${spec.dir}/${file}`;
      try {
        const img = await getImg(url);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (canvas) {
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.save();
            if (mirror) {
              ctx.translate(canvas.width, 0);
              ctx.scale(-1, 1);
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            ctx.restore();
            frameUrlRef.current = url;
            mirrorRef.current = mirror;
          }
        }
      } catch {
        // ignore transient errors
      }

      const wait = spec.durationsMs[frameIdx % spec.durationsMs.length] ?? 180;
      frameIdx = (frameIdx + 1) % spec.frames.length;
      if (!spec.loop && frameIdx === 0) {
        setCurrentAction("00_待机");
        return;
      }
      timer = window.setTimeout(renderLoop, wait);
    };

    renderLoop();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [manifest, packBaseUrl, currentAction, facingLeft]);

  // Patrol movement across desktop when patrolEnabled is true
  useEffect(() => {
    if (!patrolEnabled) return;
    let dir = facingRef.current ? -1 : 1;
    const interval = window.setInterval(async () => {
      try {
        const hitEdge = await invoke<boolean>("step_patrol_window", { dx: dir * 6 });
        if (hitEdge) {
          dir = -dir;
          setFacingLeft(dir < 0);
        }
      } catch {
        // ignore
      }
    }, 90);
    return () => window.clearInterval(interval);
  }, [patrolEnabled]);

  // 空闲自主行为：白天随机小动作 + 偶尔独白，夜里自动睡觉。
  // 判据有两层：systemIdleRef（键鼠）决定「你在不在」，lastInteractRef（碰宠物）只决定「要不要换个花样」。
  useEffect(() => {
    if (!settings?.idleEnabled) return;
    const idleMs = Math.max(30, settings.idleAfterSec) * 1000;

    /** 独白预算：工作时段 10~20 分钟一句，每小时 ≤3 句、每天 ≤20 句 */
    const canTalk = (now: number): boolean => {
      const b = idleTalkRef.current;
      const d = new Date(now);
      const hourKey = `${dayKey(d)}-${d.getHours()}`;
      const today = dayKey(d);
      if (b.hourKey !== hourKey) {
        b.hourKey = hourKey;
        b.hourCount = 0;
      }
      if (b.dayKey !== today) {
        b.dayKey = today;
        b.dayCount = 0;
      }
      if (b.hourCount >= 3 || b.dayCount >= 20) return false;
      if (now - b.lastAt < 10 * 60 * 1000) return false;
      return true;
    };

    const commitTalk = (now: number) => {
      const b = idleTalkRef.current;
      b.lastAt = now;
      b.hourCount += 1;
      b.dayCount += 1;
    };

    const tick = () => {
      if (pressRef.current || draggingRef.current) return;
      if (bubbleQueue.length > 0 || menuOpen || inboxOpen || patrolRef.current) return;
      if (currentAction !== "00_待机") return;
      if (hiddenRef.current) return;
      if (isQuietNow(settingsRef.current)) return;

      const now = Date.now();
      const systemIdle = systemIdleRef.current;
      const sinceTouch = now - lastInteractRef.current;
      const away = systemIdle >= 300; // ≥5 分钟无键鼠输入 = 离开座位
      const busy = !away && systemIdle < 60; // 一分钟内还在敲 = 在忙

      // 番茄钟：专注时不打扰，只做极低频的静默陪伴（伸懒腰 / 深呼吸）
      if (pomoSec !== null) {
        if (sinceTouch < idleMs) return;
        if (now - lastIdlePlayRef.current < 5 * 60 * 1000) return;
        const pool = ["01_吃饭", "03_开心", "06_我是最牛的AI"].filter(
          (a) => manifestRef.current?.states[a]
        );
        if (pool.length === 0) return;
        lastIdlePlayRef.current = now;
        playAction(randomOf(pool), 4200, { silent: true });
        return;
      }

      // 在忙：只在碰宠物后的一小段时间内允许「自己玩」，且绝不说话
      if (busy) {
        if (sinceTouch < idleMs) return;
        if (now - lastIdlePlayRef.current < 90 * 1000) return;
        lastIdlePlayRef.current = now;
        const s = decayStats(statsRef.current);
        const pool = s.energy < 30 ? ["02_睡觉"] : ["01_吃饭", "00_待机"];
        const available = pool.filter((a) => manifestRef.current?.states[a]);
        if (available.length === 0) return;
        playAction(randomOf(available), 5000 + Math.random() * 4000, { silent: true });
        return;
      }

      // 离开座位：自己睡 / 发呆，不做表演动作，避免回来时看到诡异的定格
      if (away) {
        if (now - lastIdlePlayRef.current < 3 * 60 * 1000) return;
        if (settings.nightSleep || systemIdle >= 600) {
          lastIdlePlayRef.current = now;
          playAction("02_睡觉", 600000, { silent: true });
        }
        return;
      }

      // 在座但没在动（思考 / 看文档）：这才是「陪伴」的主场
      if (sinceTouch < idleMs) return;
      if (now - lastIdlePlayRef.current < 25 * 1000) return;

      const s = decayStats(statsRef.current);
      const hour = new Date().getHours();
      const night = settings.nightSleep && (hour >= 23 || hour < 7);
      if (night) {
        if (now - lastIdlePlayRef.current < 60 * 1000) return;
        lastIdlePlayRef.current = now;
        playAction("02_睡觉", 600000, { silent: true });
        return;
      }

      const pool: string[] = [];
      if (s.energy < 25) {
        pool.push("02_睡觉", "02_睡觉", "02_睡觉");
      } else if (s.energy < 55) {
        pool.push("01_吃饭", "00_待机", "00_待机");
      } else {
        pool.push("03_开心", "07_跳舞", "01_吃饭", "06_我是最牛的AI");
      }
      if (s.mood < 40) pool.push("00_待机", "00_待机");
      if (s.clingy > 65) pool.push("06_我是最牛的AI");

      const available = pool.filter((a) => manifestRef.current?.states[a]);
      if (available.length === 0) return;
      lastIdlePlayRef.current = now;
      persistStats((st) => {
        st.energy = clamp(st.energy - 1.5, 0, 100);
      });

      // 让动作开口：只在「在座但没动」这一档说话，其余档一律静默
      if (canTalk(now) && Math.random() < 0.6) {
        const line = pickIdleLine(s);
        if (line) {
          commitTalk(now);
          playAction(randomOf(available), 5200, { silent: true });
          say(line, 4200);
          return;
        }
      }
      playAction(randomOf(available), 5000 + Math.random() * 4000, { silent: true });
    };

    const interval = window.setInterval(tick, 4000);
    return () => window.clearInterval(interval);
  }, [
    settings,
    bubbleQueue.length,
    menuOpen,
    inboxOpen,
    pomoSec,
    currentAction,
    playAction,
    persistStats,
    say,
  ]);

  // 久坐提醒：连续在座 ≥50 分钟且没离开，走现有通知链路提醒一次（每小时 ≤1 次）
  useEffect(() => {
    if (!settings?.idleEnabled) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      if (hiddenRef.current || isQuietNow(settingsRef.current)) return;
      // 一分钟没输入就不算在座，计时清零；有输入才重新起算
      if (systemIdleRef.current >= 60) {
        activeSinceRef.current = 0;
        return;
      }
      if (!activeSinceRef.current) {
        activeSinceRef.current = now;
        return;
      }
      if (now - activeSinceRef.current < 50 * 60 * 1000) return;
      if (now - lastStandRef.current < 60 * 60 * 1000) return;
      lastStandRef.current = now;
      activeSinceRef.current = now; // 从提醒时刻重新计时，避免连环触发
      handleNotify({
        title: "起来动一动",
        body: "已经坐了一个小时啦，站起来走走再回来吧。",
        action: "03_开心",
        durationMs: 6000,
        source: "idle",
      });
    }, 60_000);
    return () => window.clearInterval(id);
  }, [settings, handleNotify]);

  // 定时提醒：进入生效时段后按间隔重复触发，复用 handleNotify（勿扰 / 隐身自动只入收件箱）
  useEffect(() => {
    const id = window.setInterval(() => {
      const s = settingsRef.current;
      if (!s?.reminders?.length) return;
      const now = Date.now();
      const d = new Date(now);
      const last = reminderLastRef.current;
      let changed = false;
      for (const r of s.reminders) {
        if (!r.enabled || !reminderInWindow(r, d)) continue;
        const winStart = windowStartMs(r, d);
        const prev = last[r.id];
        // 锚点：上次触发与今天窗口起点取较大者；从未触发则从「现在或今天窗口起点」起算一个间隔
        const anchor =
          prev === undefined
            ? winStart === null
              ? now
              : Math.max(now, winStart)
            : Math.max(prev, winStart ?? prev);
        const due = anchor + Math.max(1, r.intervalMin) * 60_000;
        if (now < due) continue;
        last[r.id] = now;
        changed = true;
        handleNotify({
          title: "⏰ 定时提醒",
          body: r.message,
          action: r.action || "03_开心",
          durationMs: 6000,
          source: "reminder",
        });
      }
      if (changed) {
        // 清理已被删除提醒的残留记录
        for (const key of Object.keys(last)) {
          if (!s.reminders.some((r) => r.id === key)) delete last[key];
        }
        try {
          localStorage.setItem(REMINDER_LAST_KEY, JSON.stringify(last));
        } catch {
          /* 存储不可用时本次触发仍然生效 */
        }
      }
    }, 10_000);
    return () => window.clearInterval(id);
  }, [handleNotify]);

  // L4 仪式：早安 / 收工 / 深夜劝睡（每天各一次，勿扰时跳过）
  useEffect(() => {
    if (!settings) return;
    const id = window.setInterval(() => {
      if (hiddenRef.current || isQuietNow(settingsRef.current)) return;
      if (bubbleQueue.length > 0 || menuOpen || inboxOpen || patrolRef.current) return;
      const now = new Date();
      const hour = now.getHours();
      const today = dayKey(now);
      const s = decayStats(statsRef.current);
      // 「收工」看的是你离开座位（系统空闲），而不是多久没碰宠物
      const idleFor = Math.max(
        Date.now() - lastInteractRef.current,
        systemIdleRef.current * 1000
      );

      if (s.lastNight !== today && (hour >= 23 || hour < 5)) {
        persistStats((st) => {
          st.lastNight = today;
        });
        recordMemory("late_night", "你最近总是很晚还在。", 2);
        enqueueBubble({
          title: "夜深了",
          body: "我先睡啦，你也早点休息。",
          ttlMs: 5200,
          kind: "chat",
        });
        playAction("02_睡觉", 600000, { silent: true });
        return;
      }

      if (hour >= 5 && hour < 11 && s.lastMorning !== today) {
        persistStats((st) => {
          st.lastMorning = today;
          st.mood = clamp(st.mood + 3, 0, 100);
        });
        enqueueBubble({ title: "早安", body: "新的一天，慢慢来。", ttlMs: 4200, kind: "chat" });
        playAction("03_开心", 2400, { silent: true });
        return;
      }

      if (hour >= 18 && hour < 21 && s.lastWrap !== today && idleFor > 5 * 60000) {        persistStats((st) => {
          st.lastWrap = today;
        });
        enqueueBubble({
          title: "收工",
          body: "今天到这儿吧，剩下的明天再说。",
          ttlMs: 5200,
          kind: "chat",
        });
        playAction("06_我是最牛的AI", 3000, { silent: true });
      }
    }, 30000);
    return () => window.clearInterval(id);
  }, [
    settings,
    bubbleQueue.length,
    menuOpen,
    inboxOpen,
    enqueueBubble,
    playAction,
    persistStats,
    recordMemory,
  ]);

  // L3 记忆召回：每天最多一次，只在白天、长时间空闲、非勿扰时
  useEffect(() => {
    if (!settings?.memoryEnabled) return;
    const id = window.setInterval(async () => {
      if (hiddenRef.current || isQuietNow(settingsRef.current)) return;
      if (bubbleQueue.length > 0 || menuOpen || inboxOpen) return;
      if (pomoEndsAtRef.current) return;
      const now = new Date();
      const hour = now.getHours();
      if (hour < 9 || hour >= 22) return;
      if (Date.now() - lastInteractRef.current < 10 * 60000) return;
      const today = dayKey(now);
      if (decayStats(statsRef.current).lastRecall === today) return;
      try {
        const items = await invoke<MemoryItem[]>("memory_list");
        const threeDays = 3 * 24 * 60 * 60 * 1000;
        const candidate = items
          .filter(
            (m) =>
              m.weight >= 2 &&
              (!m.recalledAt || Date.now() - m.recalledAt > threeDays)
          )
          .sort((a, b) => b.weight - a.weight || b.ts - a.ts)[0];
        if (!candidate) return;
        persistStats((st) => {
          st.lastRecall = today;
        });
        enqueueBubble({ title: "我记得", body: candidate.text, ttlMs: 5400, kind: "chat" });
        playAction("06_我是最牛的AI", 3000, { silent: true });
        invoke("memory_mark_recalled", { id: candidate.id }).catch(() => {});
      } catch {
        // 记忆不可用时静默跳过
      }
    }, 120000);
    return () => window.clearInterval(id);
  }, [
    settings,
    bubbleQueue.length,
    menuOpen,
    inboxOpen,
    enqueueBubble,
    playAction,
    persistStats,
  ]);

  // 穿透判定：按帧缓存 alpha 遮罩，避免每次移动都读像素
  const getAlphaMask = useCallback((url: string): Uint8Array | null => {
    if (!url) return null;
    const cache = alphaMaskRef.current;
    const cached = cache.get(url);
    if (cached) return cached;
    const img = imageCacheRef.current.get(url);
    if (!img || !img.complete) return null;
    try {
      const off = document.createElement("canvas");
      off.width = 340;
      off.height = 340;
      const ctx = off.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, 340, 340);
      const data = ctx.getImageData(0, 0, 340, 340).data;
      const mask = new Uint8Array(340 * 340);
      for (let i = 0; i < mask.length; i += 1) mask[i] = data[i * 4 + 3];
      if (cache.size > 120) cache.clear();
      cache.set(url, mask);
      return mask;
    } catch {
      return null;
    }
  }, []);

  // 系统空闲：Rust 每 5s 报一次「距上次键鼠输入过了多久」。
  // 这是「在忙 / 不在座位」的唯一判据，比「多久没碰桌宠」准得多。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<number>("system-idle", (event) => {
      const idle = Number(event.payload) || 0;
      const prev = systemIdleRef.current;
      systemIdleRef.current = idle;
      const now = Date.now();
      const AWAY_SECS = 300; // ≥5 分钟无输入 = 离开座位
      const BACK_GRACE = 30; // 回来后 30s 内不说话，别在刚坐下时砸一句

      if (idle >= AWAY_SECS) {
        // idle 是「距上次键鼠输入的秒数」，据此反推最后活跃时刻，
        // 这样离开时长 = now - awaySince，不会因为轮询间隔而低估。
        if (prev < AWAY_SECS) awaySinceRef.current = now - idle * 1000;
        activeSinceRef.current = 0;
        return;
      }

      // 回到座位
      const wasAway = prev >= AWAY_SECS;
      if (wasAway) {
        const awayMs = awaySinceRef.current ? now - awaySinceRef.current : 0;
        awaySinceRef.current = 0;
        activeSinceRef.current = now;
        if (
          awayMs >= AWAY_SECS * 1000 &&
          !hiddenRef.current &&
          !isQuietNow(settingsRef.current) &&
          now - lastWelcomeRef.current > 30 * 60 * 1000
        ) {
          lastWelcomeRef.current = now;
          window.setTimeout(() => {
            if (hiddenRef.current) return;
            say(pickWelcomeBackLine(), 4200);
            playAction("03_开心", 2600, { silent: true });
            spawnParticle("♥", "warm");
          }, BACK_GRACE * 1000);
        }
        return;
      }

      if (!activeSinceRef.current) activeSinceRef.current = now;
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, [say, playAction, spawnParticle]);

  // Global cursor polling from Rust: 像素级穿透 + 跟随朝向 + 摸头反应
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<[number, number, boolean]>("global-cursor", (event) => {
      const [lx, ly, inside] = event.payload;
      let uiHit = false;
      let alpha = 0;
      let overPet = false;
      let headZone = false;

      const hitRect = (el: HTMLElement | null) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return lx >= r.left && lx <= r.right && ly >= r.top && ly <= r.bottom;
      };

      if (inside) {
        uiHit =
          hitRect(bubbleRef.current) ||
          hitRect(quickBarRef.current) ||
          hitRect(menuRef.current) ||
          hitRect(moreRef.current) ||
          hitRect(pomoRef.current) ||
          hitRect(inboxRef.current) ||
          hitRect(todoRef.current) ||
          hitRect(chatRef.current);

        const canvas = canvasRef.current;
        if (!uiHit && canvas) {
          const rect = canvas.getBoundingClientRect();
          const cx = Math.floor(((lx - rect.left) / rect.width) * canvas.width);
          const cy = Math.floor(((ly - rect.top) / rect.height) * canvas.height);
          if (cx >= 0 && cy >= 0 && cx < canvas.width && cy < canvas.height) {
            const mask = getAlphaMask(frameUrlRef.current);
            if (mask) {
              const mx = mirrorRef.current ? canvas.width - 1 - cx : cx;
              alpha = mask[cy * canvas.width + mx] ?? 0;
              overPet = alpha > 10;
              headZone = overPet && cy < canvas.height * 0.45;
            }
          }
        }

        const follow = settingsRef.current?.followCursor;
        if (follow && canvasRef.current) {
          // 不必先压到角色像素上：鼠标进入窗口或靠近边缘就转过来看你，
          // 「它注意到我」的暗示最强，代价几乎为零。
          const rect = canvasRef.current.getBoundingClientRect();
          const nearEdge =
            lx >= rect.left - 120 &&
            lx <= rect.right + 120 &&
            ly >= rect.top - 120 &&
            ly <= rect.bottom + 120;
          if (overPet || nearEdge) {
            const dx = lx - (rect.left + rect.width / 2);
            if (Math.abs(dx) > 24) {
              const sign = dx < 0 ? -1 : 1;
              if (faceSignRef.current !== sign) {
                faceSignRef.current = sign;
                setFacingLeft(sign < 0);
              }
            }
          }
        }

        if (
          follow &&
          headZone &&
          !pressRef.current &&
          !patrolRef.current &&
          Date.now() - lastPetRef.current > 12000
        ) {
          lastPetRef.current = Date.now();
          lastInteractRef.current = Date.now();
          persistStats((s) => {
            s.mood = clamp(s.mood + 6, 0, 100);
            s.clingy = clamp(s.clingy + 4, 0, 100);
          });
          playAction("03_开心", 1800, { silent: true });
          spawnParticle("♥", "warm");
        }
      }

      if (uiHit || overPet) {
        keepBarVisible();
      } else {
        scheduleBarHide();
      }

      const shouldIgnore = !(uiHit || overPet);
      if (shouldIgnore !== ignoreCursorRef.current) {
        ignoreCursorRef.current = shouldIgnore;
        invoke("set_ignore_cursor", { ignore: shouldIgnore }).catch(() => {});
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, [playAction, getAlphaMask, persistStats]);

  // —— 点击 / 连点 / 双击：用 120ms 的拖拽阈值把「按住拖动」和「点击」区分开 ——
  const beginDrag = useCallback(() => {
    draggingRef.current = true;
    getCurrentWindow()
      .startDragging()
      .catch(() => {})
      .finally(() => {
        draggingRef.current = false;
      });
  }, []);

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    lastInteractRef.current = Date.now();
    pressRef.current = { x: e.clientX, y: e.clientY, moved: false };
    window.clearTimeout(dragTimerRef.current);
    dragTimerRef.current = window.setTimeout(() => {
      const p = pressRef.current;
      if (p && !p.moved) {
        p.moved = true;
        beginDrag();
      }
    }, 120);
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = pressRef.current;
    if (!p || p.moved) return;
    if (Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) > 6) {
      p.moved = true;
      window.clearTimeout(dragTimerRef.current);
      beginDrag();
    }
  };

  const handleStagePointerUp = () => {
    window.clearTimeout(dragTimerRef.current);
    const p = pressRef.current;
    pressRef.current = null;
    if (!p) return;
    if (p.moved) {
      triggerBounce();
      return;
    }

    lastInteractRef.current = Date.now();
    const now = Date.now();
    const streak = clickStreakRef.current;
    streak.count = now - streak.at < 700 ? streak.count + 1 : 1;
    streak.at = now;

    persistStats((s) => {
      s.clingy = clamp(s.clingy + 3, 0, 100);
      s.mood = clamp(s.mood + (streak.count <= 2 ? 2 : -4), 0, 100);
    });
    const mood = decayStats(statsRef.current).mood;

    if (streak.count >= 4) {
      playAction("05_生气", 2600);
      spawnParticle("💢", "angry");
      say("再戳我就生气了！", 3000);
    } else if (streak.count === 3) {
      playAction("04_挨打", 2200);
      spawnParticle("…", "angry");
      say("别戳啦…", 2600);
    } else if (streak.count === 2) {
      if (settingsRef.current?.chatEnabled || settingsRef.current?.assistantEnabled) {
        setChatMode(settingsRef.current?.chatEnabled ? "chat" : "note");
        setChatText("");
        setChatOpen(true);
        window.setTimeout(() => chatInputRef.current?.focus(), 0);
      } else {
        playAction("06_我是最牛的AI", 3400);
        spawnParticle("✦", "star");
        say(randomOf(DOUBLE_LINES), 4200);
      }
    } else if (mood < 35) {
      playAction("04_挨打", 1800);
      say("唔…想安静一会儿。", 2600);
    } else {
      playAction("03_开心", 1600);
      spawnParticle("✦", "warm");
      if (Math.random() < 0.4) say(randomOf(SINGLE_LINES), 2200);
    }
  };

  const handleStagePointerLeave = () => {
    if (pressRef.current && !pressRef.current.moved) {
      window.clearTimeout(dragTimerRef.current);
      pressRef.current = null;
    }
  };

  const formatPomo = (sec: number) => {
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  };

  const openExternal = (url?: string) => {
    if (!url) return;
    invoke("open_external", { url }).catch(() => {});
  };

  const focusSourceApp = (source?: string, appId?: string) => {
    if (!source && !appId) return;
    invoke<boolean>("focus_app", { source: source ?? null, appId: appId ?? null }).catch(() => {});
  };

  const jumpToNotificationTarget = (target: {
    actions?: BubbleAction[];
    source?: string;
    appId?: string;
  }) => {
    const link = target.actions?.find((a) => a.url);
    if (link?.url) {
      openExternal(link.url);
      return;
    }
    if (target.source || target.appId) {
      focusSourceApp(target.source, target.appId);
    }
  };

  const markAllRead = () => {
    setInbox((prev) => prev.map((item) => (item.read ? item : { ...item, read: true })));
  };

  const openInboxItem = (item: InboxItem) => {
    setInbox((prev) => prev.map((it) => (it.id === item.id ? { ...it, read: true } : it)));
    jumpToNotificationTarget(item);
  };

  const petPx = Math.round(340 * scale);
  const quiet = isQuietNow(settings);
  const bubbleCanJump = Boolean(
    bubble &&
      bubble.kind === "notify" &&
      (bubble.actions?.some((a) => a.url) || bubble.source || bubble.appId)
  );

  return (
    <div
      className="pet-root"
      onMouseEnter={keepBarVisible}
      onMouseLeave={scheduleBarHide}
    >
      {bubble && (
        <div
          ref={bubbleRef}
          className={bubbleCanJump ? "bubble clickable" : "bubble"}
          onClick={() => {
            if (!bubbleCanJump) return;
            jumpToNotificationTarget(bubble);
            setBubbleQueue((q) => q.slice(1));
          }}
        >
          <button
            className="bubble-close"
            onClick={(e) => {
              e.stopPropagation();
              setBubbleQueue((q) => q.slice(1));
            }}
          >
            ×
          </button>
          <div className="bubble-title">{bubble.title}</div>
          <div className="bubble-body">{bubble.body}</div>
          {bubble.actions && bubble.actions.length > 0 && (
            <div className="bubble-actions">
              {bubble.actions.map((act, idx) => (
                <button
                  key={`${act.label}-${idx}`}
                  className="bubble-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    openExternal(act.url);
                    setBubbleQueue((q) => q.slice(1));
                  }}
                >
                  {act.label}
                </button>
              ))}
            </div>
          )}
          {bubbleCanJump && !(bubble.actions && bubble.actions.length > 0) && (
            <div className="bubble-jump-hint">
              {bubble.source ? `点击切到 ${bubble.source}` : "点击打开来源应用"}
            </div>
          )}
          {bubbleQueue.length > 1 && (
            <div className="bubble-more">还有 {bubbleQueue.length - 1} 条</div>
          )}
        </div>
      )}

      {chatOpen && (
        <div ref={chatRef} className="chat-input-box">
          {settings?.chatEnabled && settings?.assistantEnabled && (
            <button
              type="button"
              className="chat-mode-btn"
              title={chatMode === "chat" ? "切换为：记一笔到助理" : "切换为：跟小金聊天"}
              onClick={() => {
                setChatMode((m) => (m === "chat" ? "note" : "chat"));
                window.setTimeout(() => chatInputRef.current?.focus(), 0);
              }}
            >
              {chatMode === "chat" ? <IconChat size={13} /> : <IconNote size={13} />}
            </button>
          )}
          <input
            ref={chatInputRef}
            className="chat-input"
            value={chatText}
            maxLength={200}
            placeholder={chatMode === "note" ? "记一笔到助理…" : "跟小金说两句…"}
            onChange={(e) => setChatText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void sendChat();
              } else if (e.key === "Escape") {
                setChatOpen(false);
              }
              e.stopPropagation();
            }}
          />
          <button
            className="chat-send"
            disabled={chatBusy || !chatText.trim()}
            onClick={() => void sendChat()}
          >
            {chatMode === "note" ? "记一笔" : "发送"}
          </button>
        </div>
      )}

      {pomoSec !== null && (
        <div ref={pomoRef} className="pomo-pill-wrap">
          <div
            className="pomo-pill"
            title="点击取消番茄钟"
            onClick={cancelPomodoro}
          >
            🍅 {formatPomo(pomoSec)}
          </div>
          <button
            type="button"
            className={ambientOn ? "pomo-sound-btn active" : "pomo-sound-btn"}
            title={ambientOn ? "关闭专注白噪音" : "开启专注白噪音（轻雨声）"}
            onClick={(e) => {
              e.stopPropagation();
              setAmbientOn((v) => !v);
            }}
          >
            {ambientOn ? <IconHeadphones size={12} /> : <IconVolumeOff size={12} />}
          </button>
        </div>
      )}

      <div
        className={bouncing ? "pet-stage bouncing" : "pet-stage"}
        style={{ width: petPx, height: petPx }}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerLeave={handleStagePointerLeave}
        onContextMenu={(e) => {
          e.preventDefault();
          setMoreOpen((o) => !o);
          setMenuOpen(false);
          setInboxOpen(false);
          setTodoOpen(false);
        }}
      >
        <canvas ref={canvasRef} className="pet-canvas" width={340} height={340} />
        {particles.length > 0 && (
          <div className="particle-layer">
            {particles.map((pt) => (
              <span
                key={pt.id}
                className={`pet-particle ${pt.tone}`}
                style={{ marginLeft: pt.offsetX }}
              >
                {pt.symbol}
              </span>
            ))}
          </div>
        )}
        {pomoSec !== null && (
          <div className="stage-prop" title="专注伴灯">
            <IconLamp size={17} />
          </div>
        )}
      </div>

      {menuOpen && groupNames.length > 0 && (
        <div ref={menuRef} className="action-popover">
          <div className="popover-groups">
            {groupNames.map((grp) => (
              <button
                key={grp}
                className={activeGroup === grp ? "group-btn active" : "group-btn"}
                onMouseEnter={() => setActiveGroup(grp)}
                onClick={() => setActiveGroup(grp)}
              >
                <span>{grp}</span>
                <span className="arrow">›</span>
              </button>
            ))}
          </div>
          <div className="popover-items-col">
            <div className="popover-items">
              {pagedGroupItems.map((item) => (
                <button
                  key={item.id}
                  className={currentAction === item.id ? "item-btn active" : "item-btn"}
                  onClick={() => selectAction(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {totalMenuPages > 1 && (
              <div className="popover-pager">
                <button
                  type="button"
                  disabled={menuPage <= 0}
                  onClick={() => setMenuPage((p) => Math.max(0, p - 1))}
                >
                  ‹
                </button>
                <span>
                  {menuPage + 1}/{totalMenuPages}
                </span>
                <button
                  type="button"
                  disabled={menuPage >= totalMenuPages - 1}
                  onClick={() => setMenuPage((p) => Math.min(totalMenuPages - 1, p + 1))}
                >
                  ›
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {inboxOpen && (
        <div ref={inboxRef} className="inbox-popover">
          <div className="inbox-head">
            <span>
              通知收件箱{unread > 0 ? ` · ${unread} 条未读` : ""}
            </span>
            <div className="inbox-tools">
              <button onClick={markAllRead}>全部已读</button>
              <button onClick={() => setInbox([])}>清空</button>
            </div>
          </div>
          <div className="inbox-list">
            {inbox.length === 0 && (
              <div className="inbox-empty">
                还没有通知。
                <br />
                POST http://127.0.0.1:19820/notify 即可收到第一条。
              </div>
            )}
            {inbox.map((item) => (
              <button
                key={item.id}
                className={item.read ? "inbox-item" : "inbox-item unread"}
                onClick={() => openInboxItem(item)}
              >
                <span className="inbox-title">{item.title}</span>
                <span className="inbox-body">{item.body}</span>
                <span className="inbox-meta">
                  {formatClock(item.ts)}
                  {item.source ? ` · ${item.source}` : ""}
                  {item.actions?.some((a) => a.url)
                    ? " · 点击打开"
                    : item.source || item.appId
                      ? item.source
                        ? ` · 点击切到 ${item.source}`
                        : " · 点击打开应用"
                      : ""}
                </span>
              </button>
            ))}
          </div>
          {quiet && <div className="inbox-quiet">🌙 勿扰时段：只收通知，不打扰你</div>}
        </div>
      )}

      {todoOpen && (
        <div ref={todoRef} className="inbox-popover todo-popover">
          <div className="inbox-head">
            <span>今日微待办 ({todos.filter((t) => !t.done).length})</span>
            {todos.some((t) => t.done) && (
              <button
                onClick={() => setTodos((prev) => prev.filter((t) => !t.done))}
              >
                清已完成
              </button>
            )}
          </div>
          <div className="todo-add-row">
            <input
              className="todo-input"
              value={todoDraft}
              maxLength={60}
              placeholder="加一件今日小事，回车…"
              onChange={(e) => setTodoDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const text = todoDraft.trim();
                  if (!text) return;
                  setTodos((prev) => [
                    {
                      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                      text,
                      done: false,
                      day: dayKey(),
                    },
                    ...prev.slice(0, 7),
                  ]);
                  setTodoDraft("");
                }
                e.stopPropagation();
              }}
            />
          </div>
          {todos.length === 0 ? (
            <div className="inbox-empty">写 1~3 件小事，勾掉时小金会为你开心～</div>
          ) : (
            <div className="inbox-list">
              {todos.map((item) => (
                <div
                  key={item.id}
                  className={item.done ? "inbox-item todo-row done" : "inbox-item todo-row"}
                >
                  <label className="todo-check-label">
                    <input
                      type="checkbox"
                      checked={item.done}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setTodos((prev) =>
                          prev.map((t) => (t.id === item.id ? { ...t, done: checked } : t))
                        );
                        if (checked) {
                          persistStats((s) => {
                            s.mood = clamp(s.mood + 3, 0, 100);
                          });
                          playAction("03_开心", 2400);
                          spawnParticle("★", "star");
                          say("太棒了，搞定一件！", 2600);
                        }
                      }}
                    />
                    <span className="todo-text">{item.text}</span>
                  </label>
                  <button
                    className="todo-del-btn"
                    title="删除"
                    onClick={() => setTodos((prev) => prev.filter((t) => t.id !== item.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {moreOpen && (
        <div ref={moreRef} className="more-popover">
          <div className="mini-stats">
            <div className="mini-stat">
              <span>心情</span>
              <div className="mini-bar">
                <div className="mini-bar-fill" style={{ width: `${Math.round(decayStats(statsRef.current).mood)}%` }} />
              </div>
            </div>
            <div className="mini-stat">
              <span>精力</span>
              <div className="mini-bar">
                <div className="mini-bar-fill energy" style={{ width: `${Math.round(decayStats(statsRef.current).energy)}%` }} />
              </div>
            </div>
          </div>

          {pinnedActions.length > 0 && (
            <div className="more-section">
              <div className="more-label">常用动作</div>
              <div className="more-chips">
                {pinnedActions.map((item) => (
                  <button
                    key={item.id}
                    className={currentAction === item.id ? "more-chip active" : "more-chip"}
                    onClick={() => {
                      selectAction(item.id);
                      setMoreOpen(false);
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="more-actions">
            <button
              onClick={() => {
                setMoreOpen(false);
                invoke<boolean>("snap_to_active_window")
                  .then((ok) => {
                    if (ok) {
                      triggerBounce();
                      playAction("03_开心", 1800);
                      spawnParticle("✦", "warm");
                      say("蹲好啦～", 1800);
                    } else {
                      say("当前没有可贴靠的窗口～", 2000);
                    }
                  })
                  .catch(() => {});
              }}
            >
              <IconPin size={13} />
              <span>贴靠当前窗口</span>
            </button>
            <button
              onClick={() => {
                const next = !muted;
                setMuted(next);
                patchSettings({ muted: next });
              }}
            >
              {muted ? <IconVolumeOff size={13} /> : <IconVolume size={13} />}
              <span>{muted ? "取消静音" : "静音模式"}</span>
            </button>
            <button
              onClick={() => {
                setMoreOpen(false);
                invoke("open_settings_window").catch(() => {});
              }}
            >
              <IconSettings size={13} />
              <span>打开设置</span>
            </button>
          </div>
        </div>
      )}

      <div
        ref={quickBarRef}
        className={
          barVisible || menuOpen || inboxOpen || todoOpen || moreOpen || chatOpen
            ? "quick-bar visible"
            : "quick-bar"
        }
      >
        <button
          className={menuOpen ? "active" : ""}
          title="动作库"
          onClick={() => {
            setMenuOpen((o) => !o);
            setInboxOpen(false);
            setTodoOpen(false);
            setMoreOpen(false);
          }}
        >
          <IconSparkles size={14} />
        </button>
        <button
          className={inboxOpen || unread > 0 ? "active" : ""}
          title="通知收件箱"
          onClick={() => {
            setInboxOpen((o) => !o);
            setMenuOpen(false);
            setTodoOpen(false);
            setMoreOpen(false);
          }}
        >
          <span className="icon-badge-wrap">
            <IconInbox size={14} />
            {unread > 0 && <span className="icon-badge">{unread > 9 ? "9+" : unread}</span>}
          </span>
        </button>
        <button
          className={pomoSec !== null ? "active" : ""}
          title={pomoSec !== null ? "取消番茄钟" : "开启 25 分钟番茄钟"}
          onClick={() => (pomoEndsAt ? cancelPomodoro() : startPomodoro())}
        >
          <IconTimer size={14} />
        </button>
        <button
          className={todoOpen ? "active" : ""}
          title="今日微待办"
          onClick={() => {
            setTodoOpen((o) => !o);
            setInboxOpen(false);
            setMenuOpen(false);
            setMoreOpen(false);
          }}
        >
          <span className="icon-badge-wrap">
            <IconCheckSquare size={14} />
            {todos.some((t) => !t.done) && (
              <span className="icon-dot" />
            )}
          </span>
        </button>
        {settings?.assistantEnabled && (
          <button
            className={chatOpen && chatMode === "note" ? "active" : ""}
            title="记一笔到内置助理"
            onClick={() => {
              setChatMode("note");
              setChatText("");
              setChatOpen(true);
              setMenuOpen(false);
              setInboxOpen(false);
              setTodoOpen(false);
              setMoreOpen(false);
              window.setTimeout(() => chatInputRef.current?.focus(), 0);
            }}
          >
            <IconNote size={14} />
          </button>
        )}
        <button
          className={moreOpen ? "active" : ""}
          title="更多（贴窗 / 常用动作 / 静音 / 设置）"
          onClick={() => {
            setMoreOpen((o) => !o);
            setMenuOpen(false);
            setInboxOpen(false);
            setTodoOpen(false);
          }}
        >
          <IconMore size={14} />
        </button>
      </div>
    </div>
  );
}
