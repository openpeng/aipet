import type {
  CalendarEventItem,
  DashboardSummary,
  DigestItem,
  FlowItem,
  FlowRunItem,
  FocusItem,
  PendingActionItem,
  RecordItem,
  UsageSummary,
} from "@aibotnote/shared";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export const api = {
  getDashboard: () =>
    req<DashboardSummary & { channels?: Record<string, ChannelStatusView> }>(
      "/api/dashboard",
    ),
  getFocuses: (status: string = "all") =>
    req<{ items: FocusItem[] }>(`/api/focuses?status=${status}`),
  createFocus: (body: {
    title: string;
    focusType?: string;
    lifecycle?: string;
    priority?: string;
  }) =>
    req<{ item: FocusItem }>("/api/focuses", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateFocus: (id: string, body: Record<string, unknown>) =>
    req<{ item: FocusItem }>(`/api/focuses/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  revertFocusEvent: (eventId: string) =>
    req<{ item: FocusItem }>(`/api/focus-events/${eventId}/revert`, {
      method: "POST",
    }),
  getRecords: (q?: string) =>
    req<{ items: RecordItem[] }>(
      q ? `/api/records?q=${encodeURIComponent(q)}` : "/api/records",
    ),
  createRecord: (content: string) =>
    req<{
      record: RecordItem;
      updatedFocusId: string | null;
      createdFocusId: string | null;
      calendarEventId: string | null;
      mode?: string;
      error?: string;
    }>("/api/records", {
      method: "POST",
      body: JSON.stringify({ content, source: "web" }),
    }),
  retryRecord: (id: string) =>
    req<{ record: RecordItem }>(`/api/records/${id}/retry`, { method: "POST" }),
  getCalendar: (from: string, to: string) =>
    req<{
      from: string;
      to: string;
      events: CalendarEventItem[];
      focuses: FocusItem[];
      digests: DigestItem[];
    }>(`/api/calendar?from=${from}&to=${to}`),
  deleteCalendarEvent: (id: string) =>
    req<{ deleted: boolean }>(`/api/calendar/${id}`, { method: "DELETE" }),
  getDigests: () => req<{ items: DigestItem[] }>("/api/digests"),
  getUsage: () => req<UsageSummary>("/api/usage"),
  testReminder: () =>
    req<{ ok: boolean }>("/api/reminders/test", { method: "POST" }),
  chat: (body: {
    message: string;
    focusId?: string;
    saveAsDigest?: boolean;
    digestTitle?: string;
  }) =>
    req<{
      reply: string;
      sourceRecordIds: string[];
      mode: string;
      digestId?: string;
    }>("/api/chat", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // ---------- Extension layer (actions / flows / pending actions) ----------

  /** Action catalog for the flow editor dropdown (never hardcoded in the UI). */
  getActions: () =>
    req<{
      items: Array<{ actionType: string; provider: string }>;
      autoApproveProviders: string[];
    }>("/api/actions"),
  getFlows: () => req<{ items: FlowItem[] }>("/api/flows"),
  getFlow: (id: string) => req<{ item: FlowItem }>(`/api/flows/${id}`),
  createFlow: (body: Record<string, unknown>) =>
    req<{ item: FlowItem }>("/api/flows", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateFlow: (id: string, body: Record<string, unknown>) =>
    req<{ item: FlowItem }>(`/api/flows/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  getFlowRuns: (flowId?: string) =>
    req<{ items: FlowRunItem[] }>(
      flowId ? `/api/flow-runs?flowId=${encodeURIComponent(flowId)}` : "/api/flow-runs",
    ),
  getPendingActions: (status: string = "all") =>
    req<{ items: PendingActionItem[] }>(
      `/api/pending-actions?status=${status}`,
    ),
  confirmPendingAction: (id: string) =>
    req<{ item: PendingActionItem; run: FlowRunItem | null }>(
      `/api/pending-actions/${id}/confirm`,
      { method: "POST" },
    ),
  rejectPendingAction: (id: string, reason?: string) =>
    req<{ item: PendingActionItem }>(`/api/pending-actions/${id}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  /** Export all flows as a YAML snapshot (for version control). */
  exportFlowsYaml: async () => {
    const res = await fetch("/api/flows/export");
    if (!res.ok) throw new Error(`导出失败 (${res.status})`);
    return res.text();
  },
  /** Import flows from a YAML snapshot. */
  importFlowsYaml: (yaml: string) =>
    req<{ imported: number; created: number; updated: number; file: string | null }>(
      "/api/flows/import",
      { method: "POST", body: JSON.stringify({ yaml }) },
    ),
  getFlowSnapshot: () =>
    req<{ file: string | null; yaml: string | null }>("/api/flows/snapshot"),
  /** Reusable flow templates (not active until applied). */
  getFlowTemplates: () =>
    req<{
      items: Array<{
        id: string;
        name: string;
        description: string;
        category: string;
        variables: Array<{
          key: string;
          label: string;
          type: "string" | "list";
          default?: string | string[];
        }>;
      }>;
    }>("/api/flow-templates"),
  /** Apply a template: creates (or overwrites) the flow with the variables applied. */
  applyFlowTemplate: (id: string, variables: Record<string, unknown>) =>
    req<{ item: FlowItem; created: boolean; updated: boolean }>(
      `/api/flow-templates/${id}/apply`,
      { method: "POST", body: JSON.stringify({ variables }) },
    ),

  // ---------- Channels (外部消息通道) ----------

  /** 所有通道的运行时状态。 */
  getChannels: () =>
    req<Record<string, ChannelStatusView>>("/api/channels"),
  /** 声明文件条目（保留 ${ENV} 占位符，供接入向导展示）。 */
  getDeclaredChannels: () =>
    req<{ items: DeclaredChannel[]; file: string | null }>(
      "/api/channels/declared",
    ),
  /** 接入向导：新增/替换声明 -> 写回 channels.yaml + 热注册。 */
  saveDeclaredChannel: (body: {
    id: string;
    secret: string;
    verify?: "hmac" | "body-secret";
    mapping: { text: string; chat?: string; sender?: string };
    defaultScope?: string;
  }) =>
    req<{ item: DeclaredChannel; status: ChannelStatusView }>(
      "/api/channels/declared",
      { method: "POST", body: JSON.stringify(body) },
    ),
};

/** 通道状态（web 端形状，与后端 ChannelStatus 一致）。 */
export interface ChannelStatusView {
  configured: boolean;
  state: string;
  lastError: string | null;
}

/** 声明条目（web 端形状，与后端 WebhookChannelFile 一致）。 */
export interface DeclaredChannel {
  id: string;
  secret: string;
  verify?: "hmac" | "body-secret";
  mappingText: string;
  mappingChat?: string;
  mappingSender?: string;
  defaultScope?: string;
}

// ---------- Plugins (Phase 2) ----------

export interface PluginConfigProperty {
  type: "string" | "number" | "boolean" | "array" | "object";
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  items?: { type: "string" | "number" | "boolean" };
}

export interface PluginConfigSchema {
  type: "object";
  properties?: Record<string, PluginConfigProperty>;
  required?: string[];
}

export interface PluginDescriptor {
  id: string;
  name: string;
  version: string;
  description: string;
  apiVersion: number;
  installed: boolean;
  enabled: boolean;
  installedVersion: string | null;
  source: string | null;
  status: "not_installed" | "disabled" | "running" | "error";
  lastError: string | null;
  permissions: string[];
  configSchema: PluginConfigSchema | null;
  config: Record<string, unknown>;
  secrets: Array<{
    key: string;
    label?: string;
    description?: string;
    configured: boolean;
  }>;
  panels: Array<{
    id: string;
    title: string;
    entry?: string;
    from: "manifest" | "runtime";
  }>;
  contributes: Record<string, unknown>;
  catalogAvailable: boolean;
}

export const pluginApi = {
  list: () => req<{ items: PluginDescriptor[] }>("/api/plugins"),
  catalog: () => req<{ items: PluginDescriptor[] }>("/api/plugins/catalog"),
  installZipBase64: (filename: string, dataBase64: string) =>
    req<{ item: PluginDescriptor }>("/api/plugins/install", {
      method: "POST",
      body: JSON.stringify({ filename, dataBase64 }),
    }),
  installFromCatalog: (id: string) =>
    req<{ item: PluginDescriptor }>(
      `/api/plugins/catalog/${encodeURIComponent(id)}/install`,
      { method: "POST" },
    ),
  enable: (id: string) =>
    req<{ item: PluginDescriptor }>(`/api/plugins/${encodeURIComponent(id)}/enable`, {
      method: "POST",
    }),
  disable: (id: string) =>
    req<{ item: PluginDescriptor }>(`/api/plugins/${encodeURIComponent(id)}/disable`, {
      method: "POST",
    }),
  reload: (id: string) =>
    req<{ item: PluginDescriptor }>(`/api/plugins/${encodeURIComponent(id)}/reload`, {
      method: "POST",
    }),
  updateConfig: (
    id: string,
    body: { config?: Record<string, unknown>; secrets?: Record<string, string> },
  ) =>
    req<{ item: PluginDescriptor }>(`/api/plugins/${encodeURIComponent(id)}/config`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  uninstall: (id: string, deleteData: boolean) =>
    req<{ ok: true; id: string; deletedData: boolean }>(
      `/api/plugins/${encodeURIComponent(id)}${deleteData ? "?deleteData=1" : ""}`,
      { method: "DELETE" },
    ),
  logs: (id: string, tail = 200) =>
    req<{ id: string; logs: string }>(
      `/api/plugins/${encodeURIComponent(id)}/logs?tail=${tail}`,
    ),
};
