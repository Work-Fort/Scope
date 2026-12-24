//! Local WorkFort: the WorkFort constellation on the user's own Docker or
//! Podman (`docs/local-mode-design.md`). Desktop only.
//!
//! Nothing here runs at app start (#workfort-product#88): engines, ports and
//! model servers are only probed by the Tauri commands in [`commands`], when
//! the user asks.

pub mod agents;
pub mod apps;
pub mod bollard_engine;
pub mod bootstrap;
pub mod browsers;
pub mod commands;
pub mod engine;
pub mod games;
pub mod keeper;
pub mod llm_scan;
pub mod manifest;
pub mod network;
pub mod onboarding;
pub mod preflight;
pub mod secrets;
pub mod state;
pub mod tools;
pub mod updates;

use std::path::PathBuf;
use std::sync::OnceLock;

/// The services, in start order.
pub const SERVICES: [&str; 5] = ["pylon", "sharkfin", "hive", "flow", "combine"];
/// Consumers of `pylon local-init` seeds that have a service or the app. The
/// keepers have seeds too, see [`secrets::KEEPERS`].
pub const SEED_CONSUMERS: [&str; 5] = ["sharkfin", "hive", "flow", "combine", "scope"];
/// On every container, volume and network we create.
pub const LABEL_LOCAL: &str = "dev.workfort.local";
pub const LABEL_SERVICE: &str = "dev.workfort.service";
pub const LABEL_SEED: &str = "dev.workfort.seed";
/// The game port that a Pylon container publishes.
pub const LABEL_GAME_PORT: &str = "dev.workfort.game-port";
/// Fingerprint of a service container's settings (image, env, mounts, …), so a
/// changed setting (e.g. Flow's worker image) is seen as an update.
pub const LABEL_SPEC: &str = "dev.workfort.spec";
/// The manifest version (image tag) a service container was created from.
pub const LABEL_VERSION: &str = "dev.workfort.version";
pub const NETWORK: &str = "workfort-local";

pub const BOOT_PROGRESS_EVENT: &str = "local://boot-progress";
pub const UPDATE_PROGRESS_EVENT: &str = "local://update-progress";

static CONFIG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Records the app config directory (from `setup`).
pub fn set_config_dir(dir: PathBuf) {
    let _ = CONFIG_DIR.set(dir);
}

fn paths() -> state::LocalPaths {
    let dir = CONFIG_DIR
        .get()
        .cloned()
        .unwrap_or_else(scope_core::config::config_dir);
    state::LocalPaths::new(&dir)
}

/// The OIDC client secret for a token endpoint of `issuer_url`, if that is the
/// Local WorkFort's Pylon. Other forts are public PKCE clients.
pub fn client_secret_for_issuer(issuer_url: &str) -> Option<String> {
    let p = paths();
    let fort: state::LocalFortEntry = p.read(&p.fort()).ok()??;
    if fort.issuer_url.trim_end_matches('/') != issuer_url.trim().trim_end_matches('/') {
        return None;
    }
    match p
        .secrets()
        .get(&secrets::oidc_client_secret_key(state::LOCAL_FORT_ID))
    {
        Ok(s) => s,
        Err(e) => {
            log::warn!("Local WorkFort client secret: {e}");
            None
        }
    }
}
