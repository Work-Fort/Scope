// SPDX-License-Identifier: Apache-2.0
//! CTAP2 over USB HID: 64-byte reports on a channel of our own.

use std::time::{Duration, Instant};

use zeroize::Zeroizing;

use crate::transport::{Cancel, CtapTransport};
use crate::{Error, Result};

pub const REPORT: usize = 64;
const BROADCAST: u32 = 0xffff_ffff;
const INIT: u8 = 0x86;
const CBOR: u8 = 0x90;
const CANCEL: u8 = 0x91;
const KEEPALIVE: u8 = 0xbb;
const ERROR: u8 = 0xbf;
const MAX_MESSAGE: usize = 7609;
/// How long the key may stay silent, and how long it may wait for a touch.
const SILENCE: Duration = Duration::from_secs(3);
const TOUCH: Duration = Duration::from_secs(60);

/// The interrupt endpoints of the FIDO interface.
pub trait HidReports {
    fn write(&mut self, report: &[u8; REPORT]) -> Result<()>;
    /// The next report, or `None` if none came within about 100 ms.
    fn read(&mut self) -> Result<Option<[u8; REPORT]>>;
}

pub struct CtapHid<H> {
    reports: H,
    channel: u32,
}

impl<H: HidReports> CtapHid<H> {
    pub fn open(reports: H) -> Result<Self> {
        let mut hid = Self {
            reports,
            channel: BROADCAST,
        };
        let nonce: [u8; 8] = rand::random();
        hid.send(INIT, &nonce)?;
        let deadline = Instant::now() + SILENCE;
        loop {
            let answer = hid.receive(INIT, &Cancel::default(), deadline)?;
            // Another program may be opening a channel at the same time.
            if answer.len() >= 17 && answer[..8] == nonce {
                hid.channel = u32::from_be_bytes([answer[8], answer[9], answer[10], answer[11]]);
                if answer[16] & 0x04 == 0 {
                    return Err(Error::Unsupported("a key without FIDO2"));
                }
                return Ok(hid);
            }
        }
    }

    fn send(&mut self, command: u8, data: &[u8]) -> Result<()> {
        if data.len() > MAX_MESSAGE {
            return Err(Error::Rejected("the request is too long for the key"));
        }
        let mut report = Zeroizing::new([0; REPORT]);
        report[..4].copy_from_slice(&self.channel.to_be_bytes());
        report[4] = command;
        report[5..7].copy_from_slice(&(data.len() as u16).to_be_bytes());
        let first = data.len().min(REPORT - 7);
        report[7..7 + first].copy_from_slice(&data[..first]);
        self.reports.write(&report)?;
        for (sequence, part) in data[first..].chunks(REPORT - 5).enumerate() {
            let mut report = Zeroizing::new([0; REPORT]);
            report[..4].copy_from_slice(&self.channel.to_be_bytes());
            report[4] = sequence as u8;
            report[5..5 + part.len()].copy_from_slice(part);
            self.reports.write(&report)?;
        }
        Ok(())
    }

    fn receive(
        &mut self,
        command: u8,
        cancel: &Cancel,
        end: Instant,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let mut silent_since = Instant::now();
        let mut cancelled = false;
        let mut message = Zeroizing::new(Vec::new());
        let mut expected = None;
        let mut sequence = 0;
        loop {
            if cancel.is_cancelled() && !cancelled {
                // The key still answers, with "cancelled" or with its result.
                self.send(CANCEL, &[])?;
                cancelled = true;
            }
            let now = Instant::now();
            if now >= end {
                self.send(CANCEL, &[])?;
                return Err(Error::TouchTimeout);
            }
            if now - silent_since > SILENCE {
                return Err(Error::Device(0));
            }
            let Some(report) = self.reports.read()?.map(Zeroizing::new) else {
                continue;
            };
            if report[..4] != self.channel.to_be_bytes() {
                continue;
            }
            silent_since = now;
            let part = match expected {
                None if report[4] == KEEPALIVE => continue,
                None if report[4] == ERROR => return Err(Error::Device(report[7] as u16)),
                None if report[4] == command => {
                    let len = u16::from_be_bytes([report[5], report[6]]) as usize;
                    if len > MAX_MESSAGE {
                        return Err(Error::Device(0));
                    }
                    message.reserve_exact(len);
                    expected = Some(len);
                    &report[7..]
                }
                Some(_) if report[4] == sequence => {
                    sequence += 1;
                    &report[5..]
                }
                _ => return Err(Error::Device(0)),
            };
            let len = expected.unwrap_or(0);
            let take = part.len().min(len - message.len());
            message.extend_from_slice(&part[..take]);
            if message.len() == len {
                return Ok(message);
            }
        }
    }
}

impl<H: HidReports> CtapTransport for CtapHid<H> {
    fn exchange(&mut self, request: &[u8], cancel: &Cancel) -> Result<Zeroizing<Vec<u8>>> {
        self.send(CBOR, request)?;
        self.receive(CBOR, cancel, Instant::now() + TOUCH)
    }
}
