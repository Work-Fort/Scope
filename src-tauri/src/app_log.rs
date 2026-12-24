// SPDX-License-Identifier: Apache-2.0
//! Desktop: writes `log` records (info and up) to a rotating file,
//! `workfort.log` in the app log directory. Settings > About shows its path and
//! puts it in the copied diagnostics.

use std::io::IsTerminal;
use std::path::{Path, PathBuf};

use tauri::Manager;
use tauri_plugin_log::{Builder, RotationStrategy, Target, TargetKind};

const FILE_STEM: &str = "workfort";
const MAX_FILE_SIZE: u128 = 2 * 1024 * 1024;
/// Rotated files kept next to the current one.
const KEEP_FILES: usize = 4;

/// The log file, when it could be opened (managed Tauri state).
pub struct LogFile(Option<PathBuf>);

fn logger<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    dir: &Path,
) -> Result<(log::LevelFilter, Box<dyn log::Log>), tauri_plugin_log::Error> {
    let mut builder = Builder::new()
        .level(log::LevelFilter::Info)
        .max_file_size(MAX_FILE_SIZE)
        .rotation_strategy(RotationStrategy::KeepSome(KEEP_FILES))
        .clear_targets()
        .target(Target::new(TargetKind::Folder {
            path: dir.to_path_buf(),
            file_name: Some(FILE_STEM.into()),
        }));
    // Only a terminal: writing to a closed pipe would panic in the logger.
    if std::io::stderr().is_terminal() {
        builder = builder.target(Target::new(TargetKind::Stderr));
    }
    // The plugin itself only lets the page write log lines, which it doesn't.
    let (_plugin, level, logger) = builder.split(app)?;
    Ok((level, logger))
}

fn start<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    let (level, logger) = logger(app, &dir).map_err(|e| e.to_string())?;
    tauri_plugin_log::attach_logger(level, logger).map_err(|e| e.to_string())?;
    Ok(dir.join(FILE_STEM).with_extension("log"))
}

/// Starts logging. WorkFort also runs without a log file.
pub fn install<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let file = match start(app) {
        Ok(path) => {
            log::info!("WorkFort started, logging to {}", path.display());
            Some(path)
        }
        Err(e) => {
            use std::io::Write;
            // Not `eprintln!`, which panics when stderr is a closed pipe.
            let _ = writeln!(std::io::stderr(), "WorkFort: no log file: {e}");
            None
        }
    };
    app.manage(LogFile(file));
}

/// Path of the log file; `None` when it could not be opened.
#[tauri::command]
pub fn get_log_file(file: tauri::State<'_, LogFile>) -> Option<String> {
    file.0.as_ref().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use log::{Level, Record};

    fn write(logger: &dyn log::Log, level: Level, message: &str) {
        logger.log(
            &Record::builder()
                .level(level)
                .target("workfort_lib::device_bridge")
                .args(format_args!("{message}"))
                .build(),
        );
        logger.flush();
    }

    #[test]
    fn writes_info_and_up_and_rotates() {
        let app = tauri::test::mock_app();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("logs");
        let file = dir.join("workfort.log");
        let (level, logger) = logger(app.handle(), &dir).unwrap();
        assert_eq!(level, log::LevelFilter::Info);
        write(&*logger, Level::Debug, "too much detail");
        write(&*logger, Level::Warn, "endpoint stalled");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("endpoint stalled"), "{text}");
        assert!(text.contains("device_bridge"), "{text}");
        assert!(!text.contains("too much detail"), "{text}");

        // A full file moves aside and a new one starts.
        write(&*logger, Level::Info, &"x".repeat(MAX_FILE_SIZE as usize));
        write(&*logger, Level::Info, "after rotation");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("after rotation"));
        assert!(!text.contains("endpoint stalled"));
        assert!(std::fs::read_dir(&dir).unwrap().count() > 1);
    }

    #[test]
    fn an_unusable_directory_is_an_error_not_a_panic() {
        let app = tauri::test::mock_app();
        let tmp = tempfile::tempdir().unwrap();
        let blocker = tmp.path().join("file");
        std::fs::write(&blocker, "").unwrap();
        assert!(logger(app.handle(), &blocker.join("logs")).is_err());
    }
}
