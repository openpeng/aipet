use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_MEMORIES: usize = 200;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const DEDUPE_WINDOW_MS: u64 = DAY_MS;
const RAW_KEEP_MS: u64 = 7 * DAY_MS;
const SUMMARY_KEEP_MS: u64 = 30 * DAY_MS;
const MILESTONE_KEEP_MS: u64 = 90 * DAY_MS;

fn default_tier() -> String {
    "raw".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItem {
    pub id: String,
    /// late_night / failure_streak / pomodoro / preference / friend / milestone / custom
    pub kind: String,
    pub text: String,
    pub ts: u64,
    /// 权重：重复出现会累加，用于召回排序与淘汰
    pub weight: u32,
    #[serde(default)]
    pub recalled_at: Option<u64>,
    /// raw（7天内原始）/ summary（7~30天聚合摘要）/ milestone（长期里程碑）
    #[serde(default = "default_tier")]
    pub tier: String,
    /// 用户主动纠正过的记忆：聚合时不改写文案
    #[serde(default)]
    pub corrected: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn summarize_kind(kind: &str, count: usize, fallback: &str) -> String {
    match kind {
        "late_night" => {
            if count >= 3 {
                "这段时间经常熬夜到很晚。".to_string()
            } else {
                "前阵子有过几次熬夜。".to_string()
            }
        }
        "failure_streak" => "前阵子有几次不太顺。".to_string(),
        "pomodoro" => {
            if count >= 3 {
                "这段时间坚持了不少番茄钟。".to_string()
            } else {
                "前阵子专心做了几次番茄钟。".to_string()
            }
        }
        _ => fallback.to_string(),
    }
}

/// 按 7 / 30 / 90 天生命周期做记忆衰减、聚合与自然遗忘。
/// 返回是否有变更（便于决定是否落盘）。
pub fn maintain_at(items: &mut Vec<MemoryItem>, now: u64) -> bool {
    let mut changed = false;
    let mut kept: Vec<MemoryItem> = Vec::with_capacity(items.len());
    // 7~30 天内的非纠正、非里程碑记录按 kind 聚合
    let mut to_summarize: BTreeMap<String, Vec<MemoryItem>> = BTreeMap::new();

    for mut item in items.drain(..) {
        if item.tier.trim().is_empty() {
            item.tier = default_tier();
            changed = true;
        }
        let age = now.saturating_sub(item.ts);
        let is_milestone =
            item.tier == "milestone" || item.kind == "milestone" || item.weight >= 8;

        if is_milestone {
            if item.tier != "milestone" {
                item.tier = "milestone".to_string();
                changed = true;
            }
            kept.push(item);
            continue;
        }

        // 超过 90 天：非里程碑自然遗忘
        if age >= MILESTONE_KEEP_MS {
            changed = true;
            continue;
        }

        // 30~90 天：只保留高权重或用户纠正过的记忆，并降为 summary
        if age >= SUMMARY_KEEP_MS {
            if item.weight >= 4 || item.corrected {
                if item.tier != "summary" {
                    item.tier = "summary".to_string();
                    changed = true;
                }
                kept.push(item);
            } else {
                changed = true;
            }
            continue;
        }

        // 7~30 天：用户纠正过的保留原文；其余按 kind 聚合成摘要
        if age >= RAW_KEEP_MS {
            if item.corrected {
                if item.tier != "summary" {
                    item.tier = "summary".to_string();
                    changed = true;
                }
                kept.push(item);
            } else {
                to_summarize.entry(item.kind.clone()).or_default().push(item);
            }
            continue;
        }

        // 7 天内：保留原始事件
        kept.push(item);
    }

    for (kind, mut group) in to_summarize {
        group.sort_by(|a, b| b.ts.cmp(&a.ts));
        let count = group.len();
        let newest = group[0].clone();
        let total_weight: u32 = group.iter().map(|m| m.weight).sum();
        // 聚合并轻微衰减，避免旧记录长期压过新记忆
        let decayed_weight = (total_weight.saturating_sub(1)).clamp(1, 99);
        let summary_text = summarize_kind(&kind, count, &newest.text);

        if count > 1 || newest.tier != "summary" || newest.text != summary_text {
            changed = true;
        }
        kept.push(MemoryItem {
            id: newest.id,
            kind,
            text: summary_text,
            ts: newest.ts,
            weight: decayed_weight,
            recalled_at: newest.recalled_at,
            tier: "summary".to_string(),
            corrected: false,
        });
    }

    sort_and_trim(&mut kept);
    *items = kept;
    changed
}

pub struct MemoryState {
    path: PathBuf,
    inner: Mutex<Vec<MemoryItem>>,
    seq: AtomicU64,
}

impl MemoryState {
    pub fn load(path: PathBuf) -> Self {
        let mut items = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<MemoryItem>>(&s).ok())
            .unwrap_or_default();
        let changed = maintain_at(&mut items, now_ms());
        let state = Self {
            path,
            inner: Mutex::new(items),
            seq: AtomicU64::new(1),
        };
        if changed {
            if let Ok(guard) = state.inner.lock() {
                state.persist(&guard);
            }
        }
        state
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
            tier: if kind == "milestone" {
                "milestone".to_string()
            } else {
                default_tier()
            },
            corrected: false,
        };
        guard.push(item.clone());
        sort_and_trim(&mut guard);
        self.persist(&guard);
        Some(item)
    }

    /// 用户主动纠正一条记忆：立即覆盖文案并标记 corrected，后续聚合不再改写。
    pub fn update_text(&self, id: &str, new_text: &str) -> Option<MemoryItem> {
        let trimmed = new_text.trim();
        if trimmed.is_empty() {
            return None;
        }
        let mut guard = self.inner.lock().ok()?;
        let item = guard.iter_mut().find(|m| m.id == id)?;
        item.text = trimmed.chars().take(120).collect();
        item.corrected = true;
        item.ts = now_ms();
        let cloned = item.clone();
        self.persist(&guard);
        Some(cloned)
    }

    pub fn list(&self) -> Vec<MemoryItem> {
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        if maintain_at(&mut guard, now_ms()) {
            self.persist(&guard);
        }
        let mut items = guard.clone();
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

#[cfg(test)]
mod tests {
    use super::*;

    fn mk(id: &str, kind: &str, text: &str, age_days: u64, weight: u32, now: u64) -> MemoryItem {
        MemoryItem {
            id: id.to_string(),
            kind: kind.to_string(),
            text: text.to_string(),
            ts: now - age_days * DAY_MS,
            weight,
            recalled_at: None,
            tier: "raw".to_string(),
            corrected: false,
        }
    }

    #[test]
    fn summarizes_7_to_30_day_items_by_kind() {
        let now = 200 * DAY_MS;
        let mut items = vec![
            mk("a", "late_night", "你最近总是很晚还在。", 10, 2, now),
            mk("b", "late_night", "你最近总是很晚还在。", 15, 2, now),
            mk("c", "late_night", "你最近总是很晚还在。", 20, 2, now),
            mk("d", "pomodoro", "今天你已经完成 3 个番茄钟了。", 2, 2, now),
        ];
        assert!(maintain_at(&mut items, now));
        assert_eq!(items.len(), 2);
        let summary = items.iter().find(|m| m.kind == "late_night").unwrap();
        assert_eq!(summary.tier, "summary");
        assert!(summary.text.contains("熬夜"));
        let recent = items.iter().find(|m| m.kind == "pomodoro").unwrap();
        assert_eq!(recent.tier, "raw");
    }

    #[test]
    fn forgets_old_ordinary_items_but_keeps_milestones() {
        let now = 200 * DAY_MS;
        let mut items = vec![
            mk("old", "pomodoro", "旧记录", 95, 3, now),
            mk("mid_low", "failure_streak", "35天低权重", 35, 2, now),
            mk("mile", "pomodoro", "第 100 个番茄钟", 120, 8, now),
        ];
        assert!(maintain_at(&mut items, now));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "mile");
        assert_eq!(items[0].tier, "milestone");
    }

    #[test]
    fn preserves_corrected_text_across_maintenance() {
        let now = 200 * DAY_MS;
        let mut item = mk("c1", "late_night", "其实只是周末看球晚睡", 14, 2, now);
        item.corrected = true;
        let mut items = vec![item];
        maintain_at(&mut items, now);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "其实只是周末看球晚睡");
        assert_eq!(items[0].tier, "summary");
    }
}
