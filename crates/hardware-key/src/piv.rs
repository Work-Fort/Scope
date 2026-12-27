// SPDX-License-Identifier: Apache-2.0
//! PIV (NIST SP 800-73-4) with YubiKey's serial number and slot metadata.
//!
//! Only two private-key operations exist: signing a P-384 digest and a P-256
//! key agreement. Both are private to this crate. Nothing here writes to a key.

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::transport::{ApduTransport, Cancel};
use crate::{Error, Result};

const AID: [u8; 5] = [0xa0, 0x00, 0x00, 0x03, 0x08];
const INS_VERIFY: u8 = 0x20;
const INS_AUTHENTICATE: u8 = 0x87;
const INS_SELECT: u8 = 0xa4;
const INS_GET_RESPONSE: u8 = 0xc0;
const INS_YUBICO_METADATA: u8 = 0xf7;
const INS_YUBICO_SERIAL: u8 = 0xf8;
const PIN_REFERENCE: u8 = 0x80;
const MAX_ANSWER: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Algorithm {
    EccP256,
    EccP384,
}

impl Algorithm {
    fn id(self) -> u8 {
        match self {
            Self::EccP256 => 0x11,
            Self::EccP384 => 0x14,
        }
    }

    fn point_len(self) -> usize {
        match self {
            Self::EccP256 => 65,
            Self::EccP384 => 97,
        }
    }
}

/// A key as it was enrolled. The service names the slot, never web content.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PivKey {
    pub label: String,
    pub serial: u32,
    pub slot: u8,
    /// Uncompressed SEC1 point.
    pub public_key: Vec<u8>,
}

/// Which touch policies a slot may have. "Never" is always refused.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TouchRule {
    /// The key asks for a touch each time.
    #[default]
    Always,
    /// Also "cached": for 15 seconds after a touch, the key doesn't ask again.
    /// Such an answer doesn't show that anyone is at the key.
    AlwaysOrCached,
}

impl TouchRule {
    fn allows(self, algorithm: Algorithm, policy: u8) -> bool {
        match policy {
            2 => true,
            // Never for signing, whoever asks.
            3 => self == Self::AlwaysOrCached && algorithm == Algorithm::EccP256,
            _ => false,
        }
    }
}

/// The PIN as typed. Wiped when dropped, and used for one attempt only.
pub struct Pin(Zeroizing<Vec<u8>>);

impl Pin {
    pub fn new(pin: Zeroizing<Vec<u8>>) -> Self {
        Self(pin)
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.0
    }
}

impl std::fmt::Debug for Pin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pin(..)")
    }
}

/// An open PIV application on the enrolled key, with the PIN accepted.
pub(crate) struct Unlocked<'a> {
    card: Card<'a>,
    slot: u8,
    algorithm: Algorithm,
}

/// Checks that this is the enrolled key, then sends the PIN, once. On another
/// key only the serial number is read: no slot is looked at and no PIN is sent.
pub(crate) fn unlock<'a>(
    transport: &'a mut dyn ApduTransport,
    key: &PivKey,
    algorithm: Algorithm,
    touch: TouchRule,
    pin: Pin,
    cancel: &Cancel,
) -> Result<Unlocked<'a>> {
    check_key(key, algorithm)?;
    cancel.check()?;
    let mut card = Card { transport };
    card.select()?;
    if card.serial()? != key.serial {
        return Err(Error::WrongKey);
    }
    let slot = card.metadata(key.slot)?;
    if slot.algorithm != algorithm.id() || slot.public_key != key.public_key {
        return Err(Error::WrongKey);
    }
    if slot.pin_policy <= 1 || !touch.allows(algorithm, slot.touch_policy) {
        return Err(Error::Unsupported("the slot's PIN or touch policy"));
    }
    cancel.check()?;
    card.verify(pin)?;
    Ok(Unlocked {
        card,
        slot: key.slot,
        algorithm,
    })
}

/// Which slots a request may name at all.
pub(crate) fn check_key(key: &PivKey, algorithm: Algorithm) -> Result<()> {
    let retired = (0x82..=0x95).contains(&key.slot);
    let allowed = match algorithm {
        Algorithm::EccP256 => retired || key.slot == 0x9d,
        Algorithm::EccP384 => retired || key.slot == 0x9c,
    };
    if !allowed {
        return Err(Error::Rejected("the slot isn't meant for this operation"));
    }
    if key.public_key.len() != algorithm.point_len() || key.public_key[0] != 4 {
        return Err(Error::Rejected("the enrolled public key isn't valid"));
    }
    Ok(())
}

impl Unlocked<'_> {
    /// Asks for a touch and returns an ASN.1 ECDSA signature.
    pub(crate) fn sign_p384(&mut self, digest: &[u8; 48]) -> Result<Vec<u8>> {
        assert_eq!(self.algorithm, Algorithm::EccP384);
        Ok(self.authenticate(0x81, digest)?.to_vec())
    }

    /// Returns the shared x-coordinate. Asks for a touch, unless the slot caches
    /// an earlier one.
    pub(crate) fn agree_p256(&mut self, point: &[u8; 65]) -> Result<Zeroizing<Vec<u8>>> {
        assert_eq!(self.algorithm, Algorithm::EccP256);
        let shared = self.authenticate(0x85, point)?;
        if shared.len() != 32 {
            return Err(Error::Device(0));
        }
        Ok(shared)
    }

    fn authenticate(&mut self, tag: u8, input: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let mut template = vec![0x82, 0x00];
        push_tlv(&mut template, tag, input);
        let mut data = Vec::new();
        push_tlv(&mut data, 0x7c, &template);
        let answer = self
            .card
            .command(INS_AUTHENTICATE, self.algorithm.id(), self.slot, &data)
            .map_err(|e| match e {
                // The PIN was just accepted, so what is missing is the touch.
                Error::Device(0x6982) => Error::TouchTimeout,
                e => e,
            })?;
        let template = find_tlv(&answer, 0x7c).ok_or(Error::Device(0))?;
        let result = find_tlv(template, 0x82).ok_or(Error::Device(0))?;
        Ok(Zeroizing::new(result.to_vec()))
    }
}

struct Metadata {
    algorithm: u8,
    pin_policy: u8,
    touch_policy: u8,
    public_key: Vec<u8>,
}

struct Card<'a> {
    transport: &'a mut dyn ApduTransport,
}

impl Card<'_> {
    fn select(&mut self) -> Result<()> {
        self.command(INS_SELECT, 0x04, 0x00, &AID)
            .map(drop)
            .map_err(|e| match e {
                Error::Device(_) => Error::Unsupported("a key without PIV"),
                e => e,
            })
    }

    fn serial(&mut self) -> Result<u32> {
        let answer = self
            .command(INS_YUBICO_SERIAL, 0, 0, &[])
            .map_err(|e| match e {
                Error::Device(_) => Error::Unsupported("a key without a readable serial number"),
                e => e,
            })?;
        let bytes: [u8; 4] = answer[..].try_into().map_err(|_| Error::Device(0))?;
        Ok(u32::from_be_bytes(bytes))
    }

    fn metadata(&mut self, slot: u8) -> Result<Metadata> {
        let answer = self
            .command(INS_YUBICO_METADATA, 0, slot, &[])
            .map_err(|e| match e {
                Error::Device(0x6a88 | 0x6a82) => Error::WrongKey,
                Error::Device(_) => Error::Unsupported("a key with firmware older than 5.3"),
                e => e,
            })?;
        let field = |tag| find_tlv(&answer, tag).ok_or(Error::Device(0));
        let policy = field(0x02)?;
        Ok(Metadata {
            algorithm: *field(0x01)?.first().ok_or(Error::Device(0))?,
            pin_policy: *policy.first().ok_or(Error::Device(0))?,
            touch_policy: *policy.get(1).ok_or(Error::Device(0))?,
            public_key: find_tlv(field(0x04)?, 0x86)
                .ok_or(Error::Device(0))?
                .to_vec(),
        })
    }

    fn verify(&mut self, pin: Pin) -> Result<()> {
        // PIV PINs are 6 to 8 characters, padded with 0xff. A PIN of another
        // length would only use up a try.
        if !(6..=8).contains(&pin.bytes().len()) {
            return Err(Error::WrongPin { retries: None });
        }
        let mut padded = Zeroizing::new([0xff; 8]);
        padded[..pin.bytes().len()].copy_from_slice(pin.bytes());
        drop(pin);
        self.command(INS_VERIFY, 0, PIN_REFERENCE, &padded[..])
            .map(drop)
            .map_err(|e| match e {
                Error::Device(0x63c0 | 0x6983) => Error::PinBlocked,
                Error::Device(sw @ 0x63c1..=0x63cf) => Error::WrongPin {
                    retries: Some((sw & 0x0f) as u8),
                },
                e => e,
            })
    }

    fn command(&mut self, ins: u8, p1: u8, p2: u8, data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        command(self.transport, [0x00, ins, p1, p2], data)
    }
}

/// Sends a command, in chained parts if it is long, and collects the answer.
pub(crate) fn command(
    transport: &mut dyn ApduTransport,
    [class, ins, p1, p2]: [u8; 4],
    data: &[u8],
) -> Result<Zeroizing<Vec<u8>>> {
    let parts: Vec<&[u8]> = if data.is_empty() {
        vec![data]
    } else {
        data.chunks(255).collect()
    };
    let mut answer = Zeroizing::new(Vec::new());
    let mut status = 0;
    for (i, part) in parts.iter().enumerate() {
        let last = i + 1 == parts.len();
        // Never grows, so that no copy of a PIN is left behind.
        let mut apdu = Zeroizing::new(Vec::with_capacity(part.len() + 6));
        apdu.extend_from_slice(&[if last { class } else { class | 0x10 }, ins, p1, p2]);
        if !part.is_empty() {
            apdu.push(part.len() as u8);
            apdu.extend_from_slice(part);
        }
        if last && ins != INS_VERIFY {
            apdu.push(0);
        }
        status = send_part(transport, &apdu, &mut answer)?;
        if !last && status != 0x9000 {
            return Err(Error::Device(status));
        }
    }
    while status >> 8 == 0x61 {
        let more = [class, INS_GET_RESPONSE, 0, 0, status as u8];
        status = send_part(transport, &more, &mut answer)?;
    }
    if status != 0x9000 {
        return Err(Error::Device(status));
    }
    Ok(answer)
}

fn send_part(
    transport: &mut dyn ApduTransport,
    apdu: &[u8],
    answer: &mut Zeroizing<Vec<u8>>,
) -> Result<u16> {
    let part = transport.transmit(apdu)?;
    let split = part.len().checked_sub(2).ok_or(Error::Device(0))?;
    if answer.len() + split > MAX_ANSWER {
        return Err(Error::Device(0));
    }
    let mut joined = Zeroizing::new(Vec::with_capacity(answer.len() + split));
    joined.extend_from_slice(answer);
    joined.extend_from_slice(&part[..split]);
    *answer = joined;
    Ok(u16::from_be_bytes([part[split], part[split + 1]]))
}

/// Appends a BER-TLV with a one-byte tag.
pub(crate) fn push_tlv(out: &mut Vec<u8>, tag: u8, value: &[u8]) {
    out.push(tag);
    match value.len() {
        n @ 0..=0x7f => out.push(n as u8),
        n @ 0x80..=0xff => out.extend_from_slice(&[0x81, n as u8]),
        n => out.extend_from_slice(&[0x82, (n >> 8) as u8, n as u8]),
    }
    out.extend_from_slice(value);
}

/// The value of the first field with this one-byte tag.
fn find_tlv(mut data: &[u8], tag: u8) -> Option<&[u8]> {
    while let [found, first, rest @ ..] = data {
        let (len, rest) = match first {
            0..=0x7f => (*first as usize, rest),
            0x81 => (*rest.first()? as usize, &rest[1..]),
            0x82 => (
                u16::from_be_bytes([*rest.first()?, *rest.get(1)?]) as usize,
                &rest[2..],
            ),
            _ => return None,
        };
        let value = rest.get(..len)?;
        if *found == tag {
            return Some(value);
        }
        data = &rest[len..];
    }
    None
}
