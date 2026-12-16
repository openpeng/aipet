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
/// 推理类模型（如 deepseek-v4.1-flash）会把大量 token 花在 reasoning_content 上，
/// 预算太小会导致正文 content 为 null。这里给足预算，正文长度由提示词约束。
const MAX_TOKENS: u32 = 900;
const TIMEOUT_SEC: u32 = 20;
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

    /// 供 Rust 宿主注入 sidecar 环境变量（绝不暴露给前端或写入命令行）。
    pub fn key_value(&self) -> Option<String> {
        self.read_key()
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

/// 候选动作：id 之外还要带上「什么时候用」，否则模型只能靠 id 猜
#[derive(Debug, Clone)]
pub struct ActionOption {
    pub id: String,
    pub label: String,
    pub description: String,
    pub tags: Vec<String>,
}

impl ActionOption {
    fn to_prompt_line(&self) -> String {
        let desc = if self.description.trim().is_empty() {
            self.label.clone()
        } else {
            self.description.trim().to_string()
        };
        let tags = if self.tags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", self.tags.join(","))
        };
        format!("- {}（{}）：{}{}", self.id, self.label, desc, tags)
    }
}

fn build_system_prompt(
    speaker: &str,
    persona: Option<&str>,
    allowed_actions: &[ActionOption],
    memories: &[String],
) -> String {
    let speaker = if speaker.trim().is_empty() {
        "小金"
    } else {
        speaker.trim()
    };
    let persona_line = match persona.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => format!("角色性格与口吻：{p}\n"),
        None => "语气随和，带一点小脾气和偏心。\n".to_string(),
    };
    let actions = if allowed_actions.is_empty() {
        "（当前角色包没有可用动作，不要调用 play_action）".to_string()
    } else {
        allowed_actions
            .iter()
            .map(|a| a.to_prompt_line())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let recall = if memories.is_empty() {
        "（暂无）".to_string()
    } else {
        memories.join("；")
    };
    format!(
        "你是桌面宠物{speaker}，一只陪用户在工作电脑上待着的小伙伴。\n\
         说话规则：用中文、口语化、最多两句话、总共不超过60字；\n\
         不要当通用助手，不列清单、不问问题、不给建议、不说「作为AI」；\n\
         {persona_line}\
         重要：每一轮都必须先在正文里说一句话，再决定要不要用动作表达情绪；\n\
         不要只调用动作而不说话。\n\
         动作可选下面这些，按「什么时候适合」挑一个最贴切的，也可以不选：\n{actions}\n\
         关于用户，你知道的（可能不准，别主动报出来，只在自然时用一句带过）：{recall}。"
    )
}

fn build_request_body(
    config: &LlmConfig,
    system: &str,
    user_text: &str,
    allowed_actions: &[ActionOption],
) -> String {
    let ids: Vec<&str> = allowed_actions.iter().map(|a| a.id.as_str()).collect();
    let tools = if allowed_actions.is_empty() {
        json!([])
    } else {
        json!([{
            "type": "function",
            "function": {
                "name": "play_action",
                "description": "根据此刻的情绪播放一个动作。只在与台词自然搭配时调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ids,
                            "description": "动作 id，含义见系统提示里的动作清单"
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
        "max_tokens": MAX_TOKENS,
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
        "--show-error".into(),
        "--max-time".into(),
        TIMEOUT_SEC.to_string(),
        "--proto".into(),
        "=https,http".into(),
        "--proto-redir".into(),
        "=https,http".into(),
        // 把 HTTP 状态码拼在末尾，失败时能分辨 401 / 404 / 429 / 5xx
        "--write-out".into(),
        "\n__STATUS__%{http_code}".into(),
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
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let (body, status) = match stdout.split_once("\n__STATUS__") {
        Some((b, s)) => (b.to_string(), s.trim().parse::<u16>().unwrap_or(0)),
        None => (stdout.clone(), 0),
    };

    if !(200..300).contains(&status) {
        let hint = match status {
            0 => "网络不通或超时".to_string(),
            401 | 403 => "密钥无效或没有权限".to_string(),
            404 => "接口地址不对（检查 base URL 是否以 /v1 结尾）".to_string(),
            429 => "请求太频繁或额度用尽".to_string(),
            s if s >= 500 => "服务端错误".to_string(),
            _ => "请求被拒绝".to_string(),
        };
        let detail = body
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .chars()
            .take(120)
            .collect::<String>();
        return Err(if detail.is_empty() {
            format!("请求失败（HTTP {status}：{hint}）")
        } else {
            format!("请求失败（HTTP {status}：{hint}）{detail}")
        });
    }

    if body.trim().is_empty() {
        return Err("服务端返回空响应".to_string());
    }
    Ok(body)
}

fn parse_reply(raw: &str, allowed_actions: &[ActionOption]) -> Result<ChatReply, String> {
    let v: Value = serde_json::from_str(raw).map_err(|_| "返回不是合法 JSON".to_string())?;
    let choice = v
        .get("choices")
        .and_then(|c| c.get(0))
        .ok_or_else(|| "返回没有 choices".to_string())?;
    let message = &choice["message"];

    let mut text = message
        .get("content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut matched_action: Option<&ActionOption> = None;
    if let Some(calls) = message.get("tool_calls").and_then(|c| c.as_array()) {
        for call in calls {
            if call["function"]["name"].as_str() != Some("play_action") {
                continue;
            }
            let args_raw = call["function"]["arguments"].as_str().unwrap_or("{}");
            if let Ok(args) = serde_json::from_str::<Value>(args_raw) {
                if let Some(id) = args.get("action").and_then(|a| a.as_str()) {
                    if let Some(found) = allowed_actions.iter().find(|a| a.id == id) {
                        matched_action = Some(found);
                        break;
                    }
                }
            }
        }
    }

    let action = matched_action.map(|a| a.id.clone());

    // 推理模型可能只给动作不给正文：先按语义 tags 兜出一句话（跨角色包通用），再回退到 id。
    if text.is_empty() {
        if let Some(opt) = matched_action {
            text = action_line(opt).to_string();
        }
    }

    let text = text.chars().take(MAX_REPLY_CHARS).collect::<String>();

    if text.is_empty() && action.is_none() {
        // 把 finish_reason 带出来，便于前端区分「被截断」和「真的空」
        let reason = choice
            .get("finish_reason")
            .and_then(|r| r.as_str())
            .unwrap_or("unknown");
        return Err(format!("模型没有返回内容（finish_reason={reason}）"));
    }
    Ok(ChatReply {
        reply: text,
        action,
    })
}

/// 只有动作没有台词时的兜底短句：优先按语义 tags 匹配（跨角色包通用），再兼容旧包 id。
fn action_line(opt: &ActionOption) -> &'static str {
    for tag in &opt.tags {
        match tag.to_ascii_lowercase().as_str() {
            "hungry" | "eat" | "snack" => return "先去吃点东西吧，我等你。",
            "sleepy" | "night" | "sleep" => return "我先眯一会儿，你也歇歇。",
            "happy" | "celebrate" => return "嘿嘿，挺好的。",
            "comfort" | "hurt" | "sad" | "tired" => return "唔…我懂，今天不容易。",
            "angry" | "upset" => return "这确实该生气。",
            "proud" | "work" | "cool" => return "我在呢，说吧。",
            "dance" => return "给你跳一个，开心点。",
            "walk" | "patrol" => return "走两步，换换脑子。",
            "care" | "gift" => return "给你递个小东西，歇一口气。",
            "greet" | "hello" => return "嗨，我在呢。",
            "shy" | "praised" => return "哎呀，别夸了，有点不好意思。",
            "thinking" => return "嗯…让我想想。",
            "stretch" | "morning" => return "伸个懒腰，活动一下。",
            "peek" => return "偷偷探个头，看你在忙啥。",
            _ => {}
        }
    }
    match opt.id.as_str() {
        "01_吃饭" => "先去吃饭吧，我等你。",
        "02_睡觉" => "我先眯一会儿，你也是。",
        "03_开心" => "嘿嘿，挺好的。",
        "04_挨打" => "唔…我懂，今天不容易。",
        "05_生气" => "这确实该生气。",
        "06_我是最牛的AI" => "我在呢，说吧。",
        "07_跳舞" => "给你跳一个，开心点。",
        "08_走路" => "走两步，换换脑子。",
        _ => "我在陪着你。",
    }
}

/// 单次聊天；任何异常返回 Err，由前端提示原因。
pub fn chat(
    user_text: &str,
    config: &LlmConfig,
    state: &AgentState,
    speaker: &str,
    persona: Option<&str>,
    allowed_actions: &[ActionOption],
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
    let system = build_system_prompt(speaker, persona, allowed_actions, memories);
    let body = build_request_body(config, &system, text, allowed_actions);
    let raw = curl_post(&url, &body, key.as_deref())?;
    parse_reply(&raw, allowed_actions)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opt(id: &str, tags: &[&str]) -> ActionOption {
        ActionOption {
            id: id.to_string(),
            label: id.to_string(),
            description: String::new(),
            tags: tags.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn parses_text_and_action() {
        let raw = r#"{"choices":[{"message":{"content":"今天辛苦啦，抱抱。","tool_calls":[{"function":{"name":"play_action","arguments":"{\"action\":\"04_挨打\"}"}}]}}]}"#;
        let got = parse_reply(raw, &[opt("04_挨打", &["comfort"])]).unwrap();
        assert_eq!(got.reply, "今天辛苦啦，抱抱。");
        assert_eq!(got.action.as_deref(), Some("04_挨打"));
    }

    #[test]
    fn rejects_action_out_of_whitelist() {
        let raw = r#"{"choices":[{"message":{"content":"好呀","tool_calls":[{"function":{"name":"play_action","arguments":"{\"action\":\"99_乱编\"}"}}]}}]}"#;
        let got = parse_reply(raw, &[opt("04_挨打", &["comfort"])]).unwrap();
        assert_eq!(got.reply, "好呀");
        assert_eq!(got.action, None);
    }

    #[test]
    fn falls_back_to_tag_line_when_content_missing() {
        let raw = r#"{"choices":[{"finish_reason":"tool_calls","message":{"content":null,"tool_calls":[{"function":{"name":"play_action","arguments":"{\"action\":\"robot_wave\"}"}}]}}]}"#;
        let got = parse_reply(raw, &[opt("robot_wave", &["greet"])]).unwrap();
        assert_eq!(got.reply, "嗨，我在呢。");
        assert_eq!(got.action.as_deref(), Some("robot_wave"));
    }

    #[test]
    fn system_prompt_uses_dynamic_speaker_and_persona() {
        let prompt = build_system_prompt("粉宝", Some("软萌但有点傲娇"), &[], &[]);
        assert!(prompt.contains("你是桌面宠物粉宝"));
        assert!(prompt.contains("软萌但有点傲娇"));
        assert!(!prompt.contains("你是桌面宠物小金"));
    }

    #[test]
    fn empty_reply_reports_finish_reason() {
        let raw = r#"{"choices":[{"finish_reason":"length","message":{"content":null}}]}"#;
        let err = parse_reply(raw, &[]).unwrap_err();
        assert!(err.contains("length"), "错误里要带 finish_reason: {err}");
    }

    #[test]
    fn api_url_only_http() {
        assert!(ensure_api_url("https://api.deepseek.com/v1").is_ok());
        assert!(ensure_api_url("file:///etc/passwd").is_err());
    }

    /// 真实链路验收：读本机配置与密钥，跑一次真正的 chat()。
    /// 默认跳过，需要时用 `cargo test -- --ignored --nocapture` 手动执行。
    #[test]
    #[ignore]
    fn live_chat_smoke() {
        let data = std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|p| p.join("com.liudeng.xiaojinpet"))
            .expect("需要 LOCALAPPDATA");
        let raw = fs::read_to_string(data.join("settings.json")).expect("读 settings.json");
        let settings: crate::settings::AppSettings =
            serde_json::from_str(&raw).expect("解析 settings.json");
        let state = AgentState::new(data.join("chat_secret.txt"));
        assert!(state.has_key(), "没有配置密钥");
        let config = LlmConfig::from_settings(&settings);
        println!(
            "provider={} base={} model={}",
            config.provider, config.base_url, config.model
        );
        // 直接用内置角色包的真实动作，验证 manifest 的 description/tags 能流到提示词
        let actions: Vec<ActionOption> = crate::petpack::bundled_actions()
            .into_iter()
            .map(|a| ActionOption {
                id: a.id,
                label: a.label,
                description: a.description,
                tags: a.tags,
            })
            .collect();
        let probe = std::env::var("CHAT_PROBE_TEXT").unwrap_or_else(|_| "今天好累啊".to_string());
        println!("probe={probe}");
        let got = chat(
            &probe,
            &config,
            &state,
            "小金",
            None,
            &actions,
            &["你最近总是很晚还在。".into()],
        )
        .expect("chat 应该成功");
        println!("reply={:?} action={:?}", got.reply, got.action);
        assert!(!got.reply.trim().is_empty(), "正文不能为空");
    }
}

