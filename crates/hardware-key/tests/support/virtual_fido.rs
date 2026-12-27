// SPDX-License-Identifier: Apache-2.0
//! A FIDO2 key in software, over USB HID and NFC. It follows CTAP 2.1 on its
//! own, not with the crate's code, so that both sides check each other.

use std::collections::VecDeque;

use aes::cipher::{block_padding::NoPadding, BlockModeDecrypt, BlockModeEncrypt, KeyIvInit};
use ciborium::{cbor, Value};
use hardware_key::ctap_hid::{HidReports, REPORT};
use hardware_key::fido::{Assertion, FidoKey, RP_ID};
use hardware_key::{ApduTransport, Cancel, Error, Result, SystemFido};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use p256::ecdsa::signature::hazmat::PrehashSigner;
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::elliptic_curve::Generate;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::{Touch, PIN};

pub struct VirtualFido {
    pub credential: p256::ecdsa::SigningKey,
    pub credential_id: Vec<u8>,
    pub protocol: u8,
    pub has_pin: bool,
    pub retries: u8,
    pub count: u32,
    pub touch: Touch,
    pub cancel: Cancel,
    /// Signs without having checked the PIN, as a broken key would.
    pub skips_verification: bool,
    pub pins_seen: usize,
    pub key_uses: usize,
    agreement: p256::SecretKey,
    token: [u8; 32],
}

fn get(map: &Value, key: i128) -> Option<&Value> {
    map.as_map()?
        .iter()
        .find(|(k, _)| k.as_integer().map(i128::from) == Some(key))
        .map(|(_, v)| v)
}

fn bytes(value: Option<&Value>) -> Vec<u8> {
    value.and_then(Value::as_bytes).cloned().unwrap_or_default()
}

impl VirtualFido {
    pub fn new(name: &str) -> Self {
        Self {
            credential: p256::ecdsa::SigningKey::generate(),
            credential_id: Sha256::digest(name).to_vec(),
            protocol: 2,
            has_pin: true,
            retries: 8,
            count: 10,
            touch: Touch::Given,
            cancel: Cancel::default(),
            skips_verification: false,
            pins_seen: 0,
            key_uses: 0,
            agreement: p256::SecretKey::generate(),
            token: rand::random(),
        }
    }

    pub fn key(&self, label: &str) -> FidoKey {
        FidoKey {
            label: label.into(),
            credential_id: self.credential_id.clone(),
            public_key: self
                .credential
                .verifying_key()
                .to_sec1_point(false)
                .as_bytes()
                .to_vec(),
            sign_count: self.count,
        }
    }

    fn run(&mut self, message: &[u8]) -> Result<Vec<u8>> {
        let parameters = match &message[1..] {
            [] => Value::Null,
            body => ciborium::from_reader(body).unwrap(),
        };
        let answer = match message[0] {
            0x04 => Ok(cbor!({
                1 => ["U2F_V2", "FIDO_2_0", "FIDO_2_1"],
                4 => { "up" => true, "clientPin" => self.has_pin, "pinUvAuthToken" => self.protocol == 2 },
                6 => [self.protocol],
            })
            .unwrap()),
            0x06 => self.client_pin(&parameters),
            0x02 => self.get_assertion(&parameters)?,
            _ => Err(0x01),
        };
        Ok(match answer {
            Ok(Value::Null) => vec![0],
            Ok(value) => {
                let mut out = vec![0];
                ciborium::into_writer(&value, &mut out).unwrap();
                out
            }
            Err(code) => vec![code],
        })
    }

    fn client_pin(&mut self, p: &Value) -> std::result::Result<Value, u8> {
        assert_eq!(get(p, 1).unwrap().as_integer(), Some(self.protocol.into()));
        let command: i128 = get(p, 2).unwrap().as_integer().unwrap().into();
        match command {
            1 => Ok(Value::Map(vec![(3.into(), self.retries.into())])),
            2 => {
                let point = self.agreement.public_key().to_sec1_point(false);
                let point = point.as_bytes();
                let key = Value::Map(vec![
                    (1.into(), 2.into()),
                    (3.into(), (-25).into()),
                    ((-1).into(), 1.into()),
                    ((-2).into(), Value::Bytes(point[1..33].to_vec())),
                    ((-3).into(), Value::Bytes(point[33..].to_vec())),
                ]);
                Ok(Value::Map(vec![(1.into(), key)]))
            }
            5 | 9 => {
                self.pins_seen += 1;
                if command == 9 {
                    assert_eq!(get(p, 9).unwrap().as_integer(), Some(2.into()));
                    assert_eq!(get(p, 10).unwrap().as_text(), Some(RP_ID));
                }
                let theirs = get(p, 3).unwrap();
                let point = [&[4][..], &bytes(get(theirs, -2)), &bytes(get(theirs, -3))].concat();
                let theirs = p256::PublicKey::from_sec1_bytes(&point).unwrap();
                let z = p256::ecdh::diffie_hellman(
                    self.agreement.to_nonzero_scalar(),
                    theirs.as_affine(),
                );
                let mut aes_key = [0; 32];
                let sealed = bytes(get(p, 6));
                let (iv, sealed) = if self.protocol == 2 {
                    Hkdf::<Sha256>::new(Some(&[0; 32]), z.raw_secret_bytes())
                        .expand(b"CTAP2 AES key", &mut aes_key)
                        .unwrap();
                    (
                        <[u8; 16]>::try_from(&sealed[..16]).unwrap(),
                        sealed[16..].to_vec(),
                    )
                } else {
                    aes_key = Sha256::digest(z.raw_secret_bytes()).into();
                    ([0; 16], sealed)
                };
                let hash = cbc::Decryptor::<aes::Aes256>::new((&aes_key).into(), (&iv).into())
                    .decrypt_padded_vec::<NoPadding>(&sealed)
                    .unwrap();
                if self.retries == 0 {
                    return Err(0x32);
                }
                if hash != Sha256::digest(PIN)[..16] {
                    self.retries -= 1;
                    return Err(if self.retries == 0 { 0x32 } else { 0x31 });
                }
                self.retries = 8;
                let token = cbc::Encryptor::<aes::Aes256>::new((&aes_key).into(), (&iv).into())
                    .encrypt_padded_vec::<NoPadding>(&self.token);
                let token = match self.protocol {
                    2 => [&iv[..], &token].concat(),
                    _ => token,
                };
                Ok(Value::Map(vec![(2.into(), Value::Bytes(token))]))
            }
            _ => Err(0x3e),
        }
    }

    fn get_assertion(&mut self, p: &Value) -> Result<std::result::Result<Value, u8>> {
        assert_eq!(get(p, 1).unwrap().as_text(), Some(RP_ID));
        let hash = bytes(get(p, 2));
        let allowed = &get(p, 3).unwrap().as_array().unwrap()[0];
        let id = &allowed.as_map().unwrap()[0].1;
        if id.as_bytes() != Some(&self.credential_id) {
            return Ok(Err(0x2e));
        }
        let touch = get(p, 5).unwrap().as_map().unwrap()[0].1 == Value::Bool(true);
        let mut flags = 0;
        if touch {
            let mut mac = Hmac::<Sha256>::new_from_slice(&self.token).unwrap();
            mac.update(&hash);
            let mut expected = mac.finalize().into_bytes().to_vec();
            if self.protocol == 1 {
                expected.truncate(16);
            }
            if bytes(get(p, 6)) != expected {
                return Ok(Err(0x33));
            }
            match self.touch {
                Touch::Given => {}
                Touch::TimesOut => return Ok(Err(0x2f)),
                Touch::Removed => {
                    self.key_uses += 1;
                    return Err(Error::Removed);
                }
                Touch::Cancelled => {
                    self.cancel.cancel();
                    return Ok(Err(0x2d));
                }
            }
            self.key_uses += 1;
            self.count += 1;
            flags = if self.skips_verification { 0x01 } else { 0x05 };
        }
        let mut data = Sha256::digest(RP_ID).to_vec();
        data.push(flags);
        data.extend(self.count.to_be_bytes());
        let digest = Sha256::digest([&data[..], &hash].concat());
        let signature: p256::ecdsa::DerSignature = self.credential.sign_prehash(&digest).unwrap();
        Ok(Ok(Value::Map(vec![
            (
                1.into(),
                cbor!({ "id" => Value::Bytes(self.credential_id.clone()), "type" => "public-key" })
                    .unwrap(),
            ),
            (2.into(), Value::Bytes(data)),
            (3.into(), Value::Bytes(signature.as_bytes().to_vec())),
        ])))
    }
}

/// The key on USB: HID reports, with a keepalive and another program's traffic
/// before each answer.
pub struct Hid<'a> {
    pub key: &'a mut VirtualFido,
    incoming: Vec<u8>,
    expected: usize,
    command: u8,
    out: VecDeque<[u8; REPORT]>,
    removed: bool,
}

const CHANNEL: u32 = 0x0102_0304;

impl<'a> Hid<'a> {
    pub fn new(key: &'a mut VirtualFido) -> Self {
        Self {
            key,
            incoming: Vec::new(),
            expected: 0,
            command: 0,
            out: VecDeque::new(),
            removed: false,
        }
    }

    fn send(&mut self, channel: u32, command: u8, data: &[u8]) {
        let mut report = [0; REPORT];
        report[..4].copy_from_slice(&channel.to_be_bytes());
        report[4] = command;
        report[5..7].copy_from_slice(&(data.len() as u16).to_be_bytes());
        let first = data.len().min(REPORT - 7);
        report[7..7 + first].copy_from_slice(&data[..first]);
        self.out.push_back(report);
        for (i, part) in data[first..].chunks(REPORT - 5).enumerate() {
            let mut report = [0; REPORT];
            report[..4].copy_from_slice(&channel.to_be_bytes());
            report[4] = i as u8;
            report[5..5 + part.len()].copy_from_slice(part);
            self.out.push_back(report);
        }
    }
}

impl HidReports for Hid<'_> {
    fn write(&mut self, report: &[u8; REPORT]) -> Result<()> {
        if report[4] & 0x80 != 0 {
            self.command = report[4];
            self.expected = u16::from_be_bytes([report[5], report[6]]) as usize;
            self.incoming = report[7..].to_vec();
        } else {
            self.incoming.extend(&report[5..]);
        }
        if self.incoming.len() < self.expected {
            return Ok(());
        }
        let message = self.incoming[..self.expected].to_vec();
        match self.command {
            0x86 => {
                let mut answer = message;
                answer.extend(CHANNEL.to_be_bytes());
                answer.extend([2, 5, 7, 1, 0x05]);
                self.send(0xffff_ffff, 0x86, &answer);
            }
            0x90 => {
                self.send(0x0909_0909, 0x90, b"someone else's");
                self.send(CHANNEL, 0xbb, &[2]);
                match self.key.run(&message) {
                    Ok(answer) => self.send(CHANNEL, 0x90, &answer),
                    Err(_) => self.removed = true,
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn read(&mut self) -> Result<Option<[u8; REPORT]>> {
        match self.out.pop_front() {
            None if self.removed => Err(Error::Removed),
            report => Ok(report),
        }
    }
}

/// The key behind a system that asks for the PIN itself, as Windows does.
pub struct System<'a>(pub &'a mut VirtualFido);

impl SystemFido for System<'_> {
    fn assert(
        &mut self,
        credential_id: &[u8],
        client_data: &[u8],
        _: &Cancel,
    ) -> Result<Assertion> {
        let hash = Sha256::digest(client_data).to_vec();
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.0.token).unwrap();
        mac.update(&hash);
        let proof = mac.finalize().into_bytes().to_vec();
        let id = Value::Map(vec![("id".into(), Value::Bytes(credential_id.to_vec()))]);
        let request = Value::Map(vec![
            (1.into(), RP_ID.into()),
            (2.into(), Value::Bytes(hash)),
            (3.into(), Value::Array(vec![id])),
            (5.into(), Value::Map(vec![("up".into(), true.into())])),
            (6.into(), Value::Bytes(proof)),
        ]);
        let answer = self.0.get_assertion(&request)?.map_err(|code| match code {
            0x2e => Error::WrongKey,
            0x2d => Error::Cancelled,
            0x2f => Error::TouchTimeout,
            other => Error::Device(other.into()),
        })?;
        Ok(Assertion {
            authenticator_data: bytes(get(&answer, 2)),
            signature: bytes(get(&answer, 3)),
        })
    }
}

/// The key on NFC: CTAP2 in chained APDUs.
pub struct Nfc<'a> {
    pub key: &'a mut VirtualFido,
    chained: Vec<u8>,
    pending: Vec<u8>,
}

impl<'a> Nfc<'a> {
    pub fn new(key: &'a mut VirtualFido) -> Self {
        Self {
            key,
            chained: Vec::new(),
            pending: Vec::new(),
        }
    }
}

impl ApduTransport for Nfc<'_> {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let data = match apdu.get(4) {
            Some(len) if apdu.len() > 5 => &apdu[5..5 + *len as usize],
            _ => &[],
        };
        let mut answer = match (apdu[0], apdu[1]) {
            (0x00, 0xa4) => b"FIDO_2_0".to_vec(),
            (0x90, 0x10) => {
                self.chained.extend(data);
                vec![]
            }
            (0x80, 0x10) => {
                let mut all = std::mem::take(&mut self.chained);
                all.extend(data);
                self.key.run(&all)?
            }
            (0x80, 0xc0) => std::mem::take(&mut self.pending),
            _ => return Ok(Zeroizing::new(vec![0x6d, 0x00])),
        };
        let mut status = 0x9000u16;
        if answer.len() > 200 {
            self.pending = answer.split_off(200);
            status = 0x6100 | self.pending.len().min(255) as u16;
        }
        answer.extend(status.to_be_bytes());
        Ok(Zeroizing::new(answer))
    }
}
