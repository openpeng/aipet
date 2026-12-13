# AGENTS.md — pet-desktop（小金桌面伴侣）

Tauri 2 + React 19 + TypeScript 的桌面宠物运行时：透明置顶窗口播放 `.petpack` 精灵动画，接收本地 HTTP Webhook 与 Windows 系统通知，按关键词 / 来源规则切换动作，并用气泡与收件箱展示。本目录是仓库唯一的代码主线；项目级说明见 [`../../AGENTS.md`](../../AGENTS.md)。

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
```

无测试框架、无 lint / format 配置。改动后至少跑 `npm run build` 与 `cargo check`；行为改动按文末清单手动验收。

## 进程与窗口模型

- 单进程、双 WebviewWindow：`main`（初始 360×430，启动后按缩放重算，透明 / 无边框 / 置顶 / 不进任务栏）与 `settings`（560×640，默认隐藏，URL `/?window=settings`）。
- `src/main.tsx` 按 query 选择渲染 `App` 或 `SettingsApp`。
- 托盘菜单在 `lib.rs` 构建；除 `quit` 与 `open_settings` 外，其余 id 以 `tray-action` 事件交给前端。
- 本地 HTTP 服务固定 `127.0.0.1:19820`，随应用启动，无鉴权，仅本机可用。

## 前端模块（`src/`）

| 文件 | 职责 |
| --- | --- |
| `App.tsx` | 桌宠全部交互：Canvas 逐帧渲染、点击 / 连点（700ms 内计数）/ 按住 120ms 拖动、气泡队列、收件箱、快捷栏与动作菜单、番茄钟、空闲与深夜行为、巡逻、`global-cursor` 命中测试与鼠标穿透、`.petpack` 拖入热加载 |
| `SettingsApp.tsx` | 设置窗口：缩放、全屏隐藏、静音、互动与作息、勿扰时段、Windows 通知状态、路由规则 CRUD、测试推送 |
| `state/petMachine.ts` | `PetManifest` / `PetStateSpec` 类型；从 manifest 提取动作、分组与快捷栏 |
| `state/settings.ts` | `AppSettings` / `NotifyRule` 类型与默认值；`isQuietNow` 跨零点判断；`formatClock` |
| `styles.css` | 两个窗口共用样式；透明背景设在 `html` / `body` / `#root`，布局类与 `App.tsx` 的像素尺寸耦合 |
| `main.tsx` | 入口，按 `?window=settings` 分流 |

## Rust 模块（`src-tauri/src/`）

| 文件 | 职责 |
| --- | --- |
| `lib.rs` | Builder、全部 `#[tauri::command]`、setup（状态、Webhook、托盘、初始位置）、50ms 光标轮询线程、500ms 全屏检测、设置窗口关闭改为隐藏 |
| `agent.rs` | AI 聊天 P0：复用系统 curl 调 OpenAI 兼容 API（不引 TLS 依赖）、`play_action` function calling、人格提示词 + 记忆只读注入、动作白名单校验、API key 独立文件（只写不读回）；失败返回 Err 由前端降级 |
| `webhook.rs` | 手写 HTTP/1.1：`GET /health`、`POST /notify`、`GET /petpack/active/*`（拒绝 `ParentDir`）；CORS；`/notify` 未指定 action 时先做规则匹配，再 `emit("pet-notify")` |
| `settings.rs` | `AppSettings` / `NotifyRule`（camelCase）、`SettingsState` 持久化、`match_rule`（来源 + 关键词，多个用竖线分隔，顺序命中，默认 `03_开心`）、scale 与 idle 钳制 |
| `petpack.rs` | `PetPackState`、`parse_actions_from_manifest`、ZIP 导入到 `petpacks/<id>`、恢复内置包；`include_str!` 内置 manifest 作为默认动作 |
| `win_notify.rs` | Windows WinRT `UserNotificationListener`：权限查询 / 申请、1.5s 轮询去重、规则匹配、可选移除原生横幅、发 `pet-notify`；非 Windows 为空实现 |
| `window_ctrl.rs` | `apply_pet_scale`（窗口尺寸公式）、`is_foreground_fullscreen`（Win32 前台窗口与显示器矩形比较） |
| `main.rs` | 仅调用 `pet_desktop_lib::run()` |

## IPC 契约

命令：`get_settings` / `save_settings` / `open_settings_window`、`import_petpack` / `reset_bundled_petpack` / `get_active_actions`、`get_win_notify_status` / `enable_win_notify` / `open_windows_notification_settings`、`set_ignore_cursor` / `step_patrol_window`、`open_external`（只放行 `http(s)` / `mailto` / `ms-settings`）、`chat_with_pet` / `has_chat_key` / `set_chat_key`。

事件（Rust → 前端）：

- `pet-notify`：通知载荷，Webhook 与系统通知共用
- `settings-updated`：保存后广播给主窗口
- `actions-updated`：角色包导入 / 还原后更新动作列表
- `tray-action`：托盘菜单 id
- `global-cursor`：`[x, y, inside]`，50ms 一次，仅窗口内或刚离开时发送

## 数据流

1. **Webhook**：`POST /notify` → 解析 `NotifyPayload` → 无 `action` 时用 `match_rule(source, title + body)` 补动作与前缀 → `emit("pet-notify")` → `App.handleNotify` 先入收件箱；勿扰时段就此结束，否则弹气泡 + 提示音 + 切动作。
2. **设置**：设置窗口调 `save_settings` → Rust 钳制并写 JSON → 应用缩放 → `settings-updated` → 主窗口同步 scale / muted。
3. **换肤**：拖入 / 设置窗口 / 市场安装 → Rust 切好 active 后统一 `emit("pack-changed", <id>)`（空串=回内置）→ 主窗口**唯一**在 `pack-changed` 监听器里按 id 加载 `${WEBHOOK_BASE}/petpack/lib/<id>/manifest.json`（内置走 `/petpack/xiaojin`），切动作、弹气泡；其他入口只 `invoke`，不再各自 load。资源 URL 按 id 固定，不用 `/petpack/active/*` 动态别名，避免并发切换时 manifest 与帧来自不同角色。前端 `loadPack` 用递增序号丢弃过期加载结果。
4. **鼠标穿透**：Rust 每 50ms 发全局光标 → 前端判断气泡 / 快捷栏 / 菜单 / 番茄钟 / 收件箱矩形与 Canvas 像素 alpha → 状态变化时调 `set_ignore_cursor`。UI 或角色不透明像素命中时接收鼠标，其余穿透。

## 存储

- 设置：`%LOCALAPPDATA%\com.liudeng.xiaojinpet\settings.json`（`app_local_data_dir`）
- 角色包：同目录 `petpacks/<pack-id>/`
- 收件箱：localStorage `xiaojin.inbox.v1`，最多 80 条
- AI 聊天密钥：`chat_secret.txt`，仅 Rust 侧读写，`get_settings` 永不携带
- 构建产物：`dist/`、`src-tauri/target/`、`src-tauri/gen/`，均被 gitignore，不要手改

## 约定与陷阱

- 跨语言字段一律 camelCase；新增设置项要同时改 `settings.rs` 与 `state/settings.ts` 的类型和默认值，否则解析失败会静默回落默认配置。
- 动作 id 形如 `03_开心`；显示名可被 manifest 的 `label` 覆盖；动作缺失时回退 `00_待机`。
- `petpack.rs` 用 `include_str!("../../public/petpack/xiaojin/manifest.json")` 编译期读取内置包：移动或改名会导致构建失败。
- `apply_pet_scale` 的窗口尺寸（宽 `max(pet + 20, 340)`，高 `92 + pet + 34`）与 `App.tsx` 的 `petPx`、`styles.css` 布局必须一起改。
- `webhook.rs` 的路径穿越防护与 `open_external` 的协议白名单是安全边界，不要放宽。
- 通知不允许绕过 `pushInbox`；动作不允许绕过 `playAction`；不要为了一个功能另起通知通道或计时器。
- Windows 逻辑用 `cfg` 隔离；新增跨平台调用必须在非 Windows 分支给出可编译实现。
- 已知底座缺口：托盘动作写死、位置 / 番茄钟持久化、穿透取像素性能。**换肤持久化与多角色稳定切换已实现**（`pack-changed` 单一通道 + URL 按 id 固定 + 加载序号去重）。详见 [`docs/pet-desktop-roadmap.md`](../../docs/pet-desktop-roadmap.md)，不要误当已实现，也不要重复造轮子。
- 角色包规范与制作流程见 [`docs/integration-guide.md`](../../docs/integration-guide.md) 和 [`docs/pet-animation-pipeline-sop.md`](../../docs/pet-animation-pipeline-sop.md)；本文件只做导航，不复制细节。

## 手动验收清单

- `npm run tauri dev` 起窗，托盘能打开设置。
- `curl http://127.0.0.1:19820/health` 返回 `status: ok` 与动作列表。
- `node ../../scripts/pet-notify.mjs "测试" "hello"` 弹气泡并进入收件箱。
- 修改缩放 / 勿扰 / 规则后立即生效，重启仍保留。
- 拖入 `.petpack` 能换肤，托盘可恢复默认小金。
