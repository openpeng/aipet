# AGENTS.md

留灯所（The Afterglow House）原创 IP 仓库。代码主线是唯一应用 `apps/pet-desktop`：Tauri 2 + React 19 + TypeScript 的 Windows 桌面宠物「小金」，配套 Python 精灵图生产脚本与零依赖 Node 提醒 CLI；其余目录是 IP 设定、动画物料与发布产物。

## 仓库结构

- `apps/pet-desktop/` — 桌宠运行时（双窗口 + 托盘 + 本地 HTTP 服务）。模块、IPC 与数据流见 [`apps/pet-desktop/AGENTS.md`](apps/pet-desktop/AGENTS.md)。
- `scripts/` — 动画生产与接入：`build_pet_pack.py`（切帧 / 去背 / 质心对齐 / 打包）、`action_prompts.json`（9 组动作 Prompt）、`pet-notify.mjs`（一行推送提醒）。
- `.github/workflows/build-desktop.yml` — GitHub Actions 打包流：Windows NSIS + macOS（Intel / Apple Silicon）DMG；推送 `v*` 标签发草稿 Release，手动触发仅上传 Artifacts。
- `docs/` — IP 圣经与世界设定、运营方案、3D 交接，以及[接入指南](docs/integration-guide.md)、[动画生产 SOP](docs/pet-animation-pipeline-sop.md)、[桌宠路线图](docs/pet-desktop-roadmap.md)。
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
```

脚本：

```powershell
python scripts/build_pet_pack.py prompts                 # 打印 9 组动作 Prompt
python scripts/build_pet_pack.py pack --imgs <dir> --out <x.petpack> --id <id> --name <name>
node scripts/pet-notify.mjs "构建完成" "耗时 12s" --action 03_开心 --source ci
```

## 约定

- 界面文案与注释用中文，标识符用英文。
- Rust → TS 的 JSON 一律 `#[serde(rename_all = "camelCase")]`，字段与 `src/state/settings.ts` 对齐。
- 通知统一先入收件箱再展示；动作统一走 `playAction`，不另起计时器。
- `.petpack` 新增字段必须可选，旧角色包不改也能跑。
- Windows 专有逻辑放 `#[cfg(target_os = "windows")]` 后，保持 macOS 可编译。
- 运行时依赖只保留 Tauri + React；不引入 UI 框架、状态库或后端服务。
- 先复用现有链路与文档；新增模块前读应用级 AGENTS.md 的模块表与路线图里的「底座缺口」。

## 验证现状

- 无自动化测试、无 lint / format 配置。静态检查只有 `npm run build` 内的 `tsc` 与手动的 `cargo clippy`。
- 行为改动需手动跑客户端验证：`/health`、`/notify`、设置持久化、拖入 `.petpack`。
- 目录或命令变化时同步更新本文件。
