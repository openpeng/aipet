import { Hono } from "hono";
import type { ExtensionLayer } from "../extensions.js";
import type { Store } from "../db/repositories.js";
import {
  exportFlowsYaml,
  FlowImportError,
  importFlows,
  parseFlowsYaml,
  readFlowsFile,
  syncFlowsFile,
  writeFlowsFile,
} from "../flow/flow-files.js";
import {
  applyTemplateVariables,
  FlowTemplateError,
  loadFlowTemplates,
} from "../flow/flow-templates.js";
import type { FlowTemplate } from "@aibotnote/shared";
import type { PluginHost } from "../plugins/host.js";

export interface ExtensionApiOptions {
  store: Store;
  extension: ExtensionLayer;
  /** Version-controlled YAML file holding the flow definitions. */
  flowsFile?: string;
  /** Directory holding the reusable flow templates. */
  flowTemplatesDir?: string;
  /** 插件宿主：启用中插件注册的流程模板与目录模板合并展示/套用。 */
  pluginHost?: PluginHost;
}

/**
 * Extension-layer HTTP API.
 *
 * Kept in its own file so `app.ts` only has to mount it once.
 */
export function createExtensionApi(opts: ExtensionApiOptions): Hono {
  const api = new Hono();
  const { store, extension } = opts;

  // ---------- Actions ----------

  api.get("/actions", (c) => {
    const registry = extension.actionRegistry;
    return c.json({
      items: registry
        ? registry.list().map((actionType) => ({
            actionType,
            provider: actionType.split(".")[0],
          }))
        : [],
      autoApproveProviders: registry
        ? Array.from(
            (registry as unknown as { autoApproveProviders: Set<string> })
              .autoApproveProviders ?? [],
          )
        : [],
    });
  });

  // ---------- Flows ----------

  api.get("/flows", (c) => {
    const enabled = c.req.query("enabled");
    const items = store.listFlows(
      enabled === undefined
        ? undefined
        : { enabled: enabled === "true" },
    );
    return c.json({ items });
  });

  // NOTE: the literal paths must be registered BEFORE "/flows/:id",
  // otherwise Hono matches "export" / "snapshot" as an id.
  api.get("/flows/export", (c) => {
    const yaml = exportFlowsYaml(store.listFlows());
    return c.body(yaml, 200, {
      "Content-Type": "application/yaml; charset=utf-8",
      "Content-Disposition":
        'attachment; filename="aibotnote-flows.yaml"',
    });
  });

  api.get("/flows/snapshot", (c) => {
    if (!opts.flowsFile) return c.json({ file: null, yaml: null });
    const yaml = readFlowsFile(opts.flowsFile);
    return c.json({ file: yaml ? opts.flowsFile : null, yaml });
  });

  api.post("/flows/import", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      yaml?: string;
      save?: boolean;
    } | null;
    const text = typeof body?.yaml === "string" ? body.yaml : "";
    if (!text.trim()) {
      return c.json({ error: "缺少 yaml 内容" }, 400);
    }
    try {
      const flows = parseFlowsYaml(text);
      const result = importFlows(store, flows);
      // Write the definition back to the version-controlled file so the
      // YAML never drifts from the database.
      let file: string | null = null;
      if (body?.save !== false && opts.flowsFile) {
        file = syncFlowsFile(store, opts.flowsFile);
      }
      return c.json({ ...result, file });
    } catch (err) {
      if (err instanceof FlowImportError) {
        return c.json({ error: err.message }, 400);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  api.get("/flows/:id", (c) => {
    const flow = store.getFlowById(c.req.param("id"));
    if (!flow) return c.json({ error: "流程不存在" }, 404);
    return c.json({ item: flow });
  });

  api.post("/flows", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const name = String(body.name ?? "").trim();
    if (!name) return c.json({ error: "name 不能为空" }, 400);
    const item = store.createFlow({
      id: body.id ? String(body.id) : undefined,
      name,
      enabled: body.enabled !== false,
      trigger: (body.trigger as never) ?? {},
      guard: (body.guard as never) ?? {},
      steps: (body.steps as never) ?? [],
    });
    if (opts.flowsFile) syncFlowsFile(store, opts.flowsFile);
    return c.json({ item }, 201);
  });

  api.patch("/flows/:id", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const updated = store.updateFlow(c.req.param("id"), {
      name: body.name ? String(body.name) : undefined,
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      trigger: body.trigger as never,
      guard: body.guard as never,
      steps: body.steps as never,
    });
    if (!updated) return c.json({ error: "流程不存在" }, 404);
    if (opts.flowsFile) syncFlowsFile(store, opts.flowsFile);
    return c.json({ item: updated });
  });

  // ---------- Flow runs ----------

  api.get("/flow-runs", (c) => {
    const flowId = c.req.query("flowId") || undefined;
    const status = (c.req.query("status") ?? "all") as never;
    return c.json({
      items: store.listFlowRuns({ flowId, status, limit: 50 }),
    });
  });

  api.get("/flow-runs/:id", (c) => {
    const run = store.getFlowRunById(c.req.param("id"));
    if (!run) return c.json({ error: "执行实例不存在" }, 404);
    const flow = store.getFlowById(run.flowId);
    const pending = store.listPendingActions({ flowRunId: run.id });
    return c.json({ item: run, flow, pendingActions: pending });
  });

  // ---------- Pending actions (approval gate) ----------

  api.get("/pending-actions", (c) => {
    const status = (c.req.query("status") ?? "all") as never;
    return c.json({ items: store.listPendingActions({ status, limit: 50 }) });
  });

  api.post("/pending-actions/:id/confirm", async (c) => {
    const engine = extension.flowEngine;
    if (!engine) return c.json({ error: "流程引擎未初始化" }, 500);
    try {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      // Optional human-supplied params at confirm time (e.g. { items: [...] }
      // for a publish target). Overrides the enqueued defaults.
      const overrideParams =
        body && typeof body === "object" && body.params && typeof body.params === "object"
          ? (body.params as Record<string, unknown>)
          : undefined;
      const res = await engine.approvePendingAction(
        c.req.param("id"),
        overrideParams,
      );
      if (!res) return c.json({ error: "待确认动作不存在" }, 404);
      return c.json({ item: res.item, run: res.run });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  api.post("/pending-actions/:id/reject", async (c) => {
    const engine = extension.flowEngine;
    if (!engine) return c.json({ error: "流程引擎未初始化" }, 500);
    const body = (await c.req.json().catch(() => ({}))) as {
      reason?: string;
    };
    const item = engine.rejectPendingAction(c.req.param("id"), body.reason);
    if (!item) return c.json({ error: "待确认动作不存在" }, 404);
    return c.json({ item });
  });

  // ---------- Manual poll (trigger a connector's poll right now) ----------

  api.post("/connectors/:id/poll", async (c) => {
    const id = c.req.param("id");
    const results = await extension.eventBus.pollConnector(id, {
      origin: id,
    });
    return c.json({
      id,
      events: results.length,
      flowRunIds: results.flatMap((r) =>
        r.handled
          .map((h) => (h as { flowRunIds?: string[] }).flowRunIds ?? [])
          .flat(),
      ),
    });
  });

  // ---------- Flow template library ----------

  const listAllTemplates = (): FlowTemplate[] => {
    const disk = loadFlowTemplates(opts.flowTemplatesDir ?? "");
    const seen = new Set(disk.map((t) => t.id));
    const fromPlugins = (opts.pluginHost?.getFlowTemplates() ?? []).filter((t) => {
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      return true;
    });
    return [...disk, ...fromPlugins];
  };

  api.get("/flow-templates", (c) => {
    const templates = listAllTemplates();
    return c.json({
      items: templates.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        category: t.category,
        variables: t.variables,
        flow: t.flow,
      })),
    });
  });

  api.post("/flow-templates/:id/apply", async (c) => {
    const templates = listAllTemplates();
    const template = templates.find((t) => t.id === c.req.param("id"));
    if (!template) {
      return c.json({ error: "模板不存在" }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      variables?: Record<string, unknown>;
    };
    try {
      const flow = applyTemplateVariables(
        template,
        body.variables ?? {},
      );
      const existed = Boolean(store.getFlowById(flow.id));
      store.createFlow({
        id: flow.id,
        name: flow.name,
        enabled: flow.enabled,
        trigger: flow.trigger,
        guard: flow.guard,
        steps: flow.steps,
      });
      if (opts.flowsFile) syncFlowsFile(store, opts.flowsFile);
      return c.json(
        {
          item: store.getFlowById(flow.id),
          created: !existed,
          updated: existed,
        },
        existed ? 200 : 201,
      );
    } catch (err) {
      if (err instanceof FlowTemplateError || err instanceof FlowImportError) {
        return c.json({ error: err.message }, 400);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  return api;
}
