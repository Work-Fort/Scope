//! Local WorkFort lifecycle: `local_init`, `local_start`, `local_stop`,
//! `local_status`, `local_logs`, `local_reset`.

use super::engine::{
    ContainerEngine, ContainerSpec, ContainerSummary, EngineError, MountSpec, NetworkAttach,
    PortPublish,
};
use super::games::{self, GamePort, Loopback};
use super::keeper::{self, KeeperPlan, KeeperStatus};
use super::manifest::{ServiceSpec, StackManifest};
use super::preflight::{engine_socket_bind_source, Platform};
use super::secrets::oidc_client_secret_key;
use super::secrets::{keeper_key_name, SecretStore, KEEPERS};
use super::state::{LocalConfig, LocalFortEntry, LocalPaths, LOCAL_FORT_ID};
use super::{
    LABEL_GAME_PORT, LABEL_LOCAL, LABEL_SEED, LABEL_SERVICE, LABEL_SPEC, LABEL_VERSION, NETWORK,
    SEED_CONSUMERS, SERVICES,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

/// Where Flow finds the engine socket (Flow's `--local-engine-socket` default).
pub const FLOW_ENGINE_SOCKET: &str = "/run/workfort/engine.sock";
/// The schema every seed file carries.
pub const SEED_SCHEMA: &str = "workfort.local-seed/v1";
const LOCAL_INIT_CONTAINER: &str = "workfort-pylon-init";
const LOG_TAIL_ON_ERROR: usize = 40;
/// Looks at the game port before it counts as taken, one health interval apart.
const GAME_PORT_TRIES: usize = 5;

pub fn container_name(service: &str) -> String {
    format!("workfort-{service}")
}

pub fn data_volume(service: &str) -> String {
    format!("workfort-{service}-data")
}

pub fn seed_volume(consumer: &str) -> String {
    format!("workfort-seed-{consumer}")
}

/// `dev.workfort.local=1` plus `extra`.
pub fn labels(extra: &[(&str, &str)]) -> BTreeMap<String, String> {
    let mut m = BTreeMap::from([(LABEL_LOCAL.to_string(), "1".to_string())]);
    for (k, v) in extra {
        m.insert((*k).to_string(), (*v).to_string());
    }
    m
}

/// Parses a numeric `<uid>:<gid>`.
pub fn parse_owner(s: &str) -> Result<(u32, u32), String> {
    let (u, g) = s
        .split_once(':')
        .ok_or_else(|| format!("owner {s} is not <uid>:<gid>"))?;
    Ok((
        u.parse().map_err(|_| format!("owner {s}: bad uid"))?,
        g.parse().map_err(|_| format!("owner {s}: bad gid"))?,
    ))
}

/// Host ports of the frozen block.
#[derive(Debug, Clone, Copy)]
pub struct HostPorts {
    pub base: u16,
}

impl HostPorts {
    pub fn host(&self, svc: &ServiceSpec, port: &str) -> u16 {
        let p = svc.port(port).unwrap_or_else(|| svc.http());
        self.base + p.host_offset
    }

    pub fn http(&self, svc: &ServiceSpec) -> u16 {
        self.base + svc.http().host_offset
    }

    pub fn url(&self, svc: &ServiceSpec) -> String {
        format!("http://127.0.0.1:{}", self.http(svc))
    }
}

pub(crate) fn svc<'a>(m: &'a StackManifest, name: &str) -> &'a ServiceSpec {
    m.service(name)
        .unwrap_or_else(|| panic!("manifest validated: {name}"))
}

/// Pylon's loopback URL, which is also the token issuer.
pub fn pylon_url(m: &StackManifest, ports: HostPorts) -> String {
    ports.url(svc(m, "pylon"))
}

/// Who the local user is (`local-init --user-name` / `--user-display-name`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalUser {
    pub user_name: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// The one-shot `pylon local-init` container.
pub fn local_init_spec(m: &StackManifest, ports: HostPorts, user: &LocalUser) -> ContainerSpec {
    let pylon = svc(m, "pylon");
    let services: Vec<&str> = SERVICES.iter().copied().filter(|s| *s != "pylon").collect();
    let mut cmd: Vec<String> = vec![
        "local-init".into(),
        "--db".into(),
        "/data/pylon.db".into(),
        "--seed-out".into(),
        "/seed/".into(),
        "--issuer".into(),
        pylon_url(m, ports),
        "--jwks-url".into(),
        format!(
            "http://pylon:{}/.well-known/jwks.json",
            pylon.http().container
        ),
        "--user-name".into(),
        user.user_name.clone(),
    ];
    if let Some(d) = user
        .display_name
        .as_deref()
        .filter(|d| !d.trim().is_empty())
    {
        cmd.push("--user-display-name".into());
        cmd.push(d.to_string());
    }
    cmd.push("--services".into());
    cmd.push(services.join(","));
    if games::supported(m) {
        // Pylon's key for Combine, which games need. Also added to an existing install.
        cmd.push("--app-gateway".into());
    }
    // Pylon creates the keepers' Hive keys only here, at first setup.
    for k in KEEPERS {
        cmd.push(format!("--{k}"));
    }

    let mut flag = |name: &str, value: String| {
        cmd.push(name.into());
        cmd.push(value);
    };
    flag("--owner", format!("pylon={}", pylon.owner));
    // Scope reads its seed through the Engine API, as root.
    flag("--owner", "scope=0:0".into());
    // The sign-in keepers' seeds are read the same way. Neither has a service
    // container here; the keepers come later.
    for k in KEEPERS {
        flag("--owner", format!("{k}=0:0"));
    }
    for name in &services {
        let s = svc(m, name);
        flag("--owner", format!("{name}={}", s.owner));
    }
    for name in &services {
        flag(
            "--service-url",
            format!("{name}={}", ports.url(svc(m, name))),
        );
    }
    for name in &services {
        let s = svc(m, name);
        flag(
            "--probe-url",
            format!("{name}=http://{name}:{}", s.http().container),
        );
    }
    // With Flow's, Hive gets a key to start and stop agents on Flow.
    for name in &services {
        let s = svc(m, name);
        let path = s.peer_path.as_deref().unwrap_or("");
        flag(
            "--peer-url",
            format!("{name}=http://{name}:{}{path}", s.http().container),
        );
    }
    for name in services.iter().filter(|n| **n != "flow") {
        let s = svc(m, name);
        flag(
            "--worker-scopes",
            format!("{name}={}", s.worker_scopes.join(",")),
        );
    }

    let mut spec = ContainerSpec::new(LOCAL_INIT_CONTAINER, pylon.reference());
    spec.cmd = cmd;
    spec.user = Some("0:0".into());
    spec.labels = labels(&[(LABEL_SERVICE, "pylon-init")]);
    spec.mounts
        .push(MountSpec::volume(data_volume("pylon"), "/data", false));
    for c in SEED_CONSUMERS.iter().chain(KEEPERS.iter()) {
        spec.mounts.push(MountSpec::volume(
            seed_volume(c),
            format!("/seed/{c}"),
            false,
        ));
    }
    spec
}

/// The one-shot `pylon local-init` that gives an existing install Pylon's key
/// for Combine. It changes nothing else and writes only Combine's seed.
fn gateway_update_spec(m: &StackManifest, ports: HostPorts) -> ContainerSpec {
    // Ignored on an initialized database, but required.
    let user = LocalUser {
        user_name: "workfort".into(),
        display_name: None,
    };
    let mut spec = local_init_spec(m, ports, &user);
    let combine_seed = seed_volume("combine");
    spec.mounts
        .retain(|v| v.source == data_volume("pylon") || v.source == combine_seed);
    spec
}

/// How a service container is started.
#[derive(Debug, Clone)]
pub struct ServiceOptions {
    /// Mount the service's seed read-only at `/seed` (first start only).
    pub with_seed: bool,
    /// Mount only Combine's seed: it holds Pylon's key for an existing install.
    pub combine_seed: bool,
    /// Where games are published; `None` while the versions don't support them.
    pub game_port: Option<GamePort>,
    /// Host side of the engine socket Flow spawns workers with.
    pub engine_socket: Option<String>,
    pub max_workers: Option<u32>,
    /// The keepers that run (switch on and this install has the key): Hive
    /// and Flow are told about them. Empty while every switch is off.
    pub keepers: Vec<KeeperPlan>,
}

/// The long-running container of `service`.
pub fn service_spec(
    m: &StackManifest,
    service: &str,
    ports: HostPorts,
    opts: &ServiceOptions,
) -> ContainerSpec {
    let s = svc(m, service);
    let mut spec = ContainerSpec::new(container_name(service), s.reference());
    spec.labels = labels(&[(LABEL_SERVICE, service)]);
    spec.network = NetworkAttach::Named {
        name: NETWORK.into(),
        aliases: vec![service.into()],
    };
    spec.restart_policy = Some("unless-stopped".into());
    for p in &s.ports {
        spec.ports.push(PortPublish {
            container_port: p.container,
            host_ip: "127.0.0.1".into(),
            host_port: ports.host(s, &p.name),
        });
    }
    let seed = |spec: &mut ContainerSpec| {
        if opts.with_seed || (opts.combine_seed && service == "combine") {
            spec.mounts
                .push(MountSpec::volume(seed_volume(service), "/seed", true));
            // Found by it when the volume has to go.
            spec.labels.insert(LABEL_SEED.into(), "1".into());
        }
    };
    let env = |spec: &mut ContainerSpec, k: &str, v: String| spec.env.push((k.into(), v));
    let http = s.http().container;

    match service {
        "pylon" => {
            spec.cmd = [
                "daemon",
                "--local-auth",
                "--db",
                "/data/pylon.db",
                "--bind",
                "0.0.0.0",
            ]
            .map(String::from)
            .to_vec();
            if let Some(g) = opts.game_port {
                spec.cmd.extend([
                    "--local-app-port".into(),
                    games::CONTAINER_PORT.to_string(),
                    "--local-app-public-port".into(),
                    g.port.to_string(),
                ]);
                spec.ports.extend(g.publish());
                spec.labels
                    .insert(LABEL_GAME_PORT.into(), g.port.to_string());
            }
            spec.mounts
                .push(MountSpec::volume(data_volume("pylon"), "/data", false));
        }
        "sharkfin" => {
            env(&mut spec, "SHARKFIN_LOCAL_MODE", "true".into());
            env(&mut spec, "SHARKFIN_DAEMON", format!("0.0.0.0:{http}"));
            env(&mut spec, "XDG_STATE_HOME", "/data".into());
            env(&mut spec, "SHARKFIN_MEDIA_MAX_UPLOAD", "500MiB".into());
            spec.mounts
                .push(MountSpec::volume(data_volume("sharkfin"), "/data", false));
            seed(&mut spec);
        }
        "hive" => {
            env(&mut spec, "HIVE_LOCAL_MODE", "true".into());
            env(&mut spec, "HIVE_BIND", "0.0.0.0".into());
            env(&mut spec, "HIVE_DB", "/data/hive.db".into());
            for k in &opts.keepers {
                env(&mut spec, k.def.hive_env, k.def.name.into());
            }
            spec.mounts
                .push(MountSpec::volume(data_volume("hive"), "/data", false));
            seed(&mut spec);
        }
        "flow" => {
            env(&mut spec, "FLOW_WORKER_RUNTIME", "local".into());
            env(&mut spec, "FLOW_BIND", "0.0.0.0".into());
            env(&mut spec, "XDG_STATE_HOME", "/data".into());
            env(
                &mut spec,
                "FLOW_LOCAL_WORKER_IMAGE",
                m.adjutant.acp.reference(),
            );
            env(
                &mut spec,
                "FLOW_LOCAL_NATIVE_WORKER_IMAGE",
                m.adjutant.native.reference(),
            );
            env(&mut spec, "FLOW_LOCAL_NETWORK", NETWORK.into());
            env(&mut spec, "FLOW_LOCAL_TOOLS_VOLUME", m.tools.volume.clone());
            env(&mut spec, "FLOW_LOCAL_TOOLS_MOUNT", m.tools.mount.clone());
            env(
                &mut spec,
                "FLOW_LOCAL_FLOW_URL",
                format!("http://flow:{http}"),
            );
            env(
                &mut spec,
                "FLOW_LOCAL_ENGINE_SOCKET",
                FLOW_ENGINE_SOCKET.into(),
            );
            if let Some(n) = opts.max_workers {
                env(&mut spec, "FLOW_LOCAL_MAX_WORKERS", n.to_string());
            }
            // The keepers' folders, as the host sees them: Flow hands them to the engine.
            for k in &opts.keepers {
                env(&mut spec, k.def.flow_dir_env, k.share_host.clone());
            }
            spec.mounts
                .push(MountSpec::volume(data_volume("flow"), "/data", false));
            seed(&mut spec);
            if let Some(sock) = &opts.engine_socket {
                spec.mounts
                    .push(MountSpec::bind(sock.clone(), FLOW_ENGINE_SOCKET, false));
            }
        }
        "combine" => {
            spec.cmd = vec!["serve".into(), "--local-mode".into()];
            env(
                &mut spec,
                "COMBINE_HTTP_PUBLIC_URL",
                format!("http://127.0.0.1:{}", ports.http(s)),
            );
            env(
                &mut spec,
                "COMBINE_HTTP_INTERNAL_URLS",
                format!("http://combine:{http}"),
            );
            spec.mounts.push(MountSpec::volume(
                data_volume("combine"),
                "/combine-data",
                false,
            ));
            seed(&mut spec);
        }
        _ => {}
    }
    spec.labels
        .insert(LABEL_SPEC.into(), spec_fingerprint(&spec));
    if let Some(v) = image_version(&s.image) {
        spec.labels.insert(LABEL_VERSION.into(), v.to_string());
    }
    spec
}

/// The tag of an image reference (`ghcr.io/work-fort/pylon:v0.21.0` → `v0.21.0`).
pub fn image_version(image: &str) -> Option<&str> {
    let no_digest = image.split('@').next().unwrap_or(image);
    let repo = super::engine::image_repo(no_digest);
    no_digest
        .get(repo.len()..)
        .and_then(|t| t.strip_prefix(':'))
        .filter(|t| !t.is_empty())
}

/// A stable fingerprint of everything in `spec` but its labels (FNV-1a, 64 bit;
/// change detection only, not a security boundary).
pub fn spec_fingerprint(spec: &ContainerSpec) -> String {
    let mut unlabelled = spec.clone();
    unlabelled.labels.clear();
    let bytes = serde_json::to_vec(&unlabelled).unwrap_or_default();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Whether the container `c` must be recreated to run `spec`: another image, or
/// other settings (containers from before the fingerprint label only compare images).
pub fn needs_recreate(c: &ContainerSummary, spec: &ContainerSpec) -> bool {
    if c.image != spec.image {
        return true;
    }
    match (c.labels.get(LABEL_SPEC), spec.labels.get(LABEL_SPEC)) {
        (Some(have), Some(want)) => have != want,
        _ => false,
    }
}

/// What Scope keeps from `/seed/scope/seed.json`.
#[derive(Debug, Clone, Deserialize)]
pub struct ScopeSeed {
    pub schema: String,
    pub service: String,
    pub oidc: ScopeSeedOidc,
}

#[derive(Clone, Deserialize)]
pub struct ScopeSeedOidc {
    pub issuer: String,
    #[serde(default)]
    pub client_id: Option<String>,
    pub client_secret: String,
}

impl std::fmt::Debug for ScopeSeedOidc {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScopeSeedOidc")
            .field("issuer", &self.issuer)
            .field("client_id", &self.client_id)
            .field("client_secret", &"[redacted]")
            .finish()
    }
}

pub fn parse_scope_seed(bytes: &[u8], expected_issuer: &str) -> Result<ScopeSeed, String> {
    let seed: ScopeSeed =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid scope seed: {e}"))?;
    if seed.schema != SEED_SCHEMA {
        return Err(format!("unsupported seed schema {}", seed.schema));
    }
    if seed.service != "scope" {
        return Err(format!("seed is for {}, not scope", seed.service));
    }
    if seed.oidc.client_secret.trim().is_empty() {
        return Err("the scope seed has no oidc.client_secret".into());
    }
    if seed.oidc.issuer.trim_end_matches('/') != expected_issuer.trim_end_matches('/') {
        return Err(format!(
            "the seed's issuer {} is not {expected_issuer}",
            seed.oidc.issuer
        ));
    }
    Ok(seed)
}

/// What the app keeps from `/seed/<keeper>/seed.json`: the keeper's Hive key.
#[derive(Deserialize)]
struct KeeperSeed {
    schema: String,
    service: String,
    #[serde(default)]
    peers: KeeperSeedPeers,
}

#[derive(Default, Deserialize)]
struct KeeperSeedPeers {
    hive: Option<KeeperSeedHive>,
}

#[derive(Deserialize)]
struct KeeperSeedHive {
    key: Option<String>,
}

impl std::fmt::Debug for KeeperSeed {
    // The key never shows up in `Debug` output.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeeperSeed")
            .field("schema", &self.schema)
            .field("service", &self.service)
            .field("peers.hive.key", &"[redacted]")
            .finish()
    }
}

/// The Hive key (`peers.hive.key`) in the seed of `keeper`. A missing or empty
/// key is an error. Errors never contain the seed's content.
pub fn parse_keeper_seed(bytes: &[u8], keeper: &str) -> Result<String, String> {
    let seed: KeeperSeed = serde_json::from_slice(bytes)
        .map_err(|_| format!("the {keeper} seed is not valid JSON of the expected shape"))?;
    if seed.schema != SEED_SCHEMA {
        return Err(format!("unsupported {keeper} seed schema {}", seed.schema));
    }
    if seed.service != keeper {
        return Err(format!("seed is for {}, not {keeper}", seed.service));
    }
    match seed.peers.hive.and_then(|h| h.key) {
        Some(k) if !k.trim().is_empty() => Ok(k),
        _ => Err(format!("the {keeper} seed has no peers.hive.key")),
    }
}

/// HTTP health checks of the published ports.
#[async_trait]
pub trait HttpProbe: Send + Sync {
    async fn healthy(&self, url: &str) -> bool;
}

pub struct ReqwestProbe(pub reqwest::Client);

#[async_trait]
impl HttpProbe for ReqwestProbe {
    async fn healthy(&self, url: &str) -> bool {
        matches!(
            self.0.get(url).timeout(Duration::from_secs(3)).send().await,
            Ok(r) if r.status().is_success()
        )
    }
}

/// One `local://boot-progress` event.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BootProgress {
    /// `pull`, `network`, `volumes`, `local_init`, `seed`, `start`, `health`,
    /// `seed_cleanup`, `register`, `stop`, `reset`, `done`.
    pub step: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// `running`, `done` or `error`.
    pub status: String,
    pub message: String,
}

pub type ProgressFn = Arc<dyn Fn(BootProgress) + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStatus {
    pub name: String,
    pub container: String,
    /// Engine state (`running`, `exited`, …) or `missing`.
    pub state: String,
    pub healthy: bool,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalStatus {
    pub initialized: bool,
    pub port_base: Option<u16>,
    pub pylon_url: Option<String>,
    pub fort: Option<LocalFortEntry>,
    pub services: Vec<ServiceStatus>,
    /// The sign-in keepers: switch, key and container state.
    #[serde(default)]
    pub keepers: Vec<KeeperStatus>,
    /// Other Local WorkFort containers (agent workers, helpers).
    pub others: Vec<ContainerSummary>,
}

pub struct Orchestrator {
    pub engine: Arc<dyn ContainerEngine>,
    pub manifest: StackManifest,
    pub paths: LocalPaths,
    pub secrets: Arc<SecretStore>,
    pub probe: Arc<dyn HttpProbe>,
    pub loopback: Arc<dyn Loopback>,
    pub progress: ProgressFn,
    pub platform: Platform,
    pub health_timeout: Duration,
    pub health_interval: Duration,
}

fn ignore_missing(r: Result<(), EngineError>) -> Result<(), String> {
    match r {
        Ok(()) | Err(EngineError::NotFound(_)) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

impl Orchestrator {
    pub(crate) fn emit(
        &self,
        step: &str,
        service: Option<&str>,
        status: &str,
        message: impl Into<String>,
    ) {
        (self.progress)(BootProgress {
            step: step.into(),
            service: service.map(str::to_string),
            status: status.into(),
            message: message.into(),
        });
    }

    pub(crate) fn fail(
        &self,
        step: &str,
        service: Option<&str>,
        e: impl std::fmt::Display,
    ) -> String {
        let msg = e.to_string();
        self.emit(step, service, "error", msg.clone());
        msg
    }

    pub(crate) fn require_config(&self) -> Result<LocalConfig, String> {
        match self.paths.load_config()? {
            Some(c) if c.initialized => Ok(c),
            _ => Err("Local WorkFort is not initialized".into()),
        }
    }

    pub(crate) fn service_options(
        &self,
        cfg: &LocalConfig,
        with_seed: bool,
        max_workers: Option<u32>,
    ) -> ServiceOptions {
        ServiceOptions {
            with_seed,
            combine_seed: false,
            game_port: cfg
                .game_port
                .filter(|_| games::supported(&self.manifest))
                .map(|port| GamePort {
                    port,
                    ipv6: self.loopback.has_ipv6(),
                }),
            engine_socket: engine_socket_bind_source(
                self.platform,
                &cfg.engine_flavor,
                &cfg.engine_endpoint,
            ),
            max_workers,
            keepers: keeper::active(&self.manifest, &self.paths, &self.secrets),
        }
    }

    /// Initializes a new Local WorkFort with the port block chosen by preflight.
    pub async fn init(
        &self,
        cfg: LocalConfig,
        user: &LocalUser,
        max_workers: Option<u32>,
    ) -> Result<LocalFortEntry, String> {
        if let Some(existing) = self.paths.load_config()? {
            if existing.initialized {
                return Err(
                    "Local WorkFort is already initialized; start it, or reset it first".into(),
                );
            }
        }
        // A failed earlier attempt may have left a half-initialized Pylon
        // database, which `local-init` would not seed again.
        self.remove_resources().await?;

        let cfg = LocalConfig {
            initialized: false,
            initialized_at: None,
            max_workers,
            app_gateway: false,
            ..cfg
        };
        let cfg = self.with_game_port(cfg)?;
        // Freeze the port block before the issuer is baked into tokens.
        self.paths.save_config(&cfg)?;
        let ports = HostPorts {
            base: cfg.port_base,
        };
        let m = &self.manifest;

        for image in &m.all_images() {
            self.emit("pull", None, "running", format!("Downloading {image}"));
            self.engine
                .pull_image(image)
                .await
                .map_err(|e| self.fail("pull", None, e))?;
        }
        self.emit("pull", None, "done", "Images downloaded");

        if !self
            .engine
            .network_exists(NETWORK)
            .await
            .map_err(|e| e.to_string())?
        {
            self.engine
                .create_network(NETWORK, &labels(&[]))
                .await
                .map_err(|e| self.fail("network", None, e))?;
        }
        self.emit("network", None, "done", format!("Network {NETWORK} ready"));

        for s in SERVICES {
            self.engine
                .create_volume(&data_volume(s), &labels(&[(LABEL_SERVICE, s)]))
                .await
                .map_err(|e| self.fail("volumes", Some(s), e))?;
        }
        self.engine
            .create_volume(&m.tools.volume, &labels(&[(LABEL_SERVICE, "tools")]))
            .await
            .map_err(|e| self.fail("volumes", None, e))?;
        for c in SEED_CONSUMERS.iter().chain(KEEPERS.iter()) {
            self.engine
                .create_volume(&seed_volume(c), &labels(&[(LABEL_SEED, "1")]))
                .await
                .map_err(|e| self.fail("volumes", Some(c), e))?;
        }
        self.emit("volumes", None, "done", "Volumes created");

        // One-shot `pylon local-init`.
        self.emit(
            "local_init",
            Some("pylon"),
            "running",
            "Creating keys and the local user",
        );
        let init = local_init_spec(m, ports, user);
        self.engine
            .create_container(&init)
            .await
            .map_err(|e| self.fail("local_init", Some("pylon"), e))?;
        self.engine
            .start_container(&init.name)
            .await
            .map_err(|e| self.fail("local_init", Some("pylon"), e))?;
        let code = self
            .engine
            .wait_container(&init.name)
            .await
            .map_err(|e| self.fail("local_init", Some("pylon"), e))?;
        if code != 0 {
            let logs = self
                .engine
                .logs(&init.name, LOG_TAIL_ON_ERROR)
                .await
                .unwrap_or_default();
            let _ = self.engine.remove_container(&init.name).await;
            return Err(self.fail(
                "local_init",
                Some("pylon"),
                format!("pylon local-init exited with {code}: {}", logs.trim()),
            ));
        }

        // Keep the app's OIDC client secret and the keepers' Hive keys; nothing
        // else leaves the seed volumes.
        let read = self
            .engine
            .read_file(&init.name, "/seed/scope/seed.json")
            .await;
        let mut keeper_reads = Vec::new();
        for k in KEEPERS {
            let r = self
                .engine
                .read_file(&init.name, &format!("/seed/{k}/seed.json"))
                .await;
            keeper_reads.push((k, r));
        }
        let _ = self.engine.remove_container(&init.name).await;
        let bytes = read.map_err(|e| self.fail("seed", None, e))?;
        let seed = parse_scope_seed(&bytes, &pylon_url(m, ports))
            .map_err(|e| self.fail("seed", None, e))?;
        // Parse everything before storing anything.
        let mut keeper_keys = Vec::new();
        for (k, r) in keeper_reads {
            let bytes = r.map_err(|e| self.fail("seed", None, format!("{k} seed: {e}")))?;
            let key = parse_keeper_seed(&bytes, k).map_err(|e| self.fail("seed", None, e))?;
            keeper_keys.push((k, key));
        }
        self.secrets
            .set(
                &oidc_client_secret_key(LOCAL_FORT_ID),
                &seed.oidc.client_secret,
            )
            .map_err(|e| self.fail("seed", None, e))?;
        for (k, key) in &keeper_keys {
            self.secrets
                .set(&keeper_key_name(k), key)
                .map_err(|e| self.fail("seed", None, e))?;
        }
        self.emit(
            "local_init",
            Some("pylon"),
            "done",
            "Keys and local user created",
        );

        // First start, with seeds.
        let opts = self.service_options(&cfg, true, max_workers);
        for s in SERVICES {
            self.create_and_start(&service_spec(m, s, ports, &opts))
                .await?;
        }
        self.wait_healthy(ports).await?;

        // Restart without the seed mounts so the seed volumes can go.
        let opts = self.service_options(&cfg, false, max_workers);
        for s in SERVICES.iter().filter(|s| **s != "pylon") {
            self.recreate(&service_spec(m, s, ports, &opts)).await?;
        }
        self.wait_healthy(ports).await?;
        self.remove_seed_volumes().await?;
        // A keeper that is switched on starts after Hive; it never fails the setup.
        self.reconcile_keepers().await;

        let fort = LocalFortEntry::new(&pylon_url(m, ports));
        self.paths.write(&self.paths.fort(), &fort)?;
        let cfg = LocalConfig {
            initialized: true,
            initialized_at: Some(jiff::Timestamp::now().to_string()),
            app_gateway: games::supported(m),
            ..cfg
        };
        self.paths.save_config(&cfg)?;
        self.emit("register", None, "done", format!("{} is ready", fort.name));
        self.emit("done", None, "done", "Local WorkFort is running");
        Ok(fort)
    }

    /// `cfg` with a port for games, if the versions support them.
    fn with_game_port(&self, mut cfg: LocalConfig) -> Result<LocalConfig, String> {
        if cfg.game_port.is_none() && games::supported(&self.manifest) {
            let port = games::choose_port(&self.manifest, cfg.port_base, self.loopback.as_ref())
                .map_err(|e| self.fail("games", Some("pylon"), e))?;
            cfg.game_port = Some(port);
        }
        Ok(cfg)
    }

    /// Whether this install still lacks what games need: a port, and Pylon's
    /// key for Combine.
    pub(crate) fn needs_games_setup(&self, cfg: &LocalConfig) -> bool {
        games::supported(&self.manifest) && (cfg.game_port.is_none() || !cfg.app_gateway)
    }

    /// `cfg` with a game port that is saved and usable. Call it before stopping
    /// or removing anything: if another program has the port, this fails and
    /// what runs keeps running. Our own Pylon may have it.
    pub(crate) async fn reserve_game_port(&self, cfg: LocalConfig) -> Result<LocalConfig, String> {
        if !games::supported(&self.manifest) {
            return Ok(cfg);
        }
        let chosen = cfg.game_port.is_none();
        let cfg = self.with_game_port(cfg)?;
        if chosen {
            self.paths.save_config(&cfg)?;
        }
        let Some(port) = cfg.game_port else {
            return Ok(cfg);
        };
        let all = self.containers_by_name().await?;
        let ours = all.get(&container_name("pylon")).is_some_and(|c| {
            c.state == "running" && c.labels.get(LABEL_GAME_PORT) == Some(&port.to_string())
        });
        if !ours {
            self.wait_port_free(port).await?;
        }
        Ok(cfg)
    }

    /// First half of preparing an existing install for games, after
    /// [`Self::reserve_game_port`]. Pylon and Combine are removed (their data
    /// stays) and Combine's seed volume holds Pylon's key. The caller creates
    /// both with `combine_seed`, waits until they are healthy and calls
    /// [`Self::finish_games_setup`]. Until that succeeded, every run starts
    /// over, so an interrupted one only has to be repeated.
    pub(crate) async fn begin_games_setup(&self, cfg: &LocalConfig) -> Result<(), String> {
        let step = "games";
        self.emit(step, Some("pylon"), "running", "Setting up games");
        let ports = HostPorts {
            base: cfg.port_base,
        };
        let m = &self.manifest;
        for name in ["pylon", "combine"] {
            let image = svc(m, name).reference();
            let here = self.engine.image_exists(&image).await;
            if !here.map_err(|e| self.fail("pull", Some(name), e))? {
                self.engine
                    .pull_image(&image)
                    .await
                    .map_err(|e| self.fail("pull", Some(name), e))?;
            }
        }
        let before = self.containers_by_name().await?;
        let running: Vec<&str> = ["pylon", "combine"]
            .into_iter()
            .filter(|n| {
                before
                    .get(&container_name(n))
                    .is_some_and(|c| c.state == "running")
            })
            .collect();
        if let Err(e) = self.start_gateway_init(ports).await {
            // `local-init` didn't run, so Pylon's database is as it was and
            // what ran before can run again.
            let mut msg = e;
            for name in running {
                if let Err(e) = self.engine.start_container(&container_name(name)).await {
                    let e = self.fail(
                        step,
                        Some(name),
                        format!("{name} could not be started again: {e}"),
                    );
                    msg = format!("{msg}; {e}");
                }
            }
            return Err(msg);
        }
        // From here on the old Pylon must not run again: `local-init` upgrades
        // the database as soon as it opens it, even if it fails afterwards.
        self.finish_gateway_init().await?;
        for name in ["combine", "pylon"] {
            ignore_missing(self.engine.remove_container(&container_name(name)).await)
                .map_err(|e| self.fail(step, Some(name), e))?;
        }
        Ok(())
    }

    /// Stops Pylon and Combine and starts `local-init` for an existing install,
    /// with an empty seed volume for Combine.
    async fn start_gateway_init(&self, ports: HostPorts) -> Result<(), String> {
        let step = "games";
        for name in ["combine", "pylon"] {
            ignore_missing(self.engine.stop_container(&container_name(name)).await)
                .map_err(|e| self.fail(step, Some(name), e))?;
        }
        // Left over from an interrupted run. The volume must be empty, and
        // engines keep a volume while a container uses it, also a stopped one.
        ignore_missing(self.engine.remove_container(LOCAL_INIT_CONTAINER).await)
            .map_err(|e| self.fail(step, Some("pylon"), e))?;
        let seeded = self.engine.list_containers(LABEL_SEED, "1").await;
        for c in seeded.map_err(|e| self.fail(step, None, e))? {
            ignore_missing(self.engine.remove_container(&c.name).await)
                .map_err(|e| self.fail(step, None, e))?;
        }
        self.remove_seed_volumes().await?;
        self.engine
            .create_volume(&seed_volume("combine"), &labels(&[(LABEL_SEED, "1")]))
            .await
            .map_err(|e| self.fail(step, Some("combine"), e))?;

        let init = gateway_update_spec(&self.manifest, ports);
        self.engine
            .create_container(&init)
            .await
            .map_err(|e| self.fail(step, Some("pylon"), e))?;
        if let Err(e) = self.engine.start_container(&init.name).await {
            let _ = self.engine.remove_container(&init.name).await;
            return Err(self.fail(step, Some("pylon"), e));
        }
        Ok(())
    }

    /// Waits for `local-init`. Afterwards Combine's seed volume holds Pylon's key.
    async fn finish_gateway_init(&self) -> Result<(), String> {
        let step = "games";
        let ran = self.engine.wait_container(LOCAL_INIT_CONTAINER).await;
        let logs = match ran {
            Ok(0) => String::new(),
            _ => self
                .engine
                .logs(LOCAL_INIT_CONTAINER, LOG_TAIL_ON_ERROR)
                .await
                .unwrap_or_default(),
        };
        let _ = self.engine.remove_container(LOCAL_INIT_CONTAINER).await;
        match ran.map_err(|e| self.fail(step, Some("pylon"), e))? {
            0 => Ok(()),
            code => Err(self.fail(
                step,
                Some("pylon"),
                format!("pylon local-init exited with {code}: {}", logs.trim()),
            )),
        }
    }

    /// Second half: Combine is healthy, so it has the key. Runs it without the
    /// seed, deletes the seed and records that games are ready.
    pub(crate) async fn finish_games_setup(&self, cfg: LocalConfig) -> Result<LocalConfig, String> {
        let ports = HostPorts {
            base: cfg.port_base,
        };
        let opts = self.service_options(&cfg, false, cfg.max_workers);
        self.recreate(&service_spec(&self.manifest, "combine", ports, &opts))
            .await?;
        self.wait_healthy(ports).await?;
        self.remove_seed_volumes().await?;
        let cfg = LocalConfig {
            app_gateway: true,
            ..cfg
        };
        self.paths.save_config(&cfg)?;
        self.emit("games", Some("pylon"), "done", "Games are set up");
        Ok(cfg)
    }

    /// Fails with a clear message if another program has the game port. Engines
    /// free a port a moment after its container stops.
    async fn wait_port_free(&self, port: u16) -> Result<(), String> {
        for _ in 0..GAME_PORT_TRIES {
            if self.loopback.is_free(port) {
                return Ok(());
            }
            tokio::time::sleep(self.health_interval).await;
        }
        Err(self.fail("start", Some("pylon"), games::port_taken(port)))
    }

    async fn create_and_start(&self, spec: &ContainerSpec) -> Result<(), String> {
        let service = spec.labels.get(LABEL_SERVICE).cloned();
        let service = service.as_deref();
        if let Some(port) = games::published_port(spec) {
            self.wait_port_free(port).await?;
        }
        self.emit(
            "start",
            service,
            "running",
            format!("Starting {}", spec.name),
        );
        self.engine
            .create_container(spec)
            .await
            .map_err(|e| self.fail("start", service, e))?;
        self.engine
            .start_container(&spec.name)
            .await
            .map_err(|e| self.fail("start", service, e))?;
        Ok(())
    }

    pub(crate) async fn recreate(&self, spec: &ContainerSpec) -> Result<(), String> {
        let _ = self.engine.stop_container(&spec.name).await;
        ignore_missing(self.engine.remove_container(&spec.name).await)?;
        self.create_and_start(spec).await
    }

    /// Waits until every service answers its health check.
    pub async fn wait_healthy(&self, ports: HostPorts) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + self.health_timeout;
        for name in SERVICES {
            let s = svc(&self.manifest, name);
            let url = format!("{}{}", ports.url(s), s.health_path);
            self.emit(
                "health",
                Some(name),
                "running",
                format!("Waiting for {name}"),
            );
            loop {
                if self.probe.healthy(&url).await {
                    self.emit("health", Some(name), "done", format!("{name} is healthy"));
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    let logs = self
                        .engine
                        .logs(&container_name(name), LOG_TAIL_ON_ERROR)
                        .await
                        .unwrap_or_default();
                    return Err(self.fail(
                        "health",
                        Some(name),
                        format!("{name} did not become healthy: {}", logs.trim()),
                    ));
                }
                tokio::time::sleep(self.health_interval).await;
            }
        }
        Ok(())
    }

    /// Deletes every seed volume (the whole volume) and checks that it is gone.
    pub async fn remove_seed_volumes(&self) -> Result<(), String> {
        let mut names: Vec<String> = SEED_CONSUMERS
            .iter()
            .chain(KEEPERS.iter())
            .map(|c| seed_volume(c))
            .collect();
        for v in self
            .engine
            .list_volumes(LABEL_SEED, "1")
            .await
            .map_err(|e| e.to_string())?
        {
            if !names.contains(&v) {
                names.push(v);
            }
        }
        for v in &names {
            ignore_missing(self.engine.remove_volume(v).await)
                .map_err(|e| self.fail("seed_cleanup", None, e))?;
        }
        for v in &names {
            if self
                .engine
                .volume_exists(v)
                .await
                .map_err(|e| e.to_string())?
            {
                return Err(self.fail(
                    "seed_cleanup",
                    None,
                    format!("seed volume {v} could not be removed"),
                ));
            }
        }
        self.emit("seed_cleanup", None, "done", "Seed volumes removed");
        Ok(())
    }

    /// Starts an initialized Local WorkFort, recreating containers whose image
    /// changed with an app update (volumes stay).
    pub async fn start(&self) -> Result<LocalStatus, String> {
        let cfg = self.require_config()?;
        let max_workers = cfg.max_workers;
        let ports = HostPorts {
            base: cfg.port_base,
        };
        if !self
            .engine
            .network_exists(NETWORK)
            .await
            .map_err(|e| e.to_string())?
        {
            self.engine
                .create_network(NETWORK, &labels(&[]))
                .await
                .map_err(|e| self.fail("network", None, e))?;
        }
        let games_setup = self.needs_games_setup(&cfg);
        let cfg = self.reserve_game_port(cfg).await?;
        if games_setup {
            self.begin_games_setup(&cfg).await?;
        }
        let existing = self.containers_by_name().await?;
        let opts = ServiceOptions {
            combine_seed: games_setup,
            ..self.service_options(&cfg, false, max_workers)
        };
        for name in SERVICES {
            let spec = service_spec(&self.manifest, name, ports, &opts);
            match existing.get(&spec.name) {
                Some(c) if !needs_recreate(c, &spec) => {
                    if c.state != "running" {
                        self.emit("start", Some(name), "running", format!("Starting {name}"));
                        self.engine
                            .start_container(&spec.name)
                            .await
                            .map_err(|e| self.fail("start", Some(name), e))?;
                    }
                }
                Some(_) => {
                    if !self
                        .engine
                        .image_exists(&spec.image)
                        .await
                        .map_err(|e| e.to_string())?
                    {
                        self.engine
                            .pull_image(&spec.image)
                            .await
                            .map_err(|e| self.fail("pull", Some(name), e))?;
                    }
                    self.recreate(&spec).await?;
                }
                None => {
                    if !self
                        .engine
                        .image_exists(&spec.image)
                        .await
                        .map_err(|e| e.to_string())?
                    {
                        self.engine
                            .pull_image(&spec.image)
                            .await
                            .map_err(|e| self.fail("pull", Some(name), e))?;
                    }
                    self.create_and_start(&spec).await?;
                }
            }
        }
        self.wait_healthy(ports).await?;
        if games_setup {
            self.finish_games_setup(cfg).await?;
        }
        // After Hive; a keeper that does not start does not stop the rest.
        self.reconcile_keepers().await;
        self.emit("done", None, "done", "Local WorkFort is running");
        self.status().await
    }

    pub(crate) async fn containers_by_name(
        &self,
    ) -> Result<BTreeMap<String, ContainerSummary>, String> {
        Ok(self
            .engine
            .list_containers(LABEL_LOCAL, "1")
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|c| (c.name.clone(), c))
            .collect())
    }

    /// Stops every Local WorkFort container: agent workers first, then the services.
    pub async fn stop(&self) -> Result<(), String> {
        let all = self.containers_by_name().await?;
        let service_names: Vec<String> = SERVICES.iter().map(|s| container_name(s)).collect();
        let mut order: Vec<&ContainerSummary> = all
            .values()
            .filter(|c| !service_names.contains(&c.name))
            .collect();
        for name in service_names.iter().rev() {
            if let Some(c) = all.get(name) {
                order.push(c);
            }
        }
        for c in order {
            if c.state == "running" || c.state == "restarting" || c.state == "paused" {
                self.emit("stop", None, "running", format!("Stopping {}", c.name));
                ignore_missing(self.engine.stop_container(&c.name).await)
                    .map_err(|e| self.fail("stop", None, e))?;
            }
        }
        self.emit("stop", None, "done", "Local WorkFort stopped");
        Ok(())
    }

    pub async fn status(&self) -> Result<LocalStatus, String> {
        let cfg = self.paths.load_config()?;
        let fort = self.paths.read::<LocalFortEntry>(&self.paths.fort())?;
        let all = self.containers_by_name().await?;
        let ports = cfg.as_ref().map(|c| HostPorts { base: c.port_base });
        let mut services = Vec::new();
        for name in SERVICES {
            let s = svc(&self.manifest, name);
            let cname = container_name(name);
            let state = all
                .get(&cname)
                .map(|c| c.state.clone())
                .unwrap_or_else(|| "missing".into());
            let url = ports.map(|p| p.url(s));
            let healthy = match (&url, state.as_str()) {
                (Some(u), "running") => self.probe.healthy(&format!("{u}{}", s.health_path)).await,
                _ => false,
            };
            services.push(ServiceStatus {
                name: name.into(),
                container: cname,
                state,
                healthy,
                url,
            });
        }
        let mut service_names: Vec<String> = SERVICES.iter().map(|s| container_name(s)).collect();
        let keepers = self.keeper_statuses(&all);
        service_names.extend(keepers.iter().map(|k| k.container.clone()));
        let others = all
            .into_values()
            .filter(|c| !service_names.contains(&c.name))
            .collect();
        Ok(LocalStatus {
            initialized: cfg.as_ref().is_some_and(|c| c.initialized),
            port_base: cfg.as_ref().map(|c| c.port_base),
            pylon_url: ports.map(|p| pylon_url(&self.manifest, p)),
            fort,
            services,
            keepers,
            others,
        })
    }

    /// The last `tail` log lines of a service (`pylon`, …) or another Local
    /// WorkFort container (`workfort-…`).
    pub async fn logs(&self, service: &str, tail: usize) -> Result<String, String> {
        let name = if SERVICES.contains(&service) {
            container_name(service)
        } else {
            let all = self.containers_by_name().await?;
            if !all.contains_key(service) {
                return Err(format!("{service} is not a Local WorkFort container"));
            }
            service.to_string()
        };
        self.engine
            .logs(&name, tail.clamp(1, 10_000))
            .await
            .map_err(|e| e.to_string())
    }

    /// Removes every `dev.workfort.local=1` container and volume, and the network.
    async fn remove_resources(&self) -> Result<(), String> {
        for c in self
            .engine
            .list_containers(LABEL_LOCAL, "1")
            .await
            .map_err(|e| e.to_string())?
        {
            self.emit("reset", None, "running", format!("Removing {}", c.name));
            ignore_missing(self.engine.remove_container(&c.name).await)?;
        }
        for v in self
            .engine
            .list_volumes(LABEL_LOCAL, "1")
            .await
            .map_err(|e| e.to_string())?
        {
            ignore_missing(self.engine.remove_volume(&v).await)?;
        }
        if self
            .engine
            .network_exists(NETWORK)
            .await
            .map_err(|e| e.to_string())?
        {
            ignore_missing(self.engine.remove_network(NETWORK).await)?;
        }
        Ok(())
    }

    /// Deletes the Local WorkFort: containers, volumes, network, local state
    /// and the stored client secret. Needs `confirm`.
    pub async fn reset(&self, confirm: bool) -> Result<(), String> {
        if !confirm {
            return Err(
                "resetting Local WorkFort deletes all of its data; confirm to continue".into(),
            );
        }
        self.remove_resources()
            .await
            .map_err(|e| self.fail("reset", None, e))?;
        self.paths.remove(&self.paths.config())?;
        self.paths.remove(&self.paths.fort())?;
        self.paths.remove(&self.paths.wizard())?;
        self.paths.remove(&self.paths.stack_channel())?;
        self.secrets
            .delete(&oidc_client_secret_key(LOCAL_FORT_ID))
            .map_err(|e| self.fail("reset", None, e))?;
        for k in KEEPERS {
            self.secrets
                .delete(&keeper_key_name(k))
                .map_err(|e| self.fail("reset", None, e))?;
        }
        // App Store apps: their containers and volumes went with the sweep.
        super::apps::forget_all(&self.paths, &self.secrets)
            .map_err(|e| self.fail("reset", None, e))?;
        // The keepers' share folders; links are removed, never followed.
        self.remove_keeper_dirs()
            .await
            .map_err(|e| self.fail("reset", None, e))?;
        self.emit("reset", None, "done", "Local WorkFort was removed");
        Ok(())
    }
}

#[cfg(test)]
#[path = "rehearsal_tests.rs"]
mod rehearsal;

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use crate::local::engine::MountKind;
    use crate::local::manifest;
    use crate::local::secrets::keeper_keys_present;
    use std::sync::Mutex;

    pub struct AlwaysHealthy;

    #[async_trait]
    impl HttpProbe for AlwaysHealthy {
        async fn healthy(&self, _url: &str) -> bool {
            true
        }
    }

    struct NeverHealthy;

    #[async_trait]
    impl HttpProbe for NeverHealthy {
        async fn healthy(&self, _url: &str) -> bool {
            false
        }
    }

    pub fn test_config() -> LocalConfig {
        LocalConfig {
            engine_endpoint: "unix:///var/run/docker.sock".into(),
            engine_flavor: "docker".into(),
            port_base: 16180,
            host_alias: "host.docker.internal".into(),
            initialized: false,
            initialized_at: None,
            max_workers: None,
            game_port: None,
            app_gateway: false,
        }
    }

    pub fn scope_seed_json() -> Vec<u8> {
        serde_json::json!({
            "schema": SEED_SCHEMA,
            "service": "scope",
            "oidc": {
                "issuer": "http://127.0.0.1:16180",
                "jwks_url": "http://pylon:18000/.well-known/jwks.json",
                "audience": "workfort-local",
                "client_id": "workfort-app",
                "client_secret": "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I"
            },
            "human": {"sub": "u", "username": "kaz", "display_name": "Kaz", "role": "super_admin"}
        })
        .to_string()
        .into_bytes()
    }

    pub const AUTH_KEEPER_KEY: &str =
        "hvk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    pub const LOGIN_KEEPER_KEY: &str =
        "hvk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    pub fn keeper_seed_json(keeper: &str, key: &str) -> Vec<u8> {
        serde_json::json!({
            "schema": SEED_SCHEMA,
            "service": keeper,
            "generated_at": "2026-12-14T00:00:00Z",
            "identities": [],
            "peers": {"hive": {"base_url": "http://hive:17000", "key": key}}
        })
        .to_string()
        .into_bytes()
    }

    pub struct Harness {
        pub engine: Arc<MockEngine>,
        pub orch: Orchestrator,
        pub events: Arc<Mutex<Vec<BootProgress>>>,
        pub _dir: tempfile::TempDir,
    }

    pub fn harness(probe: Arc<dyn HttpProbe>) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(MockEngine::new());
        engine.with(|s| {
            s.files.insert(
                (LOCAL_INIT_CONTAINER.into(), "/seed/scope/seed.json".into()),
                scope_seed_json(),
            );
            for (k, key) in [
                ("auth-keeper", AUTH_KEEPER_KEY),
                ("login-keeper", LOGIN_KEEPER_KEY),
            ] {
                s.files.insert(
                    (LOCAL_INIT_CONTAINER.into(), format!("/seed/{k}/seed.json")),
                    keeper_seed_json(k, key),
                );
            }
        });
        let events: Arc<Mutex<Vec<BootProgress>>> = Arc::default();
        let ev = events.clone();
        let paths = LocalPaths::new(dir.path());
        let orch = Orchestrator {
            engine: engine.clone(),
            manifest: manifest::embedded().clone(),
            secrets: Arc::new(SecretStore::file_only(&paths.secrets_dir())),
            paths,
            probe,
            loopback: Arc::new(games::tests::FakeLoopback::default()),
            progress: Arc::new(move |p| ev.lock().unwrap().push(p)),
            platform: Platform::Linux,
            health_timeout: Duration::from_millis(50),
            health_interval: Duration::from_millis(5),
        };
        Harness {
            engine,
            orch,
            events,
            _dir: dir,
        }
    }

    fn user() -> LocalUser {
        LocalUser {
            user_name: "kaz".into(),
            display_name: Some("Kaz W".into()),
        }
    }

    fn flag_values(cmd: &[String], flag: &str) -> Vec<String> {
        cmd.windows(2)
            .filter(|w| w[0] == flag)
            .map(|w| w[1].clone())
            .collect()
    }

    #[test]
    fn local_init_command_owners_and_urls() {
        let m = manifest::embedded();
        let spec = local_init_spec(m, HostPorts { base: 16180 }, &user());
        assert_eq!(spec.image, "ghcr.io/work-fort/pylon:v0.40.0");
        assert_eq!(spec.user.as_deref(), Some("0:0"));
        assert_eq!(spec.cmd[0], "local-init");
        let one = |f: &str| flag_values(&spec.cmd, f)[0].clone();
        assert_eq!(one("--seed-out"), "/seed/");
        assert_eq!(one("--db"), "/data/pylon.db");
        assert_eq!(one("--issuer"), "http://127.0.0.1:16180");
        assert_eq!(
            one("--jwks-url"),
            "http://pylon:18000/.well-known/jwks.json"
        );
        assert_eq!(one("--user-name"), "kaz");
        assert_eq!(one("--user-display-name"), "Kaz W");
        assert_eq!(one("--services"), "sharkfin,hive,flow,combine");
        let owners = flag_values(&spec.cmd, "--owner");
        for o in [
            "pylon=10001:10001",
            "scope=0:0",
            "sharkfin=0:0",
            "hive=0:0",
            "flow=0:0",
            "combine=0:0",
        ] {
            assert!(owners.contains(&o.to_string()), "missing owner {o}");
        }
        assert_eq!(
            flag_values(&spec.cmd, "--service-url"),
            vec![
                "sharkfin=http://127.0.0.1:16181",
                "hive=http://127.0.0.1:16182",
                "flow=http://127.0.0.1:16183",
                "combine=http://127.0.0.1:16184",
            ]
        );
        assert_eq!(
            flag_values(&spec.cmd, "--probe-url"),
            vec![
                "sharkfin=http://sharkfin:16000",
                "hive=http://hive:17000",
                "flow=http://flow:17200",
                "combine=http://combine:23232",
            ]
        );
        assert_eq!(
            flag_values(&spec.cmd, "--peer-url"),
            vec![
                "sharkfin=http://sharkfin:16000/api",
                "hive=http://hive:17000",
                "flow=http://flow:17200",
                "combine=http://combine:23232/api",
            ]
        );
        let scopes = flag_values(&spec.cmd, "--worker-scopes");
        assert!(scopes.contains(&"sharkfin=agent-build".to_string()));
        assert!(scopes.contains(
            &"combine=repo:read,repo:write,pr:read,pr:write,issue:read,issue:write".to_string()
        ));
        // Pylon's data plus one seed volume per consumer.
        assert!(spec
            .mounts
            .contains(&MountSpec::volume("workfort-pylon-data", "/data", false)));
        for c in SEED_CONSUMERS {
            assert!(spec.mounts.contains(&MountSpec::volume(
                format!("workfort-seed-{c}"),
                format!("/seed/{c}"),
                false
            )));
        }
        assert_eq!(spec.labels.get(LABEL_LOCAL).map(String::as_str), Some("1"));
    }

    #[test]
    fn service_wiring_env_volumes_and_loopback_ports() {
        let m = manifest::embedded();
        let ports = HostPorts { base: 16200 };
        let opts = ServiceOptions {
            with_seed: true,
            combine_seed: false,
            game_port: None,
            engine_socket: Some("/var/run/docker.sock".into()),
            max_workers: Some(2),
            keepers: Vec::new(),
        };
        for name in SERVICES {
            let s = service_spec(m, name, ports, &opts);
            assert_eq!(s.name, format!("workfort-{name}"));
            assert_eq!(s.labels.get(LABEL_LOCAL).map(String::as_str), Some("1"));
            assert!(!s.ports.is_empty());
            assert!(s.ports.iter().all(|p| p.host_ip == "127.0.0.1"));
            assert_eq!(
                s.network,
                NetworkAttach::Named {
                    name: "workfort-local".into(),
                    aliases: vec![name.to_string()]
                }
            );
            // No tmpfs or other mounts on /tmp.
            assert!(s.mounts.iter().all(|mnt| mnt.target != "/tmp"));
            let seed = s.mounts.iter().find(|mnt| mnt.target == "/seed");
            if name == "pylon" {
                assert!(seed.is_none());
            } else {
                let seed = seed.unwrap();
                assert!(seed.read_only);
                assert_eq!(seed.source, format!("workfort-seed-{name}"));
            }
        }

        let pylon = service_spec(m, "pylon", ports, &opts);
        assert_eq!(
            pylon.cmd,
            vec![
                "daemon",
                "--local-auth",
                "--db",
                "/data/pylon.db",
                "--bind",
                "0.0.0.0"
            ]
        );
        assert_eq!(pylon.ports[0].host_port, 16200);
        assert_eq!(pylon.ports[0].container_port, 18000);

        let sf = service_spec(m, "sharkfin", ports, &opts);
        assert_eq!(sf.env_value("SHARKFIN_LOCAL_MODE"), Some("true"));
        assert_eq!(sf.env_value("SHARKFIN_DAEMON"), Some("0.0.0.0:16000"));
        assert_eq!(sf.env_value("XDG_STATE_HOME"), Some("/data"));
        assert_eq!(sf.env_value("SHARKFIN_MEDIA_MAX_UPLOAD"), Some("500MiB"));
        assert!(sf
            .mounts
            .contains(&MountSpec::volume("workfort-sharkfin-data", "/data", false)));

        let hive = service_spec(m, "hive", ports, &opts);
        assert_eq!(hive.env_value("HIVE_LOCAL_MODE"), Some("true"));
        assert_eq!(hive.env_value("HIVE_BIND"), Some("0.0.0.0"));
        assert_eq!(hive.env_value("HIVE_DB"), Some("/data/hive.db"));

        let flow = service_spec(m, "flow", ports, &opts);
        assert_eq!(flow.env_value("FLOW_WORKER_RUNTIME"), Some("local"));
        assert_eq!(flow.env_value("FLOW_BIND"), Some("0.0.0.0"));
        assert_eq!(flow.env_value("XDG_STATE_HOME"), Some("/data"));
        assert_eq!(
            flow.env_value("FLOW_LOCAL_WORKER_IMAGE"),
            Some("ghcr.io/work-fort/adjutant:v0.117.2")
        );
        assert_eq!(
            flow.env_value("FLOW_LOCAL_NATIVE_WORKER_IMAGE"),
            Some("ghcr.io/work-fort/adjutant:v0.117.2")
        );
        assert_eq!(flow.env_value("FLOW_LOCAL_MAX_WORKERS"), Some("2"));
        let data: Vec<_> = flow
            .mounts
            .iter()
            .filter(|mnt| mnt.source == "workfort-flow-data")
            .collect();
        assert_eq!(data.len(), 1, "Flow's data volume is mounted once");
        assert_eq!(data[0].target, "/data");
        let sock = flow
            .mounts
            .iter()
            .find(|mnt| mnt.target == FLOW_ENGINE_SOCKET)
            .unwrap();
        assert_eq!(sock.kind, MountKind::Bind);
        assert_eq!(sock.source, "/var/run/docker.sock");

        let combine = service_spec(m, "combine", ports, &opts);
        assert_eq!(combine.cmd, vec!["serve", "--local-mode"]);
        assert_eq!(
            combine.env_value("COMBINE_HTTP_PUBLIC_URL"),
            Some("http://127.0.0.1:16204")
        );
        assert_eq!(
            combine.env_value("COMBINE_HTTP_INTERNAL_URLS"),
            Some("http://combine:23232")
        );
        assert!(combine.mounts.contains(&MountSpec::volume(
            "workfort-combine-data",
            "/combine-data",
            false
        )));
        let ssh = combine
            .ports
            .iter()
            .find(|p| p.container_port == 23231)
            .unwrap();
        assert_eq!(ssh.host_port, 16205);

        let no_seed = service_spec(
            m,
            "hive",
            ports,
            &ServiceOptions {
                with_seed: false,
                ..opts
            },
        );
        assert!(no_seed.mounts.iter().all(|mnt| mnt.target != "/seed"));
    }

    #[test]
    fn scope_seed_parsing() {
        let s = parse_scope_seed(&scope_seed_json(), "http://127.0.0.1:16180").unwrap();
        assert_eq!(s.oidc.client_id.as_deref(), Some("workfort-app"));
        assert!(!format!("{s:?}").contains("c2VjcmV0"));
        assert!(parse_scope_seed(&scope_seed_json(), "http://127.0.0.1:16200").is_err());
        let mut v: serde_json::Value = serde_json::from_slice(&scope_seed_json()).unwrap();
        v["schema"] = "workfort.local-seed/v2".into();
        assert!(parse_scope_seed(v.to_string().as_bytes(), "http://127.0.0.1:16180").is_err());
        let mut v: serde_json::Value = serde_json::from_slice(&scope_seed_json()).unwrap();
        v["service"] = "flow".into();
        assert!(parse_scope_seed(v.to_string().as_bytes(), "http://127.0.0.1:16180").is_err());
    }

    #[tokio::test]
    async fn init_extracts_the_secret_starts_services_and_removes_seed_volumes() {
        let h = harness(Arc::new(AlwaysHealthy));
        let fort = h.orch.init(test_config(), &user(), Some(2)).await.unwrap();
        assert_eq!(fort.name, "Local WorkFort");
        assert_eq!(fort.pylon, "http://127.0.0.1:16180");

        // Client secret saved; init container gone.
        assert_eq!(
            h.orch
                .secrets
                .get(&oidc_client_secret_key("local"))
                .unwrap()
                .as_deref(),
            Some("c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I")
        );
        h.engine.with(|s| {
            assert!(!s.containers.contains_key(LOCAL_INIT_CONTAINER));
            // Every seed volume is deleted; the data volumes stay.
            for c in SEED_CONSUMERS {
                assert!(!s.volumes.contains_key(&seed_volume(c)));
            }
            for svc in SERVICES {
                assert!(s.volumes.contains_key(&data_volume(svc)));
                let c = &s.containers[&container_name(svc)];
                assert!(c.running);
                // The running containers no longer mount a seed.
                assert!(c
                    .spec
                    .as_ref()
                    .unwrap()
                    .mounts
                    .iter()
                    .all(|m| m.target != "/seed"));
            }
            assert!(s.volumes.contains_key("workfort-tools"));
            assert!(s.networks.contains_key("workfort-local"));
            assert_eq!(s.networks["workfort-local"].get(LABEL_LOCAL).unwrap(), "1");
        });
        // The first start had the seeds.
        let first_hive = h.engine.with(|s| {
            s.created
                .iter()
                .find(|c| c.name == "workfort-hive")
                .cloned()
                .unwrap()
        });
        assert!(first_hive.mounts.iter().any(|m| m.target == "/seed"));

        let cfg = h.orch.paths.load_config().unwrap().unwrap();
        assert!(cfg.initialized);
        assert_eq!(cfg.port_base, 16180);
        let events = h.events.lock().unwrap().clone();
        assert!(events
            .iter()
            .any(|e| e.step == "seed_cleanup" && e.status == "done"));
        assert_eq!(events.last().unwrap().step, "done");
        // No event carries the secret.
        assert!(events
            .iter()
            .all(|e| !e.message.contains("c2VjcmV0LXNlY3JldC")));
        drop(events);

        // A second init is refused.
        assert!(h.orch.init(test_config(), &user(), None).await.is_err());
    }

    #[tokio::test]
    async fn init_fails_when_seed_volumes_cannot_be_removed() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.engine.with(|s| {
            s.sticky_volumes.insert(seed_volume("flow"));
        });
        let err = h.orch.init(test_config(), &user(), None).await.unwrap_err();
        assert!(err.contains("workfort-seed-flow"));
        assert!(!h.orch.paths.load_config().unwrap().unwrap().initialized);
    }

    #[tokio::test]
    async fn init_reports_a_failed_local_init_and_unhealthy_services() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.engine.with(|s| {
            s.exit_codes.insert(LOCAL_INIT_CONTAINER.into(), 1);
            s.logs.insert(
                LOCAL_INIT_CONTAINER.into(),
                vec!["--issuer must be http".into()],
            );
        });
        let err = h.orch.init(test_config(), &user(), None).await.unwrap_err();
        assert!(err.contains("exited with 1"));
        assert!(err.contains("--issuer must be http"));

        let h = harness(Arc::new(NeverHealthy));
        let err = h.orch.init(test_config(), &user(), None).await.unwrap_err();
        assert!(err.contains("pylon did not become healthy"));
        assert!(h
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.status == "error" && e.step == "health"));
    }

    #[tokio::test]
    async fn init_retry_cleans_up_a_failed_attempt() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.engine.with(|s| {
            s.sticky_volumes.insert(seed_volume("flow"));
        });
        assert!(h.orch.init(test_config(), &user(), None).await.is_err());
        h.engine.with(|s| {
            s.sticky_volumes.clear();
        });
        h.orch.init(test_config(), &user(), None).await.unwrap();
    }

    #[tokio::test]
    async fn stop_start_status_and_logs() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        // A Flow worker carries the label too.
        let mut worker = ContainerSpec::new("workfort-adjutant-wi_1", "acp");
        worker.labels = labels(&[("dev.workfort.wi", "wi_1")]);
        h.engine.create_container(&worker).await.unwrap();
        h.engine.start_container(&worker.name).await.unwrap();

        h.orch.stop().await.unwrap();
        let st = h.orch.status().await.unwrap();
        assert!(st
            .services
            .iter()
            .all(|s| s.state == "exited" && !s.healthy));
        assert_eq!(st.others.len(), 1);
        assert_eq!(st.others[0].state, "exited");
        // Workers stop before the services.
        let calls = h.engine.calls();
        let w = calls
            .iter()
            .position(|c| c == "stop workfort-adjutant-wi_1")
            .unwrap();
        let p = calls
            .iter()
            .position(|c| c == "stop workfort-pylon")
            .unwrap();
        assert!(w < p);

        let st = h.orch.start().await.unwrap();
        assert!(st.initialized);
        assert!(st
            .services
            .iter()
            .all(|s| s.state == "running" && s.healthy));
        assert_eq!(st.pylon_url.as_deref(), Some("http://127.0.0.1:16180"));

        h.engine.with(|s| {
            s.logs.insert(
                "workfort-hive".into(),
                vec!["a".into(), "b".into(), "c".into()],
            )
        });
        assert_eq!(h.orch.logs("hive", 2).await.unwrap(), "b\nc");
        assert!(h.orch.logs("workfort-adjutant-wi_1", 5).await.is_ok());
        assert!(h.orch.logs("someone-elses-container", 5).await.is_err());
    }

    #[tokio::test]
    async fn start_recreates_containers_whose_image_changed() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        let mut m = h.orch.manifest.clone();
        m.services
            .iter_mut()
            .find(|s| s.name == "hive")
            .unwrap()
            .image = "ghcr.io/work-fort/hive:v0.38.0".into();
        let orch = Orchestrator {
            manifest: m,
            ..h.orch
        };
        orch.start().await.unwrap();
        let calls = h.engine.calls();
        assert!(calls.contains(&"pull ghcr.io/work-fort/hive:v0.38.0".to_string()));
        assert_eq!(
            h.engine.created("workfort-hive").image,
            "ghcr.io/work-fort/hive:v0.38.0"
        );
    }

    /// A harness with versions that open games, and its loopback.
    pub fn games_harness() -> (Harness, Arc<games::tests::FakeLoopback>) {
        let mut h = harness(Arc::new(AlwaysHealthy));
        let net = Arc::new(games::tests::FakeLoopback::default());
        h.orch.loopback = net.clone();
        h.orch.manifest = games::tests::manifest_with("v0.39.0", "v0.54.0");
        (h, net)
    }

    /// An install from before games, then the app update that brings them.
    pub async fn updated_to_games() -> (Harness, Arc<games::tests::FakeLoopback>) {
        let (mut h, net) = games_harness();
        let new = std::mem::replace(
            &mut h.orch.manifest,
            games::tests::manifest_with("v0.21.0", "v0.33.1"),
        );
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.orch.manifest = new;
        (h, net)
    }

    pub fn ready_for_games(h: &Harness) -> bool {
        let cfg = h.orch.paths.load_config().unwrap();
        games::ready_port(&h.orch.manifest, cfg.as_ref()) == Some(16189)
    }

    /// The update gave Combine the key once and left nothing behind.
    pub fn assert_games_set_up(h: &Harness, since: usize) {
        assert!(ready_for_games(h));
        let calls = h.engine.calls()[since..].to_vec();
        let pos = |c: &str| {
            calls
                .iter()
                .position(|x| x == c)
                .unwrap_or_else(|| panic!("no {c}"))
        };
        let init = pos("start workfort-pylon-init");
        // Both are down while the key is made, and only Combine gets a seed.
        assert!(pos("stop workfort-pylon") < init && pos("stop workfort-combine") < init);
        assert!(init < pos("create workfort-pylon") && init < pos("create workfort-combine"));
        let seeded: Vec<ContainerSpec> = h.engine.with(|s| {
            let run = s
                .created
                .iter()
                .rposition(|c| c.name == LOCAL_INIT_CONTAINER)
                .unwrap();
            s.created[run..].to_vec()
        });
        let init = &seeded[0];
        assert!(init.cmd.contains(&"--app-gateway".to_string()));
        assert_eq!(
            init.mounts,
            vec![
                MountSpec::volume("workfort-pylon-data", "/data", false),
                MountSpec::volume("workfort-seed-combine", "/seed/combine", false),
            ]
        );
        let with_seed: Vec<&str> = seeded[1..]
            .iter()
            .filter(|c| {
                c.mounts
                    .iter()
                    .any(|m| m.source.starts_with("workfort-seed-"))
            })
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(with_seed, vec!["workfort-combine"]);
        let combine = h.engine.created("workfort-combine");
        assert!(combine.mounts.iter().all(|m| m.target != "/seed"));
        h.engine.with(|s| {
            assert!(!s.volumes.keys().any(|v| v.starts_with("workfort-seed-")));
            for data in ["workfort-pylon-data", "workfort-combine-data"] {
                assert!(s.volumes.contains_key(data), "{data} was lost");
            }
        });
    }

    #[test]
    fn games_are_published_on_both_loopback_addresses_only() {
        let m = games::tests::manifest_with("v0.39.0", "v0.54.0");
        let mut opts = ServiceOptions {
            with_seed: false,
            combine_seed: false,
            game_port: Some(GamePort {
                port: 16189,
                ipv6: true,
            }),
            engine_socket: None,
            max_workers: None,
            keepers: Vec::new(),
        };
        let ports = HostPorts { base: 16180 };
        let pylon = service_spec(&m, "pylon", ports, &opts);
        let published: Vec<(&str, u16, u16)> = pylon
            .ports
            .iter()
            .map(|p| (p.host_ip.as_str(), p.host_port, p.container_port))
            .collect();
        assert_eq!(
            published,
            vec![
                ("127.0.0.1", 16180, 18000),
                ("127.0.0.1", 16189, 17000),
                ("::1", 16189, 17000),
            ]
        );
        assert_eq!(flag_values(&pylon.cmd, "--local-app-port"), vec!["17000"]);
        assert_eq!(
            flag_values(&pylon.cmd, "--local-app-public-port"),
            vec!["16189"]
        );
        // Sign-in and the API stay on 127.0.0.1.
        assert_eq!(pylon_url(&m, ports), "http://127.0.0.1:16180");
        for name in SERVICES.iter().filter(|s| **s != "pylon") {
            let s = service_spec(&m, name, ports, &opts);
            assert!(s.ports.iter().all(|p| p.host_ip == "127.0.0.1"), "{name}");
        }
        // Without ::1 on this computer, only IPv4.
        opts.game_port = Some(GamePort {
            port: 16189,
            ipv6: false,
        });
        let pylon = service_spec(&m, "pylon", ports, &opts);
        assert!(pylon.ports.iter().all(|p| p.host_ip == "127.0.0.1"));
    }

    #[tokio::test]
    async fn a_new_install_is_ready_for_games() {
        let (h, _) = games_harness();
        h.orch.init(test_config(), &user(), None).await.unwrap();
        assert!(ready_for_games(&h));
        let init = h.engine.created(LOCAL_INIT_CONTAINER);
        assert!(init.cmd.contains(&"--app-gateway".to_string()));
        // A later start has nothing left to do.
        let calls = h.engine.calls().len();
        h.orch.start().await.unwrap();
        assert!(!h.engine.calls()[calls..]
            .iter()
            .any(|c| c.starts_with("create ")));
    }

    #[tokio::test]
    async fn versions_without_games_get_neither_flag_nor_port() {
        for (pylon, combine) in [("v0.38.0", "v0.72.1"), ("v0.39.0", "v0.53.0")] {
            let mut h = harness(Arc::new(AlwaysHealthy));
            h.orch.manifest = games::tests::manifest_with(pylon, combine);
            h.orch.init(test_config(), &user(), None).await.unwrap();
            let init = h.engine.created(LOCAL_INIT_CONTAINER);
            assert!(!init.cmd.contains(&"--app-gateway".to_string()));
            let pylon = h.engine.created("workfort-pylon");
            assert_eq!(pylon.ports.len(), 1);
            assert!(!pylon.cmd.contains(&"--local-app-port".to_string()));
            assert_eq!(h.orch.paths.load_config().unwrap().unwrap().game_port, None);
        }
        // This release's own versions open games.
        assert!(games::supported(manifest::embedded()));
    }

    #[tokio::test]
    async fn start_prepares_an_existing_install_for_games_once() {
        let (h, _) = updated_to_games().await;
        assert!(!ready_for_games(&h));
        let calls = h.engine.calls().len();
        h.orch.start().await.unwrap();
        assert_games_set_up(&h, calls);
        let calls = h.engine.calls().len();
        h.orch.start().await.unwrap();
        assert!(!h.engine.calls()[calls..]
            .iter()
            .any(|c| c.starts_with("create ") || c.starts_with("stop ")));
    }

    #[tokio::test]
    async fn an_interrupted_games_setup_is_repaired_by_starting_again() {
        // Interrupted by local-init itself.
        let (h, _) = updated_to_games().await;
        h.engine
            .with(|s| s.exit_codes.insert(LOCAL_INIT_CONTAINER.into(), 1));
        let err = h.orch.start().await.unwrap_err();
        assert!(err.contains("local-init exited with 1"), "{err}");
        assert!(!ready_for_games(&h));
        // It may have upgraded the database, so the old Pylon stays off.
        h.engine.with(|s| {
            assert!(!s.containers["workfort-pylon"].running);
            s.exit_codes.clear();
        });
        let calls = h.engine.calls().len();
        h.orch.start().await.unwrap();
        assert!(ready_for_games(&h));
        assert!(h.engine.calls()[calls..].contains(&"start workfort-pylon-init".to_string()));

        // Interrupted after Combine started with the seed.
        let (mut h, _) = updated_to_games().await;
        h.orch.probe = Arc::new(NeverHealthy);
        h.orch.start().await.unwrap_err();
        assert!(!ready_for_games(&h));
        // The stopped container keeps the volume from being removed.
        h.orch.stop().await.unwrap();
        let err = h.engine.remove_volume("workfort-seed-combine").await;
        assert!(matches!(err, Err(EngineError::Conflict(_))), "{err:?}");
        h.orch.probe = Arc::new(AlwaysHealthy);
        let calls = h.engine.calls().len();
        h.orch.start().await.unwrap();
        assert_games_set_up(&h, calls);
    }

    #[tokio::test]
    async fn what_ran_before_runs_again_when_local_init_never_started() {
        let (h, _) = updated_to_games().await;
        let fail = |name: &str| {
            h.engine
                .with(|s| s.start_failures.insert(name.into(), format!("no {name}")))
        };
        fail(LOCAL_INIT_CONTAINER);
        let err = h.orch.start().await.unwrap_err();
        assert_eq!(err, "no workfort-pylon-init");
        h.engine.with(|s| {
            for (name, version) in [
                ("workfort-pylon", "v0.21.0"),
                ("workfort-combine", "v0.33.1"),
            ] {
                let c = &s.containers[name];
                assert!(c.running && c.spec.as_ref().unwrap().image.ends_with(version));
            }
        });
        // A failed restart is reported too.
        fail("workfort-pylon");
        let err = h.orch.start().await.unwrap_err();
        assert!(err.contains("no workfort-pylon-init"), "{err}");
        assert!(
            err.contains("pylon could not be started again: no workfort-pylon"),
            "{err}"
        );
        h.engine.with(|s| s.start_failures.clear());
        h.orch.start().await.unwrap();
        assert!(ready_for_games(&h));
    }

    #[tokio::test]
    async fn a_taken_game_port_leaves_the_running_stack_alone() {
        // In use by our own Pylon: nothing to report.
        let (h, net) = updated_to_games().await;
        h.orch.start().await.unwrap();
        net.taken.lock().unwrap().push(16189);
        h.orch.start().await.unwrap();

        // An install that saved its port, but whose Pylon doesn't have it yet.
        let (h, net) = updated_to_games().await;
        let mut cfg = h.orch.require_config().unwrap();
        cfg.game_port = Some(16189);
        h.orch.paths.save_config(&cfg).unwrap();
        net.taken.lock().unwrap().push(16189);
        let calls = h.engine.calls().len();
        let err = h.orch.start().await.unwrap_err();
        assert!(err.contains("Port 16189"), "{err}");
        let calls = h.engine.calls()[calls..].to_vec();
        assert!(
            !calls
                .iter()
                .any(|c| c.starts_with("stop ") || c.starts_with("remove ")),
            "{calls:?}"
        );
        assert!(h.engine.with(|s| s.containers.values().all(|c| c.running)));
    }

    #[tokio::test]
    async fn a_taken_game_port_is_named_and_never_replaced() {
        let (h, net) = games_harness();
        h.orch.init(test_config(), &user(), None).await.unwrap();
        h.orch.stop().await.unwrap();
        net.taken.lock().unwrap().push(16189);
        let err = h.orch.start().await.unwrap_err();
        assert!(err.contains("Port 16189") && err.contains("games"), "{err}");
        // Game addresses contain the port, so it stays.
        net.taken.lock().unwrap().clear();
        h.orch.start().await.unwrap();
        assert!(ready_for_games(&h));
    }

    #[tokio::test]
    async fn start_needs_init() {
        let h = harness(Arc::new(AlwaysHealthy));
        assert!(h.orch.start().await.is_err());
    }

    #[tokio::test]
    async fn reset_needs_confirmation_and_only_touches_labelled_resources() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        // Someone else's container and volume.
        h.engine
            .create_container(&ContainerSpec::new("postgres", "postgres"))
            .await
            .unwrap();
        h.engine
            .create_volume("pgdata", &BTreeMap::new())
            .await
            .unwrap();
        h.orch
            .paths
            .wizard_set(&serde_json::json!({"step": 3}))
            .unwrap();

        assert!(h.orch.reset(false).await.is_err());
        assert!(h.orch.paths.load_config().unwrap().is_some());

        h.orch.reset(true).await.unwrap();
        h.engine.with(|s| {
            assert_eq!(s.containers.keys().collect::<Vec<_>>(), vec!["postgres"]);
            assert_eq!(s.volumes.keys().collect::<Vec<_>>(), vec!["pgdata"]);
            assert!(s.networks.is_empty());
        });
        assert!(h.orch.paths.load_config().unwrap().is_none());
        assert!(h.orch.paths.wizard_get().unwrap().is_none());
        assert_eq!(
            h.orch
                .secrets
                .get(&oidc_client_secret_key("local"))
                .unwrap(),
            None
        );
    }

    #[test]
    fn local_init_creates_both_keepers_keys() {
        let m = manifest::embedded();
        let spec = local_init_spec(m, HostPorts { base: 16180 }, &user());
        assert!(spec.cmd.contains(&"--auth-keeper".to_string()));
        assert!(spec.cmd.contains(&"--login-keeper".to_string()));
        let owners = flag_values(&spec.cmd, "--owner");
        assert!(owners.contains(&"auth-keeper=0:0".to_string()));
        assert!(owners.contains(&"login-keeper=0:0".to_string()));
        for k in KEEPERS {
            assert!(spec.mounts.contains(&MountSpec::volume(
                format!("workfort-seed-{k}"),
                format!("/seed/{k}"),
                false
            )));
        }
        // They are not services: no `--services`, URL or probe entry.
        assert_eq!(
            flag_values(&spec.cmd, "--services"),
            vec!["sharkfin,hive,flow,combine"]
        );
        assert!(!SERVICES.iter().any(|s| KEEPERS.contains(s)));
    }

    #[test]
    fn keeper_seed_parsing_is_strict_and_never_shows_the_key() {
        let ok = keeper_seed_json("auth-keeper", AUTH_KEEPER_KEY);
        assert_eq!(
            parse_keeper_seed(&ok, "auth-keeper").unwrap(),
            AUTH_KEEPER_KEY
        );
        // Another keeper's seed.
        let e = parse_keeper_seed(&ok, "login-keeper").unwrap_err();
        assert!(!e.contains(AUTH_KEEPER_KEY));
        for peers in [
            serde_json::json!({}),
            serde_json::json!({"hive": {}}),
            serde_json::json!({"hive": {"key": ""}}),
            serde_json::json!({"hive": {"key": "  "}}),
            serde_json::json!({"hive": {"key": null}}),
        ] {
            let mut v: serde_json::Value = serde_json::from_slice(&ok).unwrap();
            v["peers"] = peers;
            let e = parse_keeper_seed(v.to_string().as_bytes(), "auth-keeper").unwrap_err();
            assert!(e.contains("peers.hive.key"), "{e}");
        }
        let mut v: serde_json::Value = serde_json::from_slice(&ok).unwrap();
        v["schema"] = "other".into();
        assert!(parse_keeper_seed(v.to_string().as_bytes(), "auth-keeper").is_err());
        assert!(parse_keeper_seed(b"not json", "auth-keeper").is_err());
        let seed: KeeperSeed = serde_json::from_slice(&ok).unwrap();
        assert!(!format!("{seed:?}").contains(AUTH_KEEPER_KEY));
    }

    #[tokio::test]
    async fn init_stores_both_keeper_keys_and_removes_their_volumes() {
        let h = harness(Arc::new(AlwaysHealthy));
        assert!(!keeper_keys_present(&h.orch.secrets).unwrap());
        h.engine.with(|s| s.created.clear());
        h.orch.init(test_config(), &user(), None).await.unwrap();
        let get = |k: &str| h.orch.secrets.get(&keeper_key_name(k)).unwrap();
        assert_eq!(get("auth-keeper").as_deref(), Some(AUTH_KEEPER_KEY));
        assert_eq!(get("login-keeper").as_deref(), Some(LOGIN_KEEPER_KEY));
        assert!(keeper_keys_present(&h.orch.secrets).unwrap());
        h.engine.with(|s| {
            for k in KEEPERS {
                assert!(!s.volumes.contains_key(&seed_volume(k)));
            }
        });
        let events = h.events.lock().unwrap().clone();
        assert!(
            events
                .iter()
                .all(|e| !e.message.contains(AUTH_KEEPER_KEY)
                    && !e.message.contains(LOGIN_KEEPER_KEY))
        );
        // Reset deletes them.
        h.orch.reset(true).await.unwrap();
        assert_eq!(get("auth-keeper"), None);
        assert_eq!(get("login-keeper"), None);
        assert!(!keeper_keys_present(&h.orch.secrets).unwrap());
    }

    #[tokio::test]
    async fn init_creates_the_keeper_seed_volumes() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.engine.with(|s| {
            s.sticky_volumes.insert(seed_volume("login-keeper"));
        });
        let err = h.orch.init(test_config(), &user(), None).await.unwrap_err();
        assert!(err.contains("workfort-seed-login-keeper"));
        h.engine.with(|s| {
            // The sticky one is still there: it was created.
            assert!(s.volumes.contains_key(&seed_volume("login-keeper")));
        });
    }

    #[tokio::test]
    async fn a_missing_or_empty_keeper_key_fails_setup_without_showing_any_key() {
        for bad in [None, Some(serde_json::json!({"hive": {"key": ""}}))] {
            let h = harness(Arc::new(AlwaysHealthy));
            h.engine.with(|s| {
                let path = (
                    LOCAL_INIT_CONTAINER.to_string(),
                    "/seed/login-keeper/seed.json".to_string(),
                );
                match &bad {
                    None => {
                        s.files.remove(&path);
                    }
                    Some(peers) => {
                        let mut v: serde_json::Value =
                            serde_json::from_slice(&keeper_seed_json("login-keeper", "x")).unwrap();
                        v["peers"] = peers.clone();
                        s.files.insert(path, v.to_string().into_bytes());
                    }
                }
            });
            let err = h.orch.init(test_config(), &user(), None).await.unwrap_err();
            assert!(err.contains("login-keeper"), "{err}");
            assert!(!err.contains(AUTH_KEEPER_KEY));
            // Nothing half stored, setup not marked done, init container gone.
            assert!(!keeper_keys_present(&h.orch.secrets).unwrap());
            assert_eq!(
                h.orch.secrets.get(&keeper_key_name("auth-keeper")).unwrap(),
                None
            );
            assert!(!h
                .orch
                .paths
                .load_config()
                .unwrap()
                .map(|c| c.initialized)
                .unwrap_or(false));
            h.engine
                .with(|s| assert!(!s.containers.contains_key(LOCAL_INIT_CONTAINER)));
            let events = h.events.lock().unwrap().clone();
            assert!(events
                .iter()
                .all(|e| !e.message.contains(AUTH_KEEPER_KEY)
                    && !e.message.contains(LOGIN_KEEPER_KEY)));
        }
    }

    #[tokio::test]
    async fn setup_can_be_retried_after_a_missing_keeper_key() {
        let h = harness(Arc::new(AlwaysHealthy));
        let path = (
            LOCAL_INIT_CONTAINER.to_string(),
            "/seed/auth-keeper/seed.json".to_string(),
        );
        let saved = h.engine.with(|s| s.files.remove(&path)).unwrap();
        assert!(h.orch.init(test_config(), &user(), None).await.is_err());
        h.engine.with(|s| {
            s.files.insert(path, saved);
        });
        h.orch.init(test_config(), &user(), None).await.unwrap();
        assert!(keeper_keys_present(&h.orch.secrets).unwrap());
    }

    #[tokio::test]
    async fn an_older_install_without_keeper_keys_still_starts() {
        let h = harness(Arc::new(AlwaysHealthy));
        h.orch.init(test_config(), &user(), None).await.unwrap();
        for k in KEEPERS {
            h.orch.secrets.delete(&keeper_key_name(k)).unwrap();
        }
        assert!(!keeper_keys_present(&h.orch.secrets).unwrap());
        h.orch.start().await.unwrap();
        // One key is not enough.
        h.orch
            .secrets
            .set(&keeper_key_name("auth-keeper"), AUTH_KEEPER_KEY)
            .unwrap();
        assert!(!keeper_keys_present(&h.orch.secrets).unwrap());
    }

    /// What this app and the Go app (go/scope) must agree on byte for byte, or
    /// changing from one to the other recreates Local WorkFort's containers.
    /// The Go tests read the same file. After an intended change, write it anew:
    /// `UPDATE_LOCAL_SPECS=1 cargo test -p workfort --lib local_spec_samples`.
    #[test]
    fn local_spec_samples() {
        use crate::local::games::GamePort;
        use crate::local::keeper::{keeper_spec, KeeperPlan, DEFS};
        use crate::local::network::NetworkRuntime;

        let m = manifest::embedded();
        // Also what JSON escapes, and what it doesn't.
        let odd = "C:\\Users\\Zoë \"x\" <&>\u{2028}\u{7f}\u{1}\t\\share";
        let mut samples = BTreeMap::new();
        for (setup, base, game_port, engine_socket, max_workers, share) in [
            ("plain", 16180, None, None, None, None),
            (
                "full",
                16200,
                Some(GamePort {
                    port: 16290,
                    ipv6: true,
                }),
                Some("/run/user/1000/podman/podman.sock"),
                Some(2),
                Some("/home/kaz/.config/com.workfort.app/keepers"),
            ),
            (
                "odd",
                16180,
                Some(GamePort {
                    port: 443,
                    ipv6: false,
                }),
                Some("//./pipe/docker_engine"),
                Some(0),
                Some(odd),
            ),
        ] {
            let ports = HostPorts { base };
            let keepers: Vec<KeeperPlan> = share
                .iter()
                .flat_map(|share| {
                    DEFS.iter().map(move |def| KeeperPlan {
                        def,
                        share_host: format!("{share}/{}", def.name),
                    })
                })
                .collect();
            for with_seed in [false, true] {
                let opts = ServiceOptions {
                    with_seed,
                    combine_seed: false,
                    game_port,
                    engine_socket: engine_socket.map(Into::into),
                    max_workers,
                    keepers: keepers.clone(),
                };
                for name in SERVICES {
                    let when = if with_seed { "first" } else { "later" };
                    let spec = service_spec(m, name, ports, &opts);
                    samples.insert(format!("{setup}/{name}/{when}"), spec);
                }
            }
            for plan in &keepers {
                for (net, layout) in [
                    ("direct", NetworkRuntime::default()),
                    (
                        "proxy",
                        NetworkRuntime {
                            volume: Some("workfort-keeper-network".into()),
                            env: vec![("ADJUTANT_PROXY_FILE".into(), "/x/proxy.env".into())],
                        },
                    ),
                ] {
                    let spec = keeper_spec(m, plan, &layout);
                    samples.insert(format!("{setup}/{}/{net}", plan.def.name), spec);
                }
            }
        }
        let samples: BTreeMap<_, _> = samples
            .into_iter()
            .map(|(name, mut spec)| {
                let fingerprint = spec.labels[LABEL_SPEC].clone();
                spec.labels.clear();
                let json = serde_json::to_string(&spec).unwrap();
                (
                    name,
                    BTreeMap::from([("fingerprint", fingerprint), ("json", json)]),
                )
            })
            .collect();
        let got = serde_json::to_string_pretty(&samples).unwrap() + "\n";
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../go/scope/internal/local/stack/testdata/rust-specs.json"
        );
        if std::env::var_os("UPDATE_LOCAL_SPECS").is_some() {
            std::fs::write(path, &got).unwrap();
        }
        let want = std::fs::read_to_string(path).unwrap();
        assert!(
            got == want.replace("\r\n", "\n"),
            "{path} is out of date, and so may the Go app be"
        );
    }
}
