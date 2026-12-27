// SPDX-License-Identifier: Apache-2.0
//! Smart card commands over raw USB (CCID), for Android, which has no PC/SC.

use zeroize::Zeroizing;

use crate::transport::ApduTransport;
use crate::{Error, Result};

const POWER_ON: u8 = 0x62;
const TRANSFER: u8 = 0x6f;
const ANSWER: u8 = 0x80;
const HEADER: usize = 10;
const MAX_MESSAGE: usize = 4096;
/// Time extensions while the key waits for a touch, before giving up.
const MAX_EXTENSIONS: usize = 600;

/// The two bulk endpoints of the CCID interface.
pub trait BulkPipe {
    fn write(&mut self, data: &[u8]) -> Result<()>;
    /// One transfer, of at most a packet or a whole message.
    fn read(&mut self) -> Result<Zeroizing<Vec<u8>>>;
}

pub struct Ccid<P> {
    pipe: P,
    sequence: u8,
}

impl<P: BulkPipe> Ccid<P> {
    /// Powers the card on.
    pub fn open(pipe: P) -> Result<Self> {
        let mut ccid = Self { pipe, sequence: 0 };
        ccid.message(POWER_ON, &[])?;
        Ok(ccid)
    }

    fn message(&mut self, kind: u8, data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let sequence = self.sequence;
        self.sequence = self.sequence.wrapping_add(1);
        let mut message = Zeroizing::new(Vec::with_capacity(HEADER + data.len()));
        message.push(kind);
        message.extend_from_slice(&(data.len() as u32).to_le_bytes());
        message.extend_from_slice(&[0, sequence, 0, 0, 0]);
        message.extend_from_slice(data);
        self.pipe.write(&message)?;
        for _ in 0..MAX_EXTENSIONS {
            let (status, error, body) = self.answer(sequence)?;
            match status >> 6 {
                0 => return Ok(body),
                // "Time extension": the key is waiting for a touch.
                2 => continue,
                _ if status & 0x03 == 2 => return Err(Error::Removed),
                _ => return Err(Error::Device(error as u16)),
            }
        }
        Err(Error::TouchTimeout)
    }

    fn answer(&mut self, sequence: u8) -> Result<(u8, u8, Zeroizing<Vec<u8>>)> {
        let mut first = self.pipe.read()?;
        if first.is_empty() {
            // Ends an earlier answer that filled its last packet.
            first = self.pipe.read()?;
        }
        if first.len() < HEADER || first[0] != ANSWER || first[6] != sequence {
            return Err(Error::Device(0));
        }
        let len = u32::from_le_bytes([first[1], first[2], first[3], first[4]]) as usize;
        if len > MAX_MESSAGE {
            return Err(Error::Device(0));
        }
        let mut body = Zeroizing::new(Vec::with_capacity(len));
        body.extend_from_slice(&first[HEADER..first.len().min(HEADER + len)]);
        while body.len() < len {
            let more = self.pipe.read()?;
            if more.is_empty() {
                return Err(Error::Device(0));
            }
            let take = more.len().min(len - body.len());
            body.extend_from_slice(&more[..take]);
        }
        Ok((first[7], first[8], body))
    }
}

impl<P: BulkPipe> ApduTransport for Ccid<P> {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        self.message(TRANSFER, apdu)
    }
}
