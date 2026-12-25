// SPDX-License-Identifier: Apache-2.0
//! The devices whose signatures count on this machine, in a root-owned file.
//!
//! Like the config, nothing that talks to the service can change the list. An
//! approver does it with `workfort-sudo-approver device` and their own `sudo`,
//! and the service reads it again for every answer.

use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixDatagram;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use nix::fcntl::{Flock, FlockArg};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::files::{only_changeable_by, write_atomic};
use crate::keys::{key_id, point, ALGORITHM};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Device {
    /// Lowercase hex SHA-256 of the public key.
    pub key_id: String,
    pub algorithm: String,
    /// SubjectPublicKeyInfo in DER, Base64.
    pub public_key: String,
    /// The Linux account of this machine that the device answers for.
    pub user: String,
    pub added_at: DateTime<Utc>,
    pub added_by: String,
}

impl Device {
    /// The key's bytes, if the entry is what `add` writes.
    pub fn key(&self) -> Result<Vec<u8>, String> {
        let key = decode_key(&self.public_key)?;
        if key_id(&key) != self.key_id || self.algorithm != ALGORITHM {
            return Err(format!("the entry of device {} is damaged", self.key_id));
        }
        Ok(key)
    }
}

/// A public key as WorkFort shows it: SPKI in DER, as Base64.
pub fn decode_key(text: &str) -> Result<Vec<u8>, String> {
    let key = STANDARD
        .decode(text.trim())
        .map_err(|e| format!("the public key is not valid Base64: {e}"))?;
    point(&key)?;
    Ok(key)
}

/// A key ID in groups of four, to compare by eye.
pub fn fingerprint(key_id: &str) -> String {
    let chars: Vec<char> = key_id.chars().collect();
    let groups: Vec<String> = chars.chunks(4).map(|c| c.iter().collect()).collect();
    groups.join(" ")
}

pub struct Devices {
    state_dir: PathBuf,
    trusted_uid: u32,
}

impl Devices {
    pub fn new(state_dir: &Path, trusted_uid: u32) -> Self {
        Self {
            state_dir: state_dir.to_owned(),
            trusted_uid,
        }
    }

    fn path(&self) -> PathBuf {
        self.state_dir.join("devices.json")
    }

    /// The list as it is now. No file is an empty list; one that others can
    /// change, or that can't be read, is an error.
    pub fn list(&self) -> Result<Vec<Device>, String> {
        let path = self.path();
        let at = |e: String| format!("{}: {e}", path.display());
        let json = match std::fs::read(&path) {
            Ok(json) => json,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(at(e.to_string())),
        };
        let real = path.canonicalize().map_err(|e| at(e.to_string()))?;
        only_changeable_by(&real, self.trusted_uid)?;
        serde_json::from_slice(&json).map_err(|e| at(e.to_string()))
    }

    pub fn find(&self, key_id: &str) -> Result<Option<Device>, String> {
        Ok(self.list()?.into_iter().find(|d| d.key_id == key_id))
    }

    /// Adds a device for `user`, whom the caller has checked.
    pub fn add(&self, user: &str, public_key: &[u8], by: &str) -> Result<Device, String> {
        point(public_key)?;
        let device = Device {
            key_id: key_id(public_key),
            algorithm: ALGORITHM.into(),
            public_key: STANDARD.encode(public_key),
            user: user.to_owned(),
            added_at: Utc::now(),
            added_by: by.to_owned(),
        };
        self.change("device_added", &device, by, |all| {
            if let Some(there) = all.iter().find(|d| d.key_id == device.key_id) {
                return Err(format!(
                    "this device is on the list already, for {}",
                    there.user
                ));
            }
            all.push(device.clone());
            Ok(())
        })?;
        Ok(device)
    }

    pub fn remove(&self, key_id: &str, by: &str) -> Result<Device, String> {
        let device = self
            .find(key_id)?
            .ok_or_else(|| format!("there is no device {key_id}"))?;
        self.change("device_removed", &device, by, |all| {
            all.retain(|d| d.key_id != key_id);
            Ok(())
        })?;
        Ok(device)
    }

    fn change(
        &self,
        event: &str,
        device: &Device,
        by: &str,
        f: impl FnOnce(&mut Vec<Device>) -> Result<(), String>,
    ) -> Result<(), String> {
        let at = |e: std::io::Error| format!("{}: {e}", self.state_dir.display());
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(self.state_dir.join("devices.lock"))
            .map_err(at)?;
        let _lock = Flock::lock(lock, FlockArg::LockExclusive).map_err(|(_, e)| at(e.into()))?;
        let mut all = self.list()?;
        f(&mut all)?;
        let json = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
        // Logged first: no change without a trace of it.
        self.log(event, device, by, None).map_err(at)?;
        write_atomic(&self.path(), &json, 0o600).map_err(|e| {
            let _ = self.log("device_change_failed", device, by, Some(&e.to_string()));
            at(e)
        })
    }

    /// Writes to `devices.log` and to the system's log.
    fn log(&self, event: &str, d: &Device, by: &str, why: Option<&str>) -> std::io::Result<()> {
        let line = json!({
            "at": Utc::now(), "event": event, "key_id": d.key_id, "user": d.user, "by": by, "why": why,
        });
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(self.state_dir.join("devices.log"))?;
        file.write_all(format!("{line}\n").as_bytes())?;
        file.sync_all()?;
        // authpriv.notice. A machine without a system log still has the file.
        if let Ok(socket) = UnixDatagram::unbound() {
            let message = format!("<85>workfort-sudo-approver: audit {line}");
            let _ = socket.set_nonblocking(true);
            let _ = socket.send_to(message.as_bytes(), "/dev/log");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::SigningKey;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn devices_are_added_removed_and_logged() {
        let dir = tempfile::tempdir().unwrap();
        let me = nix::unistd::getuid().as_raw();
        let devices = Devices::new(dir.path(), me);
        assert_eq!(devices.list(), Ok(vec![]));
        let key = SigningKey::from_pkcs8(&SigningKey::generate().unwrap()).unwrap();
        let added = devices.add("ann", &key.public_key, "ann").unwrap();
        assert_eq!(added.key_id, key.key_id);
        assert_eq!(added.key().unwrap(), key.public_key);
        // One device answers for one account.
        assert!(devices.add("ben", &key.public_key, "ben").is_err());
        assert_eq!(devices.find(&key.key_id), Ok(Some(added)));
        assert!(devices.add("ann", b"no key", "ann").is_err());

        let path = dir.path().join("devices.json");
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o666)).unwrap();
        assert!(devices.list().is_err());
        std::fs::set_permissions(&path, PermissionsExt::from_mode(0o600)).unwrap();
        assert!(Devices::new(dir.path(), me + 1).list().is_err());

        devices.remove(&key.key_id, "ben").unwrap();
        assert!(devices.remove(&key.key_id, "ben").is_err());
        assert_eq!(devices.list(), Ok(vec![]));
        let log = std::fs::read_to_string(dir.path().join("devices.log")).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(
            (&lines[0]["event"], &lines[0]["by"], &lines[0]["key_id"]),
            (&json!("device_added"), &json!("ann"), &json!(key.key_id))
        );
        assert_eq!(
            (&lines[1]["event"], &lines[1]["by"]),
            (&json!("device_removed"), &json!("ben"))
        );
    }

    #[test]
    fn a_changed_entry_is_not_used() {
        let key = |_| SigningKey::from_pkcs8(&SigningKey::generate().unwrap()).unwrap();
        let (a, b) = (key(0), key(1));
        let good = Device {
            key_id: a.key_id.clone(),
            algorithm: ALGORITHM.into(),
            public_key: STANDARD.encode(&a.public_key),
            user: "ann".into(),
            added_at: Utc::now(),
            added_by: "ann".into(),
        };
        assert!(good.key().is_ok());
        let other_key = STANDARD.encode(&b.public_key);
        assert!(Device {
            public_key: other_key,
            ..good.clone()
        }
        .key()
        .is_err());
        assert!(Device {
            algorithm: "none".into(),
            ..good
        }
        .key()
        .is_err());
    }
}
