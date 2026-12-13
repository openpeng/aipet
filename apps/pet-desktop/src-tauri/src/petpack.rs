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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PetPackInfo {
    pub id: String,
    pub name: String,
    pub dir: PathBuf,
    pub actions: Vec<ActionMeta>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStateEntry {
    label: Option<String>,
    group: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawManifest {
    id: Option<String>,
    name: Option<String>,
    states: Option<BTreeMap<String, RawStateEntry>>,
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
        let mut actions = parse_actions_from_manifest(BUNDLED_MANIFEST_JSON);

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
        let default_actions = parse_actions_from_manifest(BUNDLED_MANIFEST_JSON);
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
