# AGENTS.md

留灯所（The Afterglow House）原创 IP 仓库。代码主线是唯一应用 `apps/pet-desktop`：Tauri 2 + React 19 + TypeScript 的 Windows 桌面宠物「小金」——播放 `.petpack` 精灵动画，接收本地 Webhook 与 Windows 系统通知，并带 AI 聊天与长期记忆。其余目录是 IP 设定、动画物料与发布产物。

## 仓库结构

- `apps/pet-desktop/` — 桌宠运行时（双窗口 + 托盘 + 本地 HTTP 服务 + AI Agent）。模块、IPC 与数据流见 [`apps/pet-desktop/AGENTS.md`](apps/pet-desktop/AGENTS.md)。
- `apps/assistant/` — 内置助理内核（由 pet-desktop 的 Rust 宿主以 sidecar 拉起，Node ≥ 24；`127.0.0.1:19821`）：通用内核（记一记/关注/日历/理一理/流程/通道/通知）＋ `/api/pet/*` 桌宠双向契约 ＋ **Phase 2 插件宿主**（`@assistant/plugin-sdk`、`/api/plugins/*`、独立目录 `plugins/<id>/` 与 `plugin-data/<id>/`、`.aibotplugin` 安装/卸载、通用示例插件 `plugins-examples/`）。不含任何公司插件与公司标识（公司能力在独立私有插件仓，Phase 3 交付）。模块与插件契约见 [`apps/assistant/AGENTS.md`](apps/assistant/AGENTS.md)；`scripts/privacy-scan.mjs` 是隐私/密钥门禁。
- `scripts/` — 动画生产与接入：`build_pet_pack.py`（切帧 / 去背 / 质心对齐 / 打包 / `check` 自检）、`action_prompts.json`（12 组动作 Prompt，含 `10_害羞` / `14_招手` / `15_递东西`）、`pet-notify.mjs`（一行推送提醒）。
- `.github/workflows/build-desktop.yml` — GitHub Actions 打包流：Windows（NSIS 安装包 + 免安装 zip）、macOS（Intel / Apple Silicon 各一份 DMG）；推送 `v*` 标签创建草稿 Release，手动触发只上传 Artifacts。
- `docs/` — IP 圣经与世界设定、运营方案、3D 交接，以及[接入指南](docs/integration-guide.md)、[动画生产 SOP](docs/pet-animation-pipeline-sop.md)、[桌宠路线图](docs/pet-desktop-roadmap.md)（含进度记录与设计边界）。
- `poc-pet-animation/dist/xiaojin-v1.petpack` — 可直接拖入客户端的示例角色包。
- `assets/`、`production/`、`releases/`、`requests/`、`archive/`、根 `index.html` — IP 物料与落地页，已被 `.gitignore` 忽略，只存在于本地；不要当作仓库事实，也不要提交。

## 命令（Windows PowerShell）

应用：

```powershell
cd apps/pet-desktop
npm install
npm run tauri dev                      # 开发；自动启动 Vite（1420）
npm run tauri build -- --bundles nsis  # 打 Windows 安装包
npm run build                          # tsc 类型检查 + 前端构建
```

Rust：

```powershell
cd apps/pet-desktop/src-tauri
cargo check
cargo clippy
cargo test                             # 17 个纯逻辑单测，不需要网络与 GUI
cargo test -- --ignored --nocapture    # 真实 LLM 链路冒烟，需本机已配 key
```

脚本：

```powershell
python scripts/build_pet_pack.py prompts                    # 打印动作 Prompt
python scripts/build_pet_pack.py check --pack <x.petpack>   # 打包前自检语义字段
python scripts/build_pet_pack.py pack --imgs <dir> --out <x.petpack> --id <id> --name <name>
node scripts/pet-notify.mjs "构建完成" "耗时 12s" --action 03_开心 --source ci
```

## 约定

- 界面文案与注释用中文，标识符用英文。
- Rust → TS 的 JSON 一律 `#[serde(rename_all = "camelCase")]`，字段与 `src/state/settings.ts` 对齐。
- 三条单一通道，不要绕过：通知先入收件箱再展示、动作走 `playAction`、换肤走 `pack-changed`。不要为单个功能另起通知通道、计时器或加载路径。
- `.petpack` 新增字段必须可选，旧角色包不改也能跑；新增动作必须带 `description` / `tags`，否则 AI 只能按 id 猜。
- Windows 专有逻辑放 `#[cfg(target_os = "windows")]` 后，保持 macOS 可编译。
- 运行时依赖：桌宠前端只保留 Tauri + React + 官方插件（`tauri-plugin-global-shortcut`），不引入 UI 框架/状态库/TLS 依赖（HTTP 走系统 curl）。内置助理是随包 sidecar（`apps/assistant`，Node ≥ 24，`node:sqlite`），公共包只带通用内核，公司能力以 `.aibotplugin` 插件私发。
- 先复用现有链路与文档；改模块前读应用级 AGENTS.md 的模块表，取舍与排期看路线图，不要重复造轮子。

## 验证现状

- 前端无测试框架、无 lint / format 配置，静态检查只有 `npm run build` 内的 `tsc`。
- Rust 有 17 个纯逻辑单测（`agent` / `memory` / `petpack`），`cargo test` 全绿；另有 1 个 `#[ignore]` 的真实链路冒烟。
- 行为改动需手动跑客户端验收：`/health`、`/notify`、设置持久化、拖入与切换 `.petpack`、AI 聊天降级。
- 目录或命令变化时同步更新本文件。
