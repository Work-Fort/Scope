//! Top-bar / system tray icon and background mode (#scope#1349).
//!
//! - The tray icon (StatusNotifierItem through libayatana-appindicator on
//!   Linux, e.g. Omarchy's Waybar; the menu bar on macOS; the notification area
//!   on Windows) carries a menu: Show / Hide WorkFort, a fort status summary,
//!   Open Settings…, Reload window (works while the page takes no clicks) and
//!   Quit WorkFort. When a newer Scope release is out
//!   (`app_update.rs`), an "Update available (vX.Y.Z)…" item opens
//!   Settings > About; it is left out while WorkFort is up to date. "Restart
//!   WorkFort (updated)" is there while a replaced binary waits on disk
//!   (`binary_update.rs`).
//! - Clicking the icon toggles the main window on macOS and Windows. Linux
//!   StatusNotifierItem hosts open the menu on click instead (appindicator
//!   reports no clicks), so the menu's first item toggles the window there.
//! - `--background` (alias `--minimized`) starts with the window hidden in the
//!   tray, as `workfort.service` and autostart entries do.
//! - Closing the window hides it to the tray when the user turned on
//!   "Keep running in the tray" (Settings > General) or the app was started
//!   with `--background`; otherwise closing quits, as before. Without a tray
//!   icon closing always quits, so the window is never unreachable.
//! - The menu also shows the device bridge (`device_bridge`) with a one-click
//!   kill-switch: each attached phone has a submenu that says who has it and
//!   lends it, extends the loan or takes it back. Lending needs a search, so it
//!   opens in the window.
//! - Quit (tray menu) and SIGTERM (`systemctl --user stop`, session logout)
//!   exit through the event loop, so the `RunEvent::Exit` cleanup runs.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "workfort";

/// Launch flags that start WorkFort hidden in the tray.
pub const BACKGROUND_FLAGS: [&str; 2] = ["--background", "--minimized"];

/// Emitted to the webview when the tray's "Open Settings…" is chosen.
/// Its payload names the Settings tab (`"about"`); no payload means General.
pub const OPEN_SETTINGS_EVENT: &str = "workfort://open-settings";

/// Emitted to the webview for a phone picked in the tray menu
/// ([`PhoneRequest`]).
pub const PHONE_REQUEST_EVENT: &str = "workfort://device-bridge-request";

/// The loan durations of Settings > General in minutes, each with the tray
/// item that adds it (`DURATIONS` in `web/shell/src/lib/lending.ts`).
const LOAN_DURATIONS: [(u32, &str); 5] = [
    (30, "Extend by 30 Minutes"),
    (60, "Extend by 1 Hour"),
    (240, "Extend by 4 Hours"),
    (1440, "Extend by 1 Day"),
    (10080, "Extend by 7 Days"),
];

/// The default loan duration until the user picks another: 1 day.
const DEFAULT_LOAN_MINUTES: u32 = 1440;

/// How often the tray menu's status line and Show / Hide label are refreshed.
const STATUS_INTERVAL: Duration = Duration::from_secs(10);

const PREFS_FILE: &str = "desktop-prefs.json";

const MENU_TOGGLE: &str = "tray-toggle";
const MENU_STATUS: &str = "tray-status";
const MENU_SETTINGS: &str = "tray-settings";
const MENU_RELOAD: &str = "tray-reload";
const MENU_DEVICE_STATUS: &str = "tray-device-status";
const MENU_DEVICE_TOGGLE: &str = "tray-device-toggle";
const MENU_UPDATE: &str = "tray-update";
const MENU_RESTART: &str = "tray-restart";
#[cfg(target_os = "linux")]
const MENU_SUDO: &str = "tray-sudo";
/// Prefix of the items in a phone's submenu: `tray-phone:<action>:<local id>`.
const MENU_PHONE: &str = "tray-phone:";
/// The phones follow the window toggle, its separator and the fort status.
const PHONES_POSITION: usize = 3;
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DesktopPrefs {
    /// Closing the window hides it to the tray (notifications keep arriving)
    /// instead of quitting. Off by default: closing quits.
    pub close_to_tray: bool,
    /// What the tray's quick extend adds to a phone's loan. A copy of the
    /// synced shell preference, which the window keeps up to date.
    pub loan_minutes: u32,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: false,
            loan_minutes: DEFAULT_LOAN_MINUTES,
        }
    }
}

/// The tray item that adds `minutes`; `None` when it isn't one of the choices.
fn extend_label(minutes: u32) -> Option<&'static str> {
    LOAN_DURATIONS
        .iter()
        .find(|(m, _)| *m == minutes)
        .map(|(_, label)| *label)
}

fn prefs_path(dir: &Path) -> PathBuf {
    dir.join(PREFS_FILE)
}

/// Reads the preferences; a missing or unreadable file gives the defaults.
pub fn read_prefs(dir: &Path) -> DesktopPrefs {
    match std::fs::read(prefs_path(dir)) {
        Ok(bytes) => {
            let mut prefs: DesktopPrefs = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                log::warn!("ignoring invalid {PREFS_FILE}: {e}");
                DesktopPrefs::default()
            });
            if extend_label(prefs.loan_minutes).is_none() {
                prefs.loan_minutes = DEFAULT_LOAN_MINUTES;
            }
            prefs
        }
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

// ── Phones ──────────────────────────────────────────────────────────

/// What an item in a phone's submenu does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhoneAction {
    TakeBack,
    ExtendDefault,
    Extend,
    Lend,
}

impl PhoneAction {
    const ALL: [Self; 4] = [
        Self::TakeBack,
        Self::ExtendDefault,
        Self::Extend,
        Self::Lend,
    ];

    fn key(self) -> &'static str {
        match self {
            Self::TakeBack => "take-back",
            Self::ExtendDefault => "extend-default",
            Self::Extend => "extend",
            Self::Lend => "lend",
        }
    }

    /// `extend_by`: the label of the quick extend.
    fn label(self, extend_by: &'static str) -> &'static str {
        match self {
            Self::TakeBack => "Take Back",
            Self::ExtendDefault => extend_by,
            Self::Extend => "Extend…",
            Self::Lend => "Lend to…",
        }
    }
}

/// The menu item ID of `action` on a phone.
fn phone_item_id(action: PhoneAction, local_id: &str) -> String {
    format!("{MENU_PHONE}{}:{local_id}", action.key())
}

/// The action and phone of a menu item ID (a local ID may contain `:`).
fn parse_phone_item(id: &str) -> Option<(PhoneAction, &str)> {
    let (key, local_id) = id.strip_prefix(MENU_PHONE)?.split_once(':')?;
    let action = PhoneAction::ALL.into_iter().find(|a| a.key() == key)?;
    Some((action, local_id))
}

/// One phone's submenu.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PhoneMenu {
    local_id: String,
    label: String,
    /// Shown above the actions, e.g. that another program holds the phone.
    note: Option<String>,
    actions: Vec<PhoneAction>,
    /// The label of the quick extend.
    extend_by: &'static str,
}

/// The phones' submenus for a bridge status; the quick extend adds
/// `loan_minutes`, and `end` writes the end of a loan.
fn phone_menus(
    status: &crate::device_bridge::DeviceBridgeStatus,
    loan_minutes: u32,
    end: impl Fn(chrono::DateTime<chrono::Utc>) -> String,
) -> Vec<PhoneMenu> {
    if !status.enabled {
        return Vec::new();
    }
    let extend_by = extend_label(loan_minutes).unwrap_or("Extend");
    status
        .devices
        .iter()
        .map(|d| {
            let until = d.lease.as_ref().and_then(|l| l.ends_at()).map(&end);
            PhoneMenu {
                local_id: d.local_id.clone(),
                label: crate::device_bridge::tray_phone_label(d, until.as_deref()),
                note: d.last_error.clone(),
                actions: match (&d.device_id, &d.lease) {
                    (Some(_), Some(_)) => vec![
                        PhoneAction::TakeBack,
                        PhoneAction::ExtendDefault,
                        PhoneAction::Extend,
                    ],
                    (Some(_), None) => vec![PhoneAction::Lend],
                    // Nexus doesn't have the phone (yet).
                    (None, _) => Vec::new(),
                },
                extend_by,
            }
        })
        .collect()
}

/// Payload of [`PHONE_REQUEST_EVENT`].
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum PhoneRequest {
    /// Open the Lend dialog.
    Lend { local_id: String },
    /// Open the Extend dialog.
    Extend { local_id: String },
    /// A tray action failed: say why.
    Failed { message: String },
}

// ── Runtime state ───────────────────────────────────────────────────

/// Tray and close-to-tray state shared by the window events, the tray menu and
/// the Settings commands.
pub struct TrayState {
    config_dir: PathBuf,
    background: bool,
    /// Show the window of a background start (`binary_update::SHOW_FLAG`).
    show: bool,
    prefs: Mutex<DesktopPrefs>,
    tray_ready: AtomicBool,
    items: Mutex<Option<MenuItems>>,
    /// The phones' submenus in the menu, and what they show.
    phones: Mutex<(Vec<PhoneMenu>, Vec<Submenu<tauri::Wry>>)>,
    /// The system clock is a 12-hour one.
    twelve_hour: AtomicBool,
}

#[derive(Clone)]
struct MenuItems {
    menu: Menu<tauri::Wry>,
    toggle: MenuItem<tauri::Wry>,
    status: MenuItem<tauri::Wry>,
    device_status: MenuItem<tauri::Wry>,
    device_toggle: MenuItem<tauri::Wry>,
    update: MenuItem<tauri::Wry>,
    restart: MenuItem<tauri::Wry>,
    #[cfg(target_os = "linux")]
    sudo: MenuItem<tauri::Wry>,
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
            show: false,
            prefs: Mutex::new(prefs),
            tray_ready: AtomicBool::new(false),
            items: Mutex::new(None),
            phones: Mutex::default(),
            twelve_hour: AtomicBool::new(false),
        }
    }

    /// Shows the window although this is a background start.
    pub fn with_window(mut self, show: bool) -> Self {
        self.show = show;
        self
    }

    /// Whether the main window starts hidden in the tray.
    pub fn start_hidden(&self) -> bool {
        self.background && !self.show && self.tray_ready.load(Ordering::Relaxed)
    }

    fn prefs(&self) -> DesktopPrefs {
        *self.prefs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Changes the preferences and saves them; a failed save changes nothing.
    fn change_prefs(&self, change: impl FnOnce(&mut DesktopPrefs)) -> Result<(), String> {
        let mut prefs = self.prefs.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = *prefs;
        change(&mut next);
        if next != *prefs {
            write_prefs(&self.config_dir, &next)?;
            *prefs = next;
        }
        Ok(())
    }

    pub fn close_action(&self) -> CloseAction {
        close_action(
            self.prefs().close_to_tray,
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
        if let Some(state) = app.try_state::<TrayState>() {
            let cycle = crate::hour_cycle::get_system_hour_cycle().await;
            state
                .twelve_hour
                .store(cycle.as_deref() == Some("h12"), Ordering::Relaxed);
        }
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
    let reload = MenuItem::with_id(app, MENU_RELOAD, "Reload window", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Quit WorkFort", true, None::<&str>)?;
    // Inserted by `set_update_entry` while an update is available.
    let update = MenuItem::with_id(app, MENU_UPDATE, update_label(""), true, None::<&str>)?;
    // Inserted by `set_restart_entry` while a replaced binary waits on disk.
    let restart = MenuItem::with_id(
        app,
        MENU_RESTART,
        "Restart WorkFort (updated)",
        true,
        None::<&str>,
    )?;
    // Inserted by `set_sudo_entry` while there is something to look at.
    #[cfg(target_os = "linux")]
    let sudo = MenuItem::with_id(app, MENU_SUDO, sudo_label(0), true, None::<&str>)?;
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
            &reload,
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
            restart,
            #[cfg(target_os = "linux")]
            sudo,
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
            MENU_RELOAD => reload_main(app),
            MENU_DEVICE_TOGGLE => toggle_device_bridge(app),
            MENU_UPDATE => open_about(app),
            MENU_RESTART => restart_updated(app),
            #[cfg(target_os = "linux")]
            MENU_SUDO => crate::sudo_approval::window::open_list(app),
            MENU_QUIT => quit(app),
            id => {
                if let Some((action, local_id)) = parse_phone_item(id) {
                    on_phone_action(app, action, local_id);
                }
            }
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
    let visible = main_visible(app);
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
            // On the main thread, so that two changes never mix.
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || sync_phones(&handle));
            let _ = items
                .device_toggle
                .set_text(device_toggle_label(bridge.enabled));
        }
    }
}

/// Makes the phones' submenus match the bridge; the plain device line shows
/// only while there are none. Main thread only.
fn sync_phones<R: Runtime>(app: &AppHandle<R>) {
    let (Some(state), Some(bridge)) = (
        app.try_state::<TrayState>(),
        app.try_state::<crate::device_bridge::DeviceBridge>(),
    ) else {
        return;
    };
    let items = state
        .items
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(items) = items else {
        return;
    };
    let twelve_hour = state.twelve_hour.load(Ordering::Relaxed);
    let now = chrono::Local::now();
    let wanted = phone_menus(&bridge.status(), state.prefs().loan_minutes, |end| {
        crate::device_bridge::end_text(&end.with_timezone(&chrono::Local), &now, twelve_hour)
    });
    let mut phones = state.phones.lock().unwrap_or_else(|e| e.into_inner());
    if phones.0 == wanted {
        return;
    }
    if let Err(e) = rebuild_phones(&items, &wanted, &mut phones.1) {
        log::warn!("tray phones: {e}");
    }
    phones.0 = wanted;
}

fn rebuild_phones(
    items: &MenuItems,
    wanted: &[PhoneMenu],
    shown: &mut Vec<Submenu<tauri::Wry>>,
) -> tauri::Result<()> {
    let app = items.menu.app_handle();
    for old in shown.drain(..) {
        items.menu.remove(&old)?;
    }
    let line_shown = items.menu.get(MENU_DEVICE_STATUS).is_some();
    if wanted.is_empty() {
        if !line_shown {
            items.menu.insert(&items.device_status, PHONES_POSITION)?;
        }
        return Ok(());
    }
    if line_shown {
        items.menu.remove(&items.device_status)?;
    }
    for (i, phone) in wanted.iter().enumerate() {
        let submenu = Submenu::new(app, &phone.label, true)?;
        if let Some(note) = &phone.note {
            submenu.append(&MenuItem::new(app, note, false, None::<&str>)?)?;
        }
        for action in &phone.actions {
            submenu.append(&MenuItem::with_id(
                app,
                phone_item_id(*action, &phone.local_id),
                action.label(phone.extend_by),
                true,
                None::<&str>,
            )?)?;
        }
        if phone.note.is_none() && phone.actions.is_empty() {
            submenu.append(&MenuItem::new(
                app,
                "Not connected to the fort",
                false,
                None::<&str>,
            )?)?;
        }
        items.menu.insert(&submenu, PHONES_POSITION + i)?;
        shown.push(submenu);
    }
    Ok(())
}

/// Runs an item of a phone's submenu. Lend to… and Extend… continue in the
/// window; the others work here, also while the window is hidden.
fn on_phone_action<R: Runtime>(app: &AppHandle<R>, action: PhoneAction, local_id: &str) {
    use crate::device_bridge::lending;
    let local_id = local_id.to_string();
    let request = match action {
        PhoneAction::Lend => Some(PhoneRequest::Lend {
            local_id: local_id.clone(),
        }),
        PhoneAction::Extend => Some(PhoneRequest::Extend {
            local_id: local_id.clone(),
        }),
        PhoneAction::TakeBack | PhoneAction::ExtendDefault => None,
    };
    if let Some(request) = request {
        ask_window(app, request);
        return;
    }
    // Read now: the phone may have changed since the menu was drawn.
    let device = app
        .try_state::<crate::device_bridge::DeviceBridge>()
        .and_then(|b| {
            b.status()
                .devices
                .into_iter()
                .find(|d| d.local_id == local_id)
        });
    let (Some(device), Some(state)) = (device, app.try_state::<crate::proxy::AppState>()) else {
        return;
    };
    let (Some(device_id), Some(lease)) = (device.device_id, device.lease) else {
        return;
    };
    let state = state.inner().clone();
    let loan_minutes = app
        .try_state::<TrayState>()
        .map_or(DEFAULT_LOAN_MINUTES, |t| t.prefs().loan_minutes);
    let extend_by = Duration::from_secs(u64::from(loan_minutes) * 60);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (what, result) = match action {
            PhoneAction::TakeBack => ("take back", lending::take_back(&state, &device_id).await),
            _ => (
                "extend the loan of",
                lending::extend(&state, &device_id, &lease, extend_by).await,
            ),
        };
        if let Err(e) = result {
            let message = format!("Could not {what} {}. {e}", device.label);
            ask_window(&app, PhoneRequest::Failed { message });
        }
    });
}

/// Shows the window and hands it a phone request.
fn ask_window<R: Runtime>(app: &AppHandle<R>, request: PhoneRequest) {
    show_main(app);
    if let Err(e) = app.emit(PHONE_REQUEST_EVENT, request) {
        log::warn!("failed to emit {PHONE_REQUEST_EVENT}: {e}");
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

/// Whether the main window is on screen or minimized, not hidden in the tray.
pub fn main_visible<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(MAIN_WINDOW)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

/// Unminimizes, shows and focuses the main window.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    refresh_menu(app);
    crate::binary_update::check(app);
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

/// Reloads the main window's page, without the page's help. On Linux in a new
/// web process, because the old one may hang.
fn reload_main<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    log::info!("reloading the WorkFort window from the tray");
    #[cfg(target_os = "linux")]
    let result = window.with_webview(|wv| crate::webkit_crash::reload(&wv.inner()));
    #[cfg(not(target_os = "linux"))]
    let result = window.reload();
    if let Err(e) = result {
        log::warn!("cannot reload the WorkFort window: {e}");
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
    if let Some(version) = version {
        let _ = items.update.set_text(update_label(version));
    }
    show_above_settings(&items, &items.update, version.is_some());
}

/// Shows "Restart WorkFort (updated)" in the tray menu, or removes it. Called
/// by `binary_update.rs` when the binary on disk changes.
pub fn set_restart_entry<R: Runtime>(app: &AppHandle<R>, show: bool) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    // Clone out of the lock (see `refresh_menu`).
    let items = state
        .items
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(items) = items {
        show_above_settings(&items, &items.restart, show);
    }
}

fn restart_updated<R: Runtime>(app: &AppHandle<R>) {
    if let Err(e) = crate::binary_update::restart(app) {
        log::warn!("tray restart: {e}");
        // The file is gone again: takes the item away.
        crate::binary_update::check(app);
    }
}

/// Adds `item` to the menu right above "Open Settings…", wherever the phones
/// put that, or removes it.
fn show_above_settings(items: &MenuItems, item: &MenuItem<tauri::Wry>, show: bool) {
    let changed = match (items.menu.get(item.id()).is_some(), show) {
        (false, true) => {
            let position = items
                .menu
                .items()
                .ok()
                .and_then(|all| all.iter().position(|i| i.id() == MENU_SETTINGS))
                .unwrap_or(0);
            items.menu.insert(item, position)
        }
        (true, false) => items.menu.remove(item),
        _ => Ok(()),
    };
    if let Err(e) = changed {
        log::warn!("tray item {}: {e}", item.id().as_ref());
    }
}

/// Label of the tray's item for `sudo` requests (`sudo_approval`).
#[cfg(target_os = "linux")]
pub fn sudo_label(open: usize) -> String {
    match open {
        // Only a note about an agent that wasn't told.
        0 => "Sudo Requests…".into(),
        n => format!("Sudo Requests ({n})…"),
    }
}

/// Shows "Sudo Requests (n)…" in the tray menu while there are any.
#[cfg(target_os = "linux")]
pub fn set_sudo_entry<R: Runtime>(app: &AppHandle<R>, summary: crate::sudo_approval::Summary) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    // Clone out of the lock (see `refresh_menu`).
    let items = state
        .items
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(items) = items {
        let _ = items.sudo.set_text(sudo_label(summary.open));
        show_above_settings(&items, &items.sudo, summary.open + summary.notices > 0);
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
        close_to_tray: state.prefs().close_to_tray,
        background: state.background,
        tray: state.tray_ready.load(Ordering::Relaxed),
    }
}

#[tauri::command]
pub fn desktop_prefs_set(close_to_tray: bool, state: State<'_, TrayState>) -> Result<(), String> {
    state.change_prefs(|p| p.close_to_tray = close_to_tray)
}

/// Hands the tray's quick extend the default loan duration of Settings > General.
#[tauri::command]
pub fn set_default_loan_minutes(
    minutes: u32,
    app: AppHandle,
    state: State<'_, TrayState>,
) -> Result<(), String> {
    if extend_label(minutes).is_none() {
        return Err(format!("{minutes} minutes is not a loan duration"));
    }
    state.change_prefs(|p| p.loan_minutes = minutes)?;
    refresh_menu(&app);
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

    fn phone(device_id: Option<&str>, lease: bool) -> crate::device_bridge::DeviceStatus {
        crate::device_bridge::DeviceStatus {
            local_id: "usb:A".into(),
            kind: "adb".into(),
            serial: "A".into(),
            label: "Pixel 5".into(),
            device_id: device_id.map(str::to_string),
            lease: lease.then(|| crate::device_bridge::Lease {
                lease_id: "l".into(),
                lessee: "scope-lead".into(),
                vm_id: Some("vm_1".into()),
                job_id: None,
                leased_at: None,
                expires_at: Some("2026-12-24T14:30:00Z".into()),
                lent_by: Some("kazw".into()),
            }),
            streaming: false,
            last_error: None,
            busy: false,
        }
    }

    #[test]
    fn each_phone_gets_the_actions_that_fit_its_loan() {
        use PhoneAction::*;
        let mut status = crate::device_bridge::DeviceBridgeStatus {
            enabled: true,
            connection: crate::device_bridge::ConnectionState::Connected,
            error: None,
            devices: vec![
                phone(Some("rdev_1"), true),
                phone(Some("rdev_2"), false),
                phone(None, false),
            ],
            local_listen: None,
        };
        status.devices[1].last_error = Some("busy".into());
        let end = |t: chrono::DateTime<chrono::Utc>| t.format("%H:%M").to_string();
        let menus = phone_menus(&status, 1440, end);
        assert_eq!(menus[0].label, "Pixel 5: lent to scope-lead until 14:30");
        assert_eq!(menus[0].actions, [TakeBack, ExtendDefault, Extend]);
        assert_eq!(ExtendDefault.label(menus[0].extend_by), "Extend by 1 Day");
        // Another default changes the menu, so that it is drawn again.
        let shorter = phone_menus(&status, 30, end);
        assert_eq!(
            ExtendDefault.label(shorter[0].extend_by),
            "Extend by 30 Minutes"
        );
        assert_ne!(shorter, menus);
        assert_eq!(menus[1].label, "Pixel 5: not lent");
        assert_eq!(menus[1].note.as_deref(), Some("busy"));
        assert_eq!(menus[1].actions, [Lend]);
        assert_eq!(menus[2].label, "Pixel 5: not shared");
        assert!(menus[2].actions.is_empty());
        status.enabled = false;
        assert!(phone_menus(&status, 1440, end).is_empty());
    }

    #[test]
    fn phone_item_ids_round_trip() {
        for action in PhoneAction::ALL {
            let id = phone_item_id(action, "usb:A:1");
            assert_eq!(parse_phone_item(&id), Some((action, "usb:A:1")));
        }
        assert_eq!(parse_phone_item(MENU_DEVICE_TOGGLE), None);
        assert_eq!(parse_phone_item("tray-phone:sell:usb:A"), None);
    }

    #[test]
    fn phone_requests_name_the_action() {
        assert_eq!(
            serde_json::to_value(PhoneRequest::Lend {
                local_id: "usb:A".into()
            })
            .unwrap(),
            serde_json::json!({"action": "lend", "local_id": "usb:A"})
        );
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
                ..Default::default()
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
    fn the_loan_duration_is_a_day_until_set_and_kept_with_the_other_preferences() {
        let dir = tempfile::tempdir().unwrap();
        // A file from before the setting existed.
        std::fs::write(dir.path().join(PREFS_FILE), br#"{"close_to_tray":true}"#).unwrap();
        let state = TrayState::new(dir.path().to_path_buf(), false);
        assert_eq!(state.prefs().loan_minutes, 1440);
        state.change_prefs(|p| p.loan_minutes = 240).unwrap();
        state.change_prefs(|p| p.close_to_tray = false).unwrap();
        let saved = DesktopPrefs {
            close_to_tray: false,
            loan_minutes: 240,
        };
        assert_eq!(state.prefs(), saved);
        assert_eq!(read_prefs(dir.path()), saved);

        // Not one of the choices.
        std::fs::write(
            dir.path().join(PREFS_FILE),
            br#"{"close_to_tray":true,"loan_minutes":7}"#,
        )
        .unwrap();
        let prefs = read_prefs(dir.path());
        assert!(prefs.close_to_tray);
        assert_eq!(prefs.loan_minutes, 1440);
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
        assert!(!state.with_window(true).start_hidden());

        let state = TrayState::new(dir.path().to_path_buf(), false);
        state.tray_ready.store(true, Ordering::Relaxed);
        assert!(!state.start_hidden());
        assert_eq!(state.close_action(), CloseAction::Quit);
        write_prefs(
            dir.path(),
            &DesktopPrefs {
                close_to_tray: true,
                ..Default::default()
            },
        )
        .unwrap();
        let state = TrayState::new(dir.path().to_path_buf(), false);
        state.tray_ready.store(true, Ordering::Relaxed);
        assert_eq!(state.close_action(), CloseAction::Hide);
    }
}
