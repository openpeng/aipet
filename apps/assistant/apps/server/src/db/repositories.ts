import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  CalendarEventItem,
  CalendarEventType,
  DashboardSummary,
  DigestItem,
  DigestType,
  ExternalLinkItem,
  FlowGuard,
  FlowItem,
  FlowRunItem,
  FlowStatus,
  FlowStep,
  FlowTrigger,
  FocusEventItem,
  FocusItem,
  PendingActionItem,
  PendingActionStatus,
  FocusLifecycle,
  FocusPriority,
  FocusStatus,
  FocusType,
  ProcessingStatus,
  RecordItem,
  RecordSource,
  RecordType,
} from "@aibotnote/shared";

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text.trim()).digest("hex");
}

export function localDateString(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRecord(row: Record<string, unknown>): RecordItem {
  return {
    id: String(row.id),
    content: String(row.content),
    contentHash: String(row.content_hash),
    source: row.source as RecordSource,
    sourceMeta: safeJsonParse<Record<string, unknown>>(row.source_meta, {}),
    summary: row.summary ? String(row.summary) : null,
    tags: safeJsonParse<string[]>(row.tags, []),
    recordType: row.record_type as RecordType,
    processingStatus: row.processing_status as ProcessingStatus,
    errorMessage: row.error_message ? String(row.error_message) : null,
    occurredAt: String(row.occurred_at),
    createdAt: String(row.created_at),
  };
}

function mapFocus(row: Record<string, unknown>): FocusItem {
  return {
    id: String(row.id),
    title: String(row.title),
    focusType: row.focus_type as FocusType,
    lifecycle: row.lifecycle as FocusLifecycle,
    priority: row.priority as FocusPriority,
    stopCondition: row.stop_condition ? String(row.stop_condition) : null,
    status: row.status as FocusStatus,
    currentSummary: row.current_summary ? String(row.current_summary) : null,
    metricValue:
      row.metric_value !== null && row.metric_value !== undefined
        ? Number(row.metric_value)
        : null,
    dueAt: row.due_at ? String(row.due_at) : null,
    dueText: row.due_text ? String(row.due_text) : null,
    config: safeJsonParse<Record<string, unknown>>(row.config_json, {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: row.closed_at ? String(row.closed_at) : null,
  };
}

function mapFocusEvent(row: Record<string, unknown>): FocusEventItem {
  return {
    id: String(row.id),
    focusId: String(row.focus_id),
    recordId: row.record_id ? String(row.record_id) : null,
    eventSummary: String(row.event_summary),
    delta: safeJsonParse<Record<string, unknown>>(row.delta_json, {}),
    prevSnapshot: safeJsonParse<Record<string, unknown> | null>(
      row.prev_snapshot_json,
      null,
    ),
    status: row.status as "applied" | "reverted",
    createdAt: String(row.created_at),
    sourceContent: row.source_content ? String(row.source_content) : null,
  };
}

function mapExternalLink(row: Record<string, unknown>): ExternalLinkItem {  return {
    id: String(row.id),
    focusId: String(row.focus_id),
    provider: String(row.provider),
    externalId: String(row.external_id),
    externalUrl: row.external_url ? String(row.external_url) : null,
    meta: safeJsonParse<Record<string, unknown>>(row.meta_json, {}),
    syncedAt: String(row.synced_at),
  };
}


function mapFlow(row: Record<string, unknown>): FlowItem {
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: Number(row.enabled) !== 0,
    trigger: safeJsonParse<FlowTrigger>(row.trigger_json, {}),
    guard: safeJsonParse<FlowGuard>(row.guard_json, {}),
    steps: safeJsonParse<FlowStep[]>(row.steps_json, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapFlowRun(row: Record<string, unknown>): FlowRunItem {  return {
    id: String(row.id),
    flowId: String(row.flow_id),
    eventId: row.event_id ? String(row.event_id) : null,
    status: row.status as FlowStatus,
    stepIndex: Number(row.step_index ?? 0),
    runAt: row.run_at ? String(row.run_at) : null,
    input: safeJsonParse<Record<string, unknown>>(row.input_json, {}),
    output: safeJsonParse<Record<string, unknown>>(row.output_json, {}),
    error: row.error ? String(row.error) : null,
    createdAt: String(row.created_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  };
}

function mapPendingAction(row: Record<string, unknown>): PendingActionItem {
  return {
    id: String(row.id),
    flowRunId: row.flow_run_id ? String(row.flow_run_id) : null,
    actionType: String(row.action_type),
    provider: String(row.provider),
    targetId: row.target_id ? String(row.target_id) : null,
    idempotencyKey: String(row.idempotency_key),
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    sourceRecordIds: safeJsonParse<string[]>(row.source_record_ids, []),
    status: row.status as PendingActionStatus,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    executedAt: row.executed_at ? String(row.executed_at) : null,
  };
}

function mapCalendarEvent(row: Record<string, unknown>): CalendarEventItem {
  return {
    id: String(row.id),
    title: String(row.title),
    eventType: row.event_type as CalendarEventType,
    startAt: String(row.start_at),
    endAt: row.end_at ? String(row.end_at) : null,
    allDay: Number(row.all_day) === 1,
    dueText: row.due_text ? String(row.due_text) : null,
    recurrenceRule: row.recurrence_rule ? String(row.recurrence_rule) : null,
    focusId: row.focus_id ? String(row.focus_id) : null,
    sourceRecordId: row.source_record_id ? String(row.source_record_id) : null,
    status: row.status as "planned" | "done" | "cancelled",
    createdAt: String(row.created_at),
  };
}

function mapDigest(row: Record<string, unknown>): DigestItem {
  return {
    id: String(row.id),
    title: String(row.title),
    digestType: row.digest_type as DigestType,
    periodDate: row.period_date ? String(row.period_date) : null,
    prompt: String(row.prompt),
    contentMd: String(row.content_md),
    sourceRecordIds: safeJsonParse<string[]>(row.source_record_ids, []),
    createdAt: String(row.created_at),
  };
}


export class Store {
  constructor(private readonly db: DatabaseSync) {}

  // ---------- Records ----------

  createRecord(input: {
    content: string;
    source?: RecordSource;
    sourceMeta?: Record<string, unknown>;
    occurredAt?: string;
    recordType?: RecordType;
  }): RecordItem {
    const now = new Date().toISOString();
    const id = newId("rec");
    const contentHash = sha256Hex(input.content);
    const occurredAt = input.occurredAt || now;
    this.db
      .prepare(
        `INSERT INTO records (id, content, content_hash, source, source_meta, record_type, processing_status, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        input.content.trim(),
        contentHash,
        input.source ?? "web",
        JSON.stringify(input.sourceMeta ?? {}),
        input.recordType ?? "note",
        occurredAt,
        now,
      );
    return this.getRecordById(id)!;
  }

  getRecordById(id: string): RecordItem | null {
    const row = this.db
      .prepare("SELECT * FROM records WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  findRecentByContentHash(
    contentHash: string,
    sinceIso: string,
  ): RecordItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM records WHERE content_hash = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(contentHash, sinceIso) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  updateRecordExtraction(
    id: string,
    patch: {
      summary?: string | null;
      tags?: string[];
      recordType?: RecordType;
      processingStatus: ProcessingStatus;
      errorMessage?: string | null;
    },
  ): RecordItem | null {
    const current = this.getRecordById(id);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE records
         SET summary = ?, tags = ?, record_type = ?, processing_status = ?, error_message = ?
         WHERE id = ?`,
      )
      .run(
        patch.summary !== undefined ? patch.summary : current.summary,
        JSON.stringify(patch.tags ?? current.tags),
        patch.recordType ?? current.recordType,
        patch.processingStatus,
        patch.errorMessage ?? null,
        id,
      );
    return this.getRecordById(id);
  }

  listRecords(opts?: {
    limit?: number;
    date?: string;
    status?: ProcessingStatus;
  }): RecordItem[] {
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.date) {
      clauses.push("substr(occurred_at, 1, 10) = ?");
      params.push(opts.date);
    }
    if (opts?.status) {
      clauses.push("processing_status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM records ${where} ORDER BY occurred_at DESC, created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapRecord);
  }

  searchRecords(opts: {
    query?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
  }): RecordItem[] {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    const q = opts.query?.trim() ?? "";

    // Use FTS5 trigram for queries >= 3 chars; fallback to LIKE for short terms
    if (q.length >= 3) {
      const escaped = `"${q.replace(/"/g, '""')}"`;
      const clauses = ["records_fts MATCH ?"];
      const params: (string | number)[] = [escaped];
      if (opts.fromDate) {
        clauses.push("substr(r.occurred_at, 1, 10) >= ?");
        params.push(opts.fromDate);
      }
      if (opts.toDate) {
        clauses.push("substr(r.occurred_at, 1, 10) <= ?");
        params.push(opts.toDate);
      }
      try {
        const rows = this.db
          .prepare(
            `SELECT r.* FROM records r
             JOIN records_fts f ON f.record_id = r.id
             WHERE ${clauses.join(" AND ")}
             ORDER BY r.occurred_at DESC
             LIMIT ?`,
          )
          .all(...params, limit) as Record<string, unknown>[];
        if (rows.length > 0) return rows.map(mapRecord);
      } catch {
        // fallback to LIKE below
      }
    }

    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (q) {
      clauses.push(
        "(content LIKE ? OR COALESCE(summary, '') LIKE ? OR tags LIKE ?)",
      );
      const pattern = `%${q}%`;
      params.push(pattern, pattern, pattern);
    }
    if (opts.fromDate) {
      clauses.push("substr(occurred_at, 1, 10) >= ?");
      params.push(opts.fromDate);
    }
    if (opts.toDate) {
      clauses.push("substr(occurred_at, 1, 10) <= ?");
      params.push(opts.toDate);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM records ${where} ORDER BY occurred_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapRecord);
  }

  // ---------- Focuses ----------

  createFocus(input: {
    title: string;
    focusType?: FocusType;
    lifecycle?: FocusLifecycle;
    priority?: FocusPriority;
    stopCondition?: string | null;
    currentSummary?: string | null;
    metricValue?: number | null;
    dueAt?: string | null;
    dueText?: string | null;
    config?: Record<string, unknown>;
  }): FocusItem {
    const now = new Date().toISOString();
    const id = newId("foc");
    this.db
      .prepare(
        `INSERT INTO focuses (id, title, focus_type, lifecycle, priority, stop_condition, status, current_summary, metric_value, due_at, due_text, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title.trim(),
        input.focusType ?? "todo",
        input.lifecycle ?? "until_done",
        input.priority ?? "active",
        input.stopCondition ?? null,
        input.currentSummary ?? null,
        input.metricValue ?? null,
        input.dueAt ?? null,
        input.dueText ?? null,
        JSON.stringify(input.config ?? {}),
        now,
        now,
      );
    return this.getFocusById(id)!;
  }

  getFocusById(id: string): FocusItem | null {
    const row = this.db
      .prepare("SELECT * FROM focuses WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const focus = mapFocus(row);
    focus.externalLinks = this.getExternalLinksByFocus(id);
    focus.recentEvents = this.listFocusEvents(id, 8);
    return focus;
  }

  listFocuses(opts?: {
    status?: FocusStatus | "all";
    includeDetails?: boolean;
  }): FocusItem[] {
    const status = opts?.status ?? "active";
    const where = status === "all" ? "" : "WHERE status = ?";
    const params = status === "all" ? [] : [status];
    const rows = this.db
      .prepare(
        `SELECT * FROM focuses ${where}
         ORDER BY
           CASE priority WHEN 'pinned' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
           updated_at DESC`,
      )
      .all(...params) as Record<string, unknown>[];
    const items = rows.map(mapFocus);
    if (opts?.includeDetails !== false) {
      for (const item of items) {
        item.externalLinks = this.getExternalLinksByFocus(item.id);
        item.recentEvents = this.listFocusEvents(item.id, 5);
      }
    }
    return items;
  }

  updateFocus(
    id: string,
    patch: {
      title?: string;
      priority?: FocusPriority;
      status?: FocusStatus;
      currentSummary?: string | null;
      stopCondition?: string | null;
      metricValue?: number | null;
      dueAt?: string | null;
      dueText?: string | null;
      config?: Record<string, unknown>;
    },
  ): FocusItem | null {
    const current = this.getFocusById(id);
    if (!current) return null;
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? current.status;
    const closedAt =
      nextStatus === "completed" || nextStatus === "archived"
        ? current.closedAt ?? now
        : null;

    this.db
      .prepare(
        `UPDATE focuses
         SET title = ?, priority = ?, status = ?, current_summary = ?, stop_condition = ?,
             metric_value = ?, due_at = ?, due_text = ?, config_json = ?, updated_at = ?, closed_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.priority ?? current.priority,
        nextStatus,
        patch.currentSummary !== undefined
          ? patch.currentSummary
          : current.currentSummary,
        patch.stopCondition !== undefined
          ? patch.stopCondition
          : current.stopCondition,
        patch.metricValue !== undefined
          ? patch.metricValue
          : current.metricValue,
        patch.dueAt !== undefined ? patch.dueAt : current.dueAt,
        patch.dueText !== undefined ? patch.dueText : current.dueText,
        JSON.stringify(patch.config !== undefined ? patch.config : current.config),
        now,
        closedAt,
        id,
      );
    return this.getFocusById(id);
  }

  /**
   * Apply an AI-driven update to a focus and store a pre-update snapshot
   * so the user can revert in one click.
   */
  applyFocusEvent(input: {
    focusId: string;
    recordId: string | null;
    eventSummary: string;
    newSummary?: string | null;
    newStatus?: FocusStatus;
    metricDelta?: number;
    dueAt?: string | null;
    dueText?: string | null;
  }): FocusEventItem | null {
    const current = this.getFocusById(input.focusId);
    if (!current) return null;

    const prevSnapshot = {
      status: current.status,
      currentSummary: current.currentSummary,
      metricValue: current.metricValue,
      dueAt: current.dueAt,
      dueText: current.dueText,
      closedAt: current.closedAt,
    };

    const nextMetric =
      input.metricDelta !== undefined
        ? (current.metricValue ?? 0) + input.metricDelta
        : current.metricValue;

    const delta = {
      newSummary: input.newSummary,
      newStatus: input.newStatus,
      metricDelta: input.metricDelta,
      dueAt: input.dueAt,
      dueText: input.dueText,
    };

    this.updateFocus(input.focusId, {
      currentSummary:
        input.newSummary !== undefined ? input.newSummary : current.currentSummary,
      status: input.newStatus ?? current.status,
      metricValue: nextMetric,
      dueAt: input.dueAt !== undefined ? input.dueAt : current.dueAt,
      dueText: input.dueText !== undefined ? input.dueText : current.dueText,
    });

    const eventId = newId("fev");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO focus_events (id, focus_id, record_id, event_summary, delta_json, prev_snapshot_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'applied', ?)`,
      )
      .run(
        eventId,
        input.focusId,
        input.recordId,
        input.eventSummary,
        JSON.stringify(delta),
        JSON.stringify(prevSnapshot),
        now,
      );
    return this.getFocusEventById(eventId);
  }

  getFocusEventById(eventId: string): FocusEventItem | null {
    const row = this.db
      .prepare(
        `SELECT fe.*, r.content AS source_content
         FROM focus_events fe
         LEFT JOIN records r ON r.id = fe.record_id
         WHERE fe.id = ?`,
      )
      .get(eventId) as Record<string, unknown> | undefined;
    return row ? mapFocusEvent(row) : null;
  }

  listFocusEvents(focusId: string, limit = 10): FocusEventItem[] {
    const rows = this.db
      .prepare(
        `SELECT fe.*, r.content AS source_content
         FROM focus_events fe
         LEFT JOIN records r ON r.id = fe.record_id
         WHERE fe.focus_id = ?
         ORDER BY fe.created_at DESC
         LIMIT ?`,
      )
      .all(focusId, limit) as Record<string, unknown>[];
    return rows.map(mapFocusEvent);
  }

  revertFocusEvent(eventId: string): FocusItem | null {
    const ev = this.getFocusEventById(eventId);
    if (!ev || ev.status === "reverted" || !ev.prevSnapshot) return null;

    const snap = ev.prevSnapshot;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE focuses
         SET status = ?, current_summary = ?, metric_value = ?, due_at = ?, due_text = ?, closed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        String(snap.status ?? "active"),
        (snap.currentSummary as string | null) ?? null,
        (snap.metricValue as number | null) ?? null,
        (snap.dueAt as string | null) ?? null,
        (snap.dueText as string | null) ?? null,
        (snap.closedAt as string | null) ?? null,
        now,
        ev.focusId,
      );
    this.db
      .prepare("UPDATE focus_events SET status = 'reverted' WHERE id = ?")
      .run(eventId);
    return this.getFocusById(ev.focusId);
  }

  // ---------- External Links ----------

  getExternalLinksByFocus(focusId: string): ExternalLinkItem[] {
    const rows = this.db
      .prepare("SELECT * FROM external_links WHERE focus_id = ?")
      .all(focusId) as Record<string, unknown>[];
    return rows.map(mapExternalLink);
  }

  findFocusByExternal(
    provider: string,
    externalId: string,
  ): FocusItem | null {
    const link = this.db
      .prepare(
        "SELECT focus_id FROM external_links WHERE provider = ? AND external_id = ?",
      )
      .get(provider, externalId) as { focus_id: string } | undefined;
    return link ? this.getFocusById(link.focus_id) : null;
  }

  upsertExternalLink(input: {
    focusId: string;
    provider: string;
    externalId: string;
    externalUrl?: string | null;
    meta?: Record<string, unknown>;
  }): ExternalLinkItem {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        "SELECT id FROM external_links WHERE provider = ? AND external_id = ?",
      )
      .get(input.provider, input.externalId) as { id: string } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE external_links SET focus_id = ?, external_url = ?, meta_json = ?, synced_at = ? WHERE id = ?`,
        )
        .run(
          input.focusId,
          input.externalUrl ?? null,
          JSON.stringify(input.meta ?? {}),
          now,
          existing.id,
        );
      return mapExternalLink(
        this.db
          .prepare("SELECT * FROM external_links WHERE id = ?")
          .get(existing.id) as Record<string, unknown>,
      );
    }

    const id = newId("lnk");
    this.db
      .prepare(
        `INSERT INTO external_links (id, focus_id, provider, external_id, external_url, meta_json, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.focusId,
        input.provider,
        input.externalId,
        input.externalUrl ?? null,
        JSON.stringify(input.meta ?? {}),
        now,
      );
    return mapExternalLink(
      this.db
        .prepare("SELECT * FROM external_links WHERE id = ?")
        .get(id) as Record<string, unknown>,
    );
  }

  // ---------- Calendar Events ----------

  createCalendarEvent(input: {
    title: string;
    eventType?: CalendarEventType;
    startAt: string;
    endAt?: string | null;
    allDay?: boolean;
    dueText?: string | null;
    recurrenceRule?: string | null;
    focusId?: string | null;
    sourceRecordId?: string | null;
  }): CalendarEventItem {
    const id = newId("cal");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO calendar_events (id, title, event_type, start_at, end_at, all_day, due_text, recurrence_rule, focus_id, source_record_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?)`,
      )
      .run(
        id,
        input.title.trim(),
        input.eventType ?? "schedule",
        input.startAt,
        input.endAt ?? null,
        input.allDay ? 1 : 0,
        input.dueText ?? null,
        input.recurrenceRule ?? null,
        input.focusId ?? null,
        input.sourceRecordId ?? null,
        now,
      );
    return mapCalendarEvent(
      this.db
        .prepare("SELECT * FROM calendar_events WHERE id = ?")
        .get(id) as Record<string, unknown>,
    );
  }

  listCalendarEvents(fromDate: string, toDate: string): CalendarEventItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM calendar_events
         WHERE substr(start_at, 1, 10) >= ? AND substr(start_at, 1, 10) <= ?
           AND status != 'cancelled'
         ORDER BY start_at ASC`,
      )
      .all(fromDate, toDate) as Record<string, unknown>[];
    return rows.map(mapCalendarEvent);
  }

  deleteCalendarEvent(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM calendar_events WHERE id = ?")
      .run(id);
    return res.changes > 0;
  }

  // ---------- Digests ----------

  createDigest(input: {
    title: string;
    digestType?: DigestType;
    periodDate?: string | null;
    prompt: string;
    contentMd: string;
    sourceRecordIds?: string[];
  }): DigestItem {
    const id = newId("dig");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO digests (id, title, digest_type, period_date, prompt, content_md, source_record_ids, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title.trim(),
        input.digestType ?? "topic",
        input.periodDate ?? null,
        input.prompt,
        input.contentMd,
        JSON.stringify(input.sourceRecordIds ?? []),
        now,
      );
    return mapDigest(
      this.db
        .prepare("SELECT * FROM digests WHERE id = ?")
        .get(id) as Record<string, unknown>,
    );
  }

  listDigests(limit = 30): DigestItem[] {
    const rows = this.db
      .prepare("SELECT * FROM digests ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map(mapDigest);
  }

  // ---------- LLM Usage ----------

  logLlmUsage(input: {
    tier: "L1" | "L3";
    model: string;
    promptTokens: number;
    completionTokens: number;
    purpose: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO llm_usage_logs (id, tier, model, prompt_tokens, completion_tokens, purpose, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId("llm"),
        input.tier,
        input.model,
        input.promptTokens,
        input.completionTokens,
        input.purpose,
        new Date().toISOString(),
      );
  }

  getUsageSummary() {
    const today = localDateString();
    const sevenDaysAgo = localDateString(new Date(Date.now() - 6 * 86400_000));
    const todayRow = this.db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens
         FROM llm_usage_logs
         WHERE substr(created_at, 1, 10) = ?`,
      )
      .get(today) as {
      calls: number;
      prompt_tokens: number;
      completion_tokens: number;
    };

    const rows = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS date,
                tier,
                model,
                COUNT(*) AS calls,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens
         FROM llm_usage_logs
         WHERE substr(created_at, 1, 10) >= ?
         GROUP BY substr(created_at, 1, 10), tier, model
         ORDER BY date DESC, tier ASC`,
      )
      .all(sevenDaysAgo) as Array<Record<string, unknown>>;

    return {
      today: {
        calls: Number(todayRow?.calls ?? 0),
        promptTokens: Number(todayRow?.prompt_tokens ?? 0),
        completionTokens: Number(todayRow?.completion_tokens ?? 0),
      },
      last7Days: rows.map((r) => ({
        date: String(r.date),
        tier: r.tier as "L1" | "L3",
        model: String(r.model),
        calls: Number(r.calls),
        promptTokens: Number(r.prompt_tokens),
        completionTokens: Number(r.completion_tokens),
      })),
      failedRecords: this.listRecords({ status: "failed", limit: 20 }),
    };
  }

  // ---------- Dashboard Summary ----------

  getDashboardSummary(flags: { llmConfigured: boolean }): DashboardSummary {
    const today = localDateString();
    const count = (sql: string, ...args: unknown[]) =>
      Number((this.db.prepare(sql).get(...(args as never[])) as { c: number }).c);
    return {
      activeFocusCount: count(
        "SELECT COUNT(*) AS c FROM focuses WHERE status = 'active'",
      ),
      todayRecordCount: count(
        "SELECT COUNT(*) AS c FROM records WHERE substr(occurred_at, 1, 10) = ?",
        today,
      ),
      failedRecordCount: count(
        "SELECT COUNT(*) AS c FROM records WHERE processing_status = 'failed'",
      ),
      llmConfigured: flags.llmConfigured,
    };
  }

  // ---------- Flows (extension layer) ----------

  createFlow(input: {
    id?: string;
    name: string;
    enabled?: boolean;
    trigger?: FlowTrigger;
    guard?: FlowGuard;
    steps?: FlowStep[];
  }): FlowItem {
    const now = new Date().toISOString();
    const id = input.id ?? newId("flow");
    this.db
      .prepare(
        `INSERT INTO flows (id, name, enabled, trigger_json, guard_json, steps_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           enabled = excluded.enabled,
           trigger_json = excluded.trigger_json,
           guard_json = excluded.guard_json,
           steps_json = excluded.steps_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        input.enabled === false ? 0 : 1,
        JSON.stringify(input.trigger ?? {}),
        JSON.stringify(input.guard ?? {}),
        JSON.stringify(input.steps ?? []),
        now,
        now,
      );
    return this.getFlowById(id)!;
  }

  getFlowById(id: string): FlowItem | null {
    const row = this.db
      .prepare("SELECT * FROM flows WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapFlow(row) : null;
  }

  listFlows(opts?: { enabled?: boolean }): FlowItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.enabled !== undefined) {
      clauses.push("enabled = ?");
      params.push(opts.enabled ? 1 : 0);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM flows ${where} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapFlow);
  }

  updateFlow(
    id: string,
    patch: {
      name?: string;
      enabled?: boolean;
      trigger?: FlowTrigger;
      guard?: FlowGuard;
      steps?: FlowStep[];
    },
  ): FlowItem | null {
    const cur = this.getFlowById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE flows
         SET name = ?, enabled = ?, trigger_json = ?, guard_json = ?, steps_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : cur.name,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
        JSON.stringify(patch.trigger ?? cur.trigger),
        JSON.stringify(patch.guard ?? cur.guard),
        JSON.stringify(patch.steps ?? cur.steps),
        new Date().toISOString(),
        id,
      );
    return this.getFlowById(id);
  }

  createFlowRun(input: {
    flowId: string;
    eventId?: string | null;
    status?: FlowStatus;
    runAt?: string | null;
    input?: Record<string, unknown>;
  }): FlowRunItem {
    const now = new Date().toISOString();
    const id = newId("frun");
    this.db
      .prepare(
        `INSERT INTO flow_runs (id, flow_id, event_id, status, step_index, run_at, input_json, output_json, error, created_at, finished_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, '{}', NULL, ?, NULL)`,
      )
      .run(
        id,
        input.flowId,
        input.eventId ?? null,
        input.status ?? "pending",
        input.runAt ?? null,
        JSON.stringify(input.input ?? {}),
        now,
      );
    return this.getFlowRunById(id)!;
  }

  getFlowRunById(id: string): FlowRunItem | null {
    const row = this.db
      .prepare("SELECT * FROM flow_runs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapFlowRun(row) : null;
  }

  listFlowRuns(opts?: {
    flowId?: string;
    status?: FlowStatus | "all";
    limit?: number;
  }): FlowRunItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.flowId) {
      clauses.push("flow_id = ?");
      params.push(opts.flowId);
    }
    if (opts?.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM flow_runs ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapFlowRun);
  }

  listDueFlowRuns(nowIso: string): FlowRunItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM flow_runs
         WHERE status = 'pending' AND run_at IS NOT NULL AND run_at <= ?
         ORDER BY run_at ASC`,
      )
      .all(nowIso) as Record<string, unknown>[];
    return rows.map(mapFlowRun);
  }

  updateFlowRun(
    id: string,
    patch: {
      status?: FlowStatus;
      stepIndex?: number;
      runAt?: string | null;
      output?: Record<string, unknown>;
      error?: string | null;
      finishedAt?: string | null;
    },
  ): FlowRunItem | null {
    const cur = this.getFlowRunById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE flow_runs
         SET status = ?, step_index = ?, run_at = ?, output_json = ?, error = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.stepIndex ?? cur.stepIndex,
        patch.runAt !== undefined ? patch.runAt : cur.runAt,
        JSON.stringify(patch.output ?? cur.output),
        patch.error !== undefined ? patch.error : cur.error,
        patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
        id,
      );
    return this.getFlowRunById(id);
  }

  // ---------- Pending Actions (approval gate) ----------

  /**
   * Queue an external write for human confirmation.
   * The idempotency key makes re-queuing the SAME action a no-op: the
   * existing row is returned instead of creating a duplicate.
   */
  createPendingAction(input: {
    flowRunId?: string | null;
    actionType: string;
    provider: string;
    targetId?: string | null;
    idempotencyKey: string;
    payload?: Record<string, unknown>;
    sourceRecordIds?: string[];
  }): PendingActionItem {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM pending_actions WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) return mapPendingAction(existing);

    const id = newId("pact");
    this.db
      .prepare(
        `INSERT INTO pending_actions (id, flow_run_id, action_type, provider, target_id, idempotency_key, payload_json, source_record_ids, status, error_message, created_at, updated_at, executed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.flowRunId ?? null,
        input.actionType,
        input.provider,
        input.targetId ?? null,
        input.idempotencyKey,
        JSON.stringify(input.payload ?? {}),
        JSON.stringify(input.sourceRecordIds ?? []),
        now,
        now,
      );
    return this.getPendingActionById(id)!;
  }

  getPendingActionById(id: string): PendingActionItem | null {
    const row = this.db
      .prepare("SELECT * FROM pending_actions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapPendingAction(row) : null;
  }

  listPendingActions(opts?: {
    status?: PendingActionStatus | "all";
    flowRunId?: string;
    limit?: number;
  }): PendingActionItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.flowRunId) {
      clauses.push("flow_run_id = ?");
      params.push(opts.flowRunId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM pending_actions ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapPendingAction);
  }

  updatePendingAction(
    id: string,
    patch: {
      status?: PendingActionStatus;
      payload?: Record<string, unknown>;
      errorMessage?: string | null;
      executedAt?: string | null;
    },
  ): PendingActionItem | null {
    const cur = this.getPendingActionById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE pending_actions
         SET status = ?, payload_json = ?, error_message = ?, executed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        JSON.stringify(patch.payload ?? cur.payload),
        patch.errorMessage !== undefined ? patch.errorMessage : cur.errorMessage,
        patch.executedAt !== undefined ? patch.executedAt : cur.executedAt,
        new Date().toISOString(),
        id,
      );
    return this.getPendingActionById(id);
  }

  // ---------- 巡检任务（WatchJob） ----------

  createWatchJob(input: {
    name: string;
    check: Record<string, unknown>;
    intervalSeconds?: number;
    timeoutSeconds?: number;
    /** 从创建时刻起延迟多少分钟开始轮询（如等 5 分钟排期执行完）。 */
    startInMinutes?: number;
  }): WatchItem {
    const now = new Date().toISOString();
    const id = newId("watch");
    const interval = Math.max(0.1, input.intervalSeconds ?? 60);
    const timeout = Math.max(0.1, input.timeoutSeconds ?? 600);
    const startMs = Math.max(0, input.startInMinutes ?? 0) * 60_000;
    this.db
      .prepare(
        `INSERT INTO watch_jobs (id, name, check_json, interval_seconds, timeout_seconds,
           status, attempts, started_at, next_run_at, finished_at, last_result_json, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL, '{}', NULL, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        JSON.stringify(input.check),
        interval,
        timeout,
        new Date(Date.now() + startMs).toISOString(),
        now,
        now,
      );
    return this.getWatchJobById(id)!;
  }

  getWatchJobById(id: string): WatchItem | null {
    const row = this.db
      .prepare("SELECT * FROM watch_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapWatch(row) : null;
  }

  listWatchJobs(opts?: { status?: string; limit?: number }): WatchItem[] {
    const where = opts?.status ? "WHERE status = ?" : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM watch_jobs ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...(opts?.status ? [opts.status] : []), opts?.limit ?? 50) as Record<
      string,
      unknown
    >[];
    return rows.map(mapWatch);
  }

  /** 到期（next_run_at <= now）且未终止的任务。 */
  listDueWatchJobs(nowIso: string): WatchItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM watch_jobs
         WHERE status IN ('pending', 'running') AND next_run_at <= ?
         ORDER BY next_run_at ASC LIMIT 20`,
      )
      .all(nowIso) as Record<string, unknown>[];
    return rows.map(mapWatch);
  }

  updateWatchJob(
    id: string,
    patch: {
      status?: WatchItem["status"];
      attempts?: number;
      startedAt?: string | null;
      nextRunAt?: string;
      finishedAt?: string | null;
      lastResult?: Record<string, unknown>;
      error?: string | null;
    },
  ): WatchItem | null {
    const cur = this.getWatchJobById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE watch_jobs
         SET status = ?, attempts = ?, started_at = ?, next_run_at = ?, finished_at = ?,
             last_result_json = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.attempts ?? cur.attempts,
        patch.startedAt !== undefined ? patch.startedAt : cur.startedAt,
        patch.nextRunAt ?? cur.nextRunAt,
        patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
        JSON.stringify(patch.lastResult ?? cur.lastResult),
        patch.error !== undefined ? patch.error : cur.error,
        new Date().toISOString(),
        id,
      );
    return this.getWatchJobById(id);
  }

  // ---------- Installed Plugins (metadata only) ----------

  listInstalledPlugins(): InstalledPluginItem[] {
    const rows = this.db
      .prepare("SELECT * FROM installed_plugins ORDER BY id ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapInstalledPlugin);
  }

  getInstalledPlugin(id: string): InstalledPluginItem | null {
    const row = this.db
      .prepare("SELECT * FROM installed_plugins WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapInstalledPlugin(row) : null;
  }

  upsertInstalledPlugin(input: {
    id: string;
    version: string;
    enabled: boolean;
    source: string;
    lastError?: string | null;
  }): InstalledPluginItem {
    const now = new Date().toISOString();
    const existing = this.getInstalledPlugin(input.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE installed_plugins
           SET version = ?, enabled = ?, source = ?, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.version,
          input.enabled ? 1 : 0,
          input.source,
          input.lastError ?? null,
          now,
          input.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO installed_plugins (id, version, enabled, source, installed_at, updated_at, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.version,
          input.enabled ? 1 : 0,
          input.source,
          now,
          now,
          input.lastError ?? null,
        );
    }
    return this.getInstalledPlugin(input.id)!;
  }

  setPluginEnabled(id: string, enabled: boolean, lastError: string | null = null): boolean {
    const r = this.db
      .prepare(
        "UPDATE installed_plugins SET enabled = ?, last_error = ?, updated_at = ? WHERE id = ?",
      )
      .run(enabled ? 1 : 0, lastError, new Date().toISOString(), id);
    return Number(r.changes) > 0;
  }

  deleteInstalledPlugin(id: string): boolean {
    const r = this.db
      .prepare("DELETE FROM installed_plugins WHERE id = ?")
      .run(id);
    return Number(r.changes) > 0;
  }
}

function mapWatch(row: Record<string, unknown>): WatchItem {
  return {
    id: String(row.id),
    name: String(row.name),
    check: JSON.parse(String(row.check_json ?? "{}")) as Record<string, unknown>,
    intervalSeconds: Number(row.interval_seconds),
    timeoutSeconds: Number(row.timeout_seconds),
    status: String(row.status) as WatchItem["status"],
    attempts: Number(row.attempts ?? 0),
    startedAt: row.started_at === null ? null : String(row.started_at),
    nextRunAt: String(row.next_run_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    lastResult: JSON.parse(String(row.last_result_json ?? "{}")) as Record<
      string,
      unknown
    >,
    error: row.error === null ? null : String(row.error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** 巡检任务（WatchJob）——事件驱动启动、条件满足自动停止。 */
export interface WatchItem {
  id: string;
  name: string;
  /** 声明式检查规格（WatchCheckSpec JSON，探针按 type 分发）。 */
  check: Record<string, unknown>;
  intervalSeconds: number;
  timeoutSeconds: number;
  status:
    | "pending"
    | "running"
    | "succeeded"
    | "failed"
    | "timed_out"
    | "cancelled";
  attempts: number;
  startedAt: string | null;
  nextRunAt: string;
  finishedAt: string | null;
  lastResult: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 已安装插件元数据（代码/配置/密钥在插件独立目录，不入核心库）。 */
export interface InstalledPluginItem {
  id: string;
  version: string;
  enabled: boolean;
  source: string;
  installedAt: string;
  updatedAt: string;
  lastError: string | null;
}

function mapInstalledPlugin(row: Record<string, unknown>): InstalledPluginItem {
  return {
    id: String(row.id),
    version: String(row.version),
    enabled: Number(row.enabled) !== 0,
    source: String(row.source ?? "file"),
    installedAt: String(row.installed_at),
    updatedAt: String(row.updated_at),
    lastError: row.last_error ? String(row.last_error) : null,
  };
}
