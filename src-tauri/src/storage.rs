use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

// Independent windows share these JSON files. Atomic replacement alone cannot
// serialize a read-modify-write transaction across processes.
pub fn collection_lock() -> Result<crate::integration::ProcessLock, String> {
    crate::integration::ProcessLock::named(r"Local\MDMD.Collections")
        .map_err(|_| "其他窗口正在更新记录，请稍后重试。".to_owned())
}

const MAX_COLLECTION_BYTES: usize = 2 * 1024 * 1024;

pub fn read_collection<T: serde::de::DeserializeOwned>(file: &Path) -> Result<Option<T>, String> {
    let reader = match fs::File::open(file) {
        Ok(reader) => reader,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut bytes = Vec::new();
    reader
        .take(MAX_COLLECTION_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_COLLECTION_BYTES {
        return Err("记录文件过大".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| e.to_string())
}

pub fn write_collection(file: &Path, record: &impl serde::Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_COLLECTION_BYTES {
        return Err("记录文件过大".into());
    }
    write_atomic(file, &bytes)
}

pub fn write_atomic(file: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = file.parent().ok_or("数据目录无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = parent.join(format!(".mdmd-data-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut writer = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        writer
            .write_all(bytes)
            .and_then(|_| writer.sync_all())
            .map_err(|e| e.to_string())?;
        drop(writer);
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::{
                MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
            };
            let from: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
            let to: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
            if unsafe {
                MoveFileExW(
                    from.as_ptr(),
                    to.as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            } == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
        }
        #[cfg(not(windows))]
        fs::rename(&temp, file).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_collection_write_keeps_readable_original() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("records.json");
        write_collection(&file, &"original").unwrap();
        assert!(write_collection(&file, &"x".repeat(MAX_COLLECTION_BYTES)).is_err());
        assert_eq!(
            read_collection::<String>(&file).unwrap().as_deref(),
            Some("original")
        );
    }
}
