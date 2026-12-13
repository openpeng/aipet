import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AppSettings, NotifyRule, isQuietNow } from "./state/settings";

interface ActionMeta {
  id: string;
  label: string;
  group: string;
}

interface WinNotifyStatus {
  supported: boolean;
  status: string;
  listening: boolean;
  message: string;
}

interface MemoryItem {
  id: string;
  kind: string;
  text: string;
  ts: number;
  weight: number;
}

export default function SettingsApp() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [actions, setActions] = useState<ActionMeta[]>([]);
  const [winStatus, setWinStatus] = useState<WinNotifyStatus | null>(null);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");

  const refreshMemories = () => {
    invoke<MemoryItem[]>("memory_list").then(setMemories).catch(() => {});
  };

  const deleteMemory = async (id: string) => {
    await invoke("memory_delete", { id }).catch(() => {});
    refreshMemories();
  };

  const clearMemories = async () => {
    await invoke("memory_clear").catch(() => {});
    refreshMemories();
  };

  useEffect(() => {
    invoke<AppSettings>("get_settings").then(setSettings).catch(console.error);
    invoke<ActionMeta[]>("get_active_actions").then(setActions).catch(console.error);
    invoke<WinNotifyStatus>("get_win_notify_status").then(setWinStatus).catch(console.error);
    refreshMemories();

    let unlisten: (() => void) | undefined;
    listen<ActionMeta[]>("actions-updated", (ev) => setActions(ev.payload)).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2400);
  };

  const persist = async (next: AppSettings) => {
    setSettings(next);
    setSaving(true);
    try {
      const saved = await invoke<AppSettings>("save_settings", { next });
      setSettings(saved);
      flash("已保存并实时生效");
    } catch (err) {
      flash(`保存失败: ${err}`);
    } finally {
      setSaving(false);
    }
  };

  const addRule = () => {
    if (!settings) return;
    const next: AppSettings = {
      ...settings,
      rules: [
        ...settings.rules,
        {
          id: `r_${Date.now()}`,
          enabled: true,
          keyword: "新关键词",
          source: "",
          action: "03_开心",
          titlePrefix: "🔔 新提醒",
        },
      ],
    };
    persist(next);
  };

  const updateRule = (id: string, patch: Partial<NotifyRule>) => {
    if (!settings) return;
    const next: AppSettings = {
      ...settings,
      rules: settings.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    };
    setSettings(next);
  };

  const removeRule = (id: string) => {
    if (!settings) return;
    persist({ ...settings, rules: settings.rules.filter((r) => r.id !== id) });
  };

  const testWebhook = async () => {
    try {
      await fetch("http://127.0.0.1:19820/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "规则测试",
          body: "任务完成！这条通知会按关键词路由到「开心」，并带上一个按钮。",
          source: "settings",
          actions: [{ label: "打开系统通知设置", url: "ms-settings:notifications" }],
        }),
      });
      flash("已推送测试通知到小金");
    } catch (err) {
      flash(`推送失败: ${err}`);
    }
  };

  if (!settings) {
    return <div className="settings-page">加载设置中...</div>;
  }

  const quiet = isQuietNow(settings);

  return (
    <div className="settings-page">
      <div className="settings-header">
        <div>
          <h1>小金设置与通知规则</h1>
          <div className="settings-sub">所有修改实时生效并自动持久化到本地</div>
        </div>
        {toast && <span className="settings-toast">{toast}</span>}
      </div>

      <section className="settings-card">
        <h2>外观</h2>
        <div className="setting-row">
          <div>
            <div className="row-title">桌宠大小（{Math.round(settings.scale * 100)}%）</div>
            <div className="row-desc">调整桌面悬浮小金的显示尺寸</div>
          </div>
          <div className="scale-controls">
            {[0.7, 1.0, 1.3].map((preset) => (
              <button
                key={preset}
                className={Math.abs(settings.scale - preset) < 0.05 ? "btn active" : "btn"}
                onClick={() => persist({ ...settings, scale: preset })}
              >
                {preset === 0.7 ? "小" : preset === 1.0 ? "标准" : "大"}
              </button>
            ))}
            <input
              type="range"
              min="0.55"
              max="1.5"
              step="0.05"
              value={settings.scale}
              onChange={(e) => persist({ ...settings, scale: Number(e.target.value) })}
            />
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div className="row-title">全屏勿扰自动隐藏</div>
            <div className="row-desc">检测到游戏、全屏视频或演示时自动隐藏小金</div>
          </div>
          <input
            type="checkbox"
            checked={settings.fullscreenHide}
            onChange={(e) => persist({ ...settings, fullscreenHide: e.target.checked })}
          />
        </div>

        <div className="setting-row">
          <div>
            <div className="row-title">提醒提示音静音</div>
            <div className="row-desc">关闭气泡弹出时的合成提示音与动作音效</div>
          </div>
          <input
            type="checkbox"
            checked={settings.muted}
            onChange={(e) => persist({ ...settings, muted: e.target.checked })}
          />
        </div>
      </section>

      <section className="settings-card">
        <h2>互动与作息</h2>
        <div className="setting-row">
          <div>
            <div className="row-title">空闲自主行为</div>
            <div className="row-desc">长时间没人理时自己吃饭、跳舞、发呆，而不是一直站着</div>
          </div>
          <input
            type="checkbox"
            checked={settings.idleEnabled}
            onChange={(e) => persist({ ...settings, idleEnabled: e.target.checked })}
          />
        </div>

        <div className="setting-row">
          <div>
            <div className="row-title">判定空闲时长</div>
            <div className="row-desc">鼠标多久没碰小金才开始自己玩（30 ~ 3600 秒）</div>
          </div>
          <div className="scale-controls">
            <input
              className="input"
              type="number"
              min={30}
              max={3600}
              step={30}
              value={settings.idleAfterSec}
              style={{ width: 88 }}
              onChange={(e) => {
                const raw = Number(e.target.value);
                if (!Number.isFinite(raw)) return;
                updateIdleSec(raw);
              }}
              onBlur={() => persist(settings)}
            />
            <span className="row-desc">秒</span>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <div className="row-title">深夜自动睡觉</div>
            <div className="row-desc">23:00 之后、07:00 之前进入睡觉状态，不再乱跳</div>
          </div>
          <input
            type="checkbox"
            checked={settings.nightSleep}
            onChange={(e) => persist({ ...settings, nightSleep: e.target.checked })}
          />
        </div>

        <div className="setting-row">
          <div>
            <div className="row-title">跟随鼠标与摸头反应</div>
            <div className="row-desc">看向鼠标方向；鼠标停在小金头上会开心一下</div>
          </div>
          <input
            type="checkbox"
            checked={settings.followCursor}
            onChange={(e) => persist({ ...settings, followCursor: e.target.checked })}
          />
        </div>

        <div className="webhook-box">
          <code>点一下 = 开心 · 连点三下 = 委屈 · 连点四下 = 生气 · 双击 = 说话</code>
          <span className="row-desc">按住 120ms 以上再移动就是拖动窗口，两者不会打架</span>
        </div>
      </section>

      <section className="settings-card">
        <div className="card-head">
          <h2>记忆</h2>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={refreshMemories}>
              刷新
            </button>
            <button className="btn danger" onClick={clearMemories}>
              清空
            </button>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">允许小金记事</div>
            <div className="row-desc">
              只记节奏与习惯（熬夜、连续失败、番茄钟），不记文件内容、项目名或他人隐私
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.memoryEnabled}
            onChange={(e) => persist({ ...settings, memoryEnabled: e.target.checked })}
          />
        </div>
        <div className="memory-list">
          {memories.length === 0 && <div className="row-desc">还没有记忆，先用几天它就会记住一些事。</div>}
          {memories.map((m) => (
            <div key={m.id} className="memory-item">
              <div>
                <div className="row-title">{m.text}</div>
                <div className="row-desc">
                  {m.kind} · 权重 {m.weight} · {new Date(m.ts).toLocaleDateString()}
                </div>
              </div>
              <button className="btn danger" onClick={() => deleteMemory(m.id)}>
                忘掉
              </button>
            </div>
          ))}
        </div>
        <div className="webhook-box">
          <code>Ctrl + Shift + H</code>
          <span className="row-desc">随时把小金藏起来（隐身时通知只进收件箱，再按一次恢复）</span>
        </div>
      </section>

      <section className="settings-card">
        <h2>提醒节奏</h2>
        <div className="setting-row">
          <div>
            <div className="row-title">勿扰时段 {quiet ? "（当前生效中）" : ""}</div>
            <div className="row-desc">
              时段内通知只进收件箱，不弹气泡、不发音、不切动作；支持跨零点
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.dndEnabled}
            onChange={(e) => persist({ ...settings, dndEnabled: e.target.checked })}
          />
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">起止时间</div>
            <div className="row-desc">例如 23:00 → 07:30 表示整夜静默</div>
          </div>
          <div className="scale-controls">
            <input
              className="input"
              type="time"
              value={settings.dndStart}
              style={{ width: 96 }}
              onChange={(e) => updateDnd("dndStart", e.target.value)}
              onBlur={() => persist(settings)}
            />
            <span className="row-desc">→</span>
            <input
              className="input"
              type="time"
              value={settings.dndEnd}
              style={{ width: 96 }}
              onChange={(e) => updateDnd("dndEnd", e.target.value)}
              onBlur={() => persist(settings)}
            />
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="card-head">
          <h2>Windows 通知与 Webhook</h2>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="btn"
              onClick={() => invoke("open_windows_notification_settings").catch(() => {})}
            >
              打开系统通知设置
            </button>
            <button className="btn active" onClick={testWebhook}>
              发送测试提醒
            </button>
          </div>
        </div>
        <div className="status-line">
          <span>系统通知接管：</span>
          <strong>{winStatus ? winStatus.message : "检测中..."}</strong>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">接管后自动清除系统通知</div>
            <div className="row-desc">建议同时在系统设置中关闭原生横幅，做到完全零重复弹窗</div>
          </div>
          <input
            type="checkbox"
            checked={settings.dismissSystemToast}
            onChange={(e) => persist({ ...settings, dismissSystemToast: e.target.checked })}
          />
        </div>
        <div className="webhook-box">
          <code>POST http://127.0.0.1:19820/notify</code>
          <span className="row-desc">
            支持 title / body / action / durationMs / source / actions；未指定 action 时按下方规则自动匹配
          </span>
        </div>
      </section>

      <section className="settings-card">
        <div className="card-head">
          <h2>通知路由规则（按从上到下顺序匹配）</h2>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={addRule}>
              + 新增规则
            </button>
            <button className="btn active" disabled={saving} onClick={() => persist(settings)}>
              保存规则
            </button>
          </div>
        </div>

        <div className="rules-list">
          <div className="rule-item rule-head">
            <span />
            <span className="row-desc">关键词（| 分隔）</span>
            <span className="row-desc">来源（留空=不限）</span>
            <span className="row-desc">动作</span>
            <span className="row-desc">气泡前缀</span>
            <span />
          </div>
          {settings.rules.map((rule) => (
            <div key={rule.id} className="rule-item">
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
              />
              <input
                className="input"
                value={rule.keyword}
                placeholder="关键词（用 | 分隔）"
                onChange={(e) => updateRule(rule.id, { keyword: e.target.value })}
              />
              <input
                className="input"
                value={rule.source}
                placeholder="如 WeChat|飞书，留空不限"
                onChange={(e) => updateRule(rule.id, { source: e.target.value })}
              />
              <select
                className="input"
                value={rule.action}
                onChange={(e) => updateRule(rule.id, { action: e.target.value })}
              >
                {actions.map((act) => (
                  <option key={act.id} value={act.id}>
                    [{act.group}] {act.label}
                  </option>
                ))}
              </select>
              <input
                className="input"
                value={rule.titlePrefix}
                placeholder="气泡前缀"
                onChange={(e) => updateRule(rule.id, { titlePrefix: e.target.value })}
              />
              <button className="btn danger" onClick={() => removeRule(rule.id)}>
                删
              </button>
            </div>
          ))}
        </div>
        <div className="row-desc">
          来源匹配的是通知的 App 显示名（系统通知接管）或 payload.source（Webhook），大小写不敏感。
        </div>
      </section>
    </div>
  );

  function updateIdleSec(raw: number) {
    if (!settings) return;
    const clamped = Math.min(3600, Math.max(30, Math.round(raw)));
    setSettings({ ...settings, idleAfterSec: clamped });
  }

  function updateDnd(key: "dndStart" | "dndEnd", value: string) {
    if (!settings) return;
    setSettings({ ...settings, [key]: value });
  }
}
