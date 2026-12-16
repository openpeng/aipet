import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FlowItem, FlowRunItem, PendingActionItem } from "@aibotnote/shared";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Play,
  Workflow,
  X,
} from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { formatLocalTime } from "../format";

interface StepDraft {
  action: string;
  approval: "auto" | "manual";
  params: string; // JSON text
  condition: string; // JSON text (optional)
}

interface FlowDraft {
  id: string;
  name: string;
  enabled: boolean;
  triggerSource: string;
  triggerType: string;
  branchAllow: string;
  authorAllow: string;
  scopeAllow: string;
  mode: "auto" | "manual";
  steps: StepDraft[];
}

function emptyDraft(): FlowDraft {
  return {
    id: "",
    name: "",
    enabled: true,
    triggerSource: "",
    triggerType: "",
    branchAllow: "",
    authorAllow: "",
    scopeAllow: "",
    mode: "auto",
    steps: [],
  };
}

function draftFromFlow(flow: FlowItem): FlowDraft {
  return {
    id: flow.id,
    name: flow.name,
    enabled: flow.enabled,
    triggerSource: flow.trigger.source ?? "",
    triggerType: flow.trigger.type ?? "",
    branchAllow: (flow.guard.branchAllow ?? []).join(","),
    authorAllow: (flow.guard.authorAllow ?? []).join(","),
    scopeAllow: (flow.guard.scopeAllow ?? []).join(","),
    mode: flow.guard.mode ?? "auto",
    steps: flow.steps.map((s) => ({
      action: s.action,
      approval: s.approval ?? "auto",
      params: JSON.stringify(s.params ?? {}, null, 2),
      condition: s.condition ? JSON.stringify(s.condition, null, 2) : "",
    })),
  };
}

function parseCsv(value: string): string[] {
  return value
    .split(/[,，]/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function parseJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("参数必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Actions that only touch the local database. They need no allowlist —
 * mirrors LOCAL_ACTION_PREFIXES in the backend ActionRegistry.
 */
const LOCAL_ACTION_PREFIXES = [
  "record",
  "focus",
  "calendar",
  "digest",
  "timesheet",
  "notify",
  "watch",
];

function isLocalAction(action: string): boolean {
  const prefix = action.split(".")[0];
  return LOCAL_ACTION_PREFIXES.includes(prefix);
}

const runBadge: Record<FlowRunItem["status"], string> = {
  pending: "bg-slate-100 text-slate-600",
  running: "bg-sky-100 text-sky-700",
  awaiting_approval: "bg-amber-100 text-amber-800",
  succeeded: "bg-emerald-100 text-emerald-700",
  failed: "bg-rose-100 text-rose-700",
};

const runLabel: Record<FlowRunItem["status"], string> = {
  pending: "待执行",
  running: "执行中",
  awaiting_approval: "待人工确认",
  succeeded: "成功",
  failed: "失败",
};

/** Pending external writes awaiting human confirmation. */
export function PendingActionsBlock({
  onNotify,
}: {
  onNotify: (msg: string) => void;
}) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["pendingActions"],
    // 只展示真正等待人工确认的动作（status=pending）。已执行/已拒绝/已失败
    // 的动作是历史记录，不应再出现在“待人工确认”列表里，否则按钮点了没反应。
    queryFn: () => api.getPendingActions("pending"),
    refetchInterval: 15000,
  });
  const items = query.data?.items ?? [];

  const confirmMutation = useMutation({
    mutationFn: (id: string) => api.confirmPendingAction(id),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["pendingActions"] });
      qc.invalidateQueries({ queryKey: ["flowRuns"] });
      qc.invalidateQueries({ queryKey: ["flows"] });
      onNotify(
        res.item.status === "executed"
          ? `已执行动作 ${res.item.actionType}`
          : `动作执行失败：${res.item.errorMessage ?? "未知错误"}`,
      );
    },
    onError: (err) =>
      onNotify(
        `执行失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => api.rejectPendingAction(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pendingActions"] });
      qc.invalidateQueries({ queryKey: ["flowRuns"] });
      onNotify("已拒绝该动作，对应流程已终止");
    },
  });

  if (items.length === 0) return null;

  return (
    <section className="rounded-xl border border-amber-200 bg-amber-50/60 p-4">
      <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-amber-900">
        <AlertTriangle className="h-4 w-4 text-amber-600" />
        待人工确认的外部写动作（{items.length}）
      </div>
      <div className="space-y-2">
        {items.map((item) => (
          <div
            key={item.id}
            className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-white p-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded bg-amber-100 px-2 py-0.5 font-semibold text-amber-800">
                  {item.actionType}
                </span>
                <span className="text-slate-500">provider: {item.provider}</span>
                {item.targetId && (
                  <span className="text-slate-500">
                    {targetLabel(item.actionType)} {item.targetId}
                  </span>
                )}
              </div>
              <div className="truncate text-xs text-slate-600">
                {pendingActionSummary(item)}
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <button
                onClick={() => confirmMutation.mutate(item.id)}
                disabled={confirmMutation.isPending}
                className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <Check className="h-3 w-3" /> 确认执行
              </button>
              <button
                onClick={() => rejectMutation.mutate(item.id)}
                disabled={rejectMutation.isPending}
                className="inline-flex items-center gap-1 rounded bg-slate-500 px-2 py-1 text-xs font-medium text-white hover:bg-slate-600 disabled:opacity-50"
              >
                <X className="h-3 w-3" /> 拒绝
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** 待确认动作的「命令/内容」摘要：优先展示触发它的原文，避免把未解析的 {{event...}} 模板原样显示。 */
function pendingActionSummary(item: PendingActionItem): string {
  const event = item.payload?.event as { text?: string } | undefined;
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  if (text) return `命令：${text}`;
  return JSON.stringify(item.payload?.params ?? {});
}

/** 目标字段的语义标签：插件可自行扩展 provider 语义。 */
function targetLabel(actionType: string): string {
  const provider = actionType.split(".")[0];
  return provider === "core" ? "目标" : provider;
}

/** Reusable flow templates — browse and apply with one click. */
function TemplateLibrary({
  onNotify,
}: {
  onNotify: (msg: string) => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});

  const templatesQuery = useQuery({
    queryKey: ["flowTemplates"],
    queryFn: api.getFlowTemplates,
    enabled: open,
  });
  const templates = templatesQuery.data?.items ?? [];
  const current = templates.find((t) => t.id === selected) ?? null;

  const applyMutation = useMutation({
    mutationFn: (vars: { id: string; variables: Record<string, unknown> }) =>
      api.applyFlowTemplate(vars.id, vars.variables),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      qc.invalidateQueries({ queryKey: ["flowTemplates"] });
      onNotify(
        res.created
          ? `已应用模板「${res.item.name}」`
          : `模板「${res.item.name}」已更新现有流程`,
      );
      setSelected(null);
      setValues({});
    },
    onError: (err) =>
      onNotify(
        `应用模板失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  function pick(id: string) {
    const t = templates.find((x) => x.id === id);
    setSelected(id);
    // Prefill with the template defaults.
    const initial: Record<string, string> = {};
    for (const v of t?.variables ?? []) {
      initial[v.key] = Array.isArray(v.default)
        ? v.default.join(",")
        : String(v.default ?? "");
    }
    setValues(initial);
  }

  return (
    <section className="rounded-xl border border-teal-200 bg-teal-50/50 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-teal-900">
          <Workflow className="h-4 w-4 text-teal-600" />
          流程模板库
        </div>
        <button
          onClick={() => setOpen((v) => !v)}
          className="rounded border border-teal-300 bg-white px-2 py-1 text-xs font-medium text-teal-700 hover:bg-teal-100"
        >
          {open ? "收起模板库" : "浏览模板库"}
        </button>
      </div>

      {open && (
        <>
          {templates.length === 0 ? (
            <p className="text-xs text-teal-700">
              暂无模板（模板位于 apps/server/flows/templates/*.yaml）。
            </p>
          ) : (
            <div className="space-y-2">
              {templates.map((t) => (
                <div
                  key={t.id}
                  className="rounded-lg border border-teal-200 bg-white p-3"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="rounded bg-teal-100 px-2 py-0.5 font-semibold text-teal-800">
                      {t.category}
                    </span>
                    <span className="font-medium text-slate-700">{t.name}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-600">{t.description}</p>
                  <button
                    onClick={() => pick(t.id)}
                    className="mt-2 rounded bg-teal-600 px-2 py-1 text-xs font-medium text-white hover:bg-teal-700"
                  >
                    使用这个模板
                  </button>
                </div>
              ))}
            </div>
          )}

          {current && (
            <div className="mt-3 space-y-2 rounded-lg border border-teal-300 bg-white p-3">
              <div className="text-xs font-semibold text-slate-700">
                配置「{current.name}」
              </div>
              {current.variables.map((v) => (
                <label key={v.key} className="block text-xs text-slate-600">
                  {v.label}
                  <input
                    value={values[v.key] ?? ""}
                    onChange={(e) =>
                      setValues({ ...values, [v.key]: e.target.value })
                    }
                    placeholder={
                      Array.isArray(v.default)
                        ? v.default.join(",")
                        : String(v.default ?? "")
                    }
                    className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
                  />
                </label>
              ))}
              <div className="flex gap-2">
                <button
                  onClick={() =>
                    applyMutation.mutate({
                      id: current.id,
                      variables: values,
                    })
                  }
                  disabled={applyMutation.isPending}
                  className="rounded bg-teal-600 px-2 py-1 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                >
                  应用模板
                </button>
                <button
                  onClick={() => {
                    setSelected(null);
                    setValues({});
                  }}
                  className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Flow list + editor + run history. */
export function FlowManager({ onNotify }: { onNotify: (msg: string) => void }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<FlowDraft | null>(null);
  const [showRuns, setShowRuns] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [showPresets, setShowPresets] = useState(false);

  // The action catalog comes from the backend — never hardcoded in the UI.
  const actionsQuery = useQuery({
    queryKey: ["actions"],
    queryFn: api.getActions,
  });
  const flowsQuery = useQuery({
    queryKey: ["flows"],
    queryFn: api.getFlows,
  });
  const runsQuery = useQuery({
    queryKey: ["flowRuns"],
    queryFn: () => api.getFlowRuns(),
    enabled: showRuns,
    refetchInterval: showRuns ? 8000 : false,
  });

  const actionOptions = actionsQuery.data?.items ?? [];
  const flows = flowsQuery.data?.items ?? [];
  const runs = runsQuery.data?.items ?? [];

  // 预制面板：模板库即「新建流程」的默认入口，一键创建（默认变量）。
  const templatesQuery = useQuery({
    queryKey: ["flowTemplates"],
    queryFn: api.getFlowTemplates,
    enabled: showPresets,
  });
  const presets = templatesQuery.data?.items ?? [];

  const presetCreateMutation = useMutation({
    mutationFn: (id: string) => api.applyFlowTemplate(id, {}),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      qc.invalidateQueries({ queryKey: ["flowRuns"] });
      qc.invalidateQueries({ queryKey: ["flowTemplates"] });
      setShowPresets(false);
      onNotify(
        res.created
          ? `已创建预制流程「${res.item.name}」`
          : `已更新现有流程「${res.item.name}」（同 id 覆盖）`,
      );
    },
    onError: (err) =>
      onNotify(
        `创建失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  const saveMutation = useMutation({
    mutationFn: (body: {
      id: string;
      name: string;
      enabled: boolean;
      trigger: Record<string, unknown>;
      guard: Record<string, unknown>;
      steps: unknown[];
    }) =>
      body.id
        ? api.updateFlow(body.id, body)
        : api.createFlow(body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      qc.invalidateQueries({ queryKey: ["flowRuns"] });
      setDraft(null);
      onNotify("流程已保存");
    },
    onError: (err) =>
      onNotify(
        `保存失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateFlow(id, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["flows"] }),
  });

  const exportMutation = useMutation({
    mutationFn: api.exportFlowsYaml,
    onSuccess: (yaml) => {
      // Download the snapshot so it can be committed to version control.
      const blob = new Blob([yaml], { type: "application/yaml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "aibotnote-flows.yaml";
      a.click();
      URL.revokeObjectURL(url);
      onNotify("流程 YAML 已导出，可提交到版本库");
    },
    onError: (err) =>
      onNotify(
        `导出失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  const importMutation = useMutation({
    mutationFn: (yaml: string) => api.importFlowsYaml(yaml),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      qc.invalidateQueries({ queryKey: ["flowRuns"] });
      setShowImport(false);
      setImportText("");
      onNotify(
        `已导入 ${res.imported} 个流程（新增 ${res.created} / 更新 ${res.updated}）`,
      );
    },
    onError: (err) =>
      onNotify(
        `导入失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  function onExport() {
    exportMutation.mutate();
  }

  function buildBody(d: FlowDraft) {
    const steps = d.steps.map((s) => {
      const step: Record<string, unknown> = {
        action: s.action,
        approval: s.approval,
        params: parseJsonObject(s.params),
      };
      if (s.condition.trim()) {
        step.condition = parseJsonObject(s.condition);
      }
      return step;
    });
    const guard: Record<string, unknown> = { mode: d.mode };
    if (parseCsv(d.branchAllow).length > 0) {
      guard.branchAllow = parseCsv(d.branchAllow);
    }
    if (parseCsv(d.authorAllow).length > 0) {
      guard.authorAllow = parseCsv(d.authorAllow);
    }
    if (parseCsv(d.scopeAllow).length > 0) {
      guard.scopeAllow = parseCsv(d.scopeAllow);
    }
    return {
      id: d.id,
      name: d.name.trim(),
      enabled: d.enabled,
      trigger: { source: d.triggerSource, type: d.triggerType },
      guard,
      steps,
    };
  }

  /**
   * Front-end guard, mirroring the backend rule:
   * only EXTERNAL actions (non-core providers) need a non-empty
   * allowlist; local actions (record/focus/calendar/digest/notify)
   * are allowed without one because they only touch the local database.
   */
  function validate(d: FlowDraft): string | null {
    if (!d.name.trim()) return "流程名称不能为空";
    const hasAllowlist =
      parseCsv(d.branchAllow).length > 0 ||
      parseCsv(d.authorAllow).length > 0 ||
      parseCsv(d.scopeAllow).length > 0;
    const hasExternalAuto = d.steps.some(
      (s) => s.approval === "auto" && !isLocalAction(s.action),
    );
    if (hasExternalAuto && !hasAllowlist) {
      return "存在外部写动作声明 auto 时必须配置护栏（分支白名单 / 作者白名单 / 作用范围）";
    }
    for (const s of d.steps) {
      if (!s.action) return "每个步骤都必须选择动作";
    }
    return null;
  }

  function submit() {
    if (!draft) return;
    const error = validate(draft);
    if (error) {
      onNotify(error);
      return;
    }
    try {
      saveMutation.mutate(buildBody(draft));
    } catch (err) {
      onNotify(
        `参数格式错误：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return (
    <div className="space-y-4">
      <TemplateLibrary onNotify={onNotify} />

      {/* ---------- Flow list ---------- */}
      <section className="rounded-xl border border-violet-200 bg-violet-50/50 p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-violet-900">
            <Workflow className="h-4 w-4 text-violet-600" />
            流程管理（自定义事件处理）
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setShowRuns((v) => !v)}
              className="rounded border border-violet-300 bg-white px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100"
            >
              {showRuns ? "隐藏运行历史" : "查看运行历史"}
            </button>
            <button
              onClick={onExport}
              disabled={exportMutation.isPending}
              className="rounded border border-violet-300 bg-white px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100 disabled:opacity-50"
            >
              导出 YAML
            </button>
            <button
              onClick={() => setShowImport((v) => !v)}
              className="rounded border border-violet-300 bg-white px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100"
            >
              {showImport ? "取消导入" : "导入 YAML"}
            </button>
            <button
              onClick={() => {
                setDraft(null);
                setShowPresets(true);
              }}
              className="rounded bg-violet-600 px-2 py-1 text-xs font-medium text-white hover:bg-violet-700"
            >
              新建流程
            </button>
          </div>
        </div>

        {/* ---------- 预制流程（新建流程默认入口：点一下即创建） ---------- */}
        {showPresets && (
          <div className="mb-3 space-y-2 rounded-lg border border-violet-300 bg-violet-50/70 p-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-violet-900">
                预制流程（点一下即创建，之后可在下方列表编辑参数）
              </div>
              <button
                onClick={() => setShowPresets(false)}
                className="rounded border border-violet-300 bg-white px-2 py-1 text-xs text-violet-700 hover:bg-violet-100"
              >
                收起
              </button>
            </div>
            {presets.length === 0 ? (
              <p className="text-xs text-violet-700">暂无预制模板。</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {presets.map((t) => (
                  <div
                    key={t.id}
                    className="flex flex-col gap-1.5 rounded border border-violet-200 bg-white p-2"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-xs font-medium text-slate-700">
                        {t.name}
                      </span>
                      <span className="shrink-0 rounded bg-violet-100 px-1.5 py-0.5 text-[10px] text-violet-700">
                        {t.category}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-slate-500">
                      {t.description}
                    </p>
                    <button
                      onClick={() => presetCreateMutation.mutate(t.id)}
                      disabled={presetCreateMutation.isPending}
                      className="mt-auto rounded bg-violet-600 px-2 py-1 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                    >
                      一键创建
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button
              onClick={() => {
                setShowPresets(false);
                setDraft(emptyDraft());
              }}
              className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              自定义流程（高级，表单填写）
            </button>
          </div>
        )}

        {/* ---------- YAML import ---------- */}
        {showImport && (
          <div className="mb-3 space-y-2 rounded-lg border border-violet-200 bg-white p-3">
            <label className="block text-xs text-slate-600">
              粘贴流程 YAML（可从「导出 YAML」得到，改完再导入）
              <textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={8}
                placeholder={"version: 1\nflows:\n  - id: my_flow\n    name: 我的流程"}
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs"
              />
            </label>
            <div className="flex items-center gap-2">
              <button
                onClick={() => importMutation.mutate(importText)}
                disabled={importMutation.isPending || !importText.trim()}
                className="rounded bg-violet-600 px-2 py-1 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
              >
                导入流程
              </button>
              <span className="text-xs text-slate-500">
                同 id 流程会被覆盖更新，不会产生重复。
              </span>
            </div>
          </div>
        )}

        {flows.length === 0 ? (
          <p className="text-xs text-violet-700">暂无流程定义。</p>
        ) : (
          <div className="space-y-2">
            {flows.map((flow) => (
              <div
                key={flow.id}
                className="flex flex-col gap-2 rounded-lg border border-violet-200 bg-white p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="rounded bg-violet-100 px-2 py-0.5 font-semibold text-violet-800">
                      {flow.name}
                    </span>
                    <span className="text-slate-500">
                      触发: {flow.trigger.source ?? "-"} /{" "}
                      {flow.trigger.type ?? "-"}
                    </span>
                    <span className="text-slate-500">{flow.steps.length} 步</span>
                    {flow.guard.branchAllow?.length ? (
                      <span className="text-slate-500">
                        分支: {flow.guard.branchAllow.join(",")}
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-xs text-slate-600">
                    {flow.steps.map((s) => s.action).join(" → ")}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    onClick={() =>
                      toggleMutation.mutate({
                        id: flow.id,
                        enabled: !flow.enabled,
                      })
                    }
                    className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {flow.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    onClick={() => setDraft(draftFromFlow(flow))}
                    className="rounded border border-violet-300 px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100"
                  >
                    编辑
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ---------- Run history ---------- */}
      {showRuns && (
        <section className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-800">
            <GitBranch className="h-4 w-4 text-slate-500" />
            流程运行历史（{runs.length}）
          </div>
          {runs.length === 0 ? (
            <p className="text-xs text-slate-500">暂无运行记录。</p>
          ) : (
            <div className="space-y-2">
              {runs.map((run) => (
                <div
                  key={run.id}
                  className="rounded-lg border border-slate-200 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className={`rounded px-2 py-0.5 font-semibold ${runBadge[run.status]}`}
                    >
                      {runLabel[run.status]}
                    </span>
                    <span className="text-slate-500">
                      步骤 {run.stepIndex}
                    </span>
                    <span className="text-slate-500">
                      {formatLocalTime(run.createdAt)}
                    </span>
                    <span className="font-mono text-slate-400">{run.flowId}</span>
                  </div>
                  {run.error && (
                    <div className="mt-1 text-xs text-rose-600">{run.error}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* ---------- Editor ---------- */}
      {draft && (
        <section className="rounded-xl border border-violet-300 bg-white p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-sm font-semibold text-slate-800">
              {draft.id ? "编辑流程" : "新建流程"}
            </div>
            <button
              onClick={() => setDraft(null)}
              className="rounded p-1 text-slate-500 hover:bg-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs text-slate-600">
              流程名称
              <input
                value={draft.name}
                onChange={(e) =>
                  setDraft({ ...draft, name: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="text-xs text-slate-600">
              触发来源 source
              <input
                value={draft.triggerSource}
                onChange={(e) =>
                  setDraft({ ...draft, triggerSource: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="text-xs text-slate-600">
              触发类型 type
              <input
                value={draft.triggerType}
                onChange={(e) =>
                  setDraft({ ...draft, triggerType: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="text-xs text-slate-600">
              执行模式 mode
              <select
                value={draft.mode}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    mode: e.target.value as "auto" | "manual",
                  })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              >
                <option value="auto">auto</option>
                <option value="manual">manual</option>
              </select>
            </label>
            <label className="text-xs text-slate-600">
              分支白名单（逗号分隔）
              <input
                value={draft.branchAllow}
                onChange={(e) =>
                  setDraft({ ...draft, branchAllow: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="text-xs text-slate-600">
              作者白名单（逗号分隔）
              <input
                value={draft.authorAllow}
                onChange={(e) =>
                  setDraft({ ...draft, authorAllow: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="text-xs text-slate-600">
              作用范围 scope（逗号分隔，如日志库 / 项目名）
              <input
                value={draft.scopeAllow}
                onChange={(e) =>
                  setDraft({ ...draft, scopeAllow: e.target.value })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
          </div>

          {/* Steps */}
          <div className="mt-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">
                步骤（按顺序执行）
              </span>
              <button
                onClick={() =>
                  setDraft({
                    ...draft,
                    steps: [
                      ...draft.steps,
                      { action: "", approval: "auto", params: "{}", condition: "" },
                    ],
                  })
                }
                className="rounded border border-violet-300 px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100"
              >
                添加步骤
              </button>
            </div>
            <div className="space-y-2">
              {draft.steps.map((step, index) => (
                <div
                  key={index}
                  className="space-y-2 rounded-lg border border-slate-200 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-slate-500">
                      #{index + 1}
                    </span>
                    <select
                      value={step.action}
                      onChange={(e) => {
                        const next = [...draft.steps];
                        next[index] = { ...step, action: e.target.value };
                        setDraft({ ...draft, steps: next });
                      }}
                      className="rounded border border-slate-300 px-2 py-1 text-xs"
                    >
                      <option value="">选择动作…</option>
                      {actionOptions.map((a) => (
                        <option key={a.actionType} value={a.actionType}>
                          {a.actionType}
                        </option>
                      ))}
                    </select>
                    <select
                      value={step.approval}
                      onChange={(e) => {
                        const next = [...draft.steps];
                        next[index] = {
                          ...step,
                          approval: e.target.value as "auto" | "manual",
                        };
                        setDraft({ ...draft, steps: next });
                      }}
                      className="rounded border border-slate-300 px-2 py-1 text-xs"
                    >
                      <option value="auto">auto（需护栏）</option>
                      <option value="manual">manual（人工确认）</option>
                    </select>
                    <button
                      onClick={() => {
                        const next = draft.steps.filter((_, i) => i !== index);
                        setDraft({ ...draft, steps: next });
                      }}
                      className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  <label className="block text-xs text-slate-600">
                    参数（JSON，可用 {"{{event.payload.xxx}}"} 引用事件字段）
                    <textarea
                      value={step.params}
                      onChange={(e) => {
                        const next = [...draft.steps];
                        next[index] = { ...step, params: e.target.value };
                        setDraft({ ...draft, steps: next });
                      }}
                      rows={3}
                      className="mt-1 w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs"
                    />
                  </label>
                  <label className="block text-xs text-slate-600">
                    条件（可选 JSON，命中才执行该步）
                    <textarea
                      value={step.condition}
                      onChange={(e) => {
                        const next = [...draft.steps];
                        next[index] = { ...step, condition: e.target.value };
                        setDraft({ ...draft, steps: next });
                      }}
                      rows={2}
                      className="mt-1 w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs"
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-4 flex gap-2">
            <button
              onClick={submit}
              disabled={saveMutation.isPending}
              className="inline-flex items-center gap-1 rounded bg-violet-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-50"
            >
              <Play className="h-4 w-4" /> 保存流程
            </button>
            <button
              onClick={() => setDraft(null)}
              className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
            >
              取消
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
