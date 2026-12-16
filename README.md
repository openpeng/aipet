# AIPet — 个性化 AI 桌面宠物与智能提醒官

基于 **Tauri 2 + React + Rust** 构建的轻量级桌面伴侣，打通 **AI 角色动画生成流水线（`.petpack`）**、**桌面智能提醒**（本地 HTTP Webhook + Windows 系统通知接管）与**内置 AI 助理内核**（Node 24 sidecar：事件总线 / 流程引擎 / 动作 / 通道 / 插件宿主）。

## 核心特性

### 桌宠运行时（`apps/pet-desktop`）

- 透明无边框置顶窗体 + 50ms 全局坐标轮询实现**像素级鼠标穿透**（不遮挡下方办公软件，悬停角色即可拖动/交互）。
- **会互动的桌宠**：点一下开心、连点三下委屈、连点四下生气、双击说话；空闲时自己吃饭/跳舞，深夜自动睡觉；鼠标靠近会看向你，停在小金头上会被摸头。动作可带角色包自定义音效。
- **有状态的陪伴**：心情 / 精力 / 粘人度会随互动和时间变化，累了更爱睡、心情差会先委屈；早安、收工、深夜劝睡各有一句，勿扰时自动跳过。
- **会记事**：记住熬夜、连续失败与番茄钟这类「值得记的小事」，每天最多主动提一次；设置里能看到它记得什么，也能逐条忘掉。
- **工作场景友好**：`Ctrl+Shift+H` 一键隐身，隐身期间通知只进收件箱、不出声不弹窗；导入的角色包与窗口位置重启后都还在。
- **全屏勿扰自动隐藏**：检测到全屏游戏、视频或演示时自动隐藏，退出后恢复。
- **宠物独立缩放**：支持 `55% ~ 150%` 自由调节小金大小，同时保持提醒气泡 100% 清晰字号。
- **本地 HTTP Webhook（`127.0.0.1:19820`）**：`POST /notify` 支持指定动作、来源标识与气泡快捷按钮，并可按「关键词 + 来源」规则自动路由。
- **通知不再互相覆盖**：气泡队列依次弹出，📬 收件箱保留最近 80 条；勿扰时段只收通知不打扰。
- **Windows 通知接管**：内置 WinRT `UserNotificationListener`（`#[cfg(target_os = "windows")]` 隔离，支持 macOS 跨平台编译），可接管系统通知并支持自动清除原生横幅。
- **皮肤库与市场**：设置里统一管理已安装皮肤，一键切换、删除、重启保留；支持可配置的 JSON 市场目录与 `.petpack` 直链安装。
- **`.petpack` 拖入热加载 & 番茄钟**：把 `.petpack` 文件直接拖到小金身上即可换肤。

### 内置助理内核（`apps/assistant`）

- **随桌宠自动启动**：由 Rust 宿主以 sidecar 拉起（Node 24，`127.0.0.1:19821`），只有拿到 `19820` 端口的首实例才启动；端口已被占用时视为外部实例直接复用。退出桌宠时一并回收。
- **单一事件链路**：所有外部入口（Webhook / 通道 / 插件 / 定时器 / 巡检）统一归一化为事件，经 `EventBus` 派发到流程引擎；动作、通道、连接器、探针、流程模板均可运行时注册/注销。
- **异步输入契约**：`POST /api/pet/input`（`note / ask / command / signal`）先落库先回 `202 + requestId`，异步处理，`GET /api/pet/input/:requestId` 轮询结果；`dedupeKey` 24h 去重。
- **插件宿主（V1）**：`.aibotplugin`（zip）安装 → manifest 校验 → 原子替换（保留 `.prev` 回滚）；默认停用，启用时复制带时间戳的运行副本加载（升级/重载立即生效）；禁用/卸载逆序释放全部注册项。插件是受信代码，权限声明用于宿主 API 门控与安装前展示，**不是沙箱**。
- **工作台**：内置 Web 工作台（看板 / 日历 / 记录流 / 整理库 / 插件 / 设置），看板顶部内嵌「待确认动作」，设置页内嵌「流程管理」；支持插件 UI 面板以同源 iframe 内嵌渲染。
- **隐私优先**：公共仓库只包含通用内核与通用示例插件；公司业务能力以私有插件形式单独交付，不进入本仓库或公共安装包。

### AI 角色动画生产工具链（`scripts/`）

- [action_prompts.json](scripts/action_prompts.json)：沉淀 9 组标准动作的防漂移 Prompt 模版。
- [build_pet_pack.py](scripts/build_pet_pack.py)：支持精灵图切分、外围 Flood-Fill 防误抠、躯干质心防抖对齐、`.petpack` 打包及 uTools 鱼宠格式导出。

## 目录结构

```text
liudeng-ip/
├── apps/
│   ├── pet-desktop/                    # 桌宠运行时（Tauri 2 + React 19 + Rust）
│   │   ├── src/                        # 前端
│   │   │   ├── App.tsx                 # 桌宠主窗口：Canvas 逐帧渲染、点击/拖动、气泡队列、
│   │   │   │                           #   收件箱、快捷栏、番茄钟、空闲与深夜行为、L2 状态、L4 仪式、
│   │   │   │                           #   鼠标穿透命中测试、AI 聊天输入、.petpack 拖入
│   │   │   ├── SettingsApp.tsx         # 设置窗口：外观 / 皮肤（库 + 市场）/ 互动（作息 + 记忆 + AI）/
│   │   │   │                           #   通知与规则 / 内置助理与插件
│   │   │   ├── main.tsx                # 入口，按 ?window=settings 分流
│   │   │   ├── styles.css              # 两窗口共用样式（透明背景在 html/body/#root）
│   │   │   ├── components/PetIcons.tsx
│   │   │   └── state/
│   │   │       ├── petMachine.ts       # 角色包类型、动作提取与分组、speaker 解析
│   │   │       └── settings.ts         # 设置类型与默认值（须与 settings.rs 一致）
│   │   ├── public/petpack/xiaojin/     # 内置角色包（manifest.json + frames/）
│   │   ├── scripts/
│   │   │   └── prepare-assistant-resources.mjs  # 构建并装配随包助理资源（web + server.mjs + Node + 模板 + 示例插件）
│   │   ├── src-tauri/
│   │   │   ├── src/
│   │   │   │   ├── lib.rs              # Builder、全部 #[tauri::command]、setup（单实例 / Webhook / 托盘 /
│   │   │   │   │                       #   快捷键 / 光标轮询 / 全屏检测）、http 辅助
│   │   │   │   ├── assistant.rs        # 内置助理 sidecar 管理：启动/健康/重启/退出回收、env 注入、
│   │   │   │   │                       #   离线待发队列、工作台窗口
│   │   │   │   ├── agent.rs            # 桌宠 AI 聊天（function calling 选动作）
│   │   │   │   ├── memory.rs           # 三层生命周期长期记忆
│   │   │   │   ├── petpack.rs          # 角色包解析 / ZIP 导入 / 切换 / 删除
│   │   │   │   ├── settings.rs         # 设置持久化与规则匹配
│   │   │   │   ├── webhook.rs          # 手写 HTTP/1.1 服务（19820）
│   │   │   │   ├── win_notify.rs       # Windows 系统通知监听（非 Windows 为空实现）
│   │   │   │   └── window_ctrl.rs      # 缩放、全屏检测、桌面软件别名映射
│   │   │   ├── resources/assistant/    # 随包助理资源（由脚本生成，产物不入库）
│   │   │   ├── capabilities/           # Tauri 权限声明
│   │   │   ├── icons/ · msix/          # 图标与 MSIX 稀疏包
│   │   │   ├── tauri.conf.json         # 窗口（main / settings / workspace）、bundle.resources
│   │   │   └── Cargo.toml
│   │   ├── index.html · vite.config.ts · tsconfig.json · package.json
│   │   └── AGENTS.md                   # 桌宠开发约定与验收清单
│   │
│   └── assistant/                      # 内置助理内核（pnpm workspace，Node ≥ 24）
│       ├── apps/
│       │   ├── server/src/
│       │   │   ├── index.ts            # 装配：Store / PiRouter / Ingest / ExtensionLayer / PluginHost /
│       │   │   │                       #   Reminder / WatchRunner，启动 HTTP 服务
│       │   │   ├── app.ts              # Hono 路由：health、records、focuses、calendar、digests、chat、
│       │   │   │                       #   channels、/api/pet/*、挂载插件 API 与静态工作台
│       │   │   ├── config.ts           # 环境变量配置（DATA_DIR / LLM_* / 端口 / 目录）
│       │   │   ├── extensions.ts       # 扩展层装配（连接器 / 事件总线 / 流程引擎 / 动作 / 通道）
│       │   │   ├── actions/            # 动作注册表（内置动作 + 插件动作）
│       │   │   ├── agent/              # 前台助理（理一理、工具调用）
│       │   │   ├── api/                # 扩展层 HTTP API（流程 / 待确认动作 / 模板）
│       │   │   ├── calendar/           # iCalendar 导出
│       │   │   ├── channels/           # 通道契约与内置通道（本地通知 / 桌宠 / 定时器 / 声明式 Webhook）
│       │   │   ├── connectors/         # 连接器契约与注册表（来源登记）
│       │   │   ├── db/                 # SQLite schema 与 Store 仓储
│       │   │   ├── events/             # 事件总线（去重 / 分发）
│       │   │   ├── flow/               # 流程引擎、条件 DSL、YAML、模板库
│       │   │   ├── ingest/             # L0 规则 / L1 抽取 / L2 批量队列（支持插件抽取扩展段）
│       │   │   ├── llm/                # OpenAI 兼容客户端（L1 抽取 / L3 对话）
│       │   │   ├── notify/             # 提醒服务（日程 / 下班 / 超时，出站通道动态获取）
│       │   │   ├── pet/                # 桌宠输入输出契约（note/ask/command/signal）
│       │   │   ├── plugins/            # 插件宿主：manifest 校验、配置与密钥、安装/启停/路由分发
│       │   │   └── watch/              # 巡检框架（探针可插拔）与调度
│       │   └── web/src/                # 工作台（Vite + React + Tailwind）
│       │       ├── App.tsx · api.ts · format.ts · index.css · main.tsx
│       │       └── components/         # 看板 / 日历 / 记录流 / 聊天 / 流程与待确认动作 / 通道 / 插件管理
│       ├── packages/
│       │   ├── shared/                 # 共享类型与 zod schema（来源注册表等）
│       │   └── plugin-sdk/             # @assistant/plugin-sdk：插件作者契约（无运行时依赖）
│       ├── plugins-examples/           # 通用示例插件（hello / http_poller），也是宿主契约测试夹具
│       ├── flows/                      # 通用流程定义与模板（不含任何公司流程）
│       ├── channels/                   # 声明式通道示例（channels.yaml）
│       ├── tools/
│       │   ├── bundle-server.mjs       # esbuild 单文件打包 build/server.mjs
│       │   └── pack-plugin.mjs         # 打包 .aibotplugin（zip + 校验 + sha256）
│       ├── pnpm-workspace.yaml · package.json · tsconfig.base.json
│       └── AGENTS.md                   # 内核结构、插件契约、命令与隐私约束
│
├── scripts/                            # 动画生产工具链与运维脚本
│   ├── action_prompts.json             # 9 组动作标准 Prompt 模版库
│   ├── build_pet_pack.py               # 切分、去背、质心对齐、打包 CLI
│   ├── pet-notify.mjs                  # 零依赖提醒 CLI（一行推送到桌宠）
│   ├── privacy-scan.mjs                # 隐私/交付门禁扫描（CI 与发版前必跑）
│   ├── start-pet-with-aibotnote.ps1    # 本地联调启动脚本
│   └── examples/align_subject.py       # 对齐示例
│
├── docs/
│   ├── integration-guide.md            # 接入文档 & 手把手制作动画教程
│   ├── pet-desktop-roadmap.md          # 桌宠后续规划（AI / 养成 / 多角色）
│   ├── pet-animation-pipeline-sop.md   # AI 动画生产标准流程（SOP）
│   ├── plugin-development-guide.md     # 插件开发指南（SDK / manifest / API / 面板 / 打包 / 测试）
│   └── pet-assistant-merge-plan.md     # 合并规划与实施记录（内部文档，已 gitignore，不随公共仓库发布）
│
├── poc-pet-animation/dist/
│   └── xiaojin-v1.petpack              # 示例角色包（小金）
│
├── .github/workflows/build-desktop.yml # CI：Windows x64（NSIS + Portable）/ macOS 打包
├── AGENTS.md                           # 仓库级开发约定
└── README.md
```

> `archive/`、`assets/`、`production/`、`releases/`、`requests/`、根 `index.html` 与部分脚本属于「留灯所」IP 物料，与本桌面应用无关，已在 `.gitignore` 中排除。

## 运行模型与端口

| 组件 | 端口 / 位置 | 说明 |
| :--- | :--- | :--- |
| 桌宠主窗口 | `127.0.0.1:19820`（HTTP） | 本地 Webhook：`GET /health`、`POST /notify`、`POST /activate`、`GET /petpack/*` |
| 桌宠前端（开发） | `http://localhost:1420` | Vite 开发服务器（仅开发态） |
| 内置助理内核 | `127.0.0.1:19821` | HTTP API + Web 工作台；首实例启动，端口占用则复用外部实例 |
| 单实例 | `19820` 绑定 | 启动失败即判定已有实例，`POST /activate` 唤醒后退出 |

进程模型：单进程 Rust 壳 + 双（三）WebviewWindow（`main` / `settings` / 隐藏的 `workspace`）+ 一个 Node sidecar 子进程。助理数据统一落在 `%LOCALAPPDATA%\com.liudeng.xiaojinpet\`：

```text
com.liudeng.xiaojinpet/
├── settings.json            # 桌宠设置（缩放 / 勿扰 / 规则 / 提醒 / AI 配置…）
├── chat_secret.txt          # 桌宠 AI 密钥（只写不读回前端）
├── memory.json              # 桌宠长期记忆
├── active_pack.json         # 当前皮肤
├── petpacks/<pack-id>/      # 已安装角色包
└── assistant/               # 内置助理数据目录（DATA_DIR）
    ├── aibotnote.db         # SQLite 主库（记录 / 关注 / 日历 / 流程 / 巡检…）
    ├── backups/ · logs/     # 备份与 sidecar 日志
    ├── flows/ · channels/   # 流程快照与通道声明
    ├── pending_inputs.json  # 桌宠离线待发队列（sidecar 不可达时暂存，恢复后自动补投）
    ├── plugins/<id>/        # 已安装插件代码
    └── plugin-data/<id>/    # 插件私有数据（config.json / secrets.json / plugin.db / logs）
```

## 快速开始

### 1. 运行或打包桌面客户端

```bash
cd apps/pet-desktop
npm install
npm run tauri dev                     # 开发调试（自动拉起 Vite 与内置助理 sidecar）
npm run tauri build -- --bundles nsis # 编译 Windows 安装包
```

> 打包前会通过 `apps/pet-desktop/scripts/prepare-assistant-resources.mjs` 生成随包助理资源（工作台静态页、`server.mjs` 单文件、随包 Node 24、流程模板、示例插件）。

### 2. 单独调试助理内核

```bash
cd apps/assistant
pnpm install
pnpm dev                 # 起内核（默认 19821）
pnpm dev:web             # 起工作台前端（Vite，代理 /api 到 19821）
pnpm typecheck           # 全 workspace 类型检查
pnpm test                # 内核单测（核心 + 插件宿主）
node tools/bundle-server.mjs            # 打单文件 build/server.mjs
node tools/pack-plugin.mjs <dir> [out]  # 打 .aibotplugin
```

### 3. 推送一条提醒测试

```powershell
$body = [System.Text.Encoding]::UTF8.GetBytes('{"title":"构建完成","body":"任务已通过！","action":"03_开心"}')
Invoke-RestMethod -Uri "http://127.0.0.1:19820/notify" -Method Post -ContentType "application/json; charset=utf-8" -Body $body
```

### 4. 打开后台管理（Web 工作台）

桌宠启动后，本机浏览器直接访问：

- 工作台首页：`http://127.0.0.1:19821/`
- 插件管理：`http://127.0.0.1:19821/?tab=plugins`
- 等价入口：托盘「打开工作台」、设置页「内置助理与插件 → 打开工作台」

> 仅绑定 `127.0.0.1`，无登录鉴权，只供本机使用；不要暴露到公网。

## 插件机制（V1）

> 面向插件作者：完整开发指南（manifest 字段、权限、`PluginContext` 全部 API、事件/路由/面板/流程模板、打包与测试）见 [docs/plugin-development-guide.md](docs/plugin-development-guide.md)。

- **打包**：`.aibotplugin` = zip（`manifest.json` + 入口 `dist/index.mjs` + 静态资源）。
- **安装**：大小/文件数/路径穿越校验 → manifest 校验（id 正则、`apiVersion=1`、`engines.assistant`、入口存在）→ staging → 原子替换（保留 `.prev` 回滚）→ 写元数据（默认停用）。
- **启用**：复制带时间戳运行副本并从该路径加载（绕开 ESM 缓存，升级/重载立即生效）；失败逆序释放已注册项并标记 error。
- **贡献点**：事件订阅/发送、连接器、通道、动作、Agent 工具、HTTP 路由、定时任务、抽取扩展段、巡检探针、流程模板、通知、UI 面板、密钥读取、网络出口、助理对话与摄取管线桥接。
- **UI 面板**：工作台插件卡片按 `uiPanels[].entry` 渲染同源 iframe（`/api/plugins/<id><entry>`），插件在自己的路由里返回 HTML 页面。
- **权限**：`manifest.permissions` 为数组时逐项门控，省略则全放行；插件在助理进程内运行，**不是安全沙箱**（后续版本再评估隔离）。

## 隐私与交付边界

- 公共仓库只包含：桌宠运行时、通用助理内核、`@assistant/plugin-sdk`、通用示例插件与通用流程模板。
- 公司/业务相关插件、域名、账号与真实数据**不得**进入本仓库或公共安装包；这类能力在独立私有仓以 `.aibotplugin` 形式单独交付，本仓库不引用其标识。
- 密钥一律只存本机（`chat_secret.txt`、插件 `secrets.json`），不进渲染进程、不进命令行、不进版本库。
- 提交/发版前运行 `node scripts/privacy-scan.mjs`（词表通过 `PRIVACY_DENYLIST_FILE` / `PRIVACY_DENYLIST_TEXT` 提供，允许清单通过 `PRIVACY_ALLOWLIST_*`）。

## 验证清单

```bash
# 桌宠
cd apps/pet-desktop && npm run build
cd apps/pet-desktop/src-tauri && cargo check && cargo test

# 助理内核
cd apps/assistant && pnpm -r typecheck && pnpm --filter @aibotnote/server test

# 隐私门禁
node scripts/privacy-scan.mjs
```

更多细节请查看 [接入与动画制作文档](docs/integration-guide.md)、[插件开发指南](docs/plugin-development-guide.md)、[桌宠路线图](docs/pet-desktop-roadmap.md)、[动画生产 SOP](docs/pet-animation-pipeline-sop.md)。
