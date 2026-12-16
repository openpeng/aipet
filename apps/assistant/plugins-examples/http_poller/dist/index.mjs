/**
 * 示例插件 http_poller：演示定时任务 + 受控网络出口 ctx.fetch + 事件发射 + 路由。
 * 不依赖任何外部 npm 包；真实业务插件可在此基础上扩展。
 */
export function activate(ctx) {
  const url = String(ctx.config.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("config.url 必须是 http(s) 地址");
  }
  const interval = Math.max(1000, Number(ctx.config.intervalMs) || 60000);
  let last = { at: null, status: null, ok: null, error: null };

  async function poll() {
    try {
      const res = await ctx.fetch(url);
      await res.text().catch(() => "");
      last = { at: new Date().toISOString(), status: res.status, ok: res.ok, error: null };
      await ctx.events.emit({
        type: "plugin.http_poller.sample",
        payload: { url, status: res.status, ok: res.ok },
        summary: `HTTP ${res.status} ${url}`,
      });
    } catch (err) {
      last = {
        at: new Date().toISOString(),
        status: null,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  ctx.schedules.register("poll", { everyMs: interval }, poll);

  ctx.routes.register("GET", "/state", (c) => c.json({ last, interval }));
  ctx.routes.register("POST", "/poll", async (c) => {
    await poll();
    return c.json({ last });
  });

  ctx.ui.registerPanel({ id: "http-poller-state", title: "HTTP 轮询状态" });
  ctx.log("info", "http_poller 已激活", { interval });
}

export function deactivate() {}
