//! Crash-safe store for the shell's last shallow location (`last-location.json`).
//!
//! The page keeps the same value in `localStorage`, but WebKitGTK hard exits,
//! native crashes and Android process kills can lose writes that were not yet
//! flushed. This file is written with a temp file, `fsync` and an atomic
//! rename, so a crash leaves either the old or the new value, never a torn one.
//! Rust does not interpret the value: the page validates it on read
//! (`web/shell/src/lib/last-location.ts`).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Serializes writers: they share one temp file name.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// File name inside the app data directory.
pub const FILE_NAME: &str = "last-location.json";

/// Upper bound for the stored JSON, so a bad caller can't fill the disk.
const MAX_BYTES: usize = 64 * 1024;

/// Reads the stored value; `None` when there is none or it is unreadable.
pub fn read(dir: &Path) -> Option<serde_json::Value> {
    let bytes = fs::read(dir.join(FILE_NAME)).ok()?;
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value.is_object().then_some(value)
}

/// Atomically replaces the stored value (temp file + fsync + rename).
pub fn write(dir: &Path, value: &serde_json::Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("last location must be a JSON object".into());
    }
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("last location is too large".into());
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let target = dir.join(FILE_NAME);
    let tmp: PathBuf = dir.join(format!("{FILE_NAME}.tmp"));
    {
        let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })?;
    // Persist the rename itself (best effort; not supported everywhere).
    #[cfg(unix)]
    if let Ok(d) = fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_file_reads_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()), None);
    }

    #[test]
    fn round_trips_and_replaces() {
        let dir = tempfile::tempdir().unwrap();
        let first =
            json!({"version": 1, "lastFort": "home", "perFort": {"home": "/chat?channel=ops"}});
        write(dir.path(), &first).unwrap();
        assert_eq!(read(dir.path()), Some(first));
        let second = json!({"version": 1, "lastFort": "work", "perFort": {"work": "/hive"}});
        write(dir.path(), &second).unwrap();
        assert_eq!(read(dir.path()), Some(second));
        // No temp file is left behind.
        assert!(!dir.path().join(format!("{FILE_NAME}.tmp")).exists());
    }

    #[test]
    fn creates_missing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a/b");
        write(&nested, &json!({"version": 1})).unwrap();
        assert!(nested.join(FILE_NAME).exists());
    }

    #[test]
    fn ignores_corrupt_or_non_object_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(FILE_NAME), b"{not json").unwrap();
        assert_eq!(read(dir.path()), None);
        fs::write(dir.path().join(FILE_NAME), b"[1,2]").unwrap();
        assert_eq!(read(dir.path()), None);
    }

    #[test]
    fn a_stale_temp_file_does_not_affect_reads() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), &json!({"version": 1, "lastFort": "home"})).unwrap();
        // A crash between create and rename leaves a partial temp file.
        fs::write(dir.path().join(format!("{FILE_NAME}.tmp")), b"{\"vers").unwrap();
        assert_eq!(
            read(dir.path()),
            Some(json!({"version": 1, "lastFort": "home"}))
        );
        write(dir.path(), &json!({"version": 1, "lastFort": "work"})).unwrap();
        assert_eq!(
            read(dir.path()),
            Some(json!({"version": 1, "lastFort": "work"}))
        );
    }

    #[test]
    fn rejects_non_objects_and_oversized_values() {
        let dir = tempfile::tempdir().unwrap();
        assert!(write(dir.path(), &json!("x")).is_err());
        let big = "x".repeat(MAX_BYTES + 1);
        assert!(write(dir.path(), &json!({ "big": big })).is_err());
        assert_eq!(read(dir.path()), None);
    }
}
