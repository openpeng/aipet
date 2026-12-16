/**
 * L2 condition layer.
 *
 * A deliberately tiny, declarative expression language:
 *   - 5 operators only: eq / in / contains / regex / exists
 *   - no scripts, no functions, no arbitrary expressions
 *
 * It is shared by the L0 zero-token rule engine and by flow triggers,
 * so both evaluate rules the exact same way.
 */

export type ConditionOperator =
  | "eq"
  | "in"
  | "contains"
  | "regex"
  | "exists";

export interface Condition {
  /** Field path, e.g. "source" / "content" / "payload.branch". */
  field?: string;
  op?: ConditionOperator;
  value?: unknown;
  /** All children must match. */
  all?: Condition[];
  /** At least one child must match. */
  any?: Condition[];
  /** The child must NOT match (negation without adding an operator). */
  not?: Condition;
}

export interface ConditionContext {
  source: string;
  type: string;
  content: string;
  occurredAt: string;
  payload: Record<string, unknown>;
  summary?: string;
  origin?: string;
  /** Output accumulated by previous steps (reachable as "output.<key>"). */
  output?: Record<string, unknown>;
}

/** Fields readable directly on the context; everything else lives in payload. */
const TOP_LEVEL_FIELDS = new Set([
  "source",
  "type",
  "content",
  "occurredAt",
  "summary",
  "origin",
  "dedupeKey",
]);

export class ConditionEvaluator {
  evaluate(
    condition: Condition | null | undefined,
    ctx: ConditionContext,
  ): boolean {
    if (!condition) return true;
    if (Array.isArray(condition.all)) {
      return condition.all.every((c) => this.evaluate(c, ctx));
    }
    if (Array.isArray(condition.any)) {
      return condition.any.some((c) => this.evaluate(c, ctx));
    }
    if (condition.not) {
      return !this.evaluate(condition.not, ctx);
    }
    return this.evaluateLeaf(condition, ctx);
  }

  private evaluateLeaf(condition: Condition, ctx: ConditionContext): boolean {
    const op = condition.op ?? "eq";
    const field = condition.field ?? "content";
    const actual = readField(ctx, field);

    switch (op) {
      case "exists":
        return actual !== undefined && actual !== null;
      case "eq":
        // `eq null` matches a missing / null field (used by conditional steps).
        if (condition.value === null) {
          return actual === undefined || actual === null;
        }
        return (
          actual !== undefined &&
          actual !== null &&
          actual === condition.value
        );
      case "in":
        return (
          Array.isArray(condition.value) &&
          actual !== undefined &&
          actual !== null &&
          condition.value.includes(actual)
        );
      case "contains":
        return containsValue(actual, condition.value);
      case "regex":
        return regexMatch(actual, condition.value);
      default:
        return false;
    }
  }
}

/**
 * Read a field from the context.
 *
 * Addressing rules (same as the `{{path}}` template syntax, so a condition
 * and a param can use the same path):
 *   - "source" / "content" / "occurredAt" / ... -> top level
 *   - "event.<path>"                            -> from the context itself
 *   - "output.<key>"                            -> previous step outputs
 *   - "payload.<key>" or "<key>"                -> from the event payload
 */
export function readField(ctx: ConditionContext, field: string): unknown {
  if (TOP_LEVEL_FIELDS.has(field)) {
    return (ctx as unknown as Record<string, unknown>)[field];
  }
  if (field.startsWith("output.")) {
    return readPath(ctx.output ?? {}, field.slice("output.".length));
  }
  if (field.startsWith("event.")) {
    return readPath(ctx, field.slice("event.".length));
  }
  const path = field.startsWith("payload.")
    ? field.slice("payload.".length)
    : field;
  return readPath(ctx.payload, path);
}

/** Walk a dotted path inside an object. */
export function readPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object"
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Substring match, case-insensitive.
 * Blank needles never match (keeps the legacy "empty keyword never fires").
 */
function containsValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== "string") return false;
  const needles = Array.isArray(expected) ? expected : [expected];
  const lower = actual.toLowerCase();
  for (const needle of needles) {
    if (typeof needle !== "string") continue;
    const trimmed = needle.trim().toLowerCase();
    if (trimmed.length === 0) continue;
    if (lower.includes(trimmed)) return true;
  }
  return false;
}

/**
 * Regex match, case-insensitive. Invalid patterns never match (no throw),
 * and the pattern is NOT trimmed (matches the legacy L0 behaviour).
 */
function regexMatch(actual: unknown, pattern: unknown): boolean {
  if (typeof actual !== "string" || typeof pattern !== "string") return false;
  try {
    return new RegExp(pattern, "i").test(actual);
  } catch {
    return false;
  }
}
