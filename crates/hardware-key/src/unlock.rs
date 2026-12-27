// SPDX-License-Identifier: Apache-2.0
//! Unlocking one secret for one recipient.
//!
//! The key unwraps an `age` identity (`age-plugin-yubikey`'s `piv-p256`
//! stanza). That identity opens the encrypted document, the one selected
//! secret is sealed to the pinned recipient, and everything else is wiped. The
//! identity and the plaintext never leave this module.

use std::io::{Read, Write};
use std::sync::Mutex;

use age::secrecy::ExposeSecret;
use age::{DecryptError, Decryptor, Encryptor, Identity};
use age_core::format::{FileKey, Stanza};
use age_core::primitives::{aead_decrypt, hkdf};
use base64::prelude::{Engine, BASE64_STANDARD_NO_PAD};
use p256::elliptic_curve::sec1::ToSec1Point;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::certificate::fingerprint;
use crate::piv::{PivKey, TouchRule, Unlocked};
use crate::{Error, Result};

const STANZA: &str = "piv-p256";
const MAX_PLAINTEXT: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretUnlock {
    /// Shown to the person.
    pub document_name: String,
    /// The `age` file that holds the identity, wrapped to the hardware keys.
    pub wrapped_identity: Vec<u8>,
    pub document: Vec<u8>,
    /// Name of the [`DocumentFormat`].
    pub format: String,
    /// Where the secret is in the document.
    pub selector: Vec<String>,
    /// An `age1…` or `age1pq1…` recipient. Has to be a pinned one.
    pub recipient: String,
}

/// What this app allows for one enrolled unlock key. Pinned in the app or its
/// managed settings: a request can't bring its own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UnlockProfile {
    pub serial: u32,
    pub slot: u8,
    /// Uncompressed SEC1 point.
    pub public_key: Vec<u8>,
    #[serde(default)]
    pub touch: TouchRule,
}

/// The rule for exactly this key. One without a profile has to ask each time.
pub(crate) fn touch_rule(profiles: &[UnlockProfile], key: &PivKey) -> TouchRule {
    profiles
        .iter()
        .find(|p| p.serial == key.serial && p.slot == key.slot && p.public_key == key.public_key)
        .map_or(TouchRule::Always, |p| p.touch)
}

/// Decrypts an `age` file with the unlocked identity.
pub type Open<'a> = &'a dyn Fn(&[u8]) -> Result<Zeroizing<Vec<u8>>>;

/// How a document is opened. `age-json` is built in; the owner of another
/// format, such as SOPS, adds it natively.
pub trait DocumentFormat: Send + Sync {
    fn name(&self) -> &'static str;
    /// Returns only the selected secret.
    fn select(
        &self,
        document: &[u8],
        selector: &[String],
        open: Open<'_>,
    ) -> Result<Zeroizing<Vec<u8>>>;
}

/// An `age` file with a JSON object in it.
pub struct AgeJson;

impl DocumentFormat for AgeJson {
    fn name(&self) -> &'static str {
        "age-json"
    }

    fn select(
        &self,
        document: &[u8],
        selector: &[String],
        open: Open<'_>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let plain = open(document)?;
        let mut rest: &serde_json::value::RawValue =
            serde_json::from_slice(&plain).map_err(|_| Error::Rejected("unreadable document"))?;
        // Borrows from `plain`, so that no other secret is copied.
        for name in selector {
            let object: std::collections::BTreeMap<String, &serde_json::value::RawValue> =
                serde_json::from_str(rest.get())
                    .map_err(|_| Error::Rejected("the document has no such secret"))?;
            rest = object
                .get(name)
                .ok_or(Error::Rejected("the document has no such secret"))?;
        }
        let text: Zeroizing<String> = Zeroizing::new(
            serde_json::from_str(rest.get())
                .map_err(|_| Error::Rejected("the selected secret isn't a text"))?,
        );
        Ok(Zeroizing::new(text.as_bytes().to_vec()))
    }
}

/// Everything that can be checked before the key is touched.
pub(crate) fn check(unlock: &SecretUnlock, keys: &[PivKey], pinned: &[String]) -> Result<()> {
    if !pinned.contains(&unlock.recipient) {
        return Err(Error::Rejected("the recipient isn't a pinned one"));
    }
    parse_recipient(&unlock.recipient)?;
    if unlock.selector.is_empty() || unlock.selector.iter().any(String::is_empty) {
        return Err(Error::Rejected("it doesn't say which secret"));
    }
    if keys.is_empty() {
        return Err(Error::Rejected("it names no key"));
    }
    Ok(())
}

/// An `age1pq1…` recipient has about 2000 characters: nobody can compare that,
/// and it would push the rest off the screen. Its fingerprint covers all of it.
fn shortened(recipient: &str) -> String {
    match (
        recipient.get(..24),
        recipient.get(recipient.len().saturating_sub(12)..),
    ) {
        (Some(start), Some(end)) if recipient.len() > 100 => format!("{start}…{end}"),
        _ => recipient.to_owned(),
    }
}

pub(crate) fn lines(unlock: &SecretUnlock) -> Vec<(&'static str, String)> {
    vec![
        ("Document", unlock.document_name.clone()),
        ("Secret", unlock.selector.join(" → ")),
        ("Sealed for", shortened(&unlock.recipient)),
        (
            "Recipient fingerprint",
            fingerprint(unlock.recipient.as_bytes()),
        ),
        ("Document fingerprint", fingerprint(&unlock.document)),
    ]
}

/// Runs the whole path. `dispatch` is called right before the key is asked.
pub(crate) fn run(
    unlock: &SecretUnlock,
    format: &dyn DocumentFormat,
    card: Unlocked<'_>,
    key: &PivKey,
    dispatch: impl FnOnce() -> Result<()>,
) -> Result<Vec<u8>> {
    let wrapped = find_stanza(&unlock.wrapped_identity, key)?;
    dispatch()?;
    let mut card = card;
    let shared = card.agree_p256(&wrapped.point)?;
    let file_key = wrapped.open(&shared, key)?;
    drop(shared);
    let text = decrypt(&unlock.wrapped_identity, &Once(Mutex::new(Some(file_key))))?;
    let identity = parse_identity(&text)?;
    drop(text);
    let secret = format.select(&unlock.document, &unlock.selector, &|file| {
        decrypt(file, identity.as_ref())
    })?;
    drop(identity);
    let recipient = parse_recipient(&unlock.recipient)?;
    seal(recipient.as_ref(), &secret).map_err(|_| Error::Rejected("it can't be sealed"))
}

fn seal(recipient: &dyn age::Recipient, secret: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut sealed = Vec::new();
    let mut writer = Encryptor::with_recipients(std::iter::once(recipient))
        .map_err(std::io::Error::other)?
        .wrap_output(&mut sealed)?;
    writer.write_all(secret)?;
    writer.finish()?;
    Ok(sealed)
}

fn decrypt(file: &[u8], identity: &dyn Identity) -> Result<Zeroizing<Vec<u8>>> {
    let failed = |_| Error::Rejected("the encrypted data can't be opened");
    let decryptor = Decryptor::new_buffered(file).map_err(failed)?;
    let mut reader = decryptor
        .decrypt(std::iter::once(identity))
        .map_err(failed)?
        .take(MAX_PLAINTEXT);
    // Its size is bounded by the file's, so it never grows and leaves a copy.
    let mut plain = Zeroizing::new(Vec::with_capacity(file.len() + 32));
    reader
        .read_to_end(&mut plain)
        .map_err(|_| Error::Rejected("the encrypted data can't be opened"))?;
    Ok(plain)
}

#[allow(deprecated)]
fn parse_identity(text: &[u8]) -> Result<Box<dyn Identity>> {
    let bad = Error::Rejected("the wrapped identity can't be read");
    let text = std::str::from_utf8(text).map_err(|_| bad.clone())?;
    let mut lines = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'));
    let (Some(line), None) = (lines.next(), lines.next()) else {
        return Err(bad);
    };
    if let Ok(identity) = line.parse::<age::pq::Identity>() {
        return Ok(Box::new(identity));
    }
    match line.parse::<age::x25519::Identity>() {
        Ok(identity) => Ok(Box::new(identity)),
        Err(_) => Err(bad),
    }
}

// Plain X25519 recipients are still in use; age marks them as deprecated.
#[allow(deprecated)]
fn parse_recipient(text: &str) -> Result<Box<dyn age::Recipient>> {
    if let Ok(recipient) = text.parse::<age::pq::Recipient>() {
        return Ok(Box::new(recipient));
    }
    match text.parse::<age::x25519::Recipient>() {
        Ok(recipient) => Ok(Box::new(recipient)),
        Err(_) => Err(Error::Rejected("the recipient can't be read")),
    }
}

/// The `piv-p256` stanza of one key: `tag`, ephemeral point, wrapped file key.
struct Wrapped {
    /// Uncompressed, as the key wants it.
    point: [u8; 65],
    compressed: Vec<u8>,
    body: Vec<u8>,
}

fn compressed(key: &PivKey) -> Result<Vec<u8>> {
    let point = p256::PublicKey::from_sec1_bytes(&key.public_key)
        .map_err(|_| Error::Rejected("the enrolled public key isn't valid"))?;
    Ok(point.to_sec1_point(true).as_bytes().to_vec())
}

impl Wrapped {
    fn open(&self, shared: &[u8], key: &PivKey) -> Result<FileKey> {
        let mut salt = self.compressed.clone();
        salt.extend(compressed(key)?);
        let wrapping = Zeroizing::new(hkdf(&salt, STANZA.as_bytes(), shared));
        let plain = aead_decrypt(&wrapping, 16, &self.body).map_err(|_| Error::WrongKey)?;
        Ok(FileKey::init_with_mut(|k| {
            k.copy_from_slice(plain.expose_secret())
        }))
    }
}

/// Whether the identity is wrapped to this key at all.
pub(crate) fn check_wrapped(unlock: &SecretUnlock, key: &PivKey) -> Result<()> {
    find_stanza(&unlock.wrapped_identity, key).map(drop)
}

/// Reads the stanza for this key, without the key's help.
fn find_stanza(file: &[u8], key: &PivKey) -> Result<Wrapped> {
    struct Finder {
        tag: String,
        found: Mutex<Option<(String, Vec<u8>)>>,
    }
    impl Identity for Finder {
        fn unwrap_stanza(
            &self,
            stanza: &Stanza,
        ) -> Option<std::result::Result<FileKey, DecryptError>> {
            if let (STANZA, [tag, point]) = (stanza.tag.as_str(), &stanza.args[..]) {
                if *tag == self.tag {
                    let mut found = self.found.lock().unwrap_or_else(|e| e.into_inner());
                    found.get_or_insert_with(|| (point.clone(), stanza.body.clone()));
                }
            }
            None
        }
    }
    let bad = Error::Rejected("the wrapped identity can't be read");
    let tag = Sha256::digest(compressed(key)?);
    let finder = Finder {
        tag: BASE64_STANDARD_NO_PAD.encode(&tag[..4]),
        found: Mutex::new(None),
    };
    let decryptor = Decryptor::new_buffered(file).map_err(|_| bad.clone())?;
    // Always fails: the finder only looks.
    let _ = decryptor.decrypt(std::iter::once(&finder as &dyn Identity));
    let found = finder.found.into_inner().unwrap_or_else(|e| e.into_inner());
    let (point, body) = found.ok_or(Error::WrongKey)?;
    let compressed = BASE64_STANDARD_NO_PAD
        .decode(point)
        .map_err(|_| bad.clone())?;
    let point = p256::PublicKey::from_sec1_bytes(&compressed).map_err(|_| bad.clone())?;
    if compressed.len() != 33 || body.len() != 32 {
        return Err(bad);
    }
    Ok(Wrapped {
        point: point
            .to_sec1_point(false)
            .as_bytes()
            .try_into()
            .map_err(|_| bad)?,
        compressed,
        body,
    })
}

/// Gives out a file key that the hardware key already unwrapped.
struct Once(Mutex<Option<FileKey>>);

impl Identity for Once {
    fn unwrap_stanza(&self, stanza: &Stanza) -> Option<std::result::Result<FileKey, DecryptError>> {
        if stanza.tag != STANZA {
            return None;
        }
        self.0.lock().ok()?.take().map(Ok)
    }
}
