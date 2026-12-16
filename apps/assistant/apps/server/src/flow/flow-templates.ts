import fs from "node:fs";
import path from "node:path";
import type {
  FlowItem,
  FlowTemplate,
  FlowTemplateVariable,
} from "@aibotnote/shared";
import { parseYaml } from "./yaml.js";
import { validateFlow, type FlowFile } from "./flow-files.js";

export class FlowTemplateError extends Error {}

/**
 * Load every flow template from a directory.
 *
 * Templates are YAML files named `<id>.yaml`; a broken template is skipped
 * with a warning rather than breaking the whole library.
 */
export function loadFlowTemplates(dir: string): FlowTemplate[] {
  if (!fs.existsSync(dir)) return [];
  const out: FlowTemplate[] = [];
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
    const full = path.join(dir, file);
    try {
      const parsed = parseYaml(fs.readFileSync(full, "utf8")) as unknown;
      out.push(validateTemplate(parsed, file));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[flow-templates] skipping ${file}: ${msg}`);
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateTemplate(raw: unknown, where = "template"): FlowTemplate {
  if (!isPlainObject(raw)) throw new FlowTemplateError(`${where} 必须是对象`);

  const id = String(raw.id ?? "").trim();
  if (!id) throw new FlowTemplateError(`${where}.id 不能为空`);
  const name = String(raw.name ?? "").trim();
  if (!name) throw new FlowTemplateError(`${where}.name 不能为空`);

  const variables: FlowTemplateVariable[] = Array.isArray(raw.variables)
    ? raw.variables.map((v, i) => {
        if (!isPlainObject(v)) {
          throw new FlowTemplateError(`${where}.variables[${i}] 必须是对象`);
        }
        const key = String(v.key ?? "").trim();
        if (!key) {
          throw new FlowTemplateError(`${where}.variables[${i}].key 不能为空`);
        }
        const type = v.type === "list" ? "list" : "string";
        return {
          key,
          label: String(v.label ?? key),
          type,
          default: v.default as string | string[] | undefined,
        };
      })
    : [];

  if (!isPlainObject(raw.flow)) {
    throw new FlowTemplateError(`${where}.flow 必须是对象`);
  }
  // Reuse the flow schema validation so a template can never carry a broken flow.
  const flow = validateFlow(raw.flow, `${where}.flow`) as FlowItem;

  return {
    id,
    name,
    description: String(raw.description ?? ""),
    category: String(raw.category ?? "通用"),
    variables,
    flow,
  };
}

/**
 * Substitute `{{var.key}}` placeholders inside a template's flow.
 *
 * - A value that is EXACTLY one placeholder is replaced by the typed value
 *   (so a "list" variable can fill a whole array field).
 * - Otherwise the placeholder is replaced textually inside the string.
 */
export function applyTemplateVariables(
  template: FlowTemplate,
  values: Record<string, unknown>,
): FlowFile {
  const resolved: Record<string, unknown> = {};
  for (const variable of template.variables) {
    const raw = values[variable.key];
    // Only fall back to the default when the user did not provide the value
    // at all. An explicit empty string means "not restricted".
    if (raw === undefined || raw === null) {
      resolved[variable.key] = variable.default;
      continue;
    }
    // A "list" variable arrives from the UI as comma separated text.
    if (variable.type === "list") {
      const items = Array.isArray(raw)
        ? raw.map((v) => String(v).trim()).filter(Boolean)
        : String(raw)
            .split(/[,，]/)
            .map((v) => v.trim())
            .filter(Boolean);
      resolved[variable.key] = items;
      continue;
    }
    resolved[variable.key] = raw;
  }
  const substituted = substitute(template.flow as unknown, resolved);
  return validateFlow(substituted, template.id);
}

function substitute(
  value: unknown,
  vars: Record<string, unknown>,
): unknown {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*var\.([A-Za-z0-9_]+)\s*\}\}$/);
    if (whole) {
      const replacement = vars[whole[1]];
      return replacement === undefined ? value : replacement;
    }
    return value.replace(
      /\{\{\s*var\.([A-Za-z0-9_]+)\s*\}\}/g,
      (m, key) => {
        const replacement = vars[key];
        if (replacement === undefined || replacement === null) return m;
        return Array.isArray(replacement) ? replacement.join(",") : String(replacement);
      },
    );
  }
  if (Array.isArray(value)) {
    return value.map((v) => substitute(v, vars));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substitute(v, vars);
    }
    return out;
  }
  return value;
}
