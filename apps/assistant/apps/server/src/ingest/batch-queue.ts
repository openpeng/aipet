import type { IngestConfig } from "../config.js";
import type { Store } from "../db/repositories.js";
import type { IngestPipeline } from "./ingest-pipeline.js";
import { runL0Rules } from "./l0-rules.js";

/**
 * L2 micro-batching & debounce queue for high-frequency push streams.
 * - Immediately runs L0 deterministic rules (0 token).
 * - Debounces remaining messages by time window or max batch size, then processes them in one pass.
 */
export class BatchIngestQueue {
  private readonly pendingIds = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    private readonly config: IngestConfig,
    private readonly store: Store,
    private readonly ingest: IngestPipeline,
  ) {}

  size(): number {
    return this.pendingIds.size;
  }

  enqueue(recordId: string): { l0MatchedFocusIds: string[]; skippedLlm: boolean } {
    const record = this.store.getRecordById(recordId);
    if (!record) {
      return { l0MatchedFocusIds: [], skippedLlm: true };
    }

    const l0 = runL0Rules(this.store, record);
    if (l0.skipLlm) {
      return { l0MatchedFocusIds: l0.matchedFocusIds, skippedLlm: true };
    }

    this.pendingIds.add(recordId);
    if (this.pendingIds.size >= this.config.batchMaxSize) {
      void this.flushNow();
    } else {
      this.scheduleFlush();
    }
    return { l0MatchedFocusIds: l0.matchedFocusIds, skippedLlm: false };
  }

  private scheduleFlush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushNow();
    }, this.config.batchWindowMs);
  }

  async flushNow(): Promise<{ processed: number; failed: number }> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.flushing || this.pendingIds.size === 0) {
      return { processed: 0, failed: 0 };
    }

    this.flushing = true;
    const batch = Array.from(this.pendingIds);
    this.pendingIds.clear();

    let processed = 0;
    let failed = 0;
    try {
      for (const id of batch) {
        try {
          await this.ingest.processRecord(id, { skipL0: true });
          processed += 1;
        } catch {
          failed += 1;
        }
      }
    } finally {
      this.flushing = false;
      if (this.pendingIds.size > 0) {
        this.scheduleFlush();
      }
    }
    return { processed, failed };
  }

  /**
   * Periodic fallback sweep (inspired by Linger's nightly reconciliation)
   * to catch any pending records left unprocessed across restarts.
   */
  startPeriodicSweep(intervalMs = 30 * 60_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepPending();
    }, intervalMs);
  }

  async sweepPending(): Promise<number> {
    const pending = this.store.listRecords({ status: "pending", limit: 30 });
    let count = 0;
    for (const r of pending) {
      if (this.pendingIds.has(r.id)) continue;
      try {
        await this.ingest.processRecord(r.id);
        count += 1;
      } catch {
        // recorded as failed in store
      }
    }
    return count;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = null;
    this.sweepTimer = null;
  }
}
