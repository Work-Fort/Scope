//! Local WorkFort stack and runtime updates (#scope#1356):
//! `get_local_stack_updates` and `apply_local_stack_updates`.
//!
//! In single-host GA, Scope is the version authority for the Local WorkFort:
//! the service containers, the Adjutant worker runtime images Flow starts
//! agents from, and the agent tools in the `workfort-tools` volume. The target
//! is the manifest this build pins (`local-stack.json`), optionally overlaid
//! with newer compatible digest-pinned images from a verified update channel
//! ([`StackManifest::with_channel`]).
//!
//! Nothing is recreated behind the user's back: [`inspect`] only compares, and
//! [`apply`] runs when the user clicks "Update containers". Named volumes are
//! never touched, so all data stays.

use super::agents::{self, AgentControl, Restart, AGENT_LABEL};
use super::bootstrap::{
    container_name, image_version, needs_recreate, service_spec, HostPorts, Orchestrator,
    ServiceOptions,
};
use super::engine::{image_repo, ContainerEngine, ContainerSummary, EngineError};
use super::keeper::{self, KeeperOutcome};
use super::manifest::{former_repos, ChannelManifest, StackManifest};
use super::network::NetworkRuntime;
use super::state::LocalPaths;
use super::tools::{self, ToolsOutcome};
use super::{LABEL_VERSION, SERVICES};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Flow labels every agent worker with its work item (`local-mode-design.md`).
pub const WORKER_LABEL: &str = "dev.workfort.wi";
/// The worker runtime images Flow starts agents from.
pub const RUNTIME_IDS: [&str; 2] = ["adjutant-acp", "adjutant-native"];
pub const TOOLS_ID: &str = "workfort-tools";
const TOOLS_UPDATER_ID: &str = "adjutant-tools-updater";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ComponentKind {
    Service,
    WorkerRuntime,
    Tools,
}

/// A version and, when known, its registry digest (`sha256:…`, else the
/// local image ID).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct VersionRef {
    pub version: Option<String>,
    pub digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComponentUpdate {
    /// `pylon`, …, `adjutant-acp`, `adjutant-native`, `workfort-tools`.
    pub id: String,
    pub kind: ComponentKind,
    pub label: String,
    /// What runs (services) or is downloaded (runtimes, tools); `None` if nothing.
    pub current: Option<VersionRef>,
    pub target: VersionRef,
    pub pending: bool,
    /// Why it is pending: `new_version`, `new_image`, `settings_changed`,
    /// `missing`, `not_downloaded`, `new_updater`, `last_update_failed`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActiveWorker {
    pub name: String,
    pub work_item: Option<String>,
    pub image: String,
}

/// What the update channel contributed to the target.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChannelReport {
    /// Components whose target comes from the channel.
    pub applied: Vec<String>,
    /// The channel could not be read (the pinned versions stay the target).
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalStackUpdates {
    pub initialized: bool,
    /// At least one component is pending.
    pub pending: bool,
    pub components: Vec<ComponentUpdate>,
    /// Agent workers running right now (an update interrupts them).
    pub active_workers: Vec<ActiveWorker>,
    pub channel: ChannelReport,
    /// Identifies this set of pending targets (the banner is dismissed per set).
    pub fingerprint: Option<String>,
    pub checked_at: String,
}

impl LocalStackUpdates {
    pub fn not_initialized() -> Self {
        Self {
            initialized: false,
            pending: false,
            components: Vec::new(),
            active_workers: Vec::new(),
            channel: ChannelReport::default(),
            fingerprint: None,
            checked_at: jiff::Timestamp::now().to_string(),
        }
    }

    fn component(&self, id: &str) -> Option<&ComponentUpdate> {
        self.components.iter().find(|c| c.id == id)
    }

    fn is_pending(&self, id: &str) -> bool {
        self.component(id).is_some_and(|c| c.pending)
    }
}

/// `apply_local_stack_updates` options.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ApplyOptions {
    /// Go ahead although agent workers are running.
    #[serde(default)]
    pub allow_active_workers: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApplyStatus {
    /// Everything was already current; nothing changed.
    UpToDate,
    /// Agent workers are running: confirm (`allow_active_workers`) or wait.
    NeedsConfirmation,
    Updated,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyOutcome {
    pub status: ApplyStatus,
    /// Components that were updated.
    pub updated: Vec<String>,
    /// Steps that failed without stopping the update (tools, pruning).
    pub warnings: Vec<String>,
    /// The state after the run.
    pub updates: LocalStackUpdates,
}

fn label(id: &str) -> String {
    match id {
        "pylon" => "Pylon".into(),
        "sharkfin" => "Sharkfin".into(),
        "hive" => "Hive".into(),
        "flow" => "Flow".into(),
        "combine" => "Combine".into(),
        "adjutant-acp" => "Agent runtime (ACP)".into(),
        "adjutant-native" => "Agent runtime (native)".into(),
        "auth-keeper" => "Sign-in keeper".into(),
        "login-keeper" => "Login keeper".into(),
        TOOLS_ID => "Agent tools".into(),
        other => other.into(),
    }
}

/// `1 agent is` / `2 agents are`.
fn workers_text(n: usize) -> String {
    if n == 1 {
        "1 agent is".into()
    } else {
        format!("{n} agents are")
    }
}

fn fnv(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

fn semver_of(tag: &str) -> Option<semver::Version> {
    semver::Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()
}

/// The registry digest (`sha256:…`) of the local image `id` in `repo`, else `id`.
async fn digest_of(engine: &dyn ContainerEngine, repo: &str, id: &str) -> Option<String> {
    let images = engine.list_images(repo).await.ok()?;
    let found = images.iter().find(|i| i.id == id);
    let digest = found.and_then(|i| {
        i.repo_digests
            .iter()
            .find(|d| image_repo(d) == repo)
            .and_then(|d| d.split_once('@').map(|(_, d)| d.to_string()))
    });
    Some(digest.unwrap_or_else(|| id.to_string()))
}

/// The manifest the stack runs: this build's pins with the channel applied by
/// the last stack update (re-checked, so a newer app release wins).
pub fn effective_manifest(base: &StackManifest, paths: &LocalPaths) -> StackManifest {
    match paths.read::<ChannelManifest>(&paths.stack_channel()) {
        Ok(Some(c)) => base.with_channel(&c).0,
        Ok(None) => base.clone(),
        Err(e) => {
            log::warn!("Local WorkFort update channel: {e}");
            base.clone()
        }
    }
}

/// Running agent workers and persistent agents among `containers`.
pub fn active_workers(
    m: &StackManifest,
    containers: &BTreeMap<String, ContainerSummary>,
) -> Vec<ActiveWorker> {
    let mut runtime_repos: Vec<String> = RUNTIME_IDS
        .iter()
        .filter_map(|id| m.component_image(id))
        .map(|r| image_repo(&r.image).to_string())
        .collect();
    // What an earlier release started may still run.
    let former = RUNTIME_IDS.iter().flat_map(|id| former_repos(id));
    runtime_repos.extend(former.map(|r| r.to_string()));
    let mut services: Vec<String> = SERVICES.iter().map(|s| container_name(s)).collect();
    // The keepers run an Adjutant image too, but they are no agent workers.
    services.extend(keeper::DEFS.iter().map(|d| container_name(d.name)));
    containers
        .values()
        .filter(|c| c.state == "running" && !services.contains(&c.name))
        .filter(|c| {
            c.labels.contains_key(WORKER_LABEL)
                || c.labels.contains_key(AGENT_LABEL)
                || runtime_repos.iter().any(|r| r == image_repo(&c.image))
        })
        .map(|c| ActiveWorker {
            name: c.name.clone(),
            work_item: c.labels.get(WORKER_LABEL).cloned(),
            image: c.image.clone(),
        })
        .collect()
}

/// Compares what runs with the target manifest of `orch`. Read-only.
pub async fn inspect(
    orch: &Orchestrator,
    channel: ChannelReport,
) -> Result<LocalStackUpdates, String> {
    let cfg = match orch.paths.load_config()? {
        Some(c) if c.initialized => c,
        _ => return Ok(LocalStackUpdates::not_initialized()),
    };
    let engine = orch.engine.as_ref();
    let m = &orch.manifest;
    let ports = HostPorts {
        base: cfg.port_base,
    };
    let containers = orch.containers_by_name().await?;
    let opts = orch.service_options(&cfg, false, cfg.max_workers);
    let games_setup = orch.needs_games_setup(&cfg);
    let mut components = Vec::new();

    for name in SERVICES {
        let svc = m.service(name).ok_or_else(|| format!("manifest: {name}"))?;
        let spec = service_spec(m, name, ports, &opts);
        let repo = image_repo(&svc.image);
        let target_id = engine
            .image_id(&spec.image)
            .await
            .map_err(|e| e.to_string())?;
        let target_digest = match svc.digest.as_deref().filter(|d| !d.trim().is_empty()) {
            Some(d) => Some(d.to_string()),
            None => match &target_id {
                Some(id) => digest_of(engine, repo, id).await,
                None => None,
            },
        };
        let target = VersionRef {
            version: image_version(&svc.image).map(String::from),
            digest: target_digest,
        };
        let c = containers.get(&spec.name);
        let current = match c {
            Some(c) => Some(VersionRef {
                version: c
                    .labels
                    .get(LABEL_VERSION)
                    .cloned()
                    .or_else(|| image_version(&c.image).map(String::from)),
                digest: match &c.image_id {
                    Some(id) => digest_of(engine, repo, id).await,
                    None => None,
                },
            }),
            None => None,
        };
        let reason = match c {
            None => Some("missing"),
            Some(c) if c.image != spec.image => {
                if current.as_ref().and_then(|v| v.version.as_ref()) == target.version.as_ref() {
                    Some("new_image")
                } else {
                    Some("new_version")
                }
            }
            Some(c) if needs_recreate(c, &spec) => Some("settings_changed"),
            // The update also prepares these two for games.
            Some(_) if games_setup && matches!(name, "pylon" | "combine") => {
                Some("settings_changed")
            }
            Some(c) => match (&c.image_id, &target_id) {
                (Some(have), Some(want)) if have != want => Some("new_image"),
                _ => None,
            },
        };
        components.push(ComponentUpdate {
            id: name.into(),
            kind: ComponentKind::Service,
            label: label(name),
            current,
            target,
            pending: reason.is_some(),
            reason: reason.map(String::from),
        });
    }

    // A keeper that runs (switch on, key here) is updated with the services.
    let keeper_net = orch.keeper_network_config();
    for plan in orch.active_keepers() {
        let name = plan.def.name;
        let spec = keeper::keeper_spec(m, &plan, &keeper::network_runtime(&keeper_net, name));
        let keeper_image = plan.def.image.image_ref(m);
        let repo = image_repo(&keeper_image.image);
        let target_id = engine
            .image_id(&spec.image)
            .await
            .map_err(|e| e.to_string())?;
        let target_digest = match keeper_image
            .digest
            .as_deref()
            .filter(|d| !d.trim().is_empty())
        {
            Some(d) => Some(d.to_string()),
            None => match &target_id {
                Some(id) => digest_of(engine, repo, id).await,
                None => None,
            },
        };
        let target = VersionRef {
            version: image_version(&keeper_image.image).map(String::from),
            digest: target_digest,
        };
        let c = containers.get(&spec.name);
        let current = match c {
            Some(c) => Some(VersionRef {
                version: c
                    .labels
                    .get(LABEL_VERSION)
                    .cloned()
                    .or_else(|| image_version(&c.image).map(String::from)),
                digest: match &c.image_id {
                    Some(id) => digest_of(engine, repo, id).await,
                    None => None,
                },
            }),
            None => None,
        };
        let reason = match c {
            None => Some("missing"),
            Some(c) if c.image != spec.image => {
                if current.as_ref().and_then(|v| v.version.as_ref()) == target.version.as_ref() {
                    Some("new_image")
                } else {
                    Some("new_version")
                }
            }
            Some(c) if needs_recreate(c, &spec) => Some("settings_changed"),
            Some(c) => match (&c.image_id, &target_id) {
                (Some(have), Some(want)) if have != want => Some("new_image"),
                _ => None,
            },
        };
        components.push(ComponentUpdate {
            id: name.into(),
            kind: ComponentKind::Service,
            label: label(name),
            current,
            target,
            pending: reason.is_some(),
            reason: reason.map(String::from),
        });
    }

    for id in RUNTIME_IDS {
        let r = m
            .component_image(id)
            .ok_or_else(|| format!("manifest: {id}"))?;
        let reference = r.reference();
        let repo = image_repo(&r.image);
        let target_id = engine
            .image_id(&reference)
            .await
            .map_err(|e| e.to_string())?;
        let mut local = engine.list_images(repo).await.map_err(|e| e.to_string())?;
        for former in former_repos(id).iter().filter(|f| **f != repo) {
            local.extend(
                engine
                    .list_images(former)
                    .await
                    .map_err(|e| e.to_string())?,
            );
        }
        let target_digest = match r.digest.as_deref().filter(|d| !d.trim().is_empty()) {
            Some(d) => Some(d.to_string()),
            None => match &target_id {
                Some(tid) => digest_of(engine, repo, tid).await,
                None => None,
            },
        };
        let target = VersionRef {
            version: image_version(&r.image).map(String::from),
            digest: target_digest,
        };
        // What Flow would start today: the target if it is here, else the
        // newest version that is.
        let current = match &target_id {
            Some(_) => Some(target.clone()),
            None => local
                .iter()
                .flat_map(|i| {
                    i.repo_tags
                        .iter()
                        .filter_map(|t| image_version(t))
                        .map(move |v| (v.to_string(), i))
                })
                .max_by(|(a, _), (b, _)| semver_of(a).cmp(&semver_of(b)))
                .map(|(v, i)| (Some(v), i))
                // Pulled by digest only: no tag to show.
                .or_else(|| local.first().map(|i| (None, i)))
                .map(|(version, i)| {
                    let digest = i
                        .repo_digests
                        .iter()
                        .find_map(|d| d.split_once('@').map(|(_, d)| d.to_string()))
                        .or_else(|| Some(i.id.clone()));
                    VersionRef { version, digest }
                }),
        };
        let reason = match (&target_id, &current) {
            (Some(_), _) => None,
            (None, Some(_)) => Some("new_version"),
            (None, None) => Some("not_downloaded"),
        };
        components.push(ComponentUpdate {
            id: id.into(),
            kind: ComponentKind::WorkerRuntime,
            label: label(id),
            current,
            target,
            pending: reason.is_some(),
            reason: reason.map(String::from),
        });
    }

    components.push(inspect_tools(engine, m).await);

    let pending = components.iter().any(|c| c.pending);
    let fingerprint = pending.then(|| {
        let key: Vec<String> = components
            .iter()
            .filter(|c| c.pending)
            .map(|c| {
                format!(
                    "{}={}@{}",
                    c.id,
                    c.target.version.as_deref().unwrap_or(""),
                    c.target.digest.as_deref().unwrap_or("")
                )
            })
            .collect();
        fnv(&key.join(";"))
    });
    Ok(LocalStackUpdates {
        initialized: true,
        pending,
        components,
        active_workers: active_workers(m, &containers),
        channel,
        fingerprint,
        checked_at: jiff::Timestamp::now().to_string(),
    })
}

/// The tools the updater installed and keeps current.
fn installed_tools(last: Option<&ToolsOutcome>) -> Vec<String> {
    last.map(|o| {
        o.tools
            .iter()
            .filter(|t| t.ok || t.version.is_some())
            .map(|t| t.name.clone())
            .collect()
    })
    .unwrap_or_default()
}

async fn inspect_tools(engine: &dyn ContainerEngine, m: &StackManifest) -> ComponentUpdate {
    let updater = m.adjutant.tools_updater.clone();
    let target = VersionRef {
        version: image_version(&updater.image).map(String::from),
        digest: updater.digest.clone(),
    };
    let status = match tools::status(engine, m).await {
        Ok(s) => s,
        Err(e) => {
            log::warn!("Local WorkFort tools status: {e}");
            tools::ToolsStatus {
                running: false,
                last: None,
            }
        }
    };
    let installed = installed_tools(status.last.as_ref());
    let current = status
        .last
        .as_ref()
        .filter(|_| !installed.is_empty())
        .map(|o| VersionRef {
            version: Some(
                o.tools
                    .iter()
                    .filter(|t| installed.contains(&t.name))
                    .map(|t| match &t.version {
                        Some(v) => format!("{} {v}", t.name),
                        None => t.name.clone(),
                    })
                    .collect::<Vec<_>>()
                    .join(", "),
            ),
            digest: None,
        });
    let updater_here = engine
        .image_exists(&updater.reference())
        .await
        .unwrap_or(false);
    let reason = if installed.is_empty() {
        None
    } else if !updater_here {
        Some("new_updater")
    } else if status.last.as_ref().is_some_and(|o| !o.ok) {
        Some("last_update_failed")
    } else {
        None
    };
    ComponentUpdate {
        id: TOOLS_ID.into(),
        kind: ComponentKind::Tools,
        label: label(TOOLS_ID),
        current,
        target,
        pending: reason.is_some(),
        reason: reason.map(String::from),
    }
}

/// Images an update pulls, in order: changed services, then the worker
/// runtimes and the tools updater.
pub fn images_to_pull(m: &StackManifest, before: &LocalStackUpdates) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |r: String| {
        if !out.contains(&r) {
            out.push(r);
        }
    };
    for name in SERVICES {
        if before.is_pending(name) {
            if let Some(s) = m.service(name) {
                push(s.reference());
            }
        }
    }
    for d in keeper::DEFS {
        if before.is_pending(d.name) {
            push(d.image.image_ref(m).reference());
        }
    }
    for id in RUNTIME_IDS {
        if before.is_pending(id) {
            if let Some(r) = m.component_image(id) {
                push(r.reference());
            }
        }
    }
    if before.is_pending(TOOLS_ID) {
        push(m.adjutant.tools_updater.reference());
    }
    out
}

/// Runs the update: worker check, pulls, tools, recreate, health, agents, prune.
/// Progress goes to `orch.progress` (`local://update-progress`). `control`
/// restarts the persistent agents that still run an old image.
pub async fn apply(
    orch: &Orchestrator,
    net: &NetworkRuntime,
    opts: &ApplyOptions,
    channel: ChannelReport,
    control: &dyn AgentControl,
) -> Result<ApplyOutcome, String> {
    let engine = orch.engine.as_ref();
    let m = &orch.manifest;
    orch.emit("check", None, "running", "Checking for updates");
    let before = inspect(orch, channel.clone()).await?;
    if !before.initialized {
        return Err(orch.fail("check", None, "Local WorkFort is not initialized"));
    }
    if !before.pending {
        orch.emit("done", None, "done", "Local WorkFort is up to date");
        return Ok(ApplyOutcome {
            status: ApplyStatus::UpToDate,
            updated: Vec::new(),
            warnings: Vec::new(),
            updates: before,
        });
    }
    orch.emit("check", None, "done", "Updates found");

    if !before.active_workers.is_empty() {
        if !opts.allow_active_workers {
            orch.emit(
                "workers",
                None,
                "waiting",
                format!(
                    "{} running; confirm to update anyway, or wait",
                    workers_text(before.active_workers.len())
                ),
            );
            return Ok(ApplyOutcome {
                status: ApplyStatus::NeedsConfirmation,
                updated: Vec::new(),
                warnings: Vec::new(),
                updates: before,
            });
        }
        orch.emit(
            "workers",
            None,
            "done",
            format!(
                "Updating although {} running",
                workers_text(before.active_workers.len())
            ),
        );
    } else {
        orch.emit("workers", None, "done", "No agent workers are running");
    }

    // 1. Pull (the engine picks this host's platform of a multi-arch image).
    for image in images_to_pull(m, &before) {
        orch.emit("pull", None, "running", format!("Downloading {image}"));
        engine
            .pull_image(&image)
            .await
            .map_err(|e| orch.fail("pull", None, e))?;
    }
    orch.emit("pull", None, "done", "Images downloaded");

    let mut warnings = Vec::new();
    let mut updated: Vec<String> = RUNTIME_IDS
        .iter()
        .filter(|id| before.is_pending(id))
        .map(|id| id.to_string())
        .collect();

    // 2. Agent tools: one updater run keeps the volume current, keeping
    // `tools.keep_versions` (2) versions so the volume doesn't grow unbounded.
    let installed = match tools::status(engine, m).await {
        Ok(s) => installed_tools(s.last.as_ref()),
        Err(_) => Vec::new(),
    };
    if installed.is_empty() {
        orch.emit("tools", Some(TOOLS_ID), "done", "No agent tools installed");
    } else {
        orch.emit(
            "tools",
            Some(TOOLS_ID),
            "running",
            format!("Updating {}", installed.join(", ")),
        );
        match tools::download(engine, m, &installed, net).await {
            Ok(run) if run.exit_code == 0 && run.outcome.as_ref().is_some_and(|o| o.ok) => {
                orch.emit("tools", Some(TOOLS_ID), "done", "Agent tools are current");
                updated.push(TOOLS_ID.into());
            }
            Ok(run) => {
                let msg = format!(
                    "The agent tools could not be updated (exit {})",
                    run.exit_code
                );
                orch.emit("tools", Some(TOOLS_ID), "error", msg.clone());
                warnings.push(msg);
            }
            Err(e) => {
                let msg = format!("The agent tools could not be updated: {e}");
                orch.emit("tools", Some(TOOLS_ID), "error", msg.clone());
                warnings.push(msg);
            }
        }
    }

    // 3. Recreate the changed services in start order (Pylon first: everyone
    // checks tokens against it). Only containers go; named volumes stay.
    let cfg = orch.require_config()?;
    let ports = HostPorts {
        base: cfg.port_base,
    };
    let games_setup = orch.needs_games_setup(&cfg);
    let cfg = if games_setup || before.is_pending("pylon") {
        orch.reserve_game_port(cfg).await?
    } else {
        cfg
    };
    if games_setup {
        orch.begin_games_setup(&cfg).await?;
    }
    let sopts = ServiceOptions {
        combine_seed: games_setup,
        ..orch.service_options(&cfg, false, cfg.max_workers)
    };
    let mut recreated = false;
    for name in SERVICES {
        if !before.is_pending(name) {
            continue;
        }
        orch.emit(
            "recreate",
            Some(name),
            "running",
            format!("Updating {}", label(name)),
        );
        orch.recreate(&service_spec(m, name, ports, &sopts)).await?;
        orch.emit(
            "recreate",
            Some(name),
            "done",
            format!("{} updated", label(name)),
        );
        updated.push(name.into());
        recreated = true;
    }

    // 4. Health checks.
    if recreated {
        orch.wait_healthy(ports).await?;
    }
    if games_setup {
        orch.finish_games_setup(cfg).await?;
    }

    // 4b. The keepers, after Hive: a changed image or setting recreates the
    // container (its volumes stay); one that fails is a warning, not the end.
    for (name, outcome) in orch.reconcile_keepers().await {
        match outcome {
            KeeperOutcome::Created | KeeperOutcome::Started => updated.push(name),
            KeeperOutcome::Failed => {
                warnings.push(format!("The sign-in keeper {name} could not be updated"))
            }
            KeeperOutcome::Unchanged | KeeperOutcome::Removed => {}
        }
    }

    // 4c. Persistent agents, once Flow and Hive run the new versions, and before
    // the prune, which can't remove an image that a container uses.
    let containers = orch.containers_by_name().await?;
    for agent in agents::outdated(engine, m, &containers).await? {
        orch.emit(
            "agents",
            Some(&agent),
            "running",
            format!("Restarting {agent}"),
        );
        match agents::restart(control, &agent).await {
            Restart::Restarted => orch.emit(
                "agents",
                Some(&agent),
                "done",
                format!("{agent} runs the new version"),
            ),
            Restart::Asleep => orch.emit(
                "agents",
                Some(&agent),
                "done",
                format!("{agent} is asleep and gets the new version when it wakes"),
            ),
            Restart::Warning(msg) => {
                orch.emit("agents", Some(&agent), "error", msg.clone());
                warnings.push(msg);
            }
        }
    }

    // 5. Prune superseded images of our repositories that nothing uses. Images
    // a container still uses are refused by the engine.
    orch.emit("prune", None, "running", "Removing superseded images");
    match prune_superseded(engine, m).await {
        Ok(n) => orch.emit(
            "prune",
            None,
            "done",
            format!("Removed {n} superseded image(s)"),
        ),
        Err(e) => {
            let msg = format!("Old images could not be removed: {e}");
            orch.emit("prune", None, "error", msg.clone());
            warnings.push(msg);
        }
    }

    let after = inspect(orch, channel).await?;
    orch.emit("done", None, "done", "Local WorkFort is up to date");
    Ok(ApplyOutcome {
        status: ApplyStatus::Updated,
        updated,
        warnings,
        updates: after,
    })
}

/// Removes images of the stack's repositories other than the targets. Returns
/// how many went. Other images on the engine are the user's and stay, also
/// untagged ones. An image goes by its tags in our repository, so a tag the
/// user gave it stays too (and Podman refuses an ID with several tags). One
/// image that can't be removed does not stop the rest.
pub async fn prune_superseded(
    engine: &dyn ContainerEngine,
    m: &StackManifest,
) -> Result<u64, String> {
    let mut ids: Vec<String> = SERVICES.iter().map(|s| s.to_string()).collect();
    ids.extend(RUNTIME_IDS.iter().map(|s| s.to_string()));
    ids.push(TOOLS_UPDATER_ID.into());
    // Every target stays: components may share a repository but not a version.
    let mut keep = Vec::new();
    for r in ids.iter().filter_map(|id| m.component_image(id)) {
        let found = engine.image_id(&r.reference()).await;
        keep.extend(found.map_err(|e| e.to_string())?);
    }
    let mut removed = 0u64;
    let mut failed = None;
    for id in ids {
        let Some(r) = m.component_image(&id) else {
            continue;
        };
        let target = image_repo(&r.image);
        let former = former_repos(&id).iter().copied().filter(|f| *f != target);
        let mut images = Vec::new();
        for repo in std::iter::once(target).chain(former) {
            let found = engine.list_images(repo).await.map_err(|e| e.to_string())?;
            images.extend(found.into_iter().map(|i| (repo, i)));
        }
        for (repo, image) in images {
            if keep.contains(&image.id) {
                continue;
            }
            let ours: Vec<&String> = image
                .repo_tags
                .iter()
                .filter(|t| image_repo(t) == repo)
                .collect();
            let names = if !ours.is_empty() {
                ours
            } else if image.repo_tags.iter().all(|t| t == "<none>:<none>") {
                // Untagged, but its digest names our repository.
                vec![&image.id]
            } else {
                continue;
            };
            let mut gone = true;
            for name in names {
                match engine.remove_image(name).await {
                    Ok(()) | Err(EngineError::NotFound(_)) => {}
                    Err(EngineError::Conflict(_)) => gone = false,
                    Err(e) => {
                        gone = false;
                        failed.get_or_insert_with(|| e.to_string());
                    }
                }
            }
            if gone {
                removed += 1;
            }
        }
    }
    match failed {
        Some(e) => Err(e),
        None => Ok(removed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::agents::tests::FakeControl;
    use crate::local::bootstrap::tests::{
        assert_games_set_up, games_harness, harness, ready_for_games, test_config,
        updated_to_games, AlwaysHealthy, Harness,
    };
    use crate::local::bootstrap::LocalUser;
    use crate::local::engine::ContainerSpec;
    use std::sync::Arc;

    fn user() -> LocalUser {
        LocalUser {
            user_name: "kaz".into(),
            display_name: None,
        }
    }

    /// An initialized stack whose tools volume is unique to the test (the
    /// updater guard is process-wide).
    async fn initialized(volume: &str) -> Harness {
        let mut h = harness(Arc::new(AlwaysHealthy));
        h.orch.manifest.tools.volume = volume.into();
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h
    }

    fn with_manifest(h: Harness, edit: impl FnOnce(&mut StackManifest)) -> Harness {
        let mut m = h.orch.manifest.clone();
        edit(&mut m);
        Harness {
            orch: Orchestrator {
                manifest: m,
                ..h.orch
            },
            ..h
        }
    }

    fn bump(m: &mut StackManifest, service: &str, image: &str) {
        m.services
            .iter_mut()
            .find(|s| s.name == service)
            .unwrap()
            .image = image.into();
    }

    fn pending_ids(u: &LocalStackUpdates) -> Vec<String> {
        u.components
            .iter()
            .filter(|c| c.pending)
            .map(|c| c.id.clone())
            .collect()
    }

    #[tokio::test]
    async fn freshly_initialized_stack_is_up_to_date() {
        let h = initialized("vol-up-to-date").await;
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert!(u.initialized);
        assert!(!u.pending, "pending: {:?}", pending_ids(&u));
        assert!(u.fingerprint.is_none());
        let pylon = u.component("pylon").unwrap();
        assert_eq!(pylon.kind, ComponentKind::Service);
        assert_eq!(
            pylon.current.as_ref().unwrap().version.as_deref(),
            Some("v0.40.0")
        );
        assert_eq!(pylon.target.version.as_deref(), Some("v0.40.0"));
        let acp = u.component("adjutant-acp").unwrap();
        assert_eq!(acp.kind, ComponentKind::WorkerRuntime);
        assert!(!acp.pending);
        assert!(!u.component(TOOLS_ID).unwrap().pending);
    }

    #[tokio::test]
    async fn not_initialized_reports_nothing() {
        let h = harness(Arc::new(AlwaysHealthy));
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert!(!u.initialized && u.components.is_empty());
    }

    #[tokio::test]
    async fn detects_outdated_services_and_worker_runtimes() {
        let h = initialized("vol-outdated").await;
        let h = with_manifest(h, |m| {
            bump(m, "hive", "ghcr.io/work-fort/hive:v0.118.0");
            m.adjutant.acp.image = "ghcr.io/work-fort/adjutant:v0.118.0".into();
        });
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert!(u.pending);
        // Flow's settings name the worker image, so Flow changes with it.
        assert_eq!(pending_ids(&u), vec!["hive", "flow", "adjutant-acp"]);
        let hive = u.component("hive").unwrap();
        assert_eq!(hive.reason.as_deref(), Some("new_version"));
        assert_eq!(
            hive.current.as_ref().unwrap().version.as_deref(),
            Some("v0.117.0")
        );
        assert_eq!(hive.target.version.as_deref(), Some("v0.118.0"));
        assert_eq!(
            u.component("flow").unwrap().reason.as_deref(),
            Some("settings_changed")
        );
        let acp = u.component("adjutant-acp").unwrap();
        assert_eq!(acp.reason.as_deref(), Some("new_version"));
        assert_eq!(
            acp.current.as_ref().unwrap().version.as_deref(),
            Some("v0.117.2")
        );
        assert_eq!(acp.target.version.as_deref(), Some("v0.118.0"));
        assert!(u.fingerprint.is_some());
    }

    #[tokio::test]
    async fn detects_a_moved_tag_by_image_id() {
        let h = initialized("vol-moved").await;
        // The same tag was pulled again and now names another image.
        h.engine.with(|s| {
            s.image_ids.insert(
                "ghcr.io/work-fort/combine:v0.72.9".into(),
                "sha256:new".into(),
            )
        });
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert_eq!(pending_ids(&u), vec!["combine"]);
        let c = u.component("combine").unwrap();
        assert_eq!(c.reason.as_deref(), Some("new_image"));
        assert_eq!(c.target.digest.as_deref(), Some("sha256:new"));
    }

    #[tokio::test]
    async fn active_workers_are_found_by_label_or_runtime_image() {
        let h = initialized("vol-workers").await;
        let mut w = ContainerSpec::new(
            "workfort-adjutant-wi_1",
            "ghcr.io/work-fort/adjutant:v0.117.2",
        );
        w.labels = crate::local::bootstrap::labels(&[(WORKER_LABEL, "wi_1")]);
        h.engine.create_container(&w).await.unwrap();
        h.engine.start_container(&w.name).await.unwrap();
        let mut stopped = ContainerSpec::new("workfort-adjutant-wi_2", "x");
        stopped.labels = crate::local::bootstrap::labels(&[(WORKER_LABEL, "wi_2")]);
        h.engine.create_container(&stopped).await.unwrap();
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert_eq!(
            u.active_workers,
            vec![ActiveWorker {
                name: "workfort-adjutant-wi_1".into(),
                work_item: Some("wi_1".into()),
                image: "ghcr.io/work-fort/adjutant:v0.117.2".into(),
            }]
        );
    }

    /// Runs a persistent agent on `image`, as Flow does.
    async fn run_agent(h: &Harness, id: &str, image: &str) {
        let mut c = ContainerSpec::new(format!("workfort-agent-{id}"), image);
        c.labels = crate::local::bootstrap::labels(&[(AGENT_LABEL, id)]);
        h.engine.create_container(&c).await.unwrap();
        h.engine.start_container(&c.name).await.unwrap();
    }

    #[tokio::test]
    async fn an_update_from_the_split_images_restarts_agents_and_removes_the_old_image() {
        const OLD: &str = "ghcr.io/work-fort/adjutant-native:v0.87.0";
        const OLD_ACP: &str = "ghcr.io/work-fort/adjutant-acp:v0.87.0";
        const UNUSED: &str = "ghcr.io/work-fort/adjutant-native:v0.84.3";
        const UNUSED_ACP: &str = "ghcr.io/work-fort/adjutant-acp:v0.84.3";
        let h = initialized("vol-unified").await;
        let target = h.orch.manifest.adjutant.native.reference();
        assert_eq!(image_repo(&target), "ghcr.io/work-fort/adjutant");
        assert_eq!(h.orch.manifest.adjutant.acp.reference(), target);
        // What the release before left: its images, and agents that run them.
        h.engine.with(|s| {
            s.pulled.retain(|i| *i != target);
            s.image_ids.remove(&target);
            s.extra_images
                .insert(OLD.into(), "sha256:native-old".into());
            s.extra_images
                .insert(UNUSED.into(), "sha256:native-older".into());
            s.extra_images
                .insert(OLD_ACP.into(), "sha256:acp-old".into());
            s.extra_images
                .insert(UNUSED_ACP.into(), "sha256:acp-older".into());
        });
        run_agent(&h, "old", OLD).await;
        run_agent(&h, "old-acp", OLD_ACP).await;
        // Neither an agent nor a worker by its labels, but it runs their image.
        let mut plain = ContainerSpec::new("workfort-provider-test", OLD_ACP);
        plain.labels = crate::local::bootstrap::labels(&[]);
        h.engine.create_container(&plain).await.unwrap();
        h.engine.start_container(&plain.name).await.unwrap();

        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        for id in RUNTIME_IDS {
            let c = u.component(id).unwrap();
            assert_eq!(c.reason.as_deref(), Some("new_version"), "{id}");
            let current = c.current.as_ref().unwrap();
            assert_eq!(current.version.as_deref(), Some("v0.87.0"), "{id}");
        }
        assert_eq!(images_to_pull(&h.orch.manifest, &u), [target.as_str()]);
        // The user is told first: an update interrupts running agents.
        assert_eq!(u.active_workers.len(), 3);

        let control = FakeControl::running();
        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions {
                allow_active_workers: true,
            },
            ChannelReport::default(),
            &control,
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::Updated);
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        assert_eq!(
            control.calls(),
            [
                "held old",
                "stop old",
                "start old",
                "held old-acp",
                "stop old-acp",
                "start old-acp"
            ]
        );
        let removed = h.engine.with(|s| s.removed_images.clone());
        for unused in [UNUSED, UNUSED_ACP] {
            assert!(removed.contains(&unused.to_string()), "{removed:?}");
        }
        assert!(!removed.contains(&target), "{removed:?}");
    }

    /// An update channel may name only one of the two worker runtimes.
    #[tokio::test]
    async fn runtimes_that_share_a_repository_keep_each_others_target() {
        let h = initialized("vol-shared-repo").await;
        let native = h.orch.manifest.adjutant.native.reference();
        let h = with_manifest(h, |m| {
            m.adjutant.acp.image = "ghcr.io/work-fort/adjutant:v0.118.0".into();
        });
        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.updated, ["adjutant-acp", "flow"]);
        assert!(!out.updates.pending, "{:?}", pending_ids(&out.updates));
        let removed = h.engine.with(|s| s.removed_images.clone());
        assert!(!removed.contains(&native), "{removed:?}");
    }

    #[tokio::test]
    async fn an_agent_on_hold_keeps_running_and_is_a_warning() {
        let h = initialized("vol-held").await;
        run_agent(&h, "a", "ghcr.io/work-fort/adjutant-acp:v0.87.0").await;
        let h = with_manifest(h, |m| bump(m, "hive", "ghcr.io/work-fort/hive:v0.118.0"));
        let control = FakeControl {
            held: true,
            ..FakeControl::running()
        };
        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions {
                allow_active_workers: true,
            },
            ChannelReport::default(),
            &control,
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::Updated);
        assert_eq!(control.calls(), ["held a"]);
        assert!(out.warnings[0].contains("on hold"), "{:?}", out.warnings);
    }

    #[tokio::test]
    async fn apply_waits_for_confirmation_while_workers_run() {
        let h = initialized("vol-guard").await;
        let mut w = ContainerSpec::new("workfort-adjutant-wi_1", "acp");
        w.labels = crate::local::bootstrap::labels(&[(WORKER_LABEL, "wi_1")]);
        h.engine.create_container(&w).await.unwrap();
        h.engine.start_container(&w.name).await.unwrap();
        let h = with_manifest(h, |m| bump(m, "hive", "ghcr.io/work-fort/hive:v0.118.0"));
        let calls_before = h.engine.calls().len();

        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::NeedsConfirmation);
        assert_eq!(out.updates.active_workers.len(), 1);
        // Nothing was pulled, stopped or removed.
        // (Reading the tools state uses a throwaway helper container.)
        let new_calls: Vec<String> = h.engine.calls()[calls_before..]
            .iter()
            .filter(|c| !c.contains("tools-status"))
            .cloned()
            .collect();
        assert!(
            new_calls.iter().all(|c| !c.starts_with("pull")
                && !c.starts_with("stop")
                && !c.starts_with("remove")),
            "{new_calls:?}"
        );
        assert!(h
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.step == "workers" && e.status == "waiting"));

        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions {
                allow_active_workers: true,
            },
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::Updated);
        assert_eq!(
            h.engine.created("workfort-hive").image,
            "ghcr.io/work-fort/hive:v0.118.0"
        );
    }

    #[tokio::test]
    async fn apply_pulls_recreates_in_order_keeps_volumes_and_prunes() {
        let h = initialized("vol-apply").await;
        // An old worker image lies around; nothing uses it.
        h.engine.with(|s| {
            s.extra_images.insert(
                "ghcr.io/work-fort/adjutant-acp:v0.57.0".into(),
                "sha256:acp-old".into(),
            );
            // The user's own tag on that same image.
            s.extra_images
                .insert("localhost/mine:keep".into(), "sha256:acp-old".into());
        });
        let volumes_before = h
            .engine
            .with(|s| s.volumes.keys().cloned().collect::<Vec<_>>());
        let h = with_manifest(h, |m| {
            bump(m, "combine", "ghcr.io/work-fort/combine:v0.23.0");
            bump(m, "pylon", "ghcr.io/work-fort/pylon:v0.20.1");
            m.adjutant.native.image = "ghcr.io/work-fort/adjutant:v0.118.0".into();
        });
        let calls_before = h.engine.calls().len();

        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::Updated);
        assert!(!out.updates.pending, "{:?}", pending_ids(&out.updates));
        assert_eq!(
            out.updated,
            vec!["adjutant-native", "pylon", "flow", "combine"]
        );

        let calls: Vec<String> = h.engine.calls()[calls_before..].to_vec();
        let pos = |c: &str| {
            calls
                .iter()
                .position(|x| x == c)
                .unwrap_or_else(|| panic!("no {c} in {calls:?}"))
        };
        // Pulls first, then pylon → flow → combine, prune last.
        let pulls = [
            pos("pull ghcr.io/work-fort/pylon:v0.20.1"),
            pos("pull ghcr.io/work-fort/combine:v0.23.0"),
            pos("pull ghcr.io/work-fort/adjutant:v0.118.0"),
        ];
        let create_pylon = pos("create workfort-pylon");
        let create_flow = pos("create workfort-flow");
        let create_combine = pos("create workfort-combine");
        assert!(pulls.iter().all(|p| *p < create_pylon));
        assert!(create_pylon < create_flow && create_flow < create_combine);
        assert!(pos("remove workfort-pylon") < create_pylon);
        let old_acp = "ghcr.io/work-fort/adjutant-acp:v0.57.0";
        assert!(pos(&format!("remove_image {old_acp}")) > create_combine);
        // Unchanged services and every volume stay.
        assert!(!calls
            .iter()
            .any(|c| c == "remove workfort-hive" || c == "remove workfort-sharkfin"));
        assert!(
            !calls.iter().any(|c| c.starts_with("remove_volume")),
            "{calls:?}"
        );
        let volumes_after = h
            .engine
            .with(|s| s.volumes.keys().cloned().collect::<Vec<_>>());
        for v in &volumes_before {
            assert!(volumes_after.contains(v), "{v} was lost");
        }
        // The recreated containers keep their data volumes.
        let pylon = h.engine.created("workfort-pylon");
        assert!(pylon
            .mounts
            .iter()
            .any(|m| m.source == "workfort-pylon-data" && m.target == "/data"));
        // Superseded images went; the targets and in-use images stayed.
        let removed = h.engine.with(|s| s.removed_images.clone());
        assert!(removed.contains(&old_acp.to_string()), "{removed:?}");
        assert!(removed.contains(&"ghcr.io/work-fort/pylon:v0.40.0".to_string()));
        for kept in [
            "ghcr.io/work-fort/pylon:v0.20.1",
            "ghcr.io/work-fort/hive:v0.117.0",
        ] {
            let id = format!("sha256:{kept}");
            assert!(!removed.iter().any(|r| r == kept || *r == id), "{kept}");
        }
        assert!(h
            .engine
            .with(|s| s.extra_images.contains_key("localhost/mine:keep")));
        let events = h.events.lock().unwrap();
        for step in [
            "check", "workers", "pull", "tools", "recreate", "health", "prune", "done",
        ] {
            assert!(events.iter().any(|e| e.step == step), "no {step} event");
        }
    }

    #[tokio::test]
    async fn apply_prepares_an_existing_install_for_games() {
        let (h, _) = updated_to_games().await;
        let update = || async {
            apply(
                &h.orch,
                &NetworkRuntime::default(),
                &ApplyOptions::default(),
                ChannelReport::default(),
                &FakeControl::running(),
            )
            .await
        };
        // Interrupted: still pending, and the next run finishes it.
        h.engine
            .with(|s| s.exit_codes.insert("workfort-pylon-init".into(), 1));
        update().await.unwrap_err();
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert_eq!(pending_ids(&u), vec!["pylon", "combine"]);
        h.engine.with(|s| s.exit_codes.clear());
        let out = update().await.unwrap();
        assert_eq!(out.updated, vec!["pylon", "combine"]);
        assert!(!out.updates.pending, "{:?}", pending_ids(&out.updates));
        assert!(ready_for_games(&h));
    }

    #[tokio::test]
    async fn a_taken_game_port_stops_the_update_before_the_services() {
        let (h, net) = updated_to_games().await;
        let mut cfg = h.orch.require_config().unwrap();
        cfg.game_port = Some(16189);
        h.orch.paths.save_config(&cfg).unwrap();
        net.taken.lock().unwrap().push(16189);
        let calls = h.engine.calls().len();
        let err = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap_err();
        assert!(err.contains("Port 16189"), "{err}");
        let calls = h.engine.calls()[calls..].to_vec();
        for name in SERVICES.map(container_name) {
            let touched = [format!("stop {name}"), format!("remove {name}")];
            assert!(!calls.iter().any(|c| touched.contains(c)), "{calls:?}");
            assert!(h.engine.with(|s| s.containers[&name].running), "{name}");
        }
    }

    #[tokio::test]
    async fn current_versions_without_the_games_key_are_pending() {
        let (h, _) = games_harness();
        h.orch.init(test_config(), &user(), None).await.unwrap();
        let mut cfg = h.orch.paths.load_config().unwrap().unwrap();
        cfg.app_gateway = false;
        h.orch.paths.save_config(&cfg).unwrap();
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        assert_eq!(pending_ids(&u), vec!["pylon", "combine"]);
        let calls = h.engine.calls().len();
        apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_games_set_up(&h, calls);
    }

    #[tokio::test]
    async fn apply_is_a_no_op_when_up_to_date() {
        let h = initialized("vol-noop").await;
        let calls_before = h.engine.calls().len();
        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::UpToDate);
        assert!(h.engine.calls()[calls_before..]
            .iter()
            .filter(|c| !c.contains("tools-status"))
            .all(|c| !c.starts_with("pull")
                && !c.starts_with("create ")
                && !c.starts_with("remove")));
    }

    fn tools_result(tools: serde_json::Value) -> Vec<u8> {
        serde_json::json!({
            "schema": 1,
            "started_at": "2026-12-19T10:00:00Z",
            "finished_at": "2026-12-19T10:01:00Z",
            "tools": tools,
        })
        .to_string()
        .into_bytes()
    }

    #[tokio::test]
    async fn apply_runs_the_tools_updater_keeping_two_versions() {
        let h = initialized("vol-tools").await;
        let path = format!("{}/{}", h.orch.manifest.tools.mount, tools::RESULT_FILE);
        let result = tools_result(serde_json::json!([
            {"name": "claude", "state": "installed", "version": "2.1.0"},
            {"name": "agy", "state": "skipped"},
        ]));
        h.engine.with(|s| {
            s.files.insert(
                ("workfort-tools-status".into(), path.clone()),
                result.clone(),
            );
            s.files.insert(
                (tools::UPDATER_CONTAINER.into(), path.clone()),
                result.clone(),
            );
        });
        let h = with_manifest(h, |m| {
            m.adjutant.tools_updater.image =
                "ghcr.io/work-fort/adjutant-tools-updater:v0.118.0".into();
        });
        let u = inspect(&h.orch, ChannelReport::default()).await.unwrap();
        let t = u.component(TOOLS_ID).unwrap();
        assert_eq!(t.kind, ComponentKind::Tools);
        assert_eq!(t.reason.as_deref(), Some("new_updater"));
        assert_eq!(
            t.current.as_ref().unwrap().version.as_deref(),
            Some("claude 2.1.0")
        );
        assert_eq!(t.target.version.as_deref(), Some("v0.118.0"));

        let out = apply(
            &h.orch,
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
            &FakeControl::running(),
        )
        .await
        .unwrap();
        assert_eq!(out.status, ApplyStatus::Updated);
        assert!(out.updated.contains(&TOOLS_ID.to_string()), "{out:?}");
        let spec = h.engine.created(tools::UPDATER_CONTAINER);
        assert_eq!(
            spec.image,
            "ghcr.io/work-fort/adjutant-tools-updater:v0.118.0"
        );
        assert_eq!(spec.env_value("TOOLS_KEEP_VERSIONS"), Some("2"));
        assert_eq!(spec.env_value("TOOLS_ENABLED"), Some("claude"));
        assert_eq!(spec.env_value("UPDATE_INTERVAL"), Some("0"));
    }

    #[test]
    fn pulls_only_pending_images_once() {
        let m = crate::local::manifest::embedded();
        let mk = |id: &str, pending: bool| ComponentUpdate {
            id: id.into(),
            kind: ComponentKind::Service,
            label: id.into(),
            current: None,
            target: VersionRef::default(),
            pending,
            reason: None,
        };
        let u = LocalStackUpdates {
            components: vec![
                mk("pylon", false),
                mk("flow", true),
                mk("adjutant-acp", true),
                mk(TOOLS_ID, true),
            ],
            ..LocalStackUpdates::not_initialized()
        };
        assert_eq!(
            images_to_pull(m, &u),
            vec![
                "ghcr.io/work-fort/flow:v0.148.2",
                "ghcr.io/work-fort/adjutant:v0.117.2",
                "ghcr.io/work-fort/adjutant-tools-updater:v0.117.2",
            ]
        );
    }

    #[test]
    fn effective_manifest_reapplies_the_saved_channel() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LocalPaths::new(dir.path());
        let base = crate::local::manifest::embedded();
        assert_eq!(&effective_manifest(base, &paths), base);
        let d = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
        let channel = ChannelManifest {
            schema: crate::local::manifest::CHANNEL_SCHEMA.into(),
            images: BTreeMap::from([(
                "sharkfin".into(),
                crate::local::manifest::ImageRef {
                    image: "ghcr.io/work-fort/sharkfin:v0.132.2".into(),
                    digest: Some(d.into()),
                },
            )]),
        };
        paths.write(&paths.stack_channel(), &channel).unwrap();
        let m = effective_manifest(base, &paths);
        assert_eq!(
            m.service("sharkfin").unwrap().reference(),
            format!("ghcr.io/work-fort/sharkfin@{d}")
        );
        assert_eq!(m.service("hive"), base.service("hive"));
    }
}
