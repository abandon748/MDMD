use crate::storage;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub opened_at: u64,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none", default)]
    pub error: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    schema_version: u32,
    entries: Vec<Entry>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    entries: Vec<Entry>,
    warning: Option<String>,
    can_retry: bool,
    blocked: bool,
}
pub struct History {
    file: Option<PathBuf>,
    entries: Vec<Entry>,
    // Only locally opened paths that have not yet reached disk are replayed.
    pending: Vec<Entry>,
    warning: Option<String>,
    blocked: bool,
}
fn key(path: &str) -> String {
    path.to_lowercase()
}
impl History {
    pub fn load(directory: Result<PathBuf, String>) -> Self {
        let result = directory.and_then(|directory| {
            let file = directory.join("history.json");
            let mut entries = Self::read(&file)?;
            Self::sort(&mut entries);
            Ok((file, entries))
        });
        match result {
            Ok((file, entries)) => Self {
                file: Some(file),
                entries,
                pending: vec![],
                warning: None,
                blocked: false,
            },
            Err(e) => Self {
                file: None,
                entries: vec![],
                pending: vec![],
                warning: Some(format!(
                    "历史读取失败，已保留原记录并暂停写入：{e}。修复后重启应用。"
                )),
                blocked: true,
            },
        }
    }
    fn read(file: &Path) -> Result<Vec<Entry>, String> {
        let Some(record) = storage::read_collection::<Record>(file)? else {
            return Ok(vec![]);
        };
        if record.schema_version != 1 {
            return Err("不支持的历史版本".into());
        }
        if record.entries.len() > 100
            || record.entries.iter().any(|e| {
                !Path::new(&e.path).is_absolute()
                    || e.path.contains('\0')
                    || e.opened_at > 8_640_000_000_000_000
            })
        {
            return Err("历史内容格式无效".into());
        }
        Ok(record.entries)
    }
    fn sort(entries: &mut Vec<Entry>) {
        entries.sort_by(|a, b| {
            b.opened_at
                .cmp(&a.opened_at)
                .then_with(|| a.path.cmp(&b.path))
        });
        let mut seen = std::collections::HashSet::new();
        entries.retain(|e| seen.insert(key(&e.path)));
        entries.truncate(100);
    }
    pub fn view(&self) -> View {
        View {
            entries: self.entries.clone(),
            warning: self.warning.clone(),
            can_retry: self.warning.is_some() && !self.blocked,
            blocked: self.blocked,
        }
    }
    pub fn record(&mut self, path: &Path) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.record_at(path, now);
    }
    fn record_at(&mut self, path: &Path, now: u64) {
        let entry = Entry {
            path: crate::document::display_path(path),
            opened_at: now,
            error: None,
        };
        // A successful open clears a prior failure even if the clock moved back.
        for old in &mut self.entries {
            if old.error.is_some() && key(&old.path) == key(&entry.path) {
                old.error = None;
            }
        }
        if !self.blocked {
            self.pending.push(entry.clone());
            if self.pending.len() > 1 {
                Self::sort(&mut self.pending);
            }
            self.retry();
            if self.pending.is_empty() {
                return;
            }
        }
        // Keep the current session useful even if persistence is unavailable.
        self.entries.insert(0, entry);
        Self::sort(&mut self.entries);
    }
    pub fn entry(&self, path: &str) -> Result<PathBuf, String> {
        self.entries
            .iter()
            .find(|e| e.path == path)
            .map(|e| PathBuf::from(&e.path))
            .ok_or_else(|| "文件不在历史记录中。".into())
    }
    pub fn failed(&mut self, path: &str, error: String) {
        if let Some(entry) = self.entries.iter_mut().find(|e| e.path == path) {
            entry.error = Some(error);
        }
    }
    pub fn retry(&mut self) {
        if self.blocked {
            return;
        }
        if let Err(e) = self.persist(false) {
            self.warning = Some(format!(
                "历史未能保存，本次会话记录仍保留：{e}。可重试保存。"
            ));
        }
    }
    pub fn clear(&mut self) -> Result<(), String> {
        if self.blocked {
            return Err("历史记录不可写，请修复原记录后重启。".into());
        }
        if let Err(e) = self.persist(true) {
            let message = format!("历史清空失败，已保留原列表：{e}。修复后重新操作。");
            self.warning = Some(message.clone());
            return Err(message);
        }
        Ok(())
    }
    fn persist(&mut self, clear: bool) -> Result<(), String> {
        let file = self.file.as_ref().ok_or("历史目录不可用")?;
        let guard = storage::collection_lock()?;
        let mut entries = Self::read(file)?;
        if clear {
            entries.clear();
        } else {
            entries.extend(self.pending.iter().cloned());
            Self::sort(&mut entries);
        }
        let mut record = Record {
            schema_version: 1,
            entries,
        };
        if clear || !self.pending.is_empty() {
            storage::write_collection(file, &record)?;
        }
        drop(guard);
        // Keep failed-open messages local, never serialize them.
        for previous in self.entries.iter().filter(|e| e.error.is_some()) {
            if let Some(entry) = record
                .entries
                .iter_mut()
                .find(|e| e.opened_at == previous.opened_at && e.path == previous.path)
            {
                entry.error = previous.error.clone();
            }
        }
        self.entries = record.entries;
        self.pending.clear();
        self.warning = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn reopening_with_the_same_timestamp_clears_local_error() {
        let dir = tempfile::tempdir().unwrap();
        let mut history = History::load(Ok(dir.path().to_owned()));
        let file = dir.path().join("reopen.md");
        history.record_at(&file, 100);
        history.failed(&crate::document::display_path(&file), "missing".into());
        history.record_at(&file, 100);
        assert_eq!(history.entries.len(), 1);
        assert!(history.entries[0].error.is_none());
    }

    #[test]
    fn multiple_windows_concurrent_writes_keep_all_entries() {
        let dir = tempfile::tempdir().unwrap();
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for i in 0..4 {
                let start = &start;
                let path = dir.path();
                scope.spawn(move || {
                    let mut h = History::load(Ok(path.into()));
                    start.wait();
                    h.record_at(&path.join(format!("{i}.md")), i);
                    assert!(h.warning.is_none(), "{:?}", h.warning);
                });
            }
        });
        assert_eq!(History::load(Ok(dir.path().into())).entries.len(), 4);
    }
    #[test]
    fn multiple_windows_merge_recent_opens_without_reviving_cleared_history() {
        let dir = tempfile::tempdir().unwrap();
        let load = || History::load(Ok(dir.path().into()));
        let mut first = load();
        let mut second = load();
        first.record_at(&dir.path().join("甲.md"), 1);
        second.record_at(&dir.path().join("乙.md"), 2);
        assert_eq!(load().entries.len(), 2);
        first.clear().unwrap();
        second.record_at(&dir.path().join("丙.md"), 3);
        let history = load();
        assert_eq!(history.entries.len(), 1);
        assert!(history.entries[0].path.ends_with("丙.md"));
    }
    #[test]
    fn multiple_windows_history_retry_only_replays_unsaved_opens() {
        let dir = tempfile::tempdir().unwrap();
        let load = || History::load(Ok(dir.path().into()));
        let mut first = load();
        first.record_at(&dir.path().join("old.md"), 1);
        let mut second = load();
        let file = dir.path().join("history.json");
        let raw = r#"{"schemaVersion":99,"entries":[]}"#;
        fs::write(&file, raw).unwrap();
        first.record_at(&dir.path().join("pending.md"), 2);
        assert!(first.warning.is_some());
        assert!(first.clear().is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), raw);
        fs::remove_file(&file).unwrap();
        second.clear().unwrap();
        second.record_at(&dir.path().join("new.md"), 3);
        first.retry();
        assert!(first.warning.is_none());
        let history = load();
        assert_eq!(history.entries.len(), 2);
        assert!(history.entries[0].path.ends_with("new.md"));
        assert!(history.entries[1].path.ends_with("pending.md"));
    }
    #[test]
    fn history_order_dedup_capacity_restart_and_write_retry() {
        let dir = tempfile::tempdir().unwrap();
        let mut h = History::load(Ok(dir.path().into()));
        for i in 0..102 {
            h.record_at(&dir.path().join(format!("{i}.md")), i);
        }
        assert_eq!(h.entries.len(), 100);
        assert_eq!(h.entries[0].opened_at, 101);
        let duplicate = h.entries[1].path.to_uppercase();
        h.record_at(Path::new(&duplicate), 200);
        assert_eq!(h.entries.len(), 100);
        assert_eq!(h.entries[0].opened_at, 200);
        let loaded = History::load(Ok(dir.path().into()));
        assert_eq!(loaded.entries[0].path, duplicate);
        assert!(loaded.entry("not registered").is_err());
        let file = dir.path().join("history.json");
        let old = fs::read(&file).unwrap();
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        h.record_at(&dir.path().join("retry.md"), 300);
        assert!(h.warning.is_some());
        assert!(h.entries[0].path.ends_with("retry.md"));
        fs::remove_dir(&file).unwrap();
        fs::write(&file, old).unwrap();
        h.retry();
        assert!(h.warning.is_none());
        assert_eq!(
            History::load(Ok(dir.path().into())).entries[0].opened_at,
            300
        );
    }
    #[test]
    fn clear_is_persistent_transactional_and_preserves_documents() {
        let dir = tempfile::tempdir().unwrap();
        let document = dir.path().join("keep.md");
        fs::write(&document, "keep").unwrap();
        let mut h = History::load(Ok(dir.path().into()));
        h.record_at(&document, 1);
        h.record_at(&dir.path().join("missing.md"), 2);
        let file = dir.path().join("history.json");
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(h.clear().is_err());
        assert_eq!(h.entries.len(), 2);
        fs::remove_dir(&file).unwrap();
        h.clear().unwrap();
        assert!(h.entries.is_empty());
        assert!(History::load(Ok(dir.path().into())).entries.is_empty());
        assert_eq!(fs::read_to_string(document).unwrap(), "keep");
    }
    #[test]
    fn corrupt_and_future_history_are_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        for raw in ["{bad", "{\"schemaVersion\":99,\"entries\":[]}"] {
            fs::write(dir.path().join("history.json"), raw).unwrap();
            let mut h = History::load(Ok(dir.path().into()));
            h.record_at(&dir.path().join("new.md"), 100);
            h.retry();
            assert!(h.blocked);
            assert!(h.clear().is_err());
            assert_eq!(
                fs::read_to_string(dir.path().join("history.json")).unwrap(),
                raw
            );
        }
    }
}
