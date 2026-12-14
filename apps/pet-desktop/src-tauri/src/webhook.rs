use crate::{
    petpack::PetPackState,
    settings::SettingsState,
    win_notify::{query_status, WinNotifyState},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::Arc,
};
use tauri::{AppHandle, Emitter, Manager};

pub const WEBHOOK_PORT: u16 = 19820;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyAction {
    pub label: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyPayload {
    pub title: Option<String>,
    pub body: String,
    pub action: Option<String>,
    pub duration_ms: Option<u64>,
    /// 来源标识（App 名 / 服务名），用于按来源匹配规则与气泡落款
    #[serde(default)]
    pub source: Option<String>,
    /// 可选：Windows AppUserModelId（系统通知自带），用于兜底唤起对应软件
    #[serde(default)]
    pub app_id: Option<String>,
    /// 气泡内的快捷按钮（打开链接）
    #[serde(default)]
    pub actions: Option<Vec<NotifyAction>>,
}

pub fn start_webhook_server(
    app: AppHandle,
    pack_state: Arc<PetPackState>,
    win_notify_state: Arc<WinNotifyState>,
    settings_state: Arc<SettingsState>,
) -> bool {
    let addr = format!("127.0.0.1:{WEBHOOK_PORT}");
    let Ok(listener) = TcpListener::bind(&addr) else {
        // 端口被占：说明已有实例在跑，由调用方处理单实例逻辑
        return false;
    };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app_c = app.clone();
            let ps_c = pack_state.clone();
            let wn_c = win_notify_state.clone();
            let st_c = settings_state.clone();
            std::thread::spawn(move || handle_client(stream, &app_c, &ps_c, &wn_c, &st_c));
        }
    });
    true
}

/// 第二个实例启动时：通知已有实例把窗口唤出来，然后自己退出。
pub fn activate_existing_instance() -> bool {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", WEBHOOK_PORT)) else {
        return false;
    };
    let request = "POST /activate HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let _ = stream.write_all(request.as_bytes());
    let _ = stream.flush();
    true
}

fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, String)> {
    let mut raw = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&tmp[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if raw.len() > 65536 {
            return None;
        }
    }

    let headers_str = String::from_utf8_lossy(&raw[..header_end]).to_string();
    let first_line = headers_str.lines().next()?;
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    if parts.len() < 2 {
        return None;
    }
    let method = parts[0].to_string();
    let raw_path = parts[1].split('?').next().unwrap_or("/").to_string();

    let content_length = headers_str
        .lines()
        .find_map(|line| {
            let lower = line.to_ascii_lowercase();
            lower
                .strip_prefix("content-length:")
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .unwrap_or(0);

    if headers_str
        .to_ascii_lowercase()
        .contains("expect: 100-continue")
    {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }

    let mut body = raw[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);
    let body_str = String::from_utf8_lossy(&body).to_string();
    Some((method, raw_path, body_str))
}

fn handle_client(
    mut stream: TcpStream,
    app: &AppHandle,
    pack_state: &PetPackState,
    win_notify_state: &WinNotifyState,
    settings_state: &SettingsState,
) {
    let Some((method, raw_path, body_str)) = read_http_request(&mut stream) else {
        return;
    };

    if method == "OPTIONS" {
        let _ = write_response(&mut stream, "204 No Content", "text/plain", b"");
        return;
    }

    // 单实例：第二个进程通过这里唤醒已有窗口
    if method == "POST" && raw_path == "/activate" {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
            let _ = win.emit("pet-restored", ());
        }
        let _ = write_response(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            br#"{"ok":true}"#,
        );
        return;
    }

    if method == "GET" && raw_path == "/health" {
        let active = pack_state
            .get_active_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "bundled:xiaojin".to_string());
        let wn = query_status(win_notify_state);
        let cfg = settings_state.get();
        let action_ids: Vec<String> = pack_state
            .get_actions()
            .into_iter()
            .map(|a| a.id)
            .collect();
        let json = serde_json::json!({
            "status": "ok",
            "port": WEBHOOK_PORT,
            "activePack": active,
            "winNotify": wn,
            "settings": {
                "scale": cfg.scale,
                "fullscreenHide": cfg.fullscreen_hide,
                "rulesCount": cfg.rules.len(),
                "idleEnabled": cfg.idle_enabled,
                "idleAfterSec": cfg.idle_after_sec,
                "followCursor": cfg.follow_cursor,
                "dnd": {
                    "enabled": cfg.dnd_enabled,
                    "start": cfg.dnd_start,
                    "end": cfg.dnd_end
                }
            },
            "actions": action_ids
        });
        let _ = write_response(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            json.to_string().as_bytes(),
        );
        return;
    }

    if method == "POST" && raw_path == "/notify" {
        match serde_json::from_str::<NotifyPayload>(body_str.trim()) {
            Ok(mut payload) => {
                if payload.action.is_none() {
                    let combined = format!(
                        "{} {}",
                        payload.title.as_deref().unwrap_or(""),
                        payload.body
                    );
                    let source = payload.source.as_deref().unwrap_or("");
                    let (matched_action, prefix) = settings_state.match_rule(source, &combined);
                    payload.action = Some(matched_action);
                    if let Some(prefix) = prefix {
                        payload.title = Some(match payload.title.take() {
                            Some(t) if !t.trim().is_empty() => format!("{prefix} · {t}"),
                            _ => prefix,
                        });
                    }
                }
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.emit("pet-notify", &payload);
                }
                let _ = write_response(
                    &mut stream,
                    "200 OK",
                    "application/json; charset=utf-8",
                    br#"{"ok":true}"#,
                );
            }
            Err(err) => {
                let err_json = serde_json::json!({ "ok": false, "error": err.to_string() });
                let _ = write_response(
                    &mut stream,
                    "400 Bad Request",
                    "application/json; charset=utf-8",
                    err_json.to_string().as_bytes(),
                );
            }
        }
        return;
    }

    if method == "GET" && raw_path.starts_with("/petpack/active/") {
        if let Some(base_dir) = pack_state.get_active_dir() {
            let rel = raw_path.trim_start_matches("/petpack/active/");
            // Simple path-traversal guard
            let rel_path = PathBuf::from(url_decode(rel));
            if !rel_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                let target = base_dir.join(rel_path);
                if target.is_file() {
                    if let Ok(bytes) = fs::read(&target) {
                        let ctype = content_type_for(&target);
                        let _ = write_response(&mut stream, "200 OK", ctype, &bytes);
                        return;
                    }
                }
            }
        }
        let _ = write_response(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        return;
    }

    // 皮肤库资源：/petpack/lib/<pack-id>/<relative-path>
    if method == "GET" && raw_path.starts_with("/petpack/lib/") {
        let rest = raw_path.trim_start_matches("/petpack/lib/");
        if let Some((pack_id, rel)) = rest.split_once('/' ) {
            let safe_id = !pack_id.is_empty()
                && pack_id.len() <= 64
                && pack_id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if safe_id {
                let rel_path = PathBuf::from(url_decode(rel));
                if !rel_path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                {
                    let target = pack_state.packs_root.join(pack_id).join(rel_path);
                    if target.is_file() {
                        if let Ok(bytes) = fs::read(&target) {
                            let _ = write_response(&mut stream, "200 OK", content_type_for(&target), &bytes);
                            return;
                        }
                    }
                }
            }
        }
        let _ = write_response(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        return;
    }

    let _ = write_response(&mut stream, "404 Not Found", "text/plain", b"Not Found");
}

fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn content_type_for(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()) {
        Some(ext) => match ext.as_str() {
            "json" => "application/json; charset=utf-8",
            "webp" => "image/webp",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "svg" => "image/svg+xml",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "ogg" => "audio/ogg",
            _ => "application/octet-stream",
        },
        None => "application/octet-stream",
    }
}

fn url_decode(input: &str) -> String {
    let mut out = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}
