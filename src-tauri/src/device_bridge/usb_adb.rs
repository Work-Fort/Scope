//! Pure-Rust USB ADB transport (`nusb`: no libusb, no host `adb`).
//!
//! - [`is_adb_interface`] picks the ADB interface (vendor class `0xFF`,
//!   subclass `0x42`, protocol `0x01`) with one bulk IN and one bulk OUT
//!   endpoint.
//! - [`AdbFramer`] cuts the raw byte stream coming from the tunnel (the same
//!   bytes `adb` sends over TCP) into ADB packets: a 24-byte header plus
//!   `data_length` payload bytes. [`usb_out_transfers`] turns one packet into
//!   the bulk OUT transfers `adbd` expects: the header, the payload, and a
//!   zero-length packet (ZLP) whenever a transfer is an exact multiple of the
//!   endpoint's `wMaxPacketSize` (64 / 512 / 1024), so the device sees where
//!   it ends.
//! - Bytes read from bulk IN are passed through unchanged (ZLPs dropped): the
//!   remote `adb` parses the packets itself.
//! - Opening a link claims the interface (detaching a kernel driver on Linux);
//!   the client's `CNXN` then resets the ADB session, without a physical
//!   replug. Closing it cancels the pending reads and releases the interface.

use std::io;
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{mpsc, oneshot};

use super::{DeviceLink, DeviceTransport, HeldByOtherProgram, LinkEvent, LocalDevice, ADB_KIND};

/// USB interface class / subclass / protocol of the ADB interface.
pub const ADB_CLASS: u8 = 0xFF;
pub const ADB_SUBCLASS: u8 = 0x42;
pub const ADB_PROTOCOL: u8 = 0x01;

/// Length of an ADB packet header (`amessage`).
pub const ADB_HEADER_LEN: usize = 24;

/// Largest payload accepted from the tunnel (adb's `MAX_PAYLOAD` is 1 MiB).
pub const MAX_ADB_PAYLOAD: usize = 1024 * 1024;

/// Size of each bulk IN transfer: a multiple of every `wMaxPacketSize`.
const IN_TRANSFER_SIZE: usize = 16 * 1024;
/// Bulk IN transfers kept in flight.
const IN_TRANSFERS: usize = 4;

/// Whether an interface's class triple is ADB's.
pub fn is_adb_interface(class: u8, subclass: u8, protocol: u8) -> bool {
    class == ADB_CLASS && subclass == ADB_SUBCLASS && protocol == ADB_PROTOCOL
}

/// One ADB packet: its 24-byte header and payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdbPacket {
    pub header: [u8; ADB_HEADER_LEN],
    pub payload: Vec<u8>,
}

#[cfg(test)]
impl AdbPacket {
    /// The packet's command (`CNXN`, `OPEN`, `WRTE`, ...) as little-endian u32.
    pub fn command(&self) -> u32 {
        u32::from_le_bytes(self.header[0..4].try_into().unwrap())
    }
}

/// Error for a byte stream that is not ADB packets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    /// `magic` is not `command ^ 0xffffffff`.
    BadMagic,
    /// `data_length` is larger than [`MAX_ADB_PAYLOAD`].
    PayloadTooLarge(usize),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameError::BadMagic => write!(f, "ADB header has a bad magic"),
            FrameError::PayloadTooLarge(n) => write!(f, "ADB payload of {n} bytes is too large"),
        }
    }
}

/// Builds an ADB header (tests).
#[cfg(test)]
pub fn adb_header(command: &[u8; 4], arg0: u32, arg1: u32, payload: &[u8]) -> [u8; ADB_HEADER_LEN] {
    let cmd = u32::from_le_bytes(*command);
    let check = payload
        .iter()
        .map(|b| u32::from(*b))
        .fold(0u32, u32::wrapping_add);
    let mut h = [0u8; ADB_HEADER_LEN];
    h[0..4].copy_from_slice(&cmd.to_le_bytes());
    h[4..8].copy_from_slice(&arg0.to_le_bytes());
    h[8..12].copy_from_slice(&arg1.to_le_bytes());
    h[12..16].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    h[16..20].copy_from_slice(&check.to_le_bytes());
    h[20..24].copy_from_slice(&(cmd ^ 0xffff_ffff).to_le_bytes());
    h
}

/// Splits a byte stream into complete ADB packets, buffering partial ones.
#[derive(Debug, Default)]
pub struct AdbFramer {
    buf: Vec<u8>,
}

impl AdbFramer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Bytes buffered for the next, still incomplete, packet.
    #[cfg(test)]
    pub fn pending(&self) -> usize {
        self.buf.len()
    }

    /// Appends `data` and returns every packet completed by it.
    pub fn push(&mut self, data: &[u8]) -> Result<Vec<AdbPacket>, FrameError> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        let mut at = 0;
        while self.buf.len() - at >= ADB_HEADER_LEN {
            let h = &self.buf[at..at + ADB_HEADER_LEN];
            let word = |i: usize| u32::from_le_bytes(h[i..i + 4].try_into().unwrap());
            if word(20) != word(0) ^ 0xffff_ffff {
                return Err(FrameError::BadMagic);
            }
            let len = word(12) as usize;
            if len > MAX_ADB_PAYLOAD {
                return Err(FrameError::PayloadTooLarge(len));
            }
            if self.buf.len() - at < ADB_HEADER_LEN + len {
                break;
            }
            let mut header = [0u8; ADB_HEADER_LEN];
            header.copy_from_slice(h);
            let start = at + ADB_HEADER_LEN;
            out.push(AdbPacket {
                header,
                payload: self.buf[start..start + len].to_vec(),
            });
            at = start + len;
        }
        self.buf.drain(..at);
        Ok(out)
    }
}

/// Whether a bulk OUT transfer of `len` bytes needs a trailing ZLP.
pub fn needs_zlp(len: usize, max_packet_size: usize) -> bool {
    len > 0 && max_packet_size > 0 && len.is_multiple_of(max_packet_size)
}

/// The bulk OUT transfers for one packet: the header, then the payload (if
/// any), each followed by an empty transfer (ZLP) when its length is an exact
/// multiple of `max_packet_size`.
pub fn usb_out_transfers(packet: &AdbPacket, max_packet_size: usize) -> Vec<Vec<u8>> {
    let mut out = vec![packet.header.to_vec()];
    if needs_zlp(ADB_HEADER_LEN, max_packet_size) {
        out.push(Vec::new());
    }
    if !packet.payload.is_empty() {
        out.push(packet.payload.clone());
        if needs_zlp(packet.payload.len(), max_packet_size) {
            out.push(Vec::new());
        }
    }
    out
}

// ── nusb transport ──────────────────────────────────────────────────

/// Real USB devices through `nusb`.
#[derive(Debug, Default)]
pub struct UsbAdbTransport;

/// Stable id of a USB ADB device: its serial when it reports one, else its
/// bus position.
fn local_id_for(serial: Option<&str>, info: &nusb::DeviceInfo) -> String {
    match serial.filter(|s| !s.trim().is_empty()) {
        Some(s) => format!("usb:{}", s.trim()),
        None => format!(
            "usb:{:04x}:{:04x}@{}",
            info.vendor_id(),
            info.product_id(),
            info.device_address()
        ),
    }
}

fn adb_interface_number(info: &nusb::DeviceInfo) -> Option<u8> {
    info.interfaces()
        .find(|i| is_adb_interface(i.class(), i.subclass(), i.protocol()))
        .map(|i| i.interface_number())
}

async fn find_device(local_id: &str) -> io::Result<nusb::DeviceInfo> {
    nusb::list_devices()
        .await
        .map_err(io::Error::other)?
        .filter(|d| adb_interface_number(d).is_some())
        .find(|d| local_id_for(d.serial_number(), d) == local_id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "device is not attached"))
}

/// Whether another program holds what `e` could not open or claim.
fn is_in_use(e: &nusb::Error) -> bool {
    // WinUSB allows one program per device; the next one gets
    // ERROR_ACCESS_DENIED or ERROR_SHARING_VIOLATION, which nusb calls `Other`.
    e.kind() == nusb::ErrorKind::Busy
        || (cfg!(target_os = "windows") && matches!(e.os_error(), Some(5 | 32)))
}

/// Names the step that failed and keeps the error kinds the bridge acts on
/// (`io::Error::other` would hide a refused permission).
fn usb_error(step: &str, e: nusb::Error) -> io::Error {
    let message = format!("{step}: {e}");
    // Our own streams never get here twice (`ExclusiveTransport`), so another
    // program, such as a host `adb server`, holds the phone.
    if is_in_use(&e) {
        return io::Error::new(io::ErrorKind::ResourceBusy, HeldByOtherProgram(message));
    }
    let kind = match e.kind() {
        nusb::ErrorKind::PermissionDenied => io::ErrorKind::PermissionDenied,
        nusb::ErrorKind::Disconnected => io::ErrorKind::NotFound,
        _ => io::ErrorKind::Other,
    };
    io::Error::new(kind, message)
}

/// Whether a program holds a USB interface through usbfs, from the driver bound
/// to it in sysfs: `<device>/<device>:<configuration>.<interface>/driver`.
/// Only reads links, so it neither claims nor disturbs the interface.
#[cfg(any(target_os = "linux", all(unix, test)))]
fn claimed_through_usbfs(device: &std::path::Path, interface: u8) -> Option<bool> {
    let prefix = format!("{}:", device.file_name()?.to_str()?);
    let suffix = format!(".{interface}");
    let dir = std::fs::read_dir(device).ok()?.flatten().find(|e| {
        let name = e.file_name();
        name.to_str()
            .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(&suffix))
    })?;
    match std::fs::read_link(dir.path().join("driver")) {
        Ok(driver) => Some(driver.file_name().is_some_and(|n| n == "usbfs")),
        // No driver bound: free.
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

#[async_trait]
impl DeviceTransport for UsbAdbTransport {
    async fn list(&self) -> io::Result<Vec<LocalDevice>> {
        let devices = nusb::list_devices().await.map_err(io::Error::other)?;
        let mut out: Vec<LocalDevice> = devices
            .filter(|d| adb_interface_number(d).is_some())
            .map(|d| {
                let serial = d.serial_number().map(|s| s.trim().to_string());
                let label = d
                    .product_string()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Android device")
                    .to_string();
                LocalDevice {
                    local_id: local_id_for(serial.as_deref(), &d),
                    kind: ADB_KIND.to_string(),
                    serial: serial.unwrap_or_default(),
                    label,
                }
            })
            .collect();
        out.sort_by(|a, b| a.local_id.cmp(&b.local_id));
        Ok(out)
    }

    async fn open(&self, local_id: &str) -> io::Result<DeviceLink> {
        let info = find_device(local_id).await?;
        let number = adb_interface_number(&info)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no ADB interface"))?;
        let device = info
            .open()
            .await
            .map_err(|e| usb_error("open USB device", e))?;
        let interface = device
            .detach_and_claim_interface(number)
            .await
            .map_err(|e| usb_error("claim ADB interface", e))?;
        let desc = interface
            .descriptor()
            .ok_or_else(|| io::Error::other("ADB interface has no descriptor"))?;
        let mut ep_in = None;
        let mut ep_out = None;
        for ep in desc.endpoints() {
            if ep.transfer_type() != nusb::descriptors::TransferType::Bulk {
                continue;
            }
            match ep.direction() {
                nusb::transfer::Direction::In => ep_in = ep_in.or(Some(ep.address())),
                nusb::transfer::Direction::Out => ep_out = ep_out.or(Some(ep.address())),
            }
        }
        let (Some(in_addr), Some(out_addr)) = (ep_in, ep_out) else {
            return Err(io::Error::other("ADB interface lacks bulk endpoints"));
        };
        let reader = interface
            .endpoint::<nusb::transfer::Bulk, nusb::transfer::In>(in_addr)
            .map_err(|e| usb_error("open bulk IN endpoint", e))?;
        let writer = interface
            .endpoint::<nusb::transfer::Bulk, nusb::transfer::Out>(out_addr)
            .map_err(|e| usb_error("open bulk OUT endpoint", e))?;
        // No `clear_halt()` here on purpose: the endpoints are not halted, some
        // phones (Samsung) are reported to hang on it then, and `CNXN` already
        // resets the previous lessee's ADB session.
        drop(interface);

        let (event_tx, event_rx) = mpsc::channel(64);
        let (data_tx, data_rx) = mpsc::channel::<Vec<u8>>(64);
        let (close_tx, close_rx) = oneshot::channel::<()>();
        tokio::spawn(read_loop(reader, event_tx.clone(), close_rx));
        tokio::spawn(write_loop(writer, data_rx, event_tx));
        Ok(DeviceLink::new(event_rx, data_tx, close_tx))
    }

    #[cfg(target_os = "linux")]
    async fn held_by_other(&self, local_id: &str) -> Option<bool> {
        let info = find_device(local_id).await.ok()?;
        claimed_through_usbfs(info.sysfs_path(), adb_interface_number(&info)?)
    }

    /// Only a claim would tell here, and that could take the phone from a
    /// program that is just starting to use it.
    #[cfg(not(target_os = "linux"))]
    async fn held_by_other(&self, _local_id: &str) -> Option<bool> {
        None
    }
}

/// The event for a failed bulk transfer on `endpoint`.
fn transfer_failed(action: &str, endpoint: u8, err: nusb::transfer::TransferError) -> LinkEvent {
    LinkEvent::Closed {
        reason: match err {
            nusb::transfer::TransferError::Disconnected => super::CloseReason::Unplugged,
            _ => super::CloseReason::Error,
        },
        error: Some(format!(
            "USB {action} on endpoint {endpoint:#04x} failed: {err}"
        )),
    }
}

/// The event for bytes from the fort that are not ADB packets, which never
/// reach `endpoint`.
fn frame_failed(endpoint: u8, err: &FrameError) -> LinkEvent {
    LinkEvent::Closed {
        reason: super::CloseReason::Error,
        error: Some(format!("bad data for USB endpoint {endpoint:#04x}: {err}")),
    }
}

/// Reads bulk IN until the link is closed (dropped) or the device fails.
async fn read_loop(
    mut ep: nusb::Endpoint<nusb::transfer::Bulk, nusb::transfer::In>,
    events: mpsc::Sender<LinkEvent>,
    mut close: oneshot::Receiver<()>,
) {
    for _ in 0..IN_TRANSFERS {
        let buf = ep.allocate(IN_TRANSFER_SIZE);
        ep.submit(buf);
    }
    let failure = loop {
        tokio::select! {
            _ = &mut close => break None,
            c = ep.next_complete() => {
                match c.status {
                    Ok(()) => {
                        if !c.buffer.is_empty()
                            && events.send(LinkEvent::Data(c.buffer[..].to_vec())).await.is_err()
                        {
                            break None;
                        }
                        let mut buf = c.buffer;
                        buf.clear();
                        buf.set_requested_len(IN_TRANSFER_SIZE);
                        ep.submit(buf);
                    }
                    Err(e) => break Some(transfer_failed("read", ep.endpoint_address(), e)),
                }
            }
        }
    };
    // Abort the pending reads and wait for them before the endpoint (and with
    // it the claimed interface) is released.
    ep.cancel_all();
    while ep.pending() > 0 {
        if tokio::time::timeout(Duration::from_secs(2), ep.next_complete())
            .await
            .is_err()
        {
            log::warn!("device bridge: USB reads did not cancel in time");
            break;
        }
    }
    if let Some(failure) = failure {
        let _ = events.send(failure).await;
    }
}

/// Frames tunnel bytes into ADB packets and writes them to bulk OUT.
async fn write_loop(
    mut ep: nusb::Endpoint<nusb::transfer::Bulk, nusb::transfer::Out>,
    mut data: mpsc::Receiver<Vec<u8>>,
    events: mpsc::Sender<LinkEvent>,
) {
    let mps = ep.max_packet_size();
    let mut framer = AdbFramer::new();
    while let Some(chunk) = data.recv().await {
        let packets = match framer.push(&chunk) {
            Ok(p) => p,
            Err(e) => {
                let _ = events.send(frame_failed(ep.endpoint_address(), &e)).await;
                return;
            }
        };
        for packet in packets {
            for transfer in usb_out_transfers(&packet, mps) {
                let mut buf = nusb::transfer::Buffer::new(transfer.len());
                buf.extend_from_slice(&transfer);
                ep.submit(buf);
                if let Err(e) = ep.next_complete().await.status {
                    let action = format!("write of {} bytes", transfer.len());
                    let _ = events
                        .send(transfer_failed(&action, ep.endpoint_address(), e))
                        .await;
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(cmd: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = adb_header(cmd, 1, 2, payload).to_vec();
        v.extend_from_slice(payload);
        v
    }

    /// Without a runtime feature of nusb, opening a device panics instead.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn usb_calls_can_be_awaited() {
        let not_usb = std::fs::File::open("/dev/null").unwrap();
        assert!(nusb::Device::from_fd(not_usb.into()).await.is_err());
    }

    #[test]
    fn recognises_only_the_adb_interface() {
        assert!(is_adb_interface(0xFF, 0x42, 0x01));
        assert!(!is_adb_interface(0xFF, 0x42, 0x03)); // fastboot
        assert!(!is_adb_interface(0x08, 0x06, 0x50)); // mass storage
    }

    #[test]
    fn frames_whole_split_and_coalesced_packets() {
        let mut f = AdbFramer::new();
        let a = packet(b"CNXN", b"host::\0");
        let b = packet(b"OKAY", b"");
        let c = packet(b"WRTE", &[7u8; 300]);

        // One packet in one chunk.
        let got = f.push(&a).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(&got[0].command().to_le_bytes(), b"CNXN");
        assert_eq!(got[0].payload, b"host::\0");

        // Header split across chunks, then a header-only packet coalesced with
        // the start of the next one.
        assert!(f.push(&b[..10]).unwrap().is_empty());
        let mut rest = b[10..].to_vec();
        rest.extend_from_slice(&c[..100]);
        let got = f.push(&rest).unwrap();
        assert_eq!(got.len(), 1);
        assert!(got[0].payload.is_empty());
        assert_eq!(f.pending(), 100);
        let got = f.push(&c[100..]).unwrap();
        assert_eq!(got[0].payload, vec![7u8; 300]);
        assert_eq!(f.pending(), 0);
    }

    #[test]
    fn rejects_bad_magic_and_oversized_payloads() {
        let mut bad = packet(b"OPEN", b"shell:\0");
        bad[20] ^= 1;
        assert_eq!(AdbFramer::new().push(&bad), Err(FrameError::BadMagic));

        let mut huge = adb_header(b"WRTE", 0, 0, b"").to_vec();
        huge[12..16].copy_from_slice(&((MAX_ADB_PAYLOAD as u32) + 1).to_le_bytes());
        assert!(matches!(
            AdbFramer::new().push(&huge),
            Err(FrameError::PayloadTooLarge(_))
        ));
    }

    #[test]
    fn failures_name_the_endpoint_and_the_exact_error() {
        use super::super::CloseReason;
        use nusb::transfer::TransferError;
        assert_eq!(
            transfer_failed("write of 24 bytes", 0x02, TransferError::Stall),
            LinkEvent::Closed {
                reason: CloseReason::Error,
                error: Some(
                    "USB write of 24 bytes on endpoint 0x02 failed: endpoint stalled".into()
                ),
            }
        );
        assert_eq!(
            transfer_failed("read", 0x81, TransferError::Disconnected),
            LinkEvent::Closed {
                reason: CloseReason::Unplugged,
                error: Some("USB read on endpoint 0x81 failed: device disconnected".into()),
            }
        );
        assert_eq!(
            frame_failed(0x02, &FrameError::BadMagic),
            LinkEvent::Closed {
                reason: CloseReason::Error,
                error: Some("bad data for USB endpoint 0x02: ADB header has a bad magic".into()),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_usbfs_driver_on_the_adb_interface_means_a_program_holds_it() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let device = root.path().join("1-4");
        let bind = |interface: &str, driver: &str| {
            let dir = device.join(interface);
            std::fs::create_dir_all(&dir).unwrap();
            let _ = std::fs::remove_file(dir.join("driver"));
            symlink(format!("../../drivers/{driver}"), dir.join("driver")).unwrap();
        };
        // Unknown until the interface exists.
        std::fs::create_dir_all(&device).unwrap();
        assert_eq!(claimed_through_usbfs(&device, 1), None);
        // Another interface's driver doesn't count.
        bind("1-4:1.0", "usbfs");
        bind("1-4:1.11", "usbfs");
        std::fs::create_dir_all(device.join("1-4:1.1")).unwrap();
        assert_eq!(claimed_through_usbfs(&device, 1), Some(false));
        bind("1-4:1.1", "usbfs");
        assert_eq!(claimed_through_usbfs(&device, 1), Some(true));
        // A kernel driver is detached when we open the phone.
        bind("1-4:1.1", "usb-storage");
        assert_eq!(claimed_through_usbfs(&device, 1), Some(false));
    }

    #[test]
    fn zlp_follows_exact_multiples_of_the_packet_size() {
        for mps in [64usize, 512, 1024] {
            assert!(!needs_zlp(0, mps));
            assert!(!needs_zlp(mps - 1, mps));
            assert!(needs_zlp(mps, mps));
            assert!(!needs_zlp(mps + 1, mps));
            assert!(needs_zlp(4 * mps, mps));
        }
        assert!(!needs_zlp(64, 0));
    }

    #[test]
    fn out_transfers_split_header_payload_and_zlp() {
        let mut f = AdbFramer::new();
        // Header-only packet: one transfer, never a ZLP (24 is no multiple).
        let p = f.push(&packet(b"OKAY", b"")).unwrap().remove(0);
        assert_eq!(usb_out_transfers(&p, 512), vec![p.header.to_vec()]);

        // Payload of exactly 512 bytes on a 512-byte endpoint: ZLP after it.
        let p = f.push(&packet(b"WRTE", &[1u8; 512])).unwrap().remove(0);
        let t = usb_out_transfers(&p, 512);
        assert_eq!(t.len(), 3);
        assert_eq!(t[0].len(), ADB_HEADER_LEN);
        assert_eq!(t[1].len(), 512);
        assert!(t[2].is_empty());

        // The same payload on a 1024-byte (USB 3) endpoint needs no ZLP, but a
        // 64-byte (full-speed) one does.
        assert_eq!(usb_out_transfers(&p, 1024).len(), 2);
        assert_eq!(usb_out_transfers(&p, 64).len(), 3);

        // 513 bytes: short last packet, no ZLP.
        let p = f.push(&packet(b"WRTE", &[1u8; 513])).unwrap().remove(0);
        assert_eq!(usb_out_transfers(&p, 512).len(), 2);
    }
}
