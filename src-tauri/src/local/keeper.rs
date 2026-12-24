//! The sign-in keepers' containers (`wi_3594b49c`, `wi_5ca2fd47`).
//!
//! A keeper is an Adjutant container that signs accounts in and keeps them
//! signed in, using its own Hive key: the auth keeper (`adjutant-native`:
//! ChatGPT plans, API keys) and the login keeper (`adjutant-acp`: Claude and
//! Antigravity accounts). Each is built, but switched off: `local-stack.json` has one switch per keeper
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
use super::manifest::{ImageRef, StackManifest};
use super::network::{self, NetworkConfig, NetworkRuntime, HELPER_UID};
use super::secrets::{create_private_dir, keeper_key};
use super::state::LocalPaths;
use super::tools;
use super::{LABEL_SERVICE, LABEL_SPEC, LABEL_VERSION, NETWORK};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Which Adjutant image of the manifest a keeper runs. Each holds both runtimes;
/// `ADJUTANT_RUNTIME` in [`KeeperDef::mode_env`] says which one starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeeperImage {
    /// `adjutant.native`.
    Native,
    /// `adjutant.acp`.
    Acp,
}

impl KeeperImage {
    /// The manifest's image of this kind.
    pub fn image_ref(self, m: &StackManifest) -> &ImageRef {
        match self {
            KeeperImage::Native => &m.adjutant.native,
            KeeperImage::Acp => &m.adjutant.acp,
        }
    }
}

/// What differs between keepers.
#[derive(Debug)]
pub struct KeeperDef {
    /// The keeper's name in `local-stack.json`, in the `SecretStore`
    /// ([`super::secrets::keeper_key_name`]) and as its Hive identity.
    pub name: &'static str,
    /// The Adjutant image it runs.
    pub image: KeeperImage,
    /// Mounts the workers' tools volume read-only at the manifest's tools path
    /// (the images of such a keeper carry no vendor CLIs).
    pub tools: bool,
    /// Environment variables that name a program inside the tools mount
    /// (`name`, path below the mount). Adjutant resolves `claude` once at its
    /// start, so a path is needed for a CLI that is downloaded later.
    pub tool_paths: &'static [(&'static str, &'static str)],
    /// Environment that puts Adjutant into this keeper's mode.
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
    image: KeeperImage::Native,
    tools: false,
    tool_paths: &[],
    mode_env: &[
        ("ADJUTANT_RUNTIME", "adjutant-native"),
        ("ADJUTANT_AUTH_KEEPER", "true"),
    ],
    share_env: "ADJUTANT_AUTH_KEEPER_SHARE_DIR",
    hive_env: "HIVE_DEFAULT_KEEPER",
    flow_dir_env: "FLOW_LOCAL_AUTH_KEEPER_DIR",
};

/// The Claude and Antigravity sign-ins keeper (`adjutant-acp`, Adjutant's login mode).
pub const LOGIN_KEEPER: KeeperDef = KeeperDef {
    name: "login-keeper",
    image: KeeperImage::Acp,
    tools: true,
    tool_paths: &[("CLAUDE_CODE_EXECUTABLE", "bin/claude")],
    mode_env: &[
        ("ADJUTANT_RUNTIME", "adjutant-acp"),
        ("ADJUTANT_AUTH_KEEPER", "true"),
    ],
    share_env: "ADJUTANT_AUTH_KEEPER_SHARE_DIR",
    hive_env: "HIVE_DEFAULT_LOGIN_KEEPER",
    flow_dir_env: "FLOW_LOCAL_LOGIN_KEEPER_DIR",
};

/// The keepers this build can run.
pub const DEFS: [&KeeperDef; 2] = [&AUTH_KEEPER, &LOGIN_KEEPER];

/// The share folder as the keeper sees it (Adjutant's `ADJUTANT_AUTH_SHARE_DIR` default).
pub const SHARE_MOUNT: &str = "/run/workfort-auth";
/// The keeper's private state (Adjutant's `ADJUTANT_STATE_DIR` default).
pub const STATE_DIR: &str = "/state";
/// The Hive key file, inside the state volume.
pub const TOKEN_FILE: &str = "/state/hive-token";
const TOKEN_FILE_NAME: &str = "hive-token";
/// The one-off container that gives or empties a share folder as root.
const KEEPER_PREPARE_CONTAINER: &str = "workfort-keeper-prepare";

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
    let image = def.image.image_ref(m);
    let mut spec = ContainerSpec::new(container_name(def.name), image.reference());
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
    if def.tools {
        for (k, rel) in def.tool_paths {
            spec.env.push((
                (*k).into(),
                format!("{}/{rel}", m.tools.mount.trim_end_matches('/')),
            ));
        }
        // Read-only: the keeper only finds the CLIs the user downloads.
        spec.mounts.push(MountSpec::volume(
            m.tools.volume.clone(),
            m.tools.mount.clone(),
            true,
        ));
    }
    net.apply(&mut spec);
    spec.labels
        .insert(LABEL_SPEC.into(), spec_fingerprint(&spec));
    if let Some(v) = image_version(&image.image) {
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
        match std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)) {
            Ok(()) => {}
            // The folder belongs to the keeper's user now (see
            // `give_share_dir_to_keeper`): it got its mode when it was made.
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {}
            Err(e) => return Err(format!("chmod {}: {e}", path.display())),
        }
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
        // An emptied folder may still belong to the keeper's user: the computer's
        // user can delete it but not open it, which `remove_dir_all` must do.
        std::fs::remove_dir(path).or_else(|_| std::fs::remove_dir_all(path))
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
    /// The account kinds it signs in, from `local-stack.json`; empty when not listed.
    #[serde(default)]
    pub kinds: Vec<String>,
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
                    kinds: self
                        .manifest
                        .keepers
                        .get(d.name)
                        .map(|k| k.kinds.clone())
                        .unwrap_or_default(),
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
        // The tools may not be downloaded yet: the volume is made now (with our
        // labels), so the keeper starts, and finds the tools when they arrive.
        if plan.def.tools {
            self.ensure_volume(&m.tools.volume, "tools").await?;
        }

        if let Some(c) = existing {
            if !needs_recreate(c, &spec) {
                if running(c) {
                    return Ok(KeeperOutcome::Unchanged);
                }
                self.give_share_dir_to_keeper(name, &plan.share_host)
                    .await
                    .map_err(|e| format!("{name}'s folder: {e}"))?;
                self.emit("start", Some(name), "running", format!("Starting {name}"));
                // A keeper must never start without its key: the last run may
                // have stopped between creating the container and storing it.
                self.store_key(&spec.name, name, key).await?;
                self.engine
                    .start_container(&spec.name)
                    .await
                    .map_err(|e| format!("{name} did not start: {e}"))?;
                return Ok(KeeperOutcome::Started);
            }
        }

        self.pull_if_missing(&spec.image).await?;
        self.give_share_dir_to_keeper(name, &plan.share_host)
            .await
            .map_err(|e| format!("{name}'s folder: {e}"))?;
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
        self.ensure_volume(&state_volume(name), name).await?;
        self.engine
            .create_container(&spec)
            .await
            .map_err(|e| e.to_string())?;
        // Before the first start: the key goes straight into the private volume.
        // Without it the new container must not stay behind: the next call would
        // find a matching container and only start it.
        if let Err(e) = self.store_key(&spec.name, name, key).await {
            if let Err(r) = self.remove_keeper_container(&spec.name).await {
                log::warn!("{name}: the new container could not be removed: {r}");
            }
            return Err(e);
        }
        self.engine
            .start_container(&spec.name)
            .await
            .map_err(|e| format!("{name} did not start: {e}"))?;
        Ok(KeeperOutcome::Created)
    }

    async fn ensure_volume(&self, volume: &str, service: &str) -> Result<(), String> {
        if !self
            .engine
            .volume_exists(volume)
            .await
            .map_err(|e| e.to_string())?
        {
            self.engine
                .create_volume(volume, &labels(&[(LABEL_SERVICE, service)]))
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Puts the keeper's Hive key into its private state volume.
    async fn store_key(&self, container: &str, name: &str, key: &str) -> Result<(), String> {
        self.engine
            .upload_files(
                container,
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
            .map_err(|e| format!("the key of {name} could not be stored: {e}"))
    }

    /// Makes every keeper that has a container pick up changed proxy or
    /// certificate settings (to be called when the user saves them). The
    /// container is removed (its state volume stays); a keeper that was running
    /// is created and started again, one that was stopped is made at the next
    /// start. Nothing of the settings goes into a label: the container's
    /// fingerprint doesn't cover the files' contents, so this is explicit.
    pub async fn recreate_keepers_for_network(&self) -> Vec<(String, KeeperOutcome)> {
        let existing = match self.containers_by_name().await {
            Ok(c) => c,
            Err(e) => {
                self.emit("keeper", None, "error", e);
                return Vec::new();
            }
        };
        let mut out = Vec::new();
        for plan in self.active_keepers() {
            let name = plan.def.name;
            let container = container_name(name);
            let Some(c) = existing.get(&container) else {
                continue;
            };
            let was_running = running(c);
            if let Err(e) = self.remove_keeper_container(&container).await {
                self.emit("keeper", Some(name), "error", e);
                out.push((name.to_string(), KeeperOutcome::Failed));
                continue;
            }
            if !was_running {
                out.push((name.to_string(), KeeperOutcome::Removed));
                continue;
            }
            let outcome = match self.ensure_keeper(&plan, None).await {
                Ok(o) => o,
                Err(e) => {
                    self.emit("keeper", Some(name), "error", e);
                    KeeperOutcome::Failed
                }
            };
            out.push((name.to_string(), outcome));
        }
        out
    }

    /// Gives the share folder to uid 1000 as the container sees it, with a
    /// one-off container. Only Linux hosts need this: Docker Desktop maps the
    /// owner of shared folders itself.
    async fn give_share_dir_to_keeper(&self, name: &str, host_dir: &str) -> Result<(), String> {
        if !cfg!(target_os = "linux") {
            return Ok(());
        }
        let image = self.manifest.adjutant.tools_updater.reference();
        self.pull_if_missing(&image).await?;
        tools::chown_bind(
            self.engine.as_ref(),
            KEEPER_PREPARE_CONTAINER,
            &image,
            host_dir,
        )
        .await
        .map_err(|e| format!("{e} ({name})"))
    }

    /// Removes the keepers' share folders (`local_reset`). What the keeper
    /// wrote belongs to another user, so a real folder is emptied from a
    /// one-off container first.
    pub(crate) async fn remove_keeper_dirs(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        let image = self.manifest.adjutant.tools_updater.reference();
        let have_image =
            cfg!(target_os = "linux") && self.engine.image_exists(&image).await.unwrap_or(false);
        for dir in share_dirs(&self.paths) {
            let real_dir = std::fs::symlink_metadata(&dir)
                .map(|md| md.is_dir())
                .unwrap_or(false);
            if real_dir && have_image {
                if let Err(e) = tools::empty_bind(
                    self.engine.as_ref(),
                    KEEPER_PREPARE_CONTAINER,
                    &image,
                    &host_path(&dir),
                )
                .await
                {
                    log::warn!("{}: {e}", dir.display());
                }
            }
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
    use crate::local::agents::tests::FakeControl;
    use crate::local::bootstrap::tests::{
        harness, test_config, AlwaysHealthy, Harness, AUTH_KEEPER_KEY, LOGIN_KEEPER_KEY,
    };
    use crate::local::bootstrap::LocalUser;
    use crate::local::engine::{ContainerEngine, MountKind};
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

    const LOGIN: &str = "workfort-login-keeper";

    fn set_switch(h: &mut Harness, enabled: bool) {
        h.orch.manifest.keepers.insert(
            "auth-keeper".into(),
            KeeperSwitch {
                enabled,
                ..Default::default()
            },
        );
    }

    fn set_login_switch(h: &mut Harness, enabled: bool) {
        h.orch.manifest.keepers.insert(
            "login-keeper".into(),
            KeeperSwitch {
                enabled,
                ..Default::default()
            },
        );
    }

    /// An initialized Local WorkFort with the given switches.
    async fn init_with(auth: bool, login: bool, tools_volume: &str) -> Harness {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = tools_volume.into();
        set_switch(&mut h, auth);
        set_login_switch(&mut h, login);
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h
    }

    fn login_dir(h: &Harness) -> PathBuf {
        h.orch.paths.keeper_share_dir("login-keeper")
    }

    fn uploads_of(h: &Harness, container: &str) -> Vec<Vec<u8>> {
        h.engine.with(|s| {
            s.uploads
                .iter()
                .filter(|(c, d, f)| c == container && d == "/state" && f.name == "hive-token")
                .map(|(_, _, f)| f.data.clone())
                .collect()
        })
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
        assert_eq!(status.keepers.len(), 2);
        for k in &status.keepers {
            assert!(!k.enabled && k.has_key, "{k:?}");
            assert_eq!(k.state, "missing");
            let kinds = &h.orch.manifest.keepers[&k.name].kinds;
            assert_eq!(&k.kinds, kinds, "{}", k.name);
        }
        assert!(!login_dir(&h).exists());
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
        assert_eq!(spec.image, "ghcr.io/work-fort/adjutant:v0.117.2");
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
            Some("v0.117.2")
        );
        assert_eq!(spec.env_value("ADJUTANT_RUNTIME"), Some("adjutant-native"));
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
        // First start, the start after the stop (key stored again), and the new container.
        h.engine.with(|s| {
            assert_eq!(s.uploads.iter().filter(|(c, _, _)| c == KEEPER).count(), 3);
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
            .replace("v0.117.2", "v0.117.3");
        h.orch.manifest.adjutant.native.image = native.clone();
        let u = updates::inspect(&h.orch, ChannelReport::default())
            .await
            .unwrap();
        let c = u.components.iter().find(|c| c.id == "auth-keeper").unwrap();
        assert!(c.pending);
        assert_eq!(c.reason.as_deref(), Some("new_version"));
        assert_eq!(c.target.version.as_deref(), Some("v0.117.3"));
        let out = updates::apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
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
            &FakeControl::running(),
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
            set_login_switch(&mut h, true);
            if fail {
                h.engine.with(|s| {
                    s.start_failures
                        .insert(KEEPER.into(), format!("denied {AUTH_KEEPER_KEY}"));
                    s.start_failures
                        .insert(LOGIN.into(), format!("denied {LOGIN_KEEPER_KEY}"));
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
            // The share folders hold no key either.
            assert_eq!(std::fs::read_dir(share_dir(&h)).unwrap().count(), 0);
            assert_eq!(std::fs::read_dir(login_dir(&h)).unwrap().count(), 0);
            // But each key did reach its file in its private volume.
            assert_eq!(uploads_of(&h, KEEPER)[0], AUTH_KEEPER_KEY.as_bytes());
            assert_eq!(uploads_of(&h, LOGIN)[0], LOGIN_KEEPER_KEY.as_bytes());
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

    #[cfg(target_os = "linux")]
    fn prepare_specs(h: &Harness) -> Vec<ContainerSpec> {
        h.engine.with(|s| {
            s.created
                .iter()
                .filter(|c| c.name == KEEPER_PREPARE_CONTAINER)
                .cloned()
                .collect()
        })
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_folder_goes_to_the_keepers_user_before_the_keeper_is_made_and_again_after_a_restart(
    ) {
        let h = init(true, "vol-kp-own").await;
        let calls = h.engine.calls();
        let prep = position(&calls, &format!("create {KEEPER_PREPARE_CONTAINER}"));
        assert!(prep < position(&calls, &format!("create {KEEPER}")));
        let specs = prepare_specs(&h);
        let spec = specs.last().unwrap();
        assert_eq!(spec.user.as_deref(), Some("0:0"));
        assert_eq!(
            spec.entrypoint.as_deref().unwrap(),
            ["chown", "1000:1000", "/target"]
        );
        assert_eq!(spec.mounts.len(), 1);
        assert_eq!(spec.mounts[0].source, host_path(&share_dir(&h)));
        // The helper container is gone again, and the mode stays 0700.
        h.engine
            .with(|s| assert!(!s.containers.contains_key(KEEPER_PREPARE_CONTAINER)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(share_dir(&h))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        // An existing folder, a stopped keeper: given again before the start.
        let before = prepare_specs(&h).len();
        h.orch.engine.stop_container(KEEPER).await.unwrap();
        h.orch.reconcile_keepers().await;
        assert!(prepare_specs(&h).len() > before);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_running_unchanged_keeper_gets_no_prepare_container_even_if_it_would_fail() {
        let h = init(true, "vol-kp-quiet").await;
        let before = prepare_specs(&h).len();
        h.engine
            .with(|s| s.exit_codes.insert(KEEPER_PREPARE_CONTAINER.into(), 1));
        h.orch.reconcile_keepers().await;
        assert_eq!(prepare_specs(&h).len(), before);
        assert!(event_errors(&h).iter().all(|e| !e.contains("folder")));
        h.engine.with(|s| assert!(s.containers[KEEPER].running));
    }

    #[cfg(unix)]
    #[test]
    fn an_emptied_folder_that_cannot_be_opened_is_still_removed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("auth-keeper");
        std::fs::create_dir(&p).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
        remove_share_dir(&p).unwrap();
        assert!(!p.exists());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_folder_that_cannot_be_given_is_a_readable_error_and_no_keeper_is_made() {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = "vol-kp-fail".into();
        set_switch(&mut h, true);
        h.engine
            .with(|s| s.exit_codes.insert(KEEPER_PREPARE_CONTAINER.into(), 1));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        let errors = event_errors(&h);
        assert!(
            errors.iter().any(|e| e.contains("auth-keeper's folder")
                && e.contains("giving the folder to the keeper failed (1)")),
            "{errors:?}"
        );
        h.engine
            .with(|s| assert!(!s.containers.contains_key(KEEPER)));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn reset_empties_the_folder_from_a_container_before_removing_it() {
        let h = init(true, "vol-kp-empty").await;
        std::fs::write(share_dir(&h).join("token"), "t").unwrap();
        let before = prepare_specs(&h).len();
        h.orch.reset(true).await.unwrap();
        let specs = prepare_specs(&h);
        assert_eq!(specs.len(), before + 1);
        let spec = specs.last().unwrap();
        assert_eq!(spec.user.as_deref(), Some("0:0"));
        assert_eq!(
            spec.entrypoint.as_deref().unwrap(),
            ["find", "/target", "-mindepth", "1", "-delete"]
        );
        assert!(!share_dir(&h).exists());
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

    // ── the login keeper ────────────────────────────────────────────────

    #[tokio::test]
    async fn the_login_keeper_alone_runs_adjutant_acp_with_the_tools_read_only() {
        let h = init_with(false, true, "vol-lk-alone").await;
        let spec = h.engine.created(LOGIN);
        assert_eq!(spec.image, "ghcr.io/work-fort/adjutant:v0.117.2");
        assert_eq!(
            spec.network,
            NetworkAttach::Named {
                name: "workfort-local".into(),
                aliases: vec!["login-keeper".into()]
            }
        );
        assert!(spec.ports.is_empty());
        assert_eq!(spec.restart_policy.as_deref(), Some("unless-stopped"));
        assert_eq!(
            spec.labels.get(LABEL_SERVICE).map(String::as_str),
            Some("login-keeper")
        );
        assert_eq!(
            spec.labels.get(LABEL_VERSION).map(String::as_str),
            Some("v0.117.2")
        );
        assert_eq!(spec.env_value("ADJUTANT_RUNTIME"), Some("adjutant-acp"));
        assert_eq!(spec.env_value("ADJUTANT_AUTH_KEEPER"), Some("true"));
        assert_eq!(
            spec.env_value("ADJUTANT_AUTH_KEEPER_SHARE_DIR"),
            Some("/run/workfort-auth")
        );
        assert_eq!(spec.env_value("ADJUTANT_STATE_DIR"), Some("/state"));
        assert_eq!(spec.env_value("HIVE_URL"), Some("http://hive:17000"));
        assert_eq!(spec.env_value("HIVE_TOKEN_FILE"), Some("/state/hive-token"));
        // `claude` is resolved once at start: it gets its full path.
        assert_eq!(
            spec.env_value("CLAUDE_CODE_EXECUTABLE"),
            Some("/opt/workfort/tools/bin/claude")
        );
        // The tools volume: read-only, at the manifest's path, and the CLIs'
        // own folder in it is not ours to write.
        assert!(spec.mounts.contains(&MountSpec::volume(
            "vol-lk-alone",
            "/opt/workfort/tools",
            true
        )));
        assert!(spec.mounts.contains(&MountSpec::volume(
            "workfort-login-keeper-state",
            "/state",
            false
        )));
        assert_eq!(spec.mounts.len(), 3);
        // The state volume is its own and no other container mounts it.
        h.engine.with(|s| {
            for (n, c) in &s.containers {
                if n != LOGIN {
                    let sp = c.spec.as_ref().unwrap();
                    assert!(sp
                        .mounts
                        .iter()
                        .all(|m| m.source != "workfort-login-keeper-state"));
                }
            }
            assert!(s.volumes["workfort-login-keeper-state"].contains_key(LABEL_LOCAL));
            assert!(s.containers[LOGIN].running);
            assert!(!s.containers.contains_key(KEEPER));
            assert!(s.volumes.keys().all(|v| !v.contains("auth-keeper")));
        });
        assert_eq!(uploads_of(&h, LOGIN), [LOGIN_KEEPER_KEY.as_bytes()]);
        h.engine.with(|s| {
            let up = s.uploads.iter().find(|(c, _, _)| c == LOGIN).unwrap();
            assert_eq!((up.2.mode, up.2.uid, up.2.gid), (0o600, 1000, 1000));
        });

        // Hive and Flow hear of this keeper only.
        let hive = h
            .engine
            .with(|s| s.containers["workfort-hive"].spec.clone().unwrap());
        assert_eq!(
            hive.env_value("HIVE_DEFAULT_LOGIN_KEEPER"),
            Some("login-keeper")
        );
        assert!(hive.env_value("HIVE_DEFAULT_KEEPER").is_none());
        let flow = h
            .engine
            .with(|s| s.containers["workfort-flow"].spec.clone().unwrap());
        assert_eq!(
            flow.env_value("FLOW_LOCAL_LOGIN_KEEPER_DIR"),
            Some(&*host_path(&login_dir(&h)))
        );
        assert!(flow.env_value("FLOW_LOCAL_AUTH_KEEPER_DIR").is_none());

        // The folder: next to the other keeper's, never inside it, mode 0700.
        assert!(login_dir(&h).is_dir());
        assert!(!share_dir(&h).exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(login_dir(&h))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        let calls = h.engine.calls();
        let hive_start = calls
            .iter()
            .rposition(|c| c == "start workfort-hive")
            .unwrap();
        let create = position(&calls, &format!("create {LOGIN}"));
        let upload = position(&calls, &format!("upload {LOGIN} /state"));
        let start = position(&calls, &format!("start {LOGIN}"));
        assert!(hive_start < create && create < upload && upload < start);
    }

    #[tokio::test]
    async fn both_keepers_run_side_by_side_and_each_works_without_the_other() {
        let mut h = init_with(true, true, "vol-lk-both").await;
        h.engine.with(|s| {
            assert!(s.containers[KEEPER].running && s.containers[LOGIN].running);
            // One image; each keeper starts its own runtime of it.
            let runtime = |n: &str| {
                let spec = s.containers[n].spec.as_ref().unwrap();
                assert!(spec.image.contains("/adjutant:"), "{}", spec.image);
                spec.env_value("ADJUTANT_RUNTIME").map(String::from)
            };
            assert_eq!(runtime(KEEPER).as_deref(), Some("adjutant-native"));
            assert_eq!(runtime(LOGIN).as_deref(), Some("adjutant-acp"));
            // The auth keeper gets no tools.
            let a = s.containers[KEEPER].spec.as_ref().unwrap();
            assert!(a.mounts.iter().all(|m| m.source != "vol-lk-both"));
            assert_eq!(a.env_value("CLAUDE_CODE_EXECUTABLE"), None);
            let hive = s.containers["workfort-hive"].spec.as_ref().unwrap();
            assert_eq!(hive.env_value("HIVE_DEFAULT_KEEPER"), Some("auth-keeper"));
            assert_eq!(
                hive.env_value("HIVE_DEFAULT_LOGIN_KEEPER"),
                Some("login-keeper")
            );
        });
        assert_eq!(uploads_of(&h, KEEPER), [AUTH_KEEPER_KEY.as_bytes()]);
        assert_eq!(uploads_of(&h, LOGIN), [LOGIN_KEEPER_KEY.as_bytes()]);
        let (a, l) = (share_dir(&h), login_dir(&h));
        assert!(a.is_dir() && l.is_dir());
        assert!(!a.starts_with(&l) && !l.starts_with(&a));
        let status = h.orch.status().await.unwrap();
        assert!(status
            .keepers
            .iter()
            .all(|k| k.enabled && k.state == "running"));

        // Switching one off removes its container only.
        set_login_switch(&mut h, false);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers[KEEPER].running);
            assert!(!s.containers.contains_key(LOGIN));
            assert!(s.volumes.contains_key("workfort-login-keeper-state"));
            let hive = s.containers["workfort-hive"].spec.as_ref().unwrap();
            assert!(hive.env_value("HIVE_DEFAULT_LOGIN_KEEPER").is_none());
            assert_eq!(hive.env_value("HIVE_DEFAULT_KEEPER"), Some("auth-keeper"));
        });
        set_login_switch(&mut h, true);
        set_switch(&mut h, false);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers[LOGIN].running);
            assert!(!s.containers.contains_key(KEEPER));
        });
    }

    #[tokio::test]
    async fn the_login_keeper_starts_before_any_tool_is_downloaded_and_sees_them_later() {
        let h = harness(Arc::new(AlwaysHealthy));
        let mut h = h;
        h.orch.manifest.tools.volume = "vol-lk-notools".into();
        set_login_switch(&mut h, true);
        assert!(!h.engine.with(|s| s.volumes.contains_key("vol-lk-notools")));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers[LOGIN].running);
            // Made by us, with our label, so a later download and a reset find it.
            let labels = &s.volumes["vol-lk-notools"];
            assert_eq!(labels.get(LABEL_SERVICE).map(String::as_str), Some("tools"));
            assert!(labels.contains_key(LABEL_LOCAL));
        });
        // The volume is not replaced when the container starts again.
        h.orch.stop().await.unwrap();
        h.orch.start().await.unwrap();
        assert!(h
            .engine
            .calls()
            .iter()
            .all(|c| c != "remove_volume vol-lk-notools"));
    }

    #[tokio::test]
    async fn login_keeper_restart_update_and_reset() {
        let mut h = init_with(true, true, "vol-lk-life").await;
        h.orch.stop().await.unwrap();
        let calls = h.engine.calls();
        let last = |c: &str| calls.iter().rposition(|x| x == c).unwrap();
        assert!(last(&format!("stop {LOGIN}")) < last("stop workfort-hive"));
        let before = h.engine.calls().len();
        h.orch.start().await.unwrap();
        let after = h.engine.calls()[before..].to_vec();
        assert!(after.contains(&format!("start {LOGIN}")));
        assert!(!after.contains(&format!("create {LOGIN}")));
        // A key is stored again before this start (and the other keeper's).
        assert!(
            position(&after, &format!("upload {LOGIN} /state"))
                < position(&after, &format!("start {LOGIN}"))
        );

        // A new acp version: the login keeper is pending, the auth keeper is not.
        let acp = h
            .orch
            .manifest
            .adjutant
            .acp
            .image
            .replace("v0.117.2", "v0.117.3");
        h.orch.manifest.adjutant.acp.image = acp.clone();
        let u = updates::inspect(&h.orch, ChannelReport::default())
            .await
            .unwrap();
        let l = u
            .components
            .iter()
            .find(|c| c.id == "login-keeper")
            .unwrap();
        assert!(l.pending);
        assert_eq!(l.reason.as_deref(), Some("new_version"));
        assert_eq!(l.target.version.as_deref(), Some("v0.117.3"));
        let a = u.components.iter().find(|c| c.id == "auth-keeper").unwrap();
        assert!(!a.pending);
        assert!(u.active_workers.is_empty());
        assert!(updates::images_to_pull(&h.orch.manifest, &u).contains(&acp));
        let out = updates::apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert!(out.updated.contains(&"login-keeper".to_string()));
        assert!(!out.updated.contains(&"auth-keeper".to_string()));
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        assert_eq!(h.engine.created(LOGIN).image, acp);
        assert!(h
            .engine
            .calls()
            .iter()
            .all(|c| c != "remove_volume workfort-login-keeper-state"));

        // Reset: containers, volumes and folders of both go, and the keys.
        std::fs::write(login_dir(&h).join("claude-credentials"), "t").unwrap();
        h.orch.reset(true).await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers.is_empty());
            assert!(s.volumes.is_empty(), "{:?}", s.volumes.keys());
        });
        assert!(!login_dir(&h).exists() && !share_dir(&h).exists());
        assert!(h
            .orch
            .secrets
            .get(&keeper_key_name("login-keeper"))
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn the_state_volume_survives_everything_but_a_reset() {
        let mut h = init_with(false, true, "vol-lk-state").await;
        h.orch.stop().await.unwrap();
        h.orch.start().await.unwrap();
        set_login_switch(&mut h, false);
        h.orch.start().await.unwrap();
        set_login_switch(&mut h, true);
        h.orch.start().await.unwrap();
        assert!(h
            .engine
            .calls()
            .iter()
            .all(|c| !c.starts_with("remove_volume workfort-login-keeper-state")));
        assert!(h
            .engine
            .with(|s| s.volumes.contains_key("workfort-login-keeper-state")));
        h.orch.reset(true).await.unwrap();
        assert!(h
            .engine
            .calls()
            .iter()
            .any(|c| c == "remove_volume workfort-login-keeper-state"));
    }

    #[tokio::test]
    async fn an_install_without_keys_gets_no_login_keeper() {
        let mut h = init_with(false, false, "vol-lk-nokey").await;
        for k in ["auth-keeper", "login-keeper"] {
            h.orch.secrets.delete(&keeper_key_name(k)).unwrap();
        }
        set_switch(&mut h, true);
        set_login_switch(&mut h, true);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(!s.containers.contains_key(LOGIN) && !s.containers.contains_key(KEEPER));
            assert!(s.volumes.keys().all(|v| !v.contains("keeper")));
            let hive = s.containers["workfort-hive"].spec.as_ref().unwrap();
            assert!(hive.env_value("HIVE_DEFAULT_LOGIN_KEEPER").is_none());
            let flow = s.containers["workfort-flow"].spec.as_ref().unwrap();
            assert!(flow.env_value("FLOW_LOCAL_LOGIN_KEEPER_DIR").is_none());
        });
        assert!(!login_dir(&h).exists());
        let errors = event_errors(&h);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("login-keeper") && e.contains("no key")),
            "{errors:?}"
        );
        // Only the login keeper's key is missing: the other still runs.
        let mut h = init_with(false, false, "vol-lk-onekey").await;
        h.orch
            .secrets
            .delete(&keeper_key_name("login-keeper"))
            .unwrap();
        set_switch(&mut h, true);
        set_login_switch(&mut h, true);
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            assert!(s.containers[KEEPER].running);
            assert!(!s.containers.contains_key(LOGIN));
        });
    }

    #[tokio::test]
    async fn a_login_keeper_that_does_not_start_leaves_the_auth_keeper_and_the_rest_alone() {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = "vol-lk-fails".into();
        set_switch(&mut h, true);
        set_login_switch(&mut h, true);
        h.engine.with(|s| {
            s.start_failures.insert(
                LOGIN.into(),
                format!("cannot start (token {LOGIN_KEEPER_KEY})"),
            );
        });
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.orch.start().await.unwrap();
        h.engine.with(|s| {
            for n in SERVICES {
                assert!(s.containers[&format!("workfort-{n}")].running);
            }
            assert!(s.containers[KEEPER].running);
            assert!(!s.containers[LOGIN].running);
        });
        let errors = event_errors(&h);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("login-keeper did not start") && e.contains("[redacted]")),
            "{errors:?}"
        );
        assert!(errors.iter().all(|e| !e.contains(LOGIN_KEEPER_KEY)));
        let out = updates::apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert!(out.warnings.iter().all(|w| !w.contains(LOGIN_KEEPER_KEY)));
    }

    #[tokio::test]
    async fn with_every_switch_off_the_containers_are_those_of_master() {
        let off = init_with(false, false, "vol-lk-same").await;
        // The manifest of before the switches existed: no section at all.
        let mut bare = harness(Arc::new(AlwaysHealthy));
        bare.orch.manifest.tools.volume = "vol-lk-same".into();
        bare.orch.manifest.keepers.clear();
        bare.orch.init(test_config(), &user(), None).await.unwrap();
        let specs = |h: &Harness| {
            h.engine
                .with(|s| serde_json::to_string(&s.created).unwrap())
        };
        assert_eq!(specs(&off), specs(&bare));
        assert_eq!(off.engine.calls().len(), bare.engine.calls().len());
    }

    // ── the key is always there before a start ───────────────────────────

    #[tokio::test]
    async fn a_new_container_is_removed_when_its_key_cannot_be_stored() {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = "vol-lk-upfail".into();
        set_switch(&mut h, true);
        set_login_switch(&mut h, true);
        h.engine.with(|s| {
            s.upload_failures
                .insert(LOGIN.into(), format!("disk full {LOGIN_KEEPER_KEY}"));
        });
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.engine.with(|s| {
            // Not left behind, never started; the other keeper is fine.
            assert!(!s.containers.contains_key(LOGIN));
            assert!(s.containers[KEEPER].running);
        });
        let calls = h.engine.calls();
        assert!(!calls.contains(&format!("start {LOGIN}")));
        let errors = event_errors(&h);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("key of login-keeper could not be stored")),
            "{errors:?}"
        );
        assert!(errors.iter().all(|e| !e.contains(LOGIN_KEEPER_KEY)));
        // The next start finds nothing to only-start: it makes it, with the key.
        h.engine.with(|s| s.upload_failures.clear());
        h.orch.start().await.unwrap();
        h.engine.with(|s| assert!(s.containers[LOGIN].running));
        assert_eq!(uploads_of(&h, LOGIN), [LOGIN_KEEPER_KEY.as_bytes()]);
        assert_eq!(
            h.engine
                .calls()
                .iter()
                .filter(|c| *c == &format!("create {LOGIN}"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn a_stopped_keeper_gets_its_key_again_before_every_start() {
        let h = init_with(true, true, "vol-lk-restore").await;
        h.orch.stop().await.unwrap();
        for _ in 0..2 {
            let before = h.engine.calls().len();
            h.orch.start().await.unwrap();
            let after = h.engine.calls()[before..].to_vec();
            for c in [KEEPER, LOGIN] {
                assert!(
                    position(&after, &format!("upload {c} /state"))
                        < position(&after, &format!("start {c}")),
                    "{after:?}"
                );
                assert!(!after.contains(&format!("create {c}")));
            }
            h.orch.stop().await.unwrap();
        }
        assert_eq!(uploads_of(&h, LOGIN).len(), 3);
        assert!(uploads_of(&h, LOGIN)
            .iter()
            .all(|k| k == LOGIN_KEEPER_KEY.as_bytes()));

        // The app stopped between the container's creation and the key.
        let mut h = init_with(false, false, "vol-lk-between").await;
        set_login_switch(&mut h, true);
        let plans = h.orch.active_keepers();
        let net = network_runtime(&NetworkConfig::default(), "login-keeper");
        let spec = keeper_spec(&h.orch.manifest, &plans[0], &net);
        prepare_share_dir(Path::new(&plans[0].share_host)).unwrap();
        h.engine.create_container(&spec).await.unwrap();
        assert!(uploads_of(&h, LOGIN).is_empty());
        h.orch.start().await.unwrap();
        assert_eq!(uploads_of(&h, LOGIN), [LOGIN_KEEPER_KEY.as_bytes()]);
        let calls = h.engine.calls();
        assert!(
            position(&calls, &format!("upload {LOGIN} /state"))
                < position(&calls, &format!("start {LOGIN}"))
        );
        h.engine.with(|s| assert!(s.containers[LOGIN].running));

        // And if storing it fails on that path, it does not start.
        h.orch.stop().await.unwrap();
        h.engine.with(|s| {
            s.upload_failures.insert(LOGIN.into(), "no".into());
        });
        let starts = h
            .engine
            .calls()
            .iter()
            .filter(|c| *c == &format!("start {LOGIN}"))
            .count();
        h.orch.start().await.unwrap();
        let after = h
            .engine
            .calls()
            .iter()
            .filter(|c| *c == &format!("start {LOGIN}"))
            .count();
        assert_eq!(starts, after, "no start without the key");
        h.engine.with(|s| assert!(!s.containers[LOGIN].running));
    }

    // ── changed proxy settings ───────────────────────────────────────────

    #[tokio::test]
    async fn saved_network_settings_reach_a_running_keeper_and_keep_its_state() {
        let h = init_with(true, true, "vol-lk-net").await;
        let cfg = NetworkConfig {
            http_proxy: Some("http://proxy.corp:3128".into()),
            https_proxy: Some("http://proxy.corp:3128".into()),
            proxy_username: Some("kaz".into()),
            proxy_password: Some("p4ssw0rd-one".into()),
            no_proxy: None,
            extra_ca_pem: None,
        };
        network::save(&h.orch.secrets, &cfg).unwrap();
        let out = h.orch.recreate_keepers_for_network().await;
        assert_eq!(
            out,
            vec![
                ("auth-keeper".to_string(), KeeperOutcome::Created),
                ("login-keeper".to_string(), KeeperOutcome::Created)
            ]
        );
        for c in [KEEPER, LOGIN] {
            let spec = h.engine.created(c);
            assert_eq!(
                spec.env_value("ADJUTANT_PROXY_FILE"),
                Some("/run/workfort/network/proxy.env")
            );
            assert!(h.engine.with(|s| s.containers[c].running));
        }
        // A changed password with the same files: the settings are written again.
        let cfg2 = NetworkConfig {
            proxy_password: Some("p4ssw0rd-two".into()),
            ..cfg
        };
        network::save(&h.orch.secrets, &cfg2).unwrap();
        let creates = h
            .engine
            .calls()
            .iter()
            .filter(|c| *c == &format!("create {LOGIN}"))
            .count();
        h.orch.recreate_keepers_for_network().await;
        let calls = h.engine.calls();
        assert_eq!(
            calls
                .iter()
                .filter(|c| *c == &format!("create {LOGIN}"))
                .count(),
            creates + 1
        );
        h.engine.with(|s| {
            let last = s
                .uploads
                .iter()
                .rev()
                .find(|(c, _, f)| {
                    c == "workfort-login-keeper-network-writer" && f.name == "proxy.env"
                })
                .unwrap();
            assert!(String::from_utf8_lossy(&last.2.data).contains("p4ssw0rd-two"));
            assert!(s.containers[LOGIN].running);
        });
        // State volumes stay; the password is in no label, setting or command.
        assert!(h.engine.calls().iter().all(|c| !c
            .starts_with("remove_volume workfort-login-keeper-state")
            && !c.starts_with("remove_volume workfort-auth-keeper-state")));
        let seen = h.engine.with(|s| format!("{:?}", s.created));
        assert!(!seen.contains("p4ssw0rd"));
        for c in [KEEPER, LOGIN] {
            assert!(h.engine.with(|s| s.containers[c]
                .spec
                .as_ref()
                .unwrap()
                .labels
                .values()
                .all(|v| !v.contains("p4ssw0rd"))));
        }

        // A stopped keeper is only removed: the next start makes it with the new settings.
        h.orch.stop().await.unwrap();
        let out = h.orch.recreate_keepers_for_network().await;
        assert!(
            out.iter().all(|(_, o)| *o == KeeperOutcome::Removed),
            "{out:?}"
        );
        h.engine.with(|s| {
            assert!(!s.containers.contains_key(LOGIN) && !s.containers.contains_key(KEEPER));
        });
        h.orch.start().await.unwrap();
        h.engine
            .with(|s| assert!(s.containers[LOGIN].running && s.containers[KEEPER].running));
    }

    #[tokio::test]
    async fn two_saves_in_a_row_end_with_the_newest_settings_in_the_keeper() {
        let h = init_with(false, true, "vol-lk-two-saves").await;
        let mk = |pw: &str| NetworkConfig {
            http_proxy: Some("http://proxy.corp:3128".into()),
            https_proxy: Some("http://proxy.corp:3128".into()),
            proxy_username: Some("kaz".into()),
            proxy_password: Some(pw.into()),
            no_proxy: None,
            extra_ca_pem: None,
        };
        // Both saves land before either recreate runs (the recreates are
        // serialised by the operation lock and read the settings when they run).
        network::save(&h.orch.secrets, &mk("p4ssw0rd-first")).unwrap();
        network::save(&h.orch.secrets, &mk("p4ssw0rd-newest")).unwrap();
        h.orch.recreate_keepers_for_network().await;
        h.orch.recreate_keepers_for_network().await;
        h.engine.with(|s| {
            let last = s
                .uploads
                .iter()
                .rev()
                .find(|(c, _, f)| {
                    c == "workfort-login-keeper-network-writer" && f.name == "proxy.env"
                })
                .unwrap();
            let text = String::from_utf8_lossy(&last.2.data);
            assert!(text.contains("p4ssw0rd-newest") && !text.contains("p4ssw0rd-first"));
            assert!(s.containers[LOGIN].running);
        });
    }

    #[tokio::test]
    async fn saved_network_settings_do_nothing_for_keepers_that_are_off() {
        let h = init_with(false, false, "vol-lk-net-off").await;
        let before = h.engine.calls().len();
        assert!(h.orch.recreate_keepers_for_network().await.is_empty());
        assert!(h.engine.calls()[before..]
            .iter()
            .all(|c| c.starts_with("list")));
    }

    #[test]
    fn the_login_keeper_is_described_by_its_definition() {
        assert_eq!(LOGIN_KEEPER.image, KeeperImage::Acp);
        assert_eq!(AUTH_KEEPER.image, KeeperImage::Native);
        let m = crate::local::manifest::embedded();
        assert_eq!(KeeperImage::Acp.image_ref(m), &m.adjutant.acp);
        assert_eq!(KeeperImage::Native.image_ref(m), &m.adjutant.native);
        assert_eq!(LOGIN_KEEPER.hive_env, "HIVE_DEFAULT_LOGIN_KEEPER");
        assert_eq!(LOGIN_KEEPER.flow_dir_env, "FLOW_LOCAL_LOGIN_KEEPER_DIR");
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
            ["auth-keeper", "login-keeper"]
        );
    }
}
