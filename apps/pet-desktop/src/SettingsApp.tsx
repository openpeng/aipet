import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface ActionMeta {
  id: string;
  label: string;
  group: string;
}

interface NotifyRule {
  id: string;
  enabled: boolean;
  keyword: string;
  action: string;
  titlePrefix: string;
}

interface AppSettings {
  scale: number;
  fullscreenHide: boolean;
  muted: boolean;
  dismissSystemToast: boolean;
  rules: NotifyRule[];
}

interface WinNotifyStatus {
  supported: boolean;
  status: string;
  listening: boolean;
  message: string;
}

export default function SettingsApp() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [actions, setActions] = useState<ActionMeta[]>([]);
  const [winStatus, setWinStatus] = useState<WinNotifyStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");

  useEffect(() => {
    invoke<AppSettings>("get_settings").then(setSettings).catch(console.error);
    invoke<ActionMeta[]>("get_active_actions").then(setActions).catch(console.error);
    invoke<WinNotifyStatus>("get_win_notify_status").then(setWinStatus).catch(console.error);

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
          body: "任务完成！这是一条可视化面板触发的测试通知。",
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
        <h2>外观与勿扰</h2>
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
            <div className="row-desc">关闭气泡弹出时的合成提示音</div>
          </div>
          <input
            type="checkbox"
            checked={settings.muted}
            onChange={(e) => persist({ ...settings, muted: e.target.checked })}
          />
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
          <span className="row-desc">未指定 action 时将自动按下方关键词规则匹配动作</span>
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
      </section>
    </div>
  );
}
