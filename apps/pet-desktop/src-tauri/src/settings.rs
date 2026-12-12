use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyRule {
    pub id: String,
    pub enabled: bool,
    pub keyword: String,
    pub action: String,
    pub title_prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub scale: f64,
    pub fullscreen_hide: bool,
    pub muted: bool,
    #[serde(default)]
    pub dismiss_system_toast: bool,
    pub rules: Vec<NotifyRule>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            scale: 1.0,
            fullscreen_hide: true,
            muted: false,
            dismiss_system_toast: false,
            rules: vec![
                NotifyRule {
                    id: "r1".into(),
                    enabled: true,
                    keyword: "报错|失败|error|fail|告警|异常".into(),
                    action: "05_生气".into(),
                    title_prefix: "⚠️ 异常告警".into(),
                },
                NotifyRule {
                    id: "r2".into(),
                    enabled: true,
                    keyword: "完成|成功|done|success|通过".into(),
                    action: "03_开心".into(),
                    title_prefix: "✅ 任务完成".into(),
                },
                NotifyRule {
                    id: "r3".into(),
                    enabled: true,
                    keyword: "会议|日程|提醒|schedule".into(),
                    action: "06_我是最牛的AI".into(),
                    title_prefix: "📅 日程提醒".into(),
                },
                NotifyRule {
                    id: "r4".into(),
                    enabled: true,
                    keyword: "吃饭|干饭|午饭|晚饭|外卖".into(),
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

    pub fn match_rule(&self, text: &str) -> (String, Option<String>) {
        let lower = text.to_lowercase();
        let settings = self.get();
        for rule in settings.rules {
            if !rule.enabled || rule.keyword.trim().is_empty() {
                continue;
            }
            let hit = rule
                .keyword
                .split('|')
                .map(|k| k.trim().to_lowercase())
                .filter(|k| !k.is_empty())
                .any(|k| lower.contains(&k));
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
