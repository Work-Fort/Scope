//! Restart after an upgrade on disk (wi_37c8f809).
//!
//! A package upgrade replaces the WorkFort binary while the old one keeps
//! running in the tray, and reopening the window only shows the old process.
//!
//! - [`Launch::record`] notes at startup which file this process runs, and the
//!   arguments and environment it got.
//! - Every minute, and when the main window is shown or focused, [`check`]
//!   compares that file with the one now at the same path. A change is emitted
//!   as [`BINARY_UPDATED_EVENT`] (the shell's banner) and adds "Restart
//!   WorkFort (updated)" to the tray menu. A path without a usable file (an
//!   uninstall, or an upgrade under way) is no update.
//! - [`restart`] exits through the event loop, and [`relaunch`] then starts the
//!   recorded path. `AppHandle::restart()` can't: it asks for the current
//!   executable again, which Linux reports as `/usr/bin/workfort (deleted)`
//!   once the file was replaced.
//! - Linux replaces the process image (`exec`) and so keeps the process ID.
//!   Under `workfort.service` a new process would be killed with the old one,
//!   as systemd ends the service when its main process exits.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Emitted to the webview with whether an updated binary waits on disk.
pub const BINARY_UPDATED_EVENT: &str = "workfort://binary-updated";

/// Shows the window of a `--background` start: the restart of a service whose
/// window was open brings the window back.
pub const SHOW_FLAG: &str = "--show";

const CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// One-time tokens of the launcher that started this process.
const LAUNCH_TOKENS: [&str; 2] = ["DESKTOP_STARTUP_ID", "XDG_ACTIVATION_TOKEN"];

// ── Which file ──────────────────────────────────────────────────────

/// What tells one executable file from another at the same path.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileId {
    dev: u64,
    ino: u64,
}

/// Windows: std has no stable file index, so creation, change and size.
#[cfg(not(unix))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileId {
    created: Option<std::time::SystemTime>,
    modified: Option<std::time::SystemTime>,
    len: u64,
}

impl FileId {
    fn of(meta: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(not(unix))]
        Self {
            created: meta.created().ok(),
            modified: meta.modified().ok(),
            len: meta.len(),
        }
    }
}

/// The identity of the program at `path`, if this user can start it.
fn runnable(path: &Path) -> Option<FileId> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        // SAFETY: `c_path` is a NUL-terminated string that outlives the call.
        if unsafe { libc::access(c_path.as_ptr(), libc::R_OK | libc::X_OK) } != 0 {
            return None;
        }
    }
    Some(FileId::of(&meta))
}

/// The path without the mark Linux puts on the executable of a process whose
/// file was removed or replaced.
fn clean_path(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_suffix(" (deleted)")) {
        // A file may really be called that.
        Some(clean) if !path.exists() => PathBuf::from(clean),
        _ => path,
    }
}

/// The running program: its path, and the file that was there.
#[derive(Debug, Clone)]
struct Binary {
    path: PathBuf,
    id: FileId,
}

impl Binary {
    /// `None` for a dev build, which every rebuild replaces.
    fn current(dev_build: bool) -> Option<Self> {
        if dev_build {
            return None;
        }
        let path = clean_path(std::env::current_exe().ok()?);
        // Linux: the running file itself, also when it was replaced already.
        #[cfg(target_os = "linux")]
        let running = Path::new("/proc/self/exe");
        #[cfg(not(target_os = "linux"))]
        let running = path.as_path();
        let id = FileId::of(&std::fs::metadata(running).ok()?);
        Some(Self { path, id })
    }

    /// Another program, which this user can start, is at the path now.
    fn replaced(&self) -> bool {
        runnable(&self.path).is_some_and(|now| now != self.id)
    }
}

// ── This process ────────────────────────────────────────────────────

/// How this process was started, and whether its binary was replaced.
pub struct Launch {
    binary: Option<Binary>,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    updated: AtomicBool,
    restarting: AtomicBool,
    show: AtomicBool,
}

impl Launch {
    /// Call first in `run()`, before anything changes the environment.
    pub fn record() -> Self {
        #[cfg(target_os = "linux")]
        reap_inherited_children();
        Self::new(
            Binary::current(cfg!(debug_assertions) || tauri::is_dev()),
            std::env::args_os().skip(1).collect(),
            std::env::vars_os().collect(),
        )
    }

    fn new(binary: Option<Binary>, args: Vec<OsString>, env: Vec<(OsString, OsString)>) -> Self {
        Self {
            binary,
            args,
            env,
            updated: AtomicBool::new(false),
            restarting: AtomicBool::new(false),
            show: AtomicBool::new(false),
        }
    }

    /// Looks at the file on disk; the new state if it changed.
    fn refresh(&self) -> Option<bool> {
        let now = self.binary.as_ref().is_some_and(Binary::replaced);
        (self.updated.swap(now, Ordering::Relaxed) != now).then_some(now)
    }

    /// The command that starts the program on disk as this one was started.
    fn command(&self) -> Option<std::process::Command> {
        let mut command = std::process::Command::new(&self.binary.as_ref()?.path);
        command
            .args(self.args.iter().filter(|a| *a != SHOW_FLAG))
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)));
        for token in LAUNCH_TOKENS {
            command.env_remove(token);
        }
        let background =
            crate::tray::launched_in_background(self.args.iter().filter_map(|a| a.to_str()));
        if background && self.show.load(Ordering::Relaxed) {
            command.arg(SHOW_FLAG);
        }
        Some(command)
    }
}

/// Waits for the WebKit processes of the program that became this one
/// ([`relaunch`]); they would stay as zombies otherwise.
#[cfg(target_os = "linux")]
fn reap_inherited_children() {
    for child in children_of(std::process::id()) {
        std::thread::spawn(move || {
            // SAFETY: waits for one child by its ID; no status is written.
            unsafe { libc::waitpid(child, std::ptr::null_mut(), 0) };
        });
    }
}

/// The child processes of `parent`. Reads every `/proc/<pid>/stat`, as
/// `/proc/<pid>/task/<tid>/children` is missing from some kernels.
#[cfg(target_os = "linux")]
fn children_of(parent: u32) -> Vec<libc::pid_t> {
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    processes
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read(entry.path().join("stat")).ok()?;
            // `<pid> (<name>) <state> <parent> …`; the name may contain `)`.
            let name_end = stat.iter().rposition(|b| *b == b')')?;
            let rest = std::str::from_utf8(&stat[name_end + 1..]).ok()?;
            let ppid: u32 = rest.split_whitespace().nth(1)?.parse().ok()?;
            (ppid == parent).then_some(pid)
        })
        .collect()
}

// ── The app ─────────────────────────────────────────────────────────

/// Compares the binary on disk now and then. Needs [`Launch`] and the tray.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    if app.state::<Launch>().binary.is_none() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            refresh(&app);
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// Compares the binary on disk soon, off the main thread.
pub fn check<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { refresh(&app) });
}

fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let Some(updated) = app.try_state::<Launch>().and_then(|l| l.refresh()) else {
        return;
    };
    log::info!("WorkFort binary on disk replaced: {updated}");
    crate::tray::set_restart_entry(app, updated);
    if let Err(e) = app.emit(BINARY_UPDATED_EVENT, updated) {
        log::warn!("failed to emit {BINARY_UPDATED_EVENT}: {e}");
    }
}

/// Exits WorkFort to start the binary on disk; the `RunEvent::Exit` handler
/// calls [`relaunch`]. Refused, and WorkFort keeps running, without an update.
pub fn restart<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let launch = app
        .try_state::<Launch>()
        .filter(|l| l.binary.as_ref().is_some_and(Binary::replaced))
        .ok_or("There is no updated WorkFort to restart into")?;
    launch
        .show
        .store(crate::tray::main_visible(app), Ordering::Relaxed);
    launch.restarting.store(true, Ordering::Relaxed);
    log::info!("restarting into the updated binary");
    crate::tray::quit(app);
    Ok(())
}

/// Whether the app exits to start again.
pub fn restarting<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Launch>()
        .is_some_and(|l| l.restarting.load(Ordering::Relaxed))
}

/// Starts the binary on disk. Call at the end of `RunEvent::Exit`: the
/// single-instance plugin has given up its lock by then. Doesn't return on
/// Linux; elsewhere the caller goes on to exit.
pub fn relaunch<R: Runtime>(app: &AppHandle<R>) {
    let Some(mut command) = app.state::<Launch>().command() else {
        return;
    };
    // Takes the tray icon away.
    app.cleanup_before_exit();
    #[cfg(target_os = "linux")]
    let result: std::io::Result<()> = {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    };
    #[cfg(not(target_os = "linux"))]
    let result = command.spawn().map(|_| ());
    if let Err(e) = result {
        log::error!("cannot start the updated WorkFort: {e}");
        // A failure, so that `workfort.service` starts it again.
        std::process::exit(1);
    }
}

#[tauri::command]
pub fn get_binary_updated(app: AppHandle, launch: State<'_, Launch>) -> bool {
    refresh(&app);
    launch.updated.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn restart_workfort(app: AppHandle) -> Result<(), String> {
    restart(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(path: &Path, content: &str) {
        std::fs::write(path, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// As package managers do: write beside the old file, then rename over it.
    fn replace(path: &Path, content: &str) {
        let new = path.with_extension("new");
        program(&new, content);
        std::fs::rename(&new, path).unwrap();
    }

    fn installed(dir: &Path) -> Binary {
        let path = dir.join("workfort");
        program(&path, "old");
        let id = runnable(&path).unwrap();
        Binary { path, id }
    }

    fn launch(binary: Option<Binary>, args: &[&str]) -> Launch {
        let env = [("KEEP", "1"), ("XDG_ACTIVATION_TOKEN", "used")];
        Launch::new(
            binary,
            args.iter().map(OsString::from).collect(),
            env.map(|(k, v)| (k.into(), v.into())).to_vec(),
        )
    }

    #[test]
    fn only_a_replaced_file_is_an_update() {
        let dir = tempfile::tempdir().unwrap();
        let binary = installed(dir.path());
        assert!(!binary.replaced(), "same file");
        replace(&binary.path, "newer");
        assert!(binary.replaced(), "replaced file");
        std::fs::remove_file(&binary.path).unwrap();
        assert!(!binary.replaced(), "uninstalled");
        std::fs::create_dir(&binary.path).unwrap();
        assert!(!binary.replaced(), "not a file");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_run_is_no_update() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = installed(dir.path());
        replace(&binary.path, "newer");
        let mode = |m| std::fs::set_permissions(&binary.path, PermissionsExt::from_mode(m));
        mode(0o644).unwrap();
        assert!(!binary.replaced());
        mode(0o755).unwrap();
        assert!(binary.replaced());
    }

    #[test]
    fn a_dev_build_is_never_updated() {
        assert!(Binary::current(true).is_none());
        let launch = launch(None, &[]);
        assert_eq!(launch.refresh(), None);
        assert!(!launch.updated.load(Ordering::Relaxed));
        assert!(launch.command().is_none());
    }

    #[test]
    fn the_running_program_is_recorded() {
        let binary = Binary::current(false).unwrap();
        assert_eq!(binary.path, std::env::current_exe().unwrap());
        assert!(!binary.replaced());
    }

    #[test]
    fn the_deleted_mark_is_left_out_of_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workfort");
        let marked = dir.path().join("workfort (deleted)");
        assert_eq!(clean_path(path.clone()), path);
        assert_eq!(clean_path(marked.clone()), path);
        // A file that is really called that keeps its name.
        program(&marked, "odd");
        assert_eq!(clean_path(marked.clone()), marked);
    }

    #[test]
    fn a_change_is_reported_once() {
        let dir = tempfile::tempdir().unwrap();
        let binary = installed(dir.path());
        let path = binary.path.clone();
        let launch = launch(Some(binary), &[]);
        assert_eq!(launch.refresh(), None);
        replace(&path, "newer");
        assert_eq!(launch.refresh(), Some(true));
        assert_eq!(launch.refresh(), None);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(launch.refresh(), Some(false));
    }

    #[test]
    fn the_new_program_starts_as_the_old_one_did() {
        let dir = tempfile::tempdir().unwrap();
        let binary = installed(dir.path());
        let path = binary.path.clone();
        let launch = launch(Some(binary), &["--background", SHOW_FLAG]);
        let args =
            |c: &std::process::Command| -> Vec<OsString> { c.get_args().map(Into::into).collect() };

        let command = launch.command().unwrap();
        assert_eq!(command.get_program(), path);
        assert_eq!(args(&command), ["--background"], "hidden stays hidden");
        let env: Vec<_> = command.get_envs().filter(|(_, v)| v.is_some()).collect();
        assert_eq!(env, [("KEEP".as_ref(), Some("1".as_ref()))]);

        launch.show.store(true, Ordering::Relaxed);
        let command = launch.command().unwrap();
        assert_eq!(args(&command), ["--background", SHOW_FLAG]);

        // Without `--background` the window shows anyway.
        let launch = self::launch(launch.binary.clone(), &[]);
        launch.show.store(true, Ordering::Relaxed);
        assert!(args(&launch.command().unwrap()).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn children_are_found_by_their_parent() {
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let pid = child.id() as libc::pid_t;
        assert!(children_of(std::process::id()).contains(&pid));
        assert!(!children_of(child.id()).contains(&pid));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!children_of(std::process::id()).contains(&pid));
    }

    #[cfg(unix)]
    #[test]
    fn the_command_runs_the_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let binary = installed(dir.path());
        let path = binary.path.clone();
        let launch = launch(Some(binary), &["--background"]);
        replace(&path, "#!/bin/sh\necho \"new $* $KEEP\"\n");
        let out = launch.command().unwrap().output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "new --background 1\n");
    }
}
