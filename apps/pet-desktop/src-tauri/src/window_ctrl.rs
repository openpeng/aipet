use tauri::{LogicalSize, Size, WebviewWindow};

pub fn apply_pet_scale(win: &WebviewWindow, scale: f64) -> Result<(), String> {
    let clamped = scale.clamp(0.55, 1.5);
    let pet_px = (340.0 * clamped).round();
    let w = (pet_px + 20.0).max(340.0);
    let h = 92.0 + pet_px + 34.0;
    win.set_size(Size::Logical(LogicalSize::new(w, h)))
        .map_err(|e| e.to_string())
}

/// 常见中英文桌面软件别名，让「微信」「飞书」等通知来源能精准匹配进程名/窗口标题。
pub fn build_search_tokens(source: &str) -> Vec<String> {
    let raw = source.trim();
    if raw.is_empty() {
        return Vec::new();
    }
    let lower = raw.to_lowercase();
    let mut tokens = vec![lower.clone()];
    let aliases: &[(&[&str], &[&str])] = &[
        (&["微信", "wechat", "weixin"], &["wechat", "weixin", "微信"]),
        (&["企业微信", "企微", "wxwork", "wecom"], &["wxwork", "wecom", "企业微信"]),
        (&["飞书", "feishu", "lark"], &["feishu", "lark", "飞书"]),
        (&["钉钉", "dingtalk"], &["dingtalk", "钉钉"]),
        (&["qq", "tim"], &["qq", "tim"]),
        (
            &["vs code", "vscode", "visual studio code", "code"],
            &["code", "visual studio code"],
        ),
        (&["chrome", "google chrome"], &["chrome", "google chrome"]),
        (&["edge", "microsoft edge", "msedge"], &["msedge", "edge"]),
        (&["outlook", "olk"], &["outlook", "olk"]),
        (&["slack"], &["slack"]),
        (&["telegram"], &["telegram"]),
        (&["discord"], &["discord"]),
        (&["cursor"], &["cursor"]),
        (&["idea", "intellij"], &["idea64", "intellij"]),
        (&["wps"], &["wps"]),
    ];
    for (keys, targets) in aliases {
        if keys.iter().any(|k| lower == *k || lower.contains(k)) {
            for t in *targets {
                let s = (*t).to_string();
                if !tokens.contains(&s) {
                    tokens.push(s);
                }
            }
        }
    }
    tokens
}

/// 严格校验 Windows AppUserModelId，防止非法字符或路径穿越注入 explorer 参数。
pub fn is_safe_aumid(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.contains("..") {
        return false;
    }
    trimmed.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(c, '.' | '_' | '-' | '!' | '\\' | '/' | ':' | '{' | '}')
    })
}

#[cfg(target_os = "windows")]
pub fn focus_app(source: Option<&str>, app_id: Option<&str>) -> Result<bool, String> {
    use std::path::Path;
    use windows::{
        core::{BOOL, PWSTR},
        Win32::{
            Foundation::{CloseHandle, HWND, LPARAM},
            System::Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
            UI::WindowsAndMessaging::{
                BringWindowToTop, EnumWindows, GetWindowTextW, GetWindowThreadProcessId,
                IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
            },
        },
    };

    // 第一层：枚举顶层可见窗口，按进程名 / 窗口标题匹配并置顶唤醒
    if let Some(src) = source.map(str::trim).filter(|s| !s.is_empty()) {
        let tokens = build_search_tokens(src);
        if !tokens.is_empty() {
            struct SearchCtx {
                tokens: Vec<String>,
                self_pid: u32,
                best_score: u8,
                best_hwnd: HWND,
            }

            unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
                let ctx = &mut *(lparam.0 as *mut SearchCtx);
                if !IsWindowVisible(hwnd).as_bool() {
                    return BOOL(1);
                }

                let mut pid: u32 = 0;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid == 0 || pid == ctx.self_pid {
                    return BOOL(1);
                }

                let mut title_buf = [0u16; 256];
                let tlen = GetWindowTextW(hwnd, &mut title_buf);
                let title = if tlen > 0 {
                    String::from_utf16_lossy(&title_buf[..tlen as usize]).to_lowercase()
                } else {
                    String::new()
                };

                let mut exe_stem = String::new();
                if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                    let mut path_buf = [0u16; 512];
                    let mut size = path_buf.len() as u32;
                    if QueryFullProcessImageNameW(
                        handle,
                        PROCESS_NAME_WIN32,
                        PWSTR(path_buf.as_mut_ptr()),
                        &mut size,
                    )
                    .is_ok()
                        && size > 0
                    {
                        let full = String::from_utf16_lossy(&path_buf[..size as usize]);
                        if let Some(stem) = Path::new(&full).file_stem().and_then(|s| s.to_str()) {
                            exe_stem = stem.to_lowercase();
                        }
                    }
                    let _ = CloseHandle(handle);
                }

                // 无标题的纯辅助窗口容易误匹配，跳过
                if title.is_empty() && exe_stem.is_empty() {
                    return BOOL(1);
                }

                let mut score = 0u8;
                for tok in &ctx.tokens {
                    if !exe_stem.is_empty() && exe_stem == *tok {
                        score = score.max(if title.is_empty() { 2 } else { 4 });
                    } else if !exe_stem.is_empty() && exe_stem.contains(tok.as_str()) {
                        score = score.max(if title.is_empty() { 1 } else { 3 });
                    } else if !title.is_empty() && title.contains(tok.as_str()) {
                        score = score.max(2);
                    }
                }

                if score > ctx.best_score {
                    ctx.best_score = score;
                    ctx.best_hwnd = hwnd;
                }
                BOOL(1)
            }

            let mut ctx = SearchCtx {
                tokens,
                self_pid: std::process::id(),
                best_score: 0,
                best_hwnd: HWND(std::ptr::null_mut()),
            };
            unsafe {
                let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut SearchCtx as isize));
                if ctx.best_score > 0 && !ctx.best_hwnd.0.is_null() {
                    if IsIconic(ctx.best_hwnd).as_bool() {
                        let _ = ShowWindow(ctx.best_hwnd, SW_RESTORE);
                    }
                    let _ = BringWindowToTop(ctx.best_hwnd);
                    let _ = SetForegroundWindow(ctx.best_hwnd);
                    return Ok(true);
                }
            }
        }
    }

    // 第二层兜底：通过 AppUserModelId 拉起（适合 UWP/MSIX 或缩在托盘的应用）
    if let Some(aumid) = app_id.map(str::trim).filter(|s| is_safe_aumid(s)) {
        std::process::Command::new("explorer.exe")
            .arg(format!("shell:AppsFolder\\{aumid}"))
            .spawn()
            .map_err(|e| format!("唤起应用失败: {e}"))?;
        return Ok(true);
    }

    Ok(false)
}

#[cfg(target_os = "macos")]
pub fn focus_app(source: Option<&str>, _app_id: Option<&str>) -> Result<bool, String> {
    let Some(src) = source.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(false);
    };
    if src.chars().any(|c| c.is_control()) {
        return Err("无效的应用名称".to_string());
    }
    std::process::Command::new("open")
        .args(["-a", src])
        .spawn()
        .map_err(|e| format!("唤起应用失败: {e}"))?;
    Ok(true)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn focus_app(_source: Option<&str>, _app_id: Option<&str>) -> Result<bool, String> {
    Ok(false)
}

#[cfg(target_os = "windows")]
pub fn is_foreground_fullscreen() -> bool {
    use windows::Win32::{
        Foundation::RECT,
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        UI::WindowsAndMessaging::{
            GetClassNameW, GetForegroundWindow, GetWindowRect, IsIconic, IsWindowVisible,
        },
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return false;
        }

        let mut cls_buf = [0u16; 128];
        let len = GetClassNameW(hwnd, &mut cls_buf);
        if len > 0 {
            let cls = String::from_utf16_lossy(&cls_buf[..len as usize]);
            if matches!(
                cls.as_str(),
                "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
            ) {
                return false;
            }
        }

        let mut win_rect = RECT::default();
        if GetWindowRect(hwnd, &mut win_rect).is_err() {
            return false;
        }

        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return false;
        }

        let mr = mi.rcMonitor;
        win_rect.left <= mr.left
            && win_rect.top <= mr.top
            && win_rect.right >= mr.right
            && win_rect.bottom >= mr.bottom
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_foreground_fullscreen() -> bool {
    false
}

/// 系统级空闲秒数：距上一次键盘 / 鼠标输入过了多久。
/// 用来区分「用户正在忙」与「用户离开了座位」——比「多久没碰桌宠」准得多。
#[cfg(target_os = "windows")]
pub fn system_idle_secs() -> u64 {
    use windows::Win32::{
        System::SystemInformation::GetTickCount,
        UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
    };

    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        if !GetLastInputInfo(&mut info).as_bool() {
            return 0;
        }
        // dwTime 是 32 位毫秒计数，跨 49.7 天会回绕，必须用 wrapping_sub
        let elapsed = GetTickCount().wrapping_sub(info.dwTime);
        u64::from(elapsed / 1000)
    }
}

#[cfg(not(target_os = "windows"))]
pub fn system_idle_secs() -> u64 {
    0
}

/// 寻找最靠前的可见普通应用窗口矩形 (left, top, right, bottom)，跳过桌宠自身、桌面与任务栏。
#[cfg(target_os = "windows")]
pub fn find_target_window_rect() -> Option<(i32, i32, i32, i32)> {
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{HWND, LPARAM, RECT},
            UI::WindowsAndMessaging::{
                EnumWindows, GetClassNameW, GetWindowLongW, GetWindowRect, GetWindowTextW,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
            },
        },
    };

    struct Ctx {
        self_pid: u32,
        found: Option<(i32, i32, i32, i32)>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 || pid == ctx.self_pid {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
            return BOOL(1);
        }
        let mut cls_buf = [0u16; 128];
        let clen = GetClassNameW(hwnd, &mut cls_buf);
        if clen > 0 {
            let cls = String::from_utf16_lossy(&cls_buf[..clen as usize]);
            if matches!(
                cls.as_str(),
                "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Windows.UI.Core.CoreWindow"
            ) {
                return BOOL(1);
            }
        }
        let mut title_buf = [0u16; 64];
        if GetWindowTextW(hwnd, &mut title_buf) == 0 {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1);
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w < 240 || h < 160 {
            return BOOL(1);
        }
        ctx.found = Some((rect.left, rect.top, rect.right, rect.bottom));
        BOOL(0)
    }

    let mut ctx = Ctx {
        self_pid: std::process::id(),
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.found
}

#[cfg(not(target_os = "windows"))]
pub fn find_target_window_rect() -> Option<(i32, i32, i32, i32)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_common_chinese_app_aliases() {
        let tokens = build_search_tokens("企业微信");
        assert!(tokens.contains(&"wxwork".to_string()));
        let tokens = build_search_tokens("微信");
        assert!(tokens.contains(&"wechat".to_string()));
        let tokens = build_search_tokens("飞书");
        assert!(tokens.contains(&"lark".to_string()));
    }

    #[test]
    fn validates_aumid_safety() {
        assert!(is_safe_aumid("Microsoft.WindowsStore_8wekyb3d8bbwe!App"));
        assert!(is_safe_aumid("Tencent.WeChat"));
        assert!(!is_safe_aumid(""));
        assert!(!is_safe_aumid("bad & calc.exe"));
        assert!(!is_safe_aumid("../evil"));
    }
}
