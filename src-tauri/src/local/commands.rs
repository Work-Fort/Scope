//! Tauri commands of Local WorkFort (desktop only).

use super::agents;
use super::apps::{
    self, AppInstallInputs, AppInstallSpec, AppManager, AppStatus, InstallResult, OidcContext,
    PylonProbe,
};
use super::bollard_engine::BollardEngine;
use super::bootstrap::{BootProgress, LocalStatus, LocalUser, Orchestrator, ReqwestProbe};
use super::browsers;
use super::engine::ContainerEngine;
use super::games::{self, LocalGames, SystemLoopback};
use super::manifest::{self, ChannelManifest, StackManifest};
use super::network::{self, NetworkConfig, NetworkConfigView, PushResult};
use super::onboarding::{self, AgentProfile, OnboardingAgent};
use super::preflight::{self, EngineProbe, HostEnv, Platform, PreflightReport};
use super::secrets::SecretStore;
use super::state::{LocalConfig, LocalFortEntry, LocalPaths, QuitPolicy, LOCAL_FORT_ID};
use super::tools::{self, ToolsRun, ToolsStatus};
use super::updates::{
    self, ApplyOptions, ApplyOutcome, ApplyStatus, ChannelReport, LocalStackUpdates,
};
use super::{llm_scan, BOOT_PROGRESS_EVENT, UPDATE_PROGRESS_EVENT};
use crate::proxy::AppState;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const ENGINE_INFO_TIMEOUT: Duration = Duration::from_secs(5);

/// Managed state. Creating it touches nothing outside the config directory.
pub struct LocalState {
    pub paths: LocalPaths,
    client: reqwest::Client,
    /// One lifecycle operation at a time.
    op: tokio::sync::Mutex<()>,
}

impl LocalState {
    pub fn new(config_dir: &std::path::Path) -> Self {
        Self {
            paths: LocalPaths::new(config_dir),
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default(),
            op: tokio::sync::Mutex::new(()),
        }
    }

    fn secrets(&self) -> Arc<SecretStore> {
        Arc::new(self.paths.secrets())
    }

    fn config(&self) -> Result<Option<LocalConfig>, String> {
        self.paths.load_config()
    }

    /// The engine named by the caller, else the one Local WorkFort was set up on.
    fn engine(&self, endpoint: Option<&str>) -> Result<(String, Arc<BollardEngine>), String> {
        let endpoint = match endpoint.map(str::trim).filter(|e| !e.is_empty()) {
            Some(e) => e.to_string(),
            None => self
                .config()?
                .map(|c| c.engine_endpoint)
                .ok_or("no container engine was chosen; run the preflight check first")?,
        };
        let e = BollardEngine::connect(&endpoint).map_err(|e| e.to_string())?;
        Ok((endpoint, Arc::new(e)))
    }

    /// The manifest the stack runs: this build's pins plus the update channel
    /// applied by the last stack update.
    fn manifest(&self) -> StackManifest {
        updates::effective_manifest(manifest::embedded(), &self.paths)
    }

    /// The update target: [`Self::manifest`], or this build's pins with a
    /// freshly read update channel when the manifest names one.
    async fn update_target(&self) -> (StackManifest, ChannelReport, Option<ChannelManifest>) {
        let base = manifest::embedded();
        let current = self.manifest();
        let Some(url) = base
            .update_channel
            .as_deref()
            .filter(|u| !u.trim().is_empty())
        else {
            return (current, ChannelReport::default(), None);
        };
        match fetch_channel(&self.client, url).await {
            Ok(channel) => {
                let (target, applied) = base.with_channel(&channel);
                (
                    target,
                    ChannelReport {
                        applied,
                        error: None,
                    },
                    Some(channel),
                )
            }
            Err(e) => {
                log::warn!("Local WorkFort update channel: {e}");
                (
                    current,
                    ChannelReport {
                        applied: Vec::new(),
                        error: Some(e),
                    },
                    None,
                )
            }
        }
    }

    fn orchestrator(&self, app: &AppHandle, engine: Arc<dyn ContainerEngine>) -> Orchestrator {
        self.orchestrator_for(app, engine, self.manifest(), BOOT_PROGRESS_EVENT)
    }

    fn orchestrator_for(
        &self,
        app: &AppHandle,
        engine: Arc<dyn ContainerEngine>,
        manifest: StackManifest,
        event: &'static str,
    ) -> Orchestrator {
        let app = app.clone();
        Orchestrator {
            engine,
            manifest,
            paths: self.paths.clone(),
            secrets: self.secrets(),
            probe: Arc::new(ReqwestProbe(self.client.clone())),
            loopback: Arc::new(SystemLoopback),
            progress: Arc::new(move |p: BootProgress| {
                let _ = app.emit(event, p);
            }),
            platform: Platform::current(),
            health_timeout: Duration::from_secs(180),
            health_interval: Duration::from_secs(1),
        }
    }
}

fn m() -> &'static StackManifest {
    manifest::embedded()
}

/// Reads an update channel document (HTTPS only; it must parse and carry the
/// channel schema; each image is checked by [`StackManifest::with_channel`]).
async fn fetch_channel(client: &reqwest::Client, url: &str) -> Result<ChannelManifest, String> {
    if !url.starts_with("https://") {
        return Err("the update channel must be an https:// URL".into());
    }
    let res = client
        .get(url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("update channel: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("update channel answered {}", res.status()));
    }
    let channel: ChannelManifest = res
        .json()
        .await
        .map_err(|e| format!("invalid update channel: {e}"))?;
    if channel.schema != manifest::CHANNEL_SCHEMA {
        return Err(format!(
            "unsupported update channel schema {}",
            channel.schema
        ));
    }
    Ok(channel)
}

// ── Preflight ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn local_preflight(
    local: State<'_, LocalState>,
    engine_endpoint: Option<String>,
) -> Result<PreflightReport, String> {
    let env = HostEnv::current();
    let mut candidates = Vec::new();
    if let Some(e) = engine_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
    {
        candidates.push(preflight::EndpointCandidate {
            endpoint: e.to_string(),
            source: "chosen".into(),
        });
    } else if let Some(c) = local.config()? {
        candidates.push(preflight::EndpointCandidate {
            endpoint: c.engine_endpoint,
            source: "Local WorkFort".into(),
        });
    }
    candidates.extend(preflight::candidate_endpoints(Platform::current(), &env));

    let mut tried: Vec<EngineProbe> = Vec::new();
    let mut found: Option<(String, Arc<BollardEngine>)> = None;
    for c in candidates {
        if tried.iter().any(|t| t.endpoint == c.endpoint)
            || !preflight::endpoint_may_exist(&c.endpoint)
        {
            continue;
        }
        let result = match BollardEngine::connect(&c.endpoint) {
            Ok(e) => match tokio::time::timeout(ENGINE_INFO_TIMEOUT, e.info()).await {
                Ok(Ok(_)) => Ok(e),
                Ok(Err(err)) => Err(err.to_string()),
                Err(_) => Err("no answer".into()),
            },
            Err(err) => Err(err.to_string()),
        };
        match result {
            Ok(e) => {
                tried.push(EngineProbe {
                    endpoint: c.endpoint.clone(),
                    source: c.source,
                    ok: true,
                    error: None,
                });
                found = Some((c.endpoint, Arc::new(e)));
                break;
            }
            Err(err) => tried.push(EngineProbe {
                endpoint: c.endpoint,
                source: c.source,
                ok: false,
                error: Some(err),
            }),
        }
    }

    let cfg = local.config()?;
    let frozen = cfg.as_ref().map(|c| c.port_base);
    let initialized = cfg.as_ref().is_some_and(|c| c.initialized);
    let disk_dir = local
        .paths
        .dir
        .ancestors()
        .find(|p| p.exists())
        .map(|p| p.to_path_buf());
    let disk_free = disk_dir.and_then(|d| fs4::available_space(d).ok());
    let engine_ref = found
        .as_ref()
        .map(|(ep, e)| (e.as_ref() as &dyn ContainerEngine, ep.clone()));
    Ok(preflight::build_report(
        engine_ref,
        tried,
        &m().port_block,
        frozen,
        initialized,
        preflight::loopback_port_free,
        disk_free,
        &env,
    )
    .await)
}

// ── Lifecycle ───────────────────────────────────────────────────────────

fn default_user() -> LocalUser {
    let name = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "workfort".into());
    LocalUser {
        user_name: name,
        display_name: None,
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn local_init(
    app: AppHandle,
    local: State<'_, LocalState>,
    state: State<'_, AppState>,
    engine_endpoint: String,
    port_base: u16,
    user_name: Option<String>,
    display_name: Option<String>,
    max_workers: Option<u32>,
) -> Result<LocalFortEntry, String> {
    let _op = local.op.lock().await;
    let (endpoint, engine) = local.engine(Some(&engine_endpoint))?;
    let info = tokio::time::timeout(ENGINE_INFO_TIMEOUT, engine.info())
        .await
        .map_err(|_| "the container engine did not answer".to_string())?
        .map_err(|e| e.to_string())?;
    // The block must still be free right before it is frozen.
    preflight::select_port_block(
        &m().port_block,
        Some(port_base),
        preflight::loopback_port_free,
    )?;

    let mut user = default_user();
    if let Some(u) = user_name
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
    {
        user.user_name = u;
    }
    user.display_name = display_name;
    let cfg = LocalConfig {
        engine_endpoint: endpoint,
        engine_flavor: info.flavor.clone(),
        port_base,
        host_alias: preflight::host_alias(&info.flavor).into(),
        initialized: false,
        initialized_at: None,
        max_workers,
        game_port: None,
        app_gateway: false,
    };
    let orch = local.orchestrator(&app, engine);
    let fort = orch.init(cfg, &user, max_workers).await?;

    // Register the fort for sign-in (client_secret_post with the stored secret).
    crate::auth::save_oidc_config(
        state,
        LOCAL_FORT_ID.into(),
        fort.pylon.clone(),
        fort.issuer_url.clone(),
        fort.client_id.clone(),
        fort.redirect_uri.clone(),
    )
    .await?;
    Ok(fort)
}

#[tauri::command]
pub async fn local_start(
    app: AppHandle,
    local: State<'_, LocalState>,
) -> Result<LocalStatus, String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local.orchestrator(&app, engine).start().await
}

#[tauri::command]
pub async fn local_stop(app: AppHandle, local: State<'_, LocalState>) -> Result<(), String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local.orchestrator(&app, engine).stop().await
}

#[tauri::command]
pub async fn local_status(
    app: AppHandle,
    local: State<'_, LocalState>,
) -> Result<LocalStatus, String> {
    if local.config()?.is_none() {
        // Not set up: answer without contacting any engine.
        return Ok(LocalStatus {
            initialized: false,
            port_base: None,
            pylon_url: None,
            fort: None,
            services: Vec::new(),
            keepers: Vec::new(),
            others: Vec::new(),
        });
    }
    let (_, engine) = local.engine(None)?;
    local.orchestrator(&app, engine).status().await
}

#[tauri::command]
pub async fn local_logs(
    app: AppHandle,
    local: State<'_, LocalState>,
    service: String,
    tail: Option<usize>,
) -> Result<String, String> {
    let (_, engine) = local.engine(None)?;
    local
        .orchestrator(&app, engine)
        .logs(&service, tail.unwrap_or(500))
        .await
}

#[tauri::command]
pub async fn local_reset(
    app: AppHandle,
    state: State<'_, AppState>,
    local: State<'_, LocalState>,
    confirm: bool,
    engine_endpoint: Option<String>,
) -> Result<(), String> {
    if !confirm {
        return Err("resetting Local WorkFort deletes all of its data; confirm to continue".into());
    }
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(engine_endpoint.as_deref())?;
    local.orchestrator(&app, engine).reset(confirm).await?;
    clear_local_session(&state).await;
    Ok(())
}

/// Forget the Local WorkFort's sign-in: its tokens were signed by the Pylon
/// that `local_reset` just deleted, so a re-init on the same port must not
/// reuse them.
pub(crate) async fn clear_local_session(state: &AppState) {
    if let Err(e) = state.store.delete_oidc_session(LOCAL_FORT_ID).await {
        log::warn!("clearing the Local WorkFort OIDC session: {e}");
    }
    state.tokens.remove(LOCAL_FORT_ID);
    state.clear_discovered_services(LOCAL_FORT_ID);
}

// ── Games ───────────────────────────────────────────────────────────────

/// Whether games can open here, on which port and in which browsers.
#[tauri::command]
pub async fn local_games(local: State<'_, LocalState>) -> Result<LocalGames, String> {
    let port = games::ready_port(&local.manifest(), local.config()?.as_ref());
    let found = if port.is_some() {
        tauri::async_runtime::spawn_blocking(browsers::installed)
            .await
            .map_err(|e| e.to_string())?
    } else {
        browsers::Installed::default()
    };
    Ok(LocalGames {
        ready: port.is_some(),
        port,
        listen_port: games::CONTAINER_PORT,
        browsers: found.browsers,
        default_browser: found.default_id,
    })
}

/// Opens the address of a game or a browser check in `browser` (an ID from
/// `local_games`), or in the default browser. Never in the app's own window.
/// The address can hold a single-use ticket: never log it.
#[tauri::command]
pub async fn local_open_game(
    app: AppHandle,
    local: State<'_, LocalState>,
    url: String,
    browser: Option<String>,
) -> Result<(), String> {
    let port = games::ready_port(&local.manifest(), local.config()?.as_ref())
        .ok_or("Local WorkFort isn't set up for games")?;
    let url = games::checked_url(&url, port).ok_or("this isn't the address of a game")?;
    match browser {
        Some(id) => {
            tauri::async_runtime::spawn_blocking(move || browsers::open_in(&id, url.as_str()))
                .await
                .map_err(|e| e.to_string())?
        }
        // The opener's error may quote the address, so it isn't passed on.
        None => crate::external_links::open_external(&app, &url)
            .map_err(|_| "the default browser could not be opened".to_string()),
    }
}

// ── Stack & runtime updates ─────────────────────────────────────────────

/// Pending Local WorkFort service, worker runtime and agent tool updates.
#[tauri::command]
pub async fn get_local_stack_updates(
    app: AppHandle,
    local: State<'_, LocalState>,
) -> Result<LocalStackUpdates, String> {
    if !local.config()?.is_some_and(|c| c.initialized) {
        // Not set up: answer without contacting any engine.
        return Ok(LocalStackUpdates::not_initialized());
    }
    let (_, engine) = local.engine(None)?;
    let (target, channel, _) = local.update_target().await;
    let orch = local.orchestrator_for(&app, engine, target, UPDATE_PROGRESS_EVENT);
    updates::inspect(&orch, channel).await
}

/// "Update containers": pulls, updates the agent tools, recreates changed
/// services (volumes stay) and prunes superseded images, with
/// `local://update-progress` events. Answers `needs_confirmation` while agent
/// workers run, unless `allow_active_workers`.
#[tauri::command]
pub async fn apply_local_stack_updates(
    app: AppHandle,
    local: State<'_, LocalState>,
    state: State<'_, AppState>,
    allow_active_workers: Option<bool>,
) -> Result<ApplyOutcome, String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    let (target, channel, fetched) = local.update_target().await;
    let net = network_runtime(&local, engine.as_ref()).await?;
    let orch = local.orchestrator_for(&app, engine, target, UPDATE_PROGRESS_EVENT);
    let opts = ApplyOptions {
        allow_active_workers: allow_active_workers.unwrap_or(false),
    };
    let (flow_url, hive_url) = match local.config()? {
        Some(cfg) => (service_url(&cfg, "flow"), service_url(&cfg, "hive")),
        None => Default::default(), // `apply` refuses without an install
    };
    let state: &AppState = &state;
    let control = agents::Services {
        client: &local.client,
        flow_url,
        hive_url,
        bearer: Box::new(move || Box::pin(bearer(state, LOCAL_FORT_ID))),
    };
    let outcome = updates::apply(&orch, &net, &opts, channel, &control).await?;
    if outcome.status == ApplyStatus::Updated {
        if let Some(c) = fetched {
            // Later starts keep the channel's images.
            local.paths.write(&local.paths.stack_channel(), &c)?;
        }
    }
    Ok(outcome)
}

// ── Network settings ────────────────────────────────────────────────────

/// A fresh OIDC token of the Local WorkFort's user.
async fn bearer(state: &AppState, fort: &str) -> Result<String, String> {
    let stored = state
        .store
        .get_oidc_session(fort)
        .await
        .map_err(|e| e.to_string())?
        .ok_or("sign in to Local WorkFort first")?;
    let token = stored
        .oidc_token
        .filter(|t| !t.trim().is_empty())
        .ok_or("sign in to Local WorkFort first")?;
    if scope_core::infra::oidc::jwt_expires_within(&token, Duration::from_secs(60)) {
        return crate::auth::refresh_oidc_token(state, fort)
            .await
            .ok_or_else(|| "the Local WorkFort sign-in has expired; sign in again".to_string());
    }
    Ok(token)
}

fn service_url(cfg: &LocalConfig, service: &str) -> String {
    let s = m().service(service).expect("manifest service");
    super::bootstrap::HostPorts {
        base: cfg.port_base,
    }
    .url(s)
}

#[tauri::command]
pub async fn local_get_network_config(
    local: State<'_, LocalState>,
) -> Result<NetworkConfigView, String> {
    Ok(network::load(&local.secrets())?.view())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyNetworkResult {
    pub config: NetworkConfigView,
    /// Empty when Local WorkFort isn't initialized yet (applied at the next push).
    pub pushed: Vec<PushResult>,
}

#[tauri::command]
pub async fn local_apply_network_config(
    app: AppHandle,
    local: State<'_, LocalState>,
    state: State<'_, AppState>,
    mut config: NetworkConfig,
    fort: Option<String>,
    keep_credentials: Option<bool>,
) -> Result<ApplyNetworkResult, String> {
    let secrets = local.secrets();
    // The page never holds a saved password, so it asks to keep the stored one.
    if keep_credentials.unwrap_or(false) {
        network::keep_credentials(&mut config, &network::load(&secrets)?);
    }
    network::save(&secrets, &config)?;
    // A running keeper reads these settings when its container is made.
    // Recreated in the background, under the operation lock, so saving never
    // waits for a long start or update.
    spawn_recreate_keepers(app.clone());
    let mut pushed = Vec::new();
    if let Some(cfg) = local.config()?.filter(|c| c.initialized) {
        let fort = fort.unwrap_or_else(|| LOCAL_FORT_ID.into());
        // Always from the keychain copy, never from a service's GET answer.
        let full = network::load(&secrets)?;
        match bearer(&state, &fort).await {
            Ok(token) => {
                let targets = network::push_targets(
                    &service_url(&cfg, "flow"),
                    &service_url(&cfg, "combine"),
                );
                pushed = network::push(&local.client, &full, &targets, &token).await;
            }
            Err(e) => {
                pushed = ["flow", "combine"]
                    .map(|s| PushResult {
                        service: s.into(),
                        ok: false,
                        error: Some(e.clone()),
                    })
                    .to_vec()
            }
        }
    }
    Ok(ApplyNetworkResult {
        config: config.view(),
        pushed,
    })
}

/// Makes the sign-in keepers that have a container pick up the saved proxy and
/// certificate settings. Does nothing while every keeper is off. A keeper that
/// fails is reported through the progress events; saving the settings still works.
fn spawn_recreate_keepers(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let local = app.state::<LocalState>();
        let _op = local.op.lock().await;
        // Checked and read after the lock: the newest saved settings win.
        recreate_keepers(&app, &local).await;
    });
}

/// The caller holds `local.op`.
async fn recreate_keepers(app: &AppHandle, local: &LocalState) {
    let manifest = local.manifest();
    if !super::keeper::DEFS
        .iter()
        .any(|d| manifest.keeper_enabled(d.name))
        || !local.config().ok().flatten().is_some_and(|c| c.initialized)
    {
        return;
    }
    let engine: Arc<dyn ContainerEngine> = match local.engine(None) {
        Ok((_, e)) => e,
        Err(e) => {
            log::warn!("sign-in keepers were not restarted for the new network settings: {e}");
            return;
        }
    };
    let orch = local.orchestrator_for(app, engine, manifest, BOOT_PROGRESS_EVENT);
    for (name, outcome) in orch.recreate_keepers_for_network().await {
        log::info!("network settings changed: {name} {outcome:?}");
    }
}

async fn network_runtime(
    local: &LocalState,
    engine: &dyn ContainerEngine,
) -> Result<network::NetworkRuntime, String> {
    let cfg = network::load(&local.secrets())?;
    let image = local.manifest().adjutant.tools_updater.reference();
    if !network::runtime_files(&cfg).is_empty()
        && !engine
            .image_exists(&image)
            .await
            .map_err(|e| e.to_string())?
    {
        engine.pull_image(&image).await.map_err(|e| e.to_string())?;
    }
    network::write_runtime(engine, &image, &cfg).await
}

// ── Vendor CLIs ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn local_download_tools(
    local: State<'_, LocalState>,
    tools: Option<Vec<String>>,
    kind: Option<String>,
    engine_endpoint: Option<String>,
) -> Result<ToolsRun, String> {
    // Either explicit tools or a provider kind (`claude`, `antigravity`, `github_copilot`).
    let mut tools = tools.unwrap_or_default();
    if let Some(kind) = kind.as_deref() {
        let for_kind =
            tools::tools_for_kind(kind).ok_or_else(|| format!("unknown provider kind {kind}"))?;
        tools.extend(for_kind.iter().map(|t| t.to_string()));
    }
    let (_, engine) = local.engine(engine_endpoint.as_deref())?;
    let net = network_runtime(&local, engine.as_ref()).await?;
    tools::download(engine.as_ref(), &local.manifest(), &tools, &net).await
}

#[tauri::command]
pub async fn local_tools_status(
    local: State<'_, LocalState>,
    engine_endpoint: Option<String>,
) -> Result<ToolsStatus, String> {
    let (_, engine) = local.engine(engine_endpoint.as_deref())?;
    tools::status(engine.as_ref(), &local.manifest()).await
}

// ── Onboarding agent ────────────────────────────────────────────────────

/// Creates the first-run onboarding agent in the local Hive, as the signed-in
/// user, and wakes it. To be called when local onboarding completes, once an
/// agent provider works; safe to repeat.
#[tauri::command]
pub async fn local_bootstrap_onboarding_agent(
    local: State<'_, LocalState>,
    state: State<'_, AppState>,
    profile: Option<AgentProfile>,
) -> Result<OnboardingAgent, String> {
    let _op = local.op.lock().await;
    let cfg = local.initialized()?;
    let token = bearer(&state, LOCAL_FORT_ID).await?;
    onboarding::bootstrap(
        &local.client,
        &service_url(&cfg, "hive"),
        &token,
        profile.as_ref(),
    )
    .await
}

// ── Local model servers ─────────────────────────────────────────────────

#[tauri::command]
pub async fn local_scan_llm_servers(
    local: State<'_, LocalState>,
    host_alias: Option<String>,
) -> Result<Vec<llm_scan::FoundServer>, String> {
    let alias = host_alias
        .filter(|a| !a.trim().is_empty())
        .or_else(|| local.config().ok().flatten().map(|c| c.host_alias))
        .unwrap_or_else(|| "host.docker.internal".into());
    Ok(llm_scan::scan(
        &local.client,
        "127.0.0.1",
        &llm_scan::DEFAULT_TARGETS,
        &alias,
    )
    .await)
}

// ── App Store apps (Phase B) ────────────────────────────────────────────

impl LocalState {
    fn apps(&self, engine: Arc<dyn ContainerEngine>) -> AppManager {
        AppManager {
            engine,
            paths: self.paths.clone(),
            secrets: self.secrets(),
            ready_timeout: Duration::from_secs(180),
            ready_interval: Duration::from_secs(2),
        }
    }

    fn initialized(&self) -> Result<LocalConfig, String> {
        self.config()?
            .filter(|c| c.initialized)
            .ok_or_else(|| "Local WorkFort is not initialized".to_string())
    }

    fn oidc_context(&self) -> Result<OidcContext, String> {
        self.initialized()?;
        let fort: LocalFortEntry = self
            .paths
            .read(&self.paths.fort())?
            .ok_or("Local WorkFort is not initialized")?;
        let pylon = m().service("pylon").ok_or("no pylon in the manifest")?;
        Ok(apps::oidc_context(&fort, pylon.http().container))
    }
}

#[tauri::command]
pub async fn local_app_oidc_context(local: State<'_, LocalState>) -> Result<OidcContext, String> {
    local.oidc_context()
}

/// Installs (or reinstalls) a catalog app and waits until Local Pylon can
/// reach its health path. Returns the URL to register with Pylon.
#[tauri::command]
pub async fn local_app_install(
    local: State<'_, LocalState>,
    state: State<'_, AppState>,
    spec: AppInstallSpec,
    inputs: AppInstallInputs,
) -> Result<InstallResult, String> {
    apps::validate_spec(&spec)?;
    let cfg = local.initialized()?;
    let ctx = local.oidc_context()?;
    // Readiness is probed by Pylon on the container network, as the user.
    let probe = PylonProbe {
        client: local.client.clone(),
        pylon_url: service_url(&cfg, "pylon"),
        token: bearer(&state, LOCAL_FORT_ID).await?,
    };
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local
        .apps(engine)
        .install(&spec, &inputs, &ctx, &probe)
        .await
}

#[tauri::command]
pub async fn local_app_list(local: State<'_, LocalState>) -> Result<Vec<AppStatus>, String> {
    if local.config()?.is_none() {
        return Ok(Vec::new());
    }
    let (_, engine) = local.engine(None)?;
    local.apps(engine).list().await
}

#[tauri::command]
pub async fn local_app_status(
    local: State<'_, LocalState>,
    name: String,
) -> Result<AppStatus, String> {
    let (_, engine) = local.engine(None)?;
    local.apps(engine).status(&name).await
}

#[tauri::command]
pub async fn local_app_start(
    local: State<'_, LocalState>,
    name: String,
) -> Result<AppStatus, String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local.apps(engine).start(&name).await
}

#[tauri::command]
pub async fn local_app_stop(
    local: State<'_, LocalState>,
    name: String,
) -> Result<AppStatus, String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local.apps(engine).stop(&name).await
}

#[tauri::command]
pub async fn local_app_logs(
    local: State<'_, LocalState>,
    name: String,
    tail: Option<usize>,
) -> Result<String, String> {
    let (_, engine) = local.engine(None)?;
    local.apps(engine).logs(&name, tail.unwrap_or(500)).await
}

#[tauri::command]
pub async fn local_app_uninstall(
    local: State<'_, LocalState>,
    name: String,
    remove_data: bool,
) -> Result<(), String> {
    let _op = local.op.lock().await;
    let (_, engine) = local.engine(None)?;
    local.apps(engine).uninstall(&name, remove_data).await
}

/// A native folder picker; `None` when the user cancels.
#[tauri::command]
pub async fn local_pick_directory(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file();
    if let Some(t) = title.filter(|t| !t.trim().is_empty()) {
        dialog = dialog.set_title(t);
    }
    dialog.pick_folder(move |path| {
        let _ = tx.send(path);
    });
    let picked = rx
        .await
        .map_err(|_| "the folder picker closed".to_string())?;
    match picked {
        None => Ok(None),
        Some(p) => p
            .into_path()
            .map(|p| Some(p.to_string_lossy().into_owned()))
            .map_err(|e| format!("folder picker: {e}")),
    }
}

// ── Wizard and quit policy ──────────────────────────────────────────────

#[tauri::command]
pub fn local_wizard_state_get(
    local: State<'_, LocalState>,
) -> Result<Option<serde_json::Value>, String> {
    local.paths.wizard_get()
}

#[tauri::command]
pub fn local_wizard_state_set(
    local: State<'_, LocalState>,
    state: serde_json::Value,
) -> Result<(), String> {
    local.paths.wizard_set(&state)
}

#[tauri::command]
pub fn local_quit_policy_get(local: State<'_, LocalState>) -> Result<QuitPolicy, String> {
    local.paths.quit_policy_get()
}

#[tauri::command]
pub fn local_quit_policy_set(
    local: State<'_, LocalState>,
    stop_on_quit: bool,
) -> Result<(), String> {
    local.paths.quit_policy_set(QuitPolicy { stop_on_quit })
}

/// On app exit: stop the containers only if the user asked for that.
pub fn on_exit(app: &AppHandle) {
    let Some(local) = app.try_state::<LocalState>() else {
        return;
    };
    let stop = local
        .paths
        .quit_policy_get()
        .map(|p| p.stop_on_quit)
        .unwrap_or(false);
    let initialized = local.config().ok().flatten().is_some_and(|c| c.initialized);
    if !stop || !initialized {
        return;
    }
    let Ok((_, engine)) = local.engine(None) else {
        return;
    };
    let orch = local.orchestrator(app, engine);
    let result = tauri::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(60), orch.stop()).await
    });
    match result {
        Ok(Ok(())) => log::info!("Local WorkFort stopped on quit"),
        Ok(Err(e)) => log::warn!("stopping Local WorkFort on quit: {e}"),
        Err(_) => log::warn!("stopping Local WorkFort on quit timed out"),
    }
}

#[cfg(test)]
mod reset_tests {
    use super::*;
    use scope_core::domain::{FortTokens, StoredOidcSession};
    use std::time::Instant;

    #[tokio::test]
    async fn reset_forgets_the_local_fort_session() {
        let dir = tempfile::tempdir().unwrap();
        let store = scope_core::open_store(":memory:").await.unwrap();
        let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        let stored: StoredOidcSession = serde_json::from_value(serde_json::json!({
            "fort_name": LOCAL_FORT_ID, "server_url": "http://127.0.0.1:16180",
            "issuer_url": "http://127.0.0.1:16180", "client_id": "c",
            "redirect_uri": "r", "oidc_token": "old", "oidc_refresh_token": "r1"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&stored).await.unwrap();
        state.tokens.set(
            LOCAL_FORT_ID,
            FortTokens {
                jwt: "old".into(),
                refresh_token: "r1".into(),
                expiry: Instant::now(),
                auth_url: "http://127.0.0.1:16180".into(),
            },
        );
        state
            .discovered_services
            .lock()
            .unwrap()
            .insert(LOCAL_FORT_ID.into(), Vec::new());
        state
            .services_last_refreshed
            .lock()
            .unwrap()
            .insert(LOCAL_FORT_ID.into(), Instant::now());

        clear_local_session(&state).await;

        assert!(state
            .store
            .get_oidc_session(LOCAL_FORT_ID)
            .await
            .unwrap()
            .is_none());
        assert!(state.tokens.get(LOCAL_FORT_ID).is_none());
        assert!(!state
            .discovered_services
            .lock()
            .unwrap()
            .contains_key(LOCAL_FORT_ID));
        assert!(!state
            .services_last_refreshed
            .lock()
            .unwrap()
            .contains_key(LOCAL_FORT_ID));
        // Idempotent: nothing stored is fine.
        clear_local_session(&state).await;
    }
}
