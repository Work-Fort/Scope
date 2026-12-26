//! App Store Phase B: catalog apps (`catalog.json` v1) run as containers on
//! the Local WorkFort engine, next to the core services on `workfort-local`.
//!
//! Every app container and managed volume carries `dev.workfort.local=1` (so
//! `local_stop` and `local_reset` include them) and `dev.workfort.app=<name>`
//! (never `dev.workfort.service`, which is the core stack's).
//!
//! `secret: true` env values live in the [`SecretStore`] under
//! `app.<name>.env.<VAR>` and never go back to the renderer, to logs or into
//! error messages. The app record (`<config>/local/apps/<name>.json`) names
//! the keys so uninstall can delete every one of them.

use super::engine::{
    ContainerEngine, ContainerSpec, ContainerSummary, EngineError, EngineInfo, MountSpec,
    NetworkAttach,
};
use super::secrets::SecretStore;
use super::state::{LocalFortEntry, LocalPaths};
use super::{LABEL_LOCAL, NETWORK, SEED_CONSUMERS, SERVICES};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The app a Local WorkFort container or volume belongs to.
pub const LABEL_APP: &str = "dev.workfort.app";
/// The audience of Local WorkFort tokens (`local-mode-design.md`).
pub const LOCAL_AUDIENCE: &str = "workfort-local";
/// Default `/ui/health` manifest path.
pub const DEFAULT_HEALTH_PATH: &str = "/ui/health";
const LOG_TAIL_ON_ERROR: usize = 40;
const REDACTED: &str = "[redacted]";

pub fn container_name(app: &str) -> String {
    format!("workfort-app-{app}")
}

pub fn volume_name(app: &str, volume: &str) -> String {
    format!("workfort-app-{app}-{volume}")
}

/// The URL Local Pylon reaches the app on (the container's network alias).
pub fn internal_url(app: &str, port: u16) -> String {
    format!("http://{}:{port}", container_name(app))
}

/// `SecretStore` key of one `secret: true` env value.
pub fn secret_key(app: &str, var: &str) -> String {
    format!("app.{app}.env.{var}")
}

fn labels(app: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        (LABEL_LOCAL.to_string(), "1".to_string()),
        (LABEL_APP.to_string(), app.to_string()),
    ])
}

// ── The catalog contract (the subset the engine needs) ──────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VolumeKind {
    Data,
    Bind,
}

fn yes() -> bool {
    true
}

fn default_health_path() -> String {
    DEFAULT_HEALTH_PATH.into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppVolume {
    pub name: String,
    pub mount_path: String,
    pub kind: VolumeKind,
    #[serde(default)]
    pub read_only: bool,
    /// For `bind` volumes: whether a host path must be given.
    #[serde(default = "yes")]
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppEnvVar {
    pub name: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default)]
    pub secret: bool,
    /// `random32`: 32 CSPRNG bytes as 64 lowercase hex characters.
    #[serde(default)]
    pub generate: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppContainer {
    pub image: String,
    pub platforms: Vec<String>,
    pub port: u16,
    #[serde(default = "default_health_path")]
    pub health_path: String,
    #[serde(default)]
    pub volumes: Vec<AppVolume>,
    #[serde(default)]
    pub env: Vec<AppEnvVar>,
}

/// A catalog app as the App Store hands it to `local_app_install`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppInstallSpec {
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub version: String,
    pub container: AppContainer,
}

/// What the user entered: env values and bind host paths, by name. An empty
/// `secret` value keeps the stored one (or generates one for `random32`).
#[derive(Clone, Default, Deserialize)]
pub struct AppInstallInputs {
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub binds: BTreeMap<String, String>,
}

impl std::fmt::Debug for AppInstallInputs {
    // Values can be secret.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppInstallInputs")
            .field("env", &self.env.keys().collect::<Vec<_>>())
            .field("binds", &self.binds)
            .finish()
    }
}

/// Local WorkFort's token settings, for `${WORKFORT_OIDC_*}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OidcContext {
    pub issuer: String,
    pub audience: String,
    pub jwks_url: String,
}

/// The context of an initialized Local WorkFort: the issuer is Pylon's
/// loopback URL (`fort.json`), the JWKS URL Pylon's address on the network.
pub fn oidc_context(fort: &LocalFortEntry, pylon_container_port: u16) -> OidcContext {
    OidcContext {
        issuer: fort.issuer_url.trim_end_matches('/').to_string(),
        audience: LOCAL_AUDIENCE.into(),
        jwks_url: format!("http://pylon:{pylon_container_port}/.well-known/jwks.json"),
    }
}

// ── Validation ──────────────────────────────────────────────────────────

/// `^[a-z0-9][a-z0-9-]*$`, at most 40 characters, and not a core service.
pub fn validate_name(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let ok = matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !ok {
        return Err(format!("app name {name:?} must match ^[a-z0-9][a-z0-9-]*$"));
    }
    if name.len() > 40 {
        return Err(format!("app name {name} is longer than 40 characters"));
    }
    if SERVICES.contains(&name) || SEED_CONSUMERS.contains(&name) {
        return Err(format!(
            "{name} is a Local WorkFort core service; apps cannot use that name"
        ));
    }
    Ok(())
}

fn is_tag(tag: &str) -> bool {
    tag.len() <= 128
        && tag.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// An image pinned to a version tag, a `@sha256:` digest, or both
/// (`repo:tag@sha256:…`, where the engine goes by the digest). `:latest` needs
/// a digest.
pub fn validate_image(image: &str) -> Result<(), String> {
    let bad = || {
        Err(format!(
            "image {image} must be pinned to a version tag or digest (never :latest)"
        ))
    };
    if image.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return bad();
    }
    let (name, digest) = match image.split_once('@') {
        Some((name, digest)) => (name, Some(digest)),
        None => (image, None),
    };
    let last = name.rsplit('/').next().unwrap_or(name);
    let (repo, tag) = match last.rsplit_once(':') {
        Some((repo, tag)) => (repo, Some(tag)),
        None => (last, None),
    };
    if repo.is_empty() || !tag.is_none_or(is_tag) {
        return bad();
    }
    let pinned = match digest {
        Some(d) => d.strip_prefix("sha256:").is_some_and(|hex| {
            hex.len() == 64 && hex.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
        }),
        None => tag.is_some_and(|t| t != "latest"),
    };
    if pinned {
        Ok(())
    } else {
        bad()
    }
}

/// The engine runs `linux/<arch>` (the normalized `amd64` / `arm64`).
pub fn check_platform(platforms: &[String], info: &EngineInfo) -> Result<(), String> {
    let os = if info.os.trim().is_empty() {
        "linux"
    } else {
        info.os.trim()
    };
    let want = format!("{os}/{}", info.arch);
    let ok = platforms.iter().any(|p| {
        let p = p.trim();
        p == want || p.starts_with(&format!("{want}/"))
    });
    if ok {
        Ok(())
    } else {
        Err(format!(
            "this app is built for {}; your container engine runs {want}",
            platforms.join(", ")
        ))
    }
}

fn valid_env_name(n: &str) -> bool {
    let mut c = n.chars();
    matches!(c.next(), Some(f) if f.is_ascii_alphabetic() || f == '_')
        && c.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn valid_volume_name(n: &str) -> bool {
    let mut c = n.chars();
    matches!(c.next(), Some(f) if f.is_ascii_lowercase() || f.is_ascii_digit())
        && c.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-'))
}

fn valid_container_path(p: &str) -> bool {
    p.starts_with('/') && p != "/" && !p.contains('\0') && !p.split('/').any(|s| s == "..")
}

/// Checks the whole spec (everything except the engine's platform).
pub fn validate_spec(spec: &AppInstallSpec) -> Result<(), String> {
    validate_name(&spec.name)?;
    let c = &spec.container;
    validate_image(&c.image)?;
    if c.port == 0 {
        return Err("container.port must be 1-65535".into());
    }
    if c.platforms.is_empty() {
        return Err("container.platforms must not be empty".into());
    }
    if !c.health_path.starts_with('/') || c.health_path.chars().any(char::is_whitespace) {
        return Err("container.health_path must be an absolute path".into());
    }
    let mut seen = BTreeSet::new();
    let mut mounts = BTreeSet::new();
    for v in &c.volumes {
        if !valid_volume_name(&v.name) {
            return Err(format!("volume name {:?} is not valid", v.name));
        }
        if !seen.insert(v.name.as_str()) {
            return Err(format!("volume {} is listed twice", v.name));
        }
        if !valid_container_path(&v.mount_path) || !mounts.insert(v.mount_path.as_str()) {
            return Err(format!(
                "volume {} needs a unique absolute mount_path",
                v.name
            ));
        }
    }
    let mut seen = BTreeSet::new();
    for e in &c.env {
        if !valid_env_name(&e.name) {
            return Err(format!("{:?} is not a valid variable name", e.name));
        }
        if !seen.insert(e.name.as_str()) {
            return Err(format!("variable {} is listed twice", e.name));
        }
        if let Some(g) = e.generate.as_deref() {
            if g != "random32" {
                return Err(format!("{}: unknown generator {g}", e.name));
            }
        }
    }
    Ok(())
}

// ── Assembly ────────────────────────────────────────────────────────────

/// 32 bytes from the OS CSPRNG as 64 lowercase hex characters.
pub fn random32() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Replaces `${WORKFORT_OIDC_ISSUER}`, `${WORKFORT_OIDC_AUDIENCE}` and
/// `${WORKFORT_OIDC_JWKS_URL}` with the Local WorkFort values.
pub fn substitute_placeholders(value: &str, ctx: &OidcContext) -> String {
    value
        .replace("${WORKFORT_OIDC_ISSUER}", &ctx.issuer)
        .replace("${WORKFORT_OIDC_AUDIENCE}", &ctx.audience)
        .replace("${WORKFORT_OIDC_JWKS_URL}", &ctx.jwks_url)
}

fn has_placeholder(v: &str) -> bool {
    v.contains("${WORKFORT_")
}

/// Checks a bind source: an absolute, existing directory without `..`.
pub fn validate_bind_path(raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw.trim());
    if !p.is_absolute() || p.components().any(|c| c == Component::ParentDir) {
        return Err(format!("{} is not an absolute host path", p.display()));
    }
    if raw.contains('\0') {
        return Err("host paths cannot contain NUL".into());
    }
    if !p.is_dir() {
        return Err(format!(
            "{} is not a directory on this machine",
            p.display()
        ));
    }
    Ok(p.to_path_buf())
}

/// Everything `install` creates, computed without touching the engine.
#[derive(Clone)]
pub struct Assembled {
    pub container: ContainerSpec,
    /// Managed named volumes (`kind: "data"`).
    pub data_volumes: Vec<String>,
    /// `(key, value)` of every `secret: true` env value.
    pub secrets: Vec<(String, String)>,
}

impl std::fmt::Debug for Assembled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Assembled")
            .field("container", &self.container.name)
            .field("data_volumes", &self.data_volumes)
            .field(
                "secrets",
                &self.secrets.iter().map(|(k, _)| k).collect::<Vec<_>>(),
            )
            .finish()
    }
}

/// Builds the container (env, mounts, labels, network) of a validated spec.
/// `stored` returns the value already kept for a secret key (reinstall).
pub fn assemble(
    spec: &AppInstallSpec,
    inputs: &AppInstallInputs,
    ctx: &OidcContext,
    stored: &dyn Fn(&str) -> Option<String>,
) -> Result<Assembled, String> {
    validate_spec(spec)?;
    let name = &spec.name;
    let c = &spec.container;
    let mut container = ContainerSpec::new(container_name(name), c.image.clone());
    container.labels = labels(name);
    container.network = NetworkAttach::Named {
        name: NETWORK.into(),
        aliases: vec![container_name(name)],
    };
    container.restart_policy = Some("unless-stopped".into());
    container.security_opt = vec!["no-new-privileges".into()];

    let mut data_volumes = Vec::new();
    for v in &c.volumes {
        match v.kind {
            VolumeKind::Data => {
                let vol = volume_name(name, &v.name);
                container
                    .mounts
                    .push(MountSpec::volume(&vol, &v.mount_path, v.read_only));
                data_volumes.push(vol);
            }
            VolumeKind::Bind => {
                let raw = inputs.binds.get(&v.name).map(|s| s.trim()).unwrap_or("");
                if raw.is_empty() {
                    if v.required {
                        return Err(format!("choose a host folder for {}", v.name));
                    }
                    continue;
                }
                let host = validate_bind_path(raw).map_err(|e| format!("{}: {e}", v.name))?;
                container.mounts.push(MountSpec::bind(
                    host.to_string_lossy(),
                    &v.mount_path,
                    v.read_only,
                ));
            }
        }
    }

    let mut secrets = Vec::new();
    for e in &c.env {
        let given = inputs
            .env
            .get(&e.name)
            .map(String::as_str)
            .unwrap_or("")
            .trim();
        let key = secret_key(name, &e.name);
        let mut value = if !given.is_empty() {
            given.to_string()
        } else if let Some(v) = e.secret.then(|| stored(&key)).flatten() {
            v
        } else if e.generate.as_deref() == Some("random32") {
            random32()
        } else {
            e.default.clone().unwrap_or_default()
        };
        value = substitute_placeholders(&value, ctx);
        if value.contains('\0') {
            return Err(format!("{} cannot contain NUL", e.name));
        }
        if has_placeholder(&value) {
            return Err(format!(
                "{} has an unknown ${{WORKFORT_…}} placeholder",
                e.name
            ));
        }
        if value.is_empty() {
            if e.required {
                return Err(format!("{} is required", e.name));
            }
            continue;
        }
        if e.secret {
            secrets.push((key, value.clone()));
        }
        container.env.push((e.name.clone(), value));
    }
    Ok(Assembled {
        container,
        data_volumes,
        secrets,
    })
}

/// Replaces every secret value (of at least 4 characters) in `text`.
pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for s in secrets.iter().filter(|s| s.len() >= 4) {
        out = out.replace(s.as_str(), REDACTED);
    }
    out
}

// ── State ───────────────────────────────────────────────────────────────

/// An installed app (`<config>/local/apps/<name>.json`). No secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppRecord {
    pub name: String,
    pub label: String,
    pub version: String,
    pub image: String,
    pub port: u16,
    pub health_path: String,
    pub url: String,
    pub container: String,
    /// `SecretStore` keys to delete on uninstall.
    #[serde(default)]
    pub secret_keys: Vec<String>,
    /// Managed volumes (`kind: "data"`).
    #[serde(default)]
    pub data_volumes: Vec<String>,
    #[serde(default)]
    pub installed_at: Option<String>,
}

fn apps_dir(paths: &LocalPaths) -> PathBuf {
    paths.dir.join("apps")
}

fn record_path(paths: &LocalPaths, name: &str) -> PathBuf {
    apps_dir(paths).join(format!("{name}.json"))
}

pub fn load_record(paths: &LocalPaths, name: &str) -> Result<Option<AppRecord>, String> {
    validate_name(name)?;
    paths.read(&record_path(paths, name))
}

fn save_record(paths: &LocalPaths, r: &AppRecord) -> Result<(), String> {
    super::secrets::create_private_dir(&apps_dir(paths))?;
    let data = serde_json::to_vec_pretty(r).map_err(|e| e.to_string())?;
    super::secrets::write_private_file(&record_path(paths, &r.name), &data)
}

pub fn load_records(paths: &LocalPaths) -> Result<Vec<AppRecord>, String> {
    let dir = apps_dir(paths);
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("read {}: {e}", dir.display())),
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        match paths.read::<AppRecord>(&p) {
            Ok(Some(r)) => out.push(r),
            Ok(None) => {}
            Err(err) => log::warn!("skipping app record: {err}"),
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Forgets every app (`local_reset`): secret keys and records. The engine
/// resources go with the `dev.workfort.local=1` sweep.
pub fn forget_all(paths: &LocalPaths, secrets: &SecretStore) -> Result<(), String> {
    for r in load_records(paths)? {
        for k in &r.secret_keys {
            secrets.delete(k)?;
        }
    }
    match std::fs::remove_dir_all(apps_dir(paths)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove app records: {e}")),
    }
}

// ── Readiness ───────────────────────────────────────────────────────────

/// Checks an app's health path from inside the container network (the host
/// cannot reach `workfort-app-*` names).
#[async_trait]
pub trait AppProbe: Send + Sync {
    async fn ready(&self, url: &str, health_path: &str) -> Result<bool, String>;
}

/// Asks Local Pylon to probe the app (`POST /api/admin/services/probe`).
pub struct PylonProbe {
    pub client: reqwest::Client,
    pub pylon_url: String,
    pub token: String,
}

#[async_trait]
impl AppProbe for PylonProbe {
    async fn ready(&self, url: &str, health_path: &str) -> Result<bool, String> {
        let res = self
            .client
            .post(format!(
                "{}/api/admin/services/probe",
                self.pylon_url.trim_end_matches('/')
            ))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "url": url, "health_path": health_path }))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("probing through Local Pylon: {e}"))?;
        let status = res.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(
                "Local Pylon refused the health probe; sign in to Local WorkFort as an operator"
                    .into(),
            );
        }
        if !status.is_success() {
            return Ok(false);
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let connected = body.get("connected").and_then(|v| v.as_bool()) == Some(true);
        let code_ok = body
            .get("status_code")
            .and_then(|v| v.as_u64())
            .is_none_or(|c| (200..300).contains(&c));
        Ok(connected && code_ok)
    }
}

// ── Lifecycle ───────────────────────────────────────────────────────────

/// What the App Store shows per app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppStatus {
    pub name: String,
    pub label: String,
    pub version: String,
    pub image: String,
    pub url: Option<String>,
    pub container: String,
    /// `running`, `starting`, `unhealthy`, `stopped` or `missing`.
    pub state: String,
    /// The engine's own status text (`Up 3 minutes`, `Exited (1) …`).
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallResult {
    pub url: String,
}

fn normalize_state(c: Option<&ContainerSummary>) -> String {
    let Some(c) = c else {
        return "missing".into();
    };
    let status = c.status.to_ascii_lowercase();
    match c.state.as_str() {
        "running" if status.contains("(unhealthy)") => "unhealthy",
        "running" if status.contains("(health: starting)") => "starting",
        "running" => "running",
        "restarting" => "unhealthy",
        "created" => "starting",
        _ => "stopped",
    }
    .into()
}

fn ignore_missing(r: Result<(), EngineError>) -> Result<(), String> {
    match r {
        Ok(()) | Err(EngineError::NotFound(_)) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

pub struct AppManager {
    pub engine: Arc<dyn ContainerEngine>,
    pub paths: LocalPaths,
    pub secrets: Arc<SecretStore>,
    pub ready_timeout: Duration,
    pub ready_interval: Duration,
}

impl AppManager {
    fn stored_secret(&self, key: &str) -> Option<String> {
        match self.secrets.get(key) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("reading an app secret: {e}");
                None
            }
        }
    }

    /// The secret values of `record` (to redact logs and errors).
    fn secret_values(&self, record: Option<&AppRecord>) -> Vec<String> {
        record
            .map(|r| {
                r.secret_keys
                    .iter()
                    .filter_map(|k| self.stored_secret(k))
                    .collect()
            })
            .unwrap_or_default()
    }

    async fn summary(&self, name: &str) -> Result<Option<ContainerSummary>, String> {
        let cname = container_name(name);
        Ok(self
            .engine
            .list_containers(LABEL_APP, name)
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|c| c.name == cname))
    }

    /// Pulls, creates volumes, stores secrets, (re)creates and starts the
    /// container, and waits until its health path answers.
    pub async fn install(
        &self,
        spec: &AppInstallSpec,
        inputs: &AppInstallInputs,
        ctx: &OidcContext,
        probe: &dyn AppProbe,
    ) -> Result<InstallResult, String> {
        validate_spec(spec)?;
        let info = self.engine.info().await.map_err(|e| e.to_string())?;
        check_platform(&spec.container.platforms, &info)?;
        if !self
            .engine
            .network_exists(NETWORK)
            .await
            .map_err(|e| e.to_string())?
        {
            return Err("Local WorkFort is not running; start it first".into());
        }
        let a = assemble(spec, inputs, ctx, &|k| self.stored_secret(k))?;
        let secret_values: Vec<String> = a.secrets.iter().map(|(_, v)| v.clone()).collect();
        let scrub = |e: String| redact(&e, &secret_values);

        let image = &spec.container.image;
        if !self
            .engine
            .image_exists(image)
            .await
            .map_err(|e| scrub(e.to_string()))?
        {
            self.engine
                .pull_image(image)
                .await
                .map_err(|e| scrub(format!("pulling {image}: {e}")))?;
        }
        for v in &a.data_volumes {
            if !self
                .engine
                .volume_exists(v)
                .await
                .map_err(|e| scrub(e.to_string()))?
            {
                self.engine
                    .create_volume(v, &labels(&spec.name))
                    .await
                    .map_err(|e| scrub(e.to_string()))?;
            }
        }

        // Secrets and the record first, so a failed install can be uninstalled.
        let previous = load_record(&self.paths, &spec.name)?;
        let mut secret_keys: Vec<String> = a.secrets.iter().map(|(k, _)| k.clone()).collect();
        for (k, v) in &a.secrets {
            self.secrets.set(k, v)?;
        }
        if let Some(p) = &previous {
            // Keys a former version had stay listed until uninstall.
            for k in &p.secret_keys {
                if !secret_keys.contains(k) {
                    secret_keys.push(k.clone());
                }
            }
        }
        let url = internal_url(&spec.name, spec.container.port);
        let record = AppRecord {
            name: spec.name.clone(),
            label: if spec.label.trim().is_empty() {
                spec.name.clone()
            } else {
                spec.label.clone()
            },
            version: spec.version.clone(),
            image: image.clone(),
            port: spec.container.port,
            health_path: spec.container.health_path.clone(),
            url: url.clone(),
            container: a.container.name.clone(),
            secret_keys,
            data_volumes: a.data_volumes.clone(),
            installed_at: Some(jiff::Timestamp::now().to_string()),
        };
        save_record(&self.paths, &record)?;

        let cname = &a.container.name;
        let _ = self.engine.stop_container(cname).await;
        ignore_missing(self.engine.remove_container(cname).await).map_err(scrub)?;
        self.engine
            .create_container(&a.container)
            .await
            .map_err(|e| scrub(format!("creating {cname}: {e}")))?;
        self.engine
            .start_container(cname)
            .await
            .map_err(|e| scrub(format!("starting {cname}: {e}")))?;

        self.wait_ready(
            &spec.name,
            &url,
            &spec.container.health_path,
            probe,
            &secret_values,
        )
        .await?;
        Ok(InstallResult { url })
    }

    async fn wait_ready(
        &self,
        name: &str,
        url: &str,
        health_path: &str,
        probe: &dyn AppProbe,
        secret_values: &[String],
    ) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + self.ready_timeout;
        loop {
            let state = self.summary(name).await?;
            let exited = state
                .as_ref()
                .is_none_or(|c| matches!(c.state.as_str(), "exited" | "dead"));
            if exited {
                return Err(self
                    .failure(name, "stopped while starting", secret_values)
                    .await);
            }
            if probe.ready(url, health_path).await? {
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(self
                    .failure(
                        name,
                        &format!("did not answer {health_path} in time"),
                        secret_values,
                    )
                    .await);
            }
            tokio::time::sleep(self.ready_interval).await;
        }
    }

    async fn failure(&self, name: &str, what: &str, secret_values: &[String]) -> String {
        let logs = self
            .engine
            .logs(&container_name(name), LOG_TAIL_ON_ERROR)
            .await
            .unwrap_or_default();
        let msg = if logs.trim().is_empty() {
            format!("{name} {what}")
        } else {
            format!("{name} {what}: {}", logs.trim())
        };
        redact(&msg, secret_values)
    }

    fn status_of(
        &self,
        r: Option<&AppRecord>,
        name: &str,
        c: Option<&ContainerSummary>,
    ) -> AppStatus {
        AppStatus {
            name: name.to_string(),
            label: r
                .map(|r| r.label.clone())
                .unwrap_or_else(|| name.to_string()),
            version: r.map(|r| r.version.clone()).unwrap_or_default(),
            image: r
                .map(|r| r.image.clone())
                .or_else(|| c.map(|c| c.image.clone()))
                .unwrap_or_default(),
            url: r.map(|r| r.url.clone()),
            container: container_name(name),
            state: normalize_state(c),
            detail: c.map(|c| c.status.clone()).unwrap_or_default(),
        }
    }

    /// Every installed app, also containers whose record is gone.
    pub async fn list(&self) -> Result<Vec<AppStatus>, String> {
        let records = load_records(&self.paths)?;
        let containers: BTreeMap<String, ContainerSummary> = self
            .engine
            .list_containers(LABEL_LOCAL, "1")
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|c| Some((c.labels.get(LABEL_APP)?.clone(), c)))
            .collect();
        let mut out: Vec<AppStatus> = records
            .iter()
            .map(|r| self.status_of(Some(r), &r.name, containers.get(&r.name)))
            .collect();
        for (name, c) in &containers {
            if !records.iter().any(|r| &r.name == name) && validate_name(name).is_ok() {
                out.push(self.status_of(None, name, Some(c)));
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub async fn status(&self, name: &str) -> Result<AppStatus, String> {
        validate_name(name)?;
        let r = load_record(&self.paths, name)?;
        let c = self.summary(name).await?;
        if r.is_none() && c.is_none() {
            return Err(format!("{name} is not installed"));
        }
        Ok(self.status_of(r.as_ref(), name, c.as_ref()))
    }

    pub async fn start(&self, name: &str) -> Result<AppStatus, String> {
        validate_name(name)?;
        if self.summary(name).await?.is_none() {
            return Err(format!("{name} has no container; install it again"));
        }
        self.engine
            .start_container(&container_name(name))
            .await
            .map_err(|e| e.to_string())?;
        self.status(name).await
    }

    pub async fn stop(&self, name: &str) -> Result<AppStatus, String> {
        validate_name(name)?;
        ignore_missing(self.engine.stop_container(&container_name(name)).await)?;
        self.status(name).await
    }

    /// The last `tail` log lines, with stored secret values redacted.
    pub async fn logs(&self, name: &str, tail: usize) -> Result<String, String> {
        validate_name(name)?;
        if self.summary(name).await?.is_none() {
            return Err(format!("{name} has no container"));
        }
        let record = load_record(&self.paths, name)?;
        let logs = self
            .engine
            .logs(&container_name(name), tail.clamp(1, 10_000))
            .await
            .map_err(|e| e.to_string())?;
        Ok(redact(&logs, &self.secret_values(record.as_ref())))
    }

    /// Removes the container, every stored secret of the app and its record;
    /// with `remove_data` also its managed volumes.
    pub async fn uninstall(&self, name: &str, remove_data: bool) -> Result<(), String> {
        validate_name(name)?;
        let record = load_record(&self.paths, name)?;
        let cname = container_name(name);
        let _ = self.engine.stop_container(&cname).await;
        ignore_missing(self.engine.remove_container(&cname).await)?;
        if let Some(r) = &record {
            for k in &r.secret_keys {
                self.secrets.delete(k)?;
            }
        }
        if remove_data {
            let mut vols: Vec<String> = record
                .as_ref()
                .map(|r| r.data_volumes.clone())
                .unwrap_or_default();
            for v in self
                .engine
                .list_volumes(LABEL_APP, name)
                .await
                .map_err(|e| e.to_string())?
            {
                if !vols.contains(&v) {
                    vols.push(v);
                }
            }
            for v in &vols {
                ignore_missing(self.engine.remove_volume(v).await)?;
            }
        }
        self.paths.remove(&record_path(&self.paths, name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use crate::local::engine::MountKind;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn ctx() -> OidcContext {
        OidcContext {
            issuer: "http://127.0.0.1:16180".into(),
            audience: LOCAL_AUDIENCE.into(),
            jwks_url: "http://pylon:18000/.well-known/jwks.json".into(),
        }
    }

    fn env(name: &str) -> AppEnvVar {
        AppEnvVar {
            name: name.into(),
            required: false,
            default: None,
            secret: false,
            generate: None,
        }
    }

    fn spec(bind_required: bool) -> AppInstallSpec {
        AppInstallSpec {
            name: "notes".into(),
            label: "Notes".into(),
            version: "1.2.0".into(),
            container: AppContainer {
                image: "ghcr.io/acme/notes:1.2.0".into(),
                platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
                port: 8080,
                health_path: DEFAULT_HEALTH_PATH.into(),
                volumes: vec![
                    AppVolume {
                        name: "data".into(),
                        mount_path: "/data".into(),
                        kind: VolumeKind::Data,
                        read_only: false,
                        required: true,
                    },
                    AppVolume {
                        name: "media".into(),
                        mount_path: "/media".into(),
                        kind: VolumeKind::Bind,
                        read_only: true,
                        required: bind_required,
                    },
                ],
                env: vec![
                    AppEnvVar {
                        default: Some("${WORKFORT_OIDC_ISSUER}".into()),
                        required: true,
                        ..env("OIDC_ISSUER")
                    },
                    AppEnvVar {
                        default: Some("${WORKFORT_OIDC_AUDIENCE}".into()),
                        ..env("OIDC_AUDIENCE")
                    },
                    AppEnvVar {
                        default: Some("${WORKFORT_OIDC_JWKS_URL}".into()),
                        ..env("OIDC_JWKS_URL")
                    },
                    AppEnvVar {
                        secret: true,
                        required: true,
                        generate: Some("random32".into()),
                        ..env("SESSION_KEY")
                    },
                    AppEnvVar {
                        secret: true,
                        ..env("SMTP_PASSWORD")
                    },
                    AppEnvVar {
                        default: Some("info".into()),
                        ..env("LOG_LEVEL")
                    },
                ],
            },
        }
    }

    struct CountingProbe {
        ready_after: usize,
        calls: AtomicUsize,
    }

    #[async_trait]
    impl AppProbe for CountingProbe {
        async fn ready(&self, _url: &str, _health: &str) -> Result<bool, String> {
            Ok(self.calls.fetch_add(1, Ordering::SeqCst) + 1 >= self.ready_after)
        }
    }

    fn probe(ready_after: usize) -> CountingProbe {
        CountingProbe {
            ready_after,
            calls: AtomicUsize::new(0),
        }
    }

    struct Harness {
        _dir: tempfile::TempDir,
        engine: Arc<MockEngine>,
        mgr: AppManager,
        secrets: Arc<SecretStore>,
        paths: LocalPaths,
    }

    fn harness() -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let paths = LocalPaths::new(dir.path());
        let secrets = Arc::new(SecretStore::file_only(&paths.secrets_dir()));
        let engine = Arc::new(MockEngine::new());
        engine.with(|s| {
            s.networks.insert(NETWORK.into(), BTreeMap::new());
        });
        let mgr = AppManager {
            engine: engine.clone(),
            paths: paths.clone(),
            secrets: secrets.clone(),
            ready_timeout: Duration::from_millis(200),
            ready_interval: Duration::from_millis(1),
        };
        Harness {
            _dir: dir,
            engine,
            mgr,
            secrets,
            paths,
        }
    }

    #[test]
    fn names_must_be_slugs_and_not_core_services() {
        assert!(validate_name("notes").is_ok());
        assert!(validate_name("my-app2").is_ok());
        for bad in [
            "",
            "-x",
            "Notes",
            "a_b",
            "a b",
            "a/b",
            "../x",
            &"a".repeat(41),
        ] {
            assert!(validate_name(bad).is_err(), "{bad}");
        }
        for core in ["pylon", "sharkfin", "hive", "flow", "combine", "scope"] {
            let e = validate_name(core).unwrap_err();
            assert!(e.contains("core service"), "{e}");
        }
    }

    #[test]
    fn images_must_be_pinned() {
        for ok in [
            "ghcr.io/acme/notes:1.2.0",
            "notes:v1",
            "localhost:5000/notes:1.0",
            &format!("ghcr.io/acme/notes@sha256:{}", "a".repeat(64)),
            &format!("ghcr.io/acme/notes:1.0@sha256:{}", "0".repeat(64)),
            &format!("localhost:5000/notes:1.0@sha256:{}", "0".repeat(64)),
            &format!("localhost:5000/notes@sha256:{}", "0".repeat(64)),
            &format!("ghcr.io/acme/notes:latest@sha256:{}", "0".repeat(64)),
        ] {
            assert!(validate_image(ok).is_ok(), "{ok}");
        }
        for bad in [
            "notes",
            "ghcr.io/acme/notes",
            "ghcr.io/acme/notes:latest",
            "localhost:5000/notes",
            "notes:",
            "notes:1 0",
            "ghcr.io/acme/notes@sha256:abc",
            &format!("ghcr.io/acme/notes@sha256:{}", "A".repeat(64)),
            "ghcr.io/acme/notes:1.0@sha256:abc",
            "ghcr.io/acme/notes:1.0@",
            &format!("ghcr.io/acme/notes:1.0@sha256:{}", "a".repeat(63)),
            &format!("ghcr.io/acme/notes:1.0@sha256:{}", "a".repeat(65)),
            &format!("ghcr.io/acme/notes:1.0@sha256:{}", "A".repeat(64)),
            &format!("ghcr.io/acme/notes:1.0@sha512:{}", "a".repeat(64)),
            &format!("ghcr.io/acme/notes:@sha256:{}", "a".repeat(64)),
            &format!("ghcr.io/acme/notes:-1@sha256:{}", "a".repeat(64)),
            &format!("ghcr.io/acme/@sha256:{}", "a".repeat(64)),
            &format!("@sha256:{}", "a".repeat(64)),
            &format!("notes:1.0@sha256:{0}@sha256:{0}", "a".repeat(64)),
        ] {
            assert!(validate_image(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn platform_must_match_the_engine() {
        let mut info = EngineInfo {
            os: "linux".into(),
            arch: "arm64".into(),
            ..Default::default()
        };
        assert!(check_platform(&["linux/arm64/v8".into()], &info).is_ok());
        assert!(check_platform(&["linux/amd64".into(), "linux/arm64".into()], &info).is_ok());
        let e = check_platform(&["linux/amd64".into()], &info).unwrap_err();
        assert!(e.contains("linux/arm64"), "{e}");
        info.arch = "amd64".into();
        assert!(check_platform(&["linux/amd64".into()], &info).is_ok());
        assert!(check_platform(&["linux/amd6".into()], &info).is_err());
    }

    #[test]
    fn random32_is_64_lowercase_hex_and_random() {
        let a = random32();
        assert_eq!(a.len(), 64);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
        assert_ne!(a, random32());
    }

    #[test]
    fn oidc_placeholders_are_substituted() {
        let c = ctx();
        assert_eq!(
            substitute_placeholders(
                "iss=${WORKFORT_OIDC_ISSUER} aud=${WORKFORT_OIDC_AUDIENCE}",
                &c
            ),
            "iss=http://127.0.0.1:16180 aud=workfort-local"
        );
        assert_eq!(
            substitute_placeholders("${WORKFORT_OIDC_JWKS_URL}", &c),
            "http://pylon:18000/.well-known/jwks.json"
        );
        let fort = LocalFortEntry::new("http://127.0.0.1:16180/");
        assert_eq!(oidc_context(&fort, 18000), c);
    }

    #[test]
    fn assembles_env_volumes_labels_and_network() {
        let host = tempfile::tempdir().unwrap();
        let mut inputs = AppInstallInputs::default();
        inputs
            .binds
            .insert("media".into(), host.path().to_string_lossy().into());
        inputs.env.insert("SMTP_PASSWORD".into(), "hunter22".into());
        let a = assemble(&spec(true), &inputs, &ctx(), &|_| None).unwrap();
        let c = &a.container;
        assert_eq!(c.name, "workfort-app-notes");
        assert_eq!(c.labels.get(LABEL_LOCAL).map(String::as_str), Some("1"));
        assert_eq!(c.labels.get(LABEL_APP).map(String::as_str), Some("notes"));
        assert!(!c.labels.contains_key(super::super::LABEL_SERVICE));
        assert_eq!(
            c.network,
            NetworkAttach::Named {
                name: "workfort-local".into(),
                aliases: vec!["workfort-app-notes".into()]
            }
        );
        assert_eq!(c.restart_policy.as_deref(), Some("unless-stopped"));
        assert_eq!(c.env_value("OIDC_ISSUER"), Some("http://127.0.0.1:16180"));
        assert_eq!(c.env_value("OIDC_AUDIENCE"), Some("workfort-local"));
        assert_eq!(
            c.env_value("OIDC_JWKS_URL"),
            Some("http://pylon:18000/.well-known/jwks.json")
        );
        assert_eq!(c.env_value("LOG_LEVEL"), Some("info"));
        assert_eq!(c.env_value("SMTP_PASSWORD"), Some("hunter22"));
        let key = c.env_value("SESSION_KEY").unwrap();
        assert_eq!(key.len(), 64);

        assert_eq!(a.data_volumes, vec!["workfort-app-notes-data".to_string()]);
        assert_eq!(c.mounts.len(), 2);
        assert_eq!(
            c.mounts[0],
            MountSpec::volume("workfort-app-notes-data", "/data", false)
        );
        assert_eq!(c.mounts[1].kind, MountKind::Bind);
        assert_eq!(c.mounts[1].target, "/media");
        assert!(c.mounts[1].read_only);

        let keys: Vec<&str> = a.secrets.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            keys,
            vec!["app.notes.env.SESSION_KEY", "app.notes.env.SMTP_PASSWORD"]
        );
        // Secret values never show in Debug output.
        let dbg = format!("{a:?} {inputs:?}");
        assert!(!dbg.contains(key) && !dbg.contains("hunter22"), "{dbg}");
    }

    #[test]
    fn bind_volumes_respect_required_and_need_existing_absolute_dirs() {
        let s = spec(true);
        let e = assemble(&s, &AppInstallInputs::default(), &ctx(), &|_| None).unwrap_err();
        assert!(e.contains("media"), "{e}");

        // Optional and empty: no mount.
        let a = assemble(&spec(false), &AppInstallInputs::default(), &ctx(), &|_| {
            None
        })
        .unwrap();
        assert_eq!(a.container.mounts.len(), 1);

        for bad in ["relative/dir", "/definitely/not/here/xyz", "/tmp/../etc"] {
            let mut i = AppInstallInputs::default();
            i.binds.insert("media".into(), bad.into());
            assert!(assemble(&s, &i, &ctx(), &|_| None).is_err(), "{bad}");
        }
    }

    #[test]
    fn required_env_and_unknown_placeholders_are_rejected() {
        let mut s = spec(false);
        s.container.env.push(AppEnvVar {
            required: true,
            ..env("API_TOKEN")
        });
        let e = assemble(&s, &AppInstallInputs::default(), &ctx(), &|_| None).unwrap_err();
        assert!(e.contains("API_TOKEN"), "{e}");

        let mut s = spec(false);
        s.container.env.push(AppEnvVar {
            default: Some("${WORKFORT_SOMETHING}".into()),
            ..env("X")
        });
        assert!(assemble(&s, &AppInstallInputs::default(), &ctx(), &|_| None).is_err());
    }

    #[test]
    fn stored_secrets_are_kept_on_reinstall() {
        let stored = |k: &str| (k == "app.notes.env.SESSION_KEY").then(|| "kept-value".to_string());
        let a = assemble(&spec(false), &AppInstallInputs::default(), &ctx(), &stored).unwrap();
        assert_eq!(a.container.env_value("SESSION_KEY"), Some("kept-value"));
    }

    #[test]
    fn spec_validation() {
        let mut s = spec(false);
        s.container.image = "ghcr.io/acme/notes:latest".into();
        assert!(validate_spec(&s).is_err());
        let mut s = spec(false);
        s.name = "flow".into();
        assert!(validate_spec(&s).is_err());
        let mut s = spec(false);
        s.container.volumes[1].mount_path = "/data".into();
        assert!(validate_spec(&s).is_err());
        let mut s = spec(false);
        s.container.env.push(env("1BAD"));
        assert!(validate_spec(&s).is_err());
        let mut s = spec(false);
        s.container.port = 0;
        assert!(validate_spec(&s).is_err());
    }

    #[test]
    fn redact_hides_secret_values() {
        assert_eq!(
            redact("token=abcd1234 ok", &["abcd1234".into(), "x".into()]),
            "token=[redacted] ok"
        );
    }

    #[test]
    fn spec_deserializes_from_the_catalog_shape() {
        let s: AppInstallSpec = serde_json::from_value(serde_json::json!({
            "name": "notes", "label": "Notes", "version": "1.0.0",
            "container": {
                "image": "ghcr.io/acme/notes:1.0.0", "platforms": ["linux/amd64"], "port": 80,
                "health_path": "/ui/health",
                "volumes": [{"name": "data", "mount_path": "/data", "kind": "data", "read_only": false, "required": true, "description": "d"}],
                "env": [{"name": "K", "required": true, "secret": true, "generate": "random32", "description": "k"}]
            }
        }))
        .unwrap();
        assert_eq!(s.container.volumes[0].kind, VolumeKind::Data);
        assert_eq!(s.container.env[0].generate.as_deref(), Some("random32"));
    }

    #[tokio::test]
    async fn install_runs_the_container_and_stores_secrets() {
        let h = harness();
        let p = probe(3);
        let r = h
            .mgr
            .install(&spec(false), &AppInstallInputs::default(), &ctx(), &p)
            .await
            .unwrap();
        assert_eq!(r.url, "http://workfort-app-notes:8080");
        assert_eq!(p.calls.load(Ordering::SeqCst), 3);

        let calls = h.engine.calls();
        assert!(
            calls.contains(&"pull ghcr.io/acme/notes:1.2.0".to_string()),
            "{calls:?}"
        );
        assert!(calls.contains(&"create_volume workfort-app-notes-data".to_string()));
        assert!(calls.contains(&"start workfort-app-notes".to_string()));
        h.engine.with(|s| {
            let labels = &s.volumes["workfort-app-notes-data"];
            assert_eq!(labels.get(LABEL_APP).map(String::as_str), Some("notes"));
            assert_eq!(labels.get(LABEL_LOCAL).map(String::as_str), Some("1"));
        });

        let created = h.engine.created("workfort-app-notes");
        let key = created.env_value("SESSION_KEY").unwrap().to_string();
        assert_eq!(
            h.secrets
                .get("app.notes.env.SESSION_KEY")
                .unwrap()
                .as_deref(),
            Some(key.as_str())
        );
        // The record never holds secret values.
        let rec = std::fs::read_to_string(h.paths.dir.join("apps/notes.json")).unwrap();
        assert!(!rec.contains(&key));
        assert!(rec.contains("app.notes.env.SESSION_KEY"));

        let list = h.mgr.list().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].state, "running");
        assert_eq!(list[0].label, "Notes");
        assert_eq!(
            list[0].url.as_deref(),
            Some("http://workfort-app-notes:8080")
        );

        // Reinstall keeps the generated secret.
        h.mgr
            .install(
                &spec(false),
                &AppInstallInputs::default(),
                &ctx(),
                &probe(1),
            )
            .await
            .unwrap();
        let again = h.engine.created("workfort-app-notes");
        assert_eq!(again.env_value("SESSION_KEY"), Some(key.as_str()));
    }

    #[tokio::test]
    async fn a_tag_with_a_digest_reaches_the_engine_whole_and_is_pulled_once() {
        let h = harness();
        let image = format!("ghcr.io/acme/notes:1.2.0@sha256:{}", "a".repeat(64));
        let mut s = spec(false);
        s.container.image = image.clone();
        for _ in 0..2 {
            h.mgr
                .install(&s, &AppInstallInputs::default(), &ctx(), &probe(1))
                .await
                .unwrap();
            assert_eq!(h.engine.created("workfort-app-notes").image, image);
            h.mgr.uninstall("notes", false).await.unwrap();
        }
        let pull = format!("pull {image}");
        let pulls = h.engine.calls().iter().filter(|c| **c == pull).count();
        assert_eq!(pulls, 1);
    }

    #[tokio::test]
    async fn install_checks_platform_network_and_readiness() {
        let h = harness();
        h.engine.with(|s| s.info.arch = "arm64".into());
        let mut s = spec(false);
        s.container.platforms = vec!["linux/amd64".into()];
        let e = h
            .mgr
            .install(&s, &AppInstallInputs::default(), &ctx(), &probe(1))
            .await
            .unwrap_err();
        assert!(e.contains("linux/arm64"), "{e}");
        assert!(h.engine.with(|s| s.created.is_empty()));

        let h = harness();
        h.engine.with(|s| s.networks.clear());
        let e = h
            .mgr
            .install(
                &spec(false),
                &AppInstallInputs::default(),
                &ctx(),
                &probe(1),
            )
            .await
            .unwrap_err();
        assert!(e.contains("not running"), "{e}");

        // Never ready: times out with the (redacted) log tail.
        let h = harness();
        let mut inputs = AppInstallInputs::default();
        inputs
            .env
            .insert("SMTP_PASSWORD".into(), "pa55word!".into());
        h.engine.with(|s| {
            s.logs.insert(
                "workfort-app-notes".into(),
                vec!["login with pa55word! failed".into()],
            )
        });
        let e = h
            .mgr
            .install(&spec(false), &inputs, &ctx(), &probe(usize::MAX))
            .await
            .unwrap_err();
        assert!(e.contains("did not answer /ui/health"), "{e}");
        assert!(!e.contains("pa55word!"), "{e}");
        assert!(e.contains("[redacted]"), "{e}");
        // A failed install can still be uninstalled.
        assert_eq!(h.mgr.list().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn start_stop_logs_and_status() {
        let h = harness();
        let mut inputs = AppInstallInputs::default();
        inputs
            .env
            .insert("SMTP_PASSWORD".into(), "s3cretvalue".into());
        h.mgr
            .install(&spec(false), &inputs, &ctx(), &probe(1))
            .await
            .unwrap();
        assert_eq!(h.mgr.stop("notes").await.unwrap().state, "stopped");
        assert_eq!(h.mgr.start("notes").await.unwrap().state, "running");
        h.engine.with(|s| {
            s.logs.insert(
                "workfort-app-notes".into(),
                vec!["a".into(), "using s3cretvalue".into(), "c".into()],
            )
        });
        let logs = h.mgr.logs("notes", 2).await.unwrap();
        assert_eq!(logs, "using [redacted]\nc");
        assert!(h.mgr.status("other").await.is_err());
        assert!(h.mgr.logs("../etc", 10).await.is_err());
    }

    #[tokio::test]
    async fn uninstall_removes_container_secrets_record_and_optionally_data() {
        let h = harness();
        let mut inputs = AppInstallInputs::default();
        inputs.env.insert("SMTP_PASSWORD".into(), "pw-1234".into());
        h.mgr
            .install(&spec(false), &inputs, &ctx(), &probe(1))
            .await
            .unwrap();
        h.mgr.uninstall("notes", false).await.unwrap();
        h.engine.with(|s| {
            assert!(!s.containers.contains_key("workfort-app-notes"));
            assert!(s.volumes.contains_key("workfort-app-notes-data"));
        });
        for k in ["app.notes.env.SESSION_KEY", "app.notes.env.SMTP_PASSWORD"] {
            assert_eq!(h.secrets.get(k).unwrap(), None, "{k}");
        }
        assert!(!h.paths.dir.join("apps/notes.json").exists());
        assert!(h.mgr.list().await.unwrap().is_empty());

        h.mgr
            .install(&spec(false), &inputs, &ctx(), &probe(1))
            .await
            .unwrap();
        h.mgr.uninstall("notes", true).await.unwrap();
        h.engine
            .with(|s| assert!(!s.volumes.contains_key("workfort-app-notes-data")));
        assert!(std::fs::read_dir(h.paths.secrets_dir())
            .map(|d| d.count() == 0)
            .unwrap_or(true));
        // Idempotent.
        h.mgr.uninstall("notes", true).await.unwrap();
    }

    #[tokio::test]
    async fn forget_all_deletes_every_app_secret_and_record() {
        let h = harness();
        h.mgr
            .install(
                &spec(false),
                &AppInstallInputs::default(),
                &ctx(),
                &probe(1),
            )
            .await
            .unwrap();
        assert!(h
            .secrets
            .get("app.notes.env.SESSION_KEY")
            .unwrap()
            .is_some());
        forget_all(&h.paths, &h.secrets).unwrap();
        assert_eq!(h.secrets.get("app.notes.env.SESSION_KEY").unwrap(), None);
        assert!(load_records(&h.paths).unwrap().is_empty());
    }
}
