import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AppSettings, NotifyRule, Reminder, isQuietNow } from "./state/settings";
import { InstalledPack, MarketPack } from "./state/petMachine";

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
  tier?: string;
  corrected?: boolean;
}

interface AssistantStatus {
  running: boolean;
  managed: boolean;
  baseUrl: string;
  mode: string;
  lastError: string | null;
}

const TABS = [
  { id: "appearance", label: "外观" },
  { id: "skin", label: "皮肤" },
  { id: "interaction", label: "互动" },
  { id: "notify", label: "通知与规则" },
] as const;

/** 定时提醒的间隔分钟选项 */
const INTERVALS = [5, 10, 15, 20, 30, 45, 60, 90, 120];

type TabId = (typeof TABS)[number]["id"];

export default function SettingsApp() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [actions, setActions] = useState<ActionMeta[]>([]);
  const [winStatus, setWinStatus] = useState<WinNotifyStatus | null>(null);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [packs, setPacks] = useState<InstalledPack[]>([]);
  const [catalog, setCatalog] = useState<MarketPack[]>([]);
  const [installUrl, setInstallUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");
  const [activeTab, setActiveTab] = useState<TabId>("appearance");
  const [hasChatKey, setHasChatKey] = useState(false);
  const [chatKeyDraft, setChatKeyDraft] = useState("");
  const [editingMemId, setEditingMemId] = useState<string | null>(null);
  const [editingMemText, setEditingMemText] = useState("");
  const [assistantStatus, setAssistantStatus] = useState<string>("");
  const [assistantInfo, setAssistantInfo] = useState<AssistantStatus | null>(null);
  const [showPluginFrame, setShowPluginFrame] = useState(false);

  const refreshAssistantInfo = () => {
    invoke<AssistantStatus>("assistant_status")
      .then(setAssistantInfo)
      .catch(() => setAssistantInfo(null));
  };

  const refreshPacks = () => {
    invoke<InstalledPack[]>("list_packs").then(setPacks).catch(() => {});
  };

  const switchPack = async (id: string) => {
    try {
      await invoke("activate_pack", { id });
      refreshPacks();
      flash("已切换皮肤，桌面上立刻生效");
    } catch (err) {
      flash(`切换失败: ${err}`);
    }
  };

  const removePack = async (id: string) => {
    try {
      await invoke("delete_pack", { id });
      refreshPacks();
      flash("已删除该皮肤");
    } catch (err) {
      flash(`删除失败: ${err}`);
    }
  };

  const loadCatalog = async () => {
    if (!settings?.marketUrl.trim()) {
      flash("先填写市场目录地址");
      return;
    }
    setBusy(true);
    try {
      const text = await invoke<string>("fetch_market_catalog", { url: settings.marketUrl });
      const parsed = JSON.parse(text) as MarketPack[] | { packs?: MarketPack[] };
      const list = Array.isArray(parsed) ? parsed : parsed.packs ?? [];
      const valid = list.filter((item) => item && typeof item.url === "string");
      setCatalog(valid);
      flash(valid.length > 0 ? `目录里有 ${valid.length} 个皮肤` : "目录是空的");
    } catch (err) {
      flash(`目录加载失败: ${err}`);
    } finally {
      setBusy(false);
    }
  };

  const installFromUrl = async (url: string) => {
    if (!url.trim()) return;
    setBusy(true);
    try {
      const info = await invoke<{ name: string }>("install_pack_from_url", { url });
      refreshPacks();
      setInstallUrl("");
      flash(`已安装并切换：${info.name}`);
    } catch (err) {
      flash(`安装失败: ${err}`);
    } finally {
      setBusy(false);
    }
  };

  const refreshMemories = () => {
    invoke<MemoryItem[]>("memory_list").then(setMemories).catch(() => {});
  };

  const refreshChatKey = () => {
    invoke<boolean>("has_chat_key").then(setHasChatKey).catch(() => {});
  };

  const saveChatKey = async () => {
    const clearing = !chatKeyDraft.trim();
    try {
      await invoke("set_chat_key", { key: chatKeyDraft });
      setChatKeyDraft("");
      refreshChatKey();
      refreshAssistantInfo();
      flash(clearing ? "已清除密钥" : "密钥已保存到本机");
    } catch (err) {
      flash(`保存密钥失败: ${err}`);
    }
  };

  const deleteMemory = async (id: string) => {
    await invoke("memory_delete", { id }).catch(() => {});
    if (editingMemId === id) {
      setEditingMemId(null);
      setEditingMemText("");
    }
    refreshMemories();
  };

  const startEditMemory = (m: MemoryItem) => {
    setEditingMemId(m.id);
    setEditingMemText(m.text);
  };

  const saveEditMemory = async (id: string) => {
    const trimmed = editingMemText.trim();
    if (!trimmed) return;
    await invoke("memory_update", { id, text: trimmed }).catch(() => {});
    setEditingMemId(null);
    setEditingMemText("");
    refreshMemories();
    flash("记住了，已纠正这条记忆");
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
    refreshPacks();
    refreshChatKey();
    refreshAssistantInfo();

    let unlisten: (() => void) | undefined;
    let unlistenPack: (() => void) | undefined;
    listen<ActionMeta[]>("actions-updated", (ev) => setActions(ev.payload)).then((fn) => {
      unlisten = fn;
    });
    listen("pack-changed", () => refreshPacks()).then((fn) => {
      unlistenPack = fn;
    });
    return () => {
      if (unlisten) unlisten();
      if (unlistenPack) unlistenPack();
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

  const addReminder = () => {
    if (!settings) return;
    persist({
      ...settings,
      reminders: [
        ...settings.reminders,
        {
          id: `rem_${Date.now()}`,
          enabled: true,
          intervalMin: 45,
          windowStart: "09:00",
          windowEnd: "21:00",
          message: "起来活动一下，伸个懒腰吧～",
          action: "03_开心",
        },
      ],
    });
  };

  const updateReminder = (id: string, patch: Partial<Reminder>) => {
    if (!settings) return;
    setSettings({
      ...settings,
      reminders: settings.reminders.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    });
  };

  const removeReminder = (id: string) => {
    if (!settings) return;
    persist({ ...settings, reminders: settings.reminders.filter((r) => r.id !== id) });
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
      flash("已推送测试通知");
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

      <nav className="settings-tabs">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            className={activeTab === tab.id ? "settings-tab active" : "settings-tab"}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <div className="settings-scroll">
        {activeTab === "appearance" && (
          <>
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
          </>
        )}

        {activeTab === "skin" && (
          <>
      <section className="settings-card">
        <div className="card-head">
          <h2>皮肤库</h2>
          <button className="btn" onClick={refreshPacks}>
            刷新
          </button>
        </div>
        <div className="pack-grid">
          {packs.map((pack) => (
            <div key={pack.id} className={pack.active ? "pack-card active" : "pack-card"}>
              <div className="pack-cover">
                {pack.cover ? (
                  <img src={pack.cover} alt={pack.name} loading="lazy" />
                ) : (
                  <span className="row-desc">无预览</span>
                )}
              </div>
              <div className="pack-info">
                <div className="pack-name">
                  {pack.name}
                  {pack.active && <span className="pack-badge">使用中</span>}
                </div>
                <div className="row-desc">
                  {pack.bundled ? "内置" : pack.author || "自定义"}
                  {pack.actionCount > 0 ? ` · ${pack.actionCount} 个动作` : ""}
                </div>
              </div>
              <div className="pack-actions">
                {!pack.active && (
                  <button className="btn active" onClick={() => switchPack(pack.id)}>
                    使用
                  </button>
                )}
                {!pack.bundled && (
                  <button className="btn danger" onClick={() => removePack(pack.id)}>
                    删除
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="row-desc">
          把 .petpack 拖到桌面小金身上即可导入；导入后在上面的列表里随时切换。
        </div>
      </section>

      <section className="settings-card">
        <div className="card-head">
          <h2>皮肤市场</h2>
          <button className="btn" onClick={loadCatalog} disabled={busy}>
            刷新目录
          </button>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">市场目录地址</div>
            <div className="row-desc">
              指向一个 JSON：packs 数组，每条含 name / author / cover / url；留空则不启用
            </div>
          </div>
          <input
            className="input"
            style={{ width: 220 }}
            placeholder="https://…/petshop.json"
            value={settings.marketUrl}
            onChange={(e) => setSettings({ ...settings, marketUrl: e.target.value })}
            onBlur={() => persist(settings)}
          />
        </div>

        {catalog.length > 0 && (
          <div className="pack-grid">
            {catalog.map((item, idx) => (
              <div key={`${item.url}-${idx}`} className="pack-card">
                <div className="pack-cover">
                  {item.cover ? (
                    <img src={item.cover} alt={item.name} loading="lazy" />
                  ) : (
                    <span className="row-desc">无预览</span>
                  )}
                </div>
                <div className="pack-info">
                  <div className="pack-name">{item.name}</div>
                  <div className="row-desc">
                    {item.author || "未知作者"}
                    {item.description ? ` · ${item.description}` : ""}
                  </div>
                </div>
                <div className="pack-actions">
                  <button className="btn active" disabled={busy} onClick={() => installFromUrl(item.url)}>
                    安装
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="setting-row">
          <div>
            <div className="row-title">从链接安装</div>
            <div className="row-desc">直接填 .petpack 直链，下载后自动导入并切换</div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input"
              style={{ width: 220 }}
              placeholder="https://…/xiaojin.petpack"
              value={installUrl}
              onChange={(e) => setInstallUrl(e.target.value)}
            />
            <button
              className="btn active"
              disabled={busy || !installUrl.trim()}
              onClick={() => installFromUrl(installUrl)}
            >
              安装
            </button>
          </div>
        </div>
      </section>
          </>
        )}

        {activeTab === "interaction" && (
          <>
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
          {memories.map((m) => {
            const editing = editingMemId === m.id;
            const tierLabel =
              m.tier === "milestone"
                ? " · 里程碑"
                : m.tier === "summary"
                  ? " · 摘要"
                  : "";
            return (
              <div key={m.id} className="memory-item">
                {editing ? (
                  <div className="memory-edit-row">
                    <input
                      className="input"
                      value={editingMemText}
                      maxLength={120}
                      onChange={(e) => setEditingMemText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveEditMemory(m.id);
                        if (e.key === "Escape") setEditingMemId(null);
                      }}
                      autoFocus
                    />
                    <button className="btn primary" onClick={() => saveEditMemory(m.id)}>
                      记住
                    </button>
                    <button className="btn" onClick={() => setEditingMemId(null)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <>
                    <div>
                      <div className="row-title">
                        {m.text}
                        {m.corrected && <span className="memory-tag">已纠正</span>}
                      </div>
                      <div className="row-desc">
                        {m.kind} · 权重 {m.weight}
                        {tierLabel} · {new Date(m.ts).toLocaleDateString()}
                      </div>
                    </div>
                    <div className="memory-actions">
                      <button className="btn" onClick={() => startEditMemory(m)}>
                        纠正
                      </button>
                      <button className="btn danger" onClick={() => deleteMemory(m.id)}>
                        忘掉
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
        <div className="webhook-box">
          <code>Ctrl + Shift + H</code>
          <span className="row-desc">随时把小金藏起来（隐身时通知只进收件箱，再按一次恢复）</span>
        </div>
      </section>

      <section className="settings-card">
        <div className="card-head">
          <h2>AI 聊天</h2>
          <span className="row-desc">双击小金说话</span>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">开启 AI 聊天</div>
            <div className="row-desc">关闭时双击仍是固定台词；开启后双击弹输入框</div>
          </div>
          <input
            type="checkbox"
            checked={settings.chatEnabled}
            onChange={(e) => persist({ ...settings, chatEnabled: e.target.checked })}
          />
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">接口来源</div>
            <div className="row-desc">云端默认 DeepSeek；本地填 Ollama 的 11434 端口</div>
          </div>
          <select
            className="input"
            value={settings.chatProvider}
            onChange={(e) => {
              const local = e.target.value === "local";
              persist({
                ...settings,
                chatProvider: local ? "local" : "cloud",
                chatBaseUrl: local ? "http://127.0.0.1:11434/v1" : "https://api.deepseek.com/v1",
                chatModel: local ? "qwen2.5:3b" : "deepseek-chat",
              });
            }}
          >
            <option value="cloud">云端（优先）</option>
            <option value="local">本地 Ollama</option>
          </select>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">接口地址</div>
            <div className="row-desc">OpenAI 兼容根地址，不含 /chat/completions</div>
          </div>
          <input
            className="input"
            value={settings.chatBaseUrl}
            onChange={(e) => persist({ ...settings, chatBaseUrl: e.target.value })}
            style={{ width: 250 }}
          />
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">模型</div>
            <div className="row-desc">如 deepseek-chat / qwen2.5:3b</div>
          </div>
          <input
            className="input"
            value={settings.chatModel}
            onChange={(e) => persist({ ...settings, chatModel: e.target.value })}
            style={{ width: 160 }}
          />
        </div>
        <div className="setting-row">
          <div>
            <div className="row-title">API 密钥</div>
            <div className="row-desc">
              {hasChatKey ? "已保存，仅存本机、不回传前端" : "未配置；本地 Ollama 可不填"}
            </div>
          </div>
          <div className="scale-controls">
            <input
              className="input"
              type="password"
              value={chatKeyDraft}
              placeholder={hasChatKey ? "留空并保存 = 清除" : "sk-..."}
              onChange={(e) => setChatKeyDraft(e.target.value)}
              style={{ width: 170 }}
            />
            <button className="btn" onClick={() => void saveChatKey()}>
              保存
            </button>
          </div>
        </div>
        <div className="webhook-box">
          <code>超时或断网自动说固定台词</code>
          <span className="row-desc">单次最多两句、约 3 秒内；小金只表达情绪，不当通用助手</span>
        </div>
      </section>

      <section className="settings-card">
        <h2>内置助理与插件</h2>
        <div className="setting-row">
          <div>
            <div className="row-label">启用内置助理</div>
            <div className="row-desc">
              开启后可从桌面快捷栏「📝」记一笔、打开工作台；助理内核由应用内置启动（127.0.0.1:19821）
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.assistantEnabled}
            onChange={(e) => persist({ ...settings, assistantEnabled: e.target.checked })}
          />
        </div>
        <div className="setting-row">
          <div>
            <div className="row-label">助理状态</div>
            <div className="row-desc">
              {assistantInfo
                ? assistantInfo.running
                  ? `运行中（${assistantInfo.mode === "dev" ? "开发模式" : assistantInfo.mode === "bundled" ? "随包内核" : "已有实例"}${assistantInfo.managed ? " · 由小金托管" : ""}）`
                  : assistantInfo.lastError
                    ? `未运行：${assistantInfo.lastError}`
                    : "未运行"
                : "正在查询状态…"}
            </div>
          </div>
          <div className="scale-controls">
            <button className="btn" onClick={() => refreshAssistantInfo()}>
              刷新
            </button>
            <button
              className="btn"
              onClick={async () => {
                setAssistantStatus("正在测试连接…");
                try {
                  const info = await invoke<AssistantStatus>("assistant_status");
                  setAssistantInfo(info);
                  const text = await invoke<string>("assistant_health", {
                    baseUrl: settings.assistantUrl,
                  });
                  const parsed = JSON.parse(text) as { ok?: boolean; version?: string };
                  setAssistantStatus(parsed.ok ? "已连接（服务正常）" : "服务返回异常");
                  flash("助理连接正常");
                } catch (err) {
                  setAssistantStatus(`连接失败：${String(err)}`);
                }
              }}
            >
              测试连接
            </button>
            <button
              className="btn"
              onClick={async () => {
                try {
                  const info = await invoke<AssistantStatus>("assistant_restart");
                  setAssistantInfo(info);
                  flash(info.running ? "助理已重启" : "助理重启失败，请查看日志");
                } catch (err) {
                  flash(`重启失败：${String(err)}`);
                }
              }}
            >
              重启助理
            </button>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-label">助理 API 地址</div>
            <div className="row-desc">{assistantStatus || "默认 http://127.0.0.1:19821（内置 sidecar 托管）"}</div>
          </div>
          <div className="scale-controls">
            <input
              className="input"
              value={settings.assistantUrl}
              onChange={(e) => persist({ ...settings, assistantUrl: e.target.value })}
              placeholder="http://127.0.0.1:19821"
              style={{ width: 175 }}
            />
          </div>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-label">工作台</div>
            <div className="row-desc">
              记一记 / 关注 / 日历 / 理一理 / 流程 / 通道 / 账单一站式入口
            </div>
          </div>
          <div className="scale-controls">
            <button className="btn" onClick={() => invoke("open_workspace_window").catch(() => {})}>
              打开工作台
            </button>
            <button
              className="btn"
              onClick={() => invoke("open_external", { url: settings.assistantWebUrl || settings.assistantUrl }).catch(() => {})}
            >
              浏览器打开
            </button>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <div className="row-label">插件管理</div>
            <div className="row-desc">
              安装 .aibotplugin、启用/停用/重载/卸载、按 schema 配置、日志与权限说明；插件代码与数据使用独立目录
            </div>
          </div>
          <div className="scale-controls">
            <button
              className="btn"
              onClick={() =>
                invoke("open_external", {
                  url: `${(settings.assistantWebUrl || settings.assistantUrl).replace(/\/+$/, "")}/?tab=plugins`,
                }).catch(() => {})
              }
            >
              工作台打开
            </button>
            <button className="btn" onClick={() => setShowPluginFrame((v) => !v)}>
              {showPluginFrame ? "收起" : "在此管理"}
            </button>
          </div>
        </div>
        {showPluginFrame && (
          <iframe
            title="插件管理"
            src={`${(settings.assistantWebUrl || settings.assistantUrl).replace(/\/+$/, "")}/?tab=plugins`}
            style={{ width: "100%", height: 380, border: "1px solid #e2e8f0", borderRadius: 10, marginTop: 10 }}
          />
        )}
      </section>
          </>
        )}

        {activeTab === "notify" && (
          <>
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
          <h2>定时提醒</h2>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={addReminder}>
              + 新增提醒
            </button>
            <button className="btn active" disabled={saving} onClick={() => persist(settings)}>
              保存提醒
            </button>
          </div>
        </div>
        <div className="rules-list">
          <div className="rule-item reminder-item rule-head">
            <span />
            <span className="row-desc">间隔</span>
            <span className="row-desc">提醒内容</span>
            <span className="row-desc">动作</span>
            <span />
          </div>
          {settings.reminders.map((rem) => (
            <div key={rem.id} className="reminder-block">
              <div className="rule-item reminder-item">
                <input
                  type="checkbox"
                  checked={rem.enabled}
                  onChange={(e) =>
                    persist({
                      ...settings,
                      reminders: settings.reminders.map((r) =>
                        r.id === rem.id ? { ...r, enabled: e.target.checked } : r
                      ),
                    })
                  }
                />
                <select
                  className="input"
                  value={rem.intervalMin}
                  onChange={(e) =>
                    persist({
                      ...settings,
                      reminders: settings.reminders.map((r) =>
                        r.id === rem.id ? { ...r, intervalMin: Number(e.target.value) } : r
                      ),
                    })
                  }
                >
                  {INTERVALS.map((n) => (
                    <option key={n} value={n}>
                      每 {n} 分钟
                    </option>
                  ))}
                </select>
                <input
                  className="input"
                  value={rem.message}
                  placeholder="提醒内容"
                  onChange={(e) => updateReminder(rem.id, { message: e.target.value })}
                  onBlur={() => persist(settings)}
                />
                <select
                  className="input"
                  value={rem.action}
                  onChange={(e) =>
                    persist({
                      ...settings,
                      reminders: settings.reminders.map((r) =>
                        r.id === rem.id ? { ...r, action: e.target.value } : r
                      ),
                    })
                  }
                >
                  {actions.map((act) => (
                    <option key={act.id} value={act.id}>
                      [{act.group}] {act.label}
                    </option>
                  ))}
                </select>
                <button className="btn danger" onClick={() => removeReminder(rem.id)}>
                  删
                </button>
              </div>
              <div className="reminder-window">
                <span className="row-desc">生效时段</span>
                <input
                  className="input"
                  type="time"
                  value={rem.windowStart}
                  onChange={(e) => updateReminder(rem.id, { windowStart: e.target.value })}
                  onBlur={() => persist(settings)}
                />
                <span className="row-desc">→</span>
                <input
                  className="input"
                  type="time"
                  value={rem.windowEnd}
                  onChange={(e) => updateReminder(rem.id, { windowEnd: e.target.value })}
                  onBlur={() => persist(settings)}
                />
                <span className="row-desc">留空或起≥止 = 全天</span>
              </div>
            </div>
          ))}
        </div>
        <div className="row-desc">
          进入生效时段后每满一个间隔提醒一次（首次从进入时段 / 启用起算一个间隔），走气泡 + 提示音；勿扰时段与隐身时只进收件箱。默认带两条示例，改间隔勾选启用即可。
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
          </>
        )}
      </div>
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
