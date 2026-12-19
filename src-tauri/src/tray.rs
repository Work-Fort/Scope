//! Top-bar / system tray icon and background mode (#scope#1349).
//!
//! - The tray icon (StatusNotifierItem through libayatana-appindicator on
//!   Linux, e.g. Omarchy's Waybar; the menu bar on macOS; the notification area
//!   on Windows) carries a menu: Show / Hide WorkFort, a fort status summary,
//!   Open Settings… and Quit WorkFort. When a newer Scope release is out
//!   (`app_update.rs`), an "Update available (vX.Y.Z)…" item opens
//!   Settings > About; it is left out while WorkFort is up to date.
//! - Clicking the icon toggles the main window on macOS and Windows. Linux
//!   StatusNotifierItem hosts open the menu on click instead (appindicator
//!   reports no clicks), so the menu's first item toggles the window there.
//! - `--background` (alias `--minimized`) starts with the window hidden in the
//!   tray, as `workfort.service` and autostart entries do.
//! - Closing the window hides it to the tray when the user turned on
//!   "Keep running in the tray" (Settings > General) or the app was started
//!   with `--background`; otherwise closing quits, as before. Without a tray
//!   icon closing always quits, so the window is never unreachable.
//! - The menu also shows the device bridge (attached phone and its lessee,
//!   `device_bridge`) with a one-click kill-switch.
//! - Quit (tray menu) and SIGTERM (`systemctl --user stop`, session logout)
//!   exit through the event loop, so the `RunEvent::Exit` cleanup runs.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "workfort";

/// Launch flags that start WorkFort hidden in the tray.
pub const BACKGROUND_FLAGS: [&str; 2] = ["--background", "--minimized"];

/// Emitted to the webview when the tray's "Open Settings…" is chosen.
/// Its payload names the Settings tab (`"about"`); no payload means General.
pub const OPEN_SETTINGS_EVENT: &str = "workfort://open-settings";

/// How often the tray menu's status line and Show / Hide label are refreshed.
const STATUS_INTERVAL: Duration = Duration::from_secs(10);

const PREFS_FILE: &str = "desktop-prefs.json";

const MENU_TOGGLE: &str = "tray-toggle";
const MENU_STATUS: &str = "tray-status";
const MENU_SETTINGS: &str = "tray-settings";
const MENU_DEVICE_STATUS: &str = "tray-device-status";
const MENU_DEVICE_TOGGLE: &str = "tray-device-toggle";
const MENU_UPDATE: &str = "tray-update";
/// The update item goes right above "Open Settings…" (after the device
/// bridge items and their separator).
const UPDATE_POSITION: usize = 6;
const MENU_QUIT: &str = "tray-quit";

/// Whether the command line asks for a quiet background start.
pub fn launched_in_background<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .any(|a| BACKGROUND_FLAGS.contains(&a.as_ref()))
}

// ── Preferences ─────────────────────────────────────────────────────

/// Desktop-only shell preferences, stored in the app config directory.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopPrefs {
    /// Closing the window hides it to the tray (notifications keep arriving)
    /// instead of quitting. Off by default: closing quits.
    #[serde(default)]
    pub close_to_tray: bool,
}

fn prefs_path(dir: &Path) -> PathBuf {
    dir.join(PREFS_FILE)
}

/// Reads the preferences; a missing or unreadable file gives the defaults.
pub fn read_prefs(dir: &Path) -> DesktopPrefs {
    match std::fs::read(prefs_path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log::warn!("ignoring invalid {PREFS_FILE}: {e}");
            DesktopPrefs::default()
        }),
        Err(_) => DesktopPrefs::default(),
    }
}

/// Writes the preferences atomically (temporary file, then rename).
pub fn write_prefs(dir: &Path, prefs: &DesktopPrefs) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let path = prefs_path(dir);
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(prefs).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("replace {}: {e}", path.display()))
}

// ── Pure decisions ──────────────────────────────────────────────────

/// What closing the main window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Hide the window; WorkFort keeps running in the tray.
    Hide,
    /// Quit WorkFort.
    Quit,
}

/// Closing hides to the tray only when there is a tray icon to come back
/// through, and the user asked for it or WorkFort runs as a background service.
pub fn close_action(close_to_tray: bool, background: bool, tray_ready: bool) -> CloseAction {
    if tray_ready && (close_to_tray || background) {
        CloseAction::Hide
    } else {
        CloseAction::Quit
    }
}

/// What activating the tray icon (or its Show / Hide item) does to the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToggleAction {
    Show,
    Hide,
}

/// A window the user is looking at hides; a hidden, minimized or background
/// window is brought to the front.
pub fn toggle_action(visible: bool, minimized: bool, focused: bool) -> ToggleAction {
    if visible && !minimized && focused {
        ToggleAction::Hide
    } else {
        ToggleAction::Show
    }
}

/// Label of the menu's Show / Hide item for the window's visibility.
pub fn toggle_label(visible: bool) -> &'static str {
    if visible {
        "Hide WorkFort"
    } else {
        "Show WorkFort"
    }
}

/// Label of the tray's update item.
pub fn update_label(version: &str) -> String {
    format!("Update available ({version})…")
}

/// The tray menu's status line: which forts WorkFort is signed in to.
pub fn status_summary(mut forts: Vec<String>) -> String {
    forts.sort();
    forts.dedup();
    match forts.as_slice() {
        [] => "Not signed in to a fort".to_string(),
        [one] => format!("Fort: {one} · signed in"),
        many => format!("Forts: {} signed in", many.len()),
    }
}

// ── Runtime state ───────────────────────────────────────────────────

/// Tray and close-to-tray state shared by the window events, the tray menu and
/// the Settings commands.
pub struct TrayState {
    config_dir: PathBuf,
    background: bool,
    close_to_tray: AtomicBool,
    tray_ready: AtomicBool,
    items: Mutex<Option<MenuItems>>,
}

#[derive(Clone)]
struct MenuItems {
    menu: Menu<tauri::Wry>,
    toggle: MenuItem<tauri::Wry>,
    status: MenuItem<tauri::Wry>,
    device_status: MenuItem<tauri::Wry>,
    device_toggle: MenuItem<tauri::Wry>,
    update: MenuItem<tauri::Wry>,
}

/// Label of the menu's device bridge kill-switch item.
pub fn device_toggle_label(enabled: bool) -> &'static str {
    if enabled {
        "Turn Off Device Bridge"
    } else {
        "Turn On Device Bridge"
    }
}

impl TrayState {
    pub fn new(config_dir: PathBuf, background: bool) -> Self {
        let prefs = read_prefs(&config_dir);
        Self {
            config_dir,
            background,
            close_to_tray: AtomicBool::new(prefs.close_to_tray),
            tray_ready: AtomicBool::new(false),
            items: Mutex::new(None),
        }
    }

    /// Whether the main window starts hidden in the tray.
    pub fn start_hidden(&self) -> bool {
        self.background && self.tray_ready.load(Ordering::Relaxed)
    }

    pub fn close_action(&self) -> CloseAction {
        close_action(
            self.close_to_tray.load(Ordering::Relaxed),
            self.background,
            self.tray_ready.load(Ordering::Relaxed),
        )
    }
}

/// Builds the tray icon and its menu, and handles SIGTERM. A tray failure is
/// logged and leaves closing the window as quit.
pub fn install(app: &AppHandle) {
    match build_tray(app) {
        Ok(_) => {
            if let Some(state) = app.try_state::<TrayState>() {
                state.tray_ready.store(true, Ordering::Relaxed);
            }
        }
        Err(e) => log::warn!("tray icon unavailable: {e}"),
    }
    #[cfg(unix)]
    exit_on_sigterm(app.clone());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            refresh_menu(&app);
            tokio::time::sleep(STATUS_INTERVAL).await;
        }
    });
}

fn tray_icon_image() -> tauri::Result<Image<'static>> {
    #[cfg(target_os = "macos")]
    let bytes: &[u8] = include_bytes!("../icons/tray/tray-template-64.png");
    #[cfg(not(target_os = "macos"))]
    let bytes: &[u8] = include_bytes!("../icons/tray/tray-64.png");
    Image::from_bytes(bytes)
}

fn build_tray(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let toggle = MenuItem::with_id(app, MENU_TOGGLE, toggle_label(false), true, None::<&str>)?;
    let status = MenuItem::with_id(
        app,
        MENU_STATUS,
        status_summary(Vec::new()),
        false,
        None::<&str>,
    )?;
    let device_status = MenuItem::with_id(
        app,
        MENU_DEVICE_STATUS,
        "Device bridge",
        false,
        None::<&str>,
    )?;
    let device_toggle = MenuItem::with_id(
        app,
        MENU_DEVICE_TOGGLE,
        device_toggle_label(true),
        true,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(app, MENU_SETTINGS, "Open Settings…", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Quit WorkFort", true, None::<&str>)?;
    // Inserted by `set_update_entry` while an update is available.
    let update = MenuItem::with_id(app, MENU_UPDATE, update_label(""), true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &toggle,
            &PredefinedMenuItem::separator(app)?,
            &status,
            &device_status,
            &device_toggle,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &quit_item,
        ],
    )?;
    if let Some(state) = app.try_state::<TrayState>() {
        *state.items.lock().unwrap_or_else(|e| e.into_inner()) = Some(MenuItems {
            menu: menu.clone(),
            toggle,
            status,
            device_status,
            device_toggle,
            update,
        });
    }

    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_icon_image()?)
        .tooltip("WorkFort")
        .menu(&menu)
        // macOS / Windows: left click toggles the window, right click opens the menu.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_TOGGLE => toggle_main(app),
            MENU_SETTINGS => open_settings(app),
            MENU_DEVICE_TOGGLE => toggle_device_bridge(app),
            MENU_UPDATE => open_about(app),
            MENU_QUIT => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);
    builder.build(app)
}

/// Updates the status line and the Show / Hide label.
fn refresh_menu<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    let forts = app
        .try_state::<crate::proxy::AppState>()
        .map(|s| s.tokens.all().into_iter().map(|(name, _)| name).collect())
        .unwrap_or_default();
    let visible = app
        .get_webview_window(MAIN_WINDOW)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    // Clone out of the lock: `set_text` waits for the main thread, which may
    // itself be waiting for this lock in a menu or window event.
    let items = state
        .items
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let bridge = app
        .try_state::<crate::device_bridge::DeviceBridge>()
        .map(|b| b.status());
    if let Some(items) = items {
        let _ = items.status.set_text(status_summary(forts));
        let _ = items.toggle.set_text(toggle_label(visible));
        if let Some(bridge) = bridge {
            let _ = items
                .device_status
                .set_text(crate::device_bridge::tray_summary(&bridge));
            let _ = items
                .device_toggle
                .set_text(device_toggle_label(bridge.enabled));
        }
    }
}

/// Refreshes the tray menu (e.g. after a device bridge status change).
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    refresh_menu(app);
}

/// The tray's device bridge kill-switch.
fn toggle_device_bridge<R: Runtime>(app: &AppHandle<R>) {
    if let Some(bridge) = app.try_state::<crate::device_bridge::DeviceBridge>() {
        let enabled = !bridge.status().enabled;
        if let Err(e) = bridge.set_enabled(enabled) {
            log::warn!("cannot save the device bridge setting: {e}");
        }
    }
    refresh_menu(app);
}

/// Unminimizes, shows and focuses the main window.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    refresh_menu(app);
}

/// Hides the main window to the tray.
pub fn hide_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    refresh_menu(app);
}

fn toggle_main<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let action = toggle_action(
        window.is_visible().unwrap_or(false),
        window.is_minimized().unwrap_or(false),
        window.is_focused().unwrap_or(false),
    );
    match action {
        ToggleAction::Show => show_main(app),
        ToggleAction::Hide => hide_main(app),
    }
}

fn open_settings<R: Runtime>(app: &AppHandle<R>) {
    show_main(app);
    if let Err(e) = app.emit(OPEN_SETTINGS_EVENT, ()) {
        log::warn!("failed to emit {OPEN_SETTINGS_EVENT}: {e}");
    }
}

/// Shows WorkFort on Settings > About (the tray's update item).
fn open_about<R: Runtime>(app: &AppHandle<R>) {
    show_main(app);
    if let Err(e) = app.emit(OPEN_SETTINGS_EVENT, "about") {
        log::warn!("failed to emit {OPEN_SETTINGS_EVENT}: {e}");
    }
}

/// Shows "Update available (`version`)…" in the tray menu, or removes it
/// (`None`). Called by `app_update.rs` whenever the update state changes.
pub fn set_update_entry<R: Runtime>(app: &AppHandle<R>, version: Option<&str>) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    // Clone out of the lock (see `refresh_menu`).
    let items = state
        .items
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(items) = items else {
        return;
    };
    let shown = items.menu.get(MENU_UPDATE).is_some();
    match version {
        Some(version) => {
            let _ = items.update.set_text(update_label(version));
            if !shown {
                if let Err(e) = items.menu.insert(&items.update, UPDATE_POSITION) {
                    log::warn!("tray update item: {e}");
                }
            }
        }
        None if shown => {
            if let Err(e) = items.menu.remove(&items.update) {
                log::warn!("tray update item: {e}");
            }
        }
        None => {}
    }
}

/// Quits WorkFort through the event loop (stops the sign-in listener; the
/// `RunEvent::Exit` handler applies the Local WorkFort quit policy).
pub fn quit<R: Runtime>(app: &AppHandle<R>) {
    crate::loopback::cancel();
    app.exit(0);
}

/// `systemctl --user stop workfort` and session logout send SIGTERM, which
/// would otherwise end the process without the exit cleanup.
#[cfg(unix)]
fn exit_on_sigterm(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                if term.recv().await.is_some() {
                    log::info!("SIGTERM: quitting");
                    quit(&app);
                }
            }
            Err(e) => log::warn!("cannot handle SIGTERM: {e}"),
        }
    });
}

/// A second launch (desktop entry, `workfort` in a terminal) shows the running
/// instance; a second `--background` start leaves it as it is.
pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, args: Vec<String>) {
    if !launched_in_background(&args) {
        show_main(app);
    }
}

/// Handles a close request on the main window: hide to the tray or quit.
pub fn on_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let app = window.app_handle();
    let action = app
        .try_state::<TrayState>()
        .map(|s| s.close_action())
        .unwrap_or(CloseAction::Quit);
    match action {
        CloseAction::Hide => {
            api.prevent_close();
            hide_main(app);
        }
        CloseAction::Quit => quit(app),
    }
}

// ── Settings commands ───────────────────────────────────────────────

/// Settings > General's view of the tray preferences.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DesktopPrefsView {
    pub close_to_tray: bool,
    /// Started with `--background` (e.g. by `workfort.service`): closing hides
    /// to the tray whatever `close_to_tray` says.
    pub background: bool,
    /// The tray icon exists; without one closing always quits.
    pub tray: bool,
}

#[tauri::command]
pub fn desktop_prefs_get(state: State<'_, TrayState>) -> DesktopPrefsView {
    DesktopPrefsView {
        close_to_tray: state.close_to_tray.load(Ordering::Relaxed),
        background: state.background,
        tray: state.tray_ready.load(Ordering::Relaxed),
    }
}

#[tauri::command]
pub fn desktop_prefs_set(close_to_tray: bool, state: State<'_, TrayState>) -> Result<(), String> {
    write_prefs(&state.config_dir, &DesktopPrefs { close_to_tray })?;
    state.close_to_tray.store(close_to_tray, Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_flags_are_recognised() {
        assert!(launched_in_background(["workfort", "--background"]));
        assert!(launched_in_background(["workfort", "--minimized"]));
        assert!(!launched_in_background(["workfort"]));
        assert!(!launched_in_background([
            "workfort",
            "--background=no",
            "background"
        ]));
        assert!(!launched_in_background(Vec::<String>::new()));
    }

    #[test]
    fn closing_hides_only_with_a_tray_and_a_reason() {
        use CloseAction::*;
        assert_eq!(close_action(false, false, true), Quit);
        assert_eq!(close_action(true, false, true), Hide);
        assert_eq!(close_action(false, true, true), Hide);
        assert_eq!(close_action(true, true, true), Hide);
        // No tray icon: hiding would leave no way back.
        assert_eq!(close_action(true, true, false), Quit);
        assert_eq!(close_action(true, false, false), Quit);
    }

    #[test]
    fn toggle_hides_only_a_window_in_use() {
        use ToggleAction::*;
        assert_eq!(toggle_action(true, false, true), Hide);
        assert_eq!(toggle_action(true, false, false), Show);
        assert_eq!(toggle_action(true, true, true), Show);
        assert_eq!(toggle_action(false, false, false), Show);
    }

    #[test]
    fn toggle_label_follows_visibility() {
        assert_eq!(toggle_label(true), "Hide WorkFort");
        assert_eq!(toggle_label(false), "Show WorkFort");
    }

    #[test]
    fn update_label_names_the_version() {
        assert_eq!(update_label("v0.46.0"), "Update available (v0.46.0)…");
    }

    #[test]
    fn status_summary_names_one_fort_and_counts_many() {
        assert_eq!(status_summary(vec![]), "Not signed in to a fort");
        assert_eq!(
            status_summary(vec!["home".into()]),
            "Fort: home · signed in"
        );
        assert_eq!(
            status_summary(vec!["home".into(), "home".into()]),
            "Fort: home · signed in"
        );
        assert_eq!(
            status_summary(vec!["work".into(), "home".into()]),
            "Forts: 2 signed in"
        );
    }

    #[test]
    fn prefs_default_round_trip_and_tolerate_bad_files() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_prefs(dir.path()), DesktopPrefs::default());
        assert!(!read_prefs(dir.path()).close_to_tray);

        let nested = dir.path().join("config");
        write_prefs(
            &nested,
            &DesktopPrefs {
                close_to_tray: true,
            },
        )
        .unwrap();
        assert!(read_prefs(&nested).close_to_tray);
        assert!(!nested.join("desktop-prefs.json.tmp").exists());

        std::fs::write(nested.join(PREFS_FILE), b"not json").unwrap();
        assert_eq!(read_prefs(&nested), DesktopPrefs::default());
        std::fs::write(nested.join(PREFS_FILE), b"{}").unwrap();
        assert_eq!(read_prefs(&nested), DesktopPrefs::default());
    }

    #[test]
    fn tray_icons_are_square_pngs() {
        for bytes in [
            include_bytes!("../icons/tray/tray-64.png").as_slice(),
            include_bytes!("../icons/tray/tray-template-64.png").as_slice(),
        ] {
            let image = Image::from_bytes(bytes).unwrap();
            assert_eq!((image.width(), image.height()), (64, 64));
            assert!(
                image.rgba().chunks(4).any(|px| px[3] == 0),
                "transparent corners"
            );
            assert!(
                image.rgba().chunks(4).any(|px| px[3] == 255),
                "opaque glyph"
            );
        }
    }

    #[test]
    fn tray_state_starts_hidden_only_in_background_with_a_tray() {
        let dir = tempfile::tempdir().unwrap();
        let state = TrayState::new(dir.path().to_path_buf(), true);
        assert!(!state.start_hidden());
        assert_eq!(state.close_action(), CloseAction::Quit);
        state.tray_ready.store(true, Ordering::Relaxed);
        assert!(state.start_hidden());
        assert_eq!(state.close_action(), CloseAction::Hide);

        let state = TrayState::new(dir.path().to_path_buf(), false);
        state.tray_ready.store(true, Ordering::Relaxed);
        assert!(!state.start_hidden());
        assert_eq!(state.close_action(), CloseAction::Quit);
        write_prefs(
            dir.path(),
            &DesktopPrefs {
                close_to_tray: true,
            },
        )
        .unwrap();
        let state = TrayState::new(dir.path().to_path_buf(), false);
        state.tray_ready.store(true, Ordering::Relaxed);
        assert_eq!(state.close_action(), CloseAction::Hide);
    }
}
