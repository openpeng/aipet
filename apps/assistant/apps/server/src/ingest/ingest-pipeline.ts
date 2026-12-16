import { z } from "zod";
import type { FocusItem, RecordItem, RecordType } from "@aibotnote/shared";
import { localDateString, type Store } from "../db/repositories.js";
import type { PiRouter } from "../llm/pi-client.js";
import { runL0Rules } from "./l0-rules.js";

const ExtractionResultSchema = z.object({
  summary: z.string().min(1).max(200),
  recordType: z.enum(["note", "progress", "anomaly", "event"]),
  tags: z.array(z.string().max(30)).max(6),
  matchedFocusId: z.string().nullable(),
  focusUpdate: z
    .object({
      eventSummary: z.string().min(1).max(200),
      newSummary: z.string().min(1).max(300),
      markCompleted: z.boolean(),
      dueAt: z.string().nullable(),
      dueText: z.string().nullable(),
    })
    .nullable(),
  createFocus: z
    .object({
      title: z.string().min(1).max(120),
      focusType: z.enum(["progress", "todo", "monitor", "metric"]),
      lifecycle: z.enum(["continuous", "until_done"]),
      priority: z.enum(["pinned", "active", "silent"]),
      stopCondition: z.string().nullable(),
      currentSummary: z.string().max(300),
      dueAt: z.string().nullable(),
      dueText: z.string().nullable(),
    })
    .nullable(),
  calendarEvent: z
    .object({
      title: z.string().min(1).max(120),
      eventType: z.enum(["schedule", "deadline", "release", "reminder"]),
      startAt: z.string().min(10),
      allDay: z.boolean(),
      dueText: z.string().nullable(),
    })
    .nullable(),
  sourceRef: z.string().min(1),
});

type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

/**
 * 插件提供的 L1 抽取扩展段（Phase 2）：合并进同一次模型调用（不新增调用次数），
 * 仅当插件已启用时出现在 schema/提示词里；抽取结果非空时回调 apply。
 */
export interface ExtractionExtension {
  pluginId: string;
  section: string;
  schema: z.ZodTypeAny;
  apply: (value: unknown, ctx: { record: RecordItem }) => void | Promise<void>;
  promptHint?: string;
}

function parseJsonFromModel(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

/**
 * Coarse filter: pick top-K active focuses relevant to the message
 * so we never dump 100 focuses into the LLM prompt.
 */
function selectCandidateFocuses(
  content: string,
  allActive: FocusItem[],
  maxK = 10,
): FocusItem[] {
  if (allActive.length <= maxK) return allActive;
  const lower = content.toLowerCase();
  const scored = allActive.map((f) => {
    let score = f.priority === "pinned" ? 2 : 0;
    const tokens = f.title
      .replace(/[#\s,，。：:()（）]+/g, " ")
      .split(" ")
      .filter((t) => t.length >= 2);
    for (const tok of tokens) {
      if (lower.includes(tok.toLowerCase())) score += 5;
    }
    for (const link of f.externalLinks ?? []) {
      if (link.externalId && lower.includes(link.externalId.toLowerCase())) {
        score += 100;
      }
    }
    return { focus: f, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxK).map((s) => s.focus);
}

/**
 * Zero-API-key local heuristic extractor so the full loop works out of the box
 * even before the user configures LLM keys.
 */
function heuristicExtract(
  record: RecordItem,
  candidates: FocusItem[],
): ExtractionResult {
  const text = record.content;
  const today = record.occurredAt.slice(0, 10) || localDateString();

  // Match focus by external id or overlapping 2-char Chinese/word tokens
  let matched: FocusItem | null = null;
  let bestScore = 0;
  for (const f of candidates) {
    let score = 0;
    for (const link of f.externalLinks ?? []) {
      if (link.externalId && text.includes(link.externalId)) score += 100;
    }
    const cleanTitle = f.title.replace(/^#\d+\s*/, "");
    for (let i = 0; i < cleanTitle.length - 1; i += 2) {
      const bi = cleanTitle.slice(i, i + 2);
      if (bi.trim().length === 2 && text.includes(bi)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      matched = f;
    }
  }
  if (bestScore < 3) matched = null;

  const isCompleted = /(已解决|已完成|搞定了|闭环了|已修复|已关闭)/.test(text);
  const isAnomaly = /(异常|报错|超时|失败|验签|排查|bug|BUG|故障)/.test(text);

  let dueAt: string | null = null;
  let dueText: string | null = null;
  if (/明天下午/.test(text)) {
    const d = new Date(Date.now() + 86400_000);
    dueAt = `${localDateString(d)}T14:00:00`;
    dueText = "明天下午";
  } else if (/明天/.test(text)) {
    const d = new Date(Date.now() + 86400_000);
    dueAt = `${localDateString(d)}T10:00:00`;
    dueText = "明天";
  } else if (/后天/.test(text)) {
    const d = new Date(Date.now() + 2 * 86400_000);
    dueAt = `${localDateString(d)}T10:00:00`;
    dueText = "后天";
  } else if (/今晚/.test(text)) {
    dueAt = `${today}T20:00:00`;
    dueText = "今晚";
  }

  let recordType: RecordType = "note";
  if (isAnomaly) recordType = "anomaly";
  else if (matched) recordType = "progress";
  else if (dueAt) recordType = "event";

  const tags: string[] = [];
  if (isAnomaly) tags.push("异常排查");
  if (/提测|发布|灰度/.test(text)) tags.push("发布");

  const summary = text.length > 60 ? `${text.slice(0, 60)}...` : text;

  const createFocus =
    !matched && isAnomaly
      ? {
          title: `[排查中] ${text.replace(/\s+/g, " ").slice(0, 28)}`,
          focusType: "todo" as const,
          lifecycle: "until_done" as const,
          priority: "pinned" as const,
          stopCondition: "异常排查定位并解决",
          currentSummary: summary,
          dueAt,
          dueText,
        }
      : null;

  const calendarEvent = dueAt
    ? {
        title: matched
          ? `${matched.title.replace(/^#\d+\s*/, "").slice(0, 24)}（${dueText ?? ""}）`
          : summary.slice(0, 32),
        eventType: /发布|提测|灰度/.test(text)
          ? ("release" as const)
          : ("schedule" as const),
        startAt: dueAt,
        allDay: false,
        dueText,
      }
    : null;

  return {
    summary,
    recordType,
    tags,
    matchedFocusId: matched?.id ?? null,
    focusUpdate: matched
      ? {
          eventSummary: summary,
          newSummary: summary,
          markCompleted: isCompleted,
          dueAt,
          dueText,
        }
      : null,
    createFocus,
    calendarEvent,
    sourceRef: record.id,
  };
}

export interface IngestOutcome {
  record: RecordItem;
  updatedFocusId: string | null;
  createdFocusId: string | null;
  calendarEventId: string | null;
  l0MatchedFocusIds: string[];
  mode: "l0-only" | "llm" | "heuristic";
}

export class IngestPipeline {
  constructor(
    private readonly store: Store,
    private readonly pi: PiRouter,
    /** 已启用插件贡献的抽取扩展（每次调用时读取最新列表）。 */
    private readonly getExtensions: () => ExtractionExtension[] = () => [],
  ) {}

  async processRecord(
    recordId: string,
    opts?: { skipL0?: boolean },
  ): Promise<IngestOutcome> {
    const record = this.store.getRecordById(recordId);
    if (!record) {
      throw new Error(`Record not found: ${recordId}`);
    }

    let l0MatchedFocusIds: string[] = [];
    if (!opts?.skipL0) {
      const l0 = runL0Rules(this.store, record);
      l0MatchedFocusIds = l0.matchedFocusIds;
      if (l0.skipLlm) {
        return {
          record: this.store.getRecordById(record.id)!,
          updatedFocusId: l0.matchedFocusIds[0] ?? null,
          createdFocusId: null,
          calendarEventId: null,
          l0MatchedFocusIds,
          mode: "l0-only",
        };
      }
    }

    const activeFocuses = this.store.listFocuses({
      status: "active",
      includeDetails: true,
    });
    const candidates = selectCandidateFocuses(record.content, activeFocuses, 10);

    let extracted: ExtractionResult;
    let mode: "llm" | "heuristic" = "heuristic";

    if (this.pi.isConfigured("L1")) {
      mode = "llm";
      extracted = await this.extractWithL1(record, candidates);
    } else {
      extracted = heuristicExtract(record, candidates);
    }

    // Strict source_ref verification
    if (extracted.sourceRef !== record.id) {
      throw new Error(
        `Invalid sourceRef from model: expected ${record.id}, got ${extracted.sourceRef}`,
      );
    }

    const validFocusIds = new Set(candidates.map((c) => c.id));
    const matchedFocus =
      extracted.matchedFocusId && validFocusIds.has(extracted.matchedFocusId)
        ? candidates.find((c) => c.id === extracted.matchedFocusId) ?? null
        : null;

    let updatedFocusId: string | null = null;
    let createdFocusId: string | null = null;
    let calendarEventId: string | null = null;

    if (matchedFocus && extracted.focusUpdate) {
      this.store.applyFocusEvent({
        focusId: matchedFocus.id,
        recordId: record.id,
        eventSummary: extracted.focusUpdate.eventSummary,
        newSummary: extracted.focusUpdate.newSummary,
        newStatus: extracted.focusUpdate.markCompleted ? "completed" : undefined,
        dueAt: extracted.focusUpdate.dueAt ?? undefined,
        dueText: extracted.focusUpdate.dueText ?? undefined,
      });
      updatedFocusId = matchedFocus.id;
    } else if (!matchedFocus && extracted.createFocus) {
      const created = this.store.createFocus({
        title: extracted.createFocus.title,
        focusType: extracted.createFocus.focusType,
        lifecycle: extracted.createFocus.lifecycle,
        priority: extracted.createFocus.priority,
        stopCondition: extracted.createFocus.stopCondition,
        currentSummary: extracted.createFocus.currentSummary,
        dueAt: extracted.createFocus.dueAt,
        dueText: extracted.createFocus.dueText,
      });
      this.store.applyFocusEvent({
        focusId: created.id,
        recordId: record.id,
        eventSummary: "由记一记自动创建关注",
      });
      createdFocusId = created.id;
    }

    if (extracted.calendarEvent) {
      const cal = this.store.createCalendarEvent({
        title: extracted.calendarEvent.title,
        eventType: extracted.calendarEvent.eventType,
        startAt: extracted.calendarEvent.startAt,
        allDay: extracted.calendarEvent.allDay,
        dueText: extracted.calendarEvent.dueText,
        focusId: updatedFocusId ?? createdFocusId,
        sourceRecordId: record.id,
      });
      calendarEventId = cal.id;
    }

    const updatedRecord = this.store.updateRecordExtraction(record.id, {
      summary: extracted.summary,
      tags: extracted.tags,
      recordType: extracted.recordType,
      processingStatus: "processed",
      errorMessage: null,
    })!;

    // 插件抽取扩展段：错误只记日志，不影响主抽取结果落库
    for (const ext of this.getExtensions()) {
      const value = (extracted as unknown as Record<string, unknown>)[ext.section];
      if (value === undefined || value === null) continue;
      try {
        await ext.apply(value, { record: updatedRecord });
      } catch (err) {
        console.warn(
          `[ingest] plugin ${ext.pluginId} 抽取扩展 ${ext.section} 处理失败:`,
          err,
        );
      }
    }

    return {
      record: updatedRecord,
      updatedFocusId: updatedFocusId ?? l0MatchedFocusIds[0] ?? null,
      createdFocusId,
      calendarEventId,
      l0MatchedFocusIds,
      mode,
    };
  }

  private async extractWithL1(
    record: RecordItem,
    candidates: FocusItem[],
  ): Promise<ExtractionResult> {
    const today = record.occurredAt.slice(0, 10) || localDateString();
    const extensions = this.getExtensions();
    const extShape: Record<string, z.ZodTypeAny> = {};
    for (const ext of extensions) {
      extShape[ext.section] = ext.schema.nullable().optional();
    }
    const schema: z.ZodTypeAny =
      extensions.length > 0
        ? ExtractionResultSchema.extend(extShape)
        : ExtractionResultSchema;
    const extPrompt =
      extensions.length > 0
        ? `\n可选的扩展段（由已启用插件提供，按需填写；无内容填 null 或省略）：\n${extensions
            .map(
              (ext) =>
                `- "${ext.section}"（插件 ${ext.pluginId}）：${ext.promptHint ?? "对象或 null"}`,
            )
            .join("\n")}\n`
        : "";
    const candidateLines = candidates.map(
      (f) =>
        `- focusId="${f.id}" | title="${f.title}" | type=${f.focusType} | summary="${f.currentSummary ?? ""}"`,
    );

    const systemPrompt = `你是本地个人助理的后台结构化抽取器（L1）。
你的任务是读取用户的单条“记一记”文本，结合当前活跃关注清单，严格输出一个 JSON 对象（不要输出任何 Markdown 解释文字）。

规则：
1. sourceRef 必须严格等于输入的 recordId，禁止修改或编造。
2. matchedFocusId 只能从候选关注清单的 focusId 中选择，若都不相关则为 null。
3. 只有当输入属于需要持续跟进的新问题或新待办且未命中已有关注时，才填写 createFocus，否则为 null。
4. 若文本提到明确的未来日程/截止时间节点，填写 calendarEvent，startAt 使用本地 ISO 时间（YYYY-MM-DDTHH:mm:ss），并在 dueText 保留原文时间词。${extPrompt}
5. 严格返回如下 JSON 结构：
{
  "summary": "一句话摘要",
  "recordType": "note|progress|anomaly|event",
  "tags": ["标签1"],
  "matchedFocusId": "foc_xxx 或 null",
  "focusUpdate": { "eventSummary": "...", "newSummary": "...", "markCompleted": false, "dueAt": null, "dueText": null } 或 null,
  "createFocus": { "title": "...", "focusType": "todo", "lifecycle": "until_done", "priority": "pinned", "stopCondition": "...", "currentSummary": "...", "dueAt": null, "dueText": null } 或 null,
  "calendarEvent": { "title": "...", "eventType": "schedule|deadline|release|reminder", "startAt": "YYYY-MM-DDTHH:mm:ss", "allDay": false, "dueText": "..." } 或 null,
  "sourceRef": "${record.id}"
}`;

    const userPrompt = `当前本地日期：${today}
recordId: ${record.id}
来源: ${record.source}
原文内容:
${record.content}

候选活跃关注清单（Top ${candidates.length}）:
${candidateLines.length > 0 ? candidateLines.join("\n") : "（当前无活跃关注）"}`;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const raw = await this.pi.completeOnce({
          tier: "L1",
          systemPrompt,
          userPrompt:
            attempt === 1
              ? userPrompt
              : `${userPrompt}\n\n上次输出校验失败，请严格只输出合法 JSON 并确保 sourceRef="${record.id}"。`,
          purpose: "ingest",
          temperature: 0.1,
        });
        const parsed = parseJsonFromModel(raw);
        const validated = schema.parse(parsed) as ExtractionResult;
        if (validated.sourceRef !== record.id) {
          throw new Error("sourceRef mismatch");
        }
        return validated;
      } catch (err) {
        lastErr = err;
      }
    }

    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    this.store.updateRecordExtraction(record.id, {
      processingStatus: "failed",
      errorMessage: msg,
    });
    throw lastErr;
  }
}
