//! Download progress outside the window: taskbar button (Windows), Dock icon
//! (macOS), launcher entry (Linux).

use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, Manager, Runtime};

use super::{Download, Status};
use crate::desktop_notify::MAIN_WINDOW;

/// What the taskbar button, Dock icon or launcher entry shows.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Taskbar {
    #[default]
    Hidden,
    /// A running download's size is unknown.
    Indeterminate,
    Percent(u64),
}

impl Taskbar {
    /// All running downloads together, by bytes.
    pub fn of(downloads: &[Download]) -> Self {
        let (mut running, mut done, mut all) = (false, 0u128, 0u128);
        for d in downloads.iter().filter(|d| d.state == Status::Running) {
            let Some(total) = d.total else {
                return Self::Indeterminate;
            };
            running = true;
            done += u128::from(d.downloaded.min(total));
            all += u128::from(total);
        }
        match running {
            false => Self::Hidden,
            // Only empty files.
            true if all == 0 => Self::Percent(0),
            true => Self::Percent((done * 100 / all) as u64),
        }
    }

    fn state(self) -> ProgressBarState {
        let (status, progress) = match self {
            Self::Hidden => (ProgressBarStatus::None, None),
            // Windows leaves the indeterminate state as soon as a value is set.
            // The others draw it as a normal bar: clear the last one's value.
            Self::Indeterminate => (
                ProgressBarStatus::Indeterminate,
                (!cfg!(windows)).then_some(0),
            ),
            Self::Percent(p) => (ProgressBarStatus::Normal, Some(p)),
        };
        ProgressBarState {
            status: Some(status),
            progress,
        }
    }
}

pub fn show<R: Runtime>(app: &AppHandle<R>, taskbar: Taskbar) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if let Err(e) = window.set_progress_bar(taskbar.state()) {
            log::warn!("failed to show download progress in the taskbar: {e}");
        }
    }
    #[cfg(all(target_os = "linux", not(test)))]
    launcher::show(taskbar);
}

/// Progress on the launcher entry of KDE's task manager, GNOME's docks and
/// others (`com.canonical.Unity.LauncherEntry`). Tauri's own progress bar needs
/// `libunity` for it, and looks for `WorkFort.desktop`, while packages install
/// `workfort.desktop`.
#[cfg(target_os = "linux")]
mod launcher {
    use std::collections::HashMap;
    use std::sync::mpsc::{channel, Sender};
    use std::sync::LazyLock;

    use zbus::zvariant::Value;

    use super::Taskbar;

    const APP_URI: &str = "application://workfort.desktop";
    const PATH: &str = "/com/workfort/app";
    const INTERFACE: &str = "com.canonical.Unity.LauncherEntry";

    /// D-Bus calls run on their own thread and never hold up a download.
    static UPDATES: LazyLock<Sender<Taskbar>> = LazyLock::new(|| {
        let (tx, rx) = channel::<Taskbar>();
        let thread = std::thread::Builder::new().name("launcher-progress".into());
        let spawned = thread.spawn(move || {
            let conn = match zbus::blocking::Connection::session() {
                Ok(conn) => conn,
                Err(e) => return log::info!("no launcher progress without D-Bus: {e}"),
            };
            for taskbar in rx {
                let body = (APP_URI, properties(taskbar));
                if let Err(e) = conn.emit_signal(None::<&str>, PATH, INTERFACE, "Update", &body) {
                    log::info!("launcher progress: {e}");
                }
            }
        });
        if let Err(e) = spawned {
            log::warn!("launcher progress: {e}");
        }
        tx
    });

    #[cfg_attr(test, allow(dead_code))]
    pub fn show(taskbar: Taskbar) {
        // Fails without D-Bus, when the thread has ended.
        let _ = UPDATES.send(taskbar);
    }

    pub fn properties(taskbar: Taskbar) -> HashMap<&'static str, Value<'static>> {
        let progress = match taskbar {
            Taskbar::Percent(p) => p as f64 / 100.0,
            Taskbar::Hidden | Taskbar::Indeterminate => 0.0,
        };
        HashMap::from([
            ("progress", Value::from(progress)),
            ("progress-visible", Value::from(taskbar != Taskbar::Hidden)),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn running(downloaded: u64, total: Option<u64>) -> Download {
        let mut list = super::super::List::default();
        list.add(1);
        list.change(1, |d| (d.downloaded, d.total) = (downloaded, total));
        list.items.remove(0)
    }

    #[test]
    fn taskbar_sums_up_the_running_downloads() {
        assert_eq!(Taskbar::of(&[]), Taskbar::Hidden);
        assert_eq!(Taskbar::of(&[running(33, Some(100))]), Taskbar::Percent(33));
        // By bytes, not the average of the percentages.
        let two = [running(100, Some(100)), running(0, Some(300))];
        assert_eq!(Taskbar::of(&two), Taskbar::Percent(25));
        let unknown = [running(50, Some(100)), running(5, None)];
        assert_eq!(Taskbar::of(&unknown), Taskbar::Indeterminate);
        assert_eq!(Taskbar::of(&[running(0, Some(0))]), Taskbar::Percent(0));
        let huge = [running(u64::MAX, Some(u64::MAX)), running(9, Some(5))];
        assert_eq!(Taskbar::of(&huge), Taskbar::Percent(100));
        // Ended ones don't count.
        let mut done = running(50, Some(100));
        done.state = Status::Finished;
        assert_eq!(Taskbar::of(&[done.clone()]), Taskbar::Hidden);
        assert_eq!(
            Taskbar::of(&[done, running(1, Some(10))]),
            Taskbar::Percent(10)
        );
    }

    #[test]
    fn taskbar_states() {
        let s = Taskbar::Hidden.state();
        assert!(matches!(s.status, Some(ProgressBarStatus::None)));
        // A value would show the bar again on Windows.
        assert_eq!(s.progress, None);
        let s = Taskbar::Percent(42).state();
        assert!(matches!(s.status, Some(ProgressBarStatus::Normal)));
        assert_eq!(s.progress, Some(42));
        let s = Taskbar::Indeterminate.state();
        assert!(matches!(s.status, Some(ProgressBarStatus::Indeterminate)));
        assert_eq!(s.progress, (!cfg!(windows)).then_some(0));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launcher_entry_properties() {
        use zbus::zvariant::Value;
        let p = launcher::properties(Taskbar::Percent(25));
        assert_eq!(p["progress"], Value::from(0.25));
        assert_eq!(p["progress-visible"], Value::from(true));
        let p = launcher::properties(Taskbar::Hidden);
        assert_eq!(p["progress-visible"], Value::from(false));
    }
}
