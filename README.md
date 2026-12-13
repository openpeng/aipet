# AIPet — 个性化 AI 桌面宠物与智能提醒官

基于 **Tauri 2 + React + Rust** 构建的轻量级桌面伴侣，打通 **AI 角色动画生成流水线（`.petpack`）** 与 **桌面智能提醒**（本地 HTTP Webhook + Windows 系统通知接管）。

## 核心特性

- **极轻量桌面运行时（`apps/pet-desktop`）**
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

- **AI 角色动画生产工具链（`scripts/`）**
  - [action_prompts.json](scripts/action_prompts.json)：沉淀 9 组标准动作的防漂移 Prompt 模版。
  - [build_pet_pack.py](scripts/build_pet_pack.py)：支持精灵图切分、外围 Flood-Fill 防误抠、躯干质心防抖对齐、`.petpack` 打包及 uTools 鱼宠格式导出。

## 目录结构

```text
├── apps/pet-desktop/               # Tauri 2 + React 桌面客户端
├── scripts/
│   ├── action_prompts.json         # 9 组动作标准 Prompt 模版库
│   ├── build_pet_pack.py           # 切分、去背、质心对齐、打包 CLI
│   └── pet-notify.mjs              # 零依赖提醒 CLI（一行推送到桌宠）
├── docs/
│   ├── integration-guide.md        # 接入文档 & 手把手制作动画教程
│   ├── pet-desktop-roadmap.md      # 桌宠后续规划（AI / 养成 / 多角色）
│   └── pet-animation-pipeline-sop.md # AI 动画生产标准流程（SOP）
└── poc-pet-animation/dist/
    └── xiaojin-v1.petpack          # 示例角色包（小金）
```

## 快速开始

### 1. 运行或打包桌面客户端

```bash
cd apps/pet-desktop
npm install
npm run tauri dev                     # 开发调试
npm run tauri build -- --bundles nsis # 编译 Windows 安装包
```

### 2. 推送一条提醒测试

```powershell
$body = [System.Text.Encoding]::UTF8.GetBytes('{"title":"构建完成","body":"任务已通过！","action":"03_开心"}')
Invoke-RestMethod -Uri "http://127.0.0.1:19820/notify" -Method Post -ContentType "application/json; charset=utf-8" -Body $body
```

更多细节请查看 [接入与动画制作文档](docs/integration-guide.md)。
