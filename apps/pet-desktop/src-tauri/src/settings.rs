use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyRule {
    pub id: String,
    pub enabled: bool,
    /// 多个关键词用 | 分隔；为空表示只按来源匹配
    pub keyword: String,
    /// 来源过滤（App 显示名或进程名关键字，多个用 | 分隔）；为空或 * 表示不限来源
    #[serde(default)]
    pub source: String,
    pub action: String,
    pub title_prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    pub id: String,
    pub enabled: bool,
    /// 间隔分钟数：进入生效时段后每隔这么久提醒一次
    pub interval_min: u32,
    /// 生效时段起，HH:MM；留空或起 >= 止 = 全天生效
    pub window_start: String,
    /// 生效时段止，HH:MM
    pub window_end: String,
    /// 提醒内容（气泡正文）
    pub message: String,
    /// 触发时播放的动作 id
    pub action: String,
}

fn default_true() -> bool {
    true
}

fn default_idle_after_sec() -> u64 {
    150
}

fn default_dnd_start() -> String {
    "23:00".to_string()
}

fn default_dnd_end() -> String {
    "07:30".to_string()
}

fn default_chat_provider() -> String {
    "cloud".to_string()
}

fn default_reminder_action() -> String {
    "03_开心".to_string()
}

/// 出厂带两条示例（默认停用，生效时段 09:00-21:00），用户改间隔启用即可
fn default_reminders() -> Vec<Reminder> {
    vec![
        Reminder {
            id: "rem_activity".into(),
            enabled: false,
            interval_min: 45,
            window_start: "09:00".into(),
            window_end: "21:00".into(),
            message: "起来活动一下，伸个懒腰吧～".into(),
            action: default_reminder_action(),
        },
        Reminder {
            id: "rem_water".into(),
            enabled: false,
            interval_min: 60,
            window_start: "09:00".into(),
            window_end: "21:00".into(),
            message: "喝口水，休息五分钟～".into(),
            action: default_reminder_action(),
        },
    ]
}

/// 校验 "HH:MM"（两位时、两位分），与前端 `type="time"` 的产出一致
pub fn valid_clock(s: &str) -> bool {
    let t = s.trim();
    let Some((h, m)) = t.split_once(':') else {
        return false;
    };
    if h.len() != 2 || m.len() != 2 {
        return false;
    }
    match (h.parse::<u8>(), m.parse::<u8>()) {
        (Ok(hour), Ok(minute)) => hour <= 23 && minute <= 59,
        _ => false,
    }
}

fn default_chat_base_url() -> String {
    "https://api.deepseek.com/v1".to_string()
}

fn default_chat_model() -> String {
    "deepseek-chat".to_string()
}

fn default_assistant_url() -> String {
    "http://127.0.0.1:19821".to_string()
}

fn default_assistant_web_url() -> String {
    "http://127.0.0.1:19821".to_string()
}

/// 旧版「外部助理」默认值迁移：3456→19821、5173→19821。返回是否有改动。
fn migrate_legacy_assistant_urls(cfg: &mut AppSettings) -> bool {
    let mut changed = false;
    if cfg.assistant_url.trim().trim_end_matches('/') == "http://127.0.0.1:3456" {
        cfg.assistant_url = default_assistant_url();
        changed = true;
    }
    if cfg
        .assistant_web_url
        .trim()
        .trim_end_matches('/')
        == "http://127.0.0.1:5173"
    {
        cfg.assistant_web_url = default_assistant_web_url();
        changed = true;
    }
    changed
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub scale: f64,
    pub fullscreen_hide: bool,
    pub muted: bool,
    #[serde(default)]
    pub dismiss_system_toast: bool,
    /// 空闲时自主播放动作
    #[serde(default = "default_true")]
    pub idle_enabled: bool,
    /// 判定为空闲的秒数
    #[serde(default = "default_idle_after_sec")]
    pub idle_after_sec: u64,
    /// 深夜自动进入睡觉状态
    #[serde(default = "default_true")]
    pub night_sleep: bool,
    /// 跟随鼠标朝向 / 摸头反应
    #[serde(default = "default_true")]
    pub follow_cursor: bool,
    /// 勿扰时段：只收进通知箱，不弹气泡、不发音、不切动作
    #[serde(default)]
    pub dnd_enabled: bool,
    #[serde(default = "default_dnd_start")]
    pub dnd_start: String,
    #[serde(default = "default_dnd_end")]
    pub dnd_end: String,
    /// 窗口位置（物理像素），用于重启后恢复
    #[serde(default)]
    pub window_x: Option<i32>,
    #[serde(default)]
    pub window_y: Option<i32>,
    /// 番茄钟结束时间（epoch ms），重启后据此恢复剩余时间
    #[serde(default)]
    pub pomodoro_ends_at: Option<i64>,
    /// 记忆开关：关闭后不再记录、不再召回
    #[serde(default = "default_true")]
    pub memory_enabled: bool,
    /// 皮肤市场目录地址（JSON），留空表示不启用
    #[serde(default)]
    pub market_url: String,
    /// AI 聊天开关：关闭后双击退回固定台词
    #[serde(default)]
    pub chat_enabled: bool,
    /// cloud / local，本地走 Ollama 兼容端点
    #[serde(default = "default_chat_provider")]
    pub chat_provider: String,
    /// OpenAI 兼容 API 根地址（不含 /chat/completions）
    #[serde(default = "default_chat_base_url")]
    pub chat_base_url: String,
    /// 模型名
    #[serde(default = "default_chat_model")]
    pub chat_model: String,
    /// 是否启用内置助理（桌宠侧随手记 / 问助理 / 打开工作台）
    #[serde(default)]
    pub assistant_enabled: bool,
    /// 内置助理 API 根地址（默认 127.0.0.1:19821，由 sidecar 托管）
    #[serde(default = "default_assistant_url")]
    pub assistant_url: String,
    /// 助理工作台网页地址（默认同 sidecar 的静态托管入口）
    #[serde(default = "default_assistant_web_url")]
    pub assistant_web_url: String,
    pub rules: Vec<NotifyRule>,
    /// 定时提醒列表：前端按 HH:MM 到点触发，走 pet-notify 通知链路
    #[serde(default = "default_reminders")]
    pub reminders: Vec<Reminder>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            scale: 1.0,
            fullscreen_hide: true,
            muted: false,
            dismiss_system_toast: false,
            idle_enabled: true,
            idle_after_sec: default_idle_after_sec(),
            night_sleep: true,
            follow_cursor: true,
            dnd_enabled: false,
            dnd_start: default_dnd_start(),
            dnd_end: default_dnd_end(),
            window_x: None,
            window_y: None,
            pomodoro_ends_at: None,
            memory_enabled: true,
            market_url: String::new(),
            chat_enabled: false,
            chat_provider: default_chat_provider(),
            chat_base_url: default_chat_base_url(),
            chat_model: default_chat_model(),
            assistant_enabled: false,
            assistant_url: default_assistant_url(),
            assistant_web_url: default_assistant_web_url(),
            rules: vec![
                NotifyRule {
                    id: "r1".into(),
                    enabled: true,
                    keyword: "报错|失败|error|fail|告警|异常".into(),
                    source: String::new(),
                    action: "05_生气".into(),
                    title_prefix: "⚠️ 异常告警".into(),
                },
                NotifyRule {
                    id: "r2".into(),
                    enabled: true,
                    keyword: "完成|成功|done|success|通过".into(),
                    source: String::new(),
                    action: "03_开心".into(),
                    title_prefix: "✅ 任务完成".into(),
                },
                NotifyRule {
                    id: "r3".into(),
                    enabled: true,
                    keyword: "会议|日程|提醒|schedule".into(),
                    source: String::new(),
                    action: "06_我是最牛的AI".into(),
                    title_prefix: "📅 日程提醒".into(),
                },
                NotifyRule {
                    id: "r4".into(),
                    enabled: true,
                    keyword: "吃饭|干饭|午饭|晚饭|外卖".into(),
                    source: String::new(),
                    action: "01_吃饭".into(),
                    title_prefix: "🍚 干饭时间".into(),
                },
            ],
            reminders: default_reminders(),
        }
    }
}

pub struct SettingsState {
    path: PathBuf,
    inner: Mutex<AppSettings>,
}

impl SettingsState {
    pub fn load(path: PathBuf) -> Self {
        let mut loaded = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
            .unwrap_or_default();
        // 旧版本默认值（独立 aibotnote 的 3456 / 5173）迁移到内置 sidecar 的 19821
        if migrate_legacy_assistant_urls(&mut loaded) {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_string_pretty(&loaded) {
                let _ = fs::write(&path, json);
            }
        }
        Self {
            path,
            inner: Mutex::new(loaded),
        }
    }

    pub fn get(&self) -> AppSettings {
        self.inner.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn update(&self, mut next: AppSettings) -> Result<AppSettings, String> {
        next.scale = next.scale.clamp(0.55, 1.5);
        next.idle_after_sec = next.idle_after_sec.clamp(30, 3600);
        next.reminders = normalize_reminders(next.reminders);
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let json = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        fs::write(&self.path, json).map_err(|e| e.to_string())?;
        if let Ok(mut g) = self.inner.lock() {
            *g = next.clone();
        }
        Ok(next)
    }

    /// 按「规则顺序」匹配：先看来源过滤，再看关键词。
    pub fn match_rule(&self, source: &str, text: &str) -> (String, Option<String>) {
        let lower_text = text.to_lowercase();
        let lower_source = source.to_lowercase();
        let settings = self.get();
        for rule in settings.rules {
            if !rule.enabled {
                continue;
            }

            let source_spec = rule.source.trim();
            let source_ok = if source_spec.is_empty() || source_spec == "*" {
                true
            } else {
                source_spec
                    .split('|')
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
                    .any(|s| lower_source.contains(&s))
            };
            if !source_ok {
                continue;
            }

            let keyword = rule.keyword.trim();
            let hit = if keyword.is_empty() {
                // 没有关键词时，必须限定了来源才算命中，避免一条规则吞掉全部通知
                !source_spec.is_empty() && !lower_source.is_empty()
            } else {
                keyword
                    .split('|')
                    .map(|k| k.trim().to_lowercase())
                    .filter(|k| !k.is_empty())
                    .any(|k| lower_text.contains(&k))
            };

            if hit {
                let prefix = if rule.title_prefix.trim().is_empty() {
                    None
                } else {
                    Some(rule.title_prefix)
                };
                return (rule.action, prefix);
            }
        }
        ("03_开心".to_string(), None)
    }
}

/// 保存前整理提醒列表：去掉空 id / 重复 id，间隔钳制到 1~1440 分钟，
/// 生效时段非法（留空 / 格式错 / 起 >= 止）清空视为全天，文案与动作 id 做长度钳制，空动作回退默认「开心」。
fn normalize_reminders(reminders: Vec<Reminder>) -> Vec<Reminder> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(reminders.len());
    for mut r in reminders {
        if r.id.is_empty() || !seen.insert(r.id.clone()) {
            continue;
        }
        r.interval_min = r.interval_min.clamp(1, 1440);
        let start_ok = valid_clock(&r.window_start);
        let end_ok = valid_clock(&r.window_end);
        let start_min = parse_clock_min(&r.window_start);
        let end_min = parse_clock_min(&r.window_end);
        if !start_ok || !end_ok || start_min >= end_min {
            r.window_start.clear();
            r.window_end.clear();
        }
        r.message = r.message.chars().take(60).collect();
        r.action = r.action.chars().take(64).collect();
        if r.action.trim().is_empty() {
            r.action = default_reminder_action();
        }
        out.push(r);
    }
    out
}

/// "HH:MM" → 当天分钟数（0~1439）；非法返回 None
fn parse_clock_min(s: &str) -> Option<u16> {
    let (h, m) = s.trim().split_once(':')?;
    let hour: u16 = h.parse().ok()?;
    let minute: u16 = m.parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(hour * 60 + minute)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_validation_requires_hhmm() {
        assert!(valid_clock("10:00"));
        assert!(valid_clock("23:59"));
        assert!(!valid_clock("24:00"));
        assert!(!valid_clock("10:60"));
        assert!(!valid_clock("8:05"));
        assert!(!valid_clock("10:5"));
        assert!(!valid_clock(""));
        assert!(!valid_clock("10:00:00"));
    }

    #[test]
    fn reminders_normalize_dedupes_and_sanitizes() {
        let rems = vec![
            Reminder {
                id: "a".into(),
                enabled: true,
                interval_min: 30,
                window_start: "09:00".into(),
                window_end: "21:00".into(),
                message: "喝水".into(),
                action: "".into(),
            },
            // 重复 id 会被丢弃
            Reminder {
                id: "a".into(),
                enabled: true,
                interval_min: 60,
                window_start: "09:00".into(),
                window_end: "21:00".into(),
                message: "重复项".into(),
                action: "01_吃饭".into(),
            },
            // 空 id 会被丢弃
            Reminder {
                id: "".into(),
                enabled: true,
                interval_min: 60,
                window_start: "09:00".into(),
                window_end: "21:00".into(),
                message: "无 id".into(),
                action: "01_吃饭".into(),
            },
            // 起 >= 止：窗口清空视为全天
            Reminder {
                id: "b".into(),
                enabled: true,
                interval_min: 60,
                window_start: "21:00".into(),
                window_end: "09:00".into(),
                message: "倒置窗口".into(),
                action: "03_开心".into(),
            },
            // 非法时间 / 空窗口：同样清空；间隔 0 被钳到 1
            Reminder {
                id: "d".into(),
                enabled: true,
                interval_min: 0,
                window_start: "25:99".into(),
                window_end: "".into(),
                message: "非法窗口".into(),
                action: "03_开心".into(),
            },
            // 超长文案被截断
            Reminder {
                id: "c".into(),
                enabled: true,
                interval_min: 60,
                window_start: "09:00".into(),
                window_end: "21:00".into(),
                message: "长".repeat(80),
                action: "03_开心".into(),
            },
        ];
        let out = normalize_reminders(rems);
        assert_eq!(out.len(), 4);
        let a = out.iter().find(|r| r.id == "a").unwrap();
        assert_eq!(a.message, "喝水");
        assert_eq!(a.action, "03_开心");
        let b = out.iter().find(|r| r.id == "b").unwrap();
        assert!(b.window_start.is_empty() && b.window_end.is_empty());
        let d = out.iter().find(|r| r.id == "d").unwrap();
        assert_eq!(d.interval_min, 1);
        assert!(d.window_start.is_empty() && d.window_end.is_empty());
        let c = out.iter().find(|r| r.id == "c").unwrap();
        assert_eq!(c.message.chars().count(), 60);
    }

    #[test]
    fn default_reminders_are_sane_but_disabled() {
        let d = default_reminders();
        assert_eq!(d.len(), 2);
        for r in &d {
            assert!(!r.enabled);
            assert!((1..=1440).contains(&r.interval_min));
            assert!(valid_clock(&r.window_start));
            assert!(valid_clock(&r.window_end));
            assert!(parse_clock_min(&r.window_start) < parse_clock_min(&r.window_end));
            assert!(!r.message.trim().is_empty());
            assert!(!r.action.is_empty());
        }
    }

    #[test]
    fn legacy_assistant_urls_migrate_to_builtin_sidecar() {
        let mut cfg = AppSettings::default();
        cfg.assistant_url = "http://127.0.0.1:3456".into();
        cfg.assistant_web_url = "http://127.0.0.1:5173".into();
        assert!(migrate_legacy_assistant_urls(&mut cfg));
        assert_eq!(cfg.assistant_url, "http://127.0.0.1:19821");
        assert_eq!(cfg.assistant_web_url, "http://127.0.0.1:19821");
        // 迁移幂等；自定义地址不被改写
        assert!(!migrate_legacy_assistant_urls(&mut cfg));
        cfg.assistant_url = "http://127.0.0.1:19999".into();
        cfg.assistant_web_url = "http://127.0.0.1:8888".into();
        assert!(!migrate_legacy_assistant_urls(&mut cfg));
        assert_eq!(cfg.assistant_url, "http://127.0.0.1:19999");
    }
}
