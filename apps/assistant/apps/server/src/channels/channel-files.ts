/**
 * 通道声明文件（Channel 插件体系 · Phase 2 通用配置化）
 *
 * 接一个 Webhook 源 = 在 channels.yaml 的 channels 列表加一项，无需写代码：
 *   - id / secret / mapping（text、chat、sender 的 dot-path）/ defaultScope
 *   - secret 用 ${ENV} 占位符，运行时从环境变量解析 —— 版本库文件不含密钥
 *
 * 复用 flow/yaml.ts 的零依赖解析器与 flow-files.ts 的占位符解析，
 * 不重复实现 YAML 与 env 展开逻辑。
 */
import fs from "node:fs";
import { parseYaml, toYaml } from "../flow/yaml.js";
import { resolveEnvPlaceholders } from "../flow/flow-files.js";

/** 声明文件里单个通道的原始条目（解析 + 校验后）。 */
export interface WebhookChannelFile {
  id: string;
  /** HMAC-SHA256 密钥；通常写作 ${ENV_NAME}，运行时解析。 */
  secret: string;
  /** 验签方式：hmac（默认，请求头）| body-secret（请求体 secret 字段）。 */
  verify?: "hmac" | "body-secret";
  /** 消息文本在请求 JSON 里的 dot-path。 */
  mappingText: string;
  /** 群/会话 id 的 dot-path（scope）。 */
  mappingChat?: string;
  /** 发送者 id 的 dot-path。 */
  mappingSender?: string;
  /** payload 无 chat 时的兜底 scope。 */
  defaultScope?: string;
}

export class ChannelsFileError extends Error {}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string") throw new ChannelsFileError(`${where} 必须是字符串`);
  return v.trim();
}

function optStr(v: unknown, where: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ChannelsFileError(`${where} 必须是字符串`);
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

/** 校验一个通道声明条目（向导表单 / YAML 条目共用同一套规则）。 */
export function validateChannelDeclaration(
  raw: unknown,
  where = "channel",
): WebhookChannelFile {
  if (!isPlainObject(raw)) throw new ChannelsFileError(`${where} 必须是对象`);
  const id = str(raw.id, `${where}.id`);
  if (!/^[a-z][a-z0-9_]*$/.test(id)) {
    throw new ChannelsFileError(
      `${where}.id 必须是小写字母/数字/下划线：${id}`,
    );
  }
  const secret = str(raw.secret, `${where}.secret`);
  if (secret.length === 0) {
    throw new ChannelsFileError(`${where}.secret 不能为空（可用 \${ENV} 占位符）`);
  }
  // R4：声明文件在版本库里，secret 只允许 ${ENV} 占位符——裸密钥绝不入库。
  if (!/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(secret)) {
    throw new ChannelsFileError(
      `${where}.secret 必须用 \${ENV} 占位符（密钥只进 .env，不入库）`,
    );
  }
  const mapping = raw.mapping;
  if (!isPlainObject(mapping)) {
    throw new ChannelsFileError(`${where}.mapping 必须是对象`);
  }
  const mappingText = str(mapping.text, `${where}.mapping.text`);
  if (mappingText.length === 0) {
    throw new ChannelsFileError(`${where}.mapping.text 不能为空`);
  }
  const verify = optStr(raw.verify, `${where}.verify`);
  if (verify !== undefined && verify !== "hmac" && verify !== "body-secret") {
    throw new ChannelsFileError(`${where}.verify 只能是 hmac 或 body-secret`);
  }
  return {
    id,
    secret,
    verify,
    mappingText,
    mappingChat: optStr(mapping.chat, `${where}.mapping.chat`),
    mappingSender: optStr(mapping.sender, `${where}.mapping.sender`),
    defaultScope: optStr(raw.defaultScope, `${where}.defaultScope`),
  };
}

/**
 * 解析通道声明 YAML。占位符此时不解析（保留 ${ENV} 原文），
 * 解析在注册时进行（loadChannelsFile）——与 flows.yaml 同一语义。
 */
export function parseChannelsYaml(text: string): WebhookChannelFile[] {
  const parsed = parseYaml(text);
  if (!isPlainObject(parsed)) {
    throw new ChannelsFileError("channels.yaml 顶层必须是对象");
  }
  if (parsed.version !== undefined && typeof parsed.version !== "number") {
    throw new ChannelsFileError("channels.yaml version 必须是数字");
  }
  if (parsed.channels === undefined || parsed.channels === null) {
    throw new ChannelsFileError("channels.yaml 缺少 channels 列表");
  }
  if (!Array.isArray(parsed.channels)) {
    throw new ChannelsFileError("channels.yaml channels 必须是列表");
  }
  const out: WebhookChannelFile[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of parsed.channels.entries()) {
    const entry = validateChannelDeclaration(raw, `channels[${i}]`);
    if (seen.has(entry.id)) {
      throw new ChannelsFileError(`channels[${i}].id 重复：${entry.id}`);
    }
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * 读取并解析通道声明文件；解析 ${ENV} 占位符（此时才读取环境变量）。
 * 文件不存在 -> []（未声明任何通用 Webhook 通道）；文件损坏 -> 抛错（调用方告警）。
 */
export function loadChannelsFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): WebhookChannelFile[] {
  let text: string | null = null;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  return resolveEnvPlaceholders(parseChannelsYaml(text), env);
}

/** 只读声明（保留 ${ENV} 占位符原文，不解析环境变量）——用于看板展示与写回。 */
export function readChannelsDeclarations(filePath: string): WebhookChannelFile[] {
  let text: string | null = null;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  return parseChannelsYaml(text);
}

/** 写回声明文件（入口为读回/向导条目，secret 保留 ${ENV} 占位符，绝不写解析值）。 */
const CHANNELS_FILE_HEADER = `# aibotnote 消息通道声明（Channel 插件体系）
# 接一个 Webhook 源 = 在 channels 列表加一项，无需改代码；secret 用 \${ENV} 占位符，密钥永不入库。
`;

export function writeChannelsFile(
  filePath: string,
  entries: WebhookChannelFile[],
): string {
  // 保留文件开头的手写注释（version 是可选的，不能锚定 version 行——
  // 以第一个非注释内容行为界）；无文件/无注释 -> 默认头。
  let header = CHANNELS_FILE_HEADER;
  try {
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    const idx = lines.findIndex((l) => {
      const x = l.trim();
      return x !== "" && !x.startsWith("#");
    });
    if (idx > 0) header = `${lines.slice(0, idx).join("\n").trimEnd()}\n`;
  } catch {
    // 文件不存在：首次生成，用默认头。
  }
  // 扁平条目 -> YAML 的嵌套 mapping 形状（与声明 schema 一致，可往返）。
  const rawEntries = entries.map((e) => ({
    id: e.id,
    secret: e.secret,
    ...(e.verify ? { verify: e.verify } : {}),
    mapping: {
      text: e.mappingText,
      ...(e.mappingChat ? { chat: e.mappingChat } : {}),
      ...(e.mappingSender ? { sender: e.mappingSender } : {}),
    },
    ...(e.defaultScope ? { defaultScope: e.defaultScope } : {}),
  }));
  const yaml = toYaml({ version: 1, channels: rawEntries });
  fs.writeFileSync(filePath, `${header}${yaml}`, "utf8");
  return yaml;
}
