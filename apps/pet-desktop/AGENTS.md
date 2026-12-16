# AGENTS.md — pet-desktop（小金桌面伴侣）

Tauri 2 + React 19 + TypeScript 的桌面宠物运行时：透明置顶窗口播放 `.petpack` 精灵动画，接收本地 HTTP Webhook 与 Windows 系统通知，按关键词 / 来源规则切换动作，并用气泡与收件箱展示；另有 AI 聊天（function calling 选动作）、三层生命周期的长期记忆、皮肤库与市场、L2 状态与 L4 仪式。本目录是仓库唯一的代码主线；项目级说明见 [`../../AGENTS.md`](../../AGENTS.md)。

## 运行与验证

```powershell
cd apps/pet-desktop
npm install
npm run tauri dev                       # 开发；自动起 Vite（1420）
npm run tauri build -- --bundles nsis   # Windows 安装包
npm run build                           # tsc 类型检查 + 前端构建
cd src-tauri
cargo check
cargo clippy
cargo test                              # 17 个纯逻辑单测，无需网络 / GUI
cargo test -- --ignored --nocapture     # 真实 LLM 冒烟，需本机已配 key
```

前端无测试框架、无 lint / format 配置。改动后至少跑 `npm run build` 与 `cargo check`；碰 `agent.rs` / `memory.rs` / `petpack.rs` 再跑 `cargo test`；行为改动按文末清单手动验收。

## 进程与窗口模型

- 单进程、双 WebviewWindow：`main`（初始 360×430，启动后按缩放重算，透明 / 无边框 / 置顶 / 不进任务栏）与 `settings`（560×640，默认隐藏，URL `/?window=settings`，关闭改为隐藏）。
- **单实例**：Webhook 端口 `19820` 绑定失败即判定已有实例，走 `POST /activate` 唤醒旧窗口后 `exit(0)`。所以改端口或启动顺序要连带看这条链路。**只有首实例**会在拿到 19820 后启动内置助理 sidecar（Node 24，`127.0.0.1:19821`，由 `assistant.rs` 托管；若 19821 已被占用则不重复启动）。
- `src/main.tsx` 按 query 选择渲染 `App` 或 `SettingsApp`。
- 托盘菜单由 `build_tray_menu` 按当前角色包动作动态生成（导入新包后可点）；除 `quit` / `open_settings` / `toggle_hide` 外，其余 id 以 `tray-action` 事件交给前端。
- 全局快捷键 `Ctrl+Shift+H` 切换隐身（`tauri-plugin-global-shortcut`），隐身时通知只入收件箱。
- 本地 HTTP 服务固定 `127.0.0.1:19820`，随应用启动，无鉴权，仅本机可用。

## 前端模块（`src/`）

| 文件 | 职责 |
| --- | --- |
| `App.tsx` | 桌宠全部交互：Canvas 逐帧渲染与镜像、点击 / 连点（700ms）/ 按住 120ms 拖动、气泡队列、收件箱、动态快捷栏（推荐 + 常用 + quickBar）与分页动作菜单、番茄钟（只存结束时间）、空闲与深夜行为、L2 状态（心情 / 精力 / 粘人度）、L4 仪式、L3 记忆召回、巡逻、`global-cursor` 命中测试与穿透、AI 聊天输入框、`.petpack` 拖入 |
| `SettingsApp.tsx` | 设置窗口，四个 Tab：外观 / 皮肤（皮肤库 + 市场）/ 互动（互动作息 + 记忆 + AI 聊天）/ 通知与规则 |
| `state/petMachine.ts` | `PetManifest` / `PetStateSpec` / `ActionItem` 类型；动作提取与分组；`getSpeakerName`（speaker → name 去括号 → 小金）；`InstalledPack` / `MarketPack` |
| `state/settings.ts` | `AppSettings` / `NotifyRule` 类型与默认值（须与 `settings.rs` 一致）；`isQuietNow` 跨零点判断；`formatClock` |
| `styles.css` | 两窗口共用样式；透明背景设在 `html` / `body` / `#root`，布局类与 `App.tsx` 像素尺寸耦合 |
| `main.tsx` | 入口，按 `?window=settings` 分流 |

前端本地存储：`xiaojin.inbox.v1`（收件箱，80 条）、`xiaojin.stats.v2`（L2 状态与仪式日期）、`xiaojin.actionUsage.v1`（动作点击计数，用于快捷栏排序）。

## Rust 模块（`src-tauri/src/`）

| 文件 | 职责 |
| --- | --- |
| `lib.rs` | Builder、全部 `#[tauri::command]`、setup（状态、单实例、Webhook、托盘、初始位置与位置记忆、快捷键）、50ms 光标轮询线程 + 500ms 全屏检测、`refresh_tray`、`position_is_reachable`、`http_get_text` / `download_to_temp`（走系统 curl） |
| `assistant.rs` | 内置助理 sidecar 管理：解析开发/随包启动方式、注入 `DATA_DIR` 与统一 LLM env（key 来自 `chat_secret.txt`，不进命令行）、状态/重启/退出回收、离线待发队列 `pending_inputs.json`（5s 轮询补投）、打开 `workspace` 工作台窗口；设置页「内置助理与插件」可嵌入工作台插件页（`/?tab=plugins`） |
| `webhook.rs` | 手写 HTTP/1.1：`GET /health`、`POST /notify`、`POST /activate`（单实例唤醒）、`GET /petpack/active/*`、`GET /petpack/lib/<id>/*`（id 白名单 + 拒绝 `ParentDir`）；CORS；`content_type_for` 覆盖 webp / png / mp3 等 |
| `settings.rs` | `AppSettings` / `NotifyRule`（camelCase）、`SettingsState` 持久化、`match_rule`（来源 + 关键词，多个用竖线分隔，顺序命中，默认 `03_开心`）、scale 与 idle 钳制 |
| `agent.rs` | AI 聊天：复用系统 curl 调 OpenAI 兼容 `/chat/completions`（`-H @file` 传 key，不进命令行）、单一工具 `play_action` + 动作白名单、人格提示词 + 记忆只读注入、`MAX_TOKENS=900` / `TIMEOUT_SEC=20`、正文为空时按 `tags` 兜一句台词、HTTP 状态码映射中文提示 |
| `memory.rs` | 记忆：`MemoryItem`（kind / weight / tier / corrected）、`MemoryState` 持久化、24h 去重累加权重、`maintain_at` 按 7 / 30 / 90 天做摘要聚合与自然遗忘、`update_text` 纠正后不再被聚合改写 |
| `petpack.rs` | `PetPackState`（`active_dir` / `active_id` / `active_actions`）、`active_pack.json` 恢复、`parse_actions_from_manifest`（含 `description` / `tags`）、`parse_persona_from_manifest`（`speaker` / `persona`）、ZIP 导入、`list_packs` / `activate_pack` / `delete_pack`、`safe_pack_id`；`include_str!` 内置 manifest 作为默认 |
| `win_notify.rs` | Windows WinRT `UserNotificationListener`：权限查询 / 申请、1.5s 轮询去重、规则匹配、可选移除原生横幅、发 `pet-notify`；非 Windows 为空实现 |
| `window_ctrl.rs` | `apply_pet_scale`（窗口尺寸公式）、`is_foreground_fullscreen`（Win32 前台窗口与显示器矩形比较） |
| `main.rs` | 仅调用 `pet_desktop_lib::run()` |

## IPC 契约

- 设置：`get_settings` / `save_settings` / `open_settings_window`
- 皮肤：`import_petpack` / `reset_bundled_petpack` / `get_active_actions` / `get_active_pack_id` / `list_packs` / `activate_pack` / `delete_pack` / `fetch_market_catalog` / `install_pack_from_url`
- 通知：`get_win_notify_status` / `enable_win_notify` / `open_windows_notification_settings`
- 窗口：`set_ignore_cursor` / `step_patrol_window` / `toggle_pet_visible` / `set_pomodoro_ends_at`
- 助理（内置 sidecar，§3.8 契约）：`assistant_health` / `assistant_send_note`（POST `/api/pet/input`，离线入 `pending_inputs.json` 队列）/ `assistant_input_result`（轮询 `/api/pet/input/:requestId`）/ `assistant_status` / `assistant_restart` / `open_workspace_window`
- 记忆：`memory_add` / `memory_list` / `memory_update` / `memory_delete` / `memory_clear` / `memory_mark_recalled`
- AI：`chat_with_pet` / `has_chat_key` / `set_chat_key`
- 外链：`open_external`（只放行 `http(s)` / `mailto` / `ms-settings`，并拒绝 `" ' \r \n < > | ^`）

事件（Rust → 前端）：

- `pet-notify`：通知载荷，Webhook 与系统通知共用
- `settings-updated`：保存后广播给主窗口
- `actions-updated`：动作列表变化（角色包导入 / 切换 / 还原）
- `pack-changed`：**换肤唯一通道**，载荷为角色 id，空串 = 回内置
- `tray-action`：托盘菜单 id
- `global-cursor`：`[x, y, inside]`，50ms 一次，仅窗口内或刚离开时发送
- `system-idle`：系统空闲秒数（距上次键鼠输入），5s 一次、变化 ≥1s 才发；前端据此区分「在忙（<60s）/ 在座没动 / 离开座位（≥300s）」，是空闲陪伴行为的主判据
- `pet-hidden` / `pet-restored`：隐身或全屏隐藏 / 恢复，前端据此抑制气泡、恢复时汇报积压条数

## 数据流

1. **Webhook 通知**：`POST /notify` → 解析 `NotifyPayload` → 无 `action` 时用 `match_rule(source, title + body)` 补动作与前缀 → `emit("pet-notify")` → `App.handleNotify` 先入收件箱并更新 L2 状态（生气类计失败次数）；勿扰或隐身就此结束，否则弹气泡 + 提示音 + 切动作。
2. **设置**：设置窗口调 `save_settings` → Rust 钳制并写 JSON → 应用缩放 → `settings-updated` → 主窗口同步。窗口位置与番茄钟由 Rust 单独维护，`save_settings` 会保留这两个字段，避免前端整包保存覆盖。
3. **换肤**：拖入 / 设置窗口 / 市场安装 → Rust 切好 active 并持久化 `active_pack.json` → 统一 `emit("pack-changed", <id>)` → 主窗口**唯一**在 `pack-changed` 监听器里按 id 加载 `${WEBHOOK_BASE}/petpack/lib/<id>/manifest.json`（内置走 `/petpack/xiaojin`），切动作、弹气泡；其他入口只 `invoke`，不再各自 load。资源 URL 按 id 固定，不用 `/petpack/active/*` 动态别名，避免并发切换时 manifest 与帧来自不同角色。前端 `loadPack` 用递增序号丢弃过期结果。
4. **AI 聊天**：双击（`chatEnabled` 时）弹输入框 → `chat_with_pet` → `agent.rs` 组提示词（speaker / persona / 动作语义清单 / 最多 2 条记忆）→ curl 调模型 → 返回 `{reply, action}` → 前端 `say` + `playAction`；任何失败把原因写进气泡并回退委屈动作。
5. **记忆**：前端在仪式与互动里 `memory_add`（熬夜 / 连续失败 / 番茄钟 ×3 等）；召回每天最多一次，白天、长时间空闲、非勿扰时 `memory_list` 取权重最高的一条，`memory_mark_recalled` 记录；设置页可纠正 / 忘掉 / 清空。
6. **鼠标穿透**：Rust 每 50ms 发全局光标 → 前端判断气泡 / 快捷栏 / 菜单 / 番茄钟 / 收件箱 / 聊天框矩形，再按当前帧的 alpha 遮罩（`getAlphaMask` 按 URL 缓存）判定角色像素 → 状态变化时调 `set_ignore_cursor`。UI 或角色不透明像素命中时接收鼠标，其余穿透。
7. **空闲陪伴**：Rust 每 5s 发 `system-idle`（系统空闲秒数）→ 前端空闲 tick（4s）分四档：在忙（<60s）只换动作不出声；番茄钟期间 5 分钟一次静默小动作；离开座位（≥300s）自动睡觉；在座没动才允许独白。独白受预算约束（间隔 ≥10 分钟、每小时 ≤3 句、每天 ≤20 句），勿扰 / 隐身 / 气泡占用时一律跳过。离开 ≥5 分钟回来会欢迎一次（30 分钟冷却），连续在座 50 分钟走 `handleNotify` 提醒久坐（每小时 ≤1 次）。

## 存储

- 设置：`%LOCALAPPDATA%\com.liudeng.xiaojinpet\settings.json`（`app_local_data_dir`）
- 助理数据：同目录 `assistant/`（`aibotnote.db`、`backups/`、`logs/server.log`、`pending_inputs.json`；Phase 2 起 `plugins/<id>/` 与 `plugin-data/<id>/`）；随包资源 `src-tauri/resources/assistant/`（由 `scripts/prepare-assistant-resources.mjs` 生成，不入库）
- 角色包：同目录 `petpacks/<pack-id>/`；当前皮肤记录在同目录 `active_pack.json`
- 记忆：同目录 `memory.json`
- AI 密钥：同目录 `chat_secret.txt`，只写不读回前端，`get_settings` 永不携带
- 收件箱 / L2 状态 / 动作计数：localStorage（键名见前端模块表）
- 构建产物：`dist/`、`src-tauri/target/`、`src-tauri/gen/`，均被 gitignore，不要手改

## 约定与陷阱

- 跨语言字段一律 camelCase；新增设置项要同时改 `settings.rs` 与 `state/settings.ts` 的类型和默认值，否则解析失败会静默回落默认配置。
- 动作 id 形如 `03_开心`；显示名可被 manifest 的 `label` 覆盖；动作缺失时回退 `00_待机`。AI 只能选当前角色包里的动作，白名单校验在 `agent.rs`。
- 定时提醒：数据存 `settings.reminders`（间隔分钟 `intervalMin` + 生效时段 `windowStart/End`，留空或起≥止=全天），由 `App.tsx` 的 10s 轮询进入时段后按间隔触发，直接调 `handleNotify` 复用整条通知链路（勿扰 / 隐身自动只入收件箱）；最近触发时间存 localStorage `xiaojin.reminderLastFired.v1`（id → epoch ms，首次从「现在或当天窗口起点」起算一个间隔）。不要另起 Rust 定时器、通知通道或第二轮实现。
- 新增动作必须写 `description` 与 `tags`（`python scripts/build_pet_pack.py check` 会校验），否则模型只能按 id 猜，表现为「不管说什么都回待机」。`tags` 同时驱动跨角色包的兜底台词与快捷栏推荐。
- `scripts/action_prompts.json` 已有 12 组动作 Prompt，但内置包目前只落地 9 个动作：`10_害羞` / `14_招手` / `15_递东西` 只有 Prompt 与语义，尚未出帧。补美术后直接加进 `manifest.json` 即可，无需改代码。
- `petpack.rs` 用 `include_str!("../../public/petpack/xiaojin/manifest.json")` 编译期读取内置包：移动或改名会导致构建失败。
- `apply_pet_scale` 的窗口尺寸（宽 `max(pet + 20, 340)`，高 `92 + pet + 34`）与 `App.tsx` 的 `petPx`、`styles.css` 布局必须一起改。
- `webhook.rs` 的路径穿越防护、`safe_pack_id`、`open_external` 的协议白名单、`ensure_api_url` 的 http(s) 限制都是安全边界，不要放宽。
- 通知不允许绕过 `pushInbox`；动作不允许绕过 `playAction`；换肤不允许绕过 `pack-changed`；不要为了一个功能另起通知通道、计时器或加载路径。
- AI 侧硬约束：key 不进渲染进程、不进命令行、不进 `settings.json`；记忆只读注入且最多 2 条；不做多轮上下文与流式；推理类模型要留足 `max_tokens`（正文为空会只剩 `tool_calls`）。
- Windows 逻辑用 `cfg` 隔离；新增跨平台调用必须在非 Windows 分支给出可编译实现。
- 路线图 §3 的底座缺口已全部修复（单实例、换肤持久化、动态托盘、位置 / 番茄钟记忆、alpha 遮罩缓存、一键隐身）；后续排期与「明确不做」见 [`docs/pet-desktop-roadmap.md`](../../docs/pet-desktop-roadmap.md)，不要重复造轮子。
- 角色包规范、语义字段与制作流程见 [`docs/integration-guide.md`](../../docs/integration-guide.md) 和 [`docs/pet-animation-pipeline-sop.md`](../../docs/pet-animation-pipeline-sop.md)；本文件只做导航，不复制细节。

## 手动验收清单

- `npm run tauri dev` 起窗，托盘能打开设置；再启动一次不会出现第二只，而是唤醒已有窗口。
- `curl http://127.0.0.1:19820/health` 返回 `status: ok` 与动作列表。
- `node ../../scripts/pet-notify.mjs "测试" "hello"` 弹气泡并进入收件箱。
- 修改缩放 / 勿扰 / 规则后立即生效，重启仍保留；拖动后的窗口位置重启也在。
- 皮肤库能切换、删除，重启保持；市场目录能拉取并直链安装。
- 开启 AI 聊天后双击能对话并播动作；未配 key / 断网 / 超时给出可读原因。
- 记忆页能看到记录，纠正后不被聚合改写，清空后不再召回。
- `Ctrl+Shift+H` 隐身，期间通知只入收件箱，恢复时汇报积压条数。
- 空闲陪伴：敲键盘时它只换动作不出声；停手 3 分钟后会偶尔说一句（≤3 句/小时）；离开 5 分钟以上回来会打招呼；连续在座 50 分钟提醒久坐一次。
- 拖入 `.petpack` 能换肤，托盘动作随新包更新，可恢复默认小金。
