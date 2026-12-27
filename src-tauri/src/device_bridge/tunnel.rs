//! Outbound Nexus tunnel (`WS /v1/remote-devices/connect`) and the
//! single-host loopback TCP bridge.
//!
//! Locked wire contract (#workfort#1757, #workfort#1767):
//!
//! - Scope connects to the fort's Nexus (from Pylon discovery) with its Fort
//!   OIDC bearer, pings every 15 s and gives up after 45 s without a frame.
//!   Closing the socket unregisters every device and drops its leases.
//! - Text frames are JSON control frames ([`ClientFrame`] / [`ServerFrame`]):
//!   `register` (full live list, on connect and on every plug / unplug),
//!   `registered`, `lease_updated`, `stream_open` -> `stream_ready`,
//!   `stream_close`, `error`. Scope closes a stream with reason `busy` when
//!   the device is in use on the owner's computer, and marks a device another
//!   program holds with `busy` in `register`, sent again when that changes
//!   (#scope#2325, #scope#2326).
//! - Binary frames are `[u32 BE stream_id][payload]`, payload <= 256 KiB.
//!   `kind: "adb"` allows one active stream per device.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::{AbortHandle, JoinHandle};
use tokio_tungstenite::tungstenite::{self, Message};

use super::{
    BridgeShared, CloseReason, ConnectionState, DeviceStatus, DeviceTransport, Lease, LinkEvent,
    LinkWriter, LocalDevice,
};

/// Path of the tunnel endpoint on Nexus.
pub const CONNECT_PATH: &str = "/v1/remote-devices/connect";
/// Largest binary payload per frame.
pub const MAX_FRAME_PAYLOAD: usize = 256 * 1024;

/// The fort whose Nexus gets the phones.
pub const FORT: &str = "default";
const NEXUS: &str = "nexus";
const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);
const NOT_READY_RECHECK: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Longest wait for a device to open: shorter than the 5 s Nexus waits for
/// `stream_ready`, so that Scope reports the failure first.
const OPEN_TIMEOUT: Duration = Duration::from_secs(4);
/// Failed connects in a row before the fort's service list is fetched again.
const REFRESH_SERVICES_AFTER: u32 = 2;

// ── Wire frames ─────────────────────────────────────────────────────

/// A device in a `register` frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegisterDevice {
    pub local_id: String,
    pub kind: String,
    pub serial: String,
    pub label: String,
    /// Another program on the owner's computer holds the device (advisory).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub busy: bool,
}

impl From<&LocalDevice> for RegisterDevice {
    fn from(d: &LocalDevice) -> Self {
        Self {
            local_id: d.local_id.clone(),
            kind: d.kind.clone(),
            serial: d.serial.clone(),
            label: d.label.clone(),
            busy: false,
        }
    }
}

/// Scope -> Nexus control frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientFrame {
    Register { devices: Vec<RegisterDevice> },
    StreamReady { stream_id: u32 },
    StreamClose { stream_id: u32, reason: CloseReason },
}

/// A device in a `registered` frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegisteredDevice {
    pub id: String,
    #[serde(default)]
    pub local_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub serial: Option<String>,
}

/// Nexus -> Scope control frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    Registered {
        /// Omitted on the wire when empty.
        #[serde(default)]
        devices: Vec<RegisteredDevice>,
    },
    LeaseUpdated {
        device_id: String,
        /// Omitted or `null` once the lease has ended.
        #[serde(default)]
        lease: Option<Lease>,
    },
    StreamOpen {
        stream_id: u32,
        device_id: String,
    },
    StreamClose {
        stream_id: u32,
        #[serde(default)]
        reason: String,
    },
    Error {
        #[serde(default)]
        code: String,
        #[serde(default)]
        message: String,
    },
    #[serde(other)]
    Unknown,
}

/// Encodes `payload` as binary frames of at most [`MAX_FRAME_PAYLOAD`] bytes.
pub fn encode_data_frames(stream_id: u32, payload: &[u8]) -> Vec<Vec<u8>> {
    payload
        .chunks(MAX_FRAME_PAYLOAD)
        .map(|chunk| {
            let mut f = Vec::with_capacity(4 + chunk.len());
            f.extend_from_slice(&stream_id.to_be_bytes());
            f.extend_from_slice(chunk);
            f
        })
        .collect()
}

/// Splits a binary frame into its stream id and payload.
pub fn decode_data_frame(frame: &[u8]) -> Option<(u32, &[u8])> {
    let id = u32::from_be_bytes(frame.get(..4)?.try_into().ok()?);
    Some((id, &frame[4..]))
}

/// The tunnel URL on a Nexus base URL (`https` -> `wss`).
pub fn connect_url(nexus_base_url: &str) -> Option<String> {
    crate::desktop_notify::service_subscribe_url(nexus_base_url, CONNECT_PATH)
}

// ── Session ─────────────────────────────────────────────────────────

/// Keepalive and polling periods (shortened in tests).
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub ping: Duration,
    pub read_deadline: Duration,
    pub device_poll: Duration,
    /// Longest wait for a device to open.
    pub open: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            ping: Duration::from_secs(15),
            read_deadline: Duration::from_secs(45),
            device_poll: Duration::from_secs(1),
            open: OPEN_TIMEOUT,
        }
    }
}

/// Why a session ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEnd {
    /// The kill-switch was turned off.
    Disabled,
    /// Nexus closed the socket.
    Closed,
    /// No frame within the read deadline.
    Timeout,
    Error(String),
}

enum Internal {
    Opened {
        stream_id: u32,
        local_id: String,
        result: std::io::Result<super::DeviceLink>,
    },
    Data {
        stream_id: u32,
        bytes: Vec<u8>,
    },
    Ended {
        stream_id: u32,
        local_id: String,
        reason: CloseReason,
        /// What failed, unless the link just ended.
        error: Option<String>,
    },
}

struct ActiveStream {
    local_id: String,
    /// `None` while the device is being claimed.
    writer: Option<LinkWriter>,
    /// The task claiming the device.
    open_task: Option<AbortHandle>,
}

impl Drop for ActiveStream {
    fn drop(&mut self) {
        // Does nothing once the device is open.
        if let Some(task) = self.open_task.take() {
            task.abort();
        }
    }
}

/// [`DeviceTransport::open`], given up after `timeout`.
async fn open_device(
    transport: &Arc<dyn DeviceTransport>,
    local_id: &str,
    timeout: Duration,
) -> std::io::Result<super::DeviceLink> {
    tokio::time::timeout(timeout, transport.open(local_id))
        .await
        .unwrap_or_else(|_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "opening the USB device timed out",
            ))
        })
}

struct Session {
    transport: Arc<dyn DeviceTransport>,
    open_timeout: Duration,
    shared: Arc<BridgeShared>,
    devices: Vec<LocalDevice>,
    /// The list in the last `register` frame.
    registered: Option<Vec<RegisterDevice>>,
    /// Nexus device id -> local id.
    ids: HashMap<String, String>,
    /// Nexus device id -> lease.
    leases: HashMap<String, Lease>,
    streams: HashMap<u32, ActiveStream>,
    /// Local id -> the last task that opened the device.
    opens: HashMap<String, JoinHandle<()>>,
    internal: mpsc::UnboundedSender<Internal>,
}

impl Session {
    fn local_for(&self, device_id: &str) -> Option<&str> {
        self.ids.get(device_id).map(String::as_str)
    }

    fn publish(&self) {
        let devices: Vec<DeviceStatus> = self
            .devices
            .iter()
            .map(|d| {
                let device_id = self
                    .ids
                    .iter()
                    .find(|(_, local)| **local == d.local_id)
                    .map(|(id, _)| id.clone());
                let lease = device_id
                    .as_ref()
                    .and_then(|id| self.leases.get(id))
                    .cloned();
                DeviceStatus {
                    local_id: d.local_id.clone(),
                    kind: d.kind.clone(),
                    serial: d.serial.clone(),
                    label: d.label.clone(),
                    device_id,
                    lease,
                    streaming: self
                        .streams
                        .values()
                        .any(|s| s.local_id == d.local_id && s.writer.is_some()),
                    last_error: None,
                    busy: false,
                }
            })
            .collect();
        self.shared.update(|s| {
            s.connection = ConnectionState::Connected;
            s.error = None;
            s.devices = devices;
        });
    }

    /// The `register` frame for the current devices, when Nexus doesn't have
    /// that list yet (a phone came, went, or became busy or free).
    fn register_if_changed(&mut self) -> Option<ClientFrame> {
        let status = self.shared.status();
        let devices: Vec<RegisterDevice> = self
            .devices
            .iter()
            .map(|d| RegisterDevice {
                busy: status
                    .devices
                    .iter()
                    .any(|s| s.local_id == d.local_id && s.busy),
                ..RegisterDevice::from(d)
            })
            .collect();
        if self.registered.as_ref() == Some(&devices) {
            return None;
        }
        self.registered = Some(devices.clone());
        Some(ClientFrame::Register { devices })
    }

    /// Applies a new device list; returns the `stream_close` frames for
    /// streams whose device was unplugged.
    fn set_devices(&mut self, devices: Vec<LocalDevice>) -> Vec<ClientFrame> {
        if devices == self.devices {
            return Vec::new();
        }
        self.devices = devices;
        let present: Vec<&str> = self.devices.iter().map(|d| d.local_id.as_str()).collect();
        self.ids
            .retain(|_, local| present.contains(&local.as_str()));
        let ids = &self.ids;
        self.leases.retain(|id, _| ids.contains_key(id));
        let mut out = Vec::new();
        let gone: Vec<u32> = self
            .streams
            .iter()
            .filter(|(_, s)| !present.contains(&s.local_id.as_str()))
            .map(|(id, _)| *id)
            .collect();
        for stream_id in gone {
            self.streams.remove(&stream_id);
            out.push(ClientFrame::StreamClose {
                stream_id,
                reason: CloseReason::Unplugged,
            });
        }
        out
    }

    /// Handles a control frame from Nexus; returns the frames to answer with.
    fn on_server_frame(&mut self, frame: ServerFrame) -> Vec<ClientFrame> {
        match frame {
            ServerFrame::Registered { devices } => {
                self.ids.clear();
                for r in devices {
                    let local = r
                        .local_id
                        .as_deref()
                        .and_then(|l| self.devices.iter().find(|d| d.local_id == l))
                        .or_else(|| {
                            r.serial.as_deref().and_then(|s| {
                                self.devices.iter().find(|d| !s.is_empty() && d.serial == s)
                            })
                        })
                        .map(|d| d.local_id.clone());
                    if let Some(local) = local {
                        self.ids.insert(r.id, local);
                    }
                }
                let ids = &self.ids;
                self.leases.retain(|id, _| ids.contains_key(id));
                Vec::new()
            }
            ServerFrame::LeaseUpdated { device_id, lease } => {
                match lease {
                    Some(l) => {
                        self.leases.insert(device_id, l);
                    }
                    None => {
                        self.leases.remove(&device_id);
                    }
                }
                Vec::new()
            }
            ServerFrame::StreamOpen {
                stream_id,
                device_id,
            } => {
                let Some(local) = self.local_for(&device_id).map(str::to_string) else {
                    log::warn!("device bridge: stream_open for unknown device {device_id}");
                    return vec![ClientFrame::StreamClose {
                        stream_id,
                        reason: CloseReason::Error,
                    }];
                };
                if self.streams.contains_key(&stream_id)
                    || self.streams.values().any(|s| s.local_id == local)
                {
                    log::warn!("device bridge: {device_id} already has an active stream");
                    return vec![ClientFrame::StreamClose {
                        stream_id,
                        reason: CloseReason::Error,
                    }];
                }
                let previous = self.opens.remove(&local);
                let open_timeout = self.open_timeout;
                let local_id = local.clone();
                let transport = self.transport.clone();
                let internal = self.internal.clone();
                let task = tokio::spawn(async move {
                    // An aborted open frees the device only once its task ends.
                    if let Some(previous) = previous {
                        let _ = previous.await;
                    }
                    let result = open_device(&transport, &local, open_timeout).await;
                    let _ = internal.send(Internal::Opened {
                        stream_id,
                        local_id: local,
                        result,
                    });
                });
                self.streams.insert(
                    stream_id,
                    ActiveStream {
                        local_id: local_id.clone(),
                        writer: None,
                        open_task: Some(task.abort_handle()),
                    },
                );
                self.opens.insert(local_id, task);
                Vec::new()
            }
            ServerFrame::StreamClose { stream_id, reason } => {
                if self.streams.remove(&stream_id).is_some() {
                    log::info!("device bridge: stream {stream_id} closed by Nexus ({reason})");
                }
                Vec::new()
            }
            ServerFrame::Error { code, message } => {
                log::warn!("device bridge: Nexus error {code}: {message}");
                let text = if message.is_empty() { code } else { message };
                self.shared.update(|s| s.error = Some(text));
                Vec::new()
            }
            ServerFrame::Unknown => Vec::new(),
        }
    }

    /// Handles a device link event; returns the frames to send (binary data
    /// as `Err`, control frames as `Ok`).
    fn on_internal(&mut self, event: Internal) -> Vec<Result<ClientFrame, Vec<u8>>> {
        match event {
            Internal::Opened {
                stream_id,
                local_id,
                result,
            } => {
                if let Err(e) = &result {
                    log::warn!("device bridge: cannot open {local_id} for stream {stream_id}: {e}");
                    self.shared
                        .set_device_error(&local_id, super::open_error_text(e));
                }
                let Some(stream) = self.streams.get_mut(&stream_id) else {
                    // Closed (by Nexus or an unplug) while claiming: dropping
                    // the link releases the interface again.
                    return Vec::new();
                };
                match result {
                    Ok(link) => {
                        self.shared.set_device_held(&local_id, false);
                        let (mut events, writer) = link.into_parts();
                        stream.writer = Some(writer);
                        let internal = self.internal.clone();
                        tokio::spawn(async move {
                            let (reason, error) = loop {
                                match events.recv().await {
                                    Some(LinkEvent::Data(bytes)) => {
                                        if internal
                                            .send(Internal::Data { stream_id, bytes })
                                            .is_err()
                                        {
                                            return;
                                        }
                                    }
                                    Some(LinkEvent::Closed { reason, error }) => {
                                        break (reason, error)
                                    }
                                    None => break (CloseReason::Eof, None),
                                }
                            };
                            let _ = internal.send(Internal::Ended {
                                stream_id,
                                local_id,
                                reason,
                                error,
                            });
                        });
                        vec![Ok(ClientFrame::StreamReady { stream_id })]
                    }
                    Err(e) => {
                        self.streams.remove(&stream_id);
                        let reason = super::open_close_reason(&e);
                        vec![Ok(ClientFrame::StreamClose { stream_id, reason })]
                    }
                }
            }
            Internal::Data { stream_id, bytes } => {
                let Some(stream) = self.streams.get(&stream_id) else {
                    return Vec::new();
                };
                self.shared.clear_device_error(&stream.local_id);
                encode_data_frames(stream_id, &bytes)
                    .into_iter()
                    .map(Err)
                    .collect()
            }
            Internal::Ended {
                stream_id,
                local_id,
                reason,
                error,
            } => {
                // Also when the stream is already gone: a failed write closes
                // it before the link reports why.
                if let Some(error) = error {
                    log::warn!("device bridge: stream {stream_id} to {local_id} failed: {error}");
                    self.shared
                        .set_device_error(&local_id, super::link_error_text(&error));
                }
                if self.streams.remove(&stream_id).is_some() {
                    vec![Ok(ClientFrame::StreamClose { stream_id, reason })]
                } else {
                    Vec::new()
                }
            }
        }
    }
}

fn text(frame: &ClientFrame) -> Message {
    Message::text(serde_json::to_string(frame).expect("client frames serialize"))
}

/// Runs one tunnel session over an established WebSocket until Nexus closes
/// it, the read deadline passes, or the kill-switch turns off. Every open
/// device link is closed when it returns.
pub async fn run_session<S>(
    ws: S,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
    mut enabled: watch::Receiver<bool>,
    timing: Timing,
) -> SessionEnd
where
    S: Stream<Item = Result<Message, tungstenite::Error>>
        + Sink<Message, Error = tungstenite::Error>
        + Unpin,
{
    if !*enabled.borrow_and_update() {
        return SessionEnd::Disabled;
    }
    let (mut sink, mut source) = ws.split();
    let (internal, mut internal_rx) = mpsc::unbounded_channel();
    let mut session = Session {
        transport: transport.clone(),
        open_timeout: timing.open,
        shared,
        devices: Vec::new(),
        registered: None,
        ids: HashMap::new(),
        leases: HashMap::new(),
        streams: HashMap::new(),
        opens: HashMap::new(),
        internal,
    };

    // Full live list on connect.
    session.devices = transport.list().await.unwrap_or_default();
    session.publish();
    check_held(&transport, &session.shared, &session.devices).await;
    if let Some(frame) = session.register_if_changed() {
        if let Err(e) = sink.send(text(&frame)).await {
            return SessionEnd::Error(e.to_string());
        }
    }

    let mut ping = tokio::time::interval(timing.ping);
    ping.tick().await;
    let mut poll = tokio::time::interval(timing.device_poll);
    poll.tick().await;
    let mut deadline_check =
        tokio::time::interval((timing.read_deadline / 5).max(Duration::from_millis(10)));
    deadline_check.tick().await;
    let mut last_rx = Instant::now();

    let end = loop {
        let mut out: Vec<Message> = Vec::new();
        tokio::select! {
            changed = enabled.changed() => {
                if changed.is_err() || !*enabled.borrow_and_update() {
                    let _ = sink.send(Message::Close(None)).await;
                    break SessionEnd::Disabled;
                }
            }
            _ = ping.tick() => out.push(Message::Ping(Vec::new().into())),
            _ = deadline_check.tick() => {
                if last_rx.elapsed() > timing.read_deadline {
                    break SessionEnd::Timeout;
                }
            }
            _ = poll.tick() => {
                if let Ok(devices) = transport.list().await {
                    let closed = session.set_devices(devices);
                    session.publish();
                    check_held(&transport, &session.shared, &session.devices).await;
                    out.extend(session.register_if_changed().iter().map(text));
                    out.extend(closed.iter().map(text));
                }
            }
            Some(event) = internal_rx.recv() => {
                for f in session.on_internal(event) {
                    out.push(match f {
                        Ok(frame) => text(&frame),
                        Err(bytes) => Message::Binary(bytes.into()),
                    });
                }
                session.publish();
            }
            msg = source.next() => {
                last_rx = Instant::now();
                match msg {
                    None => break SessionEnd::Closed,
                    Some(Err(e)) => break SessionEnd::Error(e.to_string()),
                    Some(Ok(Message::Close(_))) => break SessionEnd::Closed,
                    Some(Ok(Message::Text(t))) => match serde_json::from_str::<ServerFrame>(t.as_str()) {
                        Ok(frame) => {
                            out.extend(session.on_server_frame(frame).iter().map(text));
                            session.publish();
                        }
                        Err(e) => log::warn!("device bridge: bad control frame: {e}"),
                    },
                    Some(Ok(Message::Binary(b))) => {
                        if let Some((stream_id, payload)) = decode_data_frame(&b) {
                            let writer = session.streams.get(&stream_id).and_then(|s| s.writer.as_ref());
                            if let Some(writer) = writer {
                                if !payload.is_empty() && !writer.send(payload.to_vec()).await {
                                    session.streams.remove(&stream_id);
                                    out.push(text(&ClientFrame::StreamClose { stream_id, reason: CloseReason::Error }));
                                    session.publish();
                                }
                            }
                        }
                    }
                    // Pings are answered by tungstenite; pongs only refresh `last_rx`.
                    Some(Ok(_)) => {}
                }
            }
        }
        for m in out {
            if let Err(e) = sink.send(m).await {
                return finish(session, SessionEnd::Error(e.to_string()));
            }
        }
    };
    finish(session, end)
}

fn finish(session: Session, end: SessionEnd) -> SessionEnd {
    // Dropping the streams closes their links (USB reads aborted, interfaces
    // released); Nexus drops the leases with the socket.
    let Session {
        shared,
        streams,
        devices,
        ..
    } = session;
    drop(streams);
    shared.update(|s| {
        s.devices = devices
            .iter()
            .map(|d| DeviceStatus {
                local_id: d.local_id.clone(),
                kind: d.kind.clone(),
                serial: d.serial.clone(),
                label: d.label.clone(),
                device_id: None,
                lease: None,
                streaming: false,
                last_error: None,
                busy: false,
            })
            .collect();
    });
    end
}

// ── Supervisor ──────────────────────────────────────────────────────

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// Sleeps for `dur`, returning early when the kill-switch changes.
async fn sleep_or_toggle(dur: Duration, enabled: &mut watch::Receiver<bool>) {
    tokio::select! {
        _ = tokio::time::sleep(dur) => {}
        _ = enabled.changed() => {}
    }
}

/// Marks the devices another program holds, before anyone opens a stream.
async fn check_held(
    transport: &Arc<dyn DeviceTransport>,
    shared: &BridgeShared,
    devices: &[LocalDevice],
) {
    for d in devices {
        if let Some(held) = transport.held_by_other(&d.local_id).await {
            shared.set_device_held(&d.local_id, held);
        }
    }
}

/// Refreshes the attached device list shown while not connected.
async fn show_local_devices(transport: &Arc<dyn DeviceTransport>, shared: &BridgeShared) {
    let Ok(devices) = transport.list().await else {
        return;
    };
    shared.update(|s| {
        s.devices = devices
            .iter()
            .map(|d| {
                let streaming = s
                    .devices
                    .iter()
                    .any(|old| old.local_id == d.local_id && old.streaming);
                DeviceStatus {
                    local_id: d.local_id.clone(),
                    kind: d.kind.clone(),
                    serial: d.serial.clone(),
                    label: d.label.clone(),
                    device_id: None,
                    lease: None,
                    streaming,
                    last_error: None,
                    busy: false,
                }
            })
            .collect();
    });
    check_held(transport, shared, &devices).await;
}

/// `url` as shown in errors and logs: scheme, host, port and path only, so
/// credentials or a query in a service URL never show.
fn display_url(url: &str) -> String {
    let Ok(uri) = url.parse::<tungstenite::http::Uri>() else {
        return "invalid Nexus URL".into();
    };
    let port = uri.port().map(|p| format!(":{p}")).unwrap_or_default();
    format!(
        "{}://{}{port}{}",
        uri.scheme_str().unwrap_or("wss"),
        uri.host().unwrap_or_default(),
        uri.path()
    )
}

/// [`connect`], with the URL named in the error.
async fn connect_named(
    url: &str,
    token: &str,
) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>, String>
{
    connect(url, token)
        .await
        .map_err(|e| format!("{}: {e}", display_url(url)))
}

/// Connects to the tunnel URL with the bearer.
async fn connect(
    url: &str,
    token: &str,
) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>, String>
{
    use tungstenite::client::IntoClientRequest;
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let value = format!("Bearer {token}")
        .parse()
        .map_err(|_| "invalid bearer token".to_string())?;
    req.headers_mut().insert("Authorization", value);
    let connector = scope_core::infra::tls::build_ws_connector(&[]).map_err(|e| e.to_string())?;
    let fut = tokio_tungstenite::connect_async_tls_with_config(req, None, false, Some(connector));
    match tokio::time::timeout(CONNECT_TIMEOUT, fut).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("connect timed out".to_string()),
    }
}

/// Keeps the tunnel to the default fort's Nexus up while the bridge is on:
/// discovers Nexus, refreshes the OIDC bearer when it expires or was rejected,
/// and reconnects with exponential backoff.
pub async fn supervise(
    state: crate::proxy::AppState,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
) {
    supervise_with(state, transport, shared, MIN_BACKOFF).await
}

/// [`supervise`] with the first retry delay (shortened in tests).
async fn supervise_with(
    state: crate::proxy::AppState,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
    min_backoff: Duration,
) {
    let mut enabled = shared.subscribe_enabled();
    let mut backoff = min_backoff;
    let mut last_failed = false;
    let mut failed_connects = 0u32;
    loop {
        if !*enabled.borrow_and_update() {
            shared.update(|s| s.connection = ConnectionState::Disabled);
            let _ = enabled.changed().await;
            backoff = min_backoff;
            continue;
        }
        show_local_devices(&transport, &shared).await;

        let Some(target) = crate::proxy::resolve_direct_target(&state, FORT, NEXUS).await else {
            let signed_in = state
                .store
                .get_oidc_session(FORT)
                .await
                .ok()
                .flatten()
                .is_some();
            shared.update(|s| {
                s.connection = if signed_in {
                    ConnectionState::NoNexus
                } else {
                    ConnectionState::NoSession
                };
            });
            sleep_or_toggle(NOT_READY_RECHECK, &mut enabled).await;
            continue;
        };
        let Some(url) = connect_url(&target.base_url) else {
            shared.update(|s| {
                s.connection = ConnectionState::NoNexus;
                s.error = Some("Nexus has no usable URL".into());
            });
            sleep_or_toggle(NOT_READY_RECHECK, &mut enabled).await;
            continue;
        };
        let cached = crate::proxy::direct_bearer(&state, FORT, &target);
        let token = if crate::desktop_notify::needs_token_refresh(cached.as_deref(), last_failed) {
            crate::proxy::refresh_direct_bearer(&state, FORT, &target)
                .await
                .or(cached)
        } else {
            cached
        };
        let Some(token) = token.filter(|t| !t.is_empty()) else {
            shared.update(|s| s.connection = ConnectionState::NoSession);
            sleep_or_toggle(NOT_READY_RECHECK, &mut enabled).await;
            continue;
        };

        shared.update(|s| s.connection = ConnectionState::Connecting);
        let started = Instant::now();
        let end = match connect_named(&url, &token).await {
            Ok(ws) => {
                failed_connects = 0;
                run_session(
                    ws,
                    transport.clone(),
                    shared.clone(),
                    shared.subscribe_enabled(),
                    Timing::default(),
                )
                .await
            }
            Err(e) => {
                failed_connects = failed_connects.saturating_add(1);
                SessionEnd::Error(e)
            }
        };
        last_failed = matches!(end, SessionEnd::Error(_));
        match end {
            SessionEnd::Disabled => continue,
            SessionEnd::Error(e) => {
                log::warn!("device bridge: tunnel error: {e}");
                shared.update(|s| {
                    s.connection = ConnectionState::Offline;
                    s.error = Some(e);
                });
            }
            SessionEnd::Closed | SessionEnd::Timeout => {
                shared.update(|s| s.connection = ConnectionState::Offline);
            }
        }
        if started.elapsed() >= HEALTHY_CONNECTION {
            backoff = min_backoff;
        }
        sleep_or_toggle(backoff, &mut enabled).await;
        backoff = next_backoff(backoff);
        // Nexus may have moved: ask Pylon again before the next try.
        if failed_connects >= REFRESH_SERVICES_AFTER && *enabled.borrow() {
            crate::auth::refresh_fort_services(&state, FORT).await;
        }
    }
}

// ── Single-host loopback TCP bridge ─────────────────────────────────

fn set_streaming(shared: &BridgeShared, local_id: &str, streaming: bool) {
    shared.update(|s| {
        if let Some(d) = s.devices.iter_mut().find(|d| d.local_id == local_id) {
            d.streaming = streaming;
        }
    });
}

/// Relays one TCP connection to the first attached device that has no active
/// stream: TCP bytes go to the device (framed into ADB packets by the USB
/// transport), device bytes go back unchanged, like `adb connect` over TCP.
async fn relay_tcp(
    mut tcp: TcpStream,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
) {
    let devices = transport.list().await.unwrap_or_default();
    let mut opened = None;
    for d in devices.iter().filter(|d| d.kind == super::ADB_KIND) {
        match open_device(&transport, &d.local_id, OPEN_TIMEOUT).await {
            Ok(link) => {
                opened = Some((d.local_id.clone(), link));
                break;
            }
            // In use by another stream of ours: nothing is wrong with it.
            Err(e)
                if e.kind() == std::io::ErrorKind::ResourceBusy
                    && !super::held_by_other_program(&e) => {}
            Err(e) => {
                log::warn!("device bridge: cannot open {}: {e}", d.local_id);
                shared.set_device_error(&d.local_id, super::open_error_text(&e));
            }
        }
    }
    let Some((local_id, link)) = opened else {
        log::info!("device bridge: local connection refused, no free device attached");
        return;
    };
    shared.set_device_held(&local_id, false);
    set_streaming(&shared, &local_id, true);
    let (mut events, writer) = link.into_parts();
    let (mut rd, mut wr) = tcp.split();
    let mut buf = vec![0u8; 64 * 1024];
    let mut error = None;
    loop {
        tokio::select! {
            n = rd.read(&mut buf) => match n {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if !writer.send(buf[..n].to_vec()).await {
                        // The link reported why before it stopped reading.
                        while let Ok(ev) = events.try_recv() {
                            if let LinkEvent::Closed { error: e, .. } = ev {
                                error = e;
                            }
                        }
                        break;
                    }
                }
            },
            ev = events.recv() => match ev {
                Some(LinkEvent::Data(bytes)) => {
                    shared.clear_device_error(&local_id);
                    if wr.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Some(LinkEvent::Closed { error: e, .. }) => {
                    error = e;
                    break;
                }
                None => break,
            },
        }
    }
    if let Some(error) = error {
        log::warn!("device bridge: local stream to {local_id} failed: {error}");
        shared.set_device_error(&local_id, super::link_error_text(&error));
    }
    drop(writer);
    let _ = tcp.shutdown().await;
    set_streaming(&shared, &local_id, false);
}

/// Accepts local TCP connections (one relay per connection, one per device)
/// until the task is dropped.
pub async fn serve_local_tcp(
    listener: TcpListener,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
) {
    let mut relays = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((tcp, peer)) => {
                    log::info!("device bridge: local connection from {peer}");
                    relays.spawn(relay_tcp(tcp, transport.clone(), shared.clone()));
                }
                Err(e) => {
                    log::warn!("device bridge: local accept failed: {e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            },
            Some(_) = relays.join_next(), if !relays.is_empty() => {}
        }
    }
}

/// Runs the local TCP bridge on `addr` while the kill-switch is on; turning
/// it off stops the listener and drops every relay (releasing the devices).
pub async fn run_local_bridge(
    addr: String,
    transport: Arc<dyn DeviceTransport>,
    shared: Arc<BridgeShared>,
) {
    let mut enabled = shared.subscribe_enabled();
    loop {
        if !*enabled.borrow_and_update() {
            shared.update(|s| s.local_listen = None);
            if enabled.changed().await.is_err() {
                return;
            }
            continue;
        }
        let listener = match TcpListener::bind(&addr).await {
            Ok(l) => l,
            Err(e) => {
                log::warn!("device bridge: cannot listen on {addr}: {e}");
                shared.update(|s| s.local_listen = None);
                sleep_or_toggle(NOT_READY_RECHECK, &mut enabled).await;
                continue;
            }
        };
        let bound = listener
            .local_addr()
            .map(|a| a.to_string())
            .unwrap_or(addr.clone());
        shared.update(|s| s.local_listen = Some(bound));
        let server = serve_local_tcp(listener, transport.clone(), shared.clone());
        tokio::select! {
            _ = server => {}
            _ = async {
                while enabled.changed().await.is_ok() {
                    if !*enabled.borrow_and_update() {
                        break;
                    }
                }
            } => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::fake::*;
    use super::super::usb_adb::adb_header;
    use super::*;
    use std::sync::Mutex;
    use tokio_tungstenite::accept_async;

    fn timing() -> Timing {
        Timing {
            ping: Duration::from_millis(100),
            read_deadline: Duration::from_millis(600),
            device_poll: Duration::from_millis(20),
            open: Duration::from_secs(60),
        }
    }

    fn shared() -> Arc<BridgeShared> {
        Arc::new(BridgeShared::new(true, |_| {}))
    }

    type ServerWs = tokio_tungstenite::WebSocketStream<TcpStream>;

    /// Starts a mock Nexus and a session connected to it; returns the
    /// server-side socket and the session task.
    async fn start(
        transport: Arc<dyn DeviceTransport>,
        shared: Arc<BridgeShared>,
    ) -> (ServerWs, JoinHandle<SessionEnd>) {
        start_with(transport, shared, timing()).await
    }

    async fn start_with(
        transport: Arc<dyn DeviceTransport>,
        shared: Arc<BridgeShared>,
        timing: Timing,
    ) -> (ServerWs, JoinHandle<SessionEnd>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let enabled = shared.subscribe_enabled();
        let client = tokio::spawn(async move {
            let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}{CONNECT_PATH}"))
                .await
                .unwrap();
            run_session(ws, transport, shared, enabled, timing).await
        });
        let (tcp, _) = listener.accept().await.unwrap();
        (accept_async(tcp).await.unwrap(), client)
    }

    /// Next control frame from Scope (skipping pings and data).
    async fn next_control(ws: &mut ServerWs) -> ClientFrame {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("frame in time")
                .expect("socket open")
                .unwrap();
            if let Message::Text(t) = msg {
                return serde_json::from_str(t.as_str()).unwrap();
            }
        }
    }

    async fn next_binary(ws: &mut ServerWs) -> Vec<u8> {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("frame in time")
                .expect("socket open")
                .unwrap();
            match msg {
                Message::Binary(b) => return b.to_vec(),
                Message::Text(t) => panic!("unexpected control frame {t}"),
                _ => {}
            }
        }
    }

    async fn send(ws: &mut ServerWs, v: serde_json::Value) {
        ws.send(Message::text(v.to_string())).await.unwrap();
    }

    async fn wait_for(cond: impl Fn() -> bool) {
        for _ in 0..250 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("condition not reached");
    }

    async fn take_phone(t: &FakeTransport) -> FakePhone {
        for _ in 0..250 {
            if let Some(p) = t.take_phone() {
                return p;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("device was not opened");
    }

    fn register(devices: &[LocalDevice]) -> ClientFrame {
        ClientFrame::Register {
            devices: devices.iter().map(RegisterDevice::from).collect(),
        }
    }

    #[test]
    fn frames_match_the_locked_contract() {
        let f = ClientFrame::Register {
            devices: vec![RegisterDevice::from(&pixel("A"))],
        };
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            serde_json::json!({"type":"register","devices":[{"local_id":"usb:A","kind":"adb","serial":"A","label":"Pixel 5"}]})
        );
        assert_eq!(
            serde_json::to_value(ClientFrame::StreamReady { stream_id: 1 }).unwrap(),
            serde_json::json!({"type":"stream_ready","stream_id":1})
        );
        assert_eq!(
            serde_json::to_value(ClientFrame::StreamClose {
                stream_id: 1,
                reason: CloseReason::Unplugged
            })
            .unwrap(),
            serde_json::json!({"type":"stream_close","stream_id":1,"reason":"unplugged"})
        );
        assert_eq!(
            serde_json::to_value(ClientFrame::StreamClose {
                stream_id: 1,
                reason: CloseReason::Busy
            })
            .unwrap(),
            serde_json::json!({"type":"stream_close","stream_id":1,"reason":"busy"})
        );
        let lease: ServerFrame = serde_json::from_value(serde_json::json!({
            "type":"lease_updated","device_id":"rdev_1",
            "lease":{"lease_id":"l","lessee":"scope-dev","vm_id":"vm","job_id":"j","leased_at":"2026-12-19T00:00:00Z"}
        }))
        .unwrap();
        assert!(
            matches!(lease, ServerFrame::LeaseUpdated { lease: Some(ref l), .. } if l.lessee == "scope-dev")
        );
        let cleared: ServerFrame = serde_json::from_value(
            serde_json::json!({"type":"lease_updated","device_id":"rdev_1","lease":null}),
        )
        .unwrap();
        assert_eq!(
            cleared,
            ServerFrame::LeaseUpdated {
                device_id: "rdev_1".into(),
                lease: None
            }
        );
        let unknown: ServerFrame =
            serde_json::from_value(serde_json::json!({"type":"hello"})).unwrap();
        assert_eq!(unknown, ServerFrame::Unknown);
    }

    #[test]
    fn registered_without_devices_is_an_empty_list() {
        for text in [
            r#"{"type":"registered"}"#,
            r#"{"type":"registered","devices":[]}"#,
        ] {
            assert_eq!(
                serde_json::from_str::<ServerFrame>(text).unwrap(),
                ServerFrame::Registered { devices: vec![] },
                "{text}"
            );
        }
    }

    #[test]
    fn lease_updated_without_a_lease_ends_it() {
        for text in [
            r#"{"type":"lease_updated","device_id":"rdev_1"}"#,
            r#"{"type":"lease_updated","device_id":"rdev_1","lease":null}"#,
        ] {
            assert_eq!(
                serde_json::from_str::<ServerFrame>(text).unwrap(),
                ServerFrame::LeaseUpdated {
                    device_id: "rdev_1".into(),
                    lease: None
                },
                "{text}"
            );
        }
    }

    #[test]
    fn register_names_only_busy_devices_as_busy() {
        let device = RegisterDevice {
            busy: true,
            ..RegisterDevice::from(&pixel("A"))
        };
        assert_eq!(
            serde_json::to_value(&device).unwrap(),
            serde_json::json!({"local_id":"usb:A","kind":"adb","serial":"A","label":"Pixel 5","busy":true})
        );
    }

    #[test]
    fn data_frames_carry_a_big_endian_stream_id_and_are_chunked() {
        let frames = encode_data_frames(0x0102_0304, &[9u8; MAX_FRAME_PAYLOAD + 10]);
        assert_eq!(frames.len(), 2);
        assert_eq!(&frames[0][..4], &[1, 2, 3, 4]);
        assert_eq!(frames[0].len(), 4 + MAX_FRAME_PAYLOAD);
        assert_eq!(frames[1].len(), 4 + 10);
        let (id, payload) = decode_data_frame(&frames[1]).unwrap();
        assert_eq!(id, 0x0102_0304);
        assert_eq!(payload, &[9u8; 10]);
        assert!(decode_data_frame(&[0, 1]).is_none());
    }

    #[test]
    fn connect_url_uses_websocket_schemes() {
        assert_eq!(
            connect_url("https://nexus.example.test/").as_deref(),
            Some("wss://nexus.example.test/v1/remote-devices/connect")
        );
        assert_eq!(
            connect_url("http://127.0.0.1:9600").as_deref(),
            Some("ws://127.0.0.1:9600/v1/remote-devices/connect")
        );
    }

    #[test]
    fn display_url_leaves_out_credentials_and_query() {
        assert_eq!(
            display_url("wss://nexus.example.test:9600/v1/remote-devices/connect"),
            "wss://nexus.example.test:9600/v1/remote-devices/connect"
        );
        assert_eq!(
            display_url("wss://user:hunter2@nexus.example.test/connect?token=hunter2"),
            "wss://nexus.example.test/connect"
        );
        assert_eq!(display_url("wss://bad host/hunter2"), "invalid Nexus URL");
    }

    /// A URL on which nothing listens.
    async fn dead_url() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    }

    #[tokio::test]
    async fn a_failed_connect_names_the_url_but_not_the_token() {
        let url = connect_url(&dead_url().await).unwrap();
        let err = connect_named(&url, "hunter2").await.unwrap_err();
        assert!(err.starts_with(&format!("{url}: ")), "{err}");
        assert!(!err.contains("hunter2"), "{err}");
    }

    #[tokio::test]
    async fn repeated_failures_pick_up_a_moved_nexus() {
        use axum::{routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let service = |base_url: &str| {
            serde_json::json!({
                "name": "nexus", "label": "Nexus", "route": "/nexus",
                "base_url": base_url, "ui": true, "connected": true
            })
        };
        let old = dead_url().await;
        let nexus = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = format!("http://{}", nexus.local_addr().unwrap());

        let pylon = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pylon_url = format!("http://{}", pylon.local_addr().unwrap());
        let list = serde_json::json!({ "services": [service(&new)] });
        let fetches = Arc::new(AtomicUsize::new(0));
        let counter = fetches.clone();
        let app = Router::new().route(
            "/api/services",
            get(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                let list = list.clone();
                async move { Json(list) }
            }),
        );
        tokio::spawn(async move { axum::serve(pylon, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let store = scope_core::open_store(":memory:").await.unwrap();
        let state =
            crate::proxy::AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        let session = serde_json::from_value(serde_json::json!({
            "fort_name": FORT, "server_url": pylon_url, "issuer_url": pylon_url,
            "client_id": "c", "redirect_uri": "workfort://auth/callback",
            "pylon_url": pylon_url, "oidc_token": "oidc"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&session).await.unwrap();
        state.set_discovered_services(FORT, vec![serde_json::from_value(service(&old)).unwrap()]);

        let errors = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = errors.clone();
        let shared = Arc::new(BridgeShared::new(true, move |s| {
            if let Some(e) = &s.error {
                seen.lock().unwrap().push(e.clone());
            }
        }));
        let transport: Arc<dyn DeviceTransport> = Arc::new(FakeTransport::with(vec![pixel("A")]));
        let bridge = tokio::spawn(supervise_with(
            state,
            transport,
            shared,
            Duration::from_millis(10),
        ));

        let (tcp, _) = tokio::time::timeout(Duration::from_secs(10), nexus.accept())
            .await
            .expect("the bridge moves to the new URL")
            .unwrap();
        let mut ws = accept_async(tcp).await.unwrap();
        assert!(matches!(
            next_control(&mut ws).await,
            ClientFrame::Register { .. }
        ));
        assert_eq!(fetches.load(Ordering::SeqCst), 1);
        let old_url = connect_url(&old).unwrap();
        let errors = errors.lock().unwrap().clone();
        assert!(!errors.is_empty());
        assert!(errors.iter().all(|e| e.starts_with(&old_url)), "{errors:?}");
        bridge.abort();
    }

    #[tokio::test]
    async fn full_lease_and_stream_lifecycle() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        let transport: Arc<dyn DeviceTransport> = fake.clone();
        let shared = shared();
        let (mut ws, session) = start(transport, shared.clone()).await;

        // register -> registered -> lease_updated.
        assert_eq!(next_control(&mut ws).await, register(&[pixel("A")]));
        send(&mut ws, serde_json::json!({"type":"registered","devices":[{"id":"rdev_1","local_id":"usb:A","kind":"adb","serial":"A"}]})).await;
        send(&mut ws, serde_json::json!({"type":"lease_updated","device_id":"rdev_1","lease":{"lease_id":"l1","lessee":"scope-dev","vm_id":"vm_1","expires_at":"2026-12-24T14:30:00Z","lent_by":"kazw"}})).await;
        wait_for(|| {
            shared
                .status()
                .devices
                .first()
                .and_then(|d| d.lease.as_ref())
                .is_some()
        })
        .await;
        let st = shared.status();
        assert_eq!(st.connection, ConnectionState::Connected);
        assert_eq!(st.devices[0].device_id.as_deref(), Some("rdev_1"));
        assert_eq!(
            super::super::tray_phone_label(&st.devices[0], None),
            "Pixel 5: lent to scope-dev"
        );
        let lease = st.devices[0].lease.as_ref().unwrap();
        assert_eq!(lease.lent_by.as_deref(), Some("kazw"));
        assert_eq!(lease.expires_at.as_deref(), Some("2026-12-24T14:30:00Z"));

        // stream_open -> claim -> stream_ready.
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":7,"device_id":"rdev_1"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 7 }
        );
        let mut phone = take_phone(&fake).await;
        assert_eq!(phone.local_id, "usb:A");
        wait_for(|| shared.status().devices[0].streaming).await;

        // Binary relay both ways.
        let mut cnxn = adb_header(b"CNXN", 0x0100_0001, 256 * 1024, b"host::\0").to_vec();
        cnxn.extend_from_slice(b"host::\0");
        let mut frame = 7u32.to_be_bytes().to_vec();
        frame.extend_from_slice(&cnxn);
        ws.send(Message::Binary(frame.into())).await.unwrap();
        assert_eq!(phone.from_host.recv().await.unwrap(), cnxn);
        phone
            .to_host
            .send(LinkEvent::Data(b"device-reply".to_vec()))
            .await
            .unwrap();
        let got = next_binary(&mut ws).await;
        assert_eq!(decode_data_frame(&got).unwrap(), (7, &b"device-reply"[..]));

        // A second stream to the same device is refused.
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":8,"device_id":"rdev_1"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 8,
                reason: CloseReason::Error
            }
        );

        // Nexus closes the stream: the link is released.
        send(
            &mut ws,
            serde_json::json!({"type":"stream_close","stream_id":7,"reason":"eof"}),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(5), &mut phone.closed)
            .await
            .unwrap()
            .ok();
        wait_for(|| !shared.status().devices[0].streaming).await;

        // Reopen works (fresh claim / reset for a new CNXN), then the device
        // ends the stream itself.
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":9,"device_id":"rdev_1"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 9 }
        );
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Closed {
                reason: CloseReason::Eof,
                error: None,
            })
            .await
            .unwrap();
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 9,
                reason: CloseReason::Eof
            }
        );
        assert_eq!(*fake.opens.lock().unwrap(), 2);

        // Lease revoked.
        send(
            &mut ws,
            serde_json::json!({"type":"lease_updated","device_id":"rdev_1","lease":null}),
        )
        .await;
        wait_for(|| shared.status().devices[0].lease.is_none()).await;

        // Nexus closes the socket: the session ends and registrations clear.
        ws.close(None).await.unwrap();
        let end = tokio::time::timeout(Duration::from_secs(5), session)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(end, SessionEnd::Closed);
        assert!(shared.status().devices[0].device_id.is_none());
    }

    #[tokio::test]
    async fn unplug_mid_stream_closes_it_and_re_registers() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A"), pixel("B")]));
        let transport: Arc<dyn DeviceTransport> = fake.clone();
        let shared = shared();
        let (mut ws, _session) = start(transport, shared.clone()).await;
        assert_eq!(
            next_control(&mut ws).await,
            register(&[pixel("A"), pixel("B")])
        );
        send(&mut ws, serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"},{"id":"rdev_b","serial":"B"}]})).await;
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":1,"device_id":"rdev_a"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 1 }
        );
        let mut phone = take_phone(&fake).await;

        // Unplug A: a new full list, then the stream closes as unplugged.
        fake.devices.lock().unwrap().remove(0);
        assert_eq!(next_control(&mut ws).await, register(&[pixel("B")]));
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 1,
                reason: CloseReason::Unplugged
            }
        );
        tokio::time::timeout(Duration::from_secs(5), &mut phone.closed)
            .await
            .unwrap()
            .ok();
        wait_for(|| shared.status().devices.len() == 1).await;
        // B was matched by serial (no local_id echoed).
        assert_eq!(
            shared.status().devices[0].device_id.as_deref(),
            Some("rdev_b")
        );

        // Opening a device that is gone fails cleanly.
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":2,"device_id":"rdev_a"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 2,
                reason: CloseReason::Error
            }
        );
    }

    #[tokio::test]
    async fn usb_unplug_reported_by_the_link_closes_the_stream() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        let shared = shared();
        let (mut ws, _session) = start(fake.clone(), shared.clone()).await;
        next_control(&mut ws).await;
        send(
            &mut ws,
            serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"}]}),
        )
        .await;
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":3,"device_id":"rdev_a"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 3 }
        );
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Closed {
                reason: CloseReason::Unplugged,
                error: None,
            })
            .await
            .unwrap();
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 3,
                reason: CloseReason::Unplugged
            }
        );
    }

    #[tokio::test]
    async fn open_and_transfer_errors_stay_on_the_device_until_it_answers() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        *fake.open_error.lock().unwrap() =
            Some((std::io::ErrorKind::PermissionDenied, "denied".into()));
        let shared = shared();
        let (mut ws, _session) = start(fake.clone(), shared.clone()).await;
        next_control(&mut ws).await;
        send(
            &mut ws,
            serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"}]}),
        )
        .await;
        let open =
            |id: u32| serde_json::json!({"type":"stream_open","stream_id":id,"device_id":"rdev_a"});
        let error = || shared.status().devices[0].last_error.clone();

        // The open fails: Nexus only learns `error`, the row says why.
        send(&mut ws, open(1)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 1,
                reason: CloseReason::Error
            }
        );
        let denied = super::super::open_error_text(&std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "denied",
        ));
        assert_eq!(error(), Some(denied.clone()));
        // Device polls rebuild the list and keep it.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(error(), Some(denied));

        // The open works, then the first transfer fails.
        *fake.open_error.lock().unwrap() = None;
        send(&mut ws, open(2)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 2 }
        );
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Closed {
                reason: CloseReason::Error,
                error: Some("USB write failed: endpoint stalled".into()),
            })
            .await
            .unwrap();
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 2,
                reason: CloseReason::Error
            }
        );
        assert_eq!(
            error().as_deref(),
            Some("Lost the connection to the phone: USB write failed: endpoint stalled")
        );

        // The phone answers: the error goes away.
        send(&mut ws, open(3)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 3 }
        );
        assert!(error().is_some());
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Data(b"CNXN".to_vec()))
            .await
            .unwrap();
        next_binary(&mut ws).await;
        assert_eq!(error(), None);
    }

    /// A session with one registered phone whose opens hang.
    async fn start_stalled(
        timing: Timing,
    ) -> (
        Arc<FakeTransport>,
        Arc<BridgeShared>,
        ServerWs,
        JoinHandle<SessionEnd>,
    ) {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        *fake.stall.lock().unwrap() = true;
        let transport = Arc::new(super::super::ExclusiveTransport::new(FakeTransportRef(
            fake.clone(),
        )));
        let shared = shared();
        let (mut ws, session) = start_with(transport, shared.clone(), timing).await;
        next_control(&mut ws).await;
        send(
            &mut ws,
            serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"}]}),
        )
        .await;
        (fake, shared, ws, session)
    }

    fn stream_open(stream_id: u32) -> serde_json::Value {
        serde_json::json!({"type":"stream_open","stream_id":stream_id,"device_id":"rdev_a"})
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_a_stream_cancels_its_open() {
        let (fake, _shared, mut ws, _session) = start_stalled(timing()).await;
        // Several rounds, as the next open races with the cancelled one.
        for round in 1..=20 {
            send(&mut ws, stream_open(round)).await;
            wait_for(|| *fake.stalled.lock().unwrap() == round).await;
            if round == 20 {
                *fake.stall.lock().unwrap() = false;
            }
            send(
                &mut ws,
                serde_json::json!({"type":"stream_close","stream_id":round,"reason":"error"}),
            )
            .await;
        }
        send(&mut ws, stream_open(21)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 21 }
        );
    }

    #[tokio::test]
    async fn a_stalled_open_times_out_and_frees_the_device() {
        let (fake, shared, mut ws, _session) = start_stalled(Timing {
            open: Duration::from_millis(100),
            ..timing()
        })
        .await;
        send(&mut ws, stream_open(1)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamClose {
                stream_id: 1,
                reason: CloseReason::Error
            }
        );
        assert_eq!(
            shared.status().devices[0].last_error.as_deref(),
            Some("Can't open the phone: opening the USB device timed out")
        );
        *fake.stall.lock().unwrap() = false;
        send(&mut ws, stream_open(2)).await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 2 }
        );
    }

    #[tokio::test]
    async fn a_phone_held_by_another_program_is_marked_before_and_after_a_stream() {
        for can_tell in [true, false] {
            let fake = Arc::new(FakeTransport {
                can_tell,
                ..FakeTransport::with(vec![pixel("A")])
            });
            *fake.held.lock().unwrap() = true;
            let shared = shared();
            let (mut ws, _session) = start(fake.clone(), shared.clone()).await;
            let registered = |busy| ClientFrame::Register {
                devices: vec![RegisterDevice {
                    busy,
                    ..RegisterDevice::from(&pixel("A"))
                }],
            };
            assert_eq!(next_control(&mut ws).await, registered(can_tell));
            send(
                &mut ws,
                serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"}]}),
            )
            .await;
            wait_for(|| {
                let st = shared.status();
                st.devices.first().is_some_and(|d| d.device_id.is_some())
            })
            .await;
            let busy = || shared.status().devices[0].busy;
            // Marked with no lease and no stream, where we can tell.
            assert_eq!(busy(), can_tell);

            send(
                &mut ws,
                serde_json::json!({"type":"stream_open","stream_id":1,"device_id":"rdev_a"}),
            )
            .await;
            assert_eq!(
                next_control(&mut ws).await,
                ClientFrame::StreamClose {
                    stream_id: 1,
                    reason: CloseReason::Busy
                }
            );
            assert!(busy());
            assert_eq!(
                shared.status().devices[0].last_error.as_deref(),
                Some(super::super::BUSY_TEXT)
            );

            if !can_tell {
                assert_eq!(next_control(&mut ws).await, registered(true));
            }

            // The other program lets go: noticed at once where we can tell,
            // else when the next stream opens. Nexus hears about it.
            *fake.held.lock().unwrap() = false;
            if can_tell {
                assert_eq!(next_control(&mut ws).await, registered(false));
                assert!(!busy());
            }
            send(
                &mut ws,
                serde_json::json!({"type":"stream_open","stream_id":2,"device_id":"rdev_a"}),
            )
            .await;
            assert_eq!(
                next_control(&mut ws).await,
                ClientFrame::StreamReady { stream_id: 2 }
            );
            if !can_tell {
                assert_eq!(next_control(&mut ws).await, registered(false));
            }
            assert!(!busy());
        }
    }

    #[tokio::test]
    async fn local_bridge_marks_a_phone_held_by_another_program() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        *fake.held.lock().unwrap() = true;
        let shared = shared();
        let transport: Arc<dyn DeviceTransport> = fake.clone();
        show_local_devices(&transport, &shared).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_local_tcp(listener, transport, shared.clone()));
        let _refused = TcpStream::connect(addr).await.unwrap();
        wait_for(|| shared.status().devices[0].busy).await;
        server.abort();
    }

    #[tokio::test]
    async fn local_bridge_keeps_open_and_transfer_errors() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        *fake.open_error.lock().unwrap() = Some((std::io::ErrorKind::Other, "busy".into()));
        let shared = shared();
        let transport: Arc<dyn DeviceTransport> = fake.clone();
        show_local_devices(&transport, &shared).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_local_tcp(listener, transport, shared.clone()));
        let error = || shared.status().devices[0].last_error.clone();

        let _refused = TcpStream::connect(addr).await.unwrap();
        wait_for(|| error().as_deref() == Some("Can't open the phone: busy")).await;

        *fake.open_error.lock().unwrap() = None;
        let _client = TcpStream::connect(addr).await.unwrap();
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Closed {
                reason: CloseReason::Error,
                error: Some("stalled".into()),
            })
            .await
            .unwrap();
        wait_for(|| error().as_deref() == Some("Lost the connection to the phone: stalled")).await;
        server.abort();
    }

    #[tokio::test]
    async fn kill_switch_closes_the_socket_and_releases_usb() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        let shared = shared();
        let (mut ws, session) = start(fake.clone(), shared.clone()).await;
        next_control(&mut ws).await;
        send(
            &mut ws,
            serde_json::json!({"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A"}]}),
        )
        .await;
        send(&mut ws, serde_json::json!({"type":"lease_updated","device_id":"rdev_a","lease":{"lease_id":"l","lessee":"ci"}})).await;
        send(
            &mut ws,
            serde_json::json!({"type":"stream_open","stream_id":1,"device_id":"rdev_a"}),
        )
        .await;
        assert_eq!(
            next_control(&mut ws).await,
            ClientFrame::StreamReady { stream_id: 1 }
        );
        let mut phone = take_phone(&fake).await;

        shared.set_enabled(false);
        let end = tokio::time::timeout(Duration::from_secs(5), session)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(end, SessionEnd::Disabled);
        // The USB link was closed and Nexus saw the socket close.
        tokio::time::timeout(Duration::from_secs(5), &mut phone.closed)
            .await
            .unwrap()
            .ok();
        let closed = loop {
            match tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .unwrap()
            {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break true,
                Some(Ok(_)) => {}
            }
        };
        assert!(closed);
        let st = shared.status();
        assert_eq!(st.connection, ConnectionState::Disabled);
        assert!(st.devices.iter().all(|d| d.lease.is_none() && !d.streaming));
    }

    #[tokio::test]
    async fn silent_nexus_hits_the_read_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shared = shared();
        let enabled = shared.subscribe_enabled();
        let fake: Arc<dyn DeviceTransport> = Arc::new(FakeTransport::default());
        let client = tokio::spawn(async move {
            let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/"))
                .await
                .unwrap();
            run_session(ws, fake, shared, enabled, timing()).await
        });
        // Accept the TCP connection and finish the handshake, then never read
        // (so pings are never answered).
        let (tcp, _) = listener.accept().await.unwrap();
        let _ws = accept_async(tcp).await.unwrap();
        let end = tokio::time::timeout(Duration::from_secs(5), client)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(end, SessionEnd::Timeout);
    }

    #[tokio::test]
    async fn pings_are_sent_on_schedule() {
        let shared = shared();
        let (mut ws, _session) = start(Arc::new(FakeTransport::default()), shared).await;
        next_control(&mut ws).await;
        let got_ping = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(Ok(Message::Ping(_))) = ws.next().await {
                    return true;
                }
            }
        })
        .await
        .unwrap();
        assert!(got_ping);
    }

    #[tokio::test]
    async fn local_tcp_bridge_relays_raw_adb_bytes() {
        let fake = Arc::new(FakeTransport::with(vec![pixel("A")]));
        let transport: Arc<dyn DeviceTransport> = Arc::new(super::super::ExclusiveTransport::new(
            FakeTransportRef(fake.clone()),
        ));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let shared = Arc::new(BridgeShared::new(true, move |s| {
            sink.lock().unwrap().push(s.clone())
        }));
        shared.update(|s| {
            s.devices = vec![DeviceStatus {
                local_id: "usb:A".into(),
                kind: "adb".into(),
                serial: "A".into(),
                label: "Pixel 5".into(),
                device_id: None,
                lease: None,
                streaming: false,
                last_error: None,
                busy: false,
            }]
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_local_tcp(listener, transport, shared.clone()));

        let mut client = TcpStream::connect(addr).await.unwrap();
        let mut cnxn = adb_header(b"CNXN", 0x0100_0001, 4096, b"host::\0").to_vec();
        cnxn.extend_from_slice(b"host::\0");
        client.write_all(&cnxn).await.unwrap();
        let mut phone = take_phone(&fake).await;
        let mut got = Vec::new();
        while got.len() < cnxn.len() {
            got.extend(phone.from_host.recv().await.unwrap());
        }
        assert_eq!(got, cnxn);
        wait_for(|| shared.status().devices[0].streaming).await;

        phone
            .to_host
            .send(LinkEvent::Data(b"reply".to_vec()))
            .await
            .unwrap();
        let mut buf = [0u8; 5];
        client.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"reply");

        // A second client gets no device while the first holds it.
        let mut second = TcpStream::connect(addr).await.unwrap();
        let mut one = [0u8; 1];
        let n = tokio::time::timeout(Duration::from_secs(5), second.read(&mut one))
            .await
            .unwrap()
            .unwrap_or(0);
        assert_eq!(n, 0);

        // Closing the client releases the device.
        drop(client);
        tokio::time::timeout(Duration::from_secs(5), &mut phone.closed)
            .await
            .unwrap()
            .ok();
        wait_for(|| !shared.status().devices[0].streaming).await;

        // Unplug while relaying: the TCP connection ends.
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(&cnxn).await.unwrap();
        let phone = take_phone(&fake).await;
        phone
            .to_host
            .send(LinkEvent::Closed {
                reason: CloseReason::Unplugged,
                error: None,
            })
            .await
            .unwrap();
        let n = tokio::time::timeout(Duration::from_secs(5), client.read(&mut one))
            .await
            .unwrap()
            .unwrap_or(0);
        assert_eq!(n, 0);
        server.abort();
    }

    /// Shares one [`FakeTransport`] between the test and an
    /// [`super::super::ExclusiveTransport`].
    struct FakeTransportRef(Arc<FakeTransport>);

    #[async_trait::async_trait]
    impl DeviceTransport for FakeTransportRef {
        async fn list(&self) -> std::io::Result<Vec<LocalDevice>> {
            self.0.list().await
        }
        async fn open(&self, local_id: &str) -> std::io::Result<super::super::DeviceLink> {
            self.0.open(local_id).await
        }
        async fn held_by_other(&self, local_id: &str) -> Option<bool> {
            self.0.held_by_other(local_id).await
        }
    }
}
