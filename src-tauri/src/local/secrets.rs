//! Local WorkFort secrets: the OS keychain, or a `0600` file in the app config
//! directory where no keychain is available (headless Linux, a locked
//! keychain, or a value too long for the Windows Credential Manager).
//!
//! Values never go to logs or the UI.

use std::path::{Path, PathBuf};

/// Keychain service name of every Local WorkFort secret.
pub const KEYCHAIN_SERVICE: &str = "dev.workfort.local";

/// Key of the OIDC client secret Pylon issued to the app for `fort`.
pub fn oidc_client_secret_key(fort: &str) -> String {
    format!("oidc.client_secret.{fort}")
}

/// The sign-in keepers, as named in `pylon local-init` (`--auth-keeper`,
/// `--login-keeper`, `/seed/<keeper>/seed.json`).
pub const KEEPERS: [&str; 2] = ["auth-keeper", "login-keeper"];

/// Key of the Hive key Pylon issued to `keeper` (one of [`KEEPERS`]).
pub fn keeper_key_name(keeper: &str) -> String {
    format!("hive.keeper_key.{keeper}")
}

/// The stored Hive key of `keeper`, if there is one. An install set up before
/// Pylon `v0.21.0` has none. Errors never contain the value.
pub fn keeper_key(store: &SecretStore, keeper: &str) -> Result<Option<String>, String> {
    Ok(store
        .get(&keeper_key_name(keeper))?
        .filter(|v| !v.trim().is_empty()))
}

/// Whether both keepers' Hive keys are stored. False for an install set up
/// before Pylon `v0.21.0`; those keys can't be made later without a reset.
#[allow(dead_code)] // used by the keeper items (wi_3594b49c, wi_5ca2fd47)
pub fn keeper_keys_present(store: &SecretStore) -> Result<bool, String> {
    for k in KEEPERS {
        if keeper_key(store, k)?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Key of the proxy and extra-certificate settings.
pub const NETWORK_CONFIG_KEY: &str = "network-config";

/// A place to keep secrets. Errors are human readable and never contain values.
pub trait SecretBackend: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// The OS keychain (macOS Keychain, Windows Credential Manager, Secret Service).
#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
pub struct OsKeychain;

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
impl OsKeychain {
    fn entry(key: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| format!("keychain: {e}"))
    }
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
impl SecretBackend for OsKeychain {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        match Self::entry(key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        Self::entry(key)?
            .set_password(value)
            .map_err(|e| format!("keychain: {e}"))
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("keychain: {e}")),
        }
    }
}

/// One `0600` file per key in a `0700` directory.
pub struct FileSecrets {
    dir: PathBuf,
}

impl FileSecrets {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn path(&self, key: &str) -> PathBuf {
        let safe: String = key
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        self.dir.join(safe)
    }
}

impl SecretBackend for FileSecrets {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        match std::fs::read_to_string(self.path(key)) {
            Ok(v) => Ok(Some(v)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("secret file: {e}")),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        create_private_dir(&self.dir)?;
        write_private_file(&self.path(key), value.as_bytes())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        match std::fs::remove_file(self.path(key)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("secret file: {e}")),
        }
    }
}

/// Creates `dir` (and parents) with mode `0700` on Unix.
pub fn create_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| format!("create {}: {e}", dir.display()))
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))
    }
}

/// Writes `path` atomically with mode `0600` on Unix (the per-user profile ACL on Windows).
pub fn write_private_file(path: &Path, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&tmp)
        .map_err(|e| format!("write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        // `mode` only applies to new files.
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    f.write_all(data)
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("write {}: {e}", path.display()))?;
    drop(f);
    std::fs::rename(&tmp, path).map_err(|e| format!("write {}: {e}", path.display()))
}

/// The keychain first, then the file fallback.
pub struct SecretStore {
    keychain: Option<Box<dyn SecretBackend>>,
    file: FileSecrets,
}

impl SecretStore {
    /// The OS keychain with a file fallback in `dir`.
    pub fn os(dir: &Path) -> Self {
        #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
        let keychain: Option<Box<dyn SecretBackend>> = Some(Box::new(OsKeychain));
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        let keychain: Option<Box<dyn SecretBackend>> = None;
        Self {
            keychain,
            file: FileSecrets::new(dir),
        }
    }

    /// Files only (tests).
    #[cfg(test)]
    pub fn file_only(dir: &Path) -> Self {
        Self {
            keychain: None,
            file: FileSecrets::new(dir),
        }
    }

    #[cfg(test)]
    pub fn with_keychain(keychain: Box<dyn SecretBackend>, dir: &Path) -> Self {
        Self {
            keychain: Some(keychain),
            file: FileSecrets::new(dir),
        }
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        if let Some(k) = &self.keychain {
            match k.get(key) {
                Ok(Some(v)) => return Ok(Some(v)),
                Ok(None) => {}
                Err(e) => log::debug!("{e}; trying the secret file"),
            }
        }
        self.file.get(key)
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        if let Some(k) = &self.keychain {
            match k.set(key, value) {
                Ok(()) => {
                    // Don't leave an older plaintext copy behind.
                    let _ = self.file.delete(key);
                    return Ok(());
                }
                Err(e) => log::warn!("{e}; keeping the secret in a 0600 file instead"),
            }
        }
        self.file.set(key, value)
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        if let Some(k) = &self.keychain {
            if let Err(e) = k.delete(key) {
                log::warn!("{e}; deleting the 0600 secret file copy only");
            }
        }
        self.file.delete(key)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    /// A keychain stand-in; `broken` makes every call fail.
    #[derive(Clone, Default)]
    pub struct FakeKeychain {
        pub items: Arc<Mutex<HashMap<String, String>>>,
        pub broken: bool,
    }

    impl SecretBackend for FakeKeychain {
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            if self.broken {
                return Err("keychain: unavailable".into());
            }
            Ok(self.items.lock().unwrap().get(key).cloned())
        }
        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            if self.broken {
                return Err("keychain: unavailable".into());
            }
            self.items.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            if self.broken {
                return Err("keychain: unavailable".into());
            }
            self.items.lock().unwrap().remove(key);
            Ok(())
        }
    }

    #[test]
    fn keychain_is_preferred_and_no_file_is_left() {
        let dir = tempfile::tempdir().unwrap();
        let kc = FakeKeychain::default();
        let store = SecretStore::with_keychain(Box::new(kc.clone()), dir.path());
        store.set("k", "v").unwrap();
        assert_eq!(store.get("k").unwrap().as_deref(), Some("v"));
        assert_eq!(
            kc.items.lock().unwrap().get("k").map(String::as_str),
            Some("v")
        );
        assert!(!dir.path().join("k").exists());
        store.delete("k").unwrap();
        assert_eq!(store.get("k").unwrap(), None);
    }

    #[test]
    fn falls_back_to_a_0600_file_without_a_keychain() {
        let dir = tempfile::tempdir().unwrap();
        let kc = FakeKeychain {
            broken: true,
            ..Default::default()
        };
        let sub = dir.path().join("secrets");
        let store = SecretStore::with_keychain(Box::new(kc), &sub);
        store
            .set(&oidc_client_secret_key("local"), "s3cret")
            .unwrap();
        assert_eq!(
            store
                .get(&oidc_client_secret_key("local"))
                .unwrap()
                .as_deref(),
            Some("s3cret")
        );
        let path = sub.join("oidc.client_secret.local");
        assert!(path.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dmode = std::fs::metadata(&sub).unwrap().permissions().mode() & 0o777;
            assert_eq!(dmode, 0o700);
        }
        // A broken keychain must not block deleting the file copy (local_reset).
        store.delete(&oidc_client_secret_key("local")).unwrap();
        assert!(!path.exists());
        assert_eq!(store.get(&oidc_client_secret_key("local")).unwrap(), None);
    }
}
