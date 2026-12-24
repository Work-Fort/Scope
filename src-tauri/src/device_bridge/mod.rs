//! Scope Device Bridge (#scope#1349, #workfort#1746, #workfort#1757,
//! #workfort#1767).
//!
//! Forwards a USB-attached phone (ADB today; `usbmuxd` later through the same
//! [`DeviceTransport`] trait) to the fort:
//!
//! - **Cluster VMs:** one outbound WebSocket to Nexus
//!   (`/v1/remote-devices/connect`, see [`tunnel`]) registers the attached
//!   devices; Nexus leases them to VMs / jobs and opens byte streams over the
//!   same socket.
//! - **Single-host containers:** an optional loopback / host-gateway TCP
//!   listener ([`tunnel::serve_local_tcp`]) relays the same raw ADB byte
//!   stream, so a container runs `adb connect <host-gateway>:<port>`.
//!
//! The USB side ([`usb_adb`]) is pure Rust (`nusb`): no libusb and no host
//! `adb` install. Settings and the tray menu show the attached devices and
//! their lessee, and carry the kill-switch ([`set_device_bridge_enabled`]):
//! turning the bridge off closes the WebSocket (Nexus revokes every lease) and
//! releases the USB interfaces at once.

pub mod tunnel;
pub mod usb_adb;

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};

/// `kind` of ADB devices on the wire.
pub const ADB_KIND: &str = "adb";

/// Tauri event carrying [`DeviceBridgeStatus`] whenever it changes.
pub const STATUS_EVENT: &str = "workfort://device-bridge-status";

/// Environment variable naming the address of the single-host TCP bridge
/// (e.g. `127.0.0.1:15555`, or the Docker / Podman host gateway such as
/// `172.17.0.1:15555`). Unset: no local listener.
pub const LOCAL_LISTEN_ENV: &str = "WORKFORT_DEVICE_BRIDGE_LISTEN";

const PREFS_FILE: &str = "device-bridge.json";

// ── Transport abstraction ───────────────────────────────────────────

/// A device attached to this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalDevice {
    /// Stable local id (echoed back by Nexus in `registered`).
    pub local_id: String,
    pub kind: String,
    pub serial: String,
    pub label: String,
}

/// Why a device stream ended (`stream_close.reason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseReason {
    Unplugged,
    Error,
    Eof,
    /// The device is in use on the owner's computer, so it can't be opened.
    Busy,
}

/// Inner error of an [`io::ErrorKind::ResourceBusy`] when a program other than
/// this one holds the device. Without it, `ResourceBusy` means one of our own
/// streams does (see [`ExclusiveTransport`]).
#[derive(Debug)]
pub struct HeldByOtherProgram(pub String);

impl std::fmt::Display for HeldByOtherProgram {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HeldByOtherProgram {}

/// Whether a device could not be opened because another program holds it.
pub fn held_by_other_program(e: &io::Error) -> bool {
    e.get_ref()
        .is_some_and(|inner| inner.is::<HeldByOtherProgram>())
}

/// The `stream_close` reason for a device that could not be opened.
pub fn open_close_reason(e: &io::Error) -> CloseReason {
    match e.kind() {
        io::ErrorKind::NotFound => CloseReason::Unplugged,
        io::ErrorKind::ResourceBusy => CloseReason::Busy,
        _ => CloseReason::Error,
    }
}

/// What a device link reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkEvent {
    /// Bytes read from the device.
    Data(Vec<u8>),
    /// The link ended on the device side.
    /// `error` says which transfer failed and why, when one did.
    Closed {
        reason: CloseReason,
        error: Option<String>,
    },
}

/// An open, exclusive byte stream to one device. Dropping it (or its
/// [`LinkWriter`]) closes the link: pending USB reads are aborted and the
/// interface is released.
pub struct DeviceLink {
    events: mpsc::Receiver<LinkEvent>,
    writer: LinkWriter,
}

/// The writing half of a [`DeviceLink`]; dropping it closes the link.
pub struct LinkWriter {
    data: mpsc::Sender<Vec<u8>>,
    _close: oneshot::Sender<()>,
    on_drop: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl DeviceLink {
    pub fn new(
        events: mpsc::Receiver<LinkEvent>,
        data: mpsc::Sender<Vec<u8>>,
        close: oneshot::Sender<()>,
    ) -> Self {
        Self {
            events,
            writer: LinkWriter {
                data,
                _close: close,
                on_drop: None,
            },
        }
    }

    /// Splits the link into its event stream and writer.
    pub fn into_parts(self) -> (mpsc::Receiver<LinkEvent>, LinkWriter) {
        (self.events, self.writer)
    }
}

impl LinkWriter {
    /// Sends bytes to the device; `false` once the link is gone.
    pub async fn send(&self, bytes: Vec<u8>) -> bool {
        self.data.send(bytes).await.is_ok()
    }
}

impl Drop for LinkWriter {
    fn drop(&mut self) {
        if let Some(f) = self.on_drop.take() {
            f();
        }
    }
}

/// Where devices come from: real USB ([`usb_adb::UsbAdbTransport`]) or an
/// in-memory fake in tests.
#[async_trait]
pub trait DeviceTransport: Send + Sync {
    /// The attached devices, sorted by `local_id`.
    async fn list(&self) -> io::Result<Vec<LocalDevice>>;
    /// Claims the device and resets its endpoints for a fresh session.
    async fn open(&self, local_id: &str) -> io::Result<DeviceLink>;
    /// Whether another program holds the device, checked without claiming it;
    /// `None` when this platform can't tell.
    async fn held_by_other(&self, local_id: &str) -> Option<bool>;
}

/// How long after one of our links ended the device may still look claimed
/// (its pending USB reads are cancelled first, for up to 2 s).
const RELEASE_GRACE: Duration = Duration::from_secs(3);

/// Allows one open link per device across the tunnel and the local TCP
/// bridge (`kind: "adb"`: one active stream per device).
pub struct ExclusiveTransport<T> {
    inner: T,
    busy: Arc<Mutex<HashSet<String>>>,
    /// When our last link to a device ended.
    released: Arc<Mutex<HashMap<String, Instant>>>,
}

impl<T> ExclusiveTransport<T> {
    pub fn new(inner: T) -> Self {
        Self {
            inner,
            busy: Arc::default(),
            released: Arc::default(),
        }
    }

    /// Whether we hold the device, or have only just let go of it.
    fn ours(&self, local_id: &str) -> bool {
        self.busy.lock().unwrap().contains(local_id)
            || self
                .released
                .lock()
                .unwrap()
                .get(local_id)
                .is_some_and(|at| at.elapsed() < RELEASE_GRACE)
    }
}

#[async_trait]
impl<T: DeviceTransport> DeviceTransport for ExclusiveTransport<T> {
    async fn list(&self) -> io::Result<Vec<LocalDevice>> {
        self.inner.list().await
    }

    async fn open(&self, local_id: &str) -> io::Result<DeviceLink> {
        if !self.busy.lock().unwrap().insert(local_id.to_string()) {
            return Err(io::Error::new(
                io::ErrorKind::ResourceBusy,
                "device already has an active stream",
            ));
        }
        match self.inner.open(local_id).await {
            Ok(mut link) => {
                let busy = self.busy.clone();
                let released = self.released.clone();
                let id = local_id.to_string();
                link.writer.on_drop = Some(Box::new(move || {
                    // Before `busy`, so that `ours` never misses both.
                    released.lock().unwrap().insert(id.clone(), Instant::now());
                    busy.lock().unwrap().remove(&id);
                }));
                Ok(link)
            }
            Err(e) => {
                self.busy.lock().unwrap().remove(local_id);
                Err(e)
            }
        }
    }

    async fn held_by_other(&self, local_id: &str) -> Option<bool> {
        // A claim of our own looks the same from outside. Checked on both
        // sides, as a link may open or end during the check.
        if self.ours(local_id) {
            return None;
        }
        let held = self.inner.held_by_other(local_id).await;
        if self.ours(local_id) {
            return None;
        }
        held
    }
}

// ── Status ──────────────────────────────────────────────────────────

/// A Nexus lease on a device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub lease_id: String,
    pub lessee: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leased_at: Option<String>,
}

/// One attached device as Settings shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceStatus {
    pub local_id: String,
    pub kind: String,
    pub serial: String,
    pub label: String,
    /// Nexus device id (`rdev_...`) once registered.
    pub device_id: Option<String>,
    pub lease: Option<Lease>,
    /// A stream to the device is open (tunnel or local TCP bridge).
    pub streaming: bool,
    /// Why the device last could not be used, until it answers again, is
    /// unplugged, or the bridge is turned off. Kept by [`BridgeShared`].
    pub last_error: Option<String>,
    /// Another program on this computer holds the device; `last_error` says
    /// so. Kept by [`BridgeShared`].
    pub busy: bool,
}

/// What a device's row and the tray say while another program holds it.
pub const BUSY_TEXT: &str = "Another program is using this phone (for example adb on this computer). Close it to share the phone.";

/// What a device's row says when it can't be opened. On Linux, a refused
/// permission almost always means the udev rules for Android are missing.
pub fn open_error_text(e: &io::Error) -> String {
    if held_by_other_program(e) {
        BUSY_TEXT.to_string()
    } else if cfg!(target_os = "linux") && e.kind() == io::ErrorKind::PermissionDenied {
        "Can't open the phone: permission denied (Android udev rules missing?)".to_string()
    } else {
        format!("Can't open the phone: {e}")
    }
}

/// What a device's row says when its open link broke.
pub fn link_error_text(error: &str) -> String {
    format!("Lost the connection to the phone: {error}")
}

/// State of the Nexus connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    /// The kill-switch is off.
    Disabled,
    /// Not signed in to the fort.
    NoSession,
    /// The fort has no Nexus service.
    NoNexus,
    Connecting,
    Connected,
    /// The last attempt failed; retrying with backoff.
    Offline,
}

/// What `get_device_bridge_status` and [`STATUS_EVENT`] carry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceBridgeStatus {
    pub enabled: bool,
    pub connection: ConnectionState,
    pub error: Option<String>,
    pub devices: Vec<DeviceStatus>,
    /// Address of the single-host TCP bridge, when it listens.
    pub local_listen: Option<String>,
}

impl DeviceBridgeStatus {
    fn new(enabled: bool) -> Self {
        Self {
            enabled,
            connection: if enabled {
                ConnectionState::Connecting
            } else {
                ConnectionState::Disabled
            },
            error: None,
            devices: Vec::new(),
            local_listen: None,
        }
    }
}

/// One device's line in the tray menu and Settings, e.g.
/// `Pixel 5 — leased by scope-dev`. A device another program holds is not
/// called available.
pub fn device_line(d: &DeviceStatus) -> String {
    match &d.lease {
        Some(l) if !l.lessee.is_empty() => format!("{} — leased by {}", d.label, l.lessee),
        Some(_) => format!("{} — leased", d.label),
        None if d.streaming => format!("{} — in use", d.label),
        None if d.device_id.is_some() && !d.busy => format!("{} — available", d.label),
        None => d.label.clone(),
    }
}

/// The tray menu's device bridge status line.
pub fn tray_summary(s: &DeviceBridgeStatus) -> String {
    if !s.enabled {
        return "Device bridge: off".to_string();
    }
    match s.devices.as_slice() {
        [] => "Device bridge: no phone attached".to_string(),
        [one] if one.busy => format!("Device: {}. {BUSY_TEXT}", device_line(one)),
        [one] => format!("Device: {}", device_line(one)),
        many => {
            let leased = many.iter().filter(|d| d.lease.is_some()).count();
            let mut line = format!("Devices: {} attached, {leased} leased", many.len());
            // The menu has one line for all of them, so name the busy ones.
            let busy: Vec<&str> = many
                .iter()
                .filter(|d| d.busy)
                .map(|d| d.label.as_str())
                .collect();
            if !busy.is_empty() {
                line.push_str(&format!(". {}: {BUSY_TEXT}", busy.join(", ")));
            }
            line
        }
    }
}

struct BridgeState {
    status: DeviceBridgeStatus,
    /// Last error per `local_id`. Apart from the status because its device
    /// list is rebuilt on every poll and reconnect.
    errors: HashMap<String, String>,
}

impl BridgeState {
    /// While the kill-switch is off nothing is connected, leased or streaming.
    /// Applied after every change, because tasks that haven't seen the switch
    /// yet still write their status.
    fn apply_kill_switch(&mut self) {
        if self.status.enabled {
            return;
        }
        self.errors.clear();
        self.status.connection = ConnectionState::Disabled;
        self.status.error = None;
        for d in &mut self.status.devices {
            d.device_id = None;
            d.lease = None;
            d.streaming = false;
        }
    }

    /// Forgets the errors of detached devices and shows the others.
    fn apply_errors(&mut self) {
        let devices = &mut self.status.devices;
        self.errors
            .retain(|id, _| devices.iter().any(|d| d.local_id == *id));
        for d in devices {
            d.last_error = self.errors.get(&d.local_id).cloned();
            d.busy = d.last_error.as_deref() == Some(BUSY_TEXT);
        }
    }
}

/// Shared bridge state: the status shown to the user, the kill-switch and the
/// change notification.
pub struct BridgeShared {
    state: Mutex<BridgeState>,
    enabled: watch::Sender<bool>,
    notify: Box<dyn Fn(&DeviceBridgeStatus) + Send + Sync>,
}

impl BridgeShared {
    pub fn new(
        enabled: bool,
        notify: impl Fn(&DeviceBridgeStatus) + Send + Sync + 'static,
    ) -> Self {
        Self {
            state: Mutex::new(BridgeState {
                status: DeviceBridgeStatus::new(enabled),
                errors: HashMap::new(),
            }),
            enabled: watch::Sender::new(enabled),
            notify: Box::new(notify),
        }
    }

    pub fn status(&self) -> DeviceBridgeStatus {
        self.state.lock().unwrap().status.clone()
    }

    pub fn subscribe_enabled(&self) -> watch::Receiver<bool> {
        self.enabled.subscribe()
    }

    /// The kill-switch: `false` tears down the tunnel and every USB link.
    pub fn set_enabled(&self, enabled: bool) {
        self.change(|s| {
            // Under the state lock, so the switch and the status always agree.
            self.enabled.send_replace(enabled);
            s.status.enabled = enabled;
            if enabled && s.status.connection == ConnectionState::Disabled {
                s.status.connection = ConnectionState::Connecting;
            }
        });
    }

    /// Applies `f`, and announces the status when it changed. The lock is
    /// released before `notify` runs (it may wait for the main thread).
    pub fn update(&self, f: impl FnOnce(&mut DeviceBridgeStatus)) {
        self.change(|s| f(&mut s.status));
    }

    /// Records why an attached device could not be used.
    pub fn set_device_error(&self, local_id: &str, error: String) {
        self.change(|s| {
            s.errors.insert(local_id.to_string(), error);
        });
    }

    /// The device answered: its last error is history.
    pub fn clear_device_error(&self, local_id: &str) {
        // Runs for every chunk read from a device, so check cheaply first.
        if self.state.lock().unwrap().errors.contains_key(local_id) {
            self.change(|s| {
                s.errors.remove(local_id);
            });
        }
    }

    /// Notes whether another program holds an attached device. Other errors
    /// stay when it does not.
    pub fn set_device_held(&self, local_id: &str, held: bool) {
        self.change(|s| {
            if held {
                s.errors.insert(local_id.to_string(), BUSY_TEXT.into());
            } else if s.errors.get(local_id).is_some_and(|e| e == BUSY_TEXT) {
                s.errors.remove(local_id);
            }
        });
    }

    fn change(&self, f: impl FnOnce(&mut BridgeState)) {
        let changed = {
            let mut s = self.state.lock().unwrap();
            let before = s.status.clone();
            f(&mut s);
            s.apply_kill_switch();
            s.apply_errors();
            (s.status != before).then(|| s.status.clone())
        };
        if let Some(s) = changed {
            (self.notify)(&s);
        }
    }
}

// ── Preferences ─────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct BridgePrefs {
    /// On by default; the kill-switch turns it off and is remembered.
    #[serde(default = "default_true")]
    enabled: bool,
}

fn default_true() -> bool {
    true
}

fn read_enabled(dir: &Path) -> bool {
    std::fs::read(dir.join(PREFS_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<BridgePrefs>(&b).ok())
        .map(|p| p.enabled)
        .unwrap_or(true)
}

fn write_enabled(dir: &Path, enabled: bool) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let path = dir.join(PREFS_FILE);
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(&BridgePrefs { enabled }).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("replace {}: {e}", path.display()))
}

// ── Tauri glue ──────────────────────────────────────────────────────

/// Managed Tauri state.
pub struct DeviceBridge {
    shared: Arc<BridgeShared>,
    config_dir: PathBuf,
}

impl DeviceBridge {
    pub fn status(&self) -> DeviceBridgeStatus {
        self.shared.status()
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<DeviceBridgeStatus, String> {
        write_enabled(&self.config_dir, enabled)?;
        self.shared.set_enabled(enabled);
        Ok(self.shared.status())
    }
}

/// Starts the bridge: registers [`DeviceBridge`] and spawns the Nexus tunnel
/// supervisor and, when [`LOCAL_LISTEN_ENV`] is set, the local TCP bridge.
pub fn start(app: &tauri::AppHandle, state: crate::proxy::AppState, config_dir: PathBuf) {
    use tauri::{Emitter, Manager};
    let enabled = read_enabled(&config_dir);
    let emitter = app.clone();
    let shared = Arc::new(BridgeShared::new(enabled, move |s| {
        if let Err(e) = emitter.emit(STATUS_EVENT, s) {
            log::warn!("failed to emit {STATUS_EVENT}: {e}");
        }
        crate::tray::refresh(&emitter);
    }));
    app.manage(DeviceBridge {
        shared: shared.clone(),
        config_dir,
    });
    let transport: Arc<dyn DeviceTransport> =
        Arc::new(ExclusiveTransport::new(usb_adb::UsbAdbTransport));

    if let Ok(addr) = std::env::var(LOCAL_LISTEN_ENV) {
        let addr = addr.trim().to_string();
        if !addr.is_empty() {
            tauri::async_runtime::spawn(tunnel::run_local_bridge(
                addr,
                transport.clone(),
                shared.clone(),
            ));
        }
    }
    tauri::async_runtime::spawn(tunnel::supervise(state, transport, shared));
}

#[tauri::command]
pub fn get_device_bridge_status(bridge: tauri::State<'_, DeviceBridge>) -> DeviceBridgeStatus {
    bridge.status()
}

#[tauri::command]
pub fn set_device_bridge_enabled(
    enabled: bool,
    bridge: tauri::State<'_, DeviceBridge>,
) -> Result<DeviceBridgeStatus, String> {
    bridge.set_enabled(enabled)
}

#[cfg(test)]
pub(crate) mod fake {
    //! In-memory [`DeviceTransport`] for tests: the test plays the phone.
    use super::*;

    /// The phone's side of an open link.
    pub struct FakePhone {
        pub local_id: String,
        /// Bytes the host wrote to the phone.
        pub from_host: mpsc::Receiver<Vec<u8>>,
        /// Events the phone reports to the host.
        pub to_host: mpsc::Sender<LinkEvent>,
        /// Resolves when the host closed the link.
        pub closed: oneshot::Receiver<()>,
    }

    #[derive(Default)]
    pub struct FakeTransport {
        pub devices: Mutex<Vec<LocalDevice>>,
        pub phones: Mutex<Vec<FakePhone>>,
        pub opens: Mutex<u32>,
        /// Makes `open` fail with this error.
        pub open_error: Mutex<Option<(io::ErrorKind, String)>>,
        /// Another program holds the devices: `open` fails and, when
        /// `can_tell`, `held_by_other` says so.
        pub held: Mutex<bool>,
        pub can_tell: bool,
    }

    impl FakeTransport {
        pub fn with(devices: Vec<LocalDevice>) -> Self {
            Self {
                devices: Mutex::new(devices),
                ..Self::default()
            }
        }

        pub fn take_phone(&self) -> Option<FakePhone> {
            let mut p = self.phones.lock().unwrap();
            (!p.is_empty()).then(|| p.remove(0))
        }
    }

    pub fn pixel(serial: &str) -> LocalDevice {
        LocalDevice {
            local_id: format!("usb:{serial}"),
            kind: ADB_KIND.into(),
            serial: serial.into(),
            label: "Pixel 5".into(),
        }
    }

    #[async_trait]
    impl DeviceTransport for FakeTransport {
        async fn list(&self) -> io::Result<Vec<LocalDevice>> {
            Ok(self.devices.lock().unwrap().clone())
        }

        async fn open(&self, local_id: &str) -> io::Result<DeviceLink> {
            if !self
                .devices
                .lock()
                .unwrap()
                .iter()
                .any(|d| d.local_id == local_id)
            {
                return Err(io::Error::new(io::ErrorKind::NotFound, "not attached"));
            }
            if let Some((kind, message)) = self.open_error.lock().unwrap().clone() {
                return Err(io::Error::new(kind, message));
            }
            if *self.held.lock().unwrap() {
                return Err(io::Error::new(
                    io::ErrorKind::ResourceBusy,
                    HeldByOtherProgram("claim ADB interface: interface is busy".into()),
                ));
            }
            *self.opens.lock().unwrap() += 1;
            let (to_host, events) = mpsc::channel(64);
            let (data, from_host) = mpsc::channel(64);
            let (close_tx, close_rx) = oneshot::channel::<()>();
            // `closed` resolves (with an error) when the host drops the link.
            let (closed_tx, closed) = oneshot::channel();
            tokio::spawn(async move {
                let _ = close_rx.await;
                let _ = closed_tx.send(());
            });
            self.phones.lock().unwrap().push(FakePhone {
                local_id: local_id.to_string(),
                from_host,
                to_host,
                closed,
            });
            Ok(DeviceLink::new(events, data, close_tx))
        }

        async fn held_by_other(&self, _local_id: &str) -> Option<bool> {
            self.can_tell.then(|| *self.held.lock().unwrap())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;

    fn status(devices: Vec<DeviceStatus>) -> DeviceBridgeStatus {
        DeviceBridgeStatus {
            devices,
            ..DeviceBridgeStatus::new(true)
        }
    }

    fn dev(lessee: Option<&str>, registered: bool) -> DeviceStatus {
        DeviceStatus {
            local_id: "usb:A".into(),
            kind: "adb".into(),
            serial: "A".into(),
            label: "Pixel 5".into(),
            device_id: registered.then(|| "rdev_1".into()),
            lease: lessee.map(|l| Lease {
                lease_id: "l1".into(),
                lessee: l.into(),
                vm_id: None,
                job_id: None,
                leased_at: None,
            }),
            streaming: false,
            last_error: None,
            busy: false,
        }
    }

    #[test]
    fn a_busy_phone_says_so_in_the_tray_and_is_not_called_available() {
        let busy = |lessee| DeviceStatus {
            busy: true,
            ..dev(lessee, true)
        };
        assert_eq!(device_line(&busy(None)), "Pixel 5");
        assert_eq!(
            tray_summary(&status(vec![busy(None)])),
            "Device: Pixel 5. Another program is using this phone (for example adb on this computer). Close it to share the phone."
        );
        assert_eq!(
            tray_summary(&status(vec![busy(Some("scope-dev"))])),
            format!("Device: Pixel 5 — leased by scope-dev. {BUSY_TEXT}")
        );
        let other = DeviceStatus {
            label: "Pixel 8".into(),
            ..dev(None, true)
        };
        assert_eq!(
            tray_summary(&status(vec![busy(None), other])),
            format!("Devices: 2 attached, 0 leased. Pixel 5: {BUSY_TEXT}")
        );
    }

    #[test]
    fn only_a_device_held_by_another_program_reads_as_busy() {
        let held = io::Error::new(
            io::ErrorKind::ResourceBusy,
            HeldByOtherProgram("claim ADB interface: interface is busy".into()),
        );
        assert_eq!(open_error_text(&held), BUSY_TEXT);
        assert_eq!(open_close_reason(&held), CloseReason::Busy);
        // Our own other stream: busy for the lessee, no other program to close.
        let own = io::Error::new(io::ErrorKind::ResourceBusy, "already has an active stream");
        assert_ne!(open_error_text(&own), BUSY_TEXT);
        assert_eq!(open_close_reason(&own), CloseReason::Busy);
        assert_eq!(
            open_close_reason(&io::ErrorKind::NotFound.into()),
            CloseReason::Unplugged
        );
        assert_eq!(
            open_close_reason(&io::ErrorKind::PermissionDenied.into()),
            CloseReason::Error
        );
    }

    #[test]
    fn a_released_device_loses_only_the_busy_error() {
        let shared = BridgeShared::new(true, |_| {});
        shared.update(|s| s.devices = vec![dev(None, true)]);
        let row = || shared.status().devices.remove(0);

        shared.set_device_held("usb:A", true);
        assert!(row().busy);
        assert_eq!(row().last_error.as_deref(), Some(BUSY_TEXT));
        shared.set_device_held("usb:A", false);
        assert!(!row().busy);
        assert_eq!(row().last_error, None);

        shared.set_device_error("usb:A", "stalled".into());
        shared.set_device_held("usb:A", false);
        assert_eq!(row().last_error.as_deref(), Some("stalled"));
        assert!(!row().busy);
    }

    #[tokio::test]
    async fn our_own_claim_is_never_reported_as_another_program() {
        let t = ExclusiveTransport::new(FakeTransport {
            can_tell: true,
            ..FakeTransport::with(vec![pixel("A")])
        });
        assert_eq!(t.held_by_other("usb:A").await, Some(false));
        let link = t.open("usb:A").await.unwrap();
        // Our claim makes the interface look held.
        *t.inner.held.lock().unwrap() = true;
        assert_eq!(t.held_by_other("usb:A").await, None);
        // Still ours while the USB side lets go.
        drop(link);
        assert_eq!(t.held_by_other("usb:A").await, None);
        t.released.lock().unwrap().clear();
        assert_eq!(t.held_by_other("usb:A").await, Some(true));
    }

    #[test]
    fn open_errors_name_the_udev_rules_only_for_refused_permission_on_linux() {
        let denied = io::Error::new(io::ErrorKind::PermissionDenied, "open: denied");
        assert_eq!(
            open_error_text(&denied),
            if cfg!(target_os = "linux") {
                "Can't open the phone: permission denied (Android udev rules missing?)"
            } else {
                "Can't open the phone: open: denied"
            }
        );
        assert_eq!(
            open_error_text(&io::Error::other("claim ADB interface: busy")),
            "Can't open the phone: claim ADB interface: busy"
        );
    }

    #[test]
    fn device_errors_outlive_list_rebuilds_until_answer_unplug_or_kill_switch() {
        let shared = BridgeShared::new(true, |_| {});
        let attach = || shared.update(|s| s.devices = vec![dev(None, true)]);
        let error = || shared.status().devices[0].last_error.clone();

        // Not attached: nothing to show it on, now or later.
        shared.set_device_error("usb:A", "early".into());
        attach();
        assert_eq!(error(), None);

        shared.set_device_error("usb:A", "stalled".into());
        attach(); // a poll or reconnect rebuilds the list
        assert_eq!(error().as_deref(), Some("stalled"));
        shared.clear_device_error("usb:A");
        assert_eq!(error(), None);

        shared.set_device_error("usb:A", "stalled".into());
        shared.update(|s| s.devices.clear());
        attach();
        assert_eq!(error(), None);

        shared.set_device_error("usb:A", "stalled".into());
        shared.set_enabled(false);
        assert_eq!(error(), None);
    }

    #[test]
    fn device_lines_name_the_lessee() {
        assert_eq!(
            device_line(&dev(Some("scope-dev"), true)),
            "Pixel 5 — leased by scope-dev"
        );
        assert_eq!(device_line(&dev(None, true)), "Pixel 5 — available");
        assert_eq!(device_line(&dev(None, false)), "Pixel 5");
    }

    #[test]
    fn tray_summary_covers_off_empty_one_and_many() {
        let mut s = status(vec![]);
        assert_eq!(tray_summary(&s), "Device bridge: no phone attached");
        s.devices = vec![dev(Some("scope-dev"), true)];
        assert_eq!(tray_summary(&s), "Device: Pixel 5 — leased by scope-dev");
        s.devices.push(dev(None, true));
        assert_eq!(tray_summary(&s), "Devices: 2 attached, 1 leased");
        s.enabled = false;
        assert_eq!(tray_summary(&s), "Device bridge: off");
    }

    #[test]
    fn prefs_default_on_and_remember_the_kill_switch() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_enabled(dir.path()));
        write_enabled(dir.path(), false).unwrap();
        assert!(!read_enabled(dir.path()));
        write_enabled(dir.path(), true).unwrap();
        assert!(read_enabled(dir.path()));
    }

    #[test]
    fn kill_switch_clears_registrations_and_notifies_once_per_change() {
        let seen = Arc::new(Mutex::new(Vec::<DeviceBridgeStatus>::new()));
        let sink = seen.clone();
        let shared = BridgeShared::new(true, move |s| sink.lock().unwrap().push(s.clone()));
        let mut rx = shared.subscribe_enabled();
        shared.update(|s| {
            s.connection = ConnectionState::Connected;
            s.devices = vec![dev(Some("scope-dev"), true)];
        });
        shared.update(|_| {}); // no change, no event
        assert_eq!(seen.lock().unwrap().len(), 1);

        shared.set_enabled(false);
        assert!(rx.has_changed().unwrap());
        assert!(!*rx.borrow_and_update());
        let last = shared.status();
        assert_eq!(last.connection, ConnectionState::Disabled);
        assert!(last.devices[0].lease.is_none());
        assert!(last.devices[0].device_id.is_none());
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_late_status_write_does_not_undo_the_kill_switch() {
        let seen = Arc::new(Mutex::new(Vec::<DeviceBridgeStatus>::new()));
        let sink = seen.clone();
        let shared = BridgeShared::new(true, move |s| sink.lock().unwrap().push(s.clone()));
        // What a session that hasn't seen the switch yet still publishes.
        let publish = || {
            shared.update(|s| {
                s.connection = ConnectionState::Connected;
                s.error = Some("late".into());
                s.devices = vec![DeviceStatus {
                    streaming: true,
                    ..dev(Some("scope-dev"), true)
                }];
            })
        };
        publish();
        shared.set_enabled(false);
        let off = shared.status();
        assert_eq!(off.connection, ConnectionState::Disabled);
        let events = seen.lock().unwrap().len();

        publish();
        shared.set_device_error("usb:A", "late".into());
        assert_eq!(shared.status(), off);
        assert_eq!(seen.lock().unwrap().len(), events);

        // Nothing of it comes back with the bridge, which reports again.
        shared.set_enabled(true);
        let on = shared.status();
        assert_eq!(on.connection, ConnectionState::Connecting);
        assert_eq!(on.devices, off.devices);
        publish();
        assert_eq!(shared.status().connection, ConnectionState::Connected);
    }

    #[tokio::test]
    async fn exclusive_transport_allows_one_link_per_device() {
        let t = ExclusiveTransport::new(FakeTransport::with(vec![pixel("A")]));
        let link = t.open("usb:A").await.unwrap();
        let err = t.open("usb:A").await.err().unwrap();
        assert_eq!(err.kind(), io::ErrorKind::ResourceBusy);
        drop(link);
        assert!(t.open("usb:A").await.is_ok());
        // A failed open does not leave the device marked busy.
        assert!(t.open("usb:B").await.is_err());
        assert!(t.open("usb:B").await.is_err());
        assert_eq!(
            t.open("usb:B").await.err().unwrap().kind(),
            io::ErrorKind::NotFound
        );
    }
}
