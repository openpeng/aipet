//! AI 聊天 Agent（P0 最小闭环）
//!
//! 设计约束（见 docs/pet-desktop-roadmap.md §7）：
//! - 复用系统 curl 调 OpenAI 兼容 API，不引入 TLS 依赖、不起常驻进程
//! - key 存在独立文件，只写不读回前端；curl 命令行也不携带 key
//! - 单一工具 play_action，模型给的动作 id 必须在白名单内
//! - 3 秒超时，任何失败都由前端降级为固定台词
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

const DEFAULT_BASE_URL: &str = "https://api.deepseek.com/v1";
const DEFAULT_MODEL: &str = "deepseek-chat";
const LOCAL_BASE_URL: &str = "http://127.0.0.1:11434/v1";
const TIMEOUT_SEC: u32 = 3;
const MAX_REPLY_CHARS: usize = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReply {
    /// 展示在气泡里的话，总是非空
    pub reply: String,
    /// 模型选中的动作 id；非法或缺失时为 None
    pub action: Option<String>,
}

impl ChatReply {
    fn fallback() -> Self {
        Self {
            reply: String::new(),
            action: None,
        }
    }
}

/// LLM 配置（非敏感字段，来自 AppSettings）
#[derive(Debug, Clone)]
pub struct LlmConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
}

impl LlmConfig {
    pub fn from_settings(settings: &crate::settings::AppSettings) -> Self {
        let cloud = settings.chat_provider.trim() != "local";
        let base_url = if settings.chat_base_url.trim().is_empty() {
            if cloud {
                DEFAULT_BASE_URL.to_string()
            } else {
                LOCAL_BASE_URL.to_string()
            }
        } else {
            settings.chat_base_url.trim().to_string()
        };
        let model = if settings.chat_model.trim().is_empty() {
            DEFAULT_MODEL.to_string()
        } else {
            settings.chat_model.trim().to_string()
        };
        Self {
            provider: settings.chat_provider.trim().to_string(),
            base_url,
            model,
        }
    }
}

/// API key 只在 Rust 侧读写，绝不进入 get_settings 的返回值
pub struct AgentState {
    secret_path: PathBuf,
}

impl AgentState {
    pub fn new(secret_path: PathBuf) -> Self {
        Self { secret_path }
    }

    pub fn has_key(&self) -> bool {
        fs::read_to_string(&self.secret_path)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    }

    /// 保存 key。传空字符串表示清除。
    pub fn set_key(&self, key: &str) -> Result<(), String> {
        let trimmed = key.trim();
        if let Some(parent) = self.secret_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if trimmed.is_empty() {
            let _ = fs::remove_file(&self.secret_path);
            return Ok(());
        }
        if trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("密钥不能包含空白字符".to_string());
        }
        fs::write(&self.secret_path, trimmed).map_err(|e| e.to_string())
    }

    fn read_key(&self) -> Option<String> {
        fs::read_to_string(&self.secret_path)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }
}

fn stamp() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn ensure_api_url(base: &str) -> Result<String, String> {
    let lower = base.to_ascii_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return Err("接口地址只支持 http(s)".to_string());
    }
    Ok(format!("{}/chat/completions", base.trim_end_matches('/')))
}

fn build_system_prompt(allowed_actions: &[String], memories: &[String]) -> String {
    let actions = if allowed_actions.is_empty() {
        "（当前角色包没有可用动作，不要调用 play_action）".to_string()
    } else {
        allowed_actions.join(" / ")
    };
    let recall = if memories.is_empty() {
        "（暂无）".to_string()
    } else {
        memories.join("；")
    };
    format!(
        "你是桌面宠物小金，一只陪用户在工作电脑上待着的小伙伴。\n\
         说话规则：用中文、口语化、最多两句话、总共不超过60字；\n\
         不要当通用助手，不列清单、不问问题、不给建议、不说「作为AI」；\n\
         语气随和，带一点小脾气和偏心。\n\
         你可以用动作表达情绪，但只能从这些 id 里选，且并非每句都要选：{actions}。\n\
         关于用户，你知道的（可能不准，别主动报出来，只在自然时用一句带过）：{recall}。"
    )
}

fn build_request_body(
    config: &LlmConfig,
    system: &str,
    user_text: &str,
    allowed_actions: &[String],
) -> String {
    let tools = if allowed_actions.is_empty() {
        json!([])
    } else {
        json!([{
            "type": "function",
            "function": {
                "name": "play_action",
                "description": "根据此刻的情绪播放一个动作",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": allowed_actions
                        }
                    },
                    "required": ["action"]
                }
            }
        }])
    };
    let tool_choice = if allowed_actions.is_empty() {
        "none"
    } else {
        "auto"
    };
    json!({
        "model": config.model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user_text }
        ],
        "tools": tools,
        "tool_choice": tool_choice,
        "max_tokens": 200,
        "temperature": 0.85,
        "stream": false
    })
    .to_string()
}

/// 用 curl 的 @file 传 header，避免 key 出现在进程命令行里。
fn curl_post(url: &str, body: &str, key: Option<&str>) -> Result<String, String> {
    let dir = std::env::temp_dir();
    let name = format!("xiaojin-llm-{}", stamp());
    let body_path = dir.join(format!("{name}.json"));
    let header_path = dir.join(format!("{name}.hdr"));

    let cleanup = |p: &Path| {
        let _ = fs::remove_file(p);
    };
    if let Err(e) = fs::write(&body_path, body) {
        return Err(format!("写请求失败: {e}"));
    }
    let mut args: Vec<String> = vec![
        "-sS".into(),
        "--fail".into(),
        "--show-error".into(),
        "--max-time".into(),
        TIMEOUT_SEC.to_string(),
        "--proto".into(),
        "=https,http".into(),
        "--proto-redir".into(),
        "=https,http".into(),
    ];
    if let Some(k) = key {
        let header = format!("Authorization: Bearer {k}\n");
        if let Err(e) = fs::write(&header_path, header) {
            cleanup(&body_path);
            return Err(format!("写密钥文件失败: {e}"));
        }
        args.push("-H".into());
        args.push(format!("@{}", header_path.display()));
    }
    args.push("-H".into());
    args.push("Content-Type: application/json".into());
    args.push("-d".into());
    args.push(format!("@{}", body_path.display()));
    args.push(url.to_string());

    let result = Command::new("curl").args(&args).output();
    cleanup(&body_path);
    cleanup(&header_path);

    let out = result.map_err(|e| format!("无法启动 curl: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        // 只保留首行，避免把请求细节回传到前端
        let first = err.lines().next().unwrap_or("请求失败").trim();
        return Err(format!("请求失败: {first}"));
    }
    String::from_utf8(out.stdout).map_err(|_| "返回内容不是 UTF-8".to_string())
}

fn parse_reply(raw: &str, allowed_actions: &[String]) -> Result<ChatReply, String> {
    let v: Value = serde_json::from_str(raw).map_err(|_| "返回不是合法 JSON".to_string())?;
    let choice = v
        .get("choices")
        .and_then(|c| c.get(0))
        .ok_or_else(|| "返回没有 choices".to_string())?;
    let message = &choice["message"];

    let text = message
        .get("content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(MAX_REPLY_CHARS)
        .collect::<String>();

    let mut action: Option<String> = None;
    if let Some(calls) = message.get("tool_calls").and_then(|c| c.as_array()) {
        for call in calls {
            if call["function"]["name"].as_str() != Some("play_action") {
                continue;
            }
            let args_raw = call["function"]["arguments"].as_str().unwrap_or("{}");
            if let Ok(args) = serde_json::from_str::<Value>(args_raw) {
                if let Some(id) = args.get("action").and_then(|a| a.as_str()) {
                    if allowed_actions.iter().any(|a| a == id) {
                        action = Some(id.to_string());
                        break;
                    }
                }
            }
        }
    }

    if text.is_empty() && action.is_none() {
        return Err("返回内容为空".to_string());
    }
    Ok(ChatReply {
        reply: text,
        action,
    })
}

/// 单次聊天；任何异常返回 Err，由前端降级到固定台词。
pub fn chat(
    user_text: &str,
    config: &LlmConfig,
    state: &AgentState,
    allowed_actions: &[String],
    memories: &[String],
) -> Result<ChatReply, String> {
    let text = user_text.trim();
    if text.is_empty() {
        return Ok(ChatReply::fallback());
    }
    let url = ensure_api_url(&config.base_url)?;
    let key = if config.provider == "local" {
        None
    } else {
        Some(
            state
                .read_key()
                .ok_or_else(|| "还没有配置 API Key".to_string())?,
        )
    };
    let system = build_system_prompt(allowed_actions, memories);
    let body = build_request_body(config, &system, text, allowed_actions);
    let raw = curl_post(&url, &body, key.as_deref())?;
    parse_reply(&raw, allowed_actions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_text_and_action() {
        let raw = r#"{"choices":[{"message":{"content":"今天辛苦啦，抱抱。","tool_calls":[{"function":{"name":"play_action","arguments":"{\"action\":\"04_挨打\"}"}}]}}]}"#;
        let got = parse_reply(raw, &["04_挨打".to_string()]).unwrap();
        assert_eq!(got.reply, "今天辛苦啦，抱抱。");
        assert_eq!(got.action.as_deref(), Some("04_挨打"));
    }

    #[test]
    fn rejects_action_out_of_whitelist() {
        let raw = r#"{"choices":[{"message":{"content":"好呀","tool_calls":[{"function":{"name":"play_action","arguments":"{\"action\":\"99_乱编\"}"}}]}}]}"#;
        let got = parse_reply(raw, &["04_挨打".to_string()]).unwrap();
        assert_eq!(got.reply, "好呀");
        assert_eq!(got.action, None);
    }

    #[test]
    fn api_url_only_http() {
        assert!(ensure_api_url("https://api.deepseek.com/v1").is_ok());
        assert!(ensure_api_url("file:///etc/passwd").is_err());
    }
}
