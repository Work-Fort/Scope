// SPDX-License-Identifier: Apache-2.0
//! A PIV key in software, as a card (NFC, PC/SC) and behind CCID (Android USB).

use hardware_key::ccid::BulkPipe;
use hardware_key::piv::PivKey;
use hardware_key::{ApduTransport, Cancel, Error, Result};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::elliptic_curve::Generate;
use p384::ecdsa::signature::hazmat::PrehashSigner;
use zeroize::Zeroizing;

use super::{Touch, PIN};

pub const UNLOCK_SLOT: u8 = 0x82;
pub const SIGN_SLOT: u8 = 0x83;

pub struct VirtualPiv {
    pub serial: u32,
    pub unlock: p256::SecretKey,
    pub sign: p384::ecdsa::SigningKey,
    pub retries: u8,
    pub touch: Touch,
    pub touch_policy: u8,
    /// Touched a moment ago. With policy 3, the key then doesn't ask again.
    pub touch_cached: bool,
    /// How often it asked for a touch.
    pub touches: usize,
    pub cancel: Cancel,
    pub has_piv: bool,
    /// Counts of what reached the key.
    pub pins_seen: usize,
    pub slots_read: usize,
    pub key_uses: usize,
    /// Removed at the n-th command.
    pub remove_at: Option<usize>,
    pub commands: usize,
    verified: bool,
    chained: Vec<u8>,
    pending: Vec<u8>,
}

fn tlv(tag: u8, value: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    if value.len() > 127 {
        out.push(0x81);
    }
    out.push(value.len() as u8);
    out.extend(value);
    out
}

impl VirtualPiv {
    pub fn new(serial: u32) -> Self {
        Self {
            serial,
            unlock: p256::SecretKey::generate(),
            sign: p384::ecdsa::SigningKey::generate(),
            retries: 3,
            touch: Touch::Given,
            touch_policy: 2,
            touch_cached: false,
            touches: 0,
            cancel: Cancel::default(),
            has_piv: true,
            pins_seen: 0,
            slots_read: 0,
            key_uses: 0,
            remove_at: None,
            commands: 0,
            verified: false,
            chained: Vec::new(),
            pending: Vec::new(),
        }
    }

    pub fn unlock_point(&self) -> Vec<u8> {
        self.unlock
            .public_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec()
    }

    pub fn sign_point(&self) -> Vec<u8> {
        self.sign
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec()
    }

    pub fn unlock_key(&self, label: &str) -> PivKey {
        PivKey {
            label: label.into(),
            serial: self.serial,
            slot: UNLOCK_SLOT,
            public_key: self.unlock_point(),
        }
    }

    pub fn sign_key(&self, label: &str) -> PivKey {
        PivKey {
            label: label.into(),
            serial: self.serial,
            slot: SIGN_SLOT,
            public_key: self.sign_point(),
        }
    }

    fn run(&mut self, ins: u8, p1: u8, p2: u8, data: &[u8]) -> Result<(Vec<u8>, u16)> {
        Ok(match ins {
            0xa4 if self.has_piv => (tlv(0x61, &[]), 0x9000),
            0xa4 => (vec![], 0x6a82),
            0xf8 => (self.serial.to_be_bytes().to_vec(), 0x9000),
            0xf7 => {
                self.slots_read += 1;
                let (algorithm, point) = match p2 {
                    UNLOCK_SLOT => (0x11, self.unlock_point()),
                    SIGN_SLOT => (0x14, self.sign_point()),
                    _ => return Ok((vec![], 0x6a88)),
                };
                let mut out = tlv(1, &[algorithm]);
                out.extend(tlv(2, &[2, self.touch_policy]));
                out.extend(tlv(3, &[1]));
                out.extend(tlv(4, &tlv(0x86, &point)));
                (out, 0x9000)
            }
            0x20 => {
                self.pins_seen += 1;
                let mut expected = PIN.as_bytes().to_vec();
                expected.resize(8, 0xff);
                if self.retries == 0 {
                    (vec![], 0x6983)
                } else if data == expected {
                    self.retries = 3;
                    self.verified = true;
                    (vec![], 0x9000)
                } else {
                    self.retries -= 1;
                    (vec![], 0x63c0 | self.retries as u16)
                }
            }
            0x87 => return self.authenticate(p1, p2, data),
            _ => (vec![], 0x6d00),
        })
    }

    fn authenticate(&mut self, algorithm: u8, slot: u8, data: &[u8]) -> Result<(Vec<u8>, u16)> {
        if !self.verified {
            return Ok((vec![], 0x6982));
        }
        let cached = self.touch_policy == 3 && self.touch_cached;
        self.touches += usize::from(!cached);
        match self.touch {
            _ if cached => {}
            Touch::Given => self.touch_cached = true,
            Touch::TimesOut => return Ok((vec![], 0x6982)),
            Touch::Removed => {
                self.key_uses += 1;
                return Err(Error::Removed);
            }
            Touch::Cancelled => self.cancel.cancel(),
        }
        self.key_uses += 1;
        assert_eq!(data[0], 0x7c);
        assert_eq!(data[2..4], [0x82, 0]);
        let input = &data[6..];
        let result = match (algorithm, slot, data[4]) {
            (0x11, UNLOCK_SLOT, 0x85) => {
                let theirs = p256::PublicKey::from_sec1_bytes(input).unwrap();
                let shared =
                    p256::ecdh::diffie_hellman(self.unlock.to_nonzero_scalar(), theirs.as_affine());
                shared.raw_secret_bytes().to_vec()
            }
            (0x14, SIGN_SLOT, 0x81) => {
                let signature: p384::ecdsa::DerSignature = self.sign.sign_prehash(input).unwrap();
                signature.as_bytes().to_vec()
            }
            _ => return Ok((vec![], 0x6a80)),
        };
        Ok((tlv(0x7c, &tlv(0x82, &result)), 0x9000))
    }
}

impl ApduTransport for VirtualPiv {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        self.commands += 1;
        if self.remove_at.is_some_and(|n| self.commands >= n) {
            return Err(Error::Removed);
        }
        let (class, ins, p1, p2) = (apdu[0], apdu[1], apdu[2], apdu[3]);
        let data = match apdu.get(4) {
            Some(len) if apdu.len() > 5 => &apdu[5..5 + *len as usize],
            _ => &[],
        };
        let (mut answer, status) = if ins == 0xc0 {
            (std::mem::take(&mut self.pending), 0x9000)
        } else if class & 0x10 != 0 {
            self.chained.extend(data);
            (vec![], 0x9000)
        } else {
            let mut all = std::mem::take(&mut self.chained);
            all.extend(data);
            self.run(ins, p1, p2, &all)?
        };
        // Answers in small parts, so that every read has to put them together.
        let mut status = status;
        if answer.len() > 60 {
            self.pending = answer.split_off(60);
            status = 0x6100 | self.pending.len() as u16;
        }
        answer.extend(status.to_be_bytes());
        Ok(Zeroizing::new(answer))
    }
}

/// The same key behind Android's USB endpoints, in packets of 64 bytes, and
/// asking for more time before each answer.
pub struct Usb<'a, K> {
    pub key: &'a mut K,
    out: Vec<Vec<u8>>,
    /// How often an answer filled its last packet, and an empty one followed.
    pub empty_packets: usize,
}

impl<'a, K> Usb<'a, K> {
    pub fn new(key: &'a mut K) -> Self {
        Self {
            key,
            out: Vec::new(),
            empty_packets: 0,
        }
    }
}

impl<K: ApduTransport> BulkPipe for &mut Usb<'_, K> {
    fn write(&mut self, message: &[u8]) -> Result<()> {
        (**self).write(message)
    }

    fn read(&mut self) -> Result<Zeroizing<Vec<u8>>> {
        (**self).read()
    }
}

impl<K: ApduTransport> BulkPipe for Usb<'_, K> {
    fn write(&mut self, message: &[u8]) -> Result<()> {
        let len = u32::from_le_bytes(message[1..5].try_into().unwrap()) as usize;
        assert_eq!(message.len(), 10 + len);
        let sequence = message[6];
        let body = match message[0] {
            0x62 => vec![0x3b, 0xfd],
            0x6f => self.key.transmit(&message[10..])?.to_vec(),
            other => panic!("unexpected CCID message {other:02x}"),
        };
        self.out
            .push(vec![0x80, 0, 0, 0, 0, 0, sequence, 0x80, 1, 0]);
        let mut answer = vec![0x80];
        answer.extend((body.len() as u32).to_le_bytes());
        answer.extend([0, sequence, 0, 0, 0]);
        answer.extend(body);
        self.out.extend(answer.chunks(64).map(<[u8]>::to_vec));
        if answer.len().is_multiple_of(64) {
            self.empty_packets += 1;
            self.out.push(vec![]);
        }
        Ok(())
    }

    fn read(&mut self) -> Result<Zeroizing<Vec<u8>>> {
        Ok(Zeroizing::new(self.out.remove(0)))
    }
}
