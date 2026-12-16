import type { FocusItem, FocusRuleConfig, RecordItem } from "@aibotnote/shared";
import type { Store } from "../db/repositories.js";
import {
  ConditionEvaluator,
  type Condition,
  type ConditionContext,
} from "../flow/condition.js";

export interface L0RuleOutcome {
  matchedFocusIds: string[];
  skipLlm: boolean;
}

const evaluator = new ConditionEvaluator();

function getRuleConfig(focus: FocusItem): FocusRuleConfig | null {
  const raw = focus.config?.rules;
  if (!raw || typeof raw !== "object") return null;
  const r = raw as FocusRuleConfig;
  const hasSource = Array.isArray(r.sources) && r.sources.length > 0;
  const hasKeywords = Array.isArray(r.keywords) && r.keywords.length > 0;
  const hasRegex = typeof r.regex === "string" && r.regex.trim().length > 0;
  if (!hasSource && !hasKeywords && !hasRegex) return null;
  return r;
}

/**
 * Translate a legacy focus rule into the shared Condition DSL.
 *
 * IMPORTANT — the legacy semantics are:
 *   - `sources` is a mandatory AND filter
 *   - `keywords` and `regex` are OR-ed together (keyword hit wins;
 *     regex is only tried when no keyword matched)
 *   - when neither is configured, a matching source is enough
 *
 * The translation below preserves that exactly. Getting this wrong would
 * silently change which focuses match which messages.
 */
export function ruleToCondition(rule: FocusRuleConfig): Condition | null {
  const parts: Condition[] = [];

  if (rule.sources && rule.sources.length > 0) {
    parts.push({ field: "source", op: "in", value: rule.sources });
  }

  const contentParts: Condition[] = [];
  if (rule.keywords && rule.keywords.length > 0) {
    // Blank keywords never match; the evaluator ignores them.
    contentParts.push({ field: "content", op: "contains", value: rule.keywords });
  }
  if (typeof rule.regex === "string" && rule.regex.trim().length > 0) {
    contentParts.push({ field: "content", op: "regex", value: rule.regex });
  }
  if (contentParts.length === 2) {
    // keywords OR regex
    parts.push({ any: contentParts });
  } else if (contentParts.length === 1) {
    parts.push(contentParts[0]);
  }

  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : { all: parts };
}

export function matchesRule(record: RecordItem, rule: FocusRuleConfig): boolean {
  const condition = ruleToCondition(rule);
  if (!condition) return false;
  const ctx: ConditionContext = {
    source: record.source,
    type: record.recordType,
    content: record.content,
    occurredAt: record.occurredAt,
    payload: {},
  };
  return evaluator.evaluate(condition, ctx);
}

/**
 * L0 zero-token rule engine.
 * Evaluates deterministic rules (source / keywords / regex / metric counter)
 * before invoking any LLM.
 */
export function runL0Rules(store: Store, record: RecordItem): L0RuleOutcome {
  const activeFocuses = store.listFocuses({
    status: "active",
    includeDetails: false,
  });

  const matchedFocusIds: string[] = [];
  let allMatchedSkipLlm = true;

  for (const focus of activeFocuses) {
    const rule = getRuleConfig(focus);
    if (!rule) continue;
    if (!matchesRule(record, rule)) continue;

    matchedFocusIds.push(focus.id);
    const shouldIncrement =
      rule.incrementMetric === true || focus.focusType === "metric";
    const nextCount = shouldIncrement ? (focus.metricValue ?? 0) + 1 : undefined;
    const summaryText =
      record.content.length > 60
        ? `${record.content.slice(0, 60)}...`
        : record.content;

    store.applyFocusEvent({
      focusId: focus.id,
      recordId: record.id,
      eventSummary: shouldIncrement
        ? `L0 规则命中（累计 ${nextCount} 次）：${summaryText}`
        : `L0 规则命中：${summaryText}`,
      newSummary: shouldIncrement
        ? `累计命中 ${nextCount} 次 · 最新：${summaryText}`
        : summaryText,
      metricDelta: shouldIncrement ? 1 : undefined,
    });

    if (!rule.skipLlm) {
      allMatchedSkipLlm = false;
    }
  }

  const skipLlm = matchedFocusIds.length > 0 && allMatchedSkipLlm;
  if (skipLlm) {
    store.updateRecordExtraction(record.id, {
      summary:
        record.content.length > 60
          ? `${record.content.slice(0, 60)}...`
          : record.content,
      tags: ["L0规则命中"],
      recordType: "event",
      processingStatus: "processed",
      errorMessage: null,
    });
  }

  return { matchedFocusIds, skipLlm };
}
