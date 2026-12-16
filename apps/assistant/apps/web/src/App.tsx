import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FocusItem } from "@aibotnote/shared";
import {
  Activity,
  AlertTriangle,
  Bell,
  BookOpen,
  Calendar as CalendarIcon,
  CheckCircle2,
  LayoutDashboard,
  ListTodo,
  MessageSquare,
  Pin,
  Plus,
  Puzzle,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "./api";
import { formatLocalDate, formatLocalTime } from "./format";
import { CalendarView } from "./components/CalendarView";
import { ChannelManager } from "./components/ChannelManager";
import { ChatPanel } from "./components/ChatPanel";
import { FlowManager, PendingActionsBlock } from "./components/FlowManager";
import { PluginManager } from "./components/PluginManager";

type Tab = "dashboard" | "calendar" | "records" | "digests" | "plugins" | "settings";

function initialTab(): Tab {
  const raw = new URLSearchParams(window.location.search).get("tab");
  const allowed: Tab[] = ["dashboard", "calendar", "records", "digests", "plugins", "settings"];
  return raw && (allowed as string[]).includes(raw) ? (raw as Tab) : "dashboard";
}

function FocusCard({
  focus,
  onToggleComplete,
  onRevertEvent,
  onAskAi,
  onSaveRules,
}: {
  focus: FocusItem;
  onToggleComplete: (f: FocusItem) => void;
  onRevertEvent: (eventId: string) => void;
  onAskAi: (f: FocusItem) => void;
  onSaveRules: (
    f: FocusItem,
    rules: { keywords: string[]; incrementMetric: boolean; skipLlm: boolean },
  ) => void;
}) {
  const [showEvents, setShowEvents] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const existingRules = (focus.config?.rules ?? {}) as {
    keywords?: string[];
    incrementMetric?: boolean;
    skipLlm?: boolean;
  };
  const [keywordsText, setKeywordsText] = useState(
    (existingRules.keywords ?? []).join(", "),
  );
  const [incrementMetric, setIncrementMetric] = useState(
    Boolean(existingRules.incrementMetric || focus.focusType === "metric"),
  );
  const [skipLlm, setSkipLlm] = useState(Boolean(existingRules.skipLlm));
  const externalLinks = focus.externalLinks ?? [];
  const appliedEvents = (focus.recentEvents ?? []).filter(
    (e) => e.status === "applied",
  );
  const latestEvent = appliedEvents[0];

  return (
    <div
      className={`rounded-xl border p-3.5 transition ${
        focus.priority === "pinned"
          ? "border-rose-200 bg-rose-50/30"
          : "border-slate-200 bg-white"
      } shadow-xs`}
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {focus.priority === "pinned" && (
              <Pin className="h-3.5 w-3.5 shrink-0 text-rose-500" />
            )}
            {externalLinks.map((link) => (
              <span
                key={link.id}
                className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700"
              >
                {link.externalUrl ? (
                  <a href={link.externalUrl} target="_blank" rel="noreferrer">
                    {link.provider} #{link.externalId}
                  </a>
                ) : (
                  `${link.provider} #${link.externalId}`
                )}
              </span>
            ))}
            <span className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-500">
              {focus.lifecycle === "until_done" ? "达点停止" : "持续关注"}
            </span>
            {focus.dueAt && (
              <span className="rounded bg-amber-50 px-2 py-0.5 text-xs text-amber-700">
                {focus.dueText || focus.dueAt.slice(0, 10)}
              </span>
            )}
            {focus.metricValue !== null && (
              <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">
                累计 {focus.metricValue}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              onClick={() => setShowRules((v) => !v)}
              className={`rounded-lg border px-2.5 py-1 text-xs ${
                (existingRules.keywords?.length ?? 0) > 0
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50"
              }`}
              title="配置 L0 零 Token 关键词/计数规则"
            >
              L0 规则
            </button>
            <button
              onClick={() => onAskAi(focus)}
              className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
              title="基于此关注问 AI 理一理"
            >
              理一理
            </button>
            <button
              onClick={() => onToggleComplete(focus)}
              className={`rounded-lg border px-2.5 py-1 text-xs ${
                focus.status === "completed"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-slate-200 text-slate-600 hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700"
              }`}
            >
              {focus.status === "completed" ? "重新打开" : "标为完成"}
            </button>
          </div>
        </div>

        <h3 className="break-words text-base font-semibold leading-snug text-slate-900">
          {focus.title}
        </h3>

        {focus.currentSummary && (
          <p className="break-words text-sm leading-relaxed text-slate-600">
            {focus.currentSummary}
          </p>
        )}

        {showRules && (
          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
            <div className="font-medium text-slate-700">
              L0 零 Token 自动匹配规则（逗号分隔关键词）
            </div>
            <input
              value={keywordsText}
              onChange={(e) => setKeywordsText(e.target.value)}
              placeholder="例如：超时, 502, 验签失败"
              className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3 text-slate-600">
                <label className="flex cursor-pointer items-center gap-1">
                  <input
                    type="checkbox"
                    checked={incrementMetric}
                    onChange={(e) => setIncrementMetric(e.target.checked)}
                  />
                  命中自动计数 (+1)
                </label>
                <label className="flex cursor-pointer items-center gap-1">
                  <input
                    type="checkbox"
                    checked={skipLlm}
                    onChange={(e) => setSkipLlm(e.target.checked)}
                  />
                  仅规则处理（0 Token 跳过 AI）
                </label>
              </div>
              <button
                onClick={() => {
                  const keywords = keywordsText
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  onSaveRules(focus, { keywords, incrementMetric, skipLlm });
                  setShowRules(false);
                }}
                className="rounded bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700"
              >
                保存规则
              </button>
            </div>
          </div>
        )}
      </div>

      {latestEvent && (
        <div className="mt-3 flex items-start justify-between gap-2 border-t border-slate-100 pt-2.5 text-xs text-slate-500">
          <button
            onClick={() => setShowEvents((v) => !v)}
            className="break-words text-left hover:text-indigo-600"
            title={latestEvent.eventSummary}
          >
            最近动态：{latestEvent.eventSummary}（{appliedEvents.length} 条记录，点击溯源原文）
          </button>
          {latestEvent.prevSnapshot && (
            <button
              onClick={() => onRevertEvent(latestEvent.id)}
              className="ml-2 inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-slate-500 hover:bg-slate-100 hover:text-rose-600"
              title="撤销这次 AI 自动更新"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              撤销
            </button>
          )}
        </div>
      )}

      {showEvents && appliedEvents.length > 0 && (
        <div className="mt-2.5 space-y-2 rounded-lg bg-slate-50 p-2.5 text-xs">
          {appliedEvents.map((ev) => (
            <div key={ev.id} className="border-b border-slate-100 pb-1.5 last:border-0 last:pb-0">
              <div className="flex items-center justify-between text-slate-700">
                <span>{ev.eventSummary}</span>
                <span className="text-xs text-slate-400">
                  {formatLocalTime(ev.createdAt)}
                </span>
              </div>
              {ev.sourceContent && (
                <div className="mt-1 text-xs text-slate-500">
                  原文：{ev.sourceContent}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function App() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [captureText, setCaptureText] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [recordQuery, setRecordQuery] = useState("");
  const [scopedFocus, setScopedFocus] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [externalPrompt, setExternalPrompt] = useState<string | null>(null);
  const [newFocusTitle, setNewFocusTitle] = useState("");
  const [showUsageModal, setShowUsageModal] = useState(false);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4000);
  };

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ["dashboard"] });
    qc.invalidateQueries({ queryKey: ["focuses"] });
    qc.invalidateQueries({ queryKey: ["records"] });
    qc.invalidateQueries({ queryKey: ["calendar"] });
  };

  const dashboardQuery = useQuery({
    queryKey: ["dashboard"],
    queryFn: api.getDashboard,
  });

  const focusesQuery = useQuery({
    queryKey: ["focuses"],
    queryFn: () => api.getFocuses("all"),
  });

  const recordsQuery = useQuery({
    queryKey: ["records", recordQuery],
    queryFn: () => api.getRecords(recordQuery || undefined),
    enabled: tab === "records",
  });

  const digestsQuery = useQuery({
    queryKey: ["digests"],
    queryFn: api.getDigests,
    enabled: tab === "digests",
  });

  const usageQuery = useQuery({
    queryKey: ["usage"],
    queryFn: api.getUsage,
    enabled: showUsageModal,
  });

  const testReminderMutation = useMutation({
    mutationFn: api.testReminder,
    onSuccess: () => notify("已发送测试提醒"),
    onError: (err) =>
      notify(`提醒测试失败：${err instanceof Error ? err.message : String(err)}`),
  });

  const captureMutation = useMutation({
    mutationFn: (content: string) => api.createRecord(content),
    onSuccess: (res) => {
      setCaptureText("");
      invalidateAll();
      const parts = ["已记入本地库"];
      if (res.updatedFocusId) parts.push("已更新关联关注");
      if (res.createdFocusId) parts.push("已新建关注卡片");
      if (res.calendarEventId) parts.push("已同步到日历");
      if (res.error) parts.push(`抽取失败(${res.error})`);
      notify(parts.join(" · "));
    },
    onError: (err) => {
      notify(`记录失败：${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const updateFocusMutation = useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: Record<string, unknown>;
    }) => api.updateFocus(id, body),
    onSuccess: () => invalidateAll(),
  });

  const createFocusMutation = useMutation({
    mutationFn: (title: string) =>
      api.createFocus({ title, focusType: "todo", lifecycle: "until_done" }),
    onSuccess: () => {
      setNewFocusTitle("");
      invalidateAll();
      notify("已新建关注卡片");
    },
  });

  const revertEventMutation = useMutation({
    mutationFn: (eventId: string) => api.revertFocusEvent(eventId),
    onSuccess: () => {
      invalidateAll();
      notify("已撤销该次 AI 自动更新");
    },
  });

  const retryRecordMutation = useMutation({
    mutationFn: (id: string) => api.retryRecord(id),
    onSuccess: () => {
      invalidateAll();
      notify("已重新抽取完成");
    },
  });

  const summary = dashboardQuery.data;
  const allFocuses = focusesQuery.data?.items ?? [];
  const activeFocuses = allFocuses.filter((f) => f.status === "active");
  const completedFocuses = allFocuses.filter((f) => f.status !== "active");

  const handleCaptureSubmit = () => {
    const trimmed = captureText.trim();
    if (!trimmed || captureMutation.isPending) return;
    captureMutation.mutate(trimmed);
  };

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 font-bold text-white">
                金
              </div>
              <div>
                <div className="text-sm font-bold text-slate-900">小金助理</div>
                <div className="text-[11px] text-slate-400">
                  本地个人 AI 助理
                </div>
              </div>
            </div>

            <nav className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 text-xs font-medium">
              {(
                [
                  ["dashboard", "看板", LayoutDashboard],
                  ["calendar", "日历", CalendarIcon],
                  ["records", "记录流", ListTodo],
                  ["digests", "整理库", BookOpen],
                  ["plugins", "插件", Puzzle],
                  ["settings", "设置", Settings],
                ] as const
              ).map(([key, label, Icon]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition ${
                    tab === key
                      ? "bg-white text-indigo-700 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="hidden items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-slate-600 md:flex">
              <span>
                活跃关注 <strong className="text-slate-900">{summary?.activeFocusCount ?? 0}</strong>
              </span>
              <span className="text-slate-300">|</span>
              <span>
                今日记录 <strong className="text-slate-900">{summary?.todayRecordCount ?? 0}</strong>
              </span>
              <span className="text-slate-300">|</span>
              <span>
                抽取失败{" "}
                <strong className="text-rose-600">
                  {summary?.failedRecordCount ?? 0}
                </strong>
              </span>
            </div>

            <button
              onClick={() => setShowUsageModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-600 hover:bg-slate-50"
              title="查看 Token 成本账单、抽取失败重试与提醒测试"
            >
              <Activity className="h-3.5 w-3.5 text-indigo-600" />
              账单/提醒
              {(summary?.failedRecordCount ?? 0) > 0 && (
                <span className="rounded-full bg-rose-500 px-1.5 text-[10px] text-white">
                  {summary?.failedRecordCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      {showUsageModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2 text-base font-semibold text-slate-900">
                <Activity className="h-5 w-5 text-indigo-600" />
                Token 用量账单与主动提醒
              </div>
              <button
                onClick={() => setShowUsageModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50/50 p-3">
                <div>
                  <div className="font-medium text-slate-900">
                    桌面提醒
                  </div>
                  <div className="text-xs text-slate-500">
                    日程前 15 分钟 · 高优关注超时自动提醒
                  </div>
                </div>
                <button
                  onClick={() => testReminderMutation.mutate()}
                  disabled={testReminderMutation.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                >
                  <Bell className="h-3.5 w-3.5" />
                  测试桌面提醒
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="text-xs text-slate-500">今日调用次数</div>
                  <div className="mt-1 text-lg font-bold text-slate-900">
                    {usageQuery.data?.today.calls ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="text-xs text-slate-500">今日输入 Token</div>
                  <div className="mt-1 text-lg font-bold text-slate-900">
                    {usageQuery.data?.today.promptTokens ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="text-xs text-slate-500">今日输出 Token</div>
                  <div className="mt-1 text-lg font-bold text-slate-900">
                    {usageQuery.data?.today.completionTokens ?? 0}
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-2 text-xs font-semibold text-slate-700">
                  近 7 天分档消耗明细（L1 小模型 vs L3 强模型）
                </div>
                {(usageQuery.data?.last7Days.length ?? 0) === 0 ? (
                  <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-400">
                    暂无云端模型调用记录（L0 规则与本地启发式均为 0 Token）
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-lg border border-slate-200 text-xs">
                    <table className="w-full text-left">
                      <thead className="bg-slate-50 text-slate-500">
                        <tr>
                          <th className="px-3 py-2">日期</th>
                          <th className="px-3 py-2">档位</th>
                          <th className="px-3 py-2">模型</th>
                          <th className="px-3 py-2 text-right">次数</th>
                          <th className="px-3 py-2 text-right">总 Token</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {usageQuery.data?.last7Days.map((row, idx) => (
                          <tr key={idx}>
                            <td className="px-3 py-2">{row.date}</td>
                            <td className="px-3 py-2 font-semibold">{row.tier}</td>
                            <td className="px-3 py-2 font-mono">{row.model}</td>
                            <td className="px-3 py-2 text-right">{row.calls}</td>
                            <td className="px-3 py-2 text-right">
                              {row.promptTokens + row.completionTokens}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {(usageQuery.data?.failedRecords.length ?? 0) > 0 && (
                <div>
                  <div className="mb-2 text-xs font-semibold text-rose-700">
                    抽取失败记录（{usageQuery.data?.failedRecords.length} 条，支持一键重试）
                  </div>
                  <div className="space-y-1.5">
                    {usageQuery.data?.failedRecords.map((r) => (
                      <div
                        key={r.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/50 p-2 text-xs"
                      >
                        <div className="min-w-0 flex-1 truncate text-slate-700">
                          {r.content}
                        </div>
                        <button
                          onClick={() => {
                            retryRecordMutation.mutate(r.id);
                            qc.invalidateQueries({ queryKey: ["usage"] });
                          }}
                          className="shrink-0 rounded bg-rose-600 px-2 py-1 text-white hover:bg-rose-700"
                        >
                          重试
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white shadow-lg">
          {toast}
        </div>
      )}

      <main className="mx-auto grid max-w-[1440px] grid-cols-1 gap-4 px-4 py-4 xl:grid-cols-[1fr_370px]">
        <div className="space-y-4">
          <section className="rounded-xl border border-indigo-200 bg-white p-3.5 shadow-xs">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-indigo-600" />
              <input
                value={captureText}
                onChange={(e) => setCaptureText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleCaptureSubmit();
                  }
                }}
                placeholder="随手记一记：如“刚把接口文档改完，明天下午三点评审”"
                className="flex-1 text-sm text-slate-900 outline-none placeholder:text-slate-400"
              />
              <button
                onClick={handleCaptureSubmit}
                disabled={captureMutation.isPending || !captureText.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" />
                {captureMutation.isPending ? "处理中..." : "记一记"}
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              <span>试试点一下：</span>
              {[
                "刚把接口文档改完，明天下午三点评审",
                "异常排查搞定了，前后总共花了 2 小时",
                "明天要交周报，先记个待办",
              ].map((example) => (
                <button
                  key={example}
                  onClick={() => setCaptureText(example)}
                  className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600 hover:bg-indigo-50 hover:text-indigo-700"
                >
                  {example.slice(0, 22)}...
                </button>
              ))}
            </div>
          </section>

          {tab === "dashboard" && (
            <div className="space-y-4">
              <PendingActionsBlock onNotify={notify} />

              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-800">
                    我的关注（{activeFocuses.length}）
                  </h2>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={newFocusTitle}
                      onChange={(e) => setNewFocusTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newFocusTitle.trim()) {
                          createFocusMutation.mutate(newFocusTitle.trim());
                        }
                      }}
                      placeholder="手动添加关注项..."
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs outline-none focus:border-indigo-500"
                    />
                    <button
                      onClick={() => {
                        if (newFocusTitle.trim()) {
                          createFocusMutation.mutate(newFocusTitle.trim());
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      新建
                    </button>
                  </div>
                </div>

                {activeFocuses.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
                    暂无活跃关注项。在上方随手记一条，或手动新建一个关注试试！
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {activeFocuses.map((f) => (
                      <FocusCard
                        key={f.id}
                        focus={f}
                        onToggleComplete={(item) =>
                          updateFocusMutation.mutate({
                            id: item.id,
                            body: {
                              status:
                                item.status === "completed"
                                  ? "active"
                                  : "completed",
                            },
                          })
                        }
                        onRevertEvent={(evId) =>
                          revertEventMutation.mutate(evId)
                        }
                        onAskAi={(item) => {
                          setScopedFocus({ id: item.id, title: item.title });
                          setExternalPrompt(
                            `帮我理一理关于「${item.title}」的所有记录与当前进展`,
                          );
                        }}
                        onSaveRules={(item, rules) => {
                          updateFocusMutation.mutate({
                            id: item.id,
                            body: { config: { ...item.config, rules } },
                          });
                          notify("L0 零 Token 规则已保存");
                        }}
                      />
                    ))}
                  </div>
                )}
              </section>

              {completedFocuses.length > 0 && (
                <section className="space-y-2 pt-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    已完成 / 已归档（{completedFocuses.length}）
                  </div>
                  <div className="grid grid-cols-1 gap-2 opacity-75 md:grid-cols-2">
                    {completedFocuses.map((f) => (
                      <FocusCard
                        key={f.id}
                        focus={f}
                        onToggleComplete={(item) =>
                          updateFocusMutation.mutate({
                            id: item.id,
                            body: { status: "active" },
                          })
                        }
                        onRevertEvent={(evId) =>
                          revertEventMutation.mutate(evId)
                        }
                        onAskAi={(item) => {
                          setScopedFocus({ id: item.id, title: item.title });
                          setExternalPrompt(
                            `帮我复盘「${item.title}」的历史记录`,
                          );
                        }}
                        onSaveRules={(item, rules) => {
                          updateFocusMutation.mutate({
                            id: item.id,
                            body: { config: { ...item.config, rules } },
                          });
                          notify("L0 零 Token 规则已保存");
                        }}
                      />
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}

          {tab === "settings" && (
            <div className="space-y-4">
              <ChannelManager onNotify={notify} />
              <FlowManager onNotify={notify} />
            </div>
          )}

          {tab === "plugins" && <PluginManager onNotify={notify} />}

          {tab === "calendar" && (
            <CalendarView
              onAskAiForDay={(date) =>
                setExternalPrompt(`帮我理一理 ${date} 这一天的所有记录和进展`)
              }
            />
          )}

          {tab === "records" && (
            <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  记一记 · 原始记录流
                </h2>
                <input
                  value={recordQuery}
                  onChange={(e) => setRecordQuery(e.target.value)}
                  placeholder="SQLite FTS5 全文检索..."
                  className="w-60 rounded-lg border border-slate-200 px-3 py-1.5 text-xs outline-none focus:border-indigo-500"
                />
              </div>
              <div className="space-y-2">
                {(recordsQuery.data?.items ?? []).map((r) => (
                  <div
                    key={r.id}
                    className="rounded-lg border border-slate-100 bg-slate-50/70 p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[10px] text-slate-400">
                          {r.id}
                        </span>
                        <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[10px] text-slate-600">
                          {r.recordType}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                          {r.source}
                        </span>
                        {r.tags.map((t) => (
                          <span
                            key={t}
                            className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-slate-400">
                        <span>{formatLocalTime(r.occurredAt)}</span>
                        {r.processingStatus === "failed" && (
                          <button
                            onClick={() => retryRecordMutation.mutate(r.id)}
                            className="inline-flex items-center gap-1 rounded bg-rose-100 px-2 py-0.5 text-rose-700 hover:bg-rose-200"
                          >
                            <AlertTriangle className="h-3 w-3" />
                            重试抽取
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="mt-1.5 text-slate-800">{r.content}</p>
                  </div>
                ))}
                {(recordsQuery.data?.items ?? []).length === 0 && (
                  <p className="py-6 text-center text-xs text-slate-400">
                    暂无匹配记录
                  </p>
                )}
              </div>
            </section>
          )}

          {tab === "digests" && (
            <section className="space-y-3">
              {(digestsQuery.data?.items ?? []).map((d) => (
                <div
                  key={d.id}
                  className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
                >
                  <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-2">
                    <div className="flex items-center gap-2">
                      <MessageSquare className="h-4 w-4 text-indigo-600" />
                      <h3 className="text-sm font-semibold text-slate-900">
                        {d.title}
                      </h3>
                    </div>
                    <span className="text-xs text-slate-400">
                      {d.periodDate || formatLocalDate(d.createdAt)}
                    </span>
                  </div>
                  <div className="prose prose-xs max-w-none text-slate-700">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {d.contentMd}
                    </ReactMarkdown>
                  </div>
                </div>
              ))}
              {(digestsQuery.data?.items ?? []).length === 0 && (
                <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-400">
                  暂无已保存的整理报告。在右侧聊天框勾选“保存为整理报告”后即可沉淀到这里。
                </div>
              )}
            </section>
          )}
        </div>

        <div className="xl:sticky xl:top-16 xl:self-start">
          <ChatPanel
            scopedFocus={scopedFocus}
            onClearScope={() => setScopedFocus(null)}
            externalPrompt={externalPrompt}
            onConsumeExternalPrompt={() => setExternalPrompt(null)}
          />
        </div>
      </main>
    </div>
  );
}
