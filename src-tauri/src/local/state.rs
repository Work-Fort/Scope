//! Local WorkFort state kept in the app config directory (`<config>/local/`).

use super::secrets::{create_private_dir, write_private_file, SecretStore};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Fort ID of the Local WorkFort fort.
pub const LOCAL_FORT_ID: &str = "local";
/// What users see. Never "Scope".
pub const LOCAL_FORT_NAME: &str = "Local WorkFort";
/// Pylon's local sign-in client and the fixed loopback callback (#workfort#4240).
pub const LOCAL_CLIENT_ID: &str = "workfort-app";
pub const LOCAL_REDIRECT_URI: &str = "http://127.0.0.1:16199/auth/callback";

#[derive(Debug, Clone)]
pub struct LocalPaths {
    pub dir: PathBuf,
}

impl LocalPaths {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            dir: config_dir.join("local"),
        }
    }

    pub fn config(&self) -> PathBuf {
        self.dir.join("config.json")
    }
    pub fn fort(&self) -> PathBuf {
        self.dir.join("fort.json")
    }
    pub fn wizard(&self) -> PathBuf {
        self.dir.join("wizard.json")
    }
    pub fn quit_policy(&self) -> PathBuf {
        self.dir.join("quit-policy.json")
    }
    /// The update channel document applied by the last stack update.
    pub fn stack_channel(&self) -> PathBuf {
        self.dir.join("stack-channel.json")
    }
    /// The folder a keeper shares its sign-ins in (`<local-state>/<keeper>`,
    /// as the host sees it). The keepers' folders are siblings, so neither is
    /// inside the other.
    pub fn keeper_share_dir(&self, keeper: &str) -> PathBuf {
        self.dir.join(keeper)
    }
    pub fn secrets_dir(&self) -> PathBuf {
        self.dir.join("secrets")
    }

    pub fn secrets(&self) -> SecretStore {
        SecretStore::os(&self.secrets_dir())
    }

    pub fn read<T: DeserializeOwned>(&self, path: &Path) -> Result<Option<T>, String> {
        match std::fs::read(path) {
            Ok(b) => serde_json::from_slice(&b)
                .map(Some)
                .map_err(|e| format!("invalid {}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("read {}: {e}", path.display())),
        }
    }

    pub fn write<T: Serialize>(&self, path: &Path, value: &T) -> Result<(), String> {
        create_private_dir(&self.dir)?;
        let data = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
        write_private_file(path, &data)
    }

    pub fn remove(&self, path: &Path) -> Result<(), String> {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("remove {}: {e}", path.display())),
        }
    }

    pub fn load_config(&self) -> Result<Option<LocalConfig>, String> {
        self.read(&self.config())
    }

    pub fn save_config(&self, c: &LocalConfig) -> Result<(), String> {
        self.write(&self.config(), c)
    }
}

/// The frozen Local WorkFort settings. The port block is fixed before
/// `local-init` (the token issuer contains Pylon's port) and only changes with
/// `local_reset`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalConfig {
    /// Engine API endpoint (`unix://…`, `npipe://…`, `tcp://…`).
    pub engine_endpoint: String,
    /// `docker` or `podman`.
    pub engine_flavor: String,
    /// First port of the frozen host port block.
    pub port_base: u16,
    /// How containers reach the host (`host.docker.internal` / `host.containers.internal`).
    pub host_alias: String,
    /// `true` once `local-init` succeeded and the seed volumes are gone.
    pub initialized: bool,
    #[serde(default)]
    pub initialized_at: Option<String>,
    /// Agents Flow runs at once (from preflight's concurrency hint).
    #[serde(default)]
    pub max_workers: Option<u32>,
    /// The host port games open on, chosen once. Game addresses contain it.
    #[serde(default)]
    pub game_port: Option<u16>,
    /// `true` once Pylon and Combine share the key that games need.
    #[serde(default)]
    pub app_gateway: bool,
}

/// The fort entry Local WorkFort registers (see `local-mode-design.md`, Fort integration).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalFortEntry {
    pub id: String,
    pub name: String,
    /// Always `false`: the fort uses Pylon discovery.
    pub local: bool,
    pub pylon: String,
    /// The UI shows start/stop/status/logs/reset for it.
    pub managed: bool,
    pub issuer_url: String,
    pub client_id: String,
    pub redirect_uri: String,
}

impl LocalFortEntry {
    pub fn new(pylon_url: &str) -> Self {
        Self {
            id: LOCAL_FORT_ID.into(),
            name: LOCAL_FORT_NAME.into(),
            local: false,
            pylon: pylon_url.into(),
            managed: true,
            issuer_url: pylon_url.into(),
            client_id: LOCAL_CLIENT_ID.into(),
            redirect_uri: LOCAL_REDIRECT_URI.into(),
        }
    }
}

/// What happens to the containers when the app quits. By default they keep
/// running so agents keep working.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct QuitPolicy {
    #[serde(default)]
    pub stop_on_quit: bool,
}

impl LocalPaths {
    pub fn quit_policy_get(&self) -> Result<QuitPolicy, String> {
        Ok(self.read(&self.quit_policy())?.unwrap_or_default())
    }

    pub fn quit_policy_set(&self, p: QuitPolicy) -> Result<(), String> {
        self.write(&self.quit_policy(), &p)
    }

    /// The onboarding wizard's resumable state; opaque to Rust.
    pub fn wizard_get(&self) -> Result<Option<serde_json::Value>, String> {
        self.read(&self.wizard())
    }

    pub fn wizard_set(&self, v: &serde_json::Value) -> Result<(), String> {
        if v.is_null() {
            return self.remove(&self.wizard());
        }
        if serde_json::to_vec(v).map(|b| b.len()).unwrap_or(0) > 256 * 1024 {
            return Err("wizard state is too large".into());
        }
        self.write(&self.wizard(), v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wizard_state_and_quit_policy_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let p = LocalPaths::new(dir.path());
        assert_eq!(p.wizard_get().unwrap(), None);
        let v = serde_json::json!({"step": "providers", "done": ["preflight"]});
        p.wizard_set(&v).unwrap();
        assert_eq!(p.wizard_get().unwrap(), Some(v));
        p.wizard_set(&serde_json::Value::Null).unwrap();
        assert_eq!(p.wizard_get().unwrap(), None);

        assert!(!p.quit_policy_get().unwrap().stop_on_quit);
        p.quit_policy_set(QuitPolicy { stop_on_quit: true })
            .unwrap();
        assert!(p.quit_policy_get().unwrap().stop_on_quit);
    }

    #[test]
    fn fort_entry_uses_pylon_discovery_and_the_user_facing_name() {
        let f = LocalFortEntry::new("http://127.0.0.1:16180");
        assert_eq!(f.name, "Local WorkFort");
        assert!(!f.local);
        assert!(f.managed);
        assert_eq!(f.redirect_uri, "http://127.0.0.1:16199/auth/callback");
    }
}
