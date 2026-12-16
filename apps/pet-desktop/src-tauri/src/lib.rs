mod agent;
mod assistant;
mod memory;
mod petpack;
mod settings;
mod webhook;
mod win_notify;
mod window_ctrl;

use agent::{AgentState, ChatReply, LlmConfig};
use assistant::AssistantState;
use memory::{MemoryItem, MemoryState};
use petpack::{import_petpack_zip, ActionMeta, InstalledPack, PetPackInfo, PetPackState};
use settings::{AppSettings, SettingsState};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, PhysicalPosition, State, WebviewWindow, WindowEvent, Wry,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use win_notify::{query_status, request_and_start, WinNotifyState, WinNotifyStatus};
use window_ctrl::{apply_pet_scale, is_foreground_fullscreen};

const TRAY_ID: &str = "pet-tray";

#[tauri::command]
fn set_ignore_cursor(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn step_patrol_window(window: WebviewWindow, dx: i32) -> Result<bool, String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No monitor found".to_string())?;

    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let min_x = mon_pos.x;
    let max_x = mon_pos.x + mon_size.width as i32 - size.width as i32;

    let mut next_x = pos.x + dx;
    let mut hit_edge = false;
    if next_x <= min_x {
        next_x = min_x;
        hit_edge = true;
    } else if next_x >= max_x {
        next_x = max_x;
        hit_edge = true;
    }

    window
        .set_position(PhysicalPosition::new(next_x, pos.y))
        .map_err(|e| e.to_string())?;

    Ok(hit_edge)
}

/// 将桌宠吸附到当前最靠前的普通应用窗口顶部边缘；若无合适窗口返回 false。
#[tauri::command]
fn snap_to_active_window(window: WebviewWindow) -> Result<bool, String> {
    let Some((left, top, right, bottom)) = window_ctrl::find_target_window_rect() else {
        return Ok(false);
    };
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let win_w = size.width as i32;
    let win_h = size.height as i32;

    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No monitor found".to_string())?;
    let mp = monitor.position();
    let ms = monitor.size();

    let min_x = mp.x;
    let max_x = (mp.x + ms.width as i32 - win_w).max(min_x);
    let min_y = mp.y;
    let max_y = (mp.y + ms.height as i32 - win_h).max(min_y);

    // 水平靠目标窗口右上角内侧；若窗口太窄则居中
    let raw_x = if right - left > win_w + 48 {
        right - win_w - 36
    } else {
        left + (right - left - win_w) / 2
    };
    let next_x = raw_x.clamp(min_x, max_x);

    // 垂直优先蹲在目标窗口标题栏上方；若目标窗口贴顶（如最大化），则贴在窗口底边内侧
    let above_y = top - win_h + 26;
    let raw_y = if above_y >= min_y {
        above_y
    } else {
        (bottom - win_h - 8).max(min_y + 8)
    };
    let next_y = raw_y.clamp(min_y, max_y);

    window
        .set_position(PhysicalPosition::new(next_x, next_y))
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
fn import_petpack(
    app: tauri::AppHandle,
    path: String,
    state: State<'_, Arc<PetPackState>>,
) -> Result<PetPackInfo, String> {
    let info = import_petpack_zip(&PathBuf::from(path), &state)?;
    let _ = app.emit("actions-updated", &info.actions);
    let _ = app.emit("pack-changed", &info.id);
    let _ = refresh_tray(&app, &state);
    Ok(info)
}

#[tauri::command]
fn reset_bundled_petpack(
    app: tauri::AppHandle,
    state: State<'_, Arc<PetPackState>>,
) -> Result<(), String> {
    let actions = state.reset_to_bundled();
    let _ = app.emit("actions-updated", &actions);
    let _ = app.emit("pack-changed", "");
    let _ = refresh_tray(&app, &state);
    Ok(())
}

#[tauri::command]
fn list_packs(state: State<'_, Arc<PetPackState>>) -> Vec<InstalledPack> {
    state.list_packs(webhook::WEBHOOK_PORT)
}

#[tauri::command]
fn activate_pack(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, Arc<PetPackState>>,
) -> Result<Vec<ActionMeta>, String> {
    let actions = state.activate_pack(&id)?;
    let _ = app.emit("actions-updated", &actions);
    let _ = app.emit("pack-changed", &id);
    let _ = refresh_tray(&app, &state);
    Ok(actions)
}

#[tauri::command]
fn delete_pack(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, Arc<PetPackState>>,
) -> Result<(), String> {
    // 只有删掉当前正在使用的皮肤才会回退到内置；删别的皮肤不应打断主窗口
    let was_active = state.get_active_id().as_deref() == Some(id.as_str());
    state.delete_pack(&id)?;
    let actions = state.get_actions();
    let _ = app.emit("actions-updated", &actions);
    if was_active {
        let _ = app.emit("pack-changed", "");
        let _ = refresh_tray(&app, &state);
    }
    Ok(())
}

fn ensure_http_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        Ok(trimmed)
    } else {
        Err("只支持 http(s) 链接".to_string())
    }
}

/// 用系统 curl 取文本（Windows 10+ 自带），避免给应用加一整套 TLS 依赖。
pub(crate) fn http_get_text(url: &str) -> Result<String, String> {
    let target = ensure_http_url(url)?;
    let out = std::process::Command::new("curl")
        .args([
            "-L",
            "--fail",
            "--silent",
            "--show-error",
            "--max-time",
            "30",
            "--max-filesize",
            "5242880",
            "--proto",
            "=https,http",
            "--proto-redir",
            "=https,http",
            target,
        ])
        .output()
        .map_err(|e| format!("系统缺少 curl 或无法启动: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("获取失败: {}", err.trim()));
    }
    String::from_utf8(out.stdout).map_err(|_| "返回内容不是有效的 UTF-8 文本".to_string())
}

/// 用系统 curl 发 JSON POST（stdin 传递 body，避免命令行引号与编码问题）。
pub(crate) fn http_post_json(url: &str, body: &str, timeout_sec: u32) -> Result<String, String> {
    use std::io::Write;
    use std::process::Stdio;
    let target = ensure_http_url(url)?;
    let timeout_str = timeout_sec.clamp(2, 30).to_string();
    let mut child = std::process::Command::new("curl")
        .args([
            "-sS",
            "--fail-with-body",
            "--max-time",
            &timeout_str,
            "--proto",
            "=https,http",
            "-H",
            "Content-Type: application/json; charset=utf-8",
            "--data-binary",
            "@-",
            target,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("系统缺少 curl 或无法启动: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(body.as_bytes())
            .map_err(|e| format!("写入请求体失败: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待请求失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = if stdout.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            stdout.trim().to_string()
        };
        return Err(format!("请求失败: {detail}"));
    }
    Ok(stdout)
}

#[tauri::command]
async fn assistant_health(base_url: String) -> Result<String, String> {
    let base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("请先填写助理 API 地址".to_string());
    }
    let url = format!("{base}/api/health");
    tauri::async_runtime::spawn_blocking(move || http_get_text(&url))
        .await
        .map_err(|e| format!("检查任务异常: {e}"))?
}

#[tauri::command]
async fn assistant_send_note(
    base_url: String,
    content: String,
    assistant_state: State<'_, Arc<AssistantState>>,
) -> Result<String, String> {
    let base = base_url.trim().trim_end_matches('/').to_string();
    let text = content.trim().to_string();
    if base.is_empty() {
        return Err("请先配置助理 API 地址".to_string());
    }
    if text.is_empty() {
        return Err("内容不能为空".to_string());
    }
    let url = format!("{base}/api/pet/input");
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dedupe_key = format!("pet_{stamp}");
    let body = serde_json::json!({
        "kind": "note",
        "content": text,
        "dedupeKey": dedupe_key,
    })
    .to_string();
    let content_for_queue = text.clone();
    let dir = assistant_state.dir.clone();
    let base_for_flush = base.clone();
    let attempt = tauri::async_runtime::spawn_blocking(move || {
        http_post_json(&url, &body, 12)
    })
    .await
    .map_err(|e| format!("投递任务异常: {e}"))?;

    match attempt {
        Ok(resp) => {
            // 顺便补投历史离线队列（非阻塞）
            let dir_c = dir.clone();
            std::thread::spawn(move || {
                let _ = assistant::flush_pending(&dir_c, &base_for_flush);
            });
            Ok(resp)
        }
        Err(err) => {
            // sidecar 离线：暂存本地待发队列，恢复后自动补投（不丢、不重复）
            let key = assistant::enqueue_pending(&dir, &content_for_queue)?;
            Ok(serde_json::json!({
                "queued": true,
                "dedupeKey": key,
                "reason": err,
            })
            .to_string())
        }
    }
}

fn download_to_temp(url: &str) -> Result<PathBuf, String> {
    let target = ensure_http_url(url)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("xiaojin-pack-{stamp}.petpack"));
    let status = std::process::Command::new("curl")
        .args([
            "-L",
            "--fail",
            "--silent",
            "--show-error",
            "--max-time",
            "120",
            "--max-filesize",
            "52428800",
            "--proto",
            "=https,http",
            "--proto-redir",
            "=https,http",
            "-o",
        ])
        .arg(&tmp)
        .arg(target)
        .status()
        .map_err(|e| format!("系统缺少 curl 或无法启动: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err("下载失败，请检查链接或网络".to_string());
    }
    Ok(tmp)
}

#[tauri::command]
fn fetch_market_catalog(url: String) -> Result<String, String> {
    http_get_text(&url)
}

#[tauri::command]
fn install_pack_from_url(
    app: tauri::AppHandle,
    url: String,
    state: State<'_, Arc<PetPackState>>,
) -> Result<PetPackInfo, String> {
    let tmp = download_to_temp(&url)?;
    let result = import_petpack_zip(&tmp, &state);
    let _ = std::fs::remove_file(&tmp);
    let info = result?;
    let _ = app.emit("actions-updated", &info.actions);
    let _ = app.emit("pack-changed", &info.id);
    let _ = refresh_tray(&app, &state);
    Ok(info)
}

#[tauri::command]
fn get_active_actions(state: State<'_, Arc<PetPackState>>) -> Vec<ActionMeta> {
    state.get_actions()
}

#[tauri::command]
fn get_active_pack_id(state: State<'_, Arc<PetPackState>>) -> Option<String> {
    state.get_active_id()
}

#[tauri::command]
fn get_win_notify_status(state: State<'_, Arc<WinNotifyState>>) -> WinNotifyStatus {
    query_status(&state)
}

#[tauri::command]
fn enable_win_notify(
    app: tauri::AppHandle,
    state: State<'_, Arc<WinNotifyState>>,
    settings: State<'_, Arc<SettingsState>>,
) -> WinNotifyStatus {
    request_and_start(app, &state, settings.inner().clone())
}

#[tauri::command]
fn get_settings(settings: State<'_, Arc<SettingsState>>) -> AppSettings {
    settings.get()
}

#[tauri::command]
fn save_settings(
    app: tauri::AppHandle,
    mut next: AppSettings,
    settings: State<'_, Arc<SettingsState>>,
    agent: State<'_, Arc<AgentState>>,
    assistant: State<'_, Arc<AssistantState>>,
) -> Result<AppSettings, String> {
    // 窗口位置由 Rust 侧维护，番茄钟由专用命令写入，前端整包保存不覆盖这两类字段
    let current = settings.get();
    next.window_x = current.window_x;
    next.window_y = current.window_y;
    next.pomodoro_ends_at = current.pomodoro_ends_at;

    let llm_changed = current.chat_provider != next.chat_provider
        || current.chat_base_url != next.chat_base_url
        || current.chat_model != next.chat_model;

    let saved = settings.update(next)?;
    if let Some(win) = app.get_webview_window("main") {
        let _ = apply_pet_scale(&win, saved.scale);
        let _ = win.emit("settings-updated", &saved);
    }
    // LLM 配置变化时重启助理 sidecar，让新 env 生效（key 不落盘到 sidecar 配置）
    if llm_changed {
        assistant::restart(&app, &settings, &agent, &assistant);
    }
    Ok(saved)
}

#[tauri::command]
fn open_settings_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("settings") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn open_windows_notification_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "ms-settings:notifications"])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 打开气泡按钮里的外链。只放行 http(s)/mailto/ms-settings，并拒绝可能破坏命令行解析的字符。
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let target = url.trim();
    if target.is_empty() {
        return Err("链接为空".to_string());
    }
    if target
        .chars()
        .any(|c| matches!(c, '"' | '\'' | '\r' | '\n' | '<' | '>' | '|' | '^'))
    {
        return Err("链接包含不支持的字符".to_string());
    }
    let lower = target.to_ascii_lowercase();
    let allowed = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("ms-settings:");
    if !allowed {
        return Err(format!("不支持的链接协议: {target}"));
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", target])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 点击消息时切到对应来源软件（Windows：枚举窗口置顶 + AUMID 兜底；macOS：open -a）。
#[tauri::command]
fn focus_app(source: Option<String>, app_id: Option<String>) -> Result<bool, String> {
    window_ctrl::focus_app(source.as_deref(), app_id.as_deref())
}

#[tauri::command]
fn toggle_pet_visible(app: tauri::AppHandle) -> bool {
    toggle_visible(&app)
}

/// 番茄钟结束时间单独写入，避免设置窗口的整包保存把它覆盖掉。
#[tauri::command]
fn set_pomodoro_ends_at(
    settings: State<'_, Arc<SettingsState>>,
    value: Option<i64>,
) -> AppSettings {
    let mut cfg = settings.get();
    cfg.pomodoro_ends_at = value;
    settings.update(cfg).unwrap_or_else(|_| settings.get())
}

#[tauri::command]
fn memory_add(
    state: State<'_, Arc<MemoryState>>,
    settings: State<'_, Arc<SettingsState>>,
    kind: String,
    text: String,
    weight: Option<u32>,
) -> Option<MemoryItem> {
    if !settings.get().memory_enabled {
        return None;
    }
    state.add(&kind, &text, weight.unwrap_or(1))
}

#[tauri::command]
fn memory_list(state: State<'_, Arc<MemoryState>>) -> Vec<MemoryItem> {
    state.list()
}

#[tauri::command]
fn memory_delete(state: State<'_, Arc<MemoryState>>, id: String) -> bool {
    state.delete(&id)
}

#[tauri::command]
fn memory_update(
    state: State<'_, Arc<MemoryState>>,
    id: String,
    text: String,
) -> Option<MemoryItem> {
    state.update_text(&id, &text)
}

#[tauri::command]
fn memory_clear(state: State<'_, Arc<MemoryState>>) {
    state.clear();
}

#[tauri::command]
fn memory_mark_recalled(state: State<'_, Arc<MemoryState>>, id: String) {
    state.mark_recalled(&id);
}

/// AI 聊天：返回一句话 + 可选动作；失败由前端降级到固定台词。
/// 记忆只读注入，不在本轮写入；动作 id 用当前角色包做白名单。
#[tauri::command]
fn chat_with_pet(
    text: String,
    settings: State<'_, Arc<SettingsState>>,
    agent: State<'_, Arc<AgentState>>,
    pack: State<'_, Arc<PetPackState>>,
    memory: State<'_, Arc<MemoryState>>,
) -> Result<ChatReply, String> {
    let cfg = settings.get();
    if !cfg.chat_enabled {
        return Err("AI 聊天未开启".to_string());
    }
    let allowed: Vec<agent::ActionOption> = pack
        .get_actions()
        .into_iter()
        .map(|a| agent::ActionOption {
            id: a.id,
            label: a.label,
            description: a.description,
            tags: a.tags,
        })
        .collect();
    let memories: Vec<String> = memory
        .list()
        .into_iter()
        .take(2)
        .map(|m| m.text)
        .collect();
    let persona = pack.get_active_persona();
    crate::agent::chat(
        &text,
        &LlmConfig::from_settings(&cfg),
        &agent,
        &persona.speaker,
        persona.persona.as_deref(),
        &allowed,
        &memories,
    )
}

#[tauri::command]
fn has_chat_key(agent: State<'_, Arc<AgentState>>) -> bool {
    agent.has_key()
}

#[tauri::command]
fn set_chat_key(
    app: tauri::AppHandle,
    agent: State<'_, Arc<AgentState>>,
    settings: State<'_, Arc<SettingsState>>,
    assistant: State<'_, Arc<AssistantState>>,
    key: String,
) -> Result<(), String> {
    agent.set_key(&key)?;
    assistant::restart(&app, &settings, &agent, &assistant);
    Ok(())
}

fn toggle_visible(app: &tauri::AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(true);
        if visible {
            let _ = win.hide();
            let _ = win.emit("pet-hidden", ());
            false
        } else {
            let _ = win.show();
            let _ = win.emit("pet-restored", ());
            true
        }
    } else {
        false
    }
}

fn build_tray_menu(app: &tauri::AppHandle, actions: &[ActionMeta]) -> tauri::Result<Menu<Wry>> {
    let settings_i = MenuItem::with_id(app, "open_settings", "设置与通知规则", true, None::<&str>)?;
    let workspace_i = MenuItem::with_id(app, "open_workspace", "打开工作台", true, None::<&str>)?;
    let test_notify_i = MenuItem::with_id(app, "test_notify", "测试提醒气泡", true, None::<&str>)?;
    let win_notify_i =
        MenuItem::with_id(app, "win_notify", "开启 Windows 通知接管", true, None::<&str>)?;
    let pomo_i = MenuItem::with_id(app, "toggle_pomodoro", "番茄钟 (25m 专注)", true, None::<&str>)?;
    let patrol_i = MenuItem::with_id(app, "toggle_patrol", "切换巡逻模式", true, None::<&str>)?;
    let hide_i = MenuItem::with_id(app, "toggle_hide", "隐藏 / 显示小金 (Ctrl+Shift+H)", true, None::<&str>)?;
    let reset_pack_i = MenuItem::with_id(app, "reset_pack", "恢复默认小金", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "退出小金", true, None::<&str>)?;

    // 动作菜单由当前角色包生成，导入新包后托盘不会点不动
    let mut action_items = Vec::new();
    for action in actions {
        let label = format!("动作：{}", action.label);
        action_items.push(MenuItem::with_id(
            app,
            action.id.clone(),
            label,
            true,
            None::<&str>,
        )?);
    }

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = vec![
        &settings_i,
        &workspace_i,
        &test_notify_i,
        &win_notify_i,
        &pomo_i,
        &patrol_i,
        &hide_i,
    ];
    for item in &action_items {
        items.push(item);
    }
    items.push(&reset_pack_i);
    items.push(&quit_i);

    Menu::with_items(app, &items)
}

fn refresh_tray(app: &tauri::AppHandle, state: &PetPackState) -> tauri::Result<()> {
    let menu = build_tray_menu(app, &state.get_actions())?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_menu(Some(menu));
    }
    Ok(())
}

/// 位置记忆校验：至少落在某块显示器附近，避免改分辨率后窗口跑到屏幕外。
fn position_is_reachable(app: &tauri::AppHandle, x: i32, y: i32) -> bool {
    if let Ok(monitors) = app.available_monitors() {
        for monitor in monitors {
            let pos = monitor.position();
            let size = monitor.size();
            if x >= pos.x - 200
                && y >= pos.y - 200
                && x < pos.x + size.width as i32
                && y < pos.y + size.height as i32
            {
                return true;
            }
        }
    }
    false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_visible(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            set_ignore_cursor,
            step_patrol_window,
            snap_to_active_window,
            import_petpack,
            reset_bundled_petpack,
            get_active_actions,
            get_active_pack_id,
            list_packs,
            activate_pack,
            delete_pack,
            fetch_market_catalog,
            install_pack_from_url,
            get_win_notify_status,
            enable_win_notify,
            get_settings,
            save_settings,
            open_settings_window,
            open_windows_notification_settings,
            open_external,
            focus_app,
            toggle_pet_visible,
            set_pomodoro_ends_at,
            memory_add,
            memory_list,
            memory_update,
            memory_delete,
            memory_clear,
            memory_mark_recalled,
            chat_with_pet,
            has_chat_key,
            set_chat_key,
            assistant_health,
            assistant_send_note,
            assistant::assistant_status,
            assistant::assistant_restart,
            assistant::assistant_input_result,
            assistant::open_workspace_window
        ])
        .setup(|app| {
            let data_dir = app
                .path()
                .app_local_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("xiaojin-pet"));
            let pack_state = Arc::new(PetPackState::new(
                data_dir.join("petpacks"),
                data_dir.join("active_pack.json"),
            ));
            app.manage(pack_state.clone());

            let settings_state = Arc::new(SettingsState::load(data_dir.join("settings.json")));
            app.manage(settings_state.clone());

            let memory_state = Arc::new(MemoryState::load(data_dir.join("memory.json")));
            app.manage(memory_state.clone());

            // API key 单独存放，get_settings 永不携带它
            let agent_state = Arc::new(AgentState::new(data_dir.join("chat_secret.txt")));
            app.manage(agent_state.clone());

            let win_notify_state = Arc::new(WinNotifyState::new());
            app.manage(win_notify_state.clone());

            // 单实例：端口拿不到说明已有实例，唤醒它然后退出
            let webhook_ok = webhook::start_webhook_server(
                app.handle().clone(),
                pack_state.clone(),
                win_notify_state.clone(),
                settings_state.clone(),
            );
            if !webhook_ok {
                webhook::activate_existing_instance();
                std::process::exit(0);
            }

            // 仅首实例启动内置助理 sidecar（Node 24 + apps/assistant 内核，127.0.0.1:19821）
            let assistant_state =
                assistant::start_managed(app.handle(), &settings_state, &agent_state);
            app.manage(assistant_state.clone());
            assistant::spawn_outbox_flusher(
                assistant_state.dir.clone(),
                assistant_state.base_url().to_string(),
            );

            let init_status = query_status(&win_notify_state);
            if init_status.status == "allowed" {
                let _ = request_and_start(
                    app.handle().clone(),
                    &win_notify_state,
                    settings_state.clone(),
                );
            }

            // Apply initial scale & position（优先恢复上次位置）
            let init_cfg = settings_state.get();
            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_pet_scale(&win, init_cfg.scale);

                let restored = match (init_cfg.window_x, init_cfg.window_y) {
                    (Some(x), Some(y)) if position_is_reachable(app.handle(), x, y) => {
                        // position_is_reachable 只校验左上角：改过缩放或分辨率后，
                        // 旧位置可能让窗口整体超出屏幕下/右缘（角色下半身被切掉）。
                        // 恢复时把整个窗口钳制进当前显示器，右/下各留 36/64 边距。
                        if let (Ok(Some(mon)), Ok(ws)) = (win.current_monitor(), win.outer_size()) {
                            let mp = mon.position();
                            let ms = mon.size();
                            let min_x = mp.x;
                            let min_y = mp.y;
                            let max_x = mp.x + ms.width as i32 - ws.width as i32 - 36;
                            let max_y = mp.y + ms.height as i32 - ws.height as i32 - 64;
                            let cx = x.clamp(min_x.min(max_x), min_x.max(max_x));
                            let cy = y.clamp(min_y.min(max_y), min_y.max(max_y));
                            let _ = win.set_position(PhysicalPosition::new(cx, cy));
                        } else {
                            let _ = win.set_position(PhysicalPosition::new(x, y));
                        }
                        true
                    }
                    _ => false,
                };

                if !restored {
                    if let Ok(Some(mon)) = win.current_monitor() {
                        let ms = mon.size();
                        let mp = mon.position();
                        if let Ok(ws) = win.outer_size() {
                            let x = mp.x + ms.width as i32 - ws.width as i32 - 36;
                            let y = mp.y + ms.height as i32 - ws.height as i32 - 64;
                            let _ = win.set_position(PhysicalPosition::new(x, y));
                        }
                    }
                }

                // 拖动结束后记住位置（节流 500ms）
                let st = settings_state.clone();
                let last_save = Arc::new(Mutex::new(
                    std::time::Instant::now() - Duration::from_secs(10),
                ));
                win.on_window_event(move |event| {
                    if let WindowEvent::Moved(pos) = event {
                        let Ok(mut last) = last_save.lock() else {
                            return;
                        };
                        if last.elapsed() < Duration::from_millis(500) {
                            return;
                        }
                        *last = std::time::Instant::now();
                        let mut cfg = st.get();
                        if cfg.window_x == Some(pos.x) && cfg.window_y == Some(pos.y) {
                            return;
                        }
                        cfg.window_x = Some(pos.x);
                        cfg.window_y = Some(pos.y);
                        let _ = st.update(cfg);
                    }
                });
            }

            // Hide settings window instead of closing it
            if let Some(swin) = app.get_webview_window("settings") {
                let swin_c = swin.clone();
                swin.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = swin_c.hide();
                    }
                });
            }

            // Hide workspace window instead of closing it
            if let Some(wwin) = app.get_webview_window("workspace") {
                let wwin_c = wwin.clone();
                wwin.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = wwin_c.hide();
                    }
                });
            }

            // Build system tray menu (actions come from the active petpack)
            let menu = build_tray_menu(app.handle(), &pack_state.get_actions())?;
            let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .tooltip("小金桌面伴侣 (Webhook: 127.0.0.1:19820)")
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    if id == "quit" {
                        app.exit(0);
                    } else if id == "open_settings" {
                        if let Some(swin) = app.get_webview_window("settings") {
                            let _ = swin.show();
                            let _ = swin.set_focus();
                        }
                    } else if id == "open_workspace" {
                        let _ = assistant::open_workspace(app);
                    } else if id == "toggle_hide" {
                        toggle_visible(app);
                    } else if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("tray-action", id);
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            tray_builder.build(app)?;

            // 一键隐身：Ctrl+Shift+H
            let hide_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyH);
            let _ = app.global_shortcut().register(hide_shortcut);

            // Poll global cursor position + fullscreen foreground auto-hide
            let app_handle = app.handle().clone();
            let settings_c = settings_state.clone();
            std::thread::spawn(move || {
                let mut was_inside = false;
                let mut hidden_by_fullscreen = false;
                let mut tick: u32 = 0;
                let mut last_idle_secs: u64 = u64::MAX;

                loop {
                    std::thread::sleep(Duration::from_millis(50));
                    tick = tick.wrapping_add(1);

                    let Some(win) = app_handle.get_webview_window("main") else {
                        continue;
                    };

                    // Every 500ms check foreground fullscreen state
                    if tick % 10 == 0 {
                        let fs_hide = settings_c.get().fullscreen_hide;
                        if fs_hide && is_foreground_fullscreen() {
                            if !hidden_by_fullscreen {
                                let _ = win.hide();
                                let _ = win.emit("pet-hidden", ());
                                hidden_by_fullscreen = true;
                            }
                        } else if hidden_by_fullscreen {
                            let _ = win.show();
                            let _ = win.emit("pet-restored", ());
                            hidden_by_fullscreen = false;
                        }
                    }

                    // 每 5 秒报一次系统空闲秒数：前端据此区分「在忙」与「不在座位」。
                    // 变化不足 1 秒时不发，避免空闲期间刷屏。
                    if tick.is_multiple_of(100) {
                        let idle = window_ctrl::system_idle_secs();
                        if last_idle_secs == u64::MAX || idle.abs_diff(last_idle_secs) >= 1 {
                            last_idle_secs = idle;
                            let _ = win.emit("system-idle", idle);
                        }
                    }

                    if hidden_by_fullscreen {
                        continue;
                    }

                    let Ok(cursor) = win.cursor_position() else {
                        continue;
                    };
                    let Ok(pos) = win.outer_position() else {
                        continue;
                    };
                    let Ok(size) = win.outer_size() else {
                        continue;
                    };
                    let scale = win.scale_factor().unwrap_or(1.0);
                    let lx = (cursor.x - pos.x as f64) / scale;
                    let ly = (cursor.y - pos.y as f64) / scale;
                    let lw = size.width as f64 / scale;
                    let lh = size.height as f64 / scale;

                    let inside = lx >= 0.0 && ly >= 0.0 && lx <= lw && ly <= lh;
                    if inside || was_inside {
                        let _ = win.emit("global-cursor", (lx, ly, inside));
                    }
                    was_inside = inside;
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<Arc<AssistantState>>() {
                    assistant::stop(&state);
                }
            }
        });
}
