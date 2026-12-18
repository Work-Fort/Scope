// SPDX-License-Identifier: Apache-2.0
//! Linux desktop: no HTML element fullscreen (#sharkfin#1695).
//!
//! On WebKitGTK, `requestFullscreen()` (a `<video controls>` fullscreen
//! button, a lightbox) runs the webview's default `enter-fullscreen` handler,
//! which calls `gtk_window_fullscreen()` on the undecorated WorkFort window.
//! The whole app then turns into the video, and on Wayland with DMA-BUF
//! rendering the video freezes; the user is left with a frozen, chrome-less
//! window.
//!
//! So the main webview gets `enable-fullscreen` off: `document.fullscreenEnabled`
//! is `false`, the native video controls drop their fullscreen button and
//! `requestFullscreen()` is refused. As a second line, an `enter-fullscreen`
//! handler swallows the request, so the GTK window never goes fullscreen even
//! if something turns the setting back on.
//!
//! DMA-BUF rendering stays on: inline and lightbox video keep hardware
//! acceleration. Other platforms are left alone.

use webkit2gtk::{SettingsExt, WebViewExt};

/// Turns element fullscreen off on `webview`. Returns `false` (and logs) if
/// the webview has no settings object.
pub fn configure(webview: &webkit2gtk::WebView) -> bool {
    // Defense in depth: stop the emission before WebKitGTK's default handler
    // (which fullscreens the toplevel) runs.
    webview.connect_enter_fullscreen(|_| {
        log::debug!("refused WebKitGTK element fullscreen");
        true
    });
    match WebViewExt::settings(webview) {
        Some(settings) => {
            settings.set_enable_fullscreen(false);
            true
        }
        None => {
            log::warn!("WebKitGTK webview has no settings; element fullscreen not turned off");
            false
        }
    }
}

/// Applies [`configure`] to a built window's webview. Failures are logged;
/// window creation goes on.
pub fn install<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if let Err(e) = window.with_webview(|wv| {
        configure(&wv.inner());
    }) {
        log::warn!("element fullscreen not turned off on the WorkFort window: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk::prelude::*;
    use std::time::{Duration, Instant};

    const CHILD: &str = "WORKFORT_TEST_FULLSCREEN_CHILD";

    /// Runs the GTK main loop until `done` returns `Some` or `limit` passes.
    fn spin<T>(limit: Duration, mut done: impl FnMut() -> Option<T>) -> Option<T> {
        let end = Instant::now() + limit;
        while Instant::now() < end {
            while gtk::events_pending() {
                gtk::main_iteration_do(false);
            }
            if let Some(v) = done() {
                return Some(v);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        None
    }

    /// `document.fullscreenEnabled` in `webview`, read from the title a page
    /// sets.
    fn page_fullscreen_enabled(webview: &webkit2gtk::WebView) -> Option<bool> {
        webview.load_html(
            "<!doctype html><video controls></video>\
             <script>document.title = 'fs=' + (document.fullscreenEnabled === true)</script>",
            None,
        );
        spin(Duration::from_secs(20), || {
            match webview.title()?.as_str() {
                "fs=true" => Some(true),
                "fs=false" => Some(false),
                _ => None,
            }
        })
    }

    /// Emits `enter-fullscreen` like WebKit does for `requestFullscreen()`;
    /// returns whether a handler stopped it and whether the GTK window ended
    /// up fullscreen.
    fn enter_fullscreen(window: &gtk::Window, webview: &webkit2gtk::WebView) -> (bool, bool) {
        let handled: bool = webview.emit_by_name("enter-fullscreen", &[]);
        let fullscreen = spin(Duration::from_secs(2), || {
            window
                .window()
                .filter(|w| w.state().contains(gtk::gdk::WindowState::FULLSCREEN))
                .map(|_| ())
        })
        .is_some();
        (handled, fullscreen)
    }

    /// Child side: one GTK main thread, two webviews (stock and configured).
    fn child() {
        if gtk::init().is_err() {
            println!("CHILD-SKIP no display");
            return;
        }
        let make = |configured: bool| {
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            let webview = webkit2gtk::WebView::new();
            if configured {
                assert!(configure(&webview));
            }
            window.add(&webview);
            window.show_all();
            (window, webview)
        };

        let (stock_win, stock) = make(false);
        let (win, wv) = make(true);
        let stock_settings = WebViewExt::settings(&stock).unwrap();
        let settings = WebViewExt::settings(&wv).unwrap();
        println!(
            "CHILD-SETTING stock={} configured={}",
            stock_settings.enables_fullscreen(),
            settings.enables_fullscreen()
        );
        println!(
            "CHILD-JS stock={:?} configured={:?}",
            page_fullscreen_enabled(&stock),
            page_fullscreen_enabled(&wv)
        );
        // Even with the setting turned back on, the handler keeps the window.
        settings.set_enable_fullscreen(true);
        let (_, stock_fs) = enter_fullscreen(&stock_win, &stock);
        let (handled, fs) = enter_fullscreen(&win, &wv);
        println!("CHILD-WINDOW stock={stock_fs} configured={fs}");
        println!("CHILD-HANDLED configured={handled}");
    }

    /// GTK wants one main thread per process, so the WebKitGTK checks run in a
    /// child: this test re-runs itself with `WORKFORT_TEST_FULLSCREEN_CHILD`.
    /// Without a display (no `DISPLAY`/`WAYLAND_DISPLAY`/Broadway) it is
    /// skipped.
    #[test]
    fn webview_refuses_element_fullscreen() {
        if std::env::var_os(CHILD).is_some() {
            child();
            return;
        }
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "webkit_fullscreen::tests::webview_refuses_element_fullscreen",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success(),
            "{stdout}\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        if stdout.contains("CHILD-SKIP") {
            eprintln!("skip: no display for WebKitGTK");
            return;
        }
        assert!(
            stdout.contains("CHILD-SETTING stock=true configured=false\n"),
            "{stdout}"
        );
        assert!(
            stdout.contains("CHILD-JS stock=Some(true) configured=Some(false)\n"),
            "{stdout}"
        );
        // The stock window going fullscreen depends on the display backend;
        // ours must never.
        let window_line = stdout
            .lines()
            .find(|l| l.starts_with("CHILD-WINDOW "))
            .unwrap_or_else(|| panic!("{stdout}"));
        assert!(window_line.ends_with("configured=false"), "{stdout}");
        assert!(
            stdout.contains("CHILD-HANDLED configured=true\n"),
            "{stdout}"
        );
    }
}
