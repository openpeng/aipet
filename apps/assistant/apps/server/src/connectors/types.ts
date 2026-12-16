/**
 * Extension-layer connector contract (L4).
 *
 * A Connector adapts ONE external system. It is intentionally thin:
 * it only normalizes foreign payloads into standard events and performs
 * write actions. All business rules stay in the existing core
 * (Store / ReminderService 等内核能力)；外部系统适配由插件提供。
 */

export interface NormalizedEvent {
  /** Event type, e.g. "record.created". */
  type: string;
  /** Origin system that produced the event. */
  source: string;
  /** Normalized payload (the source-specific fields we care about). */
  payload: Record<string, unknown>;
  /**
   * Optional dedup key. When present, EventBus skips dispatch if a record
   * with the same content hash already exists inside the dedup window.
   * The key must be the original text so it matches `records.content_hash`.
   */
  dedupeKey?: string;
  /** When the event actually happened (defaults to now). */
  occurredAt?: string;
  /**
   * Human readable summary for logs / UI only.
   *
   * NOTE: this is NOT the persisted record content. Record persistence stays
   * with the handler (a handler may write a content string that
   * includes guard-dependent fields), so EventBus must not pre-create it.
   */
  summary?: string;
  /**
   * Trigger channel. Distinguishes "webhook" / "channel" / "manual",
   * which drives security guard behaviour (manual skips the author guard).
   */
  origin?: string;
  /** Handler-specific extras (e.g. delayMs). */
  options?: Record<string, unknown>;
  /** Record that was created for this event (when the handler persisted one). */
  recordId?: string | null;
}

export interface Action {
  /** "provider.action", e.g. "record.create". */
  type: string;
  params: Record<string, unknown>;
}

export interface ActionResult {
  ok: boolean;
  output?: Record<string, unknown>;
  error?: string;
}

export interface ConnectorContext {
  /** Event that triggered this call (absent for manual actions). */
  event?: NormalizedEvent;
}

export interface Connector {
  readonly id: string;
  readonly capabilities: {
    read?: boolean;
    write?: boolean;
    poll?: boolean;
  };
  /** Foreign payload -> standard event. Return null when unrecognized. */
  normalize?(raw: unknown, ctx: ConnectorContext): NormalizedEvent | null;
  /**
   * Free text -> standard event. Used by chat-like channels
   * where no structured payload is available.
   */
  normalizeText?(text: string, ctx: ConnectorContext): NormalizedEvent | null;
  /** Polling-based integrations (e.g. log patrol) emit a batch of events. */
  poll?(ctx: ConnectorContext): Promise<NormalizedEvent[]>;
  /** Perform a write action against the external system. */
  execute?(action: Action, ctx: ConnectorContext): Promise<ActionResult>;
}

export interface EventHandler {
  readonly id: string;
  accepts(event: NormalizedEvent): boolean;
  handle(event: NormalizedEvent): Promise<EventHandleResult>;
}

export interface EventHandleResult {
  accepted: boolean;
  reason?: string;
  /** Full external object when the handler created one (e.g. a deploy job). */
  job?: unknown;
  [key: string]: unknown;
}
