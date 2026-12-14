# 小金桌面伴侣（XiaojinPet）— 接入文档

> 适用于将 AI Agent、构建脚本、监控告警、Windows 系统通知或自定义 `.petpack` 角色包接入 **Tauri 2 桌面客户端（`apps/pet-desktop`）**。

---

## 一、 本地 HTTP Webhook 接入（推荐）

客户端启动后默认在本地监听 **`http://127.0.0.1:19820`**（支持跨域 CORS），任何本地脚本或工具都可直接推送提醒。

### 1. 健康检查：`GET /health`

用于探测客户端是否在线、查看当前角色包、支持动作列表及系统通知接管状态。

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:19820/health" -Method Get
```

返回示例：
```json
{
  "status": "ok",
  "port": 19820,
  "activePack": "bundled:xiaojin",
  "winNotify": {
    "supported": true,
    "status": "allowed",
    "listening": true,
    "message": "已获得 Windows 系统通知访问权限"
  },
  "settings": {
    "scale": 1.0,
    "fullscreenHide": true,
    "rulesCount": 4
  },
  "actions": [
    "00_待机", "01_吃饭", "02_睡觉", "03_开心",
    "04_挨打", "05_生气", "06_我是最牛的AI", "07_跳舞", "08_走路"
  ]
}
```

### 2. 推送桌面提醒：`POST /notify`

**请求体（JSON，UTF-8）**：

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `body` | `string` | 是 | 气泡正文内容 |
| `title` | `string` | 否 | 气泡标题（默认 `"桌面提醒"`） |
| `action` | `string` | 否 | 指定触发的动作名；**不传时自动按设置面板中的关键词/来源规则匹配** |
| `durationMs` | `number` | 否 | 动作与气泡持续毫秒数（默认 `6000`，结束后恢复待机） |
| `source` | `string` | 否 | 来源标识（服务名 / App 名），气泡落款与「来源规则」都看它 |
| `actions` | `Array<{label, url}>` | 否 | 气泡里的按钮，`url` 支持 `http(s)` / `mailto` / `ms-settings`，点击由客户端打开 |

#### 调用示例

**PowerShell**：
```powershell
$body = [System.Text.Encoding]::UTF8.GetBytes('{"title":"构建完成","body":"前端打包已通过，耗时 12s","action":"03_开心","durationMs":6000}')
Invoke-RestMethod -Uri "http://127.0.0.1:19820/notify" -Method Post -ContentType "application/json; charset=utf-8" -Body $body
```

**curl**：
```bash
curl -X POST http://127.0.0.1:19820/notify \
  -H "Content-Type: application/json" \
  -d '{"title":"告警","body":"接口返回 500 错误","action":"05_生气"}'
```

**Python**：
```python
import urllib.request, json

req = urllib.request.Request(
    "http://127.0.0.1:19820/notify",
    data=json.dumps({"title": "AI 任务完成", "body": "代码重构已结束"}).encode("utf-8"),
    headers={"Content-Type": "application/json; charset=utf-8"},
    method="POST",
)
urllib.request.urlopen(req, timeout=3)
```

### 3. 一行接入：CLI / CI

仓库自带零依赖 Node CLI（Node 18+），不用自己拼 JSON：

```powershell
node scripts/pet-notify.mjs "构建完成" "前端打包已通过，耗时 12s" --action 03_开心
node scripts/pet-notify.mjs "告警" "接口返回 500" --action 05_生气 --source jenkins
node scripts/pet-notify.mjs "CI" "流水线失败" --source GitHub --url https://github.com/org/repo/actions
```

| 选项 | 说明 |
| :--- | :--- |
| `-a, --action` | 指定动作，如 `03_开心` / `05_生气` / `01_吃饭` |
| `-d, --duration` | 气泡与动作持续毫秒数（默认 6000） |
| `-s, --source` | 来源标识，配合设置里的「来源」规则匹配 |
| `-u, --url` / `-l, --link-label` | 在气泡里加一个打开链接的按钮 |
| `--port` | 默认 `19820` |

GitHub Actions 里可以直接用：

```yaml
- name: Notify Xiaojin
  if: always()
  run: >
    node scripts/pet-notify.mjs "构建 ${{ job.status }}" "commit ${{ github.sha }}"
    --source GitHub
    --url "https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }}"
```

### 4. 勿扰时段与收件箱

- **收件箱**：所有通知（包括被勿扰拦下的）都会进入悬浮栏 `📬` 收件箱，保留最近 80 条，点击带链接的条目可直接打开。
- **勿扰时段**：设置面板「提醒节奏」里配置起止时间（支持跨零点，如 `23:00 → 07:30`）。时段内**只入箱，不弹气泡、不发音、不切动作**。
- **气泡队列**：同一时间到达的多条通知不再互相覆盖，按顺序弹出，并提示「还有 N 条」。

---

## 二、 Windows 系统通知接管接入

客户端内置 WinRT `UserNotificationListener` 监听模块（`src-tauri/src/win_notify.rs`）：

1. **自动/手动启用**：启动时若系统已授权会自动开始监听；也可右键系统托盘图标点击 **「开启 Windows 通知接管」**。
2. **自定义路由规则**：点击悬浮快捷栏 `⚙️` 或托盘 **「设置与通知规则」** 打开设置面板：
   - 可增删改关键词规则（多个关键词用 `|` 分隔，例如 `报错|失败|error|告警` → `05_生气`）；
   - 可给规则加**来源**（如 `WeChat|飞书`，对应系统通知的 App 显示名或 `/notify` 的 `source`），留空表示不限来源；关键词留空时只按来源匹配；
   - 规则按列表从上到下匹配，命中即停；规则同样适用于未显式指定 `action` 的 `/notify` 请求。
3. **静默原生横幅（可选）**：如需完全用小金替代原生弹窗，可在 Windows「设置 → 通知」中关闭对应应用的横幅显示，仅保留通知中心记录。
4. **严格权限环境（Sparse Package）**：若在要求包身份的 Windows 环境运行，可使用 `apps/pet-desktop/src-tauri/msix/AppxManifest.xml` 与 `Register-SparsePackage.ps1` 注册本地包身份。

---

## 三、 自定义角色包（`.petpack`）接入

### 1. 标准 `.petpack` 包结构（ZIP 归档）

```text
my-pet.petpack
├── manifest.json
└── frames/
    ├── 00_待机/
    │   ├── frame_1.webp
    │   └── ...
    ├── 01_吃饭/
    └── ...
```

`manifest.json` 规范：
```json
{
  "schemaVersion": "1.0",
  "id": "liudeng-xiaojin",
  "name": "小金（留灯所）",
  "canvasSize": [340, 340],
  "states": {
    "00_待机": {
      "dir": "frames/00_待机",
      "frames": ["frame_1.webp", "frame_2.webp", "frame_3.webp", "frame_4.webp"],
      "durationsMs": [1800, 140, 160, 200],
      "loop": true
    },
    "03_开心": {
      "dir": "frames/03_开心",
      "frames": ["frame_1.webp", "frame_2.webp"],
      "durationsMs": [220, 200],
      "loop": true,
      "audio": "audio/happy.mp3",
      "volume": 0.7
    }
  }
}
```

可选字段（旧角色包不改也能跑）：

| 字段 | 说明 |
| :--- | :--- |
| `label` / `group` / `quickBar` | 动作显示名、分组、是否出现在悬浮快捷栏 |
| `description` | **给 AI 看的**语义说明：什么时候适合做这个动作。不写时模型只能按 id 猜，容易一律回「待机」 |
| `tags` | 语义标签数组（`happy` / `comfort` / `sleepy` / `greet` …），用于跨角色包映射与按场景挑动作 |
| `audio` | 动作音效文件，相对角色包根目录；触发该动作时播放 |
| `volume` | 音效音量 `0~1`，默认 `0.7`；全局静音开关优先 |
| `speaker` | 说话气泡的主体名（落款）。缺省时从 `name` 去掉括号推断，如「小金（留灯所）」→「小金」；不同皮肤用不同 `speaker` 即可让说话主体跟着角色走 |

> 角色名与说话主体名可以不同：`name` 是皮肤展示名，`speaker` 是它说话时的署名。例如 `name: "粉色机器人（小爱）"`、`speaker: "小爱"`——不写 `speaker` 时会推断成「粉色机器人」，与角色称呼不符，建议显式声明。

### 2. 手把手制作角色动画教程（从零到 `.petpack`）

仓库已沉淀全套脚本与 Prompt 模版（深度避坑细节另见 [pet-animation-pipeline-sop.md](pet-animation-pipeline-sop.md)）：
- Prompt 模版库：[action_prompts.json](../scripts/action_prompts.json)
- 处理与打包 CLI：[build_pet_pack.py](../scripts/build_pet_pack.py)

#### 第 1 步：准备 1 张基准参考图
- 选一张**未缩放、清晰、干净的单角色全身正面图**（如果是多视图设定图，确保背景干净、不要带大面积复杂街道场景稀释注意力）。
- **切忌拿 AI 二次生成的图往后接力**，每多传一代画风和纹理细节就会漂移一次。
- **有参考图就走 edit 模式**：把这张图作为 image 输入生图工具，在 prompt 里用「严格保持 image 1 中角色的所有特征」锁定形象；比第 2 步的纯文字 `--style` 描述漂移更小。只有没有参考图、或想换全新画风时才走文字路线。

#### 第 2 步：导出 9 组动作的标准 Prompt
直接运行脚本即可打印 9 组动作的现成 Prompt；如果要做自己的新角色，可通过 `--style` 替换角色外貌与画风描述：

```powershell
# 使用默认角色（小金）模版输出 Prompt
python scripts/build_pet_pack.py prompts

# 替换为自定义角色特征
python scripts/build_pet_pack.py prompts --style "一只橘白相间的小猫，圆脸大眼，水彩手绘插画风，深棕色细轮廓线"
```

#### 第 3 步：生成精灵图（Sprite Sheet）
把上一步的 Prompt + 你的基准参考图喂给支持参考图的生图工具（如即梦、可灵、uTools AI 生图等）：
- **网格与比例建议**：
  - `00_待机`：用 **`2×2`（4 帧，宽高比 `1:1`）**，待机微动最稳；
  - 其余 8 组动作（`01_吃饭` ~ `08_走路`）：推荐 **`3×2`（6 帧，宽高比 `3:2`）**，单格像素高、动作过渡顺滑且不容易崩。
- **防跑偏要点**：
  1. 背景必须是**纯白（`#FFFFFF`）**，明确写明“无网格线、无边框、无文字、无地面阴影”。**不要尝试让 AI 直出透明背景**——主流生图模型（如 hy-image 系）不支持，会直接报错且不生成；统一白底生成后走第 4 步 `--flood-bg` 去背；
  2. 避开强先验物体名词（例如写“纸灯笼”容易被画成圆灯笼），改用几何与材质描述；
  3. 手持道具（如饭碗）避免纯白，改用浅米色/浅灰，防止后续抠图误伤；
  4. 每帧单独写清表情与姿态，并强调「瞳孔居中对称、不要斜视/翻白眼」「脚底清晰可见」，否则容易出现斜视眼、缺腿、帧间手势漂移。

#### 第 4 步：去背、切分与防抖对齐
生成整张精灵图后，用脚本一键切分成 `340×340` 透明 `.webp` 并按**躯干质心**对齐（防止单边伸手/抬脚导致播放时身体左右横跳）：

> **⚠️ 对齐失效场景**：若各格角色大小不一，或角色身边有独立小元素（飘出的 `Z`、星星、怒气符号），通用质心对齐会失准，播放时**上下跳**。此时需按主体色域重新求 bbox、统一主体高度、脚底对齐同一水平线，详见 [SOP §4.2](pet-animation-pipeline-sop.md)。

```powershell
# 方式 A：纯白底精灵图，直接加 --flood-bg 从画布外围泛洪去背（不伤内部白色像素）
python scripts/build_pet_pack.py slice --src sheet_eat.png --out my_imgs/01_吃饭 --rows 2 --cols 3 --flood-bg

# 方式 B：如果已先用 AI 去背工具抠好整张透明 PNG，则不加 --flood-bg
python scripts/build_pet_pack.py slice --src sheet_idle_nobg.png --out my_imgs/00_待机 --rows 2 --cols 2
```

#### 第 5 步：质检与优中选优
- **必须做动态预览**：逐帧静态检查看不出跳动/闪烁。做一个 `preview.html` 让各组动作同时循环播放（支持 1x/慢放/快放/单帧），一眼发现对齐与表情问题（可直接复用 `generated-images/pink-robot-actions/preview.html`，改其中的动作清单即可）。
- 质检清单：连续播放无上下/左右跳、每帧四肢道具完整脚底不缺件、表情连贯无斜视翻白眼、帧间大小一致。
- **瑕疵返修分三类**（不要一律删帧重编号）：
  - 几何/缺件（少一只手、道具没了）→ 单独重抽该帧或删帧重新编号；
  - **表情/眼睛（斜视、歪嘴）→ 必须重做整张 sheet** 并强化对应帧 prompt，单帧重抽与前后帧对不上；
  - 对齐跳动 → 不改图，走 [SOP §4.2](pet-animation-pipeline-sop.md) 兜底脚本重新切帧。

#### 第 6 步：打包为 `.petpack` 或同步到 uTools

```powershell
# 打包为标准 .petpack（自动读取 action_prompts.json 中的帧时长配置）
python scripts/build_pet_pack.py pack --imgs my_imgs --out dist/my-pet.petpack --id my-pet --name "我的宠物"

# 可选：同步映射为 uTools 鱼宠插件目录格式（4 帧待机 / 5 帧动作）
python scripts/build_pet_pack.py export-fish --imgs my_imgs --fish-imgs F:\mycode\aibotnote\apps\fish-pet\imgs
```

### 3. 热切换与还原

- **热切换**：直接将 `.petpack` 文件拖放到桌面小金身上，客户端会自动解压至本地数据目录并切换形象。
- **还原默认**：右键系统托盘选择 **「恢复默认小金」**。

### 4. 打包前自检（新增动作必跑）

```powershell
python scripts/build_pet_pack.py check --imgs my_imgs
python scripts/build_pet_pack.py check --pack dist/my-pet.petpack
```

会逐个动作报告：帧数、`description`、`tags`、`durationsMs` 是否对得上。缺语义的动作 AI 只能按 id 猜，表现就是「不管说什么都回待机」，所以 `check` 不通过就别打包。

### 5. 皮肤库与皮肤市场

- **皮肤库**：设置窗「皮肤库」列出内置包与全部已导入包，可直接切换或删除；切换后桌面立即生效，重启后保留。
- **皮肤市场**：填入一个 JSON 目录地址后刷新，即可看到可选皮肤并一键安装。目录格式：

```json
{
  "packs": [
    {
      "name": "小金",
      "author": "留灯所",
      "cover": "https://example.com/cover.webp",
      "url": "https://example.com/xiaojin.petpack",
      "description": "默认角色"
    }
  ]
}
```

- **从链接安装**：也可以直接粘贴 `.petpack` 直链，下载后自动导入并切换。
- **实现口径**：下载走系统 `curl`（Windows 10+ 自带），只允许 `http(s)`，单包上限 50MB；导入复用拖入逻辑（`import_petpack_zip`），不会另起一套解包代码。
- **可选元数据**：`author`、`cover`（相对包根目录的图片）、`license` 写在 `manifest.json` 里，皮肤库与市场会展示作者与封面。

---

## 四、 AI 聊天配置

设置窗「互动」Tab 里可配置：

| 字段 | 说明 |
| :--- | :--- |
| 服务商 | `cloud`（OpenAI 兼容接口）或 `local`（本地 Ollama，免密钥） |
| 接口地址 | 到 `/v1` 为止，例如 `https://api.deepseek.com/v1` 或内网网关 `http://10.x.x.x:PORT/v1` |
| 模型 | 如 `deepseek-chat`；网关路由模型按其文档填写 |
| API Key | 只写入 `chat_secret.txt`，不会回传前端，也不进 `settings.json` |

**推理模型的坑（实测）**：像 `deepseek-v4.1-flash` 这类 `reasoning: true` 的模型，会把输出预算先花在推理上。若 `max_tokens` 太小（例如 200），返回会是 `content: null` + `finish_reason: tool_calls`，表现就是「动作变了但一句话不说」。客户端已把预算提高到 900，并在正文为空时用动作兜一句台词。

**排错**：聊天失败时气泡会直接显示原因（HTTP 状态 + 中文提示，如「密钥无效或没有权限」「接口地址不对」）。也可以手动跑一次真实链路：

```powershell
cd apps/pet-desktop
cargo test --manifest-path src-tauri/Cargo.toml live_chat_smoke -- --ignored --nocapture
```

---

## 五、 客户端安装与本地构建

- **Windows 安装包**：`apps/pet-desktop/src-tauri/target/release/bundle/nsis/XiaojinPet_0.1.0_x64-setup.exe`
- **免安装可执行文件**：`apps/pet-desktop/src-tauri/target/release/pet-desktop.exe`
- **本地开发与打包命令**：
  ```powershell
  cd apps/pet-desktop
  npm install
  npm run tauri dev                    # 开发调试
  npm run tauri build -- --bundles nsis  # 编译安装包
  ```
