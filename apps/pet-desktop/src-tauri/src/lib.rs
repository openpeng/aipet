mod petpack;
mod settings;
mod webhook;
mod win_notify;
mod window_ctrl;

use petpack::{import_petpack_zip, ActionMeta, PetPackInfo, PetPackState};
use settings::{AppSettings, SettingsState};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, PhysicalPosition, State, WebviewWindow, WindowEvent,
};
use win_notify::{query_status, request_and_start, WinNotifyState, WinNotifyStatus};
use window_ctrl::{apply_pet_scale, is_foreground_fullscreen};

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

#[tauri::command]
fn import_petpack(
    app: tauri::AppHandle,
    path: String,
    state: State<'_, Arc<PetPackState>>,
) -> Result<PetPackInfo, String> {
    let info = import_petpack_zip(&PathBuf::from(path), &state)?;
    let _ = app.emit("actions-updated", &info.actions);
    Ok(info)
}

#[tauri::command]
fn reset_bundled_petpack(
    app: tauri::AppHandle,
    state: State<'_, Arc<PetPackState>>,
) -> Result<(), String> {
    let actions = state.reset_to_bundled();
    let _ = app.emit("actions-updated", &actions);
    Ok(())
}

#[tauri::command]
fn get_active_actions(state: State<'_, Arc<PetPackState>>) -> Vec<ActionMeta> {
    state.get_actions()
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
    next: AppSettings,
    settings: State<'_, Arc<SettingsState>>,
) -> Result<AppSettings, String> {
    let saved = settings.update(next)?;
    if let Some(win) = app.get_webview_window("main") {
        let _ = apply_pet_scale(&win, saved.scale);
        let _ = win.emit("settings-updated", &saved);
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            set_ignore_cursor,
            step_patrol_window,
            import_petpack,
            reset_bundled_petpack,
            get_active_actions,
            get_win_notify_status,
            enable_win_notify,
            get_settings,
            save_settings,
            open_settings_window,
            open_windows_notification_settings
        ])
        .setup(|app| {
            let data_dir = app
                .path()
                .app_local_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("xiaojin-pet"));
            let pack_state = Arc::new(PetPackState::new(data_dir.join("petpacks")));
            app.manage(pack_state.clone());

            let settings_state = Arc::new(SettingsState::load(data_dir.join("settings.json")));
            app.manage(settings_state.clone());

            let win_notify_state = Arc::new(WinNotifyState::new());
            app.manage(win_notify_state.clone());

            let init_status = query_status(&win_notify_state);
            if init_status.status == "allowed" {
                let _ = request_and_start(
                    app.handle().clone(),
                    &win_notify_state,
                    settings_state.clone(),
                );
            }

            webhook::start_webhook_server(
                app.handle().clone(),
                pack_state,
                win_notify_state,
                settings_state.clone(),
            );

            // Apply initial scale & position main window near bottom-right corner
            let init_cfg = settings_state.get();
            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_pet_scale(&win, init_cfg.scale);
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

            // Build system tray menu
            let settings_i = MenuItem::with_id(app, "open_settings", "设置与通知规则", true, None::<&str>)?;
            let test_notify_i = MenuItem::with_id(app, "test_notify", "测试提醒气泡", true, None::<&str>)?;
            let win_notify_i = MenuItem::with_id(app, "win_notify", "开启 Windows 通知接管", true, None::<&str>)?;
            let pomo_i = MenuItem::with_id(app, "toggle_pomodoro", "番茄钟 (25m 专注)", true, None::<&str>)?;
            let patrol_i = MenuItem::with_id(app, "toggle_patrol", "切换巡逻模式", true, None::<&str>)?;
            let idle_i = MenuItem::with_id(app, "00_待机", "动作：待机", true, None::<&str>)?;
            let eat_i = MenuItem::with_id(app, "01_吃饭", "动作：干饭", true, None::<&str>)?;
            let happy_i = MenuItem::with_id(app, "03_开心", "动作：开心", true, None::<&str>)?;
            let ai_i = MenuItem::with_id(app, "06_我是最牛的AI", "动作：最牛AI", true, None::<&str>)?;
            let dance_i = MenuItem::with_id(app, "07_跳舞", "动作：跳舞", true, None::<&str>)?;
            let sleep_i = MenuItem::with_id(app, "02_睡觉", "动作：睡觉", true, None::<&str>)?;
            let reset_pack_i = MenuItem::with_id(app, "reset_pack", "恢复默认小金", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出小金", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &settings_i,
                    &test_notify_i,
                    &win_notify_i,
                    &pomo_i,
                    &patrol_i,
                    &idle_i,
                    &eat_i,
                    &happy_i,
                    &ai_i,
                    &dance_i,
                    &sleep_i,
                    &reset_pack_i,
                    &quit_i,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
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
                    } else if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit("tray-action", id);
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            tray_builder.build(app)?;

            // Poll global cursor position + fullscreen foreground auto-hide
            let app_handle = app.handle().clone();
            let settings_c = settings_state.clone();
            std::thread::spawn(move || {
                let mut was_inside = false;
                let mut hidden_by_fullscreen = false;
                let mut tick: u32 = 0;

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
                                hidden_by_fullscreen = true;
                            }
                        } else if hidden_by_fullscreen {
                            let _ = win.show();
                            hidden_by_fullscreen = false;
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
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
