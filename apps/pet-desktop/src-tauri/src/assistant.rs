//! 内置助理 sidecar 管理（Node 24 + apps/assistant 内核）。
//!
//! 职责：
//! - 仅由首实例（拿到 19820 端口的进程）启动助理 sidecar，127.0.0.1:19821；
//! - 通过环境变量注入 DATA_DIR / LLM 配置（key 不落命令行、不进前端）；
//! - 健康探测与状态查询、退出时回收子进程；
//! - 桌宠离线待发队列（pending_inputs.json）：sidecar 不在时暂存「记一记」，
//!   恢复后自动补投（带 dedupeKey，入库侧按内容哈希去重）。

use crate::{agent::AgentState, http_post_json, settings::SettingsState};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};

pub const ASSISTANT_PORT: u16 = 19821;
pub const ASSISTANT_URL: &str = "http://127.0.0.1:19821";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantStatus {
    pub running: bool,
    pub managed: bool,
    pub base_url: String,
    pub mode: String,
    pub last_error: Option<String>,
}

pub struct AssistantState {
    child: Mutex<Option<Child>>,
    pub dir: PathBuf,
    base_url: String,
    mode: String,
    managed: bool,
    last_error: Mutex<Option<String>>,
}

impl AssistantState {
    pub fn new(dir: PathBuf, base_url: String, mode: String, managed: bool) -> Self {
        Self {
            child: Mutex::new(None),
            dir,
            base_url,
            mode,
            managed,
            last_error: Mutex::new(None),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

fn port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 创建 assistant 数据目录并返回 (dir, logDir)。
fn ensure_dirs(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let dir = root.join("assistant");
    let logs = dir.join("logs");
    fs::create_dir_all(&logs).map_err(|e| format!("创建助理数据目录失败: {e}"))?;
    Ok((dir, logs))
}

struct LaunchSpec {
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    mode: String,
    resource_dir: Option<PathBuf>,
}

fn resolve_launch(app: &AppHandle) -> Result<LaunchSpec, String> {
    // 1) 打包形态：resources/assistant/server.mjs（随包附带 Node 运行时）
    // Tauri 资源目录在不同打包形态下可能是 <resource_dir>/assistant 或
    // <resource_dir>/resources/assistant；portable 版则在 exe 同级 resources/。
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("assistant"));
        candidates.push(res_dir.join("resources").join("assistant"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("resources").join("assistant"));
        }
    }
    for bundled_dir in candidates {
        let server_js = bundled_dir.join("server.mjs");
        if server_js.exists() {
            let node_bin = if cfg!(target_os = "windows") {
                bundled_dir.join("node").join("node.exe")
            } else {
                bundled_dir.join("node").join("node")
            };
            let program = if node_bin.exists() {
                node_bin
            } else {
                PathBuf::from("node")
            };
            return Ok(LaunchSpec {
                program,
                args: vec![server_js.to_string_lossy().to_string()],
                cwd: bundled_dir.clone(),
                mode: "bundled".to_string(),
                resource_dir: Some(bundled_dir),
            });
        }
    }

    // 2) 开发形态：repo/apps/assistant/apps/server 用 tsx 直跑 TS
    let dev_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(|apps_dir| apps_dir.join("assistant"))
        .ok_or_else(|| "无法定位 apps/assistant".to_string())?;
    let server_dir = dev_root.join("apps").join("server");
    if server_dir.join("src").join("index.ts").exists() {
        return Ok(LaunchSpec {
            program: PathBuf::from("node"),
            args: vec![
                "--import".to_string(),
                "tsx".to_string(),
                "src/index.ts".to_string(),
            ],
            cwd: server_dir,
            mode: "dev".to_string(),
            resource_dir: None,
        });
    }

    Err("未找到助理内核（resources/assistant/server.mjs 或 apps/assistant/apps/server）".into())
}

fn build_env(
    settings: &crate::settings::AppSettings,
    key: Option<String>,
    data_dir: &Path,
    launch: &LaunchSpec,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = vec![
        ("HOST".into(), "127.0.0.1".into()),
        ("PORT".into(), ASSISTANT_PORT.to_string()),
        ("DATA_DIR".into(), data_dir.to_string_lossy().to_string()),
        (
            "PET_DESKTOP_URL".into(),
            format!("http://127.0.0.1:{}/notify", crate::webhook::WEBHOOK_PORT),
        ),
        ("PET_DESKTOP_SOURCE".into(), "assistant".into()),
    ];

    if launch.mode == "bundled" {
        if let Some(res) = &launch.resource_dir {
            env.push((
                "WEB_DIST_DIR".into(),
                res.join("web").to_string_lossy().to_string(),
            ));
            env.push((
                "FLOW_TEMPLATES_DIR".into(),
                res.join("flows").join("templates").to_string_lossy().to_string(),
            ));
        }
        env.push((
            "FLOWS_FILE".into(),
            data_dir.join("flows").join("flows.yaml").to_string_lossy().to_string(),
        ));
        env.push((
            "CHANNELS_FILE".into(),
            data_dir
                .join("channels")
                .join("channels.yaml")
                .to_string_lossy()
                .to_string(),
        ));
    } else {
        env.push((
            "WEB_DIST_DIR".into(),
            launch
                .cwd
                .parent()
                .map(|p| p.join("web").join("dist"))
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        ));
    }

    // 统一 LLM 配置：默认 L1 与 L3 同源（后续可在设置中拆分）
    let provider = settings.chat_provider.trim();
    let base_url = settings.chat_base_url.trim();
    let model = settings.chat_model.trim();
    if !provider.is_empty() {
        env.push(("LLM_L1_PROVIDER".into(), provider.into()));
        env.push(("LLM_L3_PROVIDER".into(), provider.into()));
    }
    if !base_url.is_empty() {
        env.push(("LLM_L1_BASE_URL".into(), base_url.into()));
        env.push(("LLM_L3_BASE_URL".into(), base_url.into()));
    }
    if !model.is_empty() {
        env.push(("LLM_L1_MODEL".into(), model.into()));
        env.push(("LLM_L3_MODEL".into(), model.into()));
    }
    if let Some(k) = key {
        if !k.is_empty() {
            env.push(("LLM_L1_API_KEY".into(), k.clone()));
            env.push(("LLM_L3_API_KEY".into(), k));
        }
    }
    env
}

fn spawn_sidecar(
    app: &AppHandle,
    settings: &SettingsState,
    agent: &AgentState,
) -> Result<(Child, AssistantState), String> {
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let (dir, logs) = ensure_dirs(&data_root)?;
    let launch = resolve_launch(app)?;
    let cfg = settings.get();
    let env = build_env(
        &cfg,
        agent.key_value(),
        &dir,
        &launch,
    );

    let log_path = logs.join("server.log");
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok();
    let err_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok();

    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args)
        .current_dir(&launch.cwd)
        .envs(env)
        .stdin(Stdio::null());
    if let Some(f) = log_file {
        cmd.stdout(Stdio::from(f));
    } else {
        cmd.stdout(Stdio::null());
    }
    if let Some(f) = err_file {
        cmd.stderr(Stdio::from(f));
    } else {
        cmd.stderr(Stdio::null());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动助理 failed: {e}"))?;
    let state = AssistantState::new(dir, ASSISTANT_URL.to_string(), launch.mode, true);
    Ok((child, state))
}

/// 启动内置助理（如果 19821 已被占用，视为已有实例/外部助理，不重复启动）。
pub fn start_managed(
    app: &AppHandle,
    settings: &Arc<SettingsState>,
    agent: &Arc<AgentState>,
) -> Arc<AssistantState> {
    let data_root = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("xiaojin-pet"));
    let dir = data_root.join("assistant");

    if port_open(ASSISTANT_PORT) {
        return Arc::new(AssistantState::new(
            dir,
            ASSISTANT_URL.to_string(),
            "external".to_string(),
            false,
        ));
    }

    match spawn_sidecar(app, settings, agent) {
        Ok((child, state)) => {
            if let Ok(mut slot) = state.child.lock() {
                *slot = Some(child);
            }
            Arc::new(state)
        }
        Err(err) => {
            eprintln!("[assistant] {err}");
            let state = AssistantState::new(dir, ASSISTANT_URL.to_string(), "error".to_string(), false);
            if let Ok(mut le) = state.last_error.lock() {
                *le = Some(err);
            }
            Arc::new(state)
        }
    }
}

pub fn stop(state: &AssistantState) {
    if let Ok(mut slot) = state.child.lock() {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// 重启（LLM 设置变更 / 用户手动重启）；若原本不是托管模式则尝试重新探测。
pub fn restart(
    app: &AppHandle,
    settings: &Arc<SettingsState>,
    agent: &Arc<AgentState>,
    state: &AssistantState,
) {
    stop(state);
    // 给端口释放一点时间
    for _ in 0..10 {
        if !port_open(ASSISTANT_PORT) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if port_open(ASSISTANT_PORT) {
        // 端口仍被外部实例占用：不重复启动，提示用户
        if let Ok(mut le) = state.last_error.lock() {
            *le = Some(format!("端口 {ASSISTANT_PORT} 被其他进程占用"));
        }
        return;
    }
    match spawn_sidecar(app, settings, agent) {
        Ok((child, _new_state)) => {
            if let Ok(mut slot) = state.child.lock() {
                *slot = Some(child);
            }
            if let Ok(mut le) = state.last_error.lock() {
                *le = None;
            }
        }
        Err(err) => {
            if let Ok(mut le) = state.last_error.lock() {
                *le = Some(err);
            }
        }
    }
}

pub fn build_status(state: &AssistantState) -> AssistantStatus {
    let running = port_open(ASSISTANT_PORT);
    let managed_now = state
        .child
        .lock()
        .map(|mut slot| {
            if let Some(child) = slot.as_mut() {
                matches!(child.try_wait(), Ok(None))
            } else {
                false
            }
        })
        .unwrap_or(false);
    AssistantStatus {
        running,
        managed: state.managed && managed_now,
        base_url: state.base_url.clone(),
        mode: state.mode.clone(),
        last_error: state.last_error.lock().ok().and_then(|e| e.clone()),
    }
}

#[tauri::command]
pub fn assistant_status(state: State<'_, Arc<AssistantState>>) -> AssistantStatus {
    build_status(&state)
}

#[tauri::command]
pub fn assistant_restart(
    app: AppHandle,
    settings: State<'_, Arc<SettingsState>>,
    agent: State<'_, Arc<AgentState>>,
    state: State<'_, Arc<AssistantState>>,
) -> AssistantStatus {
    restart(&app, &settings, &agent, &state);
    build_status(&state)
}

#[tauri::command]
pub async fn assistant_input_result(
    base_url: String,
    request_id: String,
) -> Result<String, String> {
    if request_id.is_empty()
        || !request_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("requestId 非法".to_string());
    }
    let base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("请先填写助理 API 地址".to_string());
    }
    let url = format!("{base}/api/pet/input/{request_id}");
    tauri::async_runtime::spawn_blocking(move || crate::http_get_text(&url))
        .await
        .map_err(|e| format!("查询任务异常: {e}"))?
}

// ---------- 离线待发队列 ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingInput {
    content: String,
    #[serde(rename = "dedupeKey")]
    dedupe_key: String,
}

fn pending_path(dir: &Path) -> PathBuf {
    dir.join("pending_inputs.json")
}

fn load_pending(dir: &Path) -> Vec<PendingInput> {
    fs::read_to_string(pending_path(dir))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<PendingInput>>(&s).ok())
        .unwrap_or_default()
}

fn save_pending(dir: &Path, items: &[PendingInput]) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(items).map_err(|e| e.to_string())?;
    fs::write(pending_path(dir), text).map_err(|e| e.to_string())
}

/// 离线时暂存输入；返回 dedupeKey。
pub fn enqueue_pending(dir: &Path, content: &str) -> Result<String, String> {
    let mut items = load_pending(dir);
    let stamp = now_millis();
    let dedupe_key = format!("pet_{stamp}_{}", items.len());
    items.push(PendingInput {
        content: content.to_string(),
        dedupe_key: dedupe_key.clone(),
    });
    save_pending(dir, &items)?;
    Ok(dedupe_key)
}

/// 尝试补投离线队列；遇到失败就保留剩余项，等待下一次重试。
pub fn flush_pending(dir: &Path, base_url: &str) -> usize {
    let mut items = load_pending(dir);
    if items.is_empty() {
        return 0;
    }
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return 0;
    }
    let url = format!("{base}/api/pet/input");
    let mut flushed = 0usize;
    while let Some(first) = items.first().cloned() {
        let body = serde_json::json!({
            "kind": "note",
            "content": first.content,
            "dedupeKey": first.dedupe_key,
        })
        .to_string();
        match http_post_json(&url, &body, 6) {
            Ok(_) => {
                items.remove(0);
                flushed += 1;
                let _ = save_pending(dir, &items);
            }
            Err(_) => break,
        }
    }
    flushed
}

/// 后台线程：每 5 秒尝试补投离线队列（只在存在待发项且端口可达时发请求）。
pub fn spawn_outbox_flusher(dir: PathBuf, base_url: String) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        if !pending_path(&dir).exists() || !port_open(ASSISTANT_PORT) {
            continue;
        }
        let _ = flush_pending(&dir, &base_url);
    });
}

/// 打开/聚焦工作台窗口（Tauri WebviewWindow，加载 sidecar 托管的 Web UI）。
pub fn open_workspace(app: &AppHandle) -> Result<(), String> {    if let Some(win) = app.get_webview_window("workspace") {
        win.show().map_err(|e| e.to_string())?;
        let _ = win.set_focus();
        return Ok(());
    }
    Err("工作台窗口未配置".to_string())
}

#[tauri::command]
pub fn open_workspace_window(app: AppHandle) -> Result<(), String> {
    open_workspace(&app)
}
