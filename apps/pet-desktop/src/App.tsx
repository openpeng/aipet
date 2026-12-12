import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  extractActionItems,
  groupActionItems,
  PetManifest,
} from "./state/petMachine";

interface BubbleMsg {
  title: string;
  body: string;
  ttlMs?: number;
}

interface NotifyPayload {
  title?: string;
  body: string;
  action?: string;
  durationMs?: number;
}

const WEBHOOK_BASE = "http://127.0.0.1:19820";

function playChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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

export default function App() {
  const [manifest, setManifest] = useState<PetManifest | null>(null);
  const [packBaseUrl, setPackBaseUrl] = useState<string>("/petpack/xiaojin");
  const [currentAction, setCurrentAction] = useState<string>("00_待机");
  const [facingLeft, setFacingLeft] = useState<boolean>(false);
  const [patrolEnabled, setPatrolEnabled] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(false);
  const [scale, setScale] = useState<number>(1.0);
  const [pomoSec, setPomoSec] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [activeGroup, setActiveGroup] = useState<string>("");
  const [bubble, setBubble] = useState<BubbleMsg | null>({
    title: "小金已上线",
    body: "支持拖入 .petpack 换肤、多级动作菜单，Webhook: 127.0.0.1:19820/notify",
    ttlMs: 5000,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const quickBarRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pomoRef = useRef<HTMLDivElement | null>(null);

  const actionItems = useMemo(() => extractActionItems(manifest), [manifest]);
  const groupedActions = useMemo(() => groupActionItems(actionItems), [actionItems]);
  const groupNames = useMemo(() => Object.keys(groupedActions), [groupedActions]);
  const pinnedActions = useMemo(
    () => actionItems.filter((a) => a.quickBar).slice(0, 3),
    [actionItems]
  );

  useEffect(() => {
    if (groupNames.length > 0 && !groupedActions[activeGroup]) {
      setActiveGroup(groupNames[0]);
    }
  }, [groupNames, groupedActions, activeGroup]);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const ignoreCursorRef = useRef<boolean>(false);
  const restoreTimerRef = useRef<number | undefined>(undefined);

  const loadManifestFromBase = useCallback(async (baseUrl: string) => {
    try {
      const res = await fetch(`${baseUrl}/manifest.json?t=${Date.now()}`);
      const data: PetManifest = await res.json();
      imageCacheRef.current.clear();
      setPackBaseUrl(baseUrl);
      setManifest(data);
    } catch (err) {
      console.error("Failed to load pet manifest:", err);
    }
  }, []);

  useEffect(() => {
    loadManifestFromBase("/petpack/xiaojin");
    invoke<{ scale: number; muted: boolean }>("get_settings")
      .then((cfg) => {
        setScale(cfg.scale);
        setMuted(cfg.muted);
      })
      .catch(() => {});
  }, [loadManifestFromBase]);

  // Listen to live settings updates from settings window
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<{ scale: number; muted: boolean }>("settings-updated", (event) => {
      setScale(event.payload.scale);
      setMuted(event.payload.muted);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Auto-hide bubble
  useEffect(() => {
    if (!bubble) return;
    const t = window.setTimeout(() => setBubble(null), bubble.ttlMs ?? 5500);
    return () => window.clearTimeout(t);
  }, [bubble]);

  const triggerTemporaryAction = useCallback(
    (action: string | undefined, durationMs: number, title: string, body: string) => {
      if (!muted) playChime();
      setBubble({ title, body, ttlMs: durationMs });
      const fallbackId = manifest?.states["00_待机"]
        ? "00_待机"
        : Object.keys(manifest?.states ?? {})[0];
      const targetAction =
        action && manifest?.states[action] ? action : fallbackId;
      if (targetAction && manifest?.states[targetAction]) {
        setPatrolEnabled(false);
        setCurrentAction(targetAction);
        if (restoreTimerRef.current) window.clearTimeout(restoreTimerRef.current);
        restoreTimerRef.current = window.setTimeout(() => {
          setCurrentAction(fallbackId ?? "00_待机");
        }, durationMs);
      }
    },
    [manifest, muted]
  );

  // Pomodoro countdown
  useEffect(() => {
    if (pomoSec === null) return;
    if (pomoSec <= 0) {
      setPomoSec(null);
      triggerTemporaryAction("03_开心", 7000, "番茄钟完成", "专注时间到！起来喝口水休息一下吧~");
      return;
    }
    const t = window.setTimeout(() => setPomoSec((s) => (s !== null ? s - 1 : null)), 1000);
    return () => window.clearTimeout(t);
  }, [pomoSec, triggerTemporaryAction]);

  // Listen to Webhook notifications & Tray actions
  useEffect(() => {
    const unlisteners: Array<() => void> = [];

    listen<NotifyPayload>("pet-notify", (event) => {
      const p = event.payload;
      triggerTemporaryAction(
        p.action ?? "06_我是最牛的AI",
        p.durationMs ?? 6000,
        p.title ?? "桌面提醒",
        p.body
      );
    }).then((fn) => unlisteners.push(fn));

    listen<string>("tray-action", async (event) => {
      const act = event.payload;
      if (act === "test_notify") {
        triggerTemporaryAction("03_开心", 5500, "测试提醒", "Webhook 提醒通道与提示音工作正常！");
      } else if (act === "win_notify") {
        try {
          const st = await invoke<{ supported: boolean; status: string; message: string }>("enable_win_notify");
          setBubble({
            title: "Windows 系统通知接管",
            body: st.message,
            ttlMs: 6000,
          });
        } catch (err) {
          setBubble({ title: "系统通知接管", body: String(err), ttlMs: 5000 });
        }
      } else if (act === "toggle_pomodoro") {
        setPomoSec((prev) => {
          const next = prev === null ? 25 * 60 : null;
          setBubble({
            title: "番茄钟",
            body: next !== null ? "已开启 25 分钟专注计时！" : "已取消番茄钟。",
            ttlMs: 3000,
          });
          return next;
        });
      } else if (act === "reset_pack") {
        await invoke("reset_bundled_petpack").catch(() => {});
        await loadManifestFromBase("/petpack/xiaojin");
        setCurrentAction("00_待机");
        setBubble({ title: "角色已切换", body: "已恢复默认角色：小金", ttlMs: 3000 });
      } else if (act === "toggle_patrol") {
        setPatrolEnabled((prev) => {
          const next = !prev;
          setCurrentAction(next ? "08_走路" : "00_待机");
          setBubble({
            title: "巡逻模式",
            body: next ? "小金开始在桌面巡逻啦~" : "小金停下来休息了。",
            ttlMs: 3000,
          });
          return next;
        });
      } else if (manifest?.states[act]) {
        setPatrolEnabled(act === "08_走路");
        setCurrentAction(act);
      }
    }).then((fn) => unlisteners.push(fn));

    // Drag & drop .petpack hot-reload
    getCurrentWindow()
      .onDragDropEvent(async (event) => {
        if (event.payload.type === "drop") {
          const file = event.payload.paths.find((p) => p.toLowerCase().endsWith(".petpack"));
          if (file) {
            try {
              const info = await invoke<{ id: string; name: string }>("import_petpack", { path: file });
              await loadManifestFromBase(`${WEBHOOK_BASE}/petpack/active`);
              setCurrentAction("03_开心");
              setBubble({ title: "角色包导入成功", body: `已切换为：${info.name}`, ttlMs: 4500 });
            } catch (err) {
              setBubble({ title: "导入失败", body: String(err), ttlMs: 4500 });
            }
          }
        }
      })
      .then((fn) => unlisteners.push(fn));

    return () => {
      unlisteners.forEach((fn) => fn());
    };
  }, [manifest, loadManifestFromBase, triggerTemporaryAction]);

  // Preload & play sprite animation loop on Canvas
  useEffect(() => {
    if (!manifest) return;
    const spec = manifest.states[currentAction] ?? manifest.states["00_待机"];
    if (!spec) return;

    let cancelled = false;
    let timer: number | undefined;
    let frameIdx = 0;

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
            if (facingLeft && currentAction === "08_走路") {
              ctx.translate(canvas.width, 0);
              ctx.scale(-1, 1);
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            ctx.restore();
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
    let dir = facingLeft ? -1 : 1;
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

  // Global cursor polling from Rust so click-through recovers on re-entry
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<[number, number, boolean]>("global-cursor", (event) => {
      const [lx, ly, inside] = event.payload;
      let hit = false;
      if (inside) {
        const hitRect = (el: HTMLElement | null) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return lx >= r.left && lx <= r.right && ly >= r.top && ly <= r.bottom;
        };
        if (
          hitRect(bubbleRef.current) ||
          hitRect(quickBarRef.current) ||
          hitRect(menuRef.current) ||
          hitRect(pomoRef.current)
        ) {
          hit = true;
        } else if (canvasRef.current) {
          const rect = canvasRef.current.getBoundingClientRect();
          const cx = Math.floor(((lx - rect.left) / rect.width) * canvasRef.current.width);
          const cy = Math.floor(((ly - rect.top) / rect.height) * canvasRef.current.height);
          if (cx >= 0 && cy >= 0 && cx < canvasRef.current.width && cy < canvasRef.current.height) {
            const ctx = canvasRef.current.getContext("2d", { willReadFrequently: true });
            if (ctx) {
              hit = ctx.getImageData(cx, cy, 1, 1).data[3] > 10;
            }
          }
        }
      }
      const shouldIgnore = !hit;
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
  }, []);

  const handleStageMouseDown = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    try {
      await getCurrentWindow().startDragging();
    } catch {
      // ignore
    }
  };

  const formatPomo = (sec: number) => {
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  };

  const petPx = Math.round(340 * scale);

  return (
    <div className="pet-root">
      {bubble && (
        <div ref={bubbleRef} className="bubble">
          <button className="bubble-close" onClick={() => setBubble(null)}>
            ×
          </button>
          <div className="bubble-title">{bubble.title}</div>
          <div>{bubble.body}</div>
        </div>
      )}

      {pomoSec !== null && (
        <div
          ref={pomoRef}
          className="pomo-pill"
          title="点击取消番茄钟"
          onClick={() => setPomoSec(null)}
        >
          🍅 {formatPomo(pomoSec)}
        </div>
      )}

      <div
        className="pet-stage"
        style={{ width: petPx, height: petPx }}
        onMouseDown={handleStageMouseDown}
      >
        <canvas ref={canvasRef} className="pet-canvas" width={340} height={340} />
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
          <div className="popover-items">
            {(groupedActions[activeGroup] ?? []).map((item) => (
              <button
                key={item.id}
                className={currentAction === item.id ? "item-btn active" : "item-btn"}
                onClick={() => {
                  setPatrolEnabled(item.id === "08_走路");
                  setCurrentAction(item.id);
                  setMenuOpen(false);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div ref={quickBarRef} className="quick-bar">
        {pinnedActions.map((item) => (
          <button
            key={item.id}
            className={currentAction === item.id ? "active" : ""}
            onClick={() => {
              setPatrolEnabled(item.id === "08_走路");
              setCurrentAction(item.id);
              setMenuOpen(false);
            }}
          >
            {item.label}
          </button>
        ))}
        <button
          className={menuOpen ? "active" : ""}
          onClick={() => setMenuOpen((o) => !o)}
        >
          动作 ▾
        </button>
        <button
          className={pomoSec !== null ? "active" : ""}
          onClick={() => setPomoSec((prev) => (prev === null ? 25 * 60 : null))}
        >
          🍅
        </button>
        <button
          title={muted ? "取消静音" : "静音"}
          onClick={() => setMuted((m) => !m)}
        >
          {muted ? "🔇" : "🔔"}
        </button>
        <button
          title="设置与通知规则"
          onClick={() => invoke("open_settings_window").catch(() => {})}
        >
          ⚙️
        </button>
      </div>
    </div>
  );
}
