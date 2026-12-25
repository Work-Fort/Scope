//! Downloads the shell shows itself (Linux, macOS, Windows, iOS; Android has
//! `MediaDownloadService`). Desktop systems also get a taskbar / Dock /
//! launcher progress bar ([`taskbar`]), a final notification and "Show in
//! folder".
//!
//! [`Downloads`] keeps running and recently ended downloads in memory. Every
//! change sends the whole list ([`Snapshot`]) as [`EVENT`]; its `revision` lets
//! the shell drop a list that is older than the one it has. The saved path is
//! only looked up here by download id, never taken from the webview.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::{registry, save_with, Cancel, Event, Options, Progress, Retry, SaveError, STALL_AFTER};
use crate::proxy::AppState;

#[cfg(desktop)]
mod taskbar;

/// Carries a [`Snapshot`] to the shell whenever a download changes.
pub const EVENT: &str = "workfort://media-download";

/// Ended downloads kept in the list. Not more than failed ones kept for Retry,
/// so that a listed Retry button always works.
const MAX_RECENT: usize = registry::MAX_FAILED;

/// Unfinished files not written to for this long are leftovers. A desktop's
/// Downloads folder is shared, for example with another user session's WorkFort.
const STALE_PART_AGE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Running,
    Finished,
    Failed,
    Cancelled,
}

/// One download as the shell sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Download {
    pub id: u64,
    /// Unknown until the server answered.
    pub name: Option<String>,
    pub state: Status,
    pub downloaded: u64,
    pub total: Option<u64>,
    /// `None` while not measured yet, reconnecting or stalled.
    pub bytes_per_sec: Option<u64>,
    /// Where the file was saved, once finished.
    pub path: Option<String>,
    /// Why it failed.
    pub reason: Option<String>,
    pub retryable: bool,
}

/// The downloads, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    /// Goes up with every change.
    pub revision: u64,
    pub downloads: Vec<Download>,
}

#[derive(Default)]
struct List {
    revision: u64,
    /// Oldest first.
    items: Vec<Download>,
    /// Ids of ended downloads in the order they ended.
    ended: Vec<u64>,
}

impl List {
    fn add(&mut self, id: u64) {
        self.revision += 1;
        self.items.push(Download {
            id,
            name: None,
            state: Status::Running,
            downloaded: 0,
            total: None,
            bytes_per_sec: None,
            path: None,
            reason: None,
            retryable: false,
        });
    }

    fn get(&self, id: u64) -> Option<&Download> {
        self.items.iter().find(|d| d.id == id)
    }

    fn change(&mut self, id: u64, f: impl FnOnce(&mut Download)) {
        if let Some(d) = self.items.iter_mut().find(|d| d.id == id) {
            f(d);
            self.revision += 1;
        }
    }

    fn end(&mut self, id: u64, result: &Result<PathBuf, SaveError>) {
        self.change(id, |d| {
            d.bytes_per_sec = None;
            match result {
                Ok(path) => {
                    d.state = Status::Finished;
                    // A taken name got a number: show the one on disk.
                    if let Some(name) = path.file_name() {
                        d.name = Some(name.to_string_lossy().into_owned());
                    }
                    d.path = Some(path.to_string_lossy().into_owned());
                }
                Err(SaveError::Cancelled) => d.state = Status::Cancelled,
                Err(e) => {
                    d.state = Status::Failed;
                    d.reason = Some(e.reason());
                    d.retryable = e.retryable();
                }
            }
        });
        self.ended.push(id);
        while self.ended.len() > MAX_RECENT {
            let oldest = self.ended.remove(0);
            self.items.retain(|d| d.id != oldest);
        }
    }

    /// Removes an ended download; false if it is running or unknown.
    fn remove_ended(&mut self, id: u64) -> bool {
        if self.get(id).is_none_or(|d| d.state == Status::Running) {
            return false;
        }
        self.items.retain(|d| d.id != id);
        self.ended.retain(|e| *e != id);
        self.revision += 1;
        true
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision,
            downloads: self.items.iter().rev().cloned().collect(),
        }
    }
}

/// The app's downloads (Tauri state).
#[derive(Default)]
pub struct Downloads {
    list: Mutex<List>,
    /// Held while publishing, so that lists and progress reach the shell and
    /// the taskbar in order.
    publishing: Mutex<()>,
    /// What the taskbar shows.
    #[cfg(desktop)]
    taskbar: Mutex<taskbar::Taskbar>,
    swept: AtomicBool,
    #[cfg(test)]
    pub announced: Mutex<Vec<(String, String)>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Downloads {
    pub fn snapshot(&self) -> Snapshot {
        lock(&self.list).snapshot()
    }

    fn edit<T>(&self, f: impl FnOnce(&mut List) -> T) -> T {
        f(&mut lock(&self.list))
    }
}

/// Sends the current list to the shell and, on desktop, to the taskbar.
fn publish<R: Runtime>(app: &AppHandle<R>) {
    let downloads = app.state::<Downloads>();
    let _in_order = lock(&downloads.publishing);
    let snapshot = downloads.snapshot();
    #[cfg(desktop)]
    let taskbar = taskbar::Taskbar::of(&snapshot.downloads);
    if let Err(e) = app.emit(EVENT, snapshot) {
        log::warn!("failed to send the downloads to the shell: {e}");
    }
    #[cfg(desktop)]
    if std::mem::replace(&mut *lock(&downloads.taskbar), taskbar) != taskbar {
        taskbar::show(app, taskbar);
    }
}

/// Where a download goes and how often it is tried again.
#[derive(Clone)]
pub struct Target {
    pub dir: Result<PathBuf, String>,
    pub retry: Retry,
}

/// The user's Downloads folder.
#[cfg(desktop)]
fn folder<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<PathBuf> {
    app.path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Downloads")))
}

/// The app's Documents folder: the one the Files app can show
/// (`UIFileSharingEnabled`). iOS has no Downloads folder for all apps.
#[cfg(target_os = "ios")]
fn folder<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<PathBuf> {
    app.path()
        .document_dir()
        .or_else(|_| app.path().download_dir())
        .or_else(|_| app.path().app_data_dir())
}

/// Saves a media file to the user's folder in the background.
pub fn start<R: Runtime>(app: &AppHandle<R>, state: AppState, url: url::Url) {
    let dir = folder(app).map_err(|e| e.to_string());
    let retry = Retry::default();
    start_in(app.clone(), state, url, Target { dir, retry });
}

/// Like [`start`], into the given folder. Returns the download's id.
pub fn start_in<R: Runtime>(
    app: AppHandle<R>,
    state: AppState,
    url: url::Url,
    target: Target,
) -> u64 {
    let again: registry::RetryFn = {
        let (app, state, url, target) = (app.clone(), state.clone(), url.clone(), target.clone());
        Arc::new(move || {
            start_in(app.clone(), state.clone(), url.clone(), target.clone());
        })
    };
    let (id, cancel) = registry::register(again);
    app.state::<Downloads>().edit(|l| l.add(id));
    // Publishing stays off the main thread, which may be handling a click.
    tauri::async_runtime::spawn(run(app, state, url, target, id, cancel));
    id
}

async fn run<R: Runtime>(
    app: AppHandle<R>,
    state: AppState,
    url: url::Url,
    target: Target,
    id: u64,
    cancel: Cancel,
) {
    publish(&app);
    let result = match target.dir {
        Ok(dir) => {
            sweep_once(&app, &dir).await;
            let mut on_event = |event: Event| {
                app.state::<Downloads>().edit(|l| {
                    l.change(id, |d| match event {
                        Event::Named(name) => d.name = Some(name),
                        Event::Progress(p) => {
                            let Progress {
                                downloaded,
                                total,
                                bytes_per_sec,
                            } = p;
                            (d.downloaded, d.total) = (downloaded, total);
                            d.bytes_per_sec = bytes_per_sec;
                        }
                    })
                });
                publish(&app);
            };
            let opts = Options {
                cancel,
                retry: target.retry,
                stall_after: STALL_AFTER,
                on_event: &mut on_event,
            };
            let saved = save_with(&state, &url, &dir, opts).await;
            saved.map(|saved| saved.path)
        }
        Err(e) => Err(SaveError::Storage(format!("no folder for downloads: {e}"))),
    };
    // The registry first: a listed Retry button has to work.
    match &result {
        Ok(_) | Err(SaveError::Cancelled) => registry::finished(id),
        Err(e) => {
            log::warn!("media download failed: {e}");
            registry::failed(id, e.retryable());
        }
    }
    app.state::<Downloads>().edit(|l| l.end(id, &result));
    publish(&app);
    #[cfg(desktop)]
    announce_end(&app, id, result);
}

/// Tells the end of a download, unless the user cancelled it.
#[cfg(desktop)]
fn announce_end<R: Runtime>(app: &AppHandle<R>, id: u64, result: Result<PathBuf, SaveError>) {
    match result {
        Ok(path) => announce(
            app,
            "Download finished",
            path.to_string_lossy().into_owned(),
        ),
        Err(SaveError::Cancelled) => {}
        Err(e) => {
            let reason = e.reason();
            let name = app
                .state::<Downloads>()
                .edit(|l| l.get(id).and_then(|d| d.name.clone()));
            let body = name.map_or(reason.clone(), |name| format!("{name}: {reason}"));
            announce(app, "Download failed", body);
        }
    }
}

#[cfg(desktop)]
fn announce<R: Runtime>(app: &AppHandle<R>, title: &str, body: String) {
    #[cfg(test)]
    lock(&app.state::<Downloads>().announced).push((title.into(), body));
    #[cfg(not(test))]
    if let Err(e) = crate::desktop_notify::show(app, title.into(), Some(body), None, false) {
        log::warn!("failed to announce download: {e}");
    }
}

/// Deletes WorkFort's unfinished files of a killed run, before the first
/// download rather than at startup: macOS asks the user for permission when an
/// app opens the Downloads folder.
async fn sweep_once<R: Runtime>(app: &AppHandle<R>, dir: &Path) {
    let swept = &app.state::<Downloads>().swept;
    if swept.swap(true, Ordering::SeqCst) {
        return;
    }
    let dir = dir.to_path_buf();
    let swept = tauri::async_runtime::spawn_blocking(move || {
        super::sweep_stale_parts(&dir, STALE_PART_AGE)
    });
    if let Ok(n @ 1..) = swept.await {
        log::info!("removed {n} unfinished download(s)");
    }
}

// Async commands: they don't run on the main thread.

/// Running and recent downloads, for a shell that (re)loads.
#[tauri::command]
pub fn list_media_downloads(downloads: State<'_, Downloads>) -> Snapshot {
    downloads.snapshot()
}

/// Cancels a running download; false if it is not running.
#[tauri::command(async)]
pub fn cancel_media_download(id: u64) -> bool {
    registry::cancel(id)
}

/// Starts a failed download again, as a new one in place of the failed one;
/// false if it can't be.
#[tauri::command(async)]
pub fn retry_media_download<R: Runtime>(app: AppHandle<R>, id: u64) -> bool {
    if !registry::retry(id) {
        return false;
    }
    app.state::<Downloads>().edit(|l| l.remove_ended(id));
    publish(&app);
    true
}

/// Takes an ended download off the list; false if it is running or unknown.
#[tauri::command(async)]
pub fn dismiss_media_download<R: Runtime>(app: AppHandle<R>, id: u64) -> bool {
    let removed = app.state::<Downloads>().edit(|l| l.remove_ended(id));
    if removed {
        registry::forget(id);
        publish(&app);
    }
    removed
}

/// Shows a finished download in the file manager.
#[cfg(desktop)]
#[tauri::command]
pub async fn reveal_media_download<R: Runtime>(app: AppHandle<R>, id: u64) -> Result<(), String> {
    let path = saved_path(&app.state::<Downloads>(), id)?;
    // Blocks on D-Bus (Linux) or the shell (Windows).
    let opened = tauri::async_runtime::spawn_blocking(move || {
        if !path.exists() {
            return Err("The file was moved or deleted".to_string());
        }
        tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| {
            log::warn!("failed to show a download in its folder: {e}");
            "Could not open the folder".to_string()
        })
    });
    opened.await.map_err(|e| e.to_string())?
}

/// The file of a finished download.
#[cfg(desktop)]
fn saved_path(downloads: &Downloads, id: u64) -> Result<PathBuf, String> {
    downloads
        .edit(|l| l.get(id).and_then(|d| d.path.clone()))
        .map(PathBuf::from)
        .ok_or_else(|| "This download has no saved file".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(path: &str) -> Result<PathBuf, SaveError> {
        Ok(PathBuf::from(path))
    }

    #[test]
    fn list_is_newest_first_and_forgets_the_oldest_ended() {
        let mut l = List::default();
        l.add(1); // Runs all the time.
        for id in 2..=MAX_RECENT as u64 + 3 {
            l.add(id);
            l.end(id, &saved("/d/a.txt"));
        }
        let ids: Vec<u64> = l.snapshot().downloads.iter().map(|d| d.id).collect();
        assert_eq!(ids.len(), MAX_RECENT + 1);
        assert_eq!(ids[0], MAX_RECENT as u64 + 3);
        assert_eq!(ids[MAX_RECENT - 1], 4, "2 and 3 ended first");
        assert_eq!(ids[MAX_RECENT], 1, "a running one stays");
    }

    #[test]
    fn ended_downloads_say_how() {
        let mut l = List::default();
        for id in 1..=4 {
            l.add(id);
            l.change(id, |d| {
                d.name = Some("a.txt".into());
                d.bytes_per_sec = Some(5);
            });
        }
        l.end(1, &saved("/d/a (1).txt"));
        l.end(2, &Err(SaveError::Cancelled));
        l.end(3, &Err(SaveError::Failed("reset".into())));
        l.end(4, &Err(SaveError::Refused(reqwest::StatusCode::GONE)));
        let d = l.get(1).unwrap();
        assert_eq!(d.state, Status::Finished);
        assert_eq!(d.name.as_deref(), Some("a (1).txt"));
        assert_eq!(d.path.as_deref(), Some("/d/a (1).txt"));
        assert_eq!(d.bytes_per_sec, None);
        assert_eq!(l.get(2).unwrap().state, Status::Cancelled);
        let d = l.get(3).unwrap();
        assert_eq!((d.state, d.retryable), (Status::Failed, true));
        assert_eq!(d.reason.as_deref(), Some("Network error"));
        let d = l.get(4).unwrap();
        assert_eq!((d.state, d.retryable), (Status::Failed, false));
        assert_eq!(d.reason.as_deref(), Some("Link expired"));
    }

    #[test]
    fn only_ended_downloads_can_be_removed() {
        let mut l = List::default();
        l.add(1);
        let before = l.revision;
        assert!(!l.remove_ended(1), "running");
        assert!(!l.remove_ended(9), "unknown");
        assert_eq!(l.revision, before);
        l.end(1, &Err(SaveError::Cancelled));
        assert!(l.remove_ended(1));
        assert!(l.snapshot().downloads.is_empty());
        assert!(l.revision > before);
    }

    #[test]
    fn the_shell_gets_plain_json() {
        let mut l = List::default();
        l.add(7);
        let json = serde_json::to_value(l.snapshot()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "revision": 1, "downloads": [{
                "id": 7, "name": null, "state": "running", "downloaded": 0, "total": null,
                "bytes_per_sec": null, "path": null, "reason": null, "retryable": false
            }]})
        );
    }

    #[test]
    fn only_finished_downloads_have_a_path_to_reveal() {
        let downloads = Downloads::default();
        assert!(saved_path(&downloads, 1).is_err(), "unknown id");
        downloads.edit(|l| l.add(1));
        assert!(saved_path(&downloads, 1).is_err(), "running");
        downloads.edit(|l| l.end(1, &saved("/d/a.txt")));
        assert_eq!(saved_path(&downloads, 1).unwrap(), Path::new("/d/a.txt"));
    }
}
