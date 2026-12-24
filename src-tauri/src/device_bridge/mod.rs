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
}

/// Allows one open link per device across the tunnel and the local TCP
/// bridge (`kind: "adb"`: one active stream per device).
pub struct ExclusiveTransport<T> {
    inner: T,
    busy: Arc<Mutex<HashSet<String>>>,
}

impl<T> ExclusiveTransport<T> {
    pub fn new(inner: T) -> Self {
        Self {
            inner,
            busy: Arc::default(),
        }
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
                let id = local_id.to_string();
                link.writer.on_drop = Some(Box::new(move || {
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
}

/// What a device's row says when it can't be opened. On Linux, a refused
/// permission almost always means the udev rules for Android are missing.
pub fn open_error_text(e: &io::Error) -> String {
    if cfg!(target_os = "linux") && e.kind() == io::ErrorKind::PermissionDenied {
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
/// `Pixel 5 — leased by scope-dev`.
pub fn device_line(d: &DeviceStatus) -> String {
    match &d.lease {
        Some(l) if !l.lessee.is_empty() => format!("{} — leased by {}", d.label, l.lessee),
        Some(_) => format!("{} — leased", d.label),
        None if d.streaming => format!("{} — in use", d.label),
        None if d.device_id.is_some() => format!("{} — available", d.label),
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
        [one] => format!("Device: {}", device_line(one)),
        many => {
            let leased = many.iter().filter(|d| d.lease.is_some()).count();
            format!("Devices: {} attached, {leased} leased", many.len())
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
    /// Forgets the errors of detached devices and shows the others.
    fn apply_errors(&mut self) {
        let devices = &mut self.status.devices;
        self.errors
            .retain(|id, _| devices.iter().any(|d| d.local_id == *id));
        for d in devices {
            d.last_error = self.errors.get(&d.local_id).cloned();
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
        self.enabled.send_replace(enabled);
        if !enabled {
            self.state.lock().unwrap().errors.clear();
        }
        self.update(|s| {
            s.enabled = enabled;
            if !enabled {
                s.connection = ConnectionState::Disabled;
                s.error = None;
                for d in &mut s.devices {
                    d.device_id = None;
                    d.lease = None;
                    d.streaming = false;
                }
            } else if s.connection == ConnectionState::Disabled {
                s.connection = ConnectionState::Connecting;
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

    fn change(&self, f: impl FnOnce(&mut BridgeState)) {
        let changed = {
            let mut s = self.state.lock().unwrap();
            let before = s.status.clone();
            f(&mut s);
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
        }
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
