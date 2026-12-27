// SPDX-License-Identifier: Apache-2.0
//! Approving with a FIDO2 key, over CTAP2.
//!
//! Raw CTAP2 proves nothing about a web origin, so this never claims one. The
//! credential is enrolled for [`RP_ID`], which no website can have, and signs
//! a statement of its own ([`client_data_hash`]) that no WebAuthn verifier
//! accepts. The proof is the signature over a fresh challenge; PRF
//! (`hmac-secret`) output proves nothing here and isn't requested.

use aes::cipher::{block_padding::NoPadding, BlockModeDecrypt, BlockModeEncrypt, KeyIvInit};
use ciborium::Value;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use p256::ecdsa::signature::hazmat::PrehashVerifier;
use p256::ecdsa::{DerSignature, VerifyingKey};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::elliptic_curve::Generate;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::piv::{command, Pin};
use crate::transport::{ApduTransport, Cancel, CtapTransport, SystemFido};
use crate::{Error, Result};

/// Not a domain name, so no web page can use or imitate this credential.
pub const RP_ID: &str = "workfort-native-approval:v1";
const DOMAIN: &[u8] = b"workfort native hardware-key approval v1";

const GET_ASSERTION: u8 = 0x02;
const GET_INFO: u8 = 0x04;
const CLIENT_PIN: u8 = 0x06;
const FLAG_PRESENT: u8 = 0x01;
const FLAG_VERIFIED: u8 = 0x04;

/// What the service wants approved, in words, with its single-use challenge.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub action: String,
    pub challenge: [u8; 32],
}

/// A credential enrolled for [`RP_ID`], apart from any passkey.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FidoKey {
    pub label: String,
    pub credential_id: Vec<u8>,
    /// Uncompressed SEC1 P-256 point.
    pub public_key: Vec<u8>,
    /// The last signature counter that the verifier saw.
    pub sign_count: u32,
}

pub struct Assertion {
    pub authenticator_data: Vec<u8>,
    pub signature: Vec<u8>,
}

/// What the key signs: this request, in this revision, with this challenge and
/// exactly this content.
pub fn client_data_hash(binding_digest: &[u8; 32], approval: &Approval) -> [u8; 32] {
    Sha256::digest(client_data(binding_digest, approval)).into()
}

/// What [`client_data_hash`] hashes, for a system that wants to hash it itself.
fn client_data(binding_digest: &[u8; 32], approval: &Approval) -> Vec<u8> {
    let len = (DOMAIN.len() as u32).to_be_bytes();
    [&len, DOMAIN, &approval.challenge, binding_digest].concat()
}

/// The verifier's check. The app runs it too, before it reports a success.
/// Whether the challenge is still unused is for the verifier to know.
pub fn verify(key: &FidoKey, client_data_hash: &[u8; 32], assertion: &Assertion) -> Result<()> {
    let data = &assertion.authenticator_data;
    if data.len() < 37 || data[..32] != Sha256::digest(RP_ID)[..] {
        return Err(Error::Rejected("the approval is for something else"));
    }
    if data[32] & (FLAG_PRESENT | FLAG_VERIFIED) != FLAG_PRESENT | FLAG_VERIFIED {
        return Err(Error::Rejected("the key didn't check the PIN and a touch"));
    }
    let count = u32::from_be_bytes([data[33], data[34], data[35], data[36]]);
    if (count, key.sign_count) != (0, 0) && count <= key.sign_count {
        return Err(Error::Rejected("the key's counter went back"));
    }
    let bad = |_| Error::Rejected("the approval's signature isn't valid");
    let public_key = VerifyingKey::from_sec1_bytes(&key.public_key).map_err(bad)?;
    let signature = DerSignature::from_bytes(&assertion.signature).map_err(bad)?;
    let mut hash = Sha256::new();
    hash.update(data);
    hash.update(client_data_hash);
    public_key
        .verify_prehash(&hash.finalize(), &signature)
        .map_err(bad)
}

/// Checks that the key has the credential, sends the PIN once, and asks for the
/// touch. `dispatch` is called right before that.
pub(crate) fn assert(
    transport: &mut dyn CtapTransport,
    key: &FidoKey,
    client_data_hash: &[u8; 32],
    pin: Pin,
    cancel: &Cancel,
    dispatch: impl FnOnce() -> Result<()>,
) -> Result<Assertion> {
    cancel.check()?;
    let info = call(transport, GET_INFO, None, cancel)?;
    let options = field(&info, 4);
    let option = |name: &str| {
        options
            .and_then(|o| entry(o, name))
            .and_then(Value::as_bool)
    };
    let fido2 = field(&info, 1).and_then(Value::as_array).is_some_and(|v| {
        v.iter()
            .filter_map(Value::as_text)
            .any(|v| v.starts_with("FIDO_2"))
    });
    if !fido2 {
        return Err(Error::Unsupported("a key without FIDO2"));
    }
    if option("clientPin") != Some(true) {
        return Err(Error::Unsupported("a FIDO2 key without a PIN"));
    }
    let protocols: Vec<i128> = field(&info, 6)
        .and_then(Value::as_array)
        .map(|v| v.iter().filter_map(integer).collect())
        .unwrap_or_default();
    let protocol = match () {
        _ if protocols.contains(&2) => Protocol::Two,
        _ if protocols.contains(&1) => Protocol::One,
        _ => return Err(Error::Unsupported("the key's PIN protocol")),
    };

    // Without a touch or PIN, so that a wrong key never gets the PIN.
    call(
        transport,
        GET_ASSERTION,
        Some(request(key, client_data_hash, false, None)),
        cancel,
    )?;

    let token = pin_token(
        transport,
        protocol,
        option("pinUvAuthToken") == Some(true),
        pin,
        cancel,
    )?;
    let proof = protocol.authenticate(&token, client_data_hash);
    drop(token);
    cancel.check()?;
    dispatch()?;
    let answer = call(
        transport,
        GET_ASSERTION,
        Some(request(
            key,
            client_data_hash,
            true,
            Some((protocol, proof)),
        )),
        cancel,
    )?;
    let bytes = |n| field(&answer, n).and_then(Value::as_bytes).cloned();
    if let Some(id) = field(&answer, 1).and_then(|c| entry(c, "id")) {
        if id.as_bytes() != Some(&key.credential_id) {
            return Err(Error::WrongKey);
        }
    }
    let assertion = Assertion {
        authenticator_data: bytes(2).ok_or(Error::Device(0))?,
        signature: bytes(3).ok_or(Error::Device(0))?,
    };
    verify(key, client_data_hash, &assertion)?;
    Ok(assertion)
}

/// The same approval through the system's own FIDO2 service, which asks for the
/// PIN and the touch. Its answer has to pass the same check.
pub(crate) fn assert_by_system(
    system: &mut dyn SystemFido,
    key: &FidoKey,
    binding_digest: &[u8; 32],
    approval: &Approval,
    cancel: &Cancel,
    dispatch: impl FnOnce() -> Result<()>,
) -> Result<Assertion> {
    cancel.check()?;
    let client_data = client_data(binding_digest, approval);
    dispatch()?;
    let assertion = system.assert(&key.credential_id, &client_data, cancel)?;
    verify(key, &Sha256::digest(&client_data).into(), &assertion)?;
    Ok(assertion)
}

fn request(
    key: &FidoKey,
    client_data_hash: &[u8; 32],
    touch: bool,
    proof: Option<(Protocol, Vec<u8>)>,
) -> Value {
    let credential = Value::Map(vec![
        ("id".into(), Value::Bytes(key.credential_id.clone())),
        ("type".into(), "public-key".into()),
    ]);
    let mut map = vec![
        (1.into(), RP_ID.into()),
        (2.into(), Value::Bytes(client_data_hash.to_vec())),
        (3.into(), Value::Array(vec![credential])),
        (5.into(), Value::Map(vec![("up".into(), touch.into())])),
    ];
    if let Some((protocol, proof)) = proof {
        map.push((6.into(), Value::Bytes(proof)));
        map.push((7.into(), protocol.number().into()));
    }
    Value::Map(map)
}

fn pin_token(
    transport: &mut dyn CtapTransport,
    protocol: Protocol,
    permissions: bool,
    pin: Pin,
    cancel: &Cancel,
) -> Result<Zeroizing<Vec<u8>>> {
    let ask = Value::Map(vec![
        (1.into(), protocol.number().into()),
        (2.into(), 2.into()),
    ]);
    let answer = call(transport, CLIENT_PIN, Some(ask), cancel)?;
    let theirs = field(&answer, 1).ok_or(Error::Device(0))?;
    let coordinate = |n: i128| {
        theirs
            .as_map()?
            .iter()
            .find(|(k, _)| integer(k) == Some(n))
            .and_then(|(_, v)| v.as_bytes())
            .filter(|b| b.len() == 32)
    };
    let mut point = vec![4];
    point.extend(coordinate(-2).ok_or(Error::Device(0))?);
    point.extend(coordinate(-3).ok_or(Error::Device(0))?);
    let theirs = p256::PublicKey::from_sec1_bytes(&point).map_err(|_| Error::Device(0))?;
    let ours = p256::ecdh::EphemeralSecret::generate();
    let point = ours.public_key().to_sec1_point(false);
    let point = point.as_bytes();
    let shared = protocol.derive(ours.diffie_hellman(&theirs).raw_secret_bytes());

    let hash = Zeroizing::new(<[u8; 32]>::from(Sha256::digest(pin.bytes())));
    drop(pin);
    let hash = protocol.encrypt(&shared, &hash[..16]);
    let cose = Value::Map(vec![
        (1.into(), 2.into()),
        (3.into(), (-25).into()),
        ((-1).into(), 1.into()),
        ((-2).into(), Value::Bytes(point[1..33].to_vec())),
        ((-3).into(), Value::Bytes(point[33..].to_vec())),
    ]);
    let mut map = vec![
        (1.into(), protocol.number().into()),
        (2.into(), if permissions { 9 } else { 5 }.into()),
        (3.into(), cose),
        (6.into(), Value::Bytes(hash)),
    ];
    if permissions {
        // getAssertion for this RP ID only.
        map.push((9.into(), 2.into()));
        map.push((10.into(), RP_ID.into()));
    }
    let answer = match call(transport, CLIENT_PIN, Some(Value::Map(map)), cancel) {
        Err(Error::WrongPin { .. }) => {
            return Err(Error::WrongPin {
                retries: retries(transport, protocol, cancel),
            })
        }
        answer => answer?,
    };
    let token = field(&answer, 2)
        .and_then(Value::as_bytes)
        .ok_or(Error::Device(0))?;
    protocol.decrypt(&shared, token)
}

/// Only reads the counter; sends no PIN.
fn retries(transport: &mut dyn CtapTransport, protocol: Protocol, cancel: &Cancel) -> Option<u8> {
    let ask = Value::Map(vec![
        (1.into(), protocol.number().into()),
        (2.into(), 1.into()),
    ]);
    let answer = call(transport, CLIENT_PIN, Some(ask), cancel).ok()?;
    integer(field(&answer, 3)?)?.try_into().ok()
}

fn call(
    transport: &mut dyn CtapTransport,
    code: u8,
    parameters: Option<Value>,
    cancel: &Cancel,
) -> Result<Value> {
    let mut message = vec![code];
    if let Some(parameters) = parameters {
        ciborium::into_writer(&parameters, &mut message).map_err(|_| Error::Device(0))?;
    }
    let answer = transport.exchange(&message, cancel)?;
    let (status, body) = answer.split_first().ok_or(Error::Device(0))?;
    match status {
        0x00 if body.is_empty() => Ok(Value::Null),
        0x00 => ciborium::from_reader(body).map_err(|_| Error::Device(0)),
        0x2e | 0x22 => Err(Error::WrongKey),
        0x27 | 0x2d => Err(Error::Cancelled),
        0x2f | 0x3a => Err(Error::TouchTimeout),
        0x31 => Err(Error::WrongPin { retries: None }),
        0x32 | 0x34 => Err(Error::PinBlocked),
        0x35 => Err(Error::Unsupported("a FIDO2 key without a PIN")),
        other => Err(Error::Device(*other as u16)),
    }
}

fn integer(value: &Value) -> Option<i128> {
    value.as_integer().map(i128::from)
}

fn field(value: &Value, key: i128) -> Option<&Value> {
    let map = value.as_map()?;
    map.iter()
        .find(|(k, _)| integer(k) == Some(key))
        .map(|(_, v)| v)
}

fn entry<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    let map = value.as_map()?;
    map.iter()
        .find(|(k, _)| k.as_text() == Some(key))
        .map(|(_, v)| v)
}

/// The PIN/UV auth protocols of CTAP 2.1, 6.5.6 and 6.5.7.
#[derive(Clone, Copy, PartialEq)]
enum Protocol {
    One,
    Two,
}

/// The AES key of the shared secret. Its HMAC key is only for changing PINs.
type Shared = Zeroizing<[u8; 32]>;

impl Protocol {
    fn number(self) -> i32 {
        match self {
            Self::One => 1,
            Self::Two => 2,
        }
    }

    fn derive(self, z: &[u8]) -> Shared {
        match self {
            Self::One => Zeroizing::new(Sha256::digest(z).into()),
            Self::Two => {
                let mut key = Zeroizing::new([0; 32]);
                Hkdf::<Sha256>::new(Some(&[0; 32]), z)
                    .expand(b"CTAP2 AES key", &mut key[..])
                    .expect("32 bytes is a valid length");
                key
            }
        }
    }

    fn encrypt(self, shared: &Shared, plain: &[u8]) -> Vec<u8> {
        let iv: [u8; 16] = match self {
            Self::One => [0; 16],
            Self::Two => rand::random(),
        };
        let sealed = cbc::Encryptor::<aes::Aes256>::new((&**shared).into(), (&iv).into())
            .encrypt_padded_vec::<NoPadding>(plain);
        match self {
            Self::One => sealed,
            Self::Two => [&iv[..], &sealed].concat(),
        }
    }

    fn decrypt(self, shared: &Shared, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let (iv, sealed) = match self {
            Self::One => ([0; 16], sealed),
            Self::Two => {
                let (iv, rest) = sealed.split_first_chunk::<16>().ok_or(Error::Device(0))?;
                (*iv, rest)
            }
        };
        cbc::Decryptor::<aes::Aes256>::new((&**shared).into(), (&iv).into())
            .decrypt_padded_vec::<NoPadding>(sealed)
            .map(Zeroizing::new)
            .map_err(|_| Error::Device(0))
    }

    fn authenticate(self, token: &[u8], message: &[u8]) -> Vec<u8> {
        let mut mac = Hmac::<Sha256>::new_from_slice(token).expect("HMAC takes any key length");
        mac.update(message);
        let mut tag = mac.finalize().into_bytes().to_vec();
        if self == Self::One {
            tag.truncate(16);
        }
        tag
    }
}

/// CTAP2 over a smart card connection: NFC.
pub struct NfcCtap<T> {
    transport: T,
}

impl<T: ApduTransport> NfcCtap<T> {
    pub fn open(mut transport: T) -> Result<Self> {
        let aid = [0xa0, 0x00, 0x00, 0x06, 0x47, 0x2f, 0x00, 0x01];
        command(&mut transport, [0x00, 0xa4, 0x04, 0x00], &aid).map_err(|e| match e {
            Error::Device(_) => Error::Unsupported("a key without FIDO2"),
            e => e,
        })?;
        Ok(Self { transport })
    }
}

impl<T: ApduTransport> CtapTransport for NfcCtap<T> {
    fn exchange(&mut self, request: &[u8], cancel: &Cancel) -> Result<Zeroizing<Vec<u8>>> {
        cancel.check()?;
        command(&mut self.transport, [0x80, 0x10, 0x00, 0x00], request)
    }
}
