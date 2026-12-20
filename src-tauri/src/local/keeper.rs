//! The sign-in keepers' containers (`wi_3594b49c`, `wi_5ca2fd47`).
//!
//! A keeper is an `adjutant-native` container that signs accounts in and keeps
//! them signed in (ChatGPT plans, API keys), using its own Hive key. It is
//! built, but switched off: `local-stack.json` has one switch per keeper
//! (`keepers.<name>.enabled`, default off). Everything here applies only to a
//! keeper whose switch is on AND whose key this install has
//! ([`secrets::keeper_key`]). While a keeper is off nothing is created for it:
//! no container, no volume, no folder, and neither Hive nor Flow hear of it.
//!
//! The code works for any [`KeeperDef`]; [`DEFS`] lists the keepers that exist.
//!
//! The keeper's Hive key goes from the `SecretStore` straight into the
//! keeper's private state volume through the engine ([`ContainerEngine::upload_files`])
//! before the first start. It is never put in the environment, a label, the
//! command, a log, an event or an error.

use super::bootstrap::{
    container_name, image_version, labels, needs_recreate, spec_fingerprint, svc, Orchestrator,
};
use super::engine::{
    ContainerSpec, ContainerSummary, EngineError, MountSpec, NetworkAttach, UploadFile,
};
use super::manifest::StackManifest;
use super::network::{self, NetworkConfig, NetworkRuntime, HELPER_UID};
use super::secrets::{create_private_dir, keeper_key};
use super::state::LocalPaths;
use super::{LABEL_SERVICE, LABEL_SPEC, LABEL_VERSION, NETWORK};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// What differs between keepers.
#[derive(Debug)]
pub struct KeeperDef {
    /// The keeper's name in `local-stack.json`, in the `SecretStore`
    /// ([`super::secrets::keeper_key_name`]) and as its Hive identity.
    pub name: &'static str,
    /// Environment that puts `adjutant-native` into this keeper's mode.
    pub mode_env: &'static [(&'static str, &'static str)],
    /// Environment that names the share folder inside the container.
    pub share_env: &'static str,
    /// Hive's setting that names this keeper.
    pub hive_env: &'static str,
    /// Flow's setting for this keeper's folder, as the host sees it.
    pub flow_dir_env: &'static str,
}

/// The ChatGPT subscriptions and API keys keeper (Adjutant `ADJUTANT_AUTH_KEEPER`).
pub const AUTH_KEEPER: KeeperDef = KeeperDef {
    name: "auth-keeper",
    mode_env: &[("ADJUTANT_AUTH_KEEPER", "true")],
    share_env: "ADJUTANT_AUTH_KEEPER_SHARE_DIR",
    hive_env: "HIVE_DEFAULT_KEEPER",
    flow_dir_env: "FLOW_LOCAL_AUTH_KEEPER_DIR",
};

/// The keepers this build can run.
pub const DEFS: [&KeeperDef; 1] = [&AUTH_KEEPER];

/// The share folder as the keeper sees it (Adjutant's `ADJUTANT_AUTH_SHARE_DIR` default).
pub const SHARE_MOUNT: &str = "/run/workfort-auth";
/// The keeper's private state (Adjutant's `ADJUTANT_STATE_DIR` default).
pub const STATE_DIR: &str = "/state";
/// The Hive key file, inside the state volume.
pub const TOKEN_FILE: &str = "/state/hive-token";
const TOKEN_FILE_NAME: &str = "hive-token";

/// The keeper's private state volume: only this keeper mounts it, and it stays
/// across restarts and updates (`local_reset` removes it).
pub fn state_volume(keeper: &str) -> String {
    format!("workfort-{keeper}-state")
}

/// The keeper's own copy of the proxy and certificate settings.
pub fn network_volume(keeper: &str) -> String {
    format!("workfort-{keeper}-network")
}

/// A keeper that runs in this install: its switch is on and it has its key.
#[derive(Debug, Clone)]
pub struct KeeperPlan {
    pub def: &'static KeeperDef,
    /// The share folder as the host sees it (Flow hands it to the engine).
    pub share_host: String,
}

/// The keepers that run: switch on, and this install has the matching key. A
/// key that can't be read counts as missing.
pub fn active(
    m: &StackManifest,
    paths: &LocalPaths,
    secrets: &super::secrets::SecretStore,
) -> Vec<KeeperPlan> {
    DEFS.iter()
        .filter(|d| m.keeper_enabled(d.name))
        .filter(|d| match keeper_key(secrets, d.name) {
            Ok(k) => k.is_some(),
            Err(e) => {
                log::warn!("{} key: {e}", d.name);
                false
            }
        })
        .map(|d| KeeperPlan {
            def: d,
            share_host: host_path(&paths.keeper_share_dir(d.name)),
        })
        .collect()
}

fn host_path(p: &Path) -> String {
    std::path::absolute(p)
        .unwrap_or_else(|_| p.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// The long-running container of a keeper. `net` is how it gets the proxy and
/// extra certificates, as for the other Adjutant containers.
pub fn keeper_spec(m: &StackManifest, plan: &KeeperPlan, net: &NetworkRuntime) -> ContainerSpec {
    let def = plan.def;
    let native = &m.adjutant.native;
    let mut spec = ContainerSpec::new(container_name(def.name), native.reference());
    spec.labels = labels(&[(LABEL_SERVICE, def.name)]);
    spec.network = NetworkAttach::Named {
        name: NETWORK.into(),
        aliases: vec![def.name.into()],
    };
    spec.restart_policy = Some("unless-stopped".into());
    spec.cap_drop = vec!["NET_RAW".into(), "NET_ADMIN".into()];
    spec.security_opt = vec!["no-new-privileges".into()];
    for (k, v) in def.mode_env {
        spec.env.push(((*k).into(), (*v).into()));
    }
    spec.env.push((def.share_env.into(), SHARE_MOUNT.into()));
    spec.env.push((
        "HIVE_URL".into(),
        format!("http://hive:{}", svc(m, "hive").http().container),
    ));
    spec.env.push(("HIVE_TOKEN_FILE".into(), TOKEN_FILE.into()));
    spec.env
        .push(("ADJUTANT_STATE_DIR".into(), STATE_DIR.into()));
    spec.mounts.push(MountSpec::shared_bind(
        plan.share_host.clone(),
        SHARE_MOUNT,
        false,
    ));
    spec.mounts
        .push(MountSpec::volume(state_volume(def.name), STATE_DIR, false));
    net.apply(&mut spec);
    spec.labels
        .insert(LABEL_SPEC.into(), spec_fingerprint(&spec));
    if let Some(v) = image_version(&native.image) {
        spec.labels.insert(LABEL_VERSION.into(), v.to_string());
    }
    spec
}

/// The proxy settings a keeper container gets, and where its volume is.
pub fn network_runtime(cfg: &NetworkConfig, keeper: &str) -> NetworkRuntime {
    network::runtime_layout(cfg, &network_volume(keeper))
}

/// Creates the share folder (mode `0700`) or sets that mode on the existing
/// one. A symbolic link or a file in its place is refused.
pub fn prepare_share_dir(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => Err(format!(
            "{} is a symbolic link; the keeper's folder must be a real folder",
            path.display()
        )),
        Ok(md) if !md.is_dir() => Err(format!("{} is not a folder", path.display())),
        Ok(_) => set_private_mode(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            create_private_dir(path)?;
            set_private_mode(path)
        }
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn set_private_mode(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Removes the share folder without following symbolic links: a link in its
/// place goes, its target stays; links inside it go, their targets stay.
pub fn remove_share_dir(path: &Path) -> Result<(), String> {
    let md = match std::fs::symlink_metadata(path) {
        Ok(md) => md,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let removed = if md.file_type().is_symlink() {
        std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path))
    } else if md.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    };
    removed.map_err(|e| format!("remove {}: {e}", path.display()))
}

/// Every keeper's share folder under `paths`.
pub fn share_dirs(paths: &LocalPaths) -> Vec<PathBuf> {
    DEFS.iter()
        .map(|d| paths.keeper_share_dir(d.name))
        .collect()
}

/// What [`Orchestrator::reconcile_keepers`] did for a keeper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeeperOutcome {
    /// Running with the right settings, or not wanted and not there.
    Unchanged,
    /// An existing container was started.
    Started,
    /// A container was created (also again, for another image or settings).
    Created,
    /// The keeper is off (or has no key here) and its container was removed.
    Removed,
    /// It could not be set up; the rest of Local WorkFort goes on.
    Failed,
}

/// What `local_status` shows of a keeper.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct KeeperStatus {
    pub name: String,
    pub container: String,
    /// The switch in `local-stack.json`.
    pub enabled: bool,
    /// This install has the keeper's key (an install set up before Pylon
    /// `v0.21.0` has none; only `local_reset` can fix that).
    pub has_key: bool,
    /// Engine state (`running`, `exited`, …) or `missing`.
    pub state: String,
}

/// Replaces every occurrence of `secret` in `text`.
fn scrub(text: String, secret: &str) -> String {
    if secret.is_empty() {
        text
    } else {
        text.replace(secret, "[redacted]")
    }
}

fn running(c: &ContainerSummary) -> bool {
    matches!(c.state.as_str(), "running" | "restarting")
}

impl Orchestrator {
    pub(crate) fn active_keepers(&self) -> Vec<KeeperPlan> {
        active(&self.manifest, &self.paths, &self.secrets)
    }

    /// The proxy settings from the keychain; unreadable settings count as none.
    pub(crate) fn keeper_network_config(&self) -> NetworkConfig {
        network::load(&self.secrets).unwrap_or_else(|e| {
            log::warn!("Local WorkFort network settings: {e}");
            NetworkConfig::default()
        })
    }

    /// The status of every keeper.
    pub(crate) fn keeper_statuses(
        &self,
        containers: &BTreeMap<String, ContainerSummary>,
    ) -> Vec<KeeperStatus> {
        DEFS.iter()
            .map(|d| {
                let container = container_name(d.name);
                let has_key = matches!(keeper_key(&self.secrets, d.name), Ok(Some(_)));
                KeeperStatus {
                    name: d.name.into(),
                    enabled: self.manifest.keeper_enabled(d.name),
                    has_key,
                    state: containers
                        .get(&container)
                        .map(|c| c.state.clone())
                        .unwrap_or_else(|| "missing".into()),
                    container,
                }
            })
            .collect()
    }

    /// Brings every keeper container to what the manifest and this install ask
    /// for. Needs Hive to be up, so it runs after the services. A keeper that
    /// can't be set up is reported (progress event `keeper`, status `error`)
    /// and never stops Local WorkFort.
    pub async fn reconcile_keepers(&self) -> Vec<(String, KeeperOutcome)> {
        let existing = match self.containers_by_name().await {
            Ok(c) => c,
            Err(e) => {
                self.emit("keeper", None, "error", e);
                return Vec::new();
            }
        };
        let plans = self.active_keepers();
        let mut out = Vec::new();
        for d in DEFS {
            let container = container_name(d.name);
            let Some(plan) = plans.iter().find(|p| p.def.name == d.name) else {
                if self.manifest.keeper_enabled(d.name) {
                    self.emit(
                        "keeper",
                        Some(d.name),
                        "error",
                        format!(
                            "{} is not started: this install has no key for it \
                             (Local WorkFort was set up before keys were made; reset it to get them)",
                            d.name
                        ),
                    );
                }
                if existing.contains_key(&container) {
                    let r = self.remove_keeper_container(&container).await;
                    out.push((
                        d.name.to_string(),
                        match r {
                            Ok(()) => KeeperOutcome::Removed,
                            Err(e) => {
                                self.emit("keeper", Some(d.name), "error", e);
                                KeeperOutcome::Failed
                            }
                        },
                    ));
                }
                continue;
            };
            let outcome = match self.ensure_keeper(plan, existing.get(&container)).await {
                Ok(o) => {
                    self.emit(
                        "keeper",
                        Some(d.name),
                        "done",
                        format!("{} is ready", d.name),
                    );
                    o
                }
                Err(e) => {
                    self.emit("keeper", Some(d.name), "error", e);
                    KeeperOutcome::Failed
                }
            };
            out.push((d.name.to_string(), outcome));
        }
        out
    }

    async fn remove_keeper_container(&self, container: &str) -> Result<(), String> {
        let _ = self.engine.stop_container(container).await;
        match self.engine.remove_container(container).await {
            Ok(()) | Err(EngineError::NotFound(_)) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    async fn pull_if_missing(&self, image: &str) -> Result<(), String> {
        if !self
            .engine
            .image_exists(image)
            .await
            .map_err(|e| e.to_string())?
        {
            self.emit("pull", None, "running", format!("Downloading {image}"));
            self.engine
                .pull_image(image)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Creates or starts one keeper. Errors are readable, and never contain its key.
    async fn ensure_keeper(
        &self,
        plan: &KeeperPlan,
        existing: Option<&ContainerSummary>,
    ) -> Result<KeeperOutcome, String> {
        let name = plan.def.name;
        let key = keeper_key(&self.secrets, name)?.ok_or_else(|| format!("{name} has no key"))?;
        self.ensure_keeper_with_key(plan, existing, &key)
            .await
            .map_err(|e| scrub(e, &key))
    }

    async fn ensure_keeper_with_key(
        &self,
        plan: &KeeperPlan,
        existing: Option<&ContainerSummary>,
        key: &str,
    ) -> Result<KeeperOutcome, String> {
        let name = plan.def.name;
        let m = &self.manifest;
        let net_cfg = self.keeper_network_config();
        let net = network_runtime(&net_cfg, name);
        let spec = keeper_spec(m, plan, &net);
        // The folder must exist before the engine mounts it.
        prepare_share_dir(Path::new(&plan.share_host))
            .map_err(|e| format!("{name}'s folder: {e}"))?;

        if let Some(c) = existing {
            if !needs_recreate(c, &spec) {
                if running(c) {
                    return Ok(KeeperOutcome::Unchanged);
                }
                self.emit("start", Some(name), "running", format!("Starting {name}"));
                self.engine
                    .start_container(&spec.name)
                    .await
                    .map_err(|e| format!("{name} did not start: {e}"))?;
                return Ok(KeeperOutcome::Started);
            }
        }

        self.pull_if_missing(&spec.image).await?;
        if net.volume.is_some() {
            self.pull_if_missing(&m.adjutant.tools_updater.reference())
                .await?;
        }
        self.emit("start", Some(name), "running", format!("Starting {name}"));
        if existing.is_some() {
            self.remove_keeper_container(&spec.name).await?;
        }
        // The container is gone, so its own copy of the settings can be replaced.
        network::write_runtime_to(
            self.engine.as_ref(),
            &m.adjutant.tools_updater.reference(),
            &net_cfg,
            &network_volume(name),
        )
        .await?;
        // Engines would create a missing volume without our labels.
        if !self
            .engine
            .volume_exists(&state_volume(name))
            .await
            .map_err(|e| e.to_string())?
        {
            self.engine
                .create_volume(&state_volume(name), &labels(&[(LABEL_SERVICE, name)]))
                .await
                .map_err(|e| e.to_string())?;
        }
        self.engine
            .create_container(&spec)
            .await
            .map_err(|e| e.to_string())?;
        // Before the first start: the key goes straight into the private volume.
        self.engine
            .upload_files(
                &spec.name,
                STATE_DIR,
                &[UploadFile {
                    name: TOKEN_FILE_NAME.into(),
                    data: key.as_bytes().to_vec(),
                    mode: 0o600,
                    uid: HELPER_UID,
                    gid: HELPER_UID,
                }],
            )
            .await
            .map_err(|e| format!("the key of {name} could not be stored: {e}"))?;
        self.engine
            .start_container(&spec.name)
            .await
            .map_err(|e| format!("{name} did not start: {e}"))?;
        Ok(KeeperOutcome::Created)
    }

    /// Removes the keepers' share folders (`local_reset`).
    pub(crate) fn remove_keeper_dirs(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        for dir in share_dirs(&self.paths) {
            if let Err(e) = remove_share_dir(&dir) {
                errors.push(e);
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "everything else was removed, but a keeper folder could not be: {}",
                errors.join("; ")
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::bootstrap::tests::{
        harness, test_config, AlwaysHealthy, Harness, AUTH_KEEPER_KEY, LOGIN_KEEPER_KEY,
    };
    use crate::local::bootstrap::LocalUser;
    use crate::local::engine::MountKind;
    use crate::local::manifest::KeeperSwitch;
    use crate::local::network::{NETWORK_DIR, NETWORK_VOLUME};
    use crate::local::secrets::keeper_key_name;
    use crate::local::updates::{self, ApplyOptions, ChannelReport};
    use crate::local::{LABEL_LOCAL, SERVICES};
    use std::sync::Arc;

    const KEEPER: &str = "workfort-auth-keeper";

    fn user() -> LocalUser {
        LocalUser {
            user_name: "kaz".into(),
            display_name: None,
        }
    }

    fn set_switch(h: &mut Harness, enabled: bool) {
        h.orch
            .manifest
            .keepers
            .insert("auth-keeper".into(), KeeperSwitch { enabled });
    }

    /// An initialized Local WorkFort, with the keeper switch on or off.
    async fn init(enabled: bool, tools_volume: &str) -> Harness {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = tools_volume.into();
        set_switch(&mut h, enabled);
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h
    }

    fn share_dir(h: &Harness) -> PathBuf {
        h.orch.paths.keeper_share_dir("auth-keeper")
    }

    fn env_keys(s: &ContainerSpec) -> Vec<&str> {
        s.env.iter().map(|(k, _)| k.as_str()).collect()
    }

    fn position(calls: &[String], call: &str) -> usize {
        calls
            .iter()
            .position(|c| c == call)
            .unwrap_or_else(|| panic!("{call} was never called: {calls:?}"))
    }

    fn event_errors(h: &Harness) -> Vec<String> {
        h.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.status == "error")
            .map(|e| e.message.clone())
            .collect()
    }

    #[tokio::test]
    async fn switch_off_changes_nothing_but_the_versions() {
        let h = init(false, "vol-kp-off").await;
        h.engine.with(|s| {
            // Only the five services: no keeper container, volume or network volume.
            let names: Vec<_> = s.containers.keys().cloned().collect();
            let mut want: Vec<_> = SERVICES.iter().map(|n| format!("workfort-{n}")).collect();
            want.sort();
            assert_eq!(names, want);
            assert!(
                s.volumes.keys().all(|v| !v.contains("keeper")),
                "{:?}",
                s.volumes.keys()
            );
            assert!(s.volumes.keys().all(|v| v != "workfort-network"));
            for c in s.containers.values() {
                let spec = c.spec.as_ref().unwrap();
                assert!(env_keys(spec).iter().all(|k| !k.contains("KEEPER")));
            }
            assert!(s.uploads.is_empty());
            let hive = s.containers["workfort-hive"].spec.as_ref().unwrap();
            assert_eq!(
                env_keys(hive),
                vec!["HIVE_LOCAL_MODE", "HIVE_BIND", "HIVE_DB"]
            );
        });
        assert!(!share_dir(&h).exists());
        let status = h.orch.status().await.unwrap();
        assert_eq!(status.keepers.len(), 1);
        assert!(!status.keepers[0].enabled);
        assert!(status.keepers[0].has_key);
        assert_eq!(status.keepers[0].state, "missing");
        assert!(status.others.is_empty());
        // A later start doesn't make one either.
        h.orch.start().await.unwrap();
        assert!(!h.engine.with(|s| s.containers.contains_key(KEEPER)));
        assert!(!share_dir(&h).exists());
    }

    #[tokio::test]
    async fn switch_on_creates_the_keeper_after_hive_with_its_key_in_the_state_volume() {
        let h = init(true, "vol-kp-on").await;
        let spec = h.engine.created(KEEPER);
        assert_eq!(spec.image, "ghcr.io/work-fort/adjutant-native:v0.77.0");
        assert_eq!(
            spec.network,
            NetworkAttach::Named {
                name: "workfort-local".into(),
                aliases: vec!["auth-keeper".into()]
            }
        );
        assert!(spec.ports.is_empty());
        assert_eq!(spec.restart_policy.as_deref(), Some("unless-stopped"));
        assert_eq!(spec.labels.get(LABEL_LOCAL).map(String::as_str), Some("1"));
        assert_eq!(
            spec.labels.get(LABEL_SERVICE).map(String::as_str),
            Some("auth-keeper")
        );
        assert_eq!(
            spec.labels.get(LABEL_VERSION).map(String::as_str),
            Some("v0.77.0")
        );
        assert_eq!(spec.env_value("ADJUTANT_AUTH_KEEPER"), Some("true"));
        assert_eq!(
            spec.env_value("ADJUTANT_AUTH_KEEPER_SHARE_DIR"),
            Some("/run/workfort-auth")
        );
        assert_eq!(spec.env_value("HIVE_URL"), Some("http://hive:17000"));
        assert_eq!(spec.env_value("HIVE_TOKEN_FILE"), Some("/state/hive-token"));
        let share = host_path(&share_dir(&h));
        let bind = spec
            .mounts
            .iter()
            .find(|m| m.target == SHARE_MOUNT)
            .unwrap();
        assert_eq!(bind.kind, MountKind::Bind);
        assert_eq!(bind.source, share);
        assert!(!bind.read_only);
        assert!(bind.shared_label);
        assert!(spec.mounts.contains(&MountSpec::volume(
            "workfort-auth-keeper-state",
            "/state",
            false
        )));
        assert_eq!(spec.mounts.len(), 2, "no proxy settings, no network volume");

        // The key file: mode 0600, owner 1000:1000, in the private volume.
        h.engine.with(|s| {
            let up: Vec<_> = s.uploads.iter().filter(|(c, _, _)| c == KEEPER).collect();
            assert_eq!(up.len(), 1);
            let (_, dir, f) = up[0];
            assert_eq!(dir, "/state");
            assert_eq!(f.name, "hive-token");
            assert_eq!(f.data, AUTH_KEEPER_KEY.as_bytes());
            assert_eq!((f.mode, f.uid, f.gid), (0o600, 1000, 1000));
            assert!(s.volumes["workfort-auth-keeper-state"].contains_key(LABEL_LOCAL));
            assert!(s.containers[KEEPER].running);
            // Nothing of the login keeper.
            assert!(s.containers.keys().all(|c| !c.contains("login")));
            assert!(s.volumes.keys().all(|v| !v.contains("login-keeper-state")));
        });

        // Hive and Flow.
        let hive = h.engine.created("workfort-hive");
        let hive = h
            .engine
            .with(|s| s.containers["workfort-hive"].spec.clone().unwrap())
            .env_value("HIVE_DEFAULT_KEEPER")
            .map(String::from)
            .unwrap_or_else(|| panic!("no HIVE_DEFAULT_KEEPER on {:?}", hive.env));
        assert_eq!(hive, "auth-keeper");
        let flow = h
            .engine
            .with(|s| s.containers["workfort-flow"].spec.clone().unwrap());
        assert_eq!(flow.env_value("FLOW_LOCAL_AUTH_KEEPER_DIR"), Some(&*share));
        assert!(Path::new(&share).is_absolute());
        for c in h.engine.with(|s| s.created.clone()) {
            assert!(c.env.iter().all(|(k, _)| !k.contains("LOGIN_KEEPER")));
        }

        // The folder: its own, mode 0700, and not inside the login keeper's.
        assert!(share_dir(&h).is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(share_dir(&h))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }

        // Start order: Hive is up first; the key is stored before the first start.
        let calls = h.engine.calls();
        let hive_start = calls
            .iter()
            .rposition(|c| c == "start workfort-hive")
            .unwrap();
        let create = position(&calls, &format!("create {KEEPER}"));
        let upload = position(&calls, &format!("upload {KEEPER} /state"));
        let start = position(&calls, &format!("start {KEEPER}"));
        assert!(hive_start < create && create < upload && upload < start);
        assert!(h.events.lock().unwrap().iter().any(|e| e.step == "keeper"
            && e.status == "done"
            && e.service.as_deref() == Some("auth-keeper")));
    }

    #[tokio::test]
    async fn restart_update_and_stop_handle_the_keeper_with_the_other_containers() {
        let mut h = init(true, "vol-kp-life").await;
        let calls = h.engine.calls().len();

        // Running and unchanged: nothing is touched.
        h.orch.start().await.unwrap();
        assert!(h.engine.calls()[calls..]
            .iter()
            .all(|c| !c.contains("auth-keeper")));
        // Not an agent worker, although it runs an Adjutant image.
        let u = updates::inspect(&h.orch, ChannelReport::default())
            .await
            .unwrap();
        assert!(u.active_workers.is_empty());
        assert!(!u.pending, "pending: {:?}", u.components);
        assert!(u.components.iter().any(|c| c.id == "auth-keeper"));

        // Stop: the keeper stops before Hive. Start: it starts again, not re-created.
        h.orch.stop().await.unwrap();
        let calls = h.engine.calls();
        let last = |c: &str| calls.iter().rposition(|x| x == c).unwrap();
        assert!(last("stop workfort-auth-keeper") < last("stop workfort-hive"));
        assert!(!h.engine.with(|s| s.containers[KEEPER].running));
        let before = h.engine.calls().len();
        h.orch.start().await.unwrap();
        let after = h.engine.calls()[before..].to_vec();
        assert!(after.contains(&format!("start {KEEPER}")));
        assert!(!after.contains(&format!("create {KEEPER}")));
        assert!(h.engine.with(|s| s.containers[KEEPER].running));

        // The container is gone (volumes stay): it is made again, with the key.
        h.engine.with(|s| {
            s.containers.remove(KEEPER);
        });
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert_eq!(s.uploads.iter().filter(|(c, _, _)| c == KEEPER).count(), 2);
            assert!(s.containers[KEEPER].running);
        });

        // A new Adjutant version: pending, then updated with the container's
        // volumes kept.
        let native = h
            .orch
            .manifest
            .adjutant
            .native
            .image
            .replace("v0.77.0", "v0.77.1");
        h.orch.manifest.adjutant.native.image = native.clone();
        let u = updates::inspect(&h.orch, ChannelReport::default())
            .await
            .unwrap();
        let c = u.components.iter().find(|c| c.id == "auth-keeper").unwrap();
        assert!(c.pending);
        assert_eq!(c.reason.as_deref(), Some("new_version"));
        assert_eq!(c.target.version.as_deref(), Some("v0.77.1"));
        let out = updates::apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
        )
        .await
        .unwrap();
        assert!(out.updated.contains(&"auth-keeper".to_string()));
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        assert_eq!(h.engine.created(KEEPER).image, native);
        assert!(h
            .engine
            .calls()
            .iter()
            .all(|c| c != "remove_volume workfort-auth-keeper-state"));
        h.engine.with(|s| {
            assert!(s.volumes.contains_key("workfort-auth-keeper-state"));
            assert!(s.containers[KEEPER].running);
        });
        assert!(
            h.engine.calls().contains(&format!("pull {native}")),
            "the new image is downloaded first"
        );
    }

    #[tokio::test]
    async fn a_keeper_that_is_switched_off_later_loses_its_container_only() {
        let mut h = init(true, "vol-kp-later-off").await;
        set_switch(&mut h, false);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(!s.containers.contains_key(KEEPER));
            assert!(s.volumes.contains_key("workfort-auth-keeper-state"));
        });
        let hive = h
            .engine
            .with(|s| s.containers["workfort-hive"].spec.clone().unwrap());
        assert!(hive.env_value("HIVE_DEFAULT_KEEPER").is_none());
    }

    #[tokio::test]
    async fn an_install_without_keys_gets_no_keeper() {
        let mut h = init(false, "vol-kp-nokey").await;
        h.orch
            .secrets
            .delete(&keeper_key_name("auth-keeper"))
            .unwrap();
        set_switch(&mut h, true);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(!s.containers.contains_key(KEEPER));
            assert!(s.volumes.keys().all(|v| !v.contains("keeper")));
            assert!(s.containers["workfort-hive"].running);
            let hive = s.containers["workfort-hive"].spec.as_ref().unwrap();
            assert!(hive.env_value("HIVE_DEFAULT_KEEPER").is_none());
            let flow = s.containers["workfort-flow"].spec.as_ref().unwrap();
            assert!(flow.env_value("FLOW_LOCAL_AUTH_KEEPER_DIR").is_none());
        });
        assert!(!share_dir(&h).exists());
        let errors = event_errors(&h);
        assert!(errors.iter().any(|e| e.contains("no key")), "{errors:?}");
        let status = h.orch.status().await.unwrap();
        assert!(status.keepers[0].enabled && !status.keepers[0].has_key);
        assert_eq!(status.keepers[0].state, "missing");
        // The update check says nothing about a keeper that can't run.
        let u = updates::inspect(&h.orch, ChannelReport::default())
            .await
            .unwrap();
        assert!(u.components.iter().all(|c| c.id != "auth-keeper"));
    }

    #[tokio::test]
    async fn a_keeper_that_does_not_start_does_not_stop_local_workfort() {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = "vol-kp-fails".into();
        set_switch(&mut h, true);
        h.engine.with(|s| {
            s.start_failures.insert(
                KEEPER.into(),
                format!("cannot start (token {AUTH_KEEPER_KEY})"),
            );
        });
        // Setup finishes, and so does a later start.
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            for n in SERVICES {
                assert!(s.containers[&format!("workfort-{n}")].running);
            }
            assert!(!s.containers[KEEPER].running);
        });
        let errors = event_errors(&h);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("auth-keeper did not start") && e.contains("[redacted]")),
            "{errors:?}"
        );
        assert!(errors.iter().all(|e| !e.contains(AUTH_KEEPER_KEY)));
        let status = h.orch.status().await.unwrap();
        assert!(status.services.iter().all(|s| s.healthy));
        assert_eq!(status.keepers[0].state, "exited");
        // A failed update of the keeper is a warning.
        let out = updates::apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
        )
        .await
        .unwrap();
        assert!(
            out.warnings.is_empty() || out.warnings.iter().all(|w| !w.contains(AUTH_KEEPER_KEY))
        );
    }

    #[tokio::test]
    async fn the_keeper_gets_the_proxy_and_extra_certificates() {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = "vol-kp-proxy".into();
        set_switch(&mut h, true);
        let cfg = NetworkConfig {
            http_proxy: Some("http://proxy.corp:3128".into()),
            https_proxy: Some("http://proxy.corp:3128".into()),
            proxy_username: Some("kaz".into()),
            proxy_password: Some("p4ssw0rd".into()),
            no_proxy: None,
            extra_ca_pem: Some(
                "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----".into(),
            ),
        };
        network::save(&h.orch.secrets, &cfg).unwrap();
        h.orch.init(test_config(), &user(), None).await.unwrap();

        let spec = h.engine.created(KEEPER);
        assert_eq!(
            spec.env_value("ADJUTANT_PROXY_FILE"),
            Some("/run/workfort/network/proxy.env")
        );
        assert_eq!(
            spec.env_value("ADJUTANT_EXTRA_CA_FILE"),
            Some("/run/workfort/network/extra-ca.pem")
        );
        // Its own volume: the shared one can stay replaceable while the keeper runs.
        assert!(spec.mounts.contains(&MountSpec::volume(
            "workfort-auth-keeper-network",
            NETWORK_DIR,
            true
        )));
        assert!(spec.mounts.iter().all(|m| m.source != NETWORK_VOLUME));
        // The password is in the file on that volume, never in the container's settings.
        assert!(!format!("{spec:?}").contains("p4ssw0rd"));
        h.engine.with(|s| {
            let proxy = s
                .uploads
                .iter()
                .find(|(c, _, f)| {
                    c == "workfort-auth-keeper-network-writer" && f.name == "proxy.env"
                })
                .unwrap();
            assert!(String::from_utf8_lossy(&proxy.2.data).contains("p4ssw0rd"));
            assert_eq!((proxy.2.mode, proxy.2.uid), (0o400, 1000));
            assert!(s.volumes["workfort-auth-keeper-network"].contains_key(LABEL_LOCAL));
        });

        // Without settings there is no volume and no variable.
        network::save(&h.orch.secrets, &NetworkConfig::default()).unwrap();
        h.orch.start().await.unwrap();
        let spec = h.engine.created(KEEPER);
        assert!(spec.env_value("ADJUTANT_PROXY_FILE").is_none());
        assert_eq!(spec.mounts.len(), 2);
        assert!(!h
            .engine
            .with(|s| s.volumes.contains_key("workfort-auth-keeper-network")));
    }

    #[tokio::test]
    async fn the_key_is_in_no_setting_label_command_event_error_or_debug_output() {
        for fail in [false, true] {
            let mut h = harness(Arc::new(AlwaysHealthy));
            h.orch.manifest.tools.volume = format!("vol-kp-secret-{fail}");
            set_switch(&mut h, true);
            if fail {
                h.engine.with(|s| {
                    s.start_failures
                        .insert(KEEPER.into(), format!("denied {AUTH_KEEPER_KEY}"));
                });
            }
            h.orch.init(test_config(), &user(), None).await.unwrap();
            let status = h.orch.start().await.unwrap();

            let mut seen = String::new();
            h.engine.with(|s| {
                for spec in &s.created {
                    for (k, v) in &spec.env {
                        seen.push_str(&format!("{k}={v}\n"));
                    }
                    seen.push_str(&format!("{:?}\n{:?}\n", spec.labels, spec.cmd));
                    seen.push_str(&format!("{:?}\n", spec.entrypoint));
                    seen.push_str(&format!("{:?}\n{spec:?}\n", spec.mounts));
                    seen.push_str(&serde_json::to_string(spec).unwrap());
                }
                seen.push_str(&format!("{:?}\n", s.uploads));
                seen.push_str(&s.calls.join("\n"));
                for labels in s.volumes.values().chain(s.networks.values()) {
                    seen.push_str(&format!("{labels:?}"));
                }
            });
            seen.push_str(&format!("{:?}\n", h.events.lock().unwrap()));
            seen.push_str(&format!("{status:?}\n"));
            for plan in h.orch.active_keepers() {
                seen.push_str(&format!("{plan:?}\n"));
            }
            for (n, o) in h.orch.reconcile_keepers().await {
                seen.push_str(&format!("{n} {o:?}\n"));
            }
            seen.push_str(&format!("{:?}\n", h.events.lock().unwrap()));
            for key in [AUTH_KEEPER_KEY, LOGIN_KEEPER_KEY] {
                assert!(!seen.contains(key), "a key leaked (failing start: {fail})");
                assert!(!seen.contains(&key[4..]));
            }
            // The share folder holds no key either.
            assert_eq!(std::fs::read_dir(share_dir(&h)).unwrap().count(), 0);
            // But the key did reach its file in the private volume.
            h.engine.with(|s| {
                let up = s.uploads.iter().find(|(c, _, _)| c == KEEPER).unwrap();
                assert_eq!(up.2.data, AUTH_KEEPER_KEY.as_bytes());
            });
        }
    }

    #[tokio::test]
    async fn reset_removes_the_keeper_its_volumes_and_its_folder() {
        let h = init(true, "vol-kp-reset").await;
        // Something the keeper wrote.
        std::fs::create_dir_all(share_dir(&h).join("account-a")).unwrap();
        std::fs::write(share_dir(&h).join("account-a/access-token"), "t").unwrap();
        h.orch.reset(true).await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers.is_empty());
            assert!(s.volumes.is_empty(), "{:?}", s.volumes.keys());
        });
        assert!(!share_dir(&h).exists());
        assert!(h
            .orch
            .secrets
            .get(&keeper_key_name("auth-keeper"))
            .unwrap()
            .is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reset_never_follows_a_link_out_of_the_local_state() {
        use std::os::unix::fs::symlink;
        let h = init(true, "vol-kp-links").await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("precious"), "keep").unwrap();
        // A link inside the folder, and the folder itself swapped for a link.
        symlink(outside.path(), share_dir(&h).join("link")).unwrap();
        h.orch.reset(true).await.unwrap();
        assert!(!share_dir(&h).exists());
        assert!(outside.path().join("precious").exists());

        let h = init(true, "vol-kp-links-2").await;
        std::fs::remove_dir_all(share_dir(&h)).unwrap();
        symlink(outside.path(), share_dir(&h)).unwrap();
        h.orch.reset(true).await.unwrap();
        assert!(std::fs::symlink_metadata(share_dir(&h)).is_err());
        assert!(outside.path().join("precious").exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_share_folder_is_made_private_and_never_a_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("auth-keeper");
        std::fs::create_dir(&p).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        prepare_share_dir(&p).unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let l = dir.path().join("link");
        symlink(&p, &l).unwrap();
        assert!(prepare_share_dir(&l).unwrap_err().contains("symbolic link"));
        let f = dir.path().join("file");
        std::fs::write(&f, "x").unwrap();
        assert!(prepare_share_dir(&f).unwrap_err().contains("not a folder"));
        // No folder yet: made with 0700, parents too.
        let n = dir.path().join("a/b/login-keeper");
        prepare_share_dir(&n).unwrap();
        assert_eq!(
            std::fs::metadata(&n).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn the_keepers_folders_are_siblings_and_never_nested() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LocalPaths::new(dir.path());
        let a = paths.keeper_share_dir("auth-keeper");
        let l = paths.keeper_share_dir("login-keeper");
        assert_ne!(a, l);
        assert!(!a.starts_with(&l) && !l.starts_with(&a));
        assert!(a.starts_with(&paths.dir) && l.starts_with(&paths.dir));
        assert_eq!(a.file_name().unwrap(), "auth-keeper");
        assert_eq!(a.parent(), l.parent());
        assert_eq!(
            DEFS.iter().map(|d| d.name).collect::<Vec<_>>(),
            ["auth-keeper"]
        );
    }
}
