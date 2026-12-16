/**
 * 示例插件 hello：最小宿主契约参考实现（无外部依赖、无公司内容）。
 * 宿主加载时调用 activate(ctx)；禁用/卸载时宿主负责调用 deactivate 并释放所有注册项。
 */
export function activate(ctx) {
  let hits = 0;
  const greeting = String(ctx.config.greeting ?? "你好，小金！");

  ctx.actions.register("hello.greet", async (params) => {
    hits += 1;
    return {
      ok: true,
      output: {
        message: `${greeting} ${String(params.name ?? "朋友")}`,
        hits,
        hasToken: Boolean(ctx.secrets.get("HELLO_TOKEN")),
        recordCount: ctx.store.listRecords({ limit: 1 }).length,
      },
    };
  });

  ctx.routes.register("GET", "/hello", (c) =>
    c.json({ ok: true, message: greeting, hits }),
  );
  ctx.routes.register("GET", "/stats", (c) => c.json({ hits }));

  ctx.events.on("plugin.hello.ping", (event) => {
    hits += 1;
    ctx.log("info", "收到 ping", event.payload);
  });

  ctx.schedules.register("heartbeat", { everyMs: 60000 }, () => {
    ctx.log("info", "heartbeat");
  });

  ctx.ui.registerPanel({ id: "hello-panel", title: "Hello 示例面板" });

  void ctx.events
    .emit({ type: "plugin.hello.ready", payload: { greeting } })
    .catch(() => {});
  ctx.log("info", "hello 插件已激活", { greeting });
}

export function deactivate() {
  // 宿主会自动释放通过 ctx 注册的所有资源；这里只放插件自身的清理逻辑。
}
