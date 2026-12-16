import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { z } from "zod";
import { IngestPipeline } from "./ingest/ingest-pipeline.js";
import { PluginHost } from "./plugins/host.js";
import { createTestApp } from "./test-support.js";

const CATALOG_DIR = fileURLToPath(new URL("../../../plugins-examples", import.meta.url));

function makeTmpDataDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-plugins-"));
  return { base, dataDir: path.join(base, "data") };
}

function readCatalogFiles(id: string, dir = "", acc: Record<string, Uint8Array> = {}) {
  const root = path.join(CATALOG_DIR, id);
  for (const name of fs.readdirSync(path.join(root, dir))) {
    const rel = dir ? `${dir}/${name}` : name;
    const full = path.join(root, rel);
    if (fs.statSync(full).isDirectory()) readCatalogFiles(id, rel, acc);
    else acc[rel] = new Uint8Array(fs.readFileSync(full));
  }
  return acc;
}

const JSON_HEADERS = { "content-type": "application/json" };

describe("plugin host (Phase 2)", () => {
  it("catalog → install → config/secrets → enable → routes/actions → disable → uninstall", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost, extension } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();

      // catalog lists generic example plugins, nothing installed yet
      let res = await app.request("/api/plugins/catalog");
      expect(res.status).toBe(200);
      const cat = (await res.json()) as { items: Array<{ id: string; installed: boolean }> };
      expect(cat.items.map((i) => i.id)).toEqual(["hello", "http_poller"]);
      expect(cat.items.every((i) => !i.installed)).toBe(true);

      // install from catalog (default disabled)
      res = await app.request("/api/plugins/catalog/hello/install", { method: "POST" });
      expect(res.status).toBe(201);
      let body = (await res.json()) as any;
      expect(body.item.installed).toBe(true);
      expect(body.item.status).toBe("disabled");
      expect(body.item.enabled).toBe(false);

      // config + write-only secret
      res = await app.request("/api/plugins/hello/config", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          config: { greeting: "嗨，测试" },
          secrets: { HELLO_TOKEN: "super-secret-value" },
        }),
      });
      expect(res.status).toBe(200);
      const cfgText = await res.text();
      expect(cfgText).toContain("嗨，测试");
      expect(cfgText).not.toContain("super-secret-value");
      body = JSON.parse(cfgText);
      expect(body.item.secrets[0].configured).toBe(true);

      // enable
      res = await app.request("/api/plugins/hello/enable", { method: "POST" });
      if (res.status !== 200) throw new Error(`enable failed: ${await res.text()}`);
      body = await res.json();
      expect(body.item.status).toBe("running");
      expect(body.item.panels.some((p: any) => p.id === "hello-panel")).toBe(true);

      // plugin custom route
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(200);
      body = await res.json();
      expect(body.message).toBe("嗨，测试");
      expect(body.hits).toBe(0);

      // plugin action via action registry
      const actionResult = await extension.actionRegistry!.execute(
        "hello.greet",
        { name: "世界" },
        {
          event: { type: "test", source: "test", payload: {} },
          guard: {},
          output: {},
        },
      );
      expect(actionResult.ok).toBe(true);
      expect(String(actionResult.output?.message)).toContain("嗨，测试");
      expect(actionResult.output?.hasToken).toBe(true);
      expect(actionResult.output?.hits).toBe(1);

      res = await app.request("/api/plugins/hello/stats");
      expect(((await res.json()) as any).hits).toBe(1);

      res = await app.request("/api/plugins/hello/logs");
      expect(((await res.json()) as any).logs).toContain("hello 插件已激活");

      // disable: routes 404 & action removed
      res = await app.request("/api/plugins/hello/disable", { method: "POST" });
      expect(res.status).toBe(200);
      body = await res.json();
      expect(body.item.status).toBe("disabled");
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(404);
      expect(extension.actionRegistry!.get("hello.greet")).toBeUndefined();

      // enable again then uninstall with data purge
      res = await app.request("/api/plugins/hello/enable", { method: "POST" });
      expect(res.status).toBe(200);
      res = await app.request("/api/plugins/hello?deleteData=1", { method: "DELETE" });
      expect(res.status).toBe(200);
      expect(fs.existsSync(path.join(dataDir, "plugins", "hello"))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "plugin-data", "hello"))).toBe(false);
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(404);
      expect(extension.actionRegistry!.get("hello.greet")).toBeUndefined();
      const listed = pluginHost!.list().find((p) => p.id === "hello")!;
      expect(listed.installed).toBe(false);
      expect(listed.status).toBe("not_installed");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("installs .aibotplugin zip and rejects malicious / incompatible packages", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();

      const files = readCatalogFiles("hello");
      const zip = zipSync(files);
      let res = await app.request("/api/plugins/install?filename=hello.aibotplugin", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: zip,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.item.id).toBe("hello");
      expect(body.item.source).toBe("file");
      expect(body.item.status).toBe("disabled");

      // JSON base64 install path
      const zip2 = zipSync(readCatalogFiles("http_poller"));
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          filename: "http_poller.aibotplugin",
          dataBase64: Buffer.from(zip2).toString("base64"),
        }),
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as any).item.id).toBe("http_poller");

      // zip-slip
      const evil = zipSync({ "../evil.txt": strToU8("x"), ...files });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: evil,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("路径穿越");
      expect(fs.existsSync(path.join(dataDir, "evil.txt"))).toBe(false);

      // missing manifest
      const noManifest = zipSync({ "dist/index.mjs": strToU8("export function activate(){}") });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: noManifest,
      });
      expect(res.status).toBe(400);

      // incompatible apiVersion
      const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
      const incompat = zipSync({
        ...files,
        "manifest.json": strToU8(JSON.stringify({ ...manifest, apiVersion: 2 })),
      });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: incompat,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("apiVersion");

      // incompatible engine range
      const tooNew = zipSync({
        ...files,
        "manifest.json": strToU8(
          JSON.stringify({ ...manifest, engines: { assistant: ">=9.0.0" } }),
        ),
      });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: tooNew,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("不满足");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("validates config/secrets, surfaces activation errors and rolls back partial registration", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost, extension } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();

      await app.request("/api/plugins/catalog/http_poller/install", { method: "POST" });

      // wrong type for intervalMs
      let res = await app.request("/api/plugins/http_poller/config", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ config: { intervalMs: "fast" } }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("应为 number");

      // undeclared secret
      res = await app.request("/api/plugins/http_poller/config", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ secrets: { NOT_DECLARED: "x" } }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("未声明密钥");

      // valid config but plugin activate rejects non-http url
      res = await app.request("/api/plugins/http_poller/config", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ config: { url: "ftp://invalid", intervalMs: 60000 } }),
      });
      expect(res.status).toBe(200);

      res = await app.request("/api/plugins/http_poller/enable", { method: "POST" });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("http(s)");
      let desc = pluginHost!.describe("http_poller");
      expect(desc.status).toBe("error");
      expect(desc.lastError).toContain("http(s)");
      expect(extension.actionRegistry!.get("http_poller.poll")).toBeUndefined();

      // fix config & enable again
      await app.request("/api/plugins/http_poller/config", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ config: { url: "http://127.0.0.1:9/health", intervalMs: 60000 } }),
      });
      res = await app.request("/api/plugins/http_poller/enable", { method: "POST" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).item.status).toBe("running");
      await app.request("/api/plugins/http_poller/disable", { method: "POST" });

      // bad plugin registers an action then fails on a disallowed provider → rollback
      const badManifest = {
        id: "bad",
        name: "回归测试：半失败插件",
        version: "1.0.0",
        apiVersion: 1,
        entry: "dist/index.mjs",
        permissions: ["actions", "routes"],
      };
      const badEntry = `export function activate(ctx) {
        ctx.actions.register("bad.ok", async () => ({ ok: true }));
        ctx.routes.register("GET", "/before", (c) => c.json({ ok: true }));
        ctx.actions.register("other.nope", async () => ({ ok: true }));
      }`;
      const badZip = zipSync({
        "manifest.json": strToU8(JSON.stringify(badManifest)),
        "dist/index.mjs": strToU8(badEntry),
      });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: badZip,
      });
      expect(res.status).toBe(201);

      res = await app.request("/api/plugins/bad/enable", { method: "POST" });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("bad.");
      desc = pluginHost!.describe("bad");
      expect(desc.status).toBe("error");
      expect(extension.actionRegistry!.get("bad.ok")).toBeUndefined();
      res = await app.request("/api/plugins/bad/before");
      expect(res.status).toBe(404);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("persists enabled plugins across host restarts and cleans up on deactivateAll", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost, extension, store, assistant } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();
      await app.request("/api/plugins/catalog/hello/install", { method: "POST" });
      let res = await app.request("/api/plugins/hello/enable", { method: "POST" });
      expect(res.status).toBe(200);
      expect(extension.actionRegistry!.get("hello.greet")).toBeDefined();

      // simulate sidecar restart: first host deactivates, new host loads enabled rows
      await pluginHost!.deactivateAll();
      expect(extension.actionRegistry!.get("hello.greet")).toBeUndefined();

      const host2 = new PluginHost({
        store,
        extension,
        assistant,
        dataDir,
        catalogDir: CATALOG_DIR,
      });
      await host2.init();
      expect(host2.describe("hello").status).toBe("running");
      expect(extension.actionRegistry!.get("hello.greet")).toBeDefined();
      expect(await extension.actionRegistry!.execute("hello.greet", {}, {
        event: { type: "test", source: "test", payload: {} },
        guard: {},
        output: {},
      })).toMatchObject({ ok: true });

      const disabled = await host2.disable("hello");
      expect(disabled.status).toBe("disabled");
      expect(extension.actionRegistry!.get("hello.greet")).toBeUndefined();
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(404);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("loads updated code when an enabled plugin is upgraded in place", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();
      await app.request("/api/plugins/catalog/hello/install", { method: "POST" });
      let res = await app.request("/api/plugins/hello/enable", { method: "POST" });
      expect(res.status).toBe(200);
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).message).toBe("你好，小金！");

      // v2 zip with different code; install over enabled v1 → должен auto re-activate new code
      const files = readCatalogFiles("hello");
      const v2Manifest = {
        ...JSON.parse(new TextDecoder().decode(files["manifest.json"])),
        version: "2.0.0",
      };
      const v2Entry = `export function activate(ctx) {
        ctx.actions.register("hello.greet", async () => ({ ok: true, output: { v2: true } }));
        ctx.routes.register("GET", "/hello", (c) => c.json({ v2: true }));
      }`;
      const v2Zip = zipSync({
        ...files,
        "manifest.json": strToU8(JSON.stringify(v2Manifest)),
        "dist/index.mjs": strToU8(v2Entry),
      });
      res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: v2Zip,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.item.installedVersion).toBe("2.0.0");
      expect(body.item.status).toBe("running");
      res = await app.request("/api/plugins/hello/hello");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ v2: true });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("enable/disable 100 times leaves no residual routes/schedules/event handlers/actions", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost, extension } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();
      const baseStats = pluginHost!.runtimeStats();
      const baseActions = extension.actionRegistry!.list().length;
      await app.request("/api/plugins/catalog/hello/install", { method: "POST" });

      for (let i = 0; i < 100; i += 1) {
        let res = await app.request("/api/plugins/hello/enable", { method: "POST" });
        expect(res.status).toBe(200);
        res = await app.request("/api/plugins/hello/hello");
        expect(res.status).toBe(200);
        res = await app.request("/api/plugins/hello/disable", { method: "POST" });
        expect(res.status).toBe(200);
        res = await app.request("/api/plugins/hello/hello");
        expect(res.status).toBe(404);
      }

      const stats = pluginHost!.runtimeStats();
      expect(stats.loadedPlugins).toBe(baseStats.loadedPlugins);
      expect(stats.routes).toBe(baseStats.routes);
      expect(stats.schedules).toBe(baseStats.schedules);
      expect(stats.eventHandlers).toBe(baseStats.eventHandlers);
      expect(extension.actionRegistry!.list().length).toBe(baseActions);
      expect(extension.actionRegistry!.get("hello.greet")).toBeUndefined();
      // runtime copy cleaned up on disable
      expect(fs.existsSync(path.join(dataDir, "plugin-data", "hello", "runtime"))).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("merges plugin extraction sections into a single L1 extraction call", async () => {
    const { store } = createTestApp();
    const prompts: string[] = [];
    const applied: Array<{ value: unknown; recordId: string }> = [];
    const fakePi = {
      isConfigured: () => true,
      completeOnce: async (input: { systemPrompt: string }) => {
        prompts.push(input.systemPrompt);
        return JSON.stringify({
          summary: "测试抽取",
          recordType: "note",
          tags: ["测试"],
          matchedFocusId: null,
          focusUpdate: null,
          createFocus: null,
          calendarEvent: null,
          demo_section: { value: "hello-ext" },
          sourceRef: lastRecordId,
        });
      },
    };
    let lastRecordId = "";
    const pipeline = new IngestPipeline(store, fakePi as any, () => [
      {
        pluginId: "demo",
        section: "demo_section",
        schema: z.object({ value: z.string() }),
        promptHint: "填写 value 字段",
        apply: (value, ctx) => {
          applied.push({ value, recordId: ctx.record.id });
        },
      },
    ]);
    const record = store.createRecord({ content: "测试一条", source: "web" });
    lastRecordId = record.id;
    const outcome = await pipeline.processRecord(record.id);
    expect(outcome.mode).toBe("llm");
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("demo_section");
    expect(prompts[0]).toContain("填写 value 字段");
    expect(applied).toHaveLength(1);
    expect(applied[0].value).toEqual({ value: "hello-ext" });
    expect(applied[0].recordId).toBe(record.id);
  });

  it("host extensions: route params, flow templates, auto-approve, watch probe, assistant/ingest bridge", async () => {
    const { base, dataDir } = makeTmpDataDir();
    try {
      const { app, pluginHost, extension, store } = createTestApp({
        plugins: { dataDir, catalogDir: CATALOG_DIR },
      });
      await pluginHost!.init();

      const manifest = {
        id: "extdemo",
        name: "扩展宿主测试",
        version: "1.0.0",
        apiVersion: 1,
        engines: { assistant: ">=0.1.0" },
        entry: "dist/index.mjs",
        permissions: ["routes", "flows", "actions", "watch", "assistant", "ingest", "ui-panel"],
      };
      const source = `
export function activate(ctx) {
  ctx.routes.register("POST", "/items/:id/confirm", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return c.json({ id: c.req.param("id"), body });
  });
  ctx.routes.register("POST", "/chat", async (c) => {
    const body = await c.req.json();
    return c.json(await ctx.assistant.chat({ message: body.message }));
  });
  ctx.routes.register("POST", "/ingest/:id", async (c) => {
    const outcome = await ctx.ingest.processRecord(c.req.param("id"));
    return c.json(outcome);
  });
  ctx.routes.register("POST", "/batch/:id", async (c) => {
    return c.json(await ctx.ingest.enqueueBatch(c.req.param("id")));
  });
  ctx.flows.registerTemplate({
    id: "extdemo_flow",
    name: "扩展流程模板",
    description: "test template",
    category: "扩展",
    variables: [{ key: "label", type: "string", default: "默认" }],
    flow: {
      id: "extdemo_flow_inst",
      name: "扩展流程 {{var.label}}",
      enabled: true,
      trigger: { source: "test", type: "test.event" },
      guard: { mode: "auto", branchAllow: ["test"] },
      steps: [{ action: "extdemo.act", approval: "auto" }],
    },
  });
  ctx.actions.register("extdemo.act", async () => ({ ok: true, output: { done: true } }));
  ctx.actions.allowAutoApprove();
  ctx.watch.registerProbe("extdemo_probe", async () => ({ ok: true, detail: "probe-ok" }));
  ctx.routes.register("GET", "/ui", (c) => c.html("<!doctype html><html><body>extdemo panel</body></html>"));
  ctx.ui.registerPanel({ id: "extdemo_panel", title: "扩展面板", entry: "/ui" });
}
`;
      const zip = zipSync({
        "manifest.json": strToU8(JSON.stringify(manifest)),
        "dist/index.mjs": strToU8(source),
      });
      let res = await app.request("/api/plugins/install", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: zip,
      });
      expect(res.status).toBe(201);
      res = await app.request("/api/plugins/extdemo/enable", { method: "POST" });
      if (res.status !== 200) throw new Error(`enable failed: ${await res.text()}`);

      // 路由参数
      res = await app.request("/api/plugins/extdemo/items/abc-123/confirm", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ x: 1 }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: "abc-123", body: { x: 1 } });

      // 插件 UI 面板：entry 出现在 descriptor 中，宿主 iframe 可直接加载页面路由
      res = await app.request("/api/plugins");
      const listedPlugins = ((await res.json()) as any).items as any[];
      const extdemo = listedPlugins.find((i) => i.id === "extdemo");
      const uiPanel = extdemo?.panels.find((pn: any) => pn.id === "extdemo_panel");
      expect(uiPanel?.entry).toBe("/ui");
      expect(uiPanel?.from).toBe("runtime");
      res = await app.request("/api/plugins/extdemo/ui");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/html");
      expect(await res.text()).toContain("extdemo panel");

      // 流程模板注册与套用
      res = await app.request("/api/flow-templates");
      const builtins = ((await res.json()) as any).items as any[];
      expect(builtins.some((t) => t.id === "extdemo_flow")).toBe(true);
      res = await app.request("/api/flow-templates/extdemo_flow/apply", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ variables: { label: "测试" } }),
      });
      expect(res.status).toBe(201);
      const appliedFlow = ((await res.json()) as any).item;
      expect(appliedFlow.name).toBe("扩展流程 测试");

      // 自动执行白名单：仍需护栏；停用后撤销
      const guard = { branchAllow: ["test"] };
      expect(extension.actionRegistry!.canAutoExecute("extdemo.act", guard).allowed).toBe(true);
      expect(extension.actionRegistry!.canAutoExecute("extdemo.act", {}).allowed).toBe(false);

      // 插件探针可用于 watch.create
      const watchResult = await extension.actionRegistry!.execute(
        "watch.create",
        {
          name: "探测",
          check: { type: "extdemo_probe", project: "p", commit: "abc" },
          intervalSeconds: 60,
          timeoutSeconds: 600,
          startInMinutes: 0,
        },
        { event: { type: "t", source: "t", payload: {} }, guard: {}, output: {} },
      );
      expect(watchResult.ok).toBe(true);
      expect(watchResult.output?.watchJobId).toBeTruthy();

      // assistant / ingest 桥接
      res = await app.request("/api/plugins/extdemo/chat", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: "理一理今天" }),
      });
      expect(res.status).toBe(200);
      expect(typeof ((await res.json()) as any).reply).toBe("string");

      const record = store.createRecord({ content: "今天排查异常", source: "web" });
      res = await app.request(`/api/plugins/extdemo/ingest/${record.id}`, { method: "POST" });
      expect(res.status).toBe(200);
      const outcome = (await res.json()) as any;
      expect(outcome.mode).toBe("heuristic");
      expect(Array.isArray(outcome.l0MatchedFocusIds)).toBe(true);

      // 停用后全部撤销
      res = await app.request("/api/plugins/extdemo/disable", { method: "POST" });
      expect(res.status).toBe(200);
      res = await app.request("/api/flow-templates");
      expect(((await res.json()) as any).items.some((t: any) => t.id === "extdemo_flow")).toBe(false);
      expect(extension.actionRegistry!.canAutoExecute("extdemo.act", guard).allowed).toBe(false);
      const afterWatch = await extension.actionRegistry!.execute(
        "watch.create",
        {
          name: "探测2",
          check: { type: "extdemo_probe", project: "p", commit: "abc" },
        },
        { event: { type: "t", source: "t", payload: {} }, guard: {}, output: {} },
      );
      expect(afterWatch.ok).toBe(false);
      res = await app.request("/api/plugins/extdemo/items/abc/confirm", {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
      expect(res.status).toBe(404);
      res = await app.request("/api/plugins/extdemo/ui");
      expect(res.status).toBe(404);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
