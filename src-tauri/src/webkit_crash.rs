// SPDX-License-Identifier: Apache-2.0
//! Linux desktop: reports a web process that ended (#scope#1648,
//! docs/desktop/linux-webkit-caret-crash.md).
//!
//! When WebKitGTK's web process crashes, the window goes blank and nothing is
//! logged. This writes one line with the reason and the WebKitGTK version to the
//! journal, and to stderr when that is a terminal or there is no journal. The web process's own half, a stack on SIGABRT,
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

/// Reports every end of `webview`'s web process.
pub fn configure(webview: &webkit2gtk::WebView) {
    webview.connect_web_process_terminated(|_, reason| {
        // SAFETY: plain getters of the linked library's version.
        let version = unsafe {
            (
                webkit2gtk::ffi::webkit_get_major_version(),
                webkit2gtk::ffi::webkit_get_minor_version(),
                webkit2gtk::ffi::webkit_get_micro_version(),
            )
        };
        let message = message(reason, version);
        // The desktop app installs no logger, so `log::error!` would be lost.
        let sent = send_to_journal(Path::new(JOURNAL_SOCKET), &message).is_ok();
        if !sent || std::io::stderr().is_terminal() {
            // Not `eprintln!`, which panics when stderr is a closed pipe.
            let _ = writeln!(std::io::stderr(), "{message}");
        }
    });
}

/// Applies [`configure`] to a built window's webview.
pub fn install<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if let Err(e) = window.with_webview(|wv| configure(&wv.inner())) {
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
}
