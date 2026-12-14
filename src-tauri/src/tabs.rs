use crate::{document::Document, folder::Folder};

pub struct Session {
    pub doc: Document,
    pub folder: Option<Folder>,
}

#[derive(Default)]
pub struct Tabs {
    parked: Vec<Session>,
    order: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tab {
    id: String,
    name: String,
    path: Option<String>,
    dirty: bool,
}

impl Tabs {
    pub fn view(&mut self, current: &Document) -> Vec<Tab> {
        self.order.retain(|id| {
            id == &current.state.id || self.parked.iter().any(|s| &s.doc.state.id == id)
        });
        for doc in self
            .parked
            .iter()
            .map(|s| &s.doc)
            .chain(std::iter::once(current))
        {
            if !self.order.contains(&doc.state.id) {
                self.order.push(doc.state.id.clone());
            }
        }
        self.order
            .iter()
            .filter_map(|id| {
                let doc = if id == &current.state.id {
                    current
                } else {
                    &self.parked.iter().find(|s| &s.doc.state.id == id)?.doc
                };
                Some(Tab {
                    id: id.clone(),
                    name: doc.state.name.clone(),
                    path: doc.state.path.clone(),
                    dirty: doc.state.dirty,
                })
            })
            .collect()
    }

    pub fn switch(
        &mut self,
        current: &mut Document,
        folder: &mut Option<Folder>,
        id: &str,
    ) -> Result<(), String> {
        if current.state.id == id {
            return Ok(());
        }
        let index = self
            .parked
            .iter()
            .position(|s| s.doc.state.id == id)
            .ok_or("标签已关闭，请重试。")?;
        let next = self.parked.remove(index);
        self.parked.push(Session {
            doc: std::mem::replace(current, next.doc),
            folder: std::mem::replace(folder, next.folder),
        });
        Ok(())
    }

    pub fn opened(
        &mut self,
        current: &mut Document,
        folder: &mut Option<Folder>,
        previous: Document,
        previous_folder: Option<Folder>,
        keep: bool,
    ) {
        self.view(&previous);
        if keep && current.path().is_some() && current.path() == previous.path() {
            *current = previous;
            *folder = previous_folder;
            return;
        }
        if let Some(index) = self
            .parked
            .iter()
            .position(|s| current.path().is_some() && s.doc.path() == current.path())
        {
            let existing = self.parked.remove(index);
            *current = existing.doc;
            *folder = existing.folder;
        }
        if keep
            && (previous.path().is_some()
                || previous.state.dirty
                || !previous.state.content.is_empty())
        {
            self.parked.push(Session {
                doc: previous,
                folder: previous_folder,
            });
        } else if let Some(id) = self.order.iter_mut().find(|id| **id == previous.state.id) {
            *id = current.state.id.clone();
        }
        // Reopening a parked tab must not leave duplicate positions in the bar.
        let mut seen = std::collections::HashSet::new();
        self.order.retain(|id| seen.insert(id.clone()));
        self.view(current);
    }

    pub fn close(&mut self, current: &mut Document, folder: &mut Option<Folder>) {
        self.view(current);
        let position = self
            .order
            .iter()
            .position(|id| id == &current.state.id)
            .unwrap_or(0);
        self.order.remove(position);
        if let Some(id) = self
            .order
            .get(position.min(self.order.len().saturating_sub(1)))
        {
            let index = self
                .parked
                .iter()
                .position(|s| s.doc.state.id == *id)
                .unwrap();
            let next = self.parked.remove(index);
            *current = next.doc;
            *folder = next.folder;
        } else {
            *current = Document::new();
            *folder = None;
        }
    }

    pub fn has_dirty(&self) -> bool {
        self.parked.iter().any(|s| s.doc.state.dirty)
    }
    pub fn owns_path(&self, path: &std::path::Path) -> bool {
        let key = crate::document::display_path(path).to_lowercase();
        self.parked.iter().any(|s| {
            s.doc
                .state
                .path
                .as_ref()
                .is_some_and(|p| p.to_lowercase() == key)
        })
    }
    pub fn check_new_path(&self, active: &Document, path: &std::path::Path) -> Result<(), String> {
        // A deleted file may still have a live draft. Check before creating any bytes.
        let target = Document::new_target(path)?;
        if self.owns_path(&target)
            || active.state.path.as_ref().is_some_and(|p| {
                p.to_lowercase() == crate::document::display_path(&target).to_lowercase()
            })
        {
            return Err("该文件仍在标签中打开，请先关闭该标签或选择其他文件名。".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_files_are_still_owned_until_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.md");
        std::fs::write(&path, "original").unwrap();
        let opened = Document::open(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        let mut tabs = Tabs::default();
        let mut active = Document::new();
        let mut folder = None;
        let target = dir.path().join("NOTE");
        assert!(tabs.check_new_path(&opened, &target).is_err());
        tabs.opened(&mut active, &mut folder, opened, None, true);
        assert!(tabs.check_new_path(&active, &target).is_err());
        assert!(tabs
            .check_new_path(&active, &dir.path().join("other.md"))
            .is_ok());
        assert!(!path.exists());
    }

    #[test]
    fn switch_reopen_and_close_keep_drafts_and_saved_baselines() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a.md");
        let b = root.path().join("b.md");
        std::fs::write(&a, "A").unwrap();
        std::fs::write(&b, "B").unwrap();
        let mut current = Document::open(&a).unwrap();
        let a_id = current.state.id.clone();
        current.update(&a_id, 1, "draft A".into()).unwrap();
        let mut folder = Some(Folder::read(root.path()).unwrap());
        let mut tabs = Tabs::default();
        let previous = std::mem::replace(&mut current, Document::open(&b).unwrap());
        tabs.opened(&mut current, &mut folder, previous, None, true);
        let b_id = current.state.id.clone();
        assert!(tabs.has_dirty());
        tabs.switch(&mut current, &mut folder, &a_id).unwrap();
        assert_eq!(current.state.content, "draft A");
        assert!(current.state.dirty);
        current.update(&a_id, 2, "A".into()).unwrap();
        assert!(!current.state.dirty);
        let previous = std::mem::replace(&mut current, Document::open(&b).unwrap());
        tabs.opened(&mut current, &mut folder, previous, None, true);
        assert_eq!(current.state.id, b_id);
        assert_eq!(tabs.view(&current).len(), 2);
        tabs.close(&mut current, &mut folder);
        assert_eq!(current.state.id, a_id);
        assert!(tabs.switch(&mut current, &mut folder, "missing").is_err());
        assert_eq!(std::fs::read_to_string(a).unwrap(), "A");
        current.update(&a_id, 3, "discarded draft".into()).unwrap();
        let reopened = Document::open(current.path().unwrap()).unwrap();
        let previous = std::mem::replace(&mut current, reopened);
        tabs.opened(&mut current, &mut folder, previous, None, false);
        assert_eq!(current.state.content, "A");
        assert!(!current.state.dirty);
    }
}
