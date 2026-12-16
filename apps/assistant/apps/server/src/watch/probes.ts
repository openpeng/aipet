/**
 * WatchJob 探针层（可插拔检查器）。
 *
 * CheckSpec 是声明式 JSON（存于 watch_jobs.check_json）。内核内置 `http` 探针；
 * 插件可通过 `registerProbe(kind, runner)` 注册新探针类型（Phase 2 宿主 API）。
 */
export type WatchCheckSpec =
  | { type: "http"; url: string; expectStatus?: number; bodyIncludes?: string }
  | { type: string; [key: string]: unknown };

export interface ProbeResult {
  ok: boolean;
  /** 明确失败（可提前终止），区别于"还在进行中"。 */
  failed?: boolean;
  detail?: string;
}

export type ProbeRunner = (check: WatchCheckSpec) => Promise<ProbeResult>;
export type ProbeHandler = (check: WatchCheckSpec) => Promise<ProbeResult>;

const handlers = new Map<string, ProbeHandler>();

export function registerProbe(kind: string, handler: ProbeHandler): () => void {
  handlers.set(kind, handler);
  return () => {
    if (handlers.get(kind) === handler) handlers.delete(kind);
  };
}

/** 当前可用的探针类型：内置 http + 插件已注册的类型。 */
export function hasProbeHandler(kind: string): boolean {
  return kind === "http" || handlers.has(kind);
}

/** 已注册的插件探针类型列表（诊断/校验用）。 */
export function registeredProbeKinds(): string[] {
  return Array.from(handlers.keys()).sort();
}

/** 组装探针执行器（fetch 可注入，便于测试）。 */
export function createProbeRunner(opts: { fetchFn?: typeof fetch } = {}): ProbeRunner {
  const fetchFn =
    opts.fetchFn ?? ((url: string, init?: RequestInit) => fetch(url, init));
  return async (check) => {
    if (check.type === "http") {
      const httpCheck = check as Extract<WatchCheckSpec, { type: "http" }>;
      try {
        const res = await fetchFn(httpCheck.url);
        const text = await res.text();
        if (httpCheck.expectStatus !== undefined && res.status !== httpCheck.expectStatus) {
          return { ok: false, detail: `HTTP ${res.status}（期望 ${httpCheck.expectStatus}）` };
        }
        if (httpCheck.bodyIncludes && !text.includes(httpCheck.bodyIncludes)) {
          return { ok: false, failed: true, detail: `响应体不包含「${httpCheck.bodyIncludes}」` };
        }
        return { ok: true, detail: `HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, detail: `请求失败: ${String(err)}` };
      }
    }
    const handler = handlers.get(check.type);
    if (!handler) {
      return { ok: false, detail: `未知探针类型: ${check.type}` };
    }
    try {
      return await handler(check);
    } catch (err) {
      return { ok: false, detail: `探针异常: ${String(err)}` };
    }
  };
}
