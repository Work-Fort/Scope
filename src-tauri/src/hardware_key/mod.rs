// SPDX-License-Identifier: Apache-2.0
//! Hardware-key requests in the app: the shell around `crates/hardware-key`.
//! See `docs/hardware-key.md`.
//!
//! The main window also runs the web interfaces of the fort's services. All it
//! can do is name a request and read one word about its state. The request is
//! fetched, shown and carried out natively: in GTK on Linux ([`dialog_linux`]), in
//! AppKit on macOS and Win32 on Windows (`dialog_macos`, `dialog_windows`, with
//! the steps in `flow`), in `HardwareKeyActivity` on Android (`android`).

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "linux")]
mod dialog_linux;
#[cfg(target_os = "macos")]
mod dialog_macos;
#[cfg(windows)]
mod dialog_windows;
#[cfg(any(target_os = "macos", windows, all(test, desktop)))]
mod flow;

use std::path::Path;
use std::sync::{Arc, OnceLock};

use hardware_key::ceremony::Pinned;
use hardware_key::journal::FileJournal;
use hardware_key::unlock::AgeJson;
use hardware_key::{
    Binding, BindingSource, Ceremony, Error, Outcome, RemoteOutcome, RequestId, Result, SystemClock,
};

static CEREMONY: OnceLock<Arc<Ceremony>> = OnceLock::new();

/// No service hands out hardware-key requests yet: its contract is still to be
/// reviewed (docs/hardware-key.md). Until then every request is refused.
struct NotConnected;

const NOT_CONNECTED: Error = Error::Service("this fort has no hardware-key requests yet");

impl BindingSource for NotConnected {
    fn fetch(&self, _: &RequestId) -> Result<Binding> {
        Err(NOT_CONNECTED)
    }

    fn status(&self, _: &RequestId) -> Result<RemoteOutcome> {
        Err(NOT_CONNECTED)
    }

    fn deliver(&self, _: &RequestId, _: u64, _: &Outcome) -> Result<()> {
        Err(NOT_CONNECTED)
    }
}

/// `folder` is private to the app. It remembers which requests were carried out.
fn ceremony(folder: &Path) -> Result<Arc<Ceremony>> {
    if let Some(ceremony) = CEREMONY.get() {
        return Ok(ceremony.clone());
    }
    let journal = FileJournal::open(&folder.join("hardware-key"))?;
    let pinned = Pinned {
        formats: vec![Box::new(AgeJson)],
        ..Pinned::default()
    };
    let ceremony = Ceremony::new(NotConnected, journal, SystemClock, pinned);
    Ok(CEREMONY.get_or_init(|| Arc::new(ceremony)).clone())
}

#[cfg(desktop)]
pub mod commands {
    use tauri::{AppHandle, Manager};

    use super::*;

    fn of(app: &AppHandle) -> Result<Arc<Ceremony>> {
        let folder = app.path().app_data_dir().map_err(|_| Error::Storage)?;
        ceremony(&folder)
    }

    /// Shows a request on the native screen. The caller learns only whether the
    /// ID could be one; the rest is in the status.
    #[tauri::command]
    pub async fn hardware_key_open(
        app: AppHandle,
        request_id: String,
    ) -> std::result::Result<(), &'static str> {
        let id = RequestId::parse(&request_id).map_err(|e| e.code())?;
        let ceremony = of(&app).map_err(|e| e.code())?;
        show(&app, ceremony, id).map_err(|e| e.code())
    }

    /// One word: see `hardware_key::Status::code`.
    #[tauri::command]
    pub async fn hardware_key_status(
        app: AppHandle,
        request_id: String,
    ) -> std::result::Result<&'static str, &'static str> {
        let id = RequestId::parse(&request_id).map_err(|e| e.code())?;
        Ok(of(&app).map_err(|e| e.code())?.status(&id).code())
    }

    #[cfg(target_os = "linux")]
    fn show(app: &AppHandle, ceremony: Arc<Ceremony>, id: RequestId) -> Result<()> {
        app.run_on_main_thread(move || dialog_linux::show(ceremony, id))
            .map_err(|_| Error::Unsupported("the native screen"))
    }

    #[cfg(target_os = "macos")]
    fn show(_: &AppHandle, ceremony: Arc<Ceremony>, id: RequestId) -> Result<()> {
        flow::show(dialog_macos::AppKit, ceremony, id)
    }

    #[cfg(windows)]
    fn show(_: &AppHandle, ceremony: Arc<Ceremony>, id: RequestId) -> Result<()> {
        flow::show(dialog_windows::Win32, ceremony, id)
    }

    /// The PIN must not be typed into a web view.
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    fn show(_: &AppHandle, _: Arc<Ceremony>, _: RequestId) -> Result<()> {
        Err(Error::Unsupported("hardware keys on this system"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_runs_until_a_service_is_connected() {
        let folder = tempfile::tempdir().unwrap();
        let ceremony = ceremony(folder.path()).unwrap();
        let id = RequestId::parse("req_1").unwrap();
        assert_eq!(ceremony.status(&id).code(), "none");
        assert_eq!(ceremony.prepare(&id, 0).err(), Some(NOT_CONNECTED));
        assert_eq!(ceremony.status(&id).code(), "service");
    }

    /// The web interfaces reach these two commands and no others, each with
    /// nothing but an ID.
    #[test]
    fn the_web_side_gets_an_id_in_and_a_word_out() {
        let lib = include_str!("../lib.rs");
        let commands: Vec<_> = lib
            .lines()
            .filter_map(|l| l.trim().strip_prefix("hardware_key::commands::"))
            .collect();
        assert_eq!(commands, ["hardware_key_open,", "hardware_key_status,"]);

        let bridge = include_str!(
            "../../gen/android/app/src/main/java/com/workfort/app/WorkFortJsBridge.kt"
        );
        let calls: Vec<_> = bridge
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("fun ") && l.to_lowercase().contains("hardwarekey"))
            .collect();
        assert_eq!(
            calls,
            [
                "fun openHardwareKeyRequest(requestId: String) {",
                "fun getHardwareKeyStatus(requestId: String): String = HardwareKeyNative.statusOf(activity, requestId)",
            ]
        );
    }
}
