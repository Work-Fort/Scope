// SPDX-License-Identifier: Apache-2.0
//! Linux desktop: reports a web process that ended (#scope#1648,
//! docs/desktop/linux-webkit-caret-crash.md).
//!
//! When WebKitGTK's web process crashes, the window goes blank and nothing is
//! logged. This writes one line with the reason and the WebKitGTK version to the
//! log file and the journal, and to stderr when that is a terminal or there is no journal. The web process's own half, a stack on SIGABRT,
//! is `csrc/webkit_crash_report_extension.c`; it can't report a SIGKILL (out
//! of memory), this can. The page address and content are left out.

use std::io::{IsTerminal, Write};
use std::os::unix::net::UnixDatagram;
use std::path::Path;
use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

/// The journal's native protocol socket.
const JOURNAL_SOCKET: &str = "/run/systemd/journal/socket";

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

/// Calls `report` with one line each time `webview`'s web process ends.
pub fn configure(webview: &webkit2gtk::WebView, report: impl Fn(&str) + 'static) {
    webview.connect_web_process_terminated(move |_, reason| {
        // SAFETY: plain getters of the linked library's version.
        let version = unsafe {
            (
                webkit2gtk::ffi::webkit_get_major_version(),
                webkit2gtk::ffi::webkit_get_minor_version(),
                webkit2gtk::ffi::webkit_get_micro_version(),
            )
        };
        report(&message(reason, version));
    });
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

    /// A real web process that ends is reported. GTK wants the main thread,
    /// so this re-runs itself as a child; skipped without a display.
    #[test]
    fn reports_a_web_process_that_ended() {
        const CHILD: &str = "WORKFORT_TEST_WEB_PROCESS_CHILD";
        if std::env::var_os(CHILD).is_some() {
            use std::time::{Duration, Instant};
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
