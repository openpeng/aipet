use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_MEMORIES: usize = 200;
const DEDUPE_WINDOW_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: String,
    /// late_night / failure_streak / pomodoro / preference / friend / custom
    pub kind: String,
    pub text: String,
    pub ts: u64,
    /// 权重：重复出现会累加，用于召回排序与淘汰
    pub weight: u32,
    #[serde(default)]
    pub recalled_at: Option<u64>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct MemoryState {
    path: PathBuf,
    inner: Mutex<Vec<MemoryItem>>,
    seq: AtomicU64,
}

impl MemoryState {
    pub fn load(path: PathBuf) -> Self {
        let items = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<MemoryItem>>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            inner: Mutex::new(items),
            seq: AtomicU64::new(1),
        }
    }

    fn persist(&self, items: &[MemoryItem]) {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(items) {
            let _ = fs::write(&self.path, json);
        }
    }

    /// 24 小时内相同 kind + text 视为同一件事，只加权重，不重复记。
    pub fn add(&self, kind: &str, text: &str, weight: u32) -> Option<MemoryItem> {
        let kind = kind.trim();
        let text = text.trim();
        if kind.is_empty() || text.is_empty() {
            return None;
        }
        let mut guard = self.inner.lock().ok()?;
        let ts = now_ms();

        if let Some(existing) = guard
            .iter_mut()
            .find(|m| m.kind == kind && m.text == text && ts.saturating_sub(m.ts) < DEDUPE_WINDOW_MS)
        {
            existing.weight = existing.weight.saturating_add(weight.max(1)).min(99);
            existing.ts = ts;
            let cloned = existing.clone();
            self.persist(&guard);
            return Some(cloned);
        }

        let id = format!("m{ts}{}", self.seq.fetch_add(1, Ordering::Relaxed));
        let item = MemoryItem {
            id,
            kind: kind.to_string(),
            text: text.to_string(),
            ts,
            weight: weight.clamp(1, 99),
            recalled_at: None,
        };
        guard.push(item.clone());
        sort_and_trim(&mut guard);
        self.persist(&guard);
        Some(item)
    }

    pub fn list(&self) -> Vec<MemoryItem> {
        let mut items = self.inner.lock().map(|g| g.clone()).unwrap_or_default();
        items.sort_by(|a, b| b.ts.cmp(&a.ts));
        items
    }

    pub fn delete(&self, id: &str) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let before = guard.len();
        guard.retain(|m| m.id != id);
        let removed = guard.len() != before;
        if removed {
            self.persist(&guard);
        }
        removed
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear();
            self.persist(&guard);
        }
    }

    pub fn mark_recalled(&self, id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(item) = guard.iter_mut().find(|m| m.id == id) {
                item.recalled_at = Some(now_ms());
                self.persist(&guard);
            }
        }
    }
}

fn sort_and_trim(items: &mut Vec<MemoryItem>) {
    items.sort_by(|a, b| b.weight.cmp(&a.weight).then(b.ts.cmp(&a.ts)));
    if items.len() > MAX_MEMORIES {
        items.truncate(MAX_MEMORIES);
    }
}
