# 插件开发指南（Plugin SDK v1）

> 适用对象：为小金内置助理（`apps/assistant`）开发 `.aibotplugin` 扩展的开发者。
> 对应契约源文件：[`apps/assistant/packages/plugin-sdk/src/index.ts`](../apps/assistant/packages/plugin-sdk/src/index.ts)；宿主实现：[`apps/assistant/apps/server/src/plugins/`](../apps/assistant/apps/server/src/plugins/)。
> 通用示例插件：[`apps/assistant/plugins-examples/hello`](../apps/assistant/plugins-examples/hello)、[`apps/assistant/plugins-examples/http_poller`](../apps/assistant/plugins-examples/http_poller)。

## 1. 概览

- 插件是一个 zip 包（`.aibotplugin`），由 `manifest.json` + 一个 ESM 入口（如 `dist/index.mjs`）+ 可选静态资源组成。
- 宿主在启用插件时把整个插件目录复制为带时间戳的运行副本（`plugin-data/<id>/runtime/<时间戳>/`）并从该路径加载，所以**升级/重载后立即生效**，不依赖 Node 的 ESM 缓存。
- 插件是**受信代码**，与助理内核运行在同一 Node 进程内。`manifest.permissions` 用于宿主 API 门控与安装前展示，**不是安全沙箱**（V2 才评估 worker/子进程隔离）。
- 插件私有数据放在 `ctx.dataDir`（即 `<DATA_DIR>/plugin-data/<id>/`），不要读写插件目录以外的宿主文件。
- 通过 `ctx.*` 注册的能力全部返回 `Disposable`；插件禁用/卸载/激活失败时，宿主会逆序释放所有已注册项。

## 2. 快速开始

### 2.1 最小插件结构

```text
my-plugin/
├── manifest.json
├── package.json            # 可选（仅构建用）
├── src/index.ts            # 源码（仅类型依赖 @assistant/plugin-sdk）
└── dist/index.mjs          # 构建产物（manifest.entry 指向它）
```

`manifest.json`：

```json
{
  "id": "my_plugin",
  "name": "我的插件",
  "version": "1.0.0",
  "apiVersion": 1,
  "engines": { "assistant": ">=0.1.0" },
  "description": "一句话说明插件做什么。",
  "entry": "dist/index.mjs",
  "permissions": ["events", "routes", "schedule", "network", "ui-panel"],
  "config": {
    "type": "object",
    "properties": {
      "endpoint": { "type": "string", "title": "接口地址", "default": "" }
    }
  },
  "secrets": [{ "key": "MY_PLUGIN_TOKEN", "label": "访问令牌" }],
  "contributes": {
    "actions": ["my_plugin.ping"],
    "uiPanels": [{ "id": "my-plugin-panel", "title": "我的面板", "entry": "/ui" }]
  }
}
```

`src/index.ts`（参考 `plugins-examples/hello`）：

```ts
import type { PluginContext } from "@assistant/plugin-sdk";

export function activate(ctx: PluginContext): void {
  ctx.routes.register("GET", "/state", (c) => c.json({ ok: true }));
  ctx.events.on("plugin.my_plugin.ping", (event) => {
    ctx.log("info", "收到 ping", event.payload);
  });
  ctx.schedules.register("heartbeat", { everyMs: 60000 }, () => {
    ctx.log("info", "heartbeat");
  });
  ctx.log("info", "my_plugin 已激活");
}

export function deactivate(): void {
  // 通过 ctx 注册的资源由宿主自动释放；这里只做插件自身清理（如关闭自建数据库连接）
}
```

### 2.2 构建与打包

插件入口会被宿主以单文件 ESM 加载，建议用 esbuild 打成单文件、依赖全部内联，Node 内置模块保持 external：

```bash
pnpm add -D esbuild
# package.json
# "scripts": { "build": "esbuild src/index.ts --bundle --platform=node --format=esm --target=node24 --outfile=dist/index.mjs" }
pnpm build
```

打 `.aibotplugin`（zip）：

```bash
cd apps/assistant
node tools/pack-plugin.mjs ../my-plugin ../my-plugin-1.0.0.aibotplugin
```

`pack-plugin.mjs` 会校验 `manifest.id`（`^[a-z][a-z0-9_]{0,31}$`）、`apiVersion === 1`、入口存在且在目录内，打包时会跳过 `node_modules/`、`.git/`、`.DS_Store`，并输出文件数、字节数与 `sha256`。

### 2.3 安装、配置与启用

- 工作台：`http://127.0.0.1:19821/?tab=plugins` → 「安装 .aibotplugin」→ 在插件卡片中点「配置」填写配置与密钥 →「启用」。
- HTTP API（同工作台）：

```bash
# 安装（JSON base64 或 raw zip 均可；?filename= 可指定文件名）
curl -X POST http://127.0.0.1:19821/api/plugins/install \
  -H "Content-Type: application/octet-stream" --data-binary @my-plugin-1.0.0.aibotplugin

# 写配置/密钥（secrets 只写不读回；null 或 "" 表示删除）
curl -X PUT http://127.0.0.1:19821/api/plugins/my_plugin/config \
  -H "Content-Type: application/json" \
  -d '{"config":{"endpoint":"http://127.0.0.1:8080"},"secrets":{"MY_PLUGIN_TOKEN":"xxx"}}'

curl -X POST http://127.0.0.1:19821/api/plugins/my_plugin/enable
curl http://127.0.0.1:19821/api/plugins/my_plugin/logs?tail=200
```

安装后默认**停用**；启用时才会执行 `activate(ctx)`。配置/密钥变更会自动重载已启用的插件；禁用/卸载会执行 `deactivate()` 并释放所有 `ctx` 注册项。

### 2.4 管理 API 一览（前缀 `/api/plugins`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /` | 已安装 + 目录中插件列表与状态（`installed/enabled/status/lastError/panels/...`） |
| `GET /catalog` | 内置示例插件目录（随包 `plugins-examples/`） |
| `POST /install` | 安装 `.aibotplugin`：JSON `{filename, dataBase64}` 或 raw zip |
| `POST /catalog/:id/install` | 从内置目录安装 |
| `POST /:id/enable` / `disable` / `reload` | 启用 / 停用 / 重新激活 |
| `PUT /:id/config` | 更新配置与密钥（`{config?, secrets?}`），已启用则自动重载 |
| `DELETE /:id?deleteData=1` | 卸载（默认保留 `plugin-data/<id>/`；`deleteData=1` 一并删除） |
| `GET /:id/logs?tail=200` | 读取 `plugin-data/<id>/logs/plugin.log` |
| `<METHOD> /<id>/<path>` | 插件通过 `ctx.routes.register` 注册的自定义路由 |

## 3. manifest.json 规范

| 字段 | 必填 | 规则 / 说明 |
| :--- | :--- | :--- |
| `id` | 是 | `^[a-z][a-z0-9_]{0,31}$`；同时是目录名、动作/事件前缀、路由前缀、记录来源 |
| `name` | 是 | 展示名，1–80 字符 |
| `version` | 是 | `x.y.z`（可带 `-`/`+` 预发布后缀） |
| `apiVersion` | 是 | 必须为 `1` |
| `engines.assistant` | 否 | 极简 semver 范围（支持 `>= > <= < = ^ ~`，空格/逗号分隔多个条件），如 `">=0.1.0"` |
| `description` | 否 | ≤500 字符 |
| `entry` | 否 | 相对插件根目录的 ESM 入口（如 `dist/index.mjs`），不得为绝对路径或包含 `..`；纯声明式插件可省略 |
| `permissions` | 否 | 权限数组（见 §4）；**省略表示全部放行**，数组则逐项校验 |
| `config` | 否 | JSON Schema 子集：`{type:"object", properties:{name:{type,title,description,default,enum,minimum,maximum,items}}, required:[...]}`。`type` 支持 `string/number/boolean/array/object`；未声明的键会保留但不自动校验 |
| `secrets` | 否 | 最多 32 项，`key` 需匹配 `^[A-Z][A-Z0-9_]{1,63}$`；值只写不读回前端，日志/错误中不会输出 |
| `contributes.actions` | 否 | 声明动作列表，格式必须以 `<id>.` 开头（安装时校验） |
| `contributes.connectors` / `channels` | 否 | 贡献的连接器 / 通道 id（展示元数据） |
| `contributes.flowTemplates` | 否 | 流程模板 id 列表（展示元数据；运行时以 `ctx.flows.registerTemplate` 为准） |
| `contributes.uiPanels` | 否 | `[{id, title, entry?}]`，`id` 匹配 `^[a-z][a-z0-9_-]{0,31}$`；`entry` 为相对 `/api/plugins/<id>` 的页面路径（如 `/ui`） |

**配置与密钥**：`config.json` 与 `secrets.json` 存放在 `plugin-data/<id>/`（写入时尽量收紧为 0600）；`ctx.config` 是已应用默认值校验后的只读快照，`ctx.secrets.get(key)` 只能读取 `manifest.secrets` 声明过的 key。

## 4. 权限（permissions）

权限数组包含下列值；数组存在时，宿主对对应 API 做 403 门控：

| 权限 | 门控的 API / 能力 |
| :--- | :--- |
| `network` | `ctx.fetch` |
| `schedule` | `ctx.schedules.register` |
| `routes` | `ctx.routes.register` |
| `actions` | `ctx.actions.register`、`ctx.actions.allowAutoApprove` |
| `connectors` | `ctx.connectors.register` |
| `channels` | `ctx.channels.register` |
| `tools` | `ctx.tools.register` |
| `extraction` | `ctx.extraction.register` |
| `watch` | `ctx.watch.registerProbe` |
| `notify` | `ctx.notifications.send` |
| `ui-panel` | `ctx.ui.registerPanel` |
| `flows` | `ctx.flows.registerTemplate` |
| `assistant` | `ctx.assistant.chat` |
| `ingest` | `ctx.ingest.processRecord / enqueueBatch / flushBatch` |
| `events` / `store` / `secrets` | 声明性权限（安装前展示用）。`store` 只暴露受控方法子集，不暴露核心 DB 句柄；`secrets.get` 仅能读取 manifest 声明的 key |

> 权限只是宿主 API 门控与展示，**不是隔离边界**：插件仍可 `import` Node 内置模块（如 `node:sqlite`、`node:child_process`）。请在插件内自行做好输入校验，不要把密钥写进日志或前端。

## 5. 生命周期

1. **安装**：校验包大小（≤20MB）、文件数（≤500）、单文件（≤5MB）、总解压大小（≤30MB）、路径穿越/绝对路径 → 解析 manifest → 写入 `plugins/<id>/` staging → 原子替换（旧目录先改名为 `.prev-<时间戳>`，失败回滚）→ 记录元数据（默认停用；若更新的是已启用插件则重新激活，失败会标记 `error` 并可回滚）。
2. **激活**：读取 `config.json`/`secrets.json` → 复制插件目录到 `plugin-data/<id>/runtime/<时间戳>/` → 加载入口模块 → 调用 `activate(ctx)`。任何一步抛错都会逆序释放已注册项、删除运行副本、将插件标记为 `error`（`lastError` 可在插件列表/卡片看到）。
3. **停用**：调用 `deactivate()` → 逆序释放所有 `ctx` 注册项（事件监听、连接器、通道、动作、工具、路由、定时器、抽取扩展、探针、流程模板、面板、自动执行白名单）→ 删除运行副本。
4. **卸载**：停用 + 删除 `plugins/<id>/` + 删除元数据；可选 `deleteData=1` 删除 `plugin-data/<id>/`。
5. **进程退出**：宿主 `deactivateAll()` 逐个停用插件。

**运行约束**：入口为同步加载的 ESM（Node ≥ 24，经 `require()` 加载），**不要使用顶层 `await`**；入口由 esbuild 打成单文件最稳妥。需要长生命周期资源的插件（如 SQLite 连接）可在模块级保存并在导出的 `deactivate()` 中关闭。

## 6. PluginContext API 参考

> 完整类型签名见 [`packages/plugin-sdk/src/index.ts`](../apps/assistant/packages/plugin-sdk/src/index.ts)。所有注册方法都返回 `Disposable`，但通常无需手动调用（宿主会统一释放）。

### 6.1 基础

| 成员 | 说明 |
| :--- | :--- |
| `ctx.id` | 插件 id |
| `ctx.dataDir` | 插件独占数据目录 `<DATA_DIR>/plugin-data/<id>`（不存在时宿主会创建） |
| `ctx.config` | 只读配置快照（已应用默认值） |
| `ctx.log(level, message, meta?)` | `info`/`warn`/`error`，写入 `plugin-data/<id>/logs/plugin.log`（`error` 同时输出到进程 stderr） |
| `ctx.secrets.get(key)` | 读取已声明密钥，未配置返回 `null` |
| `ctx.fetch(input, init?)` | 受控网络出口（需要 `network` 权限） |

### 6.2 `ctx.store`（内核通用实体的受控子集）

不暴露核心 DB 句柄；仅下列方法：

- 记录：`createRecord`、`getRecordById`、`findRecentByContentHash`、`listRecords`、`searchRecords`、`updateRecordExtraction`
- 关注：`createFocus`、`getFocusById`、`listFocuses`、`updateFocus`、`applyFocusEvent`、`findFocusByExternal`、`upsertExternalLink`
- 日历 / 摘要：`createCalendarEvent`、`listCalendarEvents`、`createDigest`、`listDigests`
- 待确认动作 / 流程：`listPendingActions`、`getPendingActionById`、`listFlowRuns`
- 巡检：`createWatchJob`（创建内核 `WatchJob`，由内核 `WatchRunner` 轮询；探针类型需是内置 `http` 或已注册的插件探针）

> 插件私有表请用 `ctx.dataDir` 下的 SQLite 文件（`node:sqlite` 的 `DatabaseSync`），不要直接打开 `<DATA_DIR>/aibotnote.db`。

### 6.3 事件 `ctx.events`

```ts
const off = ctx.events.on("plugin.other_plugin.message", async (event) => {
  // 返回值可选：{ accepted?, reason?, job? } 会合并进事件总线处理结果，透传给 emit 调用方
  return { accepted: true };
}, );

await ctx.events.emit({
  type: "plugin.my_plugin.fetched",
  payload: { count: 3 },
  summary: "抓取到 3 条",
  dedupeKey: "unique-key",     // 可选：内容哈希去重（跨轮次）
  dedupeWindowMs: 600000,      // 可选：去重窗口，默认 60000ms
});
```

- **命名空间约束**：`ctx.events.emit` 的 `type` 必须是 `plugin.<id>.*`（且符合 `^[a-z][a-z0-9_.-]{1,79}$`），否则抛错。
- `ctx.events.emit` 返回 `{ recordId, deduplicated, handled }`：`handled` 是各处理器（含流程派发 `flowRunIds`）的结果数组。
- 处理器参数是统一事件形状 `{ type, source, payload, occurredAt?, summary?, origin?, recordId? }`；`source` 默认是插件 id。
- 事件总线会对带 `dedupeKey` 的事件按 `records.content_hash` 做时间窗去重（默认 60 秒，可用 `dedupeWindowMs` 覆盖）。
- 所有事件都会派发到内核流程引擎（见 §7 流程模板）。

### 6.4 连接器 `ctx.connectors.register`

```ts
ctx.connectors.register({
  id: "my_system",                       // ^[a-z][a-z0-9_]*$，同时登记为记录来源
  capabilities: { read: true, write: true, poll: true },
  normalize(raw, ctx) { /* 外部载荷 → NormalizedEvent，无法识别返回 null */ },
  normalizeText(text, ctx) { /* 文本 → NormalizedEvent | null */ },
  async poll(ctx) { /* 轮询返回 NormalizedEvent[] */ },
  async execute(action, ctx) { /* 外部写动作，返回 { ok, output?, error? } */ },
});
```

连接器 id 会加入运行时记录来源（`KNOWN_RECORD_SOURCES`），停用时自动注销。

### 6.5 通道 `ctx.channels.register`

```ts
ctx.channels.register({
  id: "my_channel",
  direction: "both",                     // "in" | "out" | "both"
  replacesSystemToast: false,            // true 时该通道确认送达可抑制系统 toast
  isConfigured: () => Boolean(cfg.token),
  getStatus: () => ({ configured, state, lastError, receivedCount, lastMessageAt }),
  start() { /* 建立连接/轮询；isConfigured() 为 true 时宿主注册后会自动调用 start() */ },
  stop() { /* 断开连接、清理定时器 */ },
  async send(target, content) { /* 出站；返回 true 表示确认送达（供 toast 抑制判断） */ },
  async emitMessage(message) { /* 入站消息交给事件总线（可选） */ },
});
```

- 通道 id 会自动登记为记录来源（`createRecord({ source: id })` 可用），停用时注销。
- `ReminderService` 通知会分发给已配置的通道：先分发给 `replacesSystemToast: true` 且 `send` 返回 `true` 的通道（命中则不再弹系统 toast），再分发给其余通道。`send` 内请自行捕获错误并返回 `false`。
- `send(target, content)` 的 `target` 由通知调用方传入（`ReminderService` 传入的是标题）；如果通道是「推送到固定会话/群」类型，可在插件配置里提供目标会话配置并在 `send` 内做回落。

### 6.6 动作 `ctx.actions`

```ts
ctx.actions.register("my_plugin.sync", async (params, actionCtx) => {
  // actionCtx: { event, guard, output, runId? }
  return { ok: true, output: { count: 1 } };
});
// 可选：允许流程在没有人工确认的情况下自动执行本插件动作（仍需流程 guard 有非空护栏，如 branchAllow/authorAllow/scopeAllow）
ctx.actions.allowAutoApprove();
```

- 动作 type 必须是 `<id>.<action>`（以 `ctx.id + "."` 开头），否则注册抛错。
- 流程引擎的自动执行规则：`ActionRegistry.canAutoExecute` 要求**非 core provider** 必须显式 `allowAutoApprove()` 且流程 guard 至少配置一个非空白名单（`branchAllow` / `authorAllow` / `scopeAllow`）；否则步骤需要人工确认（`approval: "manual"` 或默认不自动执行）。
- 动作可以从流程步骤、前台助理的 `run_action` 工具与流程待确认动作中调用。

### 6.7 Agent 工具 `ctx.tools.register`

```ts
ctx.tools.register({
  name: "my_plugin_lookup",              // ^[a-zA-Z][a-zA-Z0-9_]{1,40}$，不能与内核保留名冲突
  label: "查询",
  description: "供助理 Agent 调用：……",
  parameters: Type.Object({ q: Type.String() }),   // TypeBox schema（@sinclair/typebox）
  async execute(toolCallId, params) {
    return { content: [{ type: "text", text: "result" }], details: {} };
  },
});
```

保留名：`run_action`、`search_records`、`list_focuses`。

### 6.8 HTTP 路由 `ctx.routes.register`

```ts
ctx.routes.register("GET", "/items/:id", async (c) => {
  const id = c.req.param("id");
  const q = c.req.query("q");
  const auth = c.req.header("authorization");
  return c.json({ id, q, auth: Boolean(auth) });
});
ctx.routes.register("POST", "/webhook", async (c) => {
  const body = await c.req.json();
  return c.json({ accepted: true }, 201);
});
ctx.routes.register("GET", "/ui", (c) => c.html("<!doctype html>…"));
```

- 挂载路径：`/api/plugins/<id><注册的 path>`；支持方法 `GET/POST/PUT/PATCH/DELETE`。
- 路径支持 `:param` 模板段，通过 `c.req.param(name)` 读取；同方法同路径不可重复注册。
- 保留首段（`/api/plugins/<id>/` 下不可用）：`enable`、`disable`、`reload`、`config`、`logs`。
- `c` 是 Hono Context 的最小封装：`c.req.method/path/param/query/header/json/text` 与 `c.json/text/html/body`。
- 路由无鉴权，仅监听 `127.0.0.1:19821`；如果路由是给外部 webhook 用的，请在插件内自行校验签名/令牌（在插件配置或密钥里保存 secret，并比对请求头或请求体中的签名）。

### 6.9 定时任务 `ctx.schedules.register`

```ts
ctx.schedules.register("poll", { everyMs: 60000 }, async () => { /* 每 60 秒 */ });
ctx.schedules.register("daily", { at: "09:00" }, async () => { /* 每天本地时间 09:00 */ });
```

- id：`^[a-z][a-z0-9_-]{0,31}$`，同插件内唯一。
- `everyMs` 最小 50ms；`at` 为 `HH:MM`（本地时间，下一次触发若已过则排到次日）。
- 定时器是进程内调度，**不落持久化表**；插件停用/助理重启后随 `activate` 重新注册。回调抛错会被捕获并写入插件日志。

### 6.10 抽取扩展 `ctx.extraction.register`

```ts
import { z } from "zod";

ctx.extraction.register(
  "timesheet",                          // section 名：^[a-zA-Z][a-zA-Z0-9_]{0,31}$，全局唯一
  z.object({ taskId: z.string(), hours: z.number() }),
  async (value, { record }) => {
    // value 已通过上面的 zod schema 校验；record 为已落库的记录
  },
  { promptHint: "当文本提到……时填写 timesheet 字段" },
);
```

- 仅在已启用插件存在时，宿主把扩展段（`.nullable().optional()`）合并进**同一次** L1 抽取调用的 schema 与提示词；非空时回调 `apply`。
- 回调抛错只会记日志，不影响主抽取结果。注意：当 LLM 未配置、走本地启发式抽取时不会调用扩展段（启发式结果不包含扩展字段）。

### 6.11 巡检探针 `ctx.watch.registerProbe`

```ts
ctx.watch.registerProbe("my_probe", async (check) => {
  const project = String(check.project ?? "");
  // 返回 { ok, failed?, detail? }；failed=true 表示明确失败（提前终止巡检），ok=false 且 failed 非 true 表示未完成、继续轮询
  return { ok: false, detail: "等待中" };
});
```

- kind：`^[a-z][a-z0-9_]{0,31}$`，同 kind 只保留最后注册者（停用时若仍是自己则注销）。
- 注册后流程动作 `watch.create` 可使用该 `check.type`（否则只接受内置 `http`）。`ctx.store.createWatchJob({name, check, intervalSeconds?, timeoutSeconds?, startInMinutes?})` 可创建监视任务，由内核 `WatchRunner` 轮询并在 `watch.succeeded` / `watch.failed` / `watch.timeout` 时发事件（需要相应流程模板，如 `watch_success_notify` 才发通知）。

### 6.12 流程模板 `ctx.flows.registerTemplate`

```ts
ctx.flows.registerTemplate({
  id: "my_plugin_demo",                 // 全局唯一
  name: "示例流程",
  description: "说明用途",
  category: "扩展",
  variables: [{ key: "scope", label: "作用域", type: "string", default: "" }],
  flow: {
    id: "my_plugin_demo",               // 套用后的流程 id
    name: "示例流程 {{var.scope}}",
    enabled: true,
    trigger: { source: "my_plugin", type: "plugin.my_plugin.fetched" },
    guard: { mode: "auto", scopeAllow: ["{{var.scope}}"] },
    steps: [
      { action: "focus.match", approval: "auto", params: { term: "{{event.payload.key}}" } },
      { action: "notify.push", approval: "auto", params: { title: "提醒", body: "{{event.payload.summary}}" } },
    ],
  },
});
```

- 模板由 `validateTemplate` 校验（id/name 必填；`flow` 必须是合法流程定义：`trigger`、`guard`、`steps` 等）；id 与内核/其他插件冲突会被拒绝；插件停用/卸载时自动从模板库移除。
- 工作台「流程模板」库：`GET /api/flow-templates` 合并磁盘模板与插件注册模板；`POST /api/flow-templates/:id/apply {variables}` 套用为真实流程并落库/同步到 `flows.yaml`。**模板不会自动生效**，需要用户在工作台套用。
- 变量占位：结构为 `{{var.key}}`，值为空字符串时不会回退默认值（`undefined/null` 才回退默认）。流程参数里的 `{{event.payload.x}}`、`{{output.x}}` 等由流程引擎渲染。
- 条件 DSL（触发器/步骤 `condition`）：字段路径 `source` / `type` / `payload.x` / `event.payload.x` / `output.x`；操作符 `eq` / `in` / `contains` / `regex` / `exists`；组合 `all` / `any` / `not`。

### 6.13 通知 `ctx.notifications.send`

```ts
await ctx.notifications.send("标题", "正文");
```

经 `ReminderService.notify` 发送：先分发给 `replacesSystemToast: true` 的通道（确认送达就不弹系统 toast），否则弹桌面 toast；再分发给其余已配置的出站通道（例如推送通道插件）。需要 `notify` 权限；返回 `true` 表示已交给提醒服务（不代表每个通道都送达）。用于**低频**提醒，请在插件内自行做去重/频控。

### 6.14 UI 面板 `ctx.ui.registerPanel` + iframe 约定

```ts
ctx.ui.registerPanel({ id: "my-plugin-panel", title: "我的面板", entry: "/ui" });
ctx.routes.register("GET", "/ui", (c) => c.html("<!doctype html>…"));
```

- `entry` 是相对 `/api/plugins/<id>` 的页面路径；manifest 的 `contributes.uiPanels[].entry` 与运行时 `registerPanel({entry})` 二选一（manifest 优先展示）。没有 `entry` 的面板只显示标签、按钮置灰「（无页面）」。
- 工作台插件卡片：插件状态为 `running` 时点击面板标签，宿主渲染同源 iframe（`src=/api/plugins/<id><entry>`，`sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"`），卡片头部提供「刷新面板 / 收起」。
- 面板页面由插件路由返回（`c.html(...)`），是自包含 HTML（内联 CSS/JS 即可），通过同源 `fetch` 调用本插件路由（如 `/api/plugins/<id>/state`）；不要依赖外部 CDN。
- 插件停用或卸载后，对应路由返回 404，工作台会重新拉取插件列表；面板页应自行处理请求失败（显示错误提示）。
- 安全：页面与工作台同源，可以调用任意本机 19821 API；只加载可信插件提供的页面。

### 6.15 助理与摄取桥接

```ts
// 转发到前台助理（会触发 LLM 对话/工具调用）
const { reply, sourceRecordIds } = await ctx.assistant.chat({ message: "理一理今天的进展" });

// 把已落库的记录交给内核摄取管线（L0/L1 抽取 → 关注卡片/日历）
const outcome = await ctx.ingest.processRecord(record.id);   // { updatedFocusId, createdFocusId, calendarEventId, l0MatchedFocusIds, mode }
const queued = await ctx.ingest.enqueueBatch(record.id);     // 群消息防抖批量队列 { l0MatchedFocusIds, skippedLlm }
const result = await ctx.ingest.flushBatch();                // { processed, failed }
```

分别需要 `assistant` / `ingest` 权限。正式会话型通道插件（如聊天机器人）可用它们复用现有对话与抽取链路，而不是另起一套 LLM 调用。

## 7. 职责边界与推荐写法

- **通知**：统一走 `ctx.notifications.send`（→ `ReminderService`）或 `ctx.events.emit` 触发通知流程；不要自己起系统通知通道。
- **记录**：使用 `ctx.store.createRecord` 时 `source` 需是已登记来源（插件连接器/通道 id 自动登记，或内置来源 `web` / `pet_desktop` / `scheduler` / `webhook`）。
- **动作**：外部写操作默认不自动执行；确有需要时显式 `allowAutoApprove()` 并在流程模板中配置非空护栏白名单，同时把外部侧的安全校验（分支/作者/目标白名单等）写在动作或插件内部。
- **去重与频控**：轮询类事件用 `dedupeKey` + `dedupeWindowMs`；定时提醒在插件私有 SQLite 里记录「每个对象每天/每次状态变化最多一次」，避免每次巡检都重复推送。
- **类型导包**：插件源码仅 `import type { ... } from "@assistant/plugin-sdk"`（无运行时依赖）；打包时用 bundler 把其余依赖内联。若插件需要 `zod`（抽取扩展）或第三方库，请在自己的 `package.json` 中声明并打包进单文件。

## 8. 打包限制与升级

- `.aibotplugin` 限制：包体积 ≤ 20MB、文件数 ≤ 500、单文件 ≤ 5MB、解压总大小 ≤ 30MB；会拒绝 `..`、绝对路径、盘符路径、NUL 等。
- 升级：对已安装插件再次 `POST /api/plugins/install` 即可；已启用的插件会自动重新激活新版本；激活失败会保留错误状态并可通过重新 `PUT /config` 或 `enable` 恢复（旧代码目录保留用于回滚）。
- 运行副本机制保证重载立即生效；如果插件在进程外留有连接（WebSocket、SQLite、子进程），请在 `deactivate()` / disposer 中关闭，否则反复启停可能泄漏句柄。
- 调试清理验证：宿主测试里用 `pluginHost.runtimeStats()` 检查 `loadedPlugins/routes/schedules/extractionExtensions/eventHandlers/flowTemplates` 是否在停用后归零（见 `apps/server/src/plugins.test.ts`）。

## 9. 本地调试与测试

```bash
cd apps/assistant
pnpm typecheck                                  # 全 workspace 类型检查
pnpm --filter @aibotnote/server test            # 内核 + 插件宿主测试
pnpm dev                                        # 起内核（19821）
pnpm dev:web                                    # 起工作台开发服务器（代理 /api 到 19821）
```

- 宿主的契约测试在 `apps/assistant/apps/server/src/plugins.test.ts`：用 `createTestApp({ plugins: { dataDir, catalogDir } })` + `pluginHost` 测试安装/配置/启用/禁用/卸载/路由/动作/事件/抽取扩展/流程模板/UI 面板/残留清理。新增通用示例插件时可直接复用它。
- 手工调试建议：
  1. `GET /api/plugins` 看 `status/lastError/panels`；
  2. `GET /api/plugins/<id>/logs?tail=200` 看插件日志；
  3. 插件路由（如 `GET /api/plugins/<id>/state`）暴露内部状态；
  4. 停用插件后确认 `/api/plugins/<id>/<path>` 返回 404、`/api/actions` 中不再出现该插件动作。

## 10. 常见错误排查

| 现象 | 原因 / 处理 |
| :--- | :--- |
| 启用后 status=`error` | 看 `lastError` 或插件日志；常见为 `activate` 抛错（如未配置必填项、初始化数据库/连接失败）、manifest 与目录不一致 |
| `未声明权限：xxx` | 在 manifest.permissions 里加上对应权限（或省略 permissions 全放行） |
| `动作 xxx 必须以插件 id "yyy." 开头` | 动作/事件前缀必须等于 manifest.id |
| `事件 type 必须使用 plugin.<id>.* 命名空间` | 修改事件 type 前缀 |
| `路由重复` / `未知路由 404` | 查同方法同路径是否重复注册；确认路径拼写、方法及是否被保留段占用 |
| `manifest 无效` | 对照 §3 检查 id/version/apiVersion/entry/secrets key 等格式 |
| 更新插件后行为没变 | 确认由 `POST /api/plugins/<id>/reload` 或重新安装/重启触发激活（宿主运行副本按时间戳加载） |
| 面板「（无页面）」 | 没有在 manifest `contributes.uiPanels[].entry` 或 `ctx.ui.registerPanel` 里提供 `entry`，或插件未处于 `running` 状态 |

## 11. 版本与兼容

- `apiVersion` 当前恒为 `1`；宿主会拒绝 `apiVersion !== 1` 的包。
- `engines.assistant` 用极简 semver 范围声明最低宿主版本（如 `>=0.1.0`）。
- 新增宿主 API 时优先保持向后兼容（可选字段/可选参数）；`ctx` 新增成员为可选行为，插件未调用不受影响。
- 插件的配置/密钥结构变化时请提升 `version`，并在插件内对旧配置做默认值兜底（`ctx.config` 会按 manifest 默认值补齐缺失项）。

---

相关文档：根 [README](../README.md)（项目结构/运行模型）、[`apps/assistant/AGENTS.md`](../apps/assistant/AGENTS.md)（内核结构与命令）、[`apps/pet-desktop/AGENTS.md`](../apps/pet-desktop/AGENTS.md)（桌宠开发约定）。
