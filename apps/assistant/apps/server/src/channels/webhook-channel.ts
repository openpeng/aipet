import crypto from "node:crypto";
import type { EventBus } from "../events/event-bus.js";
import type {
  Channel,
  ChannelMessage,
  ChannelStatus,
} from "./types.js";

/** 归一化消息签名：数字/哈希折叠、空白压缩（用于通道内聚类）。 */
function normalizeMessageSignature(text: string): string {
  return text
    .replace(/[0-9a-f]{8,}/gi, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/**
 * Generic webhook channel.
 *
 * Lets ANY system that can POST JSON reach the notebook:
 *   POST /api/channels/<id>   (HMAC-signed if a secret is configured)
 *
 * Field mapping is declarative (dot paths into the incoming payload):
 *   text:   ".message.text"        -> message content
 *   sender: ".sender.id"           -> who sent it
 *   chat:   ".chat.id"             -> scope (group / conversation id)
 *
 * No code is required to connect a new webhook source.
 */
export interface WebhookChannelConfig {
  /** HMAC-SHA256 签名密钥。空 = 不校验签名；路由仍要求通道已配置
   * （isConfigured），故仅适合受信任来源/本地演示，不能当公开入口。 */
  secret?: string;
  /**
   * 验签方式：
   *   "hmac"（默认）     请求头 x-signature / x-hub-signature-256 携带 HMAC-SHA256
   *   "body-secret"     请求体里带 `secret` 字段（部分平台的 Webhook 模式）
   */
  verify?: "hmac" | "body-secret";
  /** Dot-path mapping from the incoming JSON to text/sender/chat. */
  mapping?: {
    text: string;
    sender?: string;
    chat?: string;
  };
  /** Default scope when the payload has no chat id. */
  defaultScope?: string;
}

const DEFAULT_MAPPING = { text: "message" };

export class WebhookChannel implements Channel {
  readonly direction = "in" as const;
  /** 验签方式（声明时决定，路由按它分支）。 */
  readonly verifyMode: "hmac" | "body-secret";
  private state: ChannelStatus["state"] = "disabled";
  private lastError: string | null = null;
  private receivedCount = 0;
  private lastMessageAt: string | null = null;

  constructor(
    readonly id: string,
    private readonly config: WebhookChannelConfig,
    private readonly eventBus: EventBus,
  ) {
    this.verifyMode = config.verify === "body-secret" ? "body-secret" : "hmac";
  }

  isConfigured(): boolean {
    // 必须有一个非空 secret：mapping 只负责归一化字段，不能单独让通道
    // 变成"已配置"——否则 ${ENV} 密钥未解析的通道会绕过签名校验
    // 成为匿名入站口（路由对未配置通道一律 403）。
    return Boolean(this.config.secret);
  }

  getStatus(): ChannelStatus {
    return {
      configured: this.isConfigured(),
      state: this.state,
      lastError: this.lastError,
      receivedCount: this.receivedCount,
      lastMessageAt: this.lastMessageAt,
    };
  }

  start(): void {
    this.state = "running";
  }

  stop(): void {
    this.state = "disabled";
  }

  /** Verify the HMAC-SHA256 signature of a webhook request body. */
  verifySignature(body: string, signatureHeader: string | null): boolean {
    const secret = this.config.secret;
    if (!secret) return true;
    if (!signatureHeader) return false;
    const provided = signatureHeader.replace(/^sha256=/, "").trim();
    // Malformed signatures must be rejected, not crash with an odd-length buffer.
    if (!/^[0-9a-f]{64}$/i.test(provided)) return false;
    const expected = crypto
      .createHmac("sha256", secret)
      .update(body)
      .digest("hex");
    return crypto.timingSafeEqual(
      Buffer.from(expected, "hex"),
      Buffer.from(provided, "hex"),
    );
  }

  /**
   * Body-secret 校验：请求体里的 `secret`
   * 字段必须与配置的密钥相等。timing-safe 比较前先比长度（不等长直接
   * 拒绝，不能抛 RangeError 变 500）。
   */
  verifyBodySecret(payload: unknown): boolean {
    const secret = this.config.secret;
    if (!secret) return false;
    if (!payload || typeof payload !== "object") return false;
    const body = payload as Record<string, unknown>;
    if (typeof body.secret !== "string" || body.secret.length === 0) return false;
    if (body.secret.length !== secret.length) return false;
    return crypto.timingSafeEqual(
      Buffer.from(secret),
      Buffer.from(body.secret),
    );
  }

  /**
   * Handle an incoming webhook payload: normalize to a ChannelMessage
   * and publish it on the EventBus (so flows / templates react to it).
   */
  async handle(payload: unknown): Promise<ChannelMessage | null> {
    if (!payload || typeof payload !== "object") return null;
    const raw = payload as Record<string, unknown>;

    // body-secret 模式下请求体携带共享密钥，绝不能随事件落库
    // （R4：密钥永不入库）——发给 EventBus 的 raw 里脱敏。
    const sanitizedRaw =
      this.verifyMode === "body-secret" && "secret" in raw
        ? { ...raw, secret: "[redacted]" }
        : raw;

    const text = readPath(raw, this.config.mapping?.text ?? DEFAULT_MAPPING.text);
    if (typeof text !== "string" || text.trim().length === 0) {
      return null;
    }

    const scope =
      readPath(raw, this.config.mapping?.chat ?? "") ??
      this.config.defaultScope ??
      "webhook";
    const sender =
      readPath(raw, this.config.mapping?.sender ?? "") ??
      null;

    const message: ChannelMessage = {
      // source derives from the channel id so flows can tell sources apart
      // ("github_webhook" vs "feishu_webhook" vs ...).
      type: `${this.id}.message`,
      source: this.id,
      payload: {
        text: text.trim(),
        signature: normalizeMessageSignature(text),
        scope: String(scope),
        sender: sender === null ? null : String(sender),
        raw: sanitizedRaw,
      },
      signature: normalizeMessageSignature(text),
      scope: String(scope),
      summary: text.trim().slice(0, 120),
    };

    this.receivedCount += 1;
    this.lastMessageAt = new Date().toISOString();
    await this.eventBus.emit({
      type: message.type,
      source: message.source,
      payload: message.payload,
      summary: message.summary,
    });
    return message;
  }
}

/** Read a dot-path value from an object ("a.b.c"). */
function readPath(
  obj: Record<string, unknown>,
  path: string,
): unknown {
  if (!path) return undefined;
  let current: unknown = obj;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
