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

pub struct PetPackState {
    pub packs_root: PathBuf,
    pub active_dir: Mutex<Option<PathBuf>>,
    pub active_actions: Mutex<Vec<ActionMeta>>,
}

impl PetPackState {
    pub fn new(packs_root: PathBuf) -> Self {
        let _ = fs::create_dir_all(&packs_root);
        let default_actions = parse_actions_from_manifest(BUNDLED_MANIFEST_JSON);
        Self {
            packs_root,
            active_dir: Mutex::new(None),
            active_actions: Mutex::new(default_actions),
        }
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

    Ok(PetPackInfo {
        id: pack_id,
        name: pack_name,
        dir: dest_dir,
        actions,
    })
}
