use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use zip::ZipArchive;

const BUNDLED_MANIFEST_JSON: &str = include_str!("../../public/petpack/xiaojin/manifest.json");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionMeta {
    pub id: String,
    pub label: String,
    pub group: String,
    /// 给模型看的语义说明：什么时候适合做这个动作
    #[serde(default)]
    pub description: String,
    /// 语义标签，便于跨角色包做映射：happy / comfort / sleepy ...
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PetPackInfo {
    pub id: String,
    pub name: String,
    pub dir: PathBuf,
    pub actions: Vec<ActionMeta>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStateEntry {
    label: Option<String>,
    group: Option<String>,
    description: Option<String>,
    tags: Option<Vec<String>>,
    dir: Option<String>,
    frames: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct RawManifest {
    id: Option<String>,
    name: Option<String>,
    speaker: Option<String>,
    persona: Option<String>,
    author: Option<String>,
    cover: Option<String>,
    states: Option<BTreeMap<String, RawStateEntry>>,
}

/// 当前角色包的 AI 称呼与可选性格设定
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackPersona {
    pub speaker: String,
    pub persona: Option<String>,
}

fn strip_paren_suffix(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    for c in raw.chars() {
        match c {
            '（' | '(' => depth += 1,
            '）' | ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        raw.trim().to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn parse_persona_from_manifest(json_str: &str) -> PackPersona {
    let Ok(parsed) = serde_json::from_str::<RawManifest>(json_str) else {
        return PackPersona {
            speaker: "小金".to_string(),
            persona: None,
        };
    };
    let speaker = parsed
        .speaker
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            parsed
                .name
                .as_deref()
                .map(strip_paren_suffix)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "小金".to_string());
    let persona = parsed
        .persona
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    PackPersona { speaker, persona }
}

/// 内置角色包的动作（含 description/tags），供 AI 提示与测试复用。
pub fn bundled_actions() -> Vec<ActionMeta> {
    parse_actions_from_manifest(BUNDLED_MANIFEST_JSON)
}

pub fn parse_actions_from_manifest(json_str: &str) -> Vec<ActionMeta> {
    let Ok(parsed) = serde_json::from_str::<RawManifest>(json_str) else {
        return Vec::new();
    };
    let Some(states) = parsed.states else {
        return Vec::new();
    };
    states
        .into_iter()
        .map(|(id, entry)| {
            let fallback_label = id
                .split_once('_')
                .map(|(_, rest)| rest.to_string())
                .unwrap_or_else(|| id.clone());
            ActionMeta {
                id,
                label: entry.label.unwrap_or(fallback_label),
                group: entry.group.unwrap_or_else(|| "其他".to_string()),
                description: entry.description.unwrap_or_default(),
                tags: entry.tags.unwrap_or_default(),
            }
        })
        .collect()
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivePackRecord {
    id: String,
    name: String,
    dir: String,
}

pub struct PetPackState {
    pub packs_root: PathBuf,
    active_file: PathBuf,
    pub active_dir: Mutex<Option<PathBuf>>,
    pub active_actions: Mutex<Vec<ActionMeta>>,
    pub active_id: Mutex<Option<String>>,
}

impl PetPackState {
    pub fn new(packs_root: PathBuf, active_file: PathBuf) -> Self {
        let _ = fs::create_dir_all(&packs_root);
        let mut active_dir = None;
        let mut active_id = None;
        let mut actions = bundled_actions();

        // 恢复上次导入的角色包（重启后不回默认小金）
        if let Ok(raw) = fs::read_to_string(&active_file) {
            if let Ok(record) = serde_json::from_str::<ActivePackRecord>(&raw) {
                let dir = PathBuf::from(&record.dir);
                let manifest = dir.join("manifest.json");
                if manifest.is_file() {
                    if let Ok(text) = fs::read_to_string(&manifest) {
                        let parsed = parse_actions_from_manifest(&text);
                        if !parsed.is_empty() {
                            actions = parsed;
                            active_dir = Some(dir);
                            active_id = Some(record.id);
                        }
                    }
                }
            }
        }

        Self {
            packs_root,
            active_file,
            active_dir: Mutex::new(active_dir),
            active_actions: Mutex::new(actions),
            active_id: Mutex::new(active_id),
        }
    }

    pub fn get_active_id(&self) -> Option<String> {
        self.active_id.lock().ok().and_then(|g| g.clone())
    }

    fn persist_active(&self, id: &str, name: &str, dir: &Path) {
        let record = ActivePackRecord {
            id: id.to_string(),
            name: name.to_string(),
            dir: dir.display().to_string(),
        };
        if let Ok(json) = serde_json::to_string_pretty(&record) {
            let _ = fs::write(&self.active_file, json);
        }
    }

    fn clear_active_file(&self) {
        let _ = fs::remove_file(&self.active_file);
    }

    pub fn get_active_dir(&self) -> Option<PathBuf> {
        self.active_dir.lock().ok().and_then(|g| g.clone())
    }

    pub fn set_active_dir(&self, dir: Option<PathBuf>) {
        if let Ok(mut g) = self.active_dir.lock() {
            *g = dir;
        }
    }

    pub fn get_actions(&self) -> Vec<ActionMeta> {
        self.active_actions
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// 读取当前生效角色包的说话主体名与可选性格说明，供 AI 聊天动态注入。
    pub fn get_active_persona(&self) -> PackPersona {
        if let Some(dir) = self.get_active_dir() {
            if let Ok(text) = fs::read_to_string(dir.join("manifest.json")) {
                return parse_persona_from_manifest(&text);
            }
        }
        parse_persona_from_manifest(BUNDLED_MANIFEST_JSON)
    }

    pub fn set_actions(&self, actions: Vec<ActionMeta>) {
        if let Ok(mut g) = self.active_actions.lock() {
            *g = actions;
        }
    }

    pub fn reset_to_bundled(&self) -> Vec<ActionMeta> {
        self.set_active_dir(None);
        if let Ok(mut g) = self.active_id.lock() {
            *g = None;
        }
        self.clear_active_file();
        let default_actions = bundled_actions();
        self.set_actions(default_actions.clone());
        default_actions
    }
}

pub fn import_petpack_zip(zip_path: &Path, state: &PetPackState) -> Result<PetPackInfo, String> {
    let file = File::open(zip_path).map_err(|e| format!("无法打开文件: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("无效的 .petpack 压缩包: {e}"))?;

    let (pack_id, pack_name, actions) = {
        let mut mf = archive
            .by_name("manifest.json")
            .map_err(|_| "压缩包缺少 manifest.json".to_string())?;
        let mut buf = String::new();
        io::Read::read_to_string(&mut mf, &mut buf)
            .map_err(|e| format!("读取 manifest.json 失败: {e}"))?;
        let parsed: RawManifest =
            serde_json::from_str(&buf).map_err(|e| format!("解析 manifest.json 失败: {e}"))?;
        let safe_id = parsed
            .id
            .unwrap_or_else(|| "custom-pet".to_string())
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect::<String>();
        let name = parsed.name.unwrap_or_else(|| safe_id.clone());
        let actions = parse_actions_from_manifest(&buf);
        (safe_id, name, actions)
    };

    let dest_dir = state.packs_root.join(&pack_id);
    if dest_dir.exists() {
        let _ = fs::remove_dir_all(&dest_dir);
    }
    fs::create_dir_all(&dest_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel_path) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let out_path = dest_dir.join(rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out_file = File::create(&out_path).map_err(|e| e.to_string())?;
            io::copy(&mut entry, &mut out_file).map_err(|e| e.to_string())?;
        }
    }

    state.set_active_dir(Some(dest_dir.clone()));
    state.set_actions(actions.clone());
    if let Ok(mut g) = state.active_id.lock() {
        *g = Some(pack_id.clone());
    }
    state.persist_active(&pack_id, &pack_name, &dest_dir);

    Ok(PetPackInfo {
        id: pack_id,
        name: pack_name,
        dir: dest_dir,
        actions,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPack {
    pub id: String,
    pub name: String,
    pub author: String,
    pub cover: Option<String>,
    pub action_count: usize,
    pub active: bool,
    pub bundled: bool,
}

pub const BUNDLED_PACK_ID: &str = "__bundled__";

fn first_frame_rel(manifest: &RawManifest) -> Option<String> {
    let states = manifest.states.as_ref()?;
    let (_, entry) = states.iter().next()?;
    let dir = entry.dir.as_deref()?;
    let frame = entry.frames.as_ref()?.first()?;
    Some(format!("{dir}/{frame}"))
}

fn safe_pack_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl PetPackState {
    /// 已安装皮肤列表：内置包在第一位，其余按目录名排序。
    pub fn list_packs(&self, webhook_port: u16) -> Vec<InstalledPack> {
        let active_id = self.get_active_id();
        let mut packs = Vec::new();

        // 内置包（文件在应用静态资源里，用相对路径即可）
        if let Ok(bundled) = serde_json::from_str::<RawManifest>(BUNDLED_MANIFEST_JSON) {
            let name = bundled.name.clone().unwrap_or_else(|| "小金".to_string());
            let author = bundled.author.clone().unwrap_or_default();
            let cover = bundled
                .cover
                .clone()
                .or_else(|| first_frame_rel(&bundled))
                .map(|rel| format!("/petpack/xiaojin/{rel}"));
            packs.push(InstalledPack {
                id: BUNDLED_PACK_ID.to_string(),
                name,
                author,
                cover,
                action_count: parse_actions_from_manifest(BUNDLED_MANIFEST_JSON).len(),
                active: active_id.is_none(),
                bundled: true,
            });
        }

        let mut dirs: Vec<PathBuf> = fs::read_dir(&self.packs_root)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        dirs.sort();

        for dir in dirs {
            let Ok(text) = fs::read_to_string(dir.join("manifest.json")) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<RawManifest>(&text) else {
                continue;
            };
            let id = match dir.file_name().and_then(|n| n.to_str()) {
                Some(id) if safe_pack_id(id) => id.to_string(),
                _ => continue,
            };
            let actions = parse_actions_from_manifest(&text);
            if actions.is_empty() {
                continue;
            }
            let name = parsed.name.clone().unwrap_or_else(|| id.clone());
            let author = parsed.author.clone().unwrap_or_default();
            let cover = parsed
                .cover
                .clone()
                .or_else(|| first_frame_rel(&parsed))
                .map(|rel| format!("http://127.0.0.1:{webhook_port}/petpack/lib/{id}/{rel}"));
            packs.push(InstalledPack {
                id: id.clone(),
                name,
                author,
                cover,
                action_count: actions.len(),
                active: active_id.as_deref() == Some(id.as_str()),
                bundled: false,
            });
        }

        packs
    }

    pub fn activate_pack(&self, id: &str) -> Result<Vec<ActionMeta>, String> {
        if id == BUNDLED_PACK_ID || id.is_empty() {
            return Ok(self.reset_to_bundled());
        }
        if !safe_pack_id(id) {
            return Err("无效的皮肤 id".to_string());
        }
        let dir = self.packs_root.join(id);
        let text = fs::read_to_string(dir.join("manifest.json"))
            .map_err(|_| "皮肤不存在或缺少 manifest.json".to_string())?;
        let actions = parse_actions_from_manifest(&text);
        if actions.is_empty() {
            return Err("这个皮肤没有可用的动作".to_string());
        }
        let parsed = serde_json::from_str::<RawManifest>(&text).ok();
        let name = parsed
            .as_ref()
            .and_then(|p| p.name.clone())
            .unwrap_or_else(|| id.to_string());

        self.set_active_dir(Some(dir.clone()));
        self.set_actions(actions.clone());
        if let Ok(mut g) = self.active_id.lock() {
            *g = Some(id.to_string());
        }
        self.persist_active(id, &name, &dir);
        Ok(actions)
    }

    pub fn delete_pack(&self, id: &str) -> Result<(), String> {
        if !safe_pack_id(id) {
            return Err("无效的皮肤 id".to_string());
        }
        if self.get_active_id().as_deref() == Some(id) {
            self.reset_to_bundled();
        }
        let dir = self.packs_root.join(id);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("删除失败: {e}"))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("xiaojin-test-{tag}-{}", std::process::id()))
    }

    #[test]
    fn rejects_unsafe_ids() {
        assert!(!safe_pack_id("../evil"));
        assert!(!safe_pack_id("a/b"));
        assert!(!safe_pack_id(""));
        assert!(safe_pack_id("ok-1_2"));
    }

    #[test]
    fn list_activate_and_restore_pack() {
        let root = temp_root("pack");
        let _ = fs::remove_dir_all(&root);
        let pack_dir = root.join("packs").join("testpack");
        fs::create_dir_all(pack_dir.join("frames")).unwrap();
        fs::write(
            pack_dir.join("manifest.json"),
            r#"{"id":"testpack","name":"测试包","author":"me","states":{"00_待机":{"dir":"frames/idle","frames":["f1.webp"]}}}"#,
        )
        .unwrap();

        let state = PetPackState::new(root.join("packs"), root.join("active.json"));
        let packs = state.list_packs(19820);
        assert!(packs.iter().any(|p| p.bundled && p.active));
        let found = packs.iter().find(|p| p.id == "testpack").expect("installed pack");
        assert_eq!(found.name, "测试包");
        assert_eq!(found.author, "me");
        assert!(found.cover.is_some());

        state.activate_pack("testpack").unwrap();
        let packs = state.list_packs(19820);
        assert!(packs.iter().find(|p| p.id == "testpack").unwrap().active);
        assert!(!packs.iter().find(|p| p.bundled).unwrap().active);

        // 重启后仍是这个皮肤
        let restarted = PetPackState::new(root.join("packs"), root.join("active.json"));
        assert_eq!(restarted.get_active_id().as_deref(), Some("testpack"));

        // 切回内置并删除
        restarted.activate_pack(BUNDLED_PACK_ID).unwrap();
        assert!(restarted.get_active_id().is_none());
        restarted.delete_pack("testpack").unwrap();
        assert!(!pack_dir.exists());

        let _ = fs::remove_dir_all(&root);
    }
}
