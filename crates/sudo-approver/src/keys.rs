// SPDX-License-Identifier: Apache-2.0
//! Signing keys of approvers' devices: how they are written, how a signature is
//! checked, and the keys this service holds for the admins of a desktop.
//!
//! There is one algorithm, ECDSA on P-256 with SHA-256 and signatures in ASN.1
//! DER. Public keys are SubjectPublicKeyInfo (SPKI) in DER, and a key's ID is
//! the lowercase hex SHA-256 of those bytes.

use std::fs::DirBuilder;
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine};
use ring::rand::SystemRandom;
use ring::signature::{
    EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_ASN1,
    ECDSA_P256_SHA256_ASN1_SIGNING,
};
use serde::{Deserialize, Serialize};

use crate::accounts::Account;
use crate::files::{only_changeable_by, sha256, write_atomic};

/// The only algorithm there is so far.
pub const ALGORITHM: &str = "ecdsa-p256-sha256";

/// What comes before the uncompressed point in the SPKI of every P-256 key:
/// id-ecPublicKey with the named curve prime256v1.
const SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];
const POINT_LEN: usize = 65;

/// The point in the SPKI of a P-256 key. Exactly one form is accepted, so that a
/// key has one ID.
pub fn point(public_key: &[u8]) -> Result<&[u8], String> {
    public_key
        .strip_prefix(&SPKI_PREFIX)
        .filter(|p| p.len() == POINT_LEN && p[0] == 4)
        .ok_or_else(|| "not a P-256 public key (SubjectPublicKeyInfo in DER)".into())
}

pub fn key_id(public_key: &[u8]) -> String {
    sha256(public_key)
}

/// Whether `signature` over exactly `message` is by the key.
pub fn verify(algorithm: &str, public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    algorithm == ALGORITHM
        && point(public_key).is_ok_and(|point| {
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)
                .verify(message, signature)
                .is_ok()
        })
}

/// A private key that signs for one admin of this desktop.
pub struct SigningKey {
    pair: EcdsaKeyPair,
    pub public_key: Vec<u8>,
    pub key_id: String,
}

impl SigningKey {
    /// A new key as PKCS#8.
    pub fn generate() -> Result<Vec<u8>, String> {
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &SystemRandom::new())
            .map(|key| key.as_ref().to_vec())
            .map_err(|_| "no key can be made".into())
    }

    pub fn from_pkcs8(key: &[u8]) -> Result<Self, String> {
        let pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, key, &SystemRandom::new())
                .map_err(|e| format!("the key can't be read: {e}"))?;
        let public_key = [&SPKI_PREFIX, pair.public_key().as_ref()].concat();
        point(&public_key)?;
        Ok(Self {
            pair,
            key_id: key_id(&public_key),
            public_key,
        })
    }

    pub fn sign(&self, message: &[u8]) -> Result<Vec<u8>, String> {
        self.pair
            .sign(&SystemRandom::new(), message)
            .map(|s| s.as_ref().to_vec())
            .map_err(|_| "the signature can't be made".into())
    }
}

/// `<state_dir>/device-keys/<uid>.json`, readable by root only.
#[derive(Serialize, Deserialize)]
struct StoredKey {
    uid: u32,
    /// A user ID can pass to another account later, which must not get the key.
    user: String,
    algorithm: String,
    /// PKCS#8, Base64.
    private_key: String,
}

/// The keys of this desktop's admins, one for each.
pub struct KeyStore {
    dir: PathBuf,
    trusted_uid: u32,
    /// Two connections of one admin must not make two keys.
    making: Mutex<()>,
}

impl KeyStore {
    pub fn new(state_dir: &Path, trusted_uid: u32) -> Self {
        Self {
            dir: state_dir.join("device-keys"),
            trusted_uid,
            making: Mutex::default(),
        }
    }

    /// The account's own key, made the first time it is needed.
    pub fn of(&self, account: &Account) -> Result<SigningKey, String> {
        let _making = self.making.lock().expect("key lock");
        let path = self.dir.join(format!("{}.json", account.uid));
        let at = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        match std::fs::read(&path) {
            Ok(json) => {
                self.check(&path)?;
                let stored: StoredKey = serde_json::from_slice(&json).map_err(|e| at(&e))?;
                if stored.uid != account.uid || stored.algorithm != ALGORITHM {
                    return Err(at(&"not the key of this account"));
                }
                if stored.user == account.name {
                    let key = STANDARD.decode(stored.private_key).map_err(|e| at(&e))?;
                    return SigningKey::from_pkcs8(&key);
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            // Never replaced because of an error: the old one is enrolled.
            Err(e) => return Err(at(&e)),
        }
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.dir)
            .map_err(|e| at(&e))?;
        only_changeable_by(
            &self.dir.canonicalize().map_err(|e| at(&e))?,
            self.trusted_uid,
        )?;
        let key = SigningKey::generate()?;
        let json = serde_json::to_vec(&StoredKey {
            uid: account.uid,
            user: account.name.clone(),
            algorithm: ALGORITHM.into(),
            private_key: STANDARD.encode(&key),
        })
        .map_err(|e| at(&e))?;
        write_atomic(&path, &json, 0o600).map_err(|e| at(&e))?;
        SigningKey::from_pkcs8(&key)
    }

    fn check(&self, path: &Path) -> Result<(), String> {
        let real = path.canonicalize().map_err(|e| e.to_string())?;
        only_changeable_by(&real, self.trusted_uid)?;
        let mode = real.metadata().map_err(|e| e.to_string())?.mode();
        if mode & 0o077 != 0 {
            return Err(format!("{} can be read by others", path.display()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OTHER_KEY: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAECul+J75Nbtuy+xor+M9EJN9gmjfGJuHFR0CSb8CkXmphaVIKaIPksB6xMuGB3acA5iUJSFhYdfaFevZ6ewx6oA==";
    const OTHER_KEY_ID: &str = "9f0113efd8b1c6c4bdbc61f4a63b4a484b8586da5419b02504dfe9552c34cdac";
    const OTHER_SIGNATURE: &str = "MEUCIQCnLuevulP3tfQDe7aMSKvB+FSu2s/3A+yIJRSKMmtdnQIgNjmIUpGRjnnolLLR7RuWH/f6vYC/SDjTzU+BdumKU3k=";

    fn key() -> SigningKey {
        SigningKey::from_pkcs8(&SigningKey::generate().unwrap()).unwrap()
    }

    #[test]
    fn a_signature_counts_for_its_key_and_message_only() {
        let (a, b) = (key(), key());
        let signature = a.sign(b"message").unwrap();
        assert!(verify(ALGORITHM, &a.public_key, b"message", &signature));
        assert!(!verify(ALGORITHM, &a.public_key, b"massage", &signature));
        assert!(!verify(ALGORITHM, &b.public_key, b"message", &signature));
        assert!(!verify("none", &a.public_key, b"message", &signature));
        assert!(!verify("", &a.public_key, b"message", &signature));
        assert!(!verify(ALGORITHM, &a.public_key, b"message", b""));
        let mut longer = signature.clone();
        longer.push(0);
        assert!(!verify(ALGORITHM, &a.public_key, b"message", &longer));
    }

    /// Made with Go's crypto/ecdsa and crypto/x509, not with this code.
    #[test]
    fn keys_and_signatures_of_others_are_understood() {
        let key = STANDARD.decode(OTHER_KEY).unwrap();
        let signature = STANDARD.decode(OTHER_SIGNATURE).unwrap();
        assert!(verify(ALGORITHM, &key, b"workfort", &signature));
        assert_eq!(key_id(&key), OTHER_KEY_ID);
    }

    #[test]
    fn only_one_form_of_a_public_key_is_accepted() {
        let good = key().public_key;
        assert!(point(&good).is_ok());
        let mut longer = good.clone();
        longer.push(0);
        let mut compressed = good.clone();
        compressed[26] = 2;
        let mut curve = good.clone();
        curve[22] ^= 1;
        for bad in [
            &longer[..],
            &good[..90],
            &good[26..],
            &compressed,
            &curve,
            b"",
        ] {
            assert!(point(bad).is_err());
        }
    }
}
