// SPDX-License-Identifier: Apache-2.0
//! Synthetic secrets in the real formats: an identity wrapped the way
//! `age-plugin-yubikey` does it, and SOPS and `age` documents for it.

use std::collections::HashSet;
use std::io::Write;

use aes_gcm::aead::consts::U32;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{AesGcm, Nonce};
use age::secrecy::ExposeSecret;
use age_core::format::{FileKey, Stanza};
use age_core::primitives::{aead_encrypt, hkdf};
use base64::prelude::{Engine, BASE64_STANDARD, BASE64_STANDARD_NO_PAD};
use hardware_key::unlock::{DocumentFormat, Open, SecretUnlock};
use hardware_key::{Error, Result};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::elliptic_curve::Generate;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub const SECRET: &str = "synthetic-secret-value-7f3a";
pub const OTHER_SECRET: &str = "synthetic-other-value-91bc";

/// The recipient side of `age-plugin-yubikey` 0.5 (`format.rs`).
struct PivRecipient(p256::PublicKey);

impl age::Recipient for PivRecipient {
    fn wrap_file_key(
        &self,
        file_key: &FileKey,
    ) -> std::result::Result<(Vec<Stanza>, HashSet<String>), age::EncryptError> {
        let ephemeral = p256::ecdh::EphemeralSecret::generate();
        let point = ephemeral.public_key().to_sec1_point(true);
        let own = self.0.to_sec1_point(true);
        let shared = ephemeral.diffie_hellman(&self.0);
        let salt = [point.as_bytes(), own.as_bytes()].concat();
        let key = hkdf(&salt, b"piv-p256", shared.raw_secret_bytes());
        let stanza = Stanza {
            tag: "piv-p256".into(),
            args: vec![
                BASE64_STANDARD_NO_PAD.encode(&Sha256::digest(own.as_bytes())[..4]),
                BASE64_STANDARD_NO_PAD.encode(point.as_bytes()),
            ],
            body: aead_encrypt(&key, file_key.expose_secret()),
        };
        Ok((vec![stanza], HashSet::new()))
    }
}

pub fn wrap(identity: &str, keys: &[Vec<u8>]) -> Vec<u8> {
    let recipients: Vec<PivRecipient> = keys
        .iter()
        .map(|k| PivRecipient(p256::PublicKey::from_sec1_bytes(k).unwrap()))
        .collect();
    let encryptor =
        age::Encryptor::with_recipients(recipients.iter().map(|r| r as &dyn age::Recipient))
            .unwrap();
    let mut out = Vec::new();
    let mut writer = encryptor.wrap_output(&mut out).unwrap();
    writer.write_all(identity.as_bytes()).unwrap();
    writer.finish().unwrap();
    out
}

type SopsCipher = AesGcm<aes::Aes256, U32>;

/// The part of SOPS v3 (JSON, `age`) that selecting one value needs. It stands
/// in for the integration that Infrastructure owns.
pub struct Sops;

fn sops_value(key: &[u8; 32], plain: &str, path: &str) -> String {
    let iv: [u8; 32] = rand::random();
    let cipher = SopsCipher::new(key.into());
    let payload = Payload {
        msg: plain.as_bytes(),
        aad: path.as_bytes(),
    };
    let mut data = cipher.encrypt(&Nonce::from(iv), payload).unwrap();
    let tag = data.split_off(data.len() - 16);
    let b64 = |b: &[u8]| BASE64_STANDARD.encode(b);
    format!(
        "ENC[AES256_GCM,data:{},iv:{},tag:{},type:str]",
        b64(&data),
        b64(&iv),
        b64(&tag)
    )
}

impl DocumentFormat for Sops {
    fn name(&self) -> &'static str {
        "sops-json"
    }

    fn select(
        &self,
        document: &[u8],
        selector: &[String],
        open: Open<'_>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let bad = || Error::Rejected("unreadable document");
        let document: Value = serde_json::from_slice(document).map_err(|_| bad())?;
        let sealed = document["sops"]["age"][0]["enc"].as_str().ok_or_else(bad)?;
        let key = open(&BASE64_STANDARD.decode(sealed).map_err(|_| bad())?)?;
        let value = selector.iter().fold(&document, |v, name| &v[name.as_str()]);
        let value = value
            .as_str()
            .and_then(|v| v.strip_prefix("ENC[AES256_GCM,"));
        let part = |name: &str| {
            let part = value?.trim_end_matches(']').split(',');
            let part = part
                .filter_map(|p| p.split_once(':'))
                .find(|p| p.0 == name)?;
            BASE64_STANDARD.decode(part.1).ok()
        };
        let (data, iv, tag) = (part("data"), part("iv"), part("tag"));
        let sealed = [data.ok_or_else(bad)?, tag.ok_or_else(bad)?].concat();
        let iv: [u8; 32] = iv.and_then(|v| v.try_into().ok()).ok_or_else(bad)?;
        let path: String = selector.iter().map(|s| format!("{s}:")).collect();
        let payload = Payload {
            msg: &sealed,
            aad: path.as_bytes(),
        };
        SopsCipher::new_from_slice(&key)
            .map_err(|_| bad())?
            .decrypt(&Nonce::from(iv), payload)
            .map(Zeroizing::new)
            .map_err(|_| bad())
    }
}

pub struct Secrets {
    /// The general identity. It must never show up in a result.
    pub identity: String,
    pub recipient: age::pq::Identity,
    pub other_recipient: age::pq::Identity,
    pub sops: SecretUnlock,
    pub age_json: SecretUnlock,
}

impl Secrets {
    /// `keys` are the public points of the hardware keys' unlock slots.
    pub fn new(keys: &[Vec<u8>]) -> Self {
        let identity = age::pq::Identity::generate();
        let recipient = age::pq::Identity::generate();
        let text = identity.to_string().expose_secret().to_owned();
        let wrapped = wrap(&format!("# synthetic\n{text}\n"), keys);

        let key: [u8; 32] = rand::random();
        let sops = json!({
            "db": {
                "password": sops_value(&key, SECRET, "db:password:"),
                "other": sops_value(&key, OTHER_SECRET, "db:other:"),
            },
            "sops": { "age": [{
                "recipient": identity.to_public().to_string(),
                "enc": BASE64_STANDARD.encode(age::encrypt(&identity.to_public(), &key).unwrap()),
            }]},
        });
        let plain = json!({ "db": { "password": SECRET, "other": OTHER_SECRET } }).to_string();
        let unlock = |format: &str, document| SecretUnlock {
            document_name: "synthetic.json".into(),
            wrapped_identity: wrapped.clone(),
            document,
            format: format.into(),
            selector: vec!["db".into(), "password".into()],
            recipient: recipient.to_public().to_string(),
        };
        Self {
            sops: unlock("sops-json", sops.to_string().into_bytes()),
            age_json: unlock(
                "age-json",
                age::encrypt(&identity.to_public(), plain.as_bytes()).unwrap(),
            ),
            identity: text,
            recipient,
            other_recipient: age::pq::Identity::generate(),
        }
    }
}
