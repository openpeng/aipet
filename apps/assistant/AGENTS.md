# apps/assistant — 小金内置助理内核

由 `apps/pet-desktop` 的 Rust 宿主以 sidecar 拉起（Node ≥ 24，`127.0.0.1:19821`，数据目录由 `DATA_DIR` 注入 `<appData>/assistant`）。
**公共仓库/公共安装包只包含通用内核 + 通用示例插件；公司插件不进本目录，在独立私有仓以 `.aibotplugin` 交付。**

## 结构

| 路径 | 职责 |
| :--- | :--- |
| `apps/server/src/index.ts` | 装配内核：Store / PiRouter / IngestPipeline / ExtensionLayer / PluginHost / Reminder / WatchRunner，启动 HTTP 服务 |
| `apps/server/src/app.ts` | Hono 路由：health、records、focuses、calendar、digests、chat、channels、`/api/pet/*`（桌宠输入输出契约）、挂载插件 API 与静态工作台 |
| `apps/server/src/plugins/` | Phase 2 插件宿主：`manifest.ts`（zod 校验 + 引擎兼容）、`config.ts`（配置 schema 校验/密钥补丁）、`host.ts`（安装/启停/卸载/独立目录/ctx 贡献点/路由分发）、`api.ts`（`/api/plugins/*` 管理端点 + 插件自定义路由分发） |
| `apps/server/src/pet/pet-input.ts` | 桌宠统一输入信封 `note / ask / command / signal`：先落库先回 202，异步处理，`GET /api/pet/input/:requestId` 轮询；dedupe |
| `apps/server/src/ingest/ingest-pipeline.ts` | L0/L1 抽取；支持插件 `ctx.extraction.register` 扩展段（合并进同一次 L1 调用） |
| `apps/server/src/actions/`、`flow/`、`events/`、`channels/`、`connectors/`、`watch/` | 事件总线、流程引擎、动作/工具/通道/连接器/探针注册表（均支持运行时注销或插件扩展） |
| `packages/shared/` | 共享类型与 zod schema（`KNOWN_RECORD_SOURCES` 仅内置通用来源，公司来源由插件注册） |
| `packages/plugin-sdk/` | `@assistant/plugin-sdk`：插件作者契约（`PluginContext` / `PluginManifest` / `PluginModule` / `definePlugin` 等，无运行时依赖） |
| `plugins-examples/` | 通用示例插件（`hello`、`http_poller`）：参考实现 + 宿主契约测试夹具；打包后随包放入 `plugins-examples/` 目录 |
| `apps/web/` | 工作台前端（Vite + React + Tailwind）：看板 / 日历 / 记录流 / 整理库 / **插件** / 设置；`?tab=plugins` 直接打开插件页 |
| `flows/`、`channels/` | 通用流程定义/模板与声明式通道示例（不含任何公司流程） |
| `tools/bundle-server.mjs` | esbuild 单文件打包 `build/server.mjs` |
| `tools/pack-plugin.mjs` | 打包 `.aibotplugin`（zip + manifest 校验 + sha256 输出） |

## 插件宿主约定（Phase 2）

> 插件作者文档：`docs/plugin-development-guide.md`（manifest / 权限 / PluginContext API / 路由 / UI 面板 / 流程模板 / 打包与测试）。

- 安装目录：`<DATA_DIR>/plugins/<id>/`（`manifest.json` + `entry`）；数据目录：`<DATA_DIR>/plugin-data/<id>/`（`config.json` / `secrets.json` / `logs/plugin.log` / 插件私有数据库，可由插件自行创建）。
- `.aibotplugin` = zip；安装流程：大小/文件数/路径穿越校验 → manifest 校验（id 正则、`apiVersion=1`、`engines.assistant`、入口存在）→ staging → 原子替换（保留 `.prev` 回滚）→ 写 `installed_plugins` 元数据（默认停用）。
- 启用：把插件目录复制为带时间戳的运行副本 `plugin-data/<id>/runtime/<stamp>/`（禁用/停用后清理），再从副本入口加载（Node ≥ 24 `require()` 加载同步 ESM，经 `process.getBuiltinModule("node:module")` 原生执行，避免打包器/vitest 改写 `file://`，唯一路径同时绕开 ESM 模块缓存 → 升级/重载即加载新代码），调用 `activate(ctx)`；失败会逆序释放已注册项并清理副本、标记 error；禁用/卸载同样调用 `deactivate` 并逆序释放所有 `ctx` 注册项。`runtime` 副本只含代码，不复制 `plugin-data`。
- 贡献点（均归属 pluginId，禁用即释放）：`events.on/emit`（事件 type 必须是 `plugin.<id>.*` 命名空间；`emit` 返回 `{recordId,deduplicated,handled}`，处理器可返回 `{accepted,reason,job}` 透传给调用方）、`connectors.register`、`channels.register`（通道 id 自动登记为记录来源）、`actions.register`（动作 type 必须以 `<id>.` 开头）+ `actions.allowAutoApprove()`（把本插件 provider 加入外部动作自动执行白名单，仍需流程护栏非空，停用即撤销）、`tools.register`（工具名不能与内核保留名冲突）、`routes.register`（挂载 `/api/plugins/<id>/<path>`，保留段 `enable/disable/reload/config/logs`，路径模板支持 `:param` 并经 `c.req.param(name)` 读取）、`schedules.register`（`everyMs >= 50` 或 `at HH:MM`；进程内调度，activate 时重新注册）、`extraction.register`（合并进同一次 L1 调用）、`watch.registerProbe`（注册后可被 `watch.create` 动作使用）、`flows.registerTemplate`（注册流程模板，工作台模板库/套用接口合并展示，停用即释放）、`notifications.send`、`ui.registerPanel`（`entry` 为相对 `/api/plugins/<id>` 的页面路径，如 `/ui`；manifest `contributes.uiPanels[].entry` 同样生效）、`secrets.get`、`fetch`、`assistant.chat`（转发到前台助理）、`ingest.processRecord/enqueueBatch/flushBatch`（桥接内核摄取管线/批量队列）。
- 插件 UI 面板（Phase 4）：工作台「插件」页的插件卡片把每个面板渲染为同源 iframe（`src=/api/plugins/<id><entry>`，`sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"`），仅插件 `running` 且面板有 `entry` 时可打开；卡片头部提供「刷新面板 / 收起」。插件在自身路由里返回 HTML（`c.html(...)`，如 `GET /ui`），页面内直接 `fetch` 本插件 API；未提供 `entry` 的面板显示为「（无页面）」禁用按钮。
- 权限：`manifest.permissions` 为数组时逐项门控（未声明权限的 API 抛 403）；省略则全放行。权限枚举：`store/secrets/network/schedule/routes/events/actions/connectors/channels/tools/extraction/watch/notify/ui-panel/flows/assistant/ingest`。插件是受信代码，不是沙箱。
- `ctx.store` 为内核 Store 的受控类型子集（除通用记录/关注/日历/摘要/待办外，还暴露 `updateRecordExtraction / findRecentByContentHash / findFocusByExternal / upsertExternalLink / applyFocusEvent / listFlowRuns / createWatchJob`），不暴露 db 句柄；插件私有表请用 `ctx.dataDir/plugin.db`（`node:sqlite`）。
- 管理 API（`/api/plugins`）：`GET /`、`GET /catalog`、`POST /install`（JSON `{filename,dataBase64}` 或 raw zip）、`POST /catalog/:id/install`、`POST /:id/enable|disable|reload`、`PUT /:id/config`（`{config?,secrets?}`；密钥只写不读回）、`DELETE /:id?deleteData=1`、`GET /:id/logs?tail=`。
- 已知限制：`schedules` 为进程内调度，不做持久化表（activate 时重新注册）；`runtimeStats()` 可用于诊断/测试禁用后的残留；权限声明不是沙箱（V2 再评估 worker/子进程隔离）。
- 隐私扫描 allowlist（已复核的第三方库/通用别名命中，值由私有 CI 通过 `PRIVACY_ALLOWLIST_TEXT` 注入，不入库）：打包产物中第三方 zip 解码器的同名变量误报（`apps/assistant/build/server.mjs`、`apps/pet-desktop/src-tauri/resources/assistant/server.mjs`），以及 `window_ctrl.rs` 中通用桌面软件别名。

## 命令

```powershell
cd apps/assistant
pnpm install               # Node >= 24
pnpm -r typecheck          # shared / plugin-sdk / server / web 类型检查
pnpm --filter @aibotnote/server test   # 10 个核心 + 8 个插件宿主测试（共 18）
pnpm --filter @aibotnote/web build     # 构建工作台静态资源
node tools/bundle-server.mjs           # esbuild 单文件 server.mjs（build/）
node tools/pack-plugin.mjs <pluginDir> [out.aibotplugin]
```

桌宠侧打包前先运行 `cd apps/pet-desktop; node scripts/prepare-assistant-resources.mjs`（构建 web、bundle server、复制模板与示例插件、随包 Node 24 → `src-tauri/resources/assistant/`）。

## 隐私约束（必须遵守）

- 公司相关插件/代码/域名/账号/真实数据**禁止**进入本目录与公共安装包；公司插件在独立私有仓开发。
- 不复制真实 `data/`、`.env`、日志或备份；`.gitignore` 已忽略 `data/`、`build/`、`.env`、`*.db*`、`plugin-data/` 等。
- 提交/发版前运行 `node ../../scripts/privacy-scan.mjs`（词表通过 `PRIVACY_DENYLIST_FILE` / `PRIVACY_DENYLIST_TEXT`；已复核的第三方库/通用别名通过 `PRIVACY_ALLOWLIST_*` 放行，词表不入库）。
