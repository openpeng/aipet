import { z } from "zod";

/**
 * Known record sources.
 *
 * The set is extensible on purpose: the core registers generic sources
 * (web / pet_desktop / scheduler / webhook), and plugins register their own
 * source id at load time (see ConnectorRegistry). Plugins must unregister on
 * dispose so uninstalled capabilities leave no trace.
 */
export const KNOWN_RECORD_SOURCES = new Set<string>([
  "web",
  "pet_desktop",
  "scheduler",
  "webhook",
]);

const BUILTIN_RECORD_SOURCES = new Set<string>([
  "web",
  "pet_desktop",
  "scheduler",
  "webhook",
]);

/** Register a source id at runtime (validated format). */
export function registerRecordSource(source: string): void {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(source)) {
    throw new Error(`来源标识非法：${source}`);
  }
  KNOWN_RECORD_SOURCES.add(source);
}

/** Unregister a plugin-owned source id. Built-in generic sources are kept. */
export function unregisterRecordSource(source: string): boolean {
  if (BUILTIN_RECORD_SOURCES.has(source)) return false;
  return KNOWN_RECORD_SOURCES.delete(source);
}

export const RecordSourceSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,31}$/,
    "来源标识只能是小写字母开头，可含数字与下划线",
  )
  .refine(
    (v) => KNOWN_RECORD_SOURCES.has(v),
    "未知来源需先在服务端注册（KNOWN_RECORD_SOURCES）",
  );
export type RecordSource = z.infer<typeof RecordSourceSchema>;

export const RecordTypeSchema = z.enum([
  "note",
  "progress",
  "anomaly",
  "timesheet",
  "event",
]);
export type RecordType = z.infer<typeof RecordTypeSchema>;

export const ProcessingStatusSchema = z.enum([
  "pending",
  "processed",
  "failed",
  "skipped",
]);
export type ProcessingStatus = z.infer<typeof ProcessingStatusSchema>;

export const FocusTypeSchema = z.enum(["progress", "todo", "monitor", "metric"]);
export type FocusType = z.infer<typeof FocusTypeSchema>;

export const FocusLifecycleSchema = z.enum(["continuous", "until_done"]);
export type FocusLifecycle = z.infer<typeof FocusLifecycleSchema>;

export const FocusPrioritySchema = z.enum(["pinned", "active", "silent"]);
export type FocusPriority = z.infer<typeof FocusPrioritySchema>;

export const FocusStatusSchema = z.enum([
  "active",
  "paused",
  "completed",
  "archived",
]);
export type FocusStatus = z.infer<typeof FocusStatusSchema>;

export const CalendarEventTypeSchema = z.enum([
  "schedule",
  "deadline",
  "release",
  "reminder",
]);
export type CalendarEventType = z.infer<typeof CalendarEventTypeSchema>;

export const DigestTypeSchema = z.enum(["daily", "weekly", "topic"]);
export type DigestType = z.infer<typeof DigestTypeSchema>;

export const FlowStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
]);
export type FlowStatus = z.infer<typeof FlowStatusSchema>;

/**
 * Status of a queued external write (human-in-the-loop gate).
 * pending -> approved -> executed | rejected | failed
 */
export const PendingActionStatusSchema = z.enum([
  "pending",
  "approved",
  "executed",
  "rejected",
  "failed",
]);
export type PendingActionStatus = z.infer<typeof PendingActionStatusSchema>;

export interface PendingActionItem {
  id: string;
  flowRunId: string | null;
  actionType: string;
  provider: string;
  targetId: string | null;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  sourceRecordIds: string[];
  status: PendingActionStatus;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  executedAt: string | null;
}

export const FlowApprovalSchema = z.enum(["auto", "manual"]);
export type FlowApproval = z.infer<typeof FlowApprovalSchema>;

export interface FlowStep {
  /** Action id, e.g. "record.create". */
  action: string;
  params?: Record<string, unknown>;
  /** "auto" executes directly, "manual" waits for human confirmation. */
  approval?: FlowApproval;
  /** Delay before this step runs (ms). */
  delayMs?: number;
  /**
   * Optional condition. When present the step only runs if the condition
   * evaluates to true. It can read the event payload and the output of
   * previous steps.
   */
  condition?: Record<string, unknown>;
}

export interface FlowTrigger {
  /** Source system id. */
  source?: string;
  /** Event type. */
  type?: string;
  /** Optional condition expression (see Condition DSL). */
  condition?: Record<string, unknown>;
}

export interface FlowGuard {
  /** Allowed branches. */
  branchAllow?: string[];
  /** Allowed authors (lowercase). */
  authorAllow?: string[];
  /**
   * Allowed targets. Matched against the event payload's `scope` field and
   * ENFORCED by the flow engine: an event outside the list does not trigger.
   */
  scopeAllow?: string[];
  /** "auto" runs automatically, "manual" waits for confirmation. */
  mode?: "auto" | "manual";
}

export interface FlowItem {
  id: string;
  name: string;
  enabled: boolean;
  trigger: FlowTrigger;
  guard: FlowGuard;
  steps: FlowStep[];
  createdAt: string;
  updatedAt: string;
}

export interface FlowRunItem {
  id: string;
  flowId: string;
  eventId: string | null;
  status: FlowStatus;
  stepIndex: number;
  runAt: string | null;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** A user-fillable parameter of a flow template. */
export interface FlowTemplateVariable {
  key: string;
  label: string;
  /** "string" or "list" (comma separated in the UI). */
  type: "string" | "list";
  default?: string | string[];
}

/**
 * A reusable flow definition that is NOT active until the user applies it.
 * Templates live as YAML files under the templates directory; applying one
 * creates a real flow (with the template's variables substituted).
 */
export interface FlowTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  variables: FlowTemplateVariable[];
  flow: FlowItem;
}

export interface RecordItem {
  id: string;
  content: string;
  contentHash: string;
  source: RecordSource;
  sourceMeta: Record<string, unknown>;
  summary: string | null;
  tags: string[];
  recordType: RecordType;
  processingStatus: ProcessingStatus;
  errorMessage: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface ExternalLinkItem {
  id: string;
  focusId: string;
  /** External system id. Extensible; plugins register their own provider id. */
  provider: string;
  externalId: string;
  externalUrl: string | null;
  meta: Record<string, unknown>;
  syncedAt: string;
}

export interface FocusEventItem {
  id: string;
  focusId: string;
  recordId: string | null;
  eventSummary: string;
  delta: Record<string, unknown>;
  prevSnapshot: Record<string, unknown> | null;
  status: "applied" | "reverted";
  createdAt: string;
  sourceContent?: string | null;
}

export interface FocusItem {
  id: string;
  title: string;
  focusType: FocusType;
  lifecycle: FocusLifecycle;
  priority: FocusPriority;
  stopCondition: string | null;
  status: FocusStatus;
  currentSummary: string | null;
  metricValue: number | null;
  dueAt: string | null;
  dueText: string | null;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  externalLinks?: ExternalLinkItem[];
  recentEvents?: FocusEventItem[];
}

export interface CalendarEventItem {
  id: string;
  title: string;
  eventType: CalendarEventType;
  startAt: string;
  endAt: string | null;
  allDay: boolean;
  dueText: string | null;
  recurrenceRule: string | null;
  focusId: string | null;
  sourceRecordId: string | null;
  status: "planned" | "done" | "cancelled";
  createdAt: string;
}

export interface DigestItem {
  id: string;
  title: string;
  digestType: DigestType;
  periodDate: string | null;
  prompt: string;
  contentMd: string;
  sourceRecordIds: string[];
  createdAt: string;
}

export interface FocusRuleConfig {
  sources?: RecordSource[];
  keywords?: string[];
  regex?: string;
  incrementMetric?: boolean;
  skipLlm?: boolean;
}

export interface UsageSummary {
  today: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
  };
  last7Days: Array<{
    date: string;
    tier: "L1" | "L3";
    model: string;
    calls: number;
    promptTokens: number;
    completionTokens: number;
  }>;
  failedRecords: RecordItem[];
}

export interface WatchJobItem {
  id: string;
  name: string;
  check: Record<string, unknown>;
  intervalSeconds: number;
  timeoutSeconds: number;
  status: "pending" | "running" | "succeeded" | "failed" | "timeout" | "cancelled";
  attempts: number;
  startedAt: string | null;
  nextRunAt: string;
  finishedAt: string | null;
  lastResult: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardSummary {
  activeFocusCount: number;
  todayRecordCount: number;
  failedRecordCount: number;
  llmConfigured: boolean;
}

export const CreateRecordInputSchema = z.object({
  content: z.string().trim().min(1, "记录内容不能为空").max(10000),
  source: RecordSourceSchema.default("web"),
  sourceMeta: z.record(z.unknown()).optional(),
  occurredAt: z.string().optional(),
});

export const UpdateFocusInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  priority: FocusPrioritySchema.optional(),
  status: FocusStatusSchema.optional(),
  currentSummary: z.string().nullable().optional(),
  stopCondition: z.string().nullable().optional(),
  dueAt: z.string().nullable().optional(),
  dueText: z.string().nullable().optional(),
  config: z.record(z.unknown()).optional(),
});

export const CreateFocusInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  focusType: FocusTypeSchema.default("todo"),
  lifecycle: FocusLifecycleSchema.default("until_done"),
  priority: FocusPrioritySchema.default("active"),
  stopCondition: z.string().nullable().optional(),
  currentSummary: z.string().nullable().optional(),
  dueAt: z.string().nullable().optional(),
  dueText: z.string().nullable().optional(),
  config: z.record(z.unknown()).optional(),
});

export const ChatRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  focusId: z.string().optional(),
  saveAsDigest: z.boolean().optional(),
  digestTitle: z.string().optional(),
});
