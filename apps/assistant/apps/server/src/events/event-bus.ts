import { sha256Hex, type Store } from "../db/repositories.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import type {
  EventHandleResult,
  EventHandler,
  NormalizedEvent,
} from "../connectors/types.js";

export interface EventBusResult {
  /** Record that already existed for a deduplicated event, if any. */
  recordId: string | null;
  /** True when the event was skipped because it duplicated a recent record. */
  deduplicated: boolean;
  /** Results of every handler that accepted the event. */
  handled: EventHandleResult[];
}

export interface EmitOptions {
  /** Trigger channel, e.g. "webhook" | "channel" | "manual". */
  origin?: string;
  /** Handler-specific extras (e.g. delayMs). */
  options?: Record<string, unknown>;
  /** Dedupe window in ms. Only applied when `dedupeKey` is set. */
  dedupeWindowMs?: number;
}

const DEFAULT_DEDUPE_WINDOW_MS = 60_000;

const EMPTY: EventBusResult = {
  recordId: null,
  deduplicated: false,
  handled: [],
};

/**
 * L1 event layer.
 *
 * Responsibilities: normalize -> (optional) dedupe -> dispatch.
 *
 * Record persistence intentionally stays with the handler, because the
 * persisted content of a deploy event depends on guard outcomes (mapped
 * delay minutes) that are only known inside the handler.
 * Pre-creating a record here would produce a second, differently worded row
 * and break the behaviour-equivalence contract.
 */
export class EventBus {
  private readonly handlers: EventHandler[] = [];

  constructor(
    private readonly registry: ConnectorRegistry,
    /** Optional: only needed for content-hash dedupe. */
    private readonly store?: Store,
  ) {}

  registerHandler(handler: EventHandler): void {
    this.handlers.push(handler);
  }

  /** Remove a handler by id (plugin disable/uninstall cleanup). */
  unregisterHandler(id: string): boolean {
    const idx = this.handlers.findIndex((h) => h.id === id);
    if (idx < 0) return false;
    this.handlers.splice(idx, 1);
    return true;
  }

  /** 当前处理器数量（诊断/测试用，确认插件禁用后无残留订阅）。 */
  handlerCount(): number {
    return this.handlers.length;
  }

  /** Normalize a foreign payload via the connector, then dispatch. */
  async emitFrom(
    providerId: string,
    raw: unknown,
    opts: EmitOptions = {},
  ): Promise<EventBusResult> {
    const connector = this.registry.get(providerId);
    if (!connector?.normalize) return EMPTY;
    const event = connector.normalize(raw, {});
    if (!event) return EMPTY;
    return this.emit(event, opts);
  }

  /** Normalize free text via the connector, then dispatch. */
  async emitFromText(
    providerId: string,
    text: string,
    opts: EmitOptions = {},
  ): Promise<EventBusResult> {
    const connector = this.registry.get(providerId);
    if (!connector?.normalizeText) return EMPTY;
    const event = connector.normalizeText(text, {});
    if (!event) return EMPTY;
    return this.emit(event, opts);
  }

  /**
   * Poll a connector and dispatch every event it returns.
   *
   * This is the entry point for polling integrations (e.g. a log patrol):
   * the connector produces standard events, the bus dispatches them.
   */
  async pollConnector(
    connectorId: string,
    opts: EmitOptions = {},
  ): Promise<EventBusResult[]> {
    const connector = this.registry.get(connectorId);
    if (!connector?.poll) return [];
    const events = await connector.poll({});
    const results: EventBusResult[] = [];
    for (const event of events) {
      results.push(await this.emit(event, opts));
    }
    return results;
  }

  /** Dispatch an already-normalized event to every accepting handler. */
  async emit(
    event: NormalizedEvent,
    opts: EmitOptions = {},
  ): Promise<EventBusResult> {
    if (event.dedupeKey && this.store) {
      const since = new Date(
        Date.now() - (opts.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS),
      ).toISOString();
      const dup = this.store.findRecentByContentHash(
        sha256Hex(event.dedupeKey),
        since,
      );
      if (dup) {
        return { recordId: dup.id, deduplicated: true, handled: [] };
      }
    }

    const merged: NormalizedEvent = {
      ...event,
      origin: opts.origin ?? event.origin,
      options: { ...(event.options ?? {}), ...(opts.options ?? {}) },
    };

    const handled: EventHandleResult[] = [];
    for (const handler of this.handlers) {
      if (!handler.accepts(merged)) continue;
      handled.push(await handler.handle(merged));
    }
    return { recordId: null, deduplicated: false, handled };
  }
}
