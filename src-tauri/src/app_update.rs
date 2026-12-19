//! Scope Desktop update checker (#scope#1356).
//!
//! - Asks GitHub for the latest stable release of Scope
//!   (`/repos/Work-Fort/Scope/releases/latest`, which already skips drafts and
//!   prereleases; both are checked again here) and compares its tag with this
//!   build's version.
//! - Runs a few seconds after startup, then every 6 hours, and on demand from
//!   Settings > About (`check_for_app_update`).
//! - Every change of the state is emitted as [`UPDATE_EVENT`] so the shell's
//!   floating card, Settings > About and the tray menu stay in sync.
//! - Offline, network and rate-limit failures are never shown as errors: the
//!   state only carries a short `last_error` code that the manual check turns
//!   into a muted "Unable to check right now".
//! - `dismissed_version` and `last_checked_at` live in `app-update.json` in the
//!   app config directory, so dismissing `vX.Y.Z` does not nag again until a
//!   newer version is published.

use semver::Version;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Latest stable release of Scope on GitHub.
pub const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/Work-Fort/Scope/releases/latest";

/// Emitted to the webview with the new [`AppUpdateState`] whenever it changes.
pub const UPDATE_EVENT: &str = "workfort://app-update";

/// First automatic check, after startup has settled.
const STARTUP_DELAY: Duration = Duration::from_secs(8);
/// Automatic checks after the first one.
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// One check never hangs longer than this.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

const STATE_FILE: &str = "app-update.json";

/// Version of unstamped local builds (`src-tauri/Cargo.toml`); release builds
/// stamp the tag into it or set `SCOPE_VERSION`.
const DEV_PLACEHOLDER_VERSION: &str = "0.1.0";

// ── Versions ────────────────────────────────────────────────────────

/// This build's version: `SCOPE_VERSION` at build time (AUR), else the
/// stamped crate version (GitHub release builds).
pub fn current_version() -> String {
    match option_env!("SCOPE_VERSION").map(str::trim) {
        Some(v) if !v.is_empty() => v.to_string(),
        _ => env!("CARGO_PKG_VERSION").to_string(),
    }
}

/// Parses `v1.2.3`, `1.2.3`, `1.2.3-rc.1`, and `git describe` output
/// (`v1.2.3-4-gabc1234[-dirty]`, which counts as `1.2.3`).
pub fn parse_version(raw: &str) -> Option<Version> {
    let s = raw.trim();
    let s = s.strip_prefix(['v', 'V']).unwrap_or(s);
    let s = s.strip_suffix("-dirty").unwrap_or(s);
    if let Ok(v) = Version::parse(s) {
        if !is_git_describe_suffix(&v.pre) {
            return Some(v);
        }
        return Some(Version::new(v.major, v.minor, v.patch));
    }
    None
}

/// `4-gabc1234`: commits ahead of a tag, which semver would read as a
/// prerelease (older than the tag).
fn is_git_describe_suffix(pre: &semver::Prerelease) -> bool {
    let mut parts = pre.as_str().splitn(2, '-');
    let (Some(count), Some(hash)) = (parts.next(), parts.next()) else {
        return false;
    };
    !count.is_empty()
        && count.bytes().all(|b| b.is_ascii_digit())
        && hash.len() > 1
        && hash.starts_with('g')
        && hash[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Whether `latest` (a release tag) is a stable version newer than `current`.
/// Unknown or development versions never see an update.
pub fn is_newer(latest: &str, current: &str) -> bool {
    let (Some(latest), Some(current)) = (parse_version(latest), parse_version(current)) else {
        return false;
    };
    latest.pre.is_empty() && latest > current
}

fn is_dev_build(current: &str) -> bool {
    parse_version(current).is_none() || current.trim() == DEV_PLACEHOLDER_VERSION
}

/// `v`-prefixed display form of a version or tag.
fn display_version(raw: &str) -> String {
    let s = raw.trim();
    match s.strip_prefix(['v', 'V']) {
        Some(rest) => format!("v{rest}"),
        None if parse_version(s).is_some() => format!("v{s}"),
        None => s.to_string(),
    }
}

// ── Releases ────────────────────────────────────────────────────────

/// The parts of a GitHub release the checker reads.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct GhRelease {
    pub tag_name: String,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<GhAsset>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GhAsset {
    pub name: String,
    pub browser_download_url: String,
}

/// The newest stable release, reduced to what the shell needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LatestRelease {
    /// `v`-prefixed version, e.g. `v0.45.0`.
    pub version: String,
    /// Release notes page.
    pub release_url: String,
    /// Installer for this platform, or the release page when there is none.
    pub download_url: String,
    /// File name of the installer, when one matched.
    pub asset_name: Option<String>,
}

/// The release as the checker sees it; drafts, prereleases and tags that are
/// not versions are ignored.
pub fn latest_release(release: &GhRelease, platform: &str, arch: &str) -> Option<LatestRelease> {
    if release.draft || release.prerelease {
        return None;
    }
    let version = parse_version(&release.tag_name)?;
    if !version.pre.is_empty() {
        return None;
    }
    let asset = select_asset(&release.assets, platform, arch);
    Some(LatestRelease {
        version: display_version(&release.tag_name),
        release_url: release.html_url.clone(),
        download_url: asset
            .map(|a| a.browser_download_url.clone())
            .unwrap_or_else(|| release.html_url.clone()),
        asset_name: asset.map(|a| a.name.clone()),
    })
}

/// This OS as the shell names it.
pub fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

/// The release asset for an OS and CPU (`std::env::consts::ARCH`), following
/// the release workflow's names (`workfort-desktop-macos-arm64.dmg`,
/// `workfort-desktop-windows-x64-setup.exe`, `…-windows-x64.msi`). Linux
/// installs through the AUR, so only an AppImage would match there.
pub fn select_asset<'a>(assets: &'a [GhAsset], platform: &str, arch: &str) -> Option<&'a GhAsset> {
    let lower = |a: &GhAsset| a.name.to_ascii_lowercase();
    let arch_tokens: &[&str] = match arch {
        "aarch64" | "arm64" => &["arm64", "aarch64"],
        "x86_64" | "x64" => &["x64", "x86_64", "amd64"],
        _ => &[],
    };
    let for_arch = |a: &GhAsset| {
        let name = lower(a);
        arch_tokens.iter().any(|t| name.contains(t)) || name.contains("universal")
    };
    let first = |suffix: &str| {
        let matching = || assets.iter().filter(move |a| lower(a).ends_with(suffix));
        matching()
            .find(|a| for_arch(a))
            .or_else(|| matching().next())
    };
    match platform {
        "macos" => first(".dmg"),
        "windows" => first("-setup.exe").or_else(|| first(".msi")),
        "linux" => first(".appimage"),
        _ => None,
    }
}

// ── Errors ──────────────────────────────────────────────────────────

/// Why a check found nothing; never shown as an error banner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckError {
    /// No connection to GitHub (offline, DNS, timeout).
    Offline,
    /// GitHub's anonymous API rate limit.
    RateLimited,
    /// Any other answer (5xx, no releases yet, unreadable JSON).
    Unavailable,
}

/// Classifies a non-success GitHub answer.
pub fn classify_status(status: u16, ratelimit_remaining: Option<&str>) -> CheckError {
    match status {
        429 => CheckError::RateLimited,
        403 if ratelimit_remaining.map(str::trim) == Some("0") => CheckError::RateLimited,
        _ => CheckError::Unavailable,
    }
}

/// Fetches and parses the latest release from `url`.
pub async fn fetch_latest(
    client: &reqwest::Client,
    url: &str,
    platform: &str,
    arch: &str,
) -> Result<Option<LatestRelease>, CheckError> {
    let resp = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|e| {
            log::debug!("update check: {e}");
            CheckError::Offline
        })?;
    let status = resp.status();
    if !status.is_success() {
        let remaining = resp
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        log::debug!("update check: GitHub answered {status}");
        return Err(classify_status(status.as_u16(), remaining.as_deref()));
    }
    let release: GhRelease = resp.json().await.map_err(|e| {
        log::debug!("update check: unreadable release: {e}");
        CheckError::Unavailable
    })?;
    Ok(latest_release(&release, platform, arch))
}

// ── Persistence ─────────────────────────────────────────────────────

/// What survives a restart.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Persisted {
    /// The latest version the user dismissed the update card for.
    #[serde(default)]
    pub dismissed_version: Option<String>,
    /// Last finished check, Unix milliseconds.
    #[serde(default)]
    pub last_checked_at: Option<i64>,
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join(STATE_FILE)
}

/// Reads the saved state; a missing or invalid file gives the defaults.
pub fn read_persisted(dir: &Path) -> Persisted {
    match std::fs::read(state_path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log::warn!("ignoring invalid {STATE_FILE}: {e}");
            Persisted::default()
        }),
        Err(_) => Persisted::default(),
    }
}

/// Writes the saved state atomically (temporary file, then rename).
pub fn write_persisted(dir: &Path, persisted: &Persisted) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let path = state_path(dir);
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(persisted).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("replace {}: {e}", path.display()))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── State ───────────────────────────────────────────────────────────

/// What the shell and the tray show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppUpdateState {
    /// This build, `v`-prefixed when it is a version.
    pub current_version: String,
    /// `linux`, `macos` or `windows`.
    pub platform: &'static str,
    /// Newest stable release, once a check succeeded.
    pub latest: Option<LatestRelease>,
    /// `latest` is newer than this build.
    pub update_available: bool,
    /// The user dismissed the card for `latest`.
    pub dismissed: bool,
    pub dismissed_version: Option<String>,
    /// A check is running.
    pub checking: bool,
    /// Last finished check, Unix milliseconds.
    pub last_checked_at: Option<i64>,
    /// Why the last check found nothing (cleared by the next success).
    pub last_error: Option<CheckError>,
}

#[derive(Debug, Default)]
struct Inner {
    persisted: Persisted,
    latest: Option<LatestRelease>,
    checking: bool,
    last_error: Option<CheckError>,
}

/// Builds the view from the checker's state (pure, for the tests).
fn view(inner: &Inner, current: &str, platform: &'static str) -> AppUpdateState {
    let update_available = !is_dev_build(current)
        && inner
            .latest
            .as_ref()
            .is_some_and(|l| is_newer(&l.version, current));
    let dismissed = match (&inner.latest, &inner.persisted.dismissed_version) {
        (Some(latest), Some(dismissed)) => parse_version(&latest.version)
            .zip(parse_version(dismissed))
            .is_some_and(|(l, d)| l <= d),
        _ => false,
    };
    AppUpdateState {
        current_version: display_version(current),
        platform,
        latest: inner.latest.clone(),
        update_available,
        dismissed,
        dismissed_version: inner.persisted.dismissed_version.clone(),
        checking: inner.checking,
        last_checked_at: inner.persisted.last_checked_at,
        last_error: inner.last_error,
    }
}

/// The checker, shared by the timer, the commands and the tray.
pub struct AppUpdateManager {
    config_dir: PathBuf,
    url: String,
    current: String,
    client: reqwest::Client,
    inner: Mutex<Inner>,
    /// Serializes checks (manual and timed) without holding `inner`.
    running: tokio::sync::Mutex<()>,
}

impl AppUpdateManager {
    pub fn new(config_dir: PathBuf) -> Self {
        Self::with_source(
            config_dir,
            RELEASES_LATEST_URL.to_string(),
            current_version(),
        )
    }

    fn with_source(config_dir: PathBuf, url: String, current: String) -> Self {
        let persisted = read_persisted(&config_dir);
        let client = reqwest::Client::builder()
            .user_agent(format!("WorkFort-Desktop/{}", display_version(&current)))
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            config_dir,
            url,
            current,
            client,
            inner: Mutex::new(Inner {
                persisted,
                ..Inner::default()
            }),
            running: tokio::sync::Mutex::new(()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn state(&self) -> AppUpdateState {
        view(&self.lock(), &self.current, platform())
    }

    /// Runs one check; `on_change` sees the state when it starts and ends.
    pub async fn check(&self, on_change: impl Fn(&AppUpdateState)) -> AppUpdateState {
        let _running = self.running.lock().await;
        self.lock().checking = true;
        on_change(&self.state());

        let result =
            fetch_latest(&self.client, &self.url, platform(), std::env::consts::ARCH).await;
        let persisted = {
            let mut inner = self.lock();
            inner.checking = false;
            match result {
                Ok(latest) => {
                    inner.latest = latest;
                    inner.last_error = None;
                    inner.persisted.last_checked_at = Some(now_ms());
                }
                // Keep the last known release: offline does not hide an update.
                Err(e) => inner.last_error = Some(e),
            }
            inner.persisted.clone()
        };
        if let Err(e) = write_persisted(&self.config_dir, &persisted) {
            log::warn!("update check: {e}");
        }
        let state = self.state();
        on_change(&state);
        state
    }

    /// Dismisses the card for `version` (default: the latest release).
    pub fn dismiss(&self, version: Option<String>) -> Result<AppUpdateState, String> {
        let persisted = {
            let mut inner = self.lock();
            let version = version
                .filter(|v| parse_version(v).is_some())
                .or_else(|| inner.latest.as_ref().map(|l| l.version.clone()))
                .ok_or("no update to dismiss")?;
            inner.persisted.dismissed_version = Some(display_version(&version));
            inner.persisted.clone()
        };
        write_persisted(&self.config_dir, &persisted)?;
        Ok(self.state())
    }
}

// ── Runtime ─────────────────────────────────────────────────────────

/// Tells the webview and the tray about a new state.
fn publish<R: Runtime>(app: &AppHandle<R>, state: &AppUpdateState) {
    if let Err(e) = app.emit(UPDATE_EVENT, state) {
        log::warn!("failed to emit {UPDATE_EVENT}: {e}");
    }
    let available = state.latest.as_ref().filter(|_| state.update_available);
    crate::tray::set_update_entry(app, available.map(|l| l.version.as_str()));
}

async fn run_check<R: Runtime>(app: &AppHandle<R>) -> Option<AppUpdateState> {
    let manager = app.try_state::<AppUpdateManager>()?;
    Some(manager.check(|s| publish(app, s)).await)
}

/// Starts the automatic checks: shortly after startup, then every 6 hours.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        loop {
            run_check(&app).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

#[tauri::command]
pub fn get_app_update_state(state: State<'_, AppUpdateManager>) -> AppUpdateState {
    state.state()
}

/// "Check for updates": failures come back in `last_error`, never as an error.
#[tauri::command]
pub async fn check_for_app_update(app: AppHandle) -> Result<AppUpdateState, String> {
    run_check(&app)
        .await
        .ok_or_else(|| "update checker unavailable".to_string())
}

#[tauri::command]
pub fn dismiss_app_update(
    app: AppHandle,
    version: Option<String>,
    state: State<'_, AppUpdateManager>,
) -> Result<AppUpdateState, String> {
    let next = state.dismiss(version)?;
    publish(&app, &next);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> GhAsset {
        GhAsset {
            name: name.into(),
            browser_download_url: format!(
                "https://github.com/Work-Fort/Scope/releases/download/v0.45.0/{name}"
            ),
        }
    }

    fn release(tag: &str) -> GhRelease {
        GhRelease {
            tag_name: tag.into(),
            html_url: format!("https://github.com/Work-Fort/Scope/releases/tag/{tag}"),
            draft: false,
            prerelease: false,
            assets: vec![
                asset("workfort-desktop-macos-arm64.dmg"),
                asset("workfort-desktop-macos-x64.dmg"),
                asset("workfort-desktop-windows-x64.msi"),
                asset("workfort-desktop-windows-x64-setup.exe"),
                asset("scope-server-linux-amd64"),
            ],
        }
    }

    #[test]
    fn parses_tags_and_git_describe() {
        assert_eq!(parse_version("v1.2.3"), Some(Version::new(1, 2, 3)));
        assert_eq!(parse_version(" 1.2.3 "), Some(Version::new(1, 2, 3)));
        assert_eq!(parse_version("V0.45.0"), Some(Version::new(0, 45, 0)));
        assert_eq!(
            parse_version("v0.45.0-3-gabc1234"),
            Some(Version::new(0, 45, 0))
        );
        assert_eq!(
            parse_version("v0.45.0-3-gabc1234-dirty"),
            Some(Version::new(0, 45, 0))
        );
        assert_eq!(parse_version("v0.45.0-dirty"), Some(Version::new(0, 45, 0)));
        assert!(!parse_version("v1.0.0-rc.1").unwrap().pre.is_empty());
        assert_eq!(parse_version("dev"), None);
        assert_eq!(parse_version("abc1234"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn newer_compares_major_minor_patch() {
        assert!(is_newer("v1.0.0", "v0.99.99"));
        assert!(is_newer("v0.46.0", "v0.45.9"));
        assert!(is_newer("v0.45.1", "v0.45.0"));
        assert!(is_newer("0.45.1", "v0.45.0"));
        assert!(is_newer("v0.45.1", "0.45.0"));
        // Equal and older never.
        assert!(!is_newer("v0.45.0", "v0.45.0"));
        assert!(!is_newer("v0.44.9", "v0.45.0"));
        assert!(!is_newer("v0.45.0", "v1.0.0"));
        // Prereleases are never offered; a prerelease build sees its release.
        assert!(!is_newer("v0.46.0-rc.1", "v0.45.0"));
        assert!(is_newer("v0.46.0", "v0.46.0-rc.1"));
        // Commits past a tag are not older than the tag.
        assert!(!is_newer("v0.45.0", "v0.45.0-3-gabc1234"));
        // Unknown versions never.
        assert!(!is_newer("v0.46.0", "dev"));
        assert!(!is_newer("nightly", "v0.45.0"));
    }

    #[test]
    fn drafts_prereleases_and_odd_tags_are_ignored() {
        let mut r = release("v0.46.0");
        r.draft = true;
        assert_eq!(latest_release(&r, "linux", "x86_64"), None);
        let mut r = release("v0.46.0");
        r.prerelease = true;
        assert_eq!(latest_release(&r, "linux", "x86_64"), None);
        assert_eq!(
            latest_release(&release("v0.46.0-beta.2"), "linux", "x86_64"),
            None
        );
        assert_eq!(latest_release(&release("nightly"), "linux", "x86_64"), None);
        let latest = latest_release(&release("0.46.0"), "linux", "x86_64").unwrap();
        assert_eq!(latest.version, "v0.46.0");
    }

    #[test]
    fn picks_the_asset_for_each_os() {
        let r = release("v0.45.0");
        let pick = |p: &str, a: &str| select_asset(&r.assets, p, a).map(|a| a.name.as_str());
        assert_eq!(
            pick("macos", "aarch64"),
            Some("workfort-desktop-macos-arm64.dmg")
        );
        assert_eq!(
            pick("macos", "x86_64"),
            Some("workfort-desktop-macos-x64.dmg")
        );
        assert_eq!(
            pick("windows", "x86_64"),
            Some("workfort-desktop-windows-x64-setup.exe")
        );
        assert_eq!(pick("linux", "x86_64"), None);
        assert_eq!(pick("freebsd", "x86_64"), None);

        // MSI when there is no setup.exe; any dmg when no arch matches.
        let only = vec![
            asset("workfort-desktop-windows-x64.msi"),
            asset("WorkFort.dmg"),
        ];
        assert_eq!(
            select_asset(&only, "windows", "aarch64").map(|a| a.name.as_str()),
            Some("workfort-desktop-windows-x64.msi")
        );
        assert_eq!(
            select_asset(&only, "macos", "aarch64").map(|a| a.name.as_str()),
            Some("WorkFort.dmg")
        );
        let appimage = vec![asset("workfort_0.45.0_amd64.AppImage")];
        assert!(select_asset(&appimage, "linux", "x86_64").is_some());
    }

    #[test]
    fn download_falls_back_to_the_release_page() {
        let latest = latest_release(&release("v0.45.0"), "linux", "x86_64").unwrap();
        assert_eq!(
            latest.download_url,
            "https://github.com/Work-Fort/Scope/releases/tag/v0.45.0"
        );
        assert_eq!(latest.asset_name, None);
        let latest = latest_release(&release("v0.45.0"), "macos", "aarch64").unwrap();
        assert!(latest
            .download_url
            .ends_with("/workfort-desktop-macos-arm64.dmg"));
        assert_eq!(
            latest.asset_name.as_deref(),
            Some("workfort-desktop-macos-arm64.dmg")
        );
    }

    #[test]
    fn classifies_rate_limits() {
        assert_eq!(classify_status(403, Some("0")), CheckError::RateLimited);
        assert_eq!(classify_status(429, None), CheckError::RateLimited);
        assert_eq!(classify_status(403, Some("12")), CheckError::Unavailable);
        assert_eq!(classify_status(403, None), CheckError::Unavailable);
        assert_eq!(classify_status(404, None), CheckError::Unavailable);
        assert_eq!(classify_status(502, None), CheckError::Unavailable);
    }

    #[test]
    fn persisted_state_round_trips_and_tolerates_bad_files() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_persisted(dir.path()), Persisted::default());
        let nested = dir.path().join("config");
        let saved = Persisted {
            dismissed_version: Some("v0.45.0".into()),
            last_checked_at: Some(1_700_000_000_000),
        };
        write_persisted(&nested, &saved).unwrap();
        assert_eq!(read_persisted(&nested), saved);
        assert!(!nested.join("app-update.json.tmp").exists());
        std::fs::write(nested.join(STATE_FILE), b"not json").unwrap();
        assert_eq!(read_persisted(&nested), Persisted::default());
    }

    #[test]
    fn view_reports_updates_only_for_released_builds() {
        let latest = latest_release(&release("v0.46.0"), "linux", "x86_64");
        let inner = Inner {
            latest: latest.clone(),
            ..Inner::default()
        };
        let state = view(&inner, "v0.45.0", "linux");
        assert!(state.update_available);
        assert!(!state.dismissed);
        assert_eq!(state.current_version, "v0.45.0");
        assert!(!view(&inner, "0.46.0", "linux").update_available);
        // Unstamped local builds and `dev` never nag.
        assert!(!view(&inner, DEV_PLACEHOLDER_VERSION, "linux").update_available);
        assert!(!view(&inner, "dev", "linux").update_available);
        assert_eq!(view(&inner, "dev", "linux").current_version, "dev");
    }

    #[test]
    fn dismissal_holds_until_a_newer_release() {
        let mut inner = Inner {
            latest: latest_release(&release("v0.46.0"), "linux", "x86_64"),
            ..Inner::default()
        };
        inner.persisted.dismissed_version = Some("v0.46.0".into());
        assert!(view(&inner, "v0.45.0", "linux").dismissed);
        inner.latest = latest_release(&release("v0.46.1"), "linux", "x86_64");
        let state = view(&inner, "v0.45.0", "linux");
        assert!(state.update_available);
        assert!(!state.dismissed);
    }

    async fn serve(router: axum::Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        format!("http://{addr}/repos/Work-Fort/Scope/releases/latest")
    }

    fn manager(dir: &Path, url: String) -> AppUpdateManager {
        AppUpdateManager::with_source(dir.to_path_buf(), url, "v0.45.0".into())
    }

    #[tokio::test]
    async fn check_finds_an_update_and_dismissal_persists() {
        use axum::routing::get;
        let body = serde_json::json!({
            "tag_name": "v0.46.0",
            "html_url": "https://github.com/Work-Fort/Scope/releases/tag/v0.46.0",
            "draft": false,
            "prerelease": false,
            "assets": [{"name": "workfort-desktop-windows-x64-setup.exe",
                        "browser_download_url": "https://example.invalid/setup.exe"}]
        });
        let url = serve(axum::Router::new().route(
            "/repos/Work-Fort/Scope/releases/latest",
            get(move || {
                let body = body.clone();
                async move { axum::Json(body) }
            }),
        ))
        .await;
        let dir = tempfile::tempdir().unwrap();
        let m = manager(dir.path(), url.clone());
        let seen = Mutex::new(Vec::new());
        let state = m.check(|s| seen.lock().unwrap().push(s.checking)).await;
        assert_eq!(*seen.lock().unwrap(), vec![true, false]);
        assert!(state.update_available);
        assert_eq!(state.latest.as_ref().unwrap().version, "v0.46.0");
        assert!(state.last_checked_at.is_some());
        assert_eq!(state.last_error, None);

        let state = m.dismiss(None).unwrap();
        assert!(state.dismissed);
        assert_eq!(
            read_persisted(dir.path()).dismissed_version.as_deref(),
            Some("v0.46.0")
        );

        // A restart remembers the dismissal and the last check.
        let again = manager(dir.path(), url);
        assert_eq!(again.state().dismissed_version.as_deref(), Some("v0.46.0"));
        assert!(again.state().last_checked_at.is_some());
        assert!(again.check(|_| {}).await.dismissed);
    }

    #[tokio::test]
    async fn rate_limits_and_outages_are_quiet() {
        use axum::http::StatusCode;
        use axum::routing::get;
        let url = serve(axum::Router::new().route(
            "/repos/Work-Fort/Scope/releases/latest",
            get(|| async {
                (
                    StatusCode::FORBIDDEN,
                    [("x-ratelimit-remaining", "0")],
                    "rate limited",
                )
            }),
        ))
        .await;
        let dir = tempfile::tempdir().unwrap();
        let state = manager(dir.path(), url).check(|_| {}).await;
        assert_eq!(state.last_error, Some(CheckError::RateLimited));
        assert!(!state.update_available);
        assert!(!state.checking);
        assert_eq!(state.last_checked_at, None);

        let url = serve(axum::Router::new().route(
            "/repos/Work-Fort/Scope/releases/latest",
            get(|| async { (StatusCode::OK, "<html>not json") }),
        ))
        .await;
        let state = manager(dir.path(), url).check(|_| {}).await;
        assert_eq!(state.last_error, Some(CheckError::Unavailable));
    }

    #[tokio::test]
    async fn offline_keeps_the_last_known_release() {
        // Nothing listens on a port that was just freed.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let dir = tempfile::tempdir().unwrap();
        let m = manager(dir.path(), format!("http://{addr}/latest"));
        m.lock().latest = latest_release(&release("v0.46.0"), "linux", "x86_64");
        let state = m.check(|_| {}).await;
        assert_eq!(state.last_error, Some(CheckError::Offline));
        assert!(
            state.update_available,
            "offline does not hide a known update"
        );
    }

    #[test]
    fn dismiss_without_a_release_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let m = manager(dir.path(), "http://127.0.0.1:9/".into());
        assert!(m.dismiss(None).is_err());
        assert!(m
            .dismiss(Some("v0.46.0".into()))
            .unwrap()
            .dismissed_version
            .is_some());
    }

    #[test]
    fn current_version_is_set() {
        assert!(!current_version().is_empty());
        assert!(RELEASES_LATEST_URL.starts_with("https://api.github.com/repos/Work-Fort/Scope/"));
    }
}
