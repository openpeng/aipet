/**
 * Minimal YAML subset (no runtime dependency).
 *
 * Deliberately small: it supports exactly what the flow definition needs —
 * block mappings, block sequences, scalars (string / number / boolean /
 * null), comments and quoted strings. No anchors, no flow style, no
 * multi-line scalars, no tags.
 *
 * The emitter and the parser are a **pair**: whatever `toYaml` produces,
 * `parseYaml` can read back. Import additionally validates against the flow
 * schema, so an unknown field or a wrong type is rejected rather than
 * silently mis-read.
 */

export class YamlError extends Error {}

/* ------------------------------------------------------------------ */
/* Emitter                                                             */
/* ------------------------------------------------------------------ */

const PLAIN_SAFE = /^[A-Za-z0-9_一-鿿][A-Za-z0-9_\-.一-鿿 ]*$/;

function needsQuoting(value: string): boolean {
  if (value === "") return true;
  if (!PLAIN_SAFE.test(value)) return true;
  if (/^(true|false|null|yes|no|on|off)$/i.test(value)) return true;
  if (/^-?\d+(\.\d+)?$/.test(value)) return true;
  if (value !== value.trim()) return true;
  return false;
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  const text = String(value);
  return needsQuoting(text) ? quote(text) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

/** Serialize a plain JS value into the supported YAML subset. */
export function toYaml(value: unknown): string {
  const lines: string[] = [];
  writeValue(value, 0, lines, false);
  return lines.join("\n") + "\n";
}

function writeValue(
  value: unknown,
  indent: number,
  lines: string[],
  inline: boolean,
): void {
  const pad = "  ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) {
      if (inline) lines[lines.length - 1] += " []";
      else lines.push(`${pad}[]`);
      return;
    }
    for (const item of value) {
      if (isPlainObject(item) || Array.isArray(item)) {
        const nested: string[] = [];
        writeValue(item, indent + 1, nested, false);
        // Replace the first line's indentation with "- " for sequences.
        nested[0] = `${pad}- ${nested[0].trimStart()}`;
        lines.push(...nested);
      } else {
        lines.push(`${pad}- ${scalar(item)}`);
      }
    }
    return;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      if (inline) lines[lines.length - 1] += " {}";
      else lines.push(`${pad}{}`);
      return;
    }
    for (const [key, item] of entries) {
      const keyText = needsQuoting(key) ? quote(key) : key;
      if (isPlainObject(item) && Object.keys(item).length > 0) {
        lines.push(`${pad}${keyText}:`);
        writeValue(item, indent + 1, lines, false);
      } else if (Array.isArray(item) && item.length > 0) {
        lines.push(`${pad}${keyText}:`);
        writeValue(item, indent + 1, lines, false);
      } else if (isPlainObject(item)) {
        lines.push(`${pad}${keyText}: {}`);
      } else if (Array.isArray(item)) {
        lines.push(`${pad}${keyText}: []`);
      } else {
        lines.push(`${pad}${keyText}: ${scalar(item)}`);
      }
    }
    return;
  }

  if (inline) lines[lines.length - 1] += ` ${scalar(value)}`;
  else lines.push(`${pad}${scalar(value)}`);
}

/* ------------------------------------------------------------------ */
/* Parser                                                              */
/* ------------------------------------------------------------------ */

interface Line {
  indent: number;
  text: string;
}

/** Parse the supported YAML subset into plain JS values. */
export function parseYaml(text: string): unknown {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const withoutComment = stripComment(raw);
    if (withoutComment.trim() === "") continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trim() });
  }
  if (lines.length === 0) return null;

  const [value, next] = parseBlock(lines, 0, lines[0].indent);
  if (next < lines.length) {
    throw new YamlError(`第 ${next + 1} 行缩进结构无法解析`);
  }
  return value;
}

/** Remove a trailing `# comment`, ignoring `#` inside quotes. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
}

function parseBlock(
  lines: Line[],
  start: number,
  indent: number,
): [unknown, number] {
  if (start >= lines.length) return [null, start];
  if (lines[start].text.startsWith("- ") || lines[start].text === "-") {
    return parseSequence(lines, start, indent);
  }
  return parseMapping(lines, start, indent);
}

function parseSequence(
  lines: Line[],
  start: number,
  indent: number,
): [unknown[], number] {
  const items: unknown[] = [];
  let i = start;
  while (i < lines.length && lines[i].indent === indent) {
    const line = lines[i];
    if (!line.text.startsWith("-")) break;
    const rest = line.text === "-" ? "" : line.text.slice(2).trim();
    if (rest === "") {
      // Nested block under "-".
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [child, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
        items.push(child);
        i = next;
      } else {
        items.push(null);
        i += 1;
      }
      continue;
    }
    // "- key: value" starts an inline mapping inside the sequence item.
    const keyMatch = rest.match(/^([^:]+):(.*)$/);
    if (keyMatch && !rest.startsWith('"') && !rest.startsWith("'")) {
      const key = keyMatch[1].trim();
      const valueText = keyMatch[2].trim();
      const map: Record<string, unknown> = {};
      const childIndent = indent + 2;
      if (valueText === "") {
        if (i + 1 < lines.length && lines[i + 1].indent > indent) {
          const [child, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
          map[key] = child;
          i = next;
        } else {
          map[key] = null;
          i += 1;
        }
      } else {
        map[key] = parseScalar(valueText);
        i += 1;
      }
      // Remaining keys of this mapping item.
      while (i < lines.length && lines[i].indent === childIndent) {
        const [more, next] = parseMapping(lines, i, childIndent);
        if (isPlainObject(more)) Object.assign(map, more);
        i = next;
      }
      items.push(map);
      continue;
    }
    items.push(parseScalar(rest));
    i += 1;
  }
  return [items, i];
}

function parseMapping(
  lines: Line[],
  start: number,
  indent: number,
): [Record<string, unknown>, number] {
  const map: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length && lines[i].indent === indent) {
    const line = lines[i];
    if (line.text.startsWith("- ")) break;
    const match = line.text.match(/^([^:]+):(.*)$/);
    if (!match) {
      throw new YamlError(`第 ${i + 1} 行不是合法的键值对：${line.text}`);
    }
    const key = unquote(match[1].trim());
    const valueText = match[2].trim();
    if (valueText === "") {
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [child, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
        map[key] = child;
        i = next;
      } else {
        map[key] = null;
        i += 1;
      }
      continue;
    }
    map[key] = parseScalar(valueText);
    i += 1;
  }
  return [map, i];
}

function parseScalar(text: string): unknown {
  if (text === "{}") return {};
  if (text === "[]") return [];
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);
  return text;
}

function unquote(text: string): string {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}
