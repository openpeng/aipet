import type { Hono } from "hono";
import type { PluginHost } from "./host.js";
import { PluginError } from "./errors.js";

const MAX_BASE64_LENGTH = Math.ceil((20 * 1024 * 1024 * 4) / 3) + 16;

function fail(c: any, err: unknown) {
  const status = err instanceof PluginError ? err.status : 500;
  return c.json(
    { error: err instanceof Error ? err.message : String(err) },
    status,
  );
}

/**
 * 插件管理 API + 插件自定义路由分发（挂载在 /api/plugins 下）。
 *
 * 管理端点（保留）：
 *   GET    /api/plugins                     已安装/可安装插件列表与状态
 *   GET    /api/plugins/catalog             内置示例插件目录
 *   POST   /api/plugins/install             安装 .aibotplugin（JSON dataBase64 或 raw zip）
 *   POST   /api/plugins/catalog/:id/install 从内置目录安装
 *   POST   /api/plugins/:id/enable|disable|reload
 *   PUT    /api/plugins/:id/config          { config?, secrets? }
 *   DELETE /api/plugins/:id?deleteData=1    卸载（可选同时删插件数据）
 *   GET    /api/plugins/:id/logs?tail=200
 *
 * 插件自定义路由（ctx.routes.register）：
 *   <METHOD> /api/plugins/<id>/<registered-path>
 */
export function mountPluginApi(app: Hono, host: PluginHost): void {
  app.get("/api/plugins", (c) => c.json({ items: host.list() }));
  app.get("/api/plugins/catalog", (c) => c.json({ items: host.catalog() }));

  app.post("/api/plugins/install", async (c) => {
    try {
      const contentType = c.req.header("content-type") ?? "";
      let filename = c.req.query("filename") ?? "plugin.aibotplugin";
      let bytes: Uint8Array;
      if (contentType.includes("application/json")) {
        const body = (await c.req.json().catch(() => null)) as
          | { dataBase64?: unknown; filename?: unknown }
          | null;
        const b64 = typeof body?.dataBase64 === "string" ? body.dataBase64.trim() : "";
        if (!b64) return c.json({ error: "缺少 dataBase64" }, 400);
        if (b64.length > MAX_BASE64_LENGTH) {
          return c.json({ error: "插件包过大（>20MB）" }, 400);
        }
        if (typeof body?.filename === "string" && body.filename.trim()) {
          filename = body.filename.trim();
        }
        bytes = new Uint8Array(Buffer.from(b64, "base64"));
      } else {
        bytes = new Uint8Array(await c.req.arrayBuffer());
      }
      const item = await host.installFromBuffer(filename, bytes);
      return c.json({ item }, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/plugins/catalog/:id/install", async (c) => {
    try {
      const item = await host.installFromCatalog(c.req.param("id"));
      return c.json({ item }, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/plugins/:id/enable", async (c) => {
    try {
      const item = await host.enable(c.req.param("id"));
      return c.json({ item });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/plugins/:id/disable", async (c) => {
    try {
      const item = await host.disable(c.req.param("id"));
      return c.json({ item });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post("/api/plugins/:id/reload", async (c) => {
    try {
      const item = await host.reload(c.req.param("id"));
      return c.json({ item });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put("/api/plugins/:id/config", async (c) => {
    try {
      const body = (await c.req.json().catch(() => null)) as
        | { config?: Record<string, unknown>; secrets?: Record<string, unknown> }
        | null;
      if (!body || typeof body !== "object") {
        return c.json({ error: "请求体必须是对象" }, 400);
      }
      const item = await host.updateConfig(c.req.param("id"), {
        config: body.config,
        secrets: body.secrets,
      });
      return c.json({ item });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete("/api/plugins/:id", async (c) => {
    try {
      const deleteData = ["1", "true", "yes"].includes(
        (c.req.query("deleteData") ?? "").toLowerCase(),
      );
      const result = await host.uninstall(c.req.param("id"), deleteData);
      return c.json(result);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/plugins/:id/logs", (c) => {
    try {
      const id = c.req.param("id");
      const tail = Number(c.req.query("tail") ?? "200") || 200;
      return c.json({ id, logs: host.logs(id, tail) });
    } catch (err) {
      return fail(c, err);
    }
  });

  // 插件自定义路由分发（保留段不允许被插件占用）
  const RESERVED = new Set(["enable", "disable", "reload", "config", "logs"]);
  const dispatch = async (c: any) => {
    try {
      const pluginId = String(c.req.param("pluginId") ?? "");
      const fullPath = String(c.req.path ?? "");
      const prefix = `/api/plugins/${pluginId}`;
      const sub = (fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : "") || "/";
      const firstSegment = sub.replace(/^\/+/, "").split("/")[0] ?? "";
      if (RESERVED.has(firstSegment)) {
        return c.json({ error: "not found" }, 404);
      }
      const res = await host.dispatchRoute(pluginId, c.req.method, sub, c);
      return res as Response;
    } catch (err) {
      return fail(c, err);
    }
  };
  app.all("/api/plugins/:pluginId", dispatch);
  app.all("/api/plugins/:pluginId/*", dispatch);
}
