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

fn default_chat_base_url() -> String {
    "https://api.deepseek.com/v1".to_string()
}

fn default_chat_model() -> String {
    "deepseek-chat".to_string()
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
    pub rules: Vec<NotifyRule>,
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
        }
    }
}

pub struct SettingsState {
    path: PathBuf,
    inner: Mutex<AppSettings>,
}

impl SettingsState {
    pub fn load(path: PathBuf) -> Self {
        let loaded = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
            .unwrap_or_default();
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
