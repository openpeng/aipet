/**
 * Channel 契约 —— aibotnote 的外部消息接入层。
 *
 * Channel 与 Connector 的分工：
 *   - Connector 是「读/写外部系统」的适配器（由插件提供）
 *   - Channel 是「消息通道」——接收外部消息进入笔记本（入站），
 *     以及把提醒/回复推回渠道（出站）。事件流复用 EventBus。
 *
 * 接一个新的外部消息系统 = 写一个 Channel 实现（或填 YAML 声明，见 WebhookChannel）。
 */

/** 入站消息在归一化后的统一形状（与 NormalizedEvent 兼容，可走 EventBus）。 */
export interface ChannelMessage {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  /** 归一化聚类键（数字/ID 归一化），模板库按它合并同一类消息。 */
  signature?: string;
  /** 作用范围（群 id / 会话 id），被 FlowGuard.scopeAllow 强制比对。 */
  scope?: string;
  /** 入站消息原文摘要（落 records 用）。 */
  summary: string;
  [key: string]: unknown;
}

export interface ChannelStatus {
  configured: boolean;
  state:
    | "disabled"
    | "starting"
    | "running"
    | "error"
    | "connecting"
    | "connected"
    | "authenticated"
    | "disconnected"
    | "reconnecting";
  lastError: string | null;
  receivedCount: number;
  lastMessageAt: string | null;
}

export interface Channel {
  readonly id: string;
  readonly direction: "in" | "out" | "both";
  isConfigured(): boolean;
  getStatus(): ChannelStatus;
  start(): void;
  stop(): void;
  /**
   * 出站：把内容推回渠道。
   * 返回 true = 确认送达；false/undefined = 未送达或无法确认。
   * 返回值只用于"要不要再弹系统 toast"的判断，失败仍应自行吞掉不抛错。
   */
  send?(target: string, content: string): Promise<boolean | void>;
  /**
   * 该通道送达后，用户已经在桌面上看到这条提醒了，不必再弹系统 toast
   * （否则开着 Windows 通知监听的桌宠会把它捕获成第二个气泡）。
   * 仅出站通道有意义；缺省 false。
   */
  readonly replacesSystemToast?: boolean;
  /** 入站接收（长连接/轮询通道实现各自调用，把消息交给 EventBus）。 */
  emitMessage?(message: ChannelMessage): Promise<void>;
}

/** 通道注册表：统一管理所有外部消息通道。 */
export class ChannelRegistry {
  private readonly channels = new Map<string, Channel>();

  register(channel: Channel): void {
    if (!/^[a-z][a-z0-9_]*$/.test(channel.id)) {
      throw new Error(
        `Channel id 必须是小写字母/数字/下划线：${channel.id}`,
      );
    }
    if (this.channels.has(channel.id)) {
      // 禁止静默覆盖：已注册的非 webhook 通道不能被声明条目顶掉。
      throw new Error(`Channel id 已存在：${channel.id}`);
    }
    this.channels.set(channel.id, channel);
  }

  /** 移除一个通道（仅用于声明条目替换）。返回是否命中。 */
  unregister(id: string): boolean {
    return this.channels.delete(id);
  }

  get(id: string): Channel | undefined {
    return this.channels.get(id);
  }

  list(): Channel[] {
    return Array.from(this.channels.values());
  }

  listStatus(): Record<string, ChannelStatus> {
    const out: Record<string, ChannelStatus> = {};
    for (const channel of this.channels.values()) {
      out[channel.id] = channel.getStatus();
    }
    return out;
  }

  /** 启动所有已配置的通道。 */
  startAll(): void {
    for (const channel of this.channels.values()) {
      if (channel.isConfigured()) channel.start();
    }
  }

  /** 停止所有通道。 */
  stopAll(): void {
    for (const channel of this.channels.values()) {
      channel.stop();
    }
  }
}
