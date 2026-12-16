import crypto from "node:crypto";
import { z } from "zod";
import type { ForegroundAssistant } from "../agent/assistant.js";
import { sha256Hex, type Store } from "../db/repositories.js";
import type { EventBus } from "../events/event-bus.js";
import type { FlowEngine } from "../flow/flow-engine.js";
import type { IngestOutcome, IngestPipeline } from "../ingest/ingest-pipeline.js";

export const PetInputSchema = z
  .object({
    kind: z.enum(["note", "ask", "command", "signal"]).default("note"),
    content: z.string().trim().max(10000).optional(),
    signal: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,40}$/)
      .optional(),
    command: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,40}$/)
      .optional(),
    args: z.record(z.string()).optional(),
    occurredAt: z.string().optional(),
    dedupeKey: z.string().max(128).optional(),
    meta: z.record(z.unknown()).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.kind === "note" || value.kind === "ask") && !value.content) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${value.kind} 需要非空的 content`,
      });
    }
    if (value.kind === "signal" && !value.signal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "signal 需要非空的 signal 名称",
      });
    }
    if (value.kind === "command" && !value.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "command 需要非空的 command 名称",
      });
    }
  });

export type PetInput = z.infer<typeof PetInputSchema>;

export type PetInputStatus = "pending" | "done" | "failed";

export interface PetInputResult {
  requestId: string;
  kind: PetInput["kind"];
  status: PetInputStatus;
  recordId?: string | null;
  outcome?: IngestOutcome | null;
  reply?: string | null;
  digestId?: string | null;
  action?: string | null;
  error?: string | null;
  updatedAt: string;
}

interface PetInputDeps {
  store: Store;
  ingest: IngestPipeline;
  assistant: ForegroundAssistant;
  eventBus: EventBus;
  flowEngine?: FlowEngine | null;
  resultTtlMs?: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEDUPE_WINDOW_MS = 24 * 3600 * 1000;

/**
 * 桌宠输入服务：统一接收桌宠的 note / ask / command / signal。
 *
 * 关键约束：
 * - note 先同步落库（毫秒级）并立刻返回 202 + requestId/recordId，抽取在后台进行；
 * - 结果保存在内存 Map（10 分钟 TTL），桌宠通过 GET /api/pet/input/:requestId 轮询；
 * - 相同内容 + dedupeKey 在 24h 窗口内复用已有记录，离线补投不重复落库。
 */
export class PetInputService {
  private readonly results = new Map<string, PetInputResult>();
  private readonly ttlMs: number;

  constructor(private readonly deps: PetInputDeps) {
    this.ttlMs = deps.resultTtlMs ?? DEFAULT_TTL_MS;
  }

  accept(input: PetInput): PetInputResult {
    this.prune();
    const requestId = `pin_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    if (input.kind === "note") {
      return this.acceptNote(requestId, input);
    }
    if (input.kind === "ask") {
      return this.acceptAsk(requestId, input);
    }
    if (input.kind === "signal") {
      return this.acceptSignal(requestId, input);
    }
    return this.acceptCommand(requestId, input);
  }

  getResult(requestId: string): PetInputResult | null {
    this.prune();
    return this.results.get(requestId) ?? null;
  }

  private acceptNote(requestId: string, input: PetInput): PetInputResult {
    const content = (input.content ?? "").trim();
    const dedupeKey = input.dedupeKey?.trim() || undefined;
    const sourceMeta: Record<string, unknown> = {
      ...(input.meta ?? {}),
      kind: "note",
      requestId,
      ...(dedupeKey ? { dedupeKey } : {}),
    };

    if (dedupeKey) {
      const existing = this.deps.store.findRecentByContentHash(
        sha256Hex(content),
        new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString(),
      );
      if (
        existing &&
        existing.source === "pet_desktop" &&
        existing.sourceMeta?.dedupeKey === dedupeKey
      ) {
        const result: PetInputResult = {
          requestId,
          kind: "note",
          status: existing.processingStatus === "failed" ? "failed" : "done",
          recordId: existing.id,
          outcome: null,
          error: existing.errorMessage ?? null,
          updatedAt: new Date().toISOString(),
        };
        this.results.set(requestId, result);
        return result;
      }
    }

    const record = this.deps.store.createRecord({
      content,
      source: "pet_desktop",
      sourceMeta,
      occurredAt: input.occurredAt,
      recordType: "note",
    });

    const result: PetInputResult = {
      requestId,
      kind: "note",
      status: "pending",
      recordId: record.id,
      updatedAt: new Date().toISOString(),
    };
    this.results.set(requestId, result);

    // Fire-and-forget extraction; result readable via getResult(requestId).
    void this.deps.ingest
      .processRecord(record.id)
      .then((outcome) => {
        this.patch(requestId, {
          status: "done",
          outcome,
          error: null,
        });
      })
      .catch((err) => {
        this.patch(requestId, {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return result;
  }

  private acceptAsk(requestId: string, input: PetInput): PetInputResult {
    const result: PetInputResult = {
      requestId,
      kind: "ask",
      status: "pending",
      updatedAt: new Date().toISOString(),
    };
    this.results.set(requestId, result);

    void this.deps.assistant
      .chat({ message: (input.content ?? "").trim() })
      .then((res) => {
        this.patch(requestId, {
          status: "done",
          reply: res.reply,
          digestId: res.digestId ?? null,
        });
      })
      .catch((err) => {
        this.patch(requestId, {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return result;
  }

  private acceptSignal(requestId: string, input: PetInput): PetInputResult {
    const signal = input.signal ?? "";
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    const result: PetInputResult = {
      requestId,
      kind: "signal",
      status: "pending",
      updatedAt: new Date().toISOString(),
    };
    this.results.set(requestId, result);

    void this.deps.eventBus
      .emit({
        type: `pet.signal.${signal}`,
        source: "pet_desktop",
        payload: { signal, ...(input.args ?? {}) },
        occurredAt,
        summary: `pet.signal.${signal}`,
      })
      .then(() => {
        this.patch(requestId, { status: "done", error: null });
      })
      .catch((err) => {
        this.patch(requestId, {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return result;
  }

  private acceptCommand(requestId: string, input: PetInput): PetInputResult {
    const command = input.command ?? "";
    if (command === "open_workspace") {
      const result: PetInputResult = {
        requestId,
        kind: "command",
        status: "done",
        action: command,
        updatedAt: new Date().toISOString(),
      };
      this.results.set(requestId, result);
      return result;
    }

    if (command === "approve_pending" || command === "reject_pending") {
      const id = input.args?.id?.trim() ?? "";
      const engine = this.deps.flowEngine;
      if (!id || !engine) {
        const failed: PetInputResult = {
          requestId,
          kind: "command",
          status: "failed",
          error: !id ? "缺少待确认动作 id" : "流程引擎未启用",
          updatedAt: new Date().toISOString(),
        };
        this.results.set(requestId, failed);
        return failed;
      }

      const result: PetInputResult = {
        requestId,
        kind: "command",
        status: "pending",
        action: command,
        updatedAt: new Date().toISOString(),
      };
      this.results.set(requestId, result);

      if (command === "reject_pending") {
        const item = engine.rejectPendingAction(id, "用户在桌宠侧拒绝");
        this.patch(requestId, {
          status: item ? "done" : "failed",
          error: item ? null : "待确认动作不存在",
        });
        return result;
      }

      void engine
        .approvePendingAction(id)
        .then((res) => {
          this.patch(
            requestId,
            res
              ? { status: res.item.status === "failed" ? "failed" : "done", error: res.item.errorMessage ?? null }
              : { status: "failed", error: "待确认动作不存在" },
          );
        })
        .catch((err) => {
          this.patch(requestId, {
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return result;
    }

    const failed: PetInputResult = {
      requestId,
      kind: "command",
      status: "failed",
      error: `未知 command：${command}`,
      updatedAt: new Date().toISOString(),
    };
    this.results.set(requestId, failed);
    return failed;
  }

  private patch(requestId: string, patch: Partial<PetInputResult>): void {
    const current = this.results.get(requestId);
    if (!current) return;
    this.results.set(requestId, {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, item] of this.results) {
      const ts = Date.parse(item.updatedAt);
      if (!Number.isFinite(ts) || ts < cutoff) this.results.delete(id);
    }
  }
}
