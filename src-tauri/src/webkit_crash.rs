// SPDX-License-Identifier: Apache-2.0
//! Linux desktop: reports a web process that ended or hangs, and reloads the
//! window after a crash (#scope#1648, docs/desktop/linux-webkit-caret-crash.md).
//!
//! When WebKitGTK's web process crashes, the window goes blank and nothing is
//! logged. This writes one line with the reason and the WebKitGTK version to the
//! log file and the journal, and to stderr when that is a terminal or there is no journal. The web process's own half, a stack on SIGABRT,
//! is `csrc/webkit_crash_report_extension.c`; it can't report a SIGKILL (out
//! of memory), this can. The page address and content are left out.
//!
//! A crash or an exceeded memory limit also reloads the webview, which starts a
//! new web process, at most [`MAX_RELOADS`] times in [`RELOAD_WINDOW`]. After
//! that the window stays blank until "Reload window" in the tray ([`reload`]).

use std::cell::RefCell;
use std::collections::VecDeque;
use std::io::{IsTerminal, Write};
use std::os::unix::net::UnixDatagram;
use std::path::Path;
use std::rc::Rc;
use std::time::{Duration, Instant};
use webkit2gtk::glib::{self, prelude::*};
use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

/// The journal's native protocol socket.
const JOURNAL_SOCKET: &str = "/run/systemd/journal/socket";

/// Automatic reloads allowed within [`RELOAD_WINDOW`].
const MAX_RELOADS: usize = 3;
const RELOAD_WINDOW: Duration = Duration::from_secs(60);

/// What to do about a web process that ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Recovery {
    Reload,
    /// It crashed too often: reloading again would only loop.
    LimitReached,
    /// It didn't crash.
    Leave,
}

/// Stops a page that crashes on every load from reloading forever.
#[derive(Default)]
struct ReloadLimiter {
    /// When the automatic reloads of the last [`RELOAD_WINDOW`] happened.
    reloads: VecDeque<Instant>,
}

impl ReloadLimiter {
    /// Decides about a web process that ended at `now`, and counts the reload.
    fn on_terminated(&mut self, reason: WebProcessTerminationReason, now: Instant) -> Recovery {
        if !matches!(
            reason,
            WebProcessTerminationReason::Crashed | WebProcessTerminationReason::ExceededMemoryLimit
        ) {
            return Recovery::Leave;
        }
        while self
            .reloads
            .front()
            .is_some_and(|t| now.duration_since(*t) >= RELOAD_WINDOW)
        {
            self.reloads.pop_front();
        }
        if self.reloads.len() >= MAX_RELOADS {
            return Recovery::LimitReached;
        }
        self.reloads.push_back(now);
        Recovery::Reload
    }
}

fn limit_message() -> String {
    format!(
        "WorkFort window not reloaded: {MAX_RELOADS} automatic reloads within {} seconds. \
         Use \"Reload window\" in the tray menu",
        RELOAD_WINDOW.as_secs()
    )
}

fn responsive_message(responsive: bool) -> &'static str {
    if responsive {
        "WorkFort web process is responsive again"
    } else {
        "WorkFort web process is unresponsive"
    }
}

fn message(reason: WebProcessTerminationReason, webkit: (u32, u32, u32)) -> String {
    let what = match reason {
        WebProcessTerminationReason::Crashed => "crashed",
        WebProcessTerminationReason::ExceededMemoryLimit => "exceeded its memory limit",
        WebProcessTerminationReason::TerminatedByApi => "was ended by the app",
        _ => "ended for an unknown reason",
    };
    let (major, minor, micro) = webkit;
    format!("WorkFort web process {what} (WebKitGTK {major}.{minor}.{micro})")
}

/// Sends one line to the journal at `socket`. `message` has no newline.
fn send_to_journal(socket: &Path, message: &str) -> std::io::Result<()> {
    let entry = format!("PRIORITY=3\nSYSLOG_IDENTIFIER=workfort\nMESSAGE={message}\n");
    UnixDatagram::unbound()?
        .send_to(entry.as_bytes(), socket)
        .map(drop)
}

/// Writes `message` to the log file (app_log.rs) and the journal, and to
/// stderr when that is a terminal or there is no journal.
fn report(message: &str) {
    log::error!("{message}");
    let sent = send_to_journal(Path::new(JOURNAL_SOCKET), message).is_ok();
    if !sent || std::io::stderr().is_terminal() {
        // Not `eprintln!`, which panics when stderr is a closed pipe.
        let _ = writeln!(std::io::stderr(), "{message}");
    }
}

/// Calls `report` with one line each time `webview`'s web process ends, hangs
/// or recovers from a hang, and reloads the webview after a crash.
pub fn configure(webview: &webkit2gtk::WebView, report: impl Fn(&str) + 'static) {
    let report = Rc::new(report);
    let on_responsive = report.clone();
    webview.connect_is_web_process_responsive_notify(move |webview| {
        on_responsive(responsive_message(webview.is_web_process_responsive()));
    });
    let limiter = RefCell::new(ReloadLimiter::default());
    webview.connect_web_process_terminated(move |webview, reason| {
        // SAFETY: plain getters of the linked library's version.
        let version = unsafe {
            (
                webkit2gtk::ffi::webkit_get_major_version(),
                webkit2gtk::ffi::webkit_get_minor_version(),
                webkit2gtk::ffi::webkit_get_micro_version(),
            )
        };
        report(&message(reason, version));
        let recovery = limiter.borrow_mut().on_terminated(reason, Instant::now());
        match recovery {
            Recovery::Reload => {
                // Once WebKit is done with the old process, not inside its signal.
                let webview = webview.downgrade();
                glib::idle_add_local_once(move || {
                    if let Some(webview) = webview.upgrade() {
                        log::info!("reloading the WorkFort window after its web process ended");
                        webview.reload();
                    }
                });
            }
            Recovery::LimitReached => report(&limit_message()),
            Recovery::Leave => {}
        }
    });
}

/// Reloads `webview` in a new web process, also when the current one hangs.
/// Ending it this way (`TerminatedByApi`) doesn't count as a crash.
pub fn reload(webview: &webkit2gtk::WebView) {
    webview.terminate_web_process();
    webview.reload();
}

/// Applies [`configure`] to a built window's webview.
pub fn install<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if let Err(e) = window.with_webview(|wv| configure(&wv.inner(), report)) {
        log::warn!("web process crashes won't be reported: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_names_reason_and_version() {
        assert_eq!(
            message(WebProcessTerminationReason::Crashed, (2, 54, 3)),
            "WorkFort web process crashed (WebKitGTK 2.54.3)"
        );
    }

    #[test]
    fn sends_one_error_entry_to_the_journal() {
        let tmp = tempfile::tempdir().unwrap();
        let socket = tmp.path().join("socket");
        let journal = UnixDatagram::bind(&socket).unwrap();
        send_to_journal(&socket, "it crashed").unwrap();
        let mut buf = [0u8; 256];
        let n = journal.recv(&mut buf).unwrap();
        assert_eq!(
            std::str::from_utf8(&buf[..n]).unwrap(),
            "PRIORITY=3\nSYSLOG_IDENTIFIER=workfort\nMESSAGE=it crashed\n"
        );
        assert!(send_to_journal(&tmp.path().join("missing"), "x").is_err());
    }

    #[test]
    fn limiter_allows_three_reloads_per_window() {
        use WebProcessTerminationReason::{Crashed, ExceededMemoryLimit};
        let mut limiter = ReloadLimiter::default();
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        assert_eq!(limiter.on_terminated(Crashed, at(0)), Recovery::Reload);
        assert_eq!(
            limiter.on_terminated(ExceededMemoryLimit, at(10)),
            Recovery::Reload
        );
        assert_eq!(limiter.on_terminated(Crashed, at(20)), Recovery::Reload);
        assert_eq!(
            limiter.on_terminated(Crashed, at(59)),
            Recovery::LimitReached
        );
        // The window slides: only the reload at 0 s has left it.
        assert_eq!(limiter.on_terminated(Crashed, at(60)), Recovery::Reload);
        assert_eq!(
            limiter.on_terminated(Crashed, at(61)),
            Recovery::LimitReached
        );
        // All of them have.
        for _ in 0..MAX_RELOADS {
            assert_eq!(limiter.on_terminated(Crashed, at(200)), Recovery::Reload);
        }
    }

    #[test]
    fn limiter_ignores_a_web_process_the_app_ended() {
        use WebProcessTerminationReason::{Crashed, TerminatedByApi};
        let mut limiter = ReloadLimiter::default();
        let now = Instant::now();
        for _ in 0..=MAX_RELOADS {
            assert_eq!(limiter.on_terminated(TerminatedByApi, now), Recovery::Leave);
        }
        for _ in 0..MAX_RELOADS {
            assert_eq!(limiter.on_terminated(Crashed, now), Recovery::Reload);
        }
        assert_eq!(limiter.on_terminated(TerminatedByApi, now), Recovery::Leave);
    }

    #[test]
    fn messages_name_the_hang_and_the_limit() {
        assert_eq!(
            responsive_message(false),
            "WorkFort web process is unresponsive"
        );
        assert_eq!(
            responsive_message(true),
            "WorkFort web process is responsive again"
        );
        assert!(limit_message().contains("3 automatic reloads within 60 seconds"));
        assert!(!limit_message().contains('\n'));
    }

    /// Sends `signal` to this process's web processes.
    fn signal_web_processes(signal: libc::c_int) {
        let me = std::process::id().to_string();
        for entry in std::fs::read_dir("/proc").unwrap().flatten() {
            let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            // `pid (comm) state ppid …`; comm is cut to 15 bytes.
            let Some((head, tail)) = stat.rsplit_once(") ") else {
                continue;
            };
            let Some((pid, comm)) = head.split_once(" (") else {
                continue;
            };
            if comm.starts_with("WebKitWebProces") && tail.split(' ').nth(1) == Some(&me) {
                // SAFETY: signals a child of this test process.
                unsafe { libc::kill(pid.parse().unwrap(), signal) };
            }
        }
    }

    /// A real webview comes back after each crash up to the limit, and after
    /// [`reload`] also beyond it and from a hang, which is reported. Runs in a child like the test below.
    #[test]
    fn reloads_a_crashed_webview_up_to_the_limit() {
        const CHILD: &str = "WORKFORT_TEST_WEB_RELOAD_CHILD";
        if std::env::var_os(CHILD).is_some() {
            if gtk::init().is_err() {
                println!("CHILD-SKIP no display");
                return;
            }
            let dir = tempfile::tempdir().unwrap();
            let page = dir.path().join("page.html");
            std::fs::write(&page, "<title>up</title>").unwrap();
            let webview = webkit2gtk::WebView::new();
            let loads = Rc::new(std::cell::Cell::new(0));
            let counter = loads.clone();
            webview.connect_load_changed(move |_, event| {
                if event == webkit2gtk::LoadEvent::Finished {
                    counter.set(counter.get() + 1);
                }
            });
            let lines = Rc::new(RefCell::new(Vec::new()));
            let sink = lines.clone();
            configure(&webview, move |line| {
                sink.borrow_mut().push(line.to_owned())
            });
            let wait = |what: &str, done: &dyn Fn() -> bool| {
                let end = Instant::now() + Duration::from_secs(20);
                while !done() {
                    assert!(Instant::now() < end, "{what}: {:?}", lines.borrow());
                    while gtk::events_pending() {
                        gtk::main_iteration_do(false);
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            };
            webview.load_uri(&format!("file://{}", page.display()));
            wait("first load", &|| loads.get() == 1);
            for n in 1..=MAX_RELOADS {
                signal_web_processes(libc::SIGKILL);
                wait("automatic reload", &|| loads.get() == n + 1);
            }
            signal_web_processes(libc::SIGKILL);
            wait("limit", &|| {
                lines.borrow().iter().any(|l| *l == limit_message())
            });
            let end = Instant::now() + Duration::from_millis(500);
            wait("quiet", &|| Instant::now() > end);
            assert_eq!(loads.get(), MAX_RELOADS + 1, "reloaded past the limit");
            // The tray's reload: with no web process, then with a running one.
            for n in 2..=3 {
                reload(&webview);
                wait("tray reload", &|| loads.get() == MAX_RELOADS + n);
            }
            // A hang: WebKit notices when the process doesn't answer a load.
            signal_web_processes(libc::SIGSTOP);
            webview.reload();
            wait("hang", &|| {
                lines
                    .borrow()
                    .iter()
                    .any(|l| l == responsive_message(false))
            });
            assert_eq!(loads.get(), MAX_RELOADS + 3, "loaded while stopped");
            reload(&webview);
            wait("reload of a hung page", &|| loads.get() == MAX_RELOADS + 4);
            for line in lines.borrow().iter() {
                println!("{line}");
            }
            let crashes = lines
                .borrow()
                .iter()
                .filter(|l| l.contains("crashed"))
                .count();
            println!("CHILD-OK {crashes} crashes");
            std::io::stdout().flush().unwrap();
            // SAFETY: ends the child at once, running no handlers (see below).
            unsafe { libc::_exit(0) };
        }
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "webkit_crash::tests::reloads_a_crashed_webview_up_to_the_limit",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{stdout}{stderr}");
        assert!(
            stdout.contains("CHILD-SKIP") || stdout.contains("CHILD-OK 4 crashes"),
            "{stdout}"
        );
    }

    /// A real web process that ends is reported. GTK wants the main thread,
    /// so this re-runs itself as a child; skipped without a display.
    #[test]
    fn reports_a_web_process_that_ended() {
        const CHILD: &str = "WORKFORT_TEST_WEB_PROCESS_CHILD";
        if std::env::var_os(CHILD).is_some() {
            if gtk::init().is_err() {
                println!("CHILD-SKIP no display");
                return;
            }
            let webview = webkit2gtk::WebView::new();
            let (tx, rx) = std::sync::mpsc::channel();
            configure(&webview, move |line| tx.send(line.to_owned()).unwrap());
            webview.load_html("<title>up</title>", None);
            let end = Instant::now() + Duration::from_secs(20);
            let mut ended = false;
            while Instant::now() < end {
                while gtk::events_pending() {
                    gtk::main_iteration_do(false);
                }
                if !ended && webview.title().as_deref() == Some("up") {
                    ended = true;
                    webview.terminate_web_process();
                }
                if let Ok(line) = rx.try_recv() {
                    println!("CHILD-REPORT {line}");
                    // WebKit's exit handlers abort when they run on another
                    // thread than GTK's, as they would under the test harness.
                    std::io::stdout().flush().unwrap();
                    // SAFETY: ends the child at once, running no handlers.
                    unsafe { libc::_exit(0) };
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("no report");
        }
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "webkit_crash::tests::reports_a_web_process_that_ended",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{stdout}");
        assert!(
            stdout.contains("CHILD-SKIP")
                || stdout.contains("CHILD-REPORT WorkFort web process was ended by the app"),
            "{stdout}"
        );
    }
}
