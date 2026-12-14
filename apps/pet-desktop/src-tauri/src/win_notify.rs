use crate::settings::SettingsState;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WinNotifyStatus {
    pub supported: bool,
    pub status: String,
    pub listening: bool,
    pub message: String,
}

pub struct WinNotifyState {
    pub listening: Arc<AtomicBool>,
}

impl WinNotifyState {
    pub fn new() -> Self {
        Self {
            listening: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[cfg(target_os = "windows")]
pub fn query_status(state: &WinNotifyState) -> WinNotifyStatus {
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    let listening = state.listening.load(Ordering::Relaxed);
    match UserNotificationListener::Current() {
        Ok(listener) => match listener.GetAccessStatus() {
            Ok(UserNotificationListenerAccessStatus::Allowed) => WinNotifyStatus {
                supported: true,
                status: "allowed".to_string(),
                listening,
                message: "已获得 Windows 系统通知访问权限".to_string(),
            },
            Ok(UserNotificationListenerAccessStatus::Denied) => WinNotifyStatus {
                supported: true,
                status: "denied".to_string(),
                listening: false,
                message: "系统通知权限被拒绝，请在 Windows 设置中开启".to_string(),
            },
            Ok(_) => WinNotifyStatus {
                supported: true,
                status: "unspecified".to_string(),
                listening,
                message: "尚未授权访问系统通知（点击可请求授权）".to_string(),
            },
            Err(e) => WinNotifyStatus {
                supported: false,
                status: "unpackaged".to_string(),
                listening: false,
                message: format!("需通过 MSIX / Sparse Package 赋予包身份后启用（{e}）"),
            },
        },
        Err(e) => WinNotifyStatus {
            supported: false,
            status: "unpackaged".to_string(),
            listening: false,
            message: format!("当前以普通 EXE 运行，暂不具备 WinRT 包身份（{e}）"),
        },
    }
}

#[cfg(not(target_os = "windows"))]
pub fn query_status(_state: &WinNotifyState) -> WinNotifyStatus {
    WinNotifyStatus {
        supported: false,
        status: "unsupported_os".to_string(),
        listening: false,
        message: "当前系统暂不支持系统通知监听，请使用本地 Webhook 推送提醒".to_string(),
    }
}

#[cfg(target_os = "windows")]
pub fn request_and_start(
    app: AppHandle,
    state: &WinNotifyState,
    settings: Arc<SettingsState>,
) -> WinNotifyStatus {
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    let Ok(listener) = UserNotificationListener::Current() else {
        return query_status(state);
    };

    let req_res = listener.RequestAccessAsync().and_then(|op| op.join());
    match req_res {
        Ok(UserNotificationListenerAccessStatus::Allowed) => {
            if !state.listening.swap(true, Ordering::SeqCst) {
                spawn_listener_loop(app, state.listening.clone(), settings);
            }
            query_status(state)
        }
        Ok(_) => query_status(state),
        Err(e) => WinNotifyStatus {
            supported: false,
            status: "unpackaged".to_string(),
            listening: false,
            message: format!("请求系统通知权限失败（需 MSIX / Sparse Package 包身份）: {e}"),
        },
    }
}

#[cfg(not(target_os = "windows"))]
pub fn request_and_start(
    _app: AppHandle,
    state: &WinNotifyState,
    _settings: Arc<SettingsState>,
) -> WinNotifyStatus {
    query_status(state)
}

#[cfg(target_os = "windows")]
fn spawn_listener_loop(app: AppHandle, flag: Arc<AtomicBool>, settings: Arc<SettingsState>) {
    use crate::webhook::NotifyPayload;
    use std::{collections::HashSet, time::Duration};
    use tauri::{Emitter, Manager};
    use windows::UI::Notifications::{
        KnownNotificationBindings, NotificationKinds, Management::UserNotificationListener,
    };

    std::thread::spawn(move || {
        let mut seen: HashSet<u32> = HashSet::new();
        let mut initialized = false;

        while flag.load(Ordering::Relaxed) {
            if let Ok(listener) = UserNotificationListener::Current() {
                if let Ok(op) = listener.GetNotificationsAsync(NotificationKinds::Toast) {
                    if let Ok(list) = op.join() {
                        if let Ok(count) = list.Size() {
                            for i in 0..count {
                                let Ok(notif) = list.GetAt(i) else { continue };
                                let Ok(id) = notif.Id() else { continue };
                                if !initialized {
                                    seen.insert(id);
                                    continue;
                                }
                                if seen.contains(&id) {
                                    continue;
                                }
                                seen.insert(id);

                                let app_info = notif.AppInfo().ok();
                                let app_name = app_info
                                    .as_ref()
                                    .and_then(|info| info.DisplayInfo().ok())
                                    .and_then(|d| d.DisplayName().ok())
                                    .map(|s| s.to_string())
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(|| "系统通知".to_string());
                                let app_id = app_info
                                    .as_ref()
                                    .and_then(|info| info.AppUserModelId().ok())
                                    .map(|s| s.to_string())
                                    .filter(|s| !s.trim().is_empty());

                                let mut lines: Vec<String> = Vec::new();
                                if let Ok(visual) = notif.Notification().and_then(|n| n.Visual()) {
                                    if let Ok(binding_name) = KnownNotificationBindings::ToastGeneric() {
                                        if let Ok(binding) = visual.GetBinding(&binding_name) {
                                            if let Ok(texts) = binding.GetTextElements() {
                                                if let Ok(tc) = texts.Size() {
                                                    for j in 0..tc {
                                                        if let Ok(el) = texts.GetAt(j) {
                                                            if let Ok(t) = el.Text() {
                                                                let s = t.to_string();
                                                                if !s.is_empty() {
                                                                    lines.push(s);
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                let title = lines.first().cloned().unwrap_or_else(|| app_name.clone());
                                let body = if lines.len() > 1 {
                                    lines[1..].join(" · ")
                                } else {
                                    format!("来自 {app_name} 的新通知")
                                };
                                let (action, prefix) = settings
                                    .match_rule(&app_name, &format!("{title} {body}"));
                                let display_title = match prefix {
                                    Some(p) => format!("{p} · {app_name}"),
                                    None => format!("[{app_name}] {title}"),
                                };

                                if settings.get().dismiss_system_toast {
                                    let _ = listener.RemoveNotification(id);
                                }

                                if let Some(win) = app.get_webview_window("main") {
                                    let payload = NotifyPayload {
                                        title: Some(display_title),
                                        body,
                                        action: Some(action),
                                        duration_ms: None,
                                        source: Some(app_name.clone()),
                                        app_id,
                                        actions: None,
                                    };
                                    let _ = win.emit("pet-notify", &payload);
                                }
                            }
                            initialized = true;
                        }
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(1500));
        }
    });
}
