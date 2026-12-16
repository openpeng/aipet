import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Play,
  Puzzle,
  RefreshCw,
  RotateCw,
  ScrollText,
  Settings2,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { pluginApi, type PluginDescriptor } from "../api";

const STATUS_LABEL: Record<PluginDescriptor["status"], string> = {
  not_installed: "未安装",
  disabled: "已停用",
  running: "运行中",
  error: "错误",
};

const STATUS_CLASS: Record<PluginDescriptor["status"], string> = {
  not_installed: "bg-slate-100 text-slate-500",
  disabled: "bg-amber-50 text-amber-700",
  running: "bg-emerald-50 text-emerald-700",
  error: "bg-rose-50 text-rose-700",
};

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function initialDraft(p: PluginDescriptor): Record<string, unknown> {
  const draft: Record<string, unknown> = {};
  const props = p.configSchema?.properties ?? {};
  for (const [key, prop] of Object.entries(props)) {
    const value = p.config[key] ?? prop.default;
    if (prop.type === "array" || prop.type === "object") {
      draft[key] = value === undefined ? "" : JSON.stringify(value);
    } else if (prop.type === "boolean") {
      draft[key] = Boolean(value);
    } else {
      draft[key] = value === undefined || value === null ? "" : String(value);
    }
  }
  return draft;
}

function panelUrl(pluginId: string, entry: string): string {
  const path = entry.startsWith("/") ? entry : `/${entry}`;
  return `/api/plugins/${encodeURIComponent(pluginId)}${path}`;
}

export function PluginManager({ onNotify }: { onNotify: (msg: string) => void }) {
  const [items, setItems] = useState<PluginDescriptor[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openConfig, setOpenConfig] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const [secretDrafts, setSecretDrafts] = useState<Record<string, Record<string, string>>>({});
  const [deleteData, setDeleteData] = useState<Record<string, boolean>>({});
  const [logs, setLogs] = useState<Record<string, string | null>>({});
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({});
  const [openPanels, setOpenPanels] = useState<Record<string, boolean>>({});
  const [panelNonce, setPanelNonce] = useState<Record<string, number>>({});
  const fileRef = useRef<HTMLInputElement | null>(null);

  const refresh = async () => {
    try {
      const res = await pluginApi.list();
      setItems(res.items);
    } catch (err) {
      onNotify(`插件列表加载失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (id: string, fn: () => Promise<unknown>, okMsg: string) => {
    setBusyId(id);
    try {
      await fn();
      await refresh();
      onNotify(okMsg);
    } catch (err) {
      onNotify(`${okMsg}失败：${err instanceof Error ? err.message : String(err)}`);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const installFile = async (file: File) => {
    setBusyId("__install__");
    try {
      const base64 = arrayBufferToBase64(await file.arrayBuffer());
      const res = await pluginApi.installZipBase64(file.name, base64);
      await refresh();
      onNotify(`已安装 ${res.item.name}（默认停用，启用前请先配置）`);
    } catch (err) {
      onNotify(`安装失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const toggleConfig = (p: PluginDescriptor) => {
    const next = !openConfig[p.id];
    setOpenConfig((cur) => ({ ...cur, [p.id]: next }));
    if (next && !drafts[p.id]) {
      setDrafts((cur) => ({ ...cur, [p.id]: initialDraft(p) }));
    }
  };

  const saveConfig = async (p: PluginDescriptor) => {
    const draft = drafts[p.id] ?? initialDraft(p);
    const props = p.configSchema?.properties ?? {};
    const config: Record<string, unknown> = {};
    try {
      for (const [key, prop] of Object.entries(props)) {
        const raw = draft[key];
        if (prop.type === "boolean") {
          config[key] = Boolean(raw);
        } else if (prop.type === "number") {
          if (raw === "" || raw === undefined || raw === null) continue;
          const n = Number(raw);
          if (!Number.isFinite(n)) throw new Error(`${prop.title ?? key} 必须是数字`);
          config[key] = n;
        } else if (prop.type === "array" || prop.type === "object") {
          const text = String(raw ?? "").trim();
          if (!text) continue;
          try {
            config[key] = JSON.parse(text);
          } catch {
            throw new Error(`${prop.title ?? key} 必须是合法 JSON`);
          }
        } else {
          config[key] = String(raw ?? "");
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
      return;
    }
    const secrets: Record<string, string> = {};
    for (const s of p.secrets) {
      const val = secretDrafts[p.id]?.[s.key]?.trim() ?? "";
      if (val) secrets[s.key] = val;
    }
    await run(
      p.id,
      async () => {
        const res = await pluginApi.updateConfig(p.id, {
          config,
          ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        });
        setDrafts((cur) => ({ ...cur, [p.id]: initialDraft(res.item) }));
        setSecretDrafts((cur) => ({ ...cur, [p.id]: {} }));
      },
      `已保存 ${p.name} 配置${p.status === "running" ? "并重载插件" : ""}`,
    );
  };

  const toggleLogs = async (p: PluginDescriptor) => {
    const next = !openLogs[p.id];
    setOpenLogs((cur) => ({ ...cur, [p.id]: next }));
    if (next) {
      try {
        const res = await pluginApi.logs(p.id);
        setLogs((cur) => ({ ...cur, [p.id]: res.logs || "（暂无日志）" }));
      } catch (err) {
        setLogs((cur) => ({
          ...cur,
          [p.id]: `日志加载失败：${err instanceof Error ? err.message : String(err)}`,
        }));
      }
    }
  };

  return (
    <section className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Puzzle className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">插件管理</h2>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500">
              {items.filter((i) => i.installed).length} 已安装 / {items.length} 总量
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </button>
            <button
              onClick={() => fileRef.current?.click()}
              disabled={busyId === "__install__"}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              {busyId === "__install__" ? "安装中…" : "安装 .aibotplugin"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".aibotplugin,application/zip"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void installFile(file);
              }}
            />
          </div>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          每个插件使用独立目录（代码在 <code>plugins/&lt;id&gt;</code>，数据在{" "}
          <code>plugin-data/&lt;id&gt;</code>）。插件是受信代码，运行在本机助理进程内，权限声明仅用于宿主 API
          门控与安装前展示，不是安全沙箱。内置目录仅包含通用示例插件。
        </p>
      </div>

      {loading && <p className="text-xs text-slate-400">正在加载插件列表…</p>}

      {!loading && items.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-400">
          暂无插件。可安装 .aibotplugin 或从内置示例目录安装。
        </div>
      )}

      <div className="space-y-3">
        {items.map((p) => {
          const busy = busyId === p.id;
          const isOpen = Boolean(openConfig[p.id]);
          const draft = drafts[p.id] ?? initialDraft(p);
          const props = p.configSchema?.properties ?? {};
          const required = new Set(p.configSchema?.required ?? []);
          return (
            <div key={p.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">{p.name}</span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {p.id}@{p.version}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS_CLASS[p.status]}`}
                    >
                      {STATUS_LABEL[p.status]}
                    </span>
                    {p.source && (
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500">
                        {p.source === "catalog" ? "内置目录" : p.source === "file" ? "文件安装" : p.source}
                      </span>
                    )}
                  </div>
                  {p.description && <p className="text-xs leading-relaxed text-slate-600">{p.description}</p>}
                  {p.permissions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[11px] text-slate-400">
                      <span>权限：</span>
                      {p.permissions.map((perm) => (
                        <span key={perm} className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">
                          {perm}
                        </span>
                      ))}
                    </div>
                  )}
                  {p.panels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[11px] text-slate-400">
                      <span>面板：</span>
                      {p.panels.map((panel) => {
                        const key = `${p.id}:${panel.id}`;
                        const openable = p.status === "running" && Boolean(panel.entry);
                        const active = Boolean(openPanels[key]) && openable;
                        const hint =
                          p.status !== "running"
                            ? "启用插件后可打开面板"
                            : panel.entry
                              ? "打开 / 收起插件面板"
                              : "该面板未提供页面入口（entry）";
                        return (
                          <button
                            key={`${panel.from}:${panel.id}`}
                            type="button"
                            disabled={!openable}
                            title={hint}
                            onClick={() =>
                              setOpenPanels((cur) => ({ ...cur, [key]: !cur[key] }))
                            }
                            className={`rounded px-1.5 py-0.5 transition ${
                              openable
                                ? active
                                  ? "bg-indigo-600 text-white"
                                  : "bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                                : "cursor-not-allowed bg-slate-100 text-slate-400"
                            }`}
                          >
                            {panel.title}
                            {p.status !== "running"
                              ? "（需启用）"
                              : panel.entry
                                ? ""
                                : "（无页面）"}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {p.lastError && (
                    <div className="flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-xs text-rose-700">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span className="break-words">{p.lastError}</span>
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                  {!p.installed && p.catalogAvailable && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run(
                          p.id,
                          () => pluginApi.installFromCatalog(p.id),
                          `已安装 ${p.name}（默认停用）`,
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      从内置目录安装
                    </button>
                  )}
                  {p.installed && p.status !== "running" && (
                    <button
                      disabled={busy}
                      onClick={() => void run(p.id, () => pluginApi.enable(p.id), `已启用 ${p.name}`)}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5" />
                      启用
                    </button>
                  )}
                  {p.installed && (
                    <button
                      disabled={busy}
                      onClick={() => void run(p.id, () => pluginApi.reload(p.id), `已重载 ${p.name}`)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                      title="重新执行 activate（配置/密钥变更会自动重载；升级代码若未生效请重启助理）"
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                      重载
                    </button>
                  )}
                  {p.installed && p.status === "running" && (
                    <button
                      disabled={busy}
                      onClick={() => void run(p.id, () => pluginApi.disable(p.id), `已停用 ${p.name}`)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Square className="h-3.5 w-3.5" />
                      停用
                    </button>
                  )}
                  {p.installed && (
                    <button
                      disabled={busy}
                      onClick={() => toggleConfig(p)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                    >
                      <Settings2 className="h-3.5 w-3.5" />
                      配置
                    </button>
                  )}
                  {p.installed && (
                    <button
                      disabled={busy}
                      onClick={() => void toggleLogs(p)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                    >
                      <ScrollText className="h-3.5 w-3.5" />
                      日志
                    </button>
                  )}
                  {p.installed && (
                    <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                      <input
                        type="checkbox"
                        checked={Boolean(deleteData[p.id])}
                        onChange={(e) =>
                          setDeleteData((cur) => ({ ...cur, [p.id]: e.target.checked }))
                        }
                      />
                      同时删除数据
                    </label>
                  )}
                  {p.installed && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run(
                          p.id,
                          () => pluginApi.uninstall(p.id, Boolean(deleteData[p.id])),
                          `已卸载 ${p.name}`,
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      卸载
                    </button>
                  )}
                </div>
              </div>

              {p.installed && isOpen && (
                <div className="mt-3 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  {Object.keys(props).length === 0 && p.secrets.length === 0 && (
                    <p className="text-slate-400">该插件没有可配置项。</p>
                  )}
                  {Object.entries(props).map(([key, prop]) => {
                    const value = draft[key];
                    const label = `${prop.title ?? key}${required.has(key) ? " *" : ""}`;
                    if (prop.type === "boolean") {
                      return (
                        <label key={key} className="flex items-center gap-2 text-slate-700">
                          <input
                            type="checkbox"
                            checked={Boolean(value)}
                            onChange={(e) =>
                              setDrafts((cur) => ({
                                ...cur,
                                [p.id]: { ...(cur[p.id] ?? draft), [key]: e.target.checked },
                              }))
                            }
                          />
                          <span>{label}</span>
                          {prop.description && (
                            <span className="text-slate-400">— {prop.description}</span>
                          )}
                        </label>
                      );
                    }
                    if (prop.enum) {
                      return (
                        <div key={key} className="space-y-1">
                          <div className="font-medium text-slate-700">{label}</div>
                          <select
                            value={String(value ?? "")}
                            onChange={(e) =>
                              setDrafts((cur) => ({
                                ...cur,
                                [p.id]: { ...(cur[p.id] ?? draft), [key]: e.target.value },
                              }))
                            }
                            className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
                          >
                            {prop.enum.map((opt) => (
                              <option key={String(opt)} value={String(opt)}>
                                {String(opt)}
                              </option>
                            ))}
                          </select>
                          {prop.description && (
                            <p className="text-[11px] text-slate-400">{prop.description}</p>
                          )}
                        </div>
                      );
                    }
                    const isLong = prop.type === "array" || prop.type === "object";
                    return (
                      <div key={key} className="space-y-1">
                        <div className="font-medium text-slate-700">{label}</div>
                        {isLong ? (
                          <textarea
                            rows={2}
                            value={String(value ?? "")}
                            onChange={(e) =>
                              setDrafts((cur) => ({
                                ...cur,
                                [p.id]: { ...(cur[p.id] ?? draft), [key]: e.target.value },
                              }))
                            }
                            placeholder="JSON"
                            className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs outline-none focus:border-indigo-500"
                          />
                        ) : (
                          <input
                            type={prop.type === "number" ? "number" : "text"}
                            value={String(value ?? "")}
                            min={prop.minimum}
                            max={prop.maximum}
                            onChange={(e) =>
                              setDrafts((cur) => ({
                                ...cur,
                                [p.id]: { ...(cur[p.id] ?? draft), [key]: e.target.value },
                              }))
                            }
                            className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
                          />
                        )}
                        {prop.description && (
                          <p className="text-[11px] text-slate-400">{prop.description}</p>
                        )}
                      </div>
                    );
                  })}
                  {p.secrets.map((s) => (
                    <div key={s.key} className="space-y-1">
                      <div className="font-medium text-slate-700">
                        {s.label ?? s.key}{" "}
                        <span className="font-mono text-[10px] text-slate-400">{s.key}</span>{" "}
                        {s.configured ? (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700">
                            已配置（只写不读回）
                          </span>
                        ) : (
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] text-slate-500">
                            未配置
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="password"
                          autoComplete="off"
                          value={secretDrafts[p.id]?.[s.key] ?? ""}
                          onChange={(e) =>
                            setSecretDrafts((cur) => ({
                              ...cur,
                              [p.id]: { ...(cur[p.id] ?? {}), [s.key]: e.target.value },
                            }))
                          }
                          placeholder={s.configured ? "留空保持不变；输入新值可替换" : "输入密钥值"}
                          className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
                        />
                        {s.configured && (
                          <button
                            disabled={busy}
                            onClick={() =>
                              void run(
                                p.id,
                                () => pluginApi.updateConfig(p.id, { secrets: { [s.key]: "" } }),
                                `已清除 ${s.label ?? s.key}`,
                              )
                            }
                            className="rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-500 hover:bg-white"
                            title="清除该密钥"
                          >
                            清除
                          </button>
                        )}
                      </div>
                      {s.description && (
                        <p className="text-[11px] text-slate-400">{s.description}</p>
                      )}
                    </div>
                  ))}
                  <div className="flex justify-end gap-1.5 pt-1">
                    <button
                      disabled={busy}
                      onClick={() => void saveConfig(p)}
                      className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {busy ? "保存中…" : "保存配置"}
                    </button>
                  </div>
                </div>
              )}

              {Boolean(openLogs[p.id]) && (
                <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-900 p-3 font-mono text-[11px] leading-relaxed text-slate-100">
                  {logs[p.id] ?? "加载中…"}
                </pre>
              )}

              {p.panels.map((panel) => {
                const key = `${p.id}:${panel.id}`;
                if (!openPanels[key] || p.status !== "running" || !panel.entry) return null;
                return (
                  <div
                    key={`panel:${panel.id}`}
                    className="mt-3 overflow-hidden rounded-lg border border-slate-200 bg-white"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5">
                      <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-700">
                        <ScrollText className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
                        <span className="truncate">{panel.title}</span>
                        <span className="font-mono text-[10px] text-slate-400">{panel.id}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setPanelNonce((cur) => ({ ...cur, [key]: (cur[key] ?? 0) + 1 }))
                          }
                          className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                        >
                          <RefreshCw className="h-3 w-3" />
                          刷新面板
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setOpenPanels((cur) => ({ ...cur, [key]: false }))
                          }
                          className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                        >
                          收起
                        </button>
                      </div>
                    </div>
                    <iframe
                      key={`${key}:${panelNonce[key] ?? 0}`}
                      title={`${p.name} · ${panel.title}`}
                      src={panelUrl(p.id, panel.entry)}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                      className="h-[540px] w-full border-0 bg-white"
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}
