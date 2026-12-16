/**
 * 桌宠事件环 —— 出站通道写、桌宠窗口按游标读。
 *
 * 为什么用"事件环 + 游标"而不是 SSE：
 *   桌宠窗口会随 uTools 重启、插件退出重开而重建，游标读天然补齐期间积压的消息；
 *   SSE 还得自己写重连补齐与心跳。个人本地工具，1~2 秒轮询足够，代码少一半。
 *
 * 环有长度上限：宠物关了一整天，重开时只看到最近几条，不会一次性弹 200 个气泡。
 */
export type PetEventKind = "reminder" | "info" | "error";

export interface PetEvent {
  /** 自增游标，客户端拿它做 since。 */
  id: number;
  kind: PetEventKind;
  title: string;
  body: string;
  at: string;
}

export class PetEventBuffer {
  private seq = 0;
  private readonly items: PetEvent[] = [];

  constructor(private readonly limit = 30) {}

  push(kind: PetEventKind, title: string, body: string): PetEvent {
    const event: PetEvent = {
      id: ++this.seq,
      kind,
      title: title.trim(),
      body: body.trim(),
      at: new Date().toISOString(),
    };
    this.items.push(event);
    if (this.items.length > this.limit) {
      this.items.splice(0, this.items.length - this.limit);
    }
    return event;
  }

  /** 返回游标之后仍在环里的事件；游标过旧时只给环里留存的那些。 */
  since(cursor: number): { cursor: number; events: PetEvent[] } {
    const from = Number.isFinite(cursor) ? cursor : 0;
    return {
      cursor: this.seq,
      events: this.items.filter((event) => event.id > from),
    };
  }

  get lastId(): number {
    return this.seq;
  }
}
