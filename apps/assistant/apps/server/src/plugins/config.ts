import fs from "node:fs";
import path from "node:path";
import type {
  PluginConfigSchema,
  PluginManifest,
} from "@assistant/plugin-sdk";
import { PluginError } from "./errors.js";

function typeOfValue(v: unknown): string {
  if (Array.isArray(v)) return "array";
  if (v === null) return "null";
  return typeof v;
}

function checkPropType(prop: NonNullable<PluginConfigSchema["properties"]>[string], v: unknown): string | null {
  const t = typeOfValue(v);
  if (prop.type === "array") {
    if (!Array.isArray(v)) return `应为 array`;
    if (prop.items) {
      for (const item of v) {
        if (typeOfValue(item) !== prop.items.type) {
          return `数组元素应为 ${prop.items.type}`;
        }
      }
    }
    return null;
  }
  if (prop.type === "object") {
    return t === "object" || t === "array" ? null : "应为 object";
  }
  if (t !== prop.type) return `应为 ${prop.type}`;
  return null;
}

/**
 * 解析并校验插件配置：应用默认值、检查类型/枚举/最小最大、必填项。
 * 未在 schema 中声明的键会被保留（允许插件自定义扩展配置）。
 */
export function resolveConfig(
  schema: PluginConfigSchema | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const errors: string[] = [];
  const out: Record<string, unknown> = { ...input };
  if (!schema) return out;
  const props = schema.properties ?? {};
  for (const [key, prop] of Object.entries(props)) {
    let value = out[key];
    if (value === undefined && prop.default !== undefined) {
      value = prop.default;
      out[key] = value;
    }
    if (value === undefined || value === null) continue;
    const typeErr = checkPropType(prop, value);
    if (typeErr) {
      errors.push(`${key} ${typeErr}（当前 ${typeOfValue(value)}）`);
      continue;
    }
    if (prop.enum && !prop.enum.includes(value)) {
      errors.push(`${key} 必须是以下值之一：${prop.enum.map(String).join(" / ")}`);
    }
    if (prop.type === "number") {
      const n = value as number;
      if (!Number.isFinite(n)) errors.push(`${key} 必须是有限数字`);
      if (prop.minimum !== undefined && n < prop.minimum) errors.push(`${key} 不能小于 ${prop.minimum}`);
      if (prop.maximum !== undefined && n > prop.maximum) errors.push(`${key} 不能大于 ${prop.maximum}`);
    }
    if (prop.type === "string" && typeof value === "string" && value.length > 4000) {
      errors.push(`${key} 过长（>4000 字符）`);
    }
  }
  for (const key of schema.required ?? []) {
    const v = out[key];
    if (v === undefined || v === null || v === "") {
      errors.push(`${key} 为必填项`);
    }
  }
  if (errors.length > 0) {
    throw new PluginError(`配置校验失败：${errors.join("；")}`);
  }
  return out;
}

export function readJsonObject(file: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // missing or invalid -> empty
  }
  return {};
}

export function readStringRecord(file: string): Record<string, string> {
  const obj = readJsonObject(file);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function writeJsonPrivate(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort (Windows)
  }
}

/** 校验并合并密钥更新：只接受 manifest 声明的 key；null/"" 表示删除。 */
export function applySecretPatch(
  manifest: PluginManifest,
  current: Record<string, string>,
  patch: Record<string, unknown>,
): Record<string, string> {
  const declared = new Set((manifest.secrets ?? []).map((s) => s.key));
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!declared.has(key)) {
      throw new PluginError(`插件 ${manifest.id} 未声明密钥：${key}`);
    }
    if (value === null || value === "") {
      delete next[key];
      continue;
    }
    if (typeof value !== "string") {
      throw new PluginError(`密钥 ${key} 必须是字符串`);
    }
    if (value.length > 8000 || /[\r\n]/.test(value)) {
      throw new PluginError(`密钥 ${key} 格式非法`);
    }
    next[key] = value;
  }
  return next;
}
