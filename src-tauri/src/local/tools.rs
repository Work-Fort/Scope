//! On-demand vendor CLI download (`local_download_tools`, `local_tools_status`).
//!
//! Vendor CLIs are never bundled (#workfort#661): `adjutant-tools-updater`
//! installs them into the `workfort-tools` volume when the user asks, off the
//! `workfort-local` network and without raw-network capabilities (#flow#375).

use super::bootstrap::labels;
use super::engine::{ContainerEngine, ContainerSpec, EngineError, MountSpec, NetworkAttach};
use super::manifest::StackManifest;
use super::network::{NetworkRuntime, HELPER_UID};
use super::LABEL_SERVICE;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

pub const UPDATER_CONTAINER: &str = "workfort-tools-updater";
const PREPARE_CONTAINER: &str = "workfort-tools-prepare";
const STATUS_CONTAINER: &str = "workfort-tools-status";
pub const RESULT_FILE: &str = "tools-updater-result.json";

/// Tools the app may ask for.
pub const KNOWN_TOOLS: [&str; 4] = ["claude", "claude-agent-acp", "agy", "copilot"];

/// Hardening of every helper container (#flow#375).
pub fn harden(spec: &mut ContainerSpec) {
    spec.network = NetworkAttach::Default;
    spec.cap_drop = vec!["NET_RAW".into(), "NET_ADMIN".into()];
    spec.security_opt = vec!["no-new-privileges".into()];
}

/// The tools a provider kind needs.
pub fn tools_for_kind(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "claude" => Some(&["claude", "claude-agent-acp"]),
        "antigravity" => Some(&["agy"]),
        "github_copilot" => Some(&["copilot"]),
        _ => None,
    }
}

/// Checks and de-duplicates a tool list, keeping its order.
pub fn normalize_tools(tools: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for t in tools {
        let t = t.trim();
        if t.is_empty() {
            continue;
        }
        if !KNOWN_TOOLS.contains(&t) {
            return Err(format!("unknown tool {t}"));
        }
        if !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    if out.is_empty() {
        return Err("choose at least one tool".into());
    }
    Ok(out)
}

pub fn updater_spec(m: &StackManifest, tools: &[String], net: &NetworkRuntime) -> ContainerSpec {
    let mut spec = ContainerSpec::new(UPDATER_CONTAINER, m.adjutant.tools_updater.reference());
    spec.labels = labels(&[(LABEL_SERVICE, "tools-updater")]);
    harden(&mut spec);
    spec.env = vec![
        ("TOOLS_ENABLED".into(), tools.join(",")),
        ("UPDATE_INTERVAL".into(), "0".into()),
        (
            "TOOLS_KEEP_VERSIONS".into(),
            m.tools.keep_versions.to_string(),
        ),
        ("ADJUTANT_TOOLS_DIR".into(), m.tools.mount.clone()),
    ];
    spec.mounts.push(MountSpec::volume(
        m.tools.volume.clone(),
        m.tools.mount.clone(),
        false,
    ));
    net.apply(&mut spec);
    spec
}

/// Runs `command` once in a short-lived container as `0:0` with `mount`
/// mounted at `/target`; the container is removed afterwards.
pub async fn run_as_root(
    engine: &dyn ContainerEngine,
    container: &str,
    image: &str,
    command: Vec<String>,
    mount: MountSpec,
    what: &str,
) -> Result<(), String> {
    let _ = engine.remove_container(container).await;
    let mut spec = ContainerSpec::new(container, image);
    spec.labels = labels(&[(LABEL_SERVICE, "prepare")]);
    harden(&mut spec);
    spec.user = Some("0:0".into());
    spec.entrypoint = Some(command);
    spec.mounts.push(mount);
    engine
        .create_container(&spec)
        .await
        .map_err(|e| e.to_string())?;
    let run = async {
        engine.start_container(container).await?;
        engine.wait_container(container).await
    }
    .await;
    let _ = engine.remove_container(container).await;
    match run {
        Ok(0) => Ok(()),
        Ok(code) => Err(format!("{what} failed ({code})")),
        Err(e) => Err(e.to_string()),
    }
}

/// Gives a volume and everything in it to uid 1000. A new volume belongs to
/// root, and so does what an engine copies into it from the image of the first
/// container that mounts it (the login keeper's `bin`). Links are not followed.
pub async fn chown_volume(
    engine: &dyn ContainerEngine,
    container: &str,
    image: &str,
    volume: &str,
) -> Result<(), String> {
    run_as_root(
        engine,
        container,
        image,
        vec![
            "chown".into(),
            "-hR".into(),
            format!("{HELPER_UID}:{HELPER_UID}"),
            "/target".into(),
        ],
        MountSpec::volume(volume, "/target", false),
        &format!("preparing {volume}"),
    )
    .await
}

/// Gives a host folder to uid 1000 as the container sees it (the host ID
/// differs on rootless Podman and with other users). The mode is not touched.
pub async fn chown_bind(
    engine: &dyn ContainerEngine,
    container: &str,
    image: &str,
    host_dir: &str,
) -> Result<(), String> {
    run_as_root(
        engine,
        container,
        image,
        vec![
            "chown".into(),
            format!("{HELPER_UID}:{HELPER_UID}"),
            "/target".into(),
        ],
        MountSpec::shared_bind(host_dir, "/target", false),
        "giving the folder to the keeper",
    )
    .await
}

/// Empties a host folder as root, in a container. Symbolic links inside go,
/// their targets stay (`find -delete` never follows them).
pub async fn empty_bind(
    engine: &dyn ContainerEngine,
    container: &str,
    image: &str,
    host_dir: &str,
) -> Result<(), String> {
    run_as_root(
        engine,
        container,
        image,
        vec![
            "find".into(),
            "/target".into(),
            "-mindepth".into(),
            "1".into(),
            "-delete".into(),
        ],
        MountSpec::shared_bind(host_dir, "/target", false),
        "emptying the folder",
    )
    .await
}

// ── tools-updater-result.json ───────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdaterResult {
    #[serde(default)]
    pub schema: Option<u32>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub tools: Vec<UpdaterTool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdaterTool {
    pub name: String,
    pub state: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
}

/// What went wrong, with a recovery the UI can offer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolError {
    /// `the proxy settings are missing or not valid`
    ProxySettingsInvalid,
    /// `the extra certificates are missing or not valid`
    ExtraCertificatesInvalid,
    /// `the proxy could not be reached or refused the connection`
    ProxyUnreachable,
    /// `a certificate is not trusted; the company's certificates may be missing`
    CertificateUntrusted,
    /// The run stopped before it finished (`finished_at` is `null`).
    Interrupted,
    /// Any other fixed reason.
    Failed { reason: String },
}

impl ToolError {
    pub fn from_reason(reason: &str) -> Self {
        match reason.trim() {
            "the proxy settings are missing or not valid" => ToolError::ProxySettingsInvalid,
            "the extra certificates are missing or not valid" => {
                ToolError::ExtraCertificatesInvalid
            }
            "the proxy could not be reached or refused the connection" => {
                ToolError::ProxyUnreachable
            }
            "a certificate is not trusted; the company's certificates may be missing" => {
                ToolError::CertificateUntrusted
            }
            other => ToolError::Failed {
                reason: other.to_string(),
            },
        }
    }

    /// Fixing it means changing the proxy or certificate settings.
    pub fn network_related(&self) -> bool {
        !matches!(self, ToolError::Interrupted | ToolError::Failed { .. })
    }

    pub fn recovery(&self) -> &'static str {
        match self {
            ToolError::ProxySettingsInvalid => {
                "Check the proxy address, user name and password in the network settings."
            }
            ToolError::ExtraCertificatesInvalid => {
                "Check the extra certificates in the network settings: they must be PEM certificates."
            }
            ToolError::ProxyUnreachable => {
                "The proxy could not be reached or refused the connection. Check its address and password, or ask your IT team whether it allows these downloads."
            }
            ToolError::CertificateUntrusted => {
                "A certificate was not trusted. Your network probably inspects TLS traffic: add your company's root certificates in the network settings."
            }
            ToolError::Interrupted => "The download was interrupted. Try again.",
            ToolError::Failed { .. } => "Try again. The tool log has the details.",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolReport {
    pub name: String,
    pub state: String,
    pub version: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ToolError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolsOutcome {
    pub ok: bool,
    pub interrupted: bool,
    pub finished_at: Option<String>,
    pub tools: Vec<ToolReport>,
    /// At least one failure needs the network settings changed.
    pub network_problem: bool,
}

/// Maps a result file to per-tool outcomes. `only` limits the report to the
/// tools that were asked for (the file lists every tool the updater knows).
pub fn interpret(result: &UpdaterResult, only: Option<&[String]>) -> ToolsOutcome {
    let interrupted = result.finished_at.is_none();
    let mut tools = Vec::new();
    for t in &result.tools {
        if let Some(only) = only {
            if !only.contains(&t.name) {
                continue;
            }
        } else if t.state == "skipped" {
            continue;
        }
        let error = match t.state.as_str() {
            "installed" | "updated" | "unchanged" => None,
            "failed" => Some(ToolError::from_reason(t.reason.as_deref().unwrap_or(""))),
            "skipped" => Some(ToolError::Failed {
                reason: t.reason.clone().unwrap_or_else(|| "skipped".into()),
            }),
            // pending / running in a finished file, or an interrupted run.
            _ => Some(ToolError::Interrupted),
        };
        tools.push(ToolReport {
            name: t.name.clone(),
            state: t.state.clone(),
            version: t.version.clone(),
            ok: error.is_none(),
            recovery: error.as_ref().map(|e| e.recovery().to_string()),
            error,
        });
    }
    let network_problem = tools
        .iter()
        .any(|t| t.error.as_ref().is_some_and(ToolError::network_related));
    ToolsOutcome {
        ok: !interrupted && tools.iter().all(|t| t.ok),
        interrupted,
        finished_at: result.finished_at.clone(),
        tools,
        network_problem,
    }
}

pub fn parse_result(bytes: &[u8]) -> Result<UpdaterResult, String> {
    serde_json::from_slice(bytes).map_err(|e| format!("invalid {RESULT_FILE}: {e}"))
}

// ── Running the updater ─────────────────────────────────────────────────

/// Volumes an updater runs on in this process.
fn running() -> &'static Mutex<HashSet<String>> {
    static R: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    R.get_or_init(Mutex::default)
}

/// Holds the volume while an updater runs on it.
pub struct UpdaterGuard {
    volume: String,
}

impl UpdaterGuard {
    pub fn acquire(volume: &str) -> Result<Self, String> {
        let mut r = running().lock().unwrap();
        if !r.insert(volume.to_string()) {
            return Err("the tools are already being downloaded".into());
        }
        Ok(Self {
            volume: volume.to_string(),
        })
    }
}

impl Drop for UpdaterGuard {
    fn drop(&mut self) {
        running().lock().unwrap().remove(&self.volume);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolsRun {
    pub exit_code: i64,
    pub outcome: Option<ToolsOutcome>,
    /// The end of the updater log when the run failed (never contains proxy passwords).
    pub log_tail: Option<String>,
}

/// Runs the updater once for `tools` and reports the result.
pub async fn download(
    engine: &dyn ContainerEngine,
    m: &StackManifest,
    tools: &[String],
    net: &NetworkRuntime,
) -> Result<ToolsRun, String> {
    let tools = normalize_tools(tools)?;
    let _guard = UpdaterGuard::acquire(&m.tools.volume)?;
    // An updater left running by an earlier app session holds the volume too.
    let existing = engine
        .list_containers(super::LABEL_SERVICE, "tools-updater")
        .await
        .map_err(|e| e.to_string())?;
    if existing.iter().any(|c| c.state == "running") {
        return Err("the tools are already being downloaded".into());
    }
    let image = m.adjutant.tools_updater.reference();
    if !engine
        .image_exists(&image)
        .await
        .map_err(|e| e.to_string())?
    {
        engine.pull_image(&image).await.map_err(|e| e.to_string())?;
    }
    if !engine
        .volume_exists(&m.tools.volume)
        .await
        .map_err(|e| e.to_string())?
    {
        engine
            .create_volume(&m.tools.volume, &labels(&[(LABEL_SERVICE, "tools")]))
            .await
            .map_err(|e| e.to_string())?;
    }
    chown_volume(engine, PREPARE_CONTAINER, &image, &m.tools.volume).await?;

    match engine.remove_container(UPDATER_CONTAINER).await {
        Ok(()) | Err(EngineError::NotFound(_)) => {}
        Err(e) => return Err(e.to_string()),
    }
    let spec = updater_spec(m, &tools, net);
    engine
        .create_container(&spec)
        .await
        .map_err(|e| e.to_string())?;
    let run = async {
        engine.start_container(UPDATER_CONTAINER).await?;
        engine.wait_container(UPDATER_CONTAINER).await
    }
    .await;
    let exit_code = match run {
        Ok(c) => c,
        Err(e) => {
            let _ = engine.remove_container(UPDATER_CONTAINER).await;
            return Err(e.to_string());
        }
    };
    let path = format!("{}/{RESULT_FILE}", m.tools.mount);
    let outcome = match engine.read_file(UPDATER_CONTAINER, &path).await {
        Ok(b) => Some(interpret(&parse_result(&b)?, Some(&tools))),
        Err(EngineError::NotFound(_)) => None,
        Err(e) => return Err(e.to_string()),
    };
    let ok = exit_code == 0 && outcome.as_ref().is_some_and(|o| o.ok);
    let log_tail = if ok {
        None
    } else {
        engine.logs(UPDATER_CONTAINER, 30).await.ok()
    };
    let _ = engine.remove_container(UPDATER_CONTAINER).await;
    Ok(ToolsRun {
        exit_code,
        outcome,
        log_tail,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolsStatus {
    pub running: bool,
    pub last: Option<ToolsOutcome>,
}

/// The last result, read from the tools volume without running the updater.
pub async fn status(
    engine: &dyn ContainerEngine,
    m: &StackManifest,
) -> Result<ToolsStatus, String> {
    let running_now = engine
        .list_containers(super::LABEL_SERVICE, "tools-updater")
        .await
        .map_err(|e| e.to_string())?
        .iter()
        .any(|c| c.state == "running");
    if !engine
        .volume_exists(&m.tools.volume)
        .await
        .map_err(|e| e.to_string())?
    {
        return Ok(ToolsStatus {
            running: running_now,
            last: None,
        });
    }
    let image = m.adjutant.tools_updater.reference();
    let image = if engine
        .image_exists(&image)
        .await
        .map_err(|e| e.to_string())?
    {
        image
    } else {
        // The file is read without starting the helper, so an earlier updater
        // version will do. Never pull just to look.
        match engine
            .list_images(super::engine::image_repo(&image))
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .next()
        {
            Some(i) => i.id,
            None => {
                return Ok(ToolsStatus {
                    running: running_now,
                    last: None,
                })
            }
        }
    };
    let _ = engine.remove_container(STATUS_CONTAINER).await;
    let mut spec = ContainerSpec::new(STATUS_CONTAINER, image);
    spec.labels = labels(&[(LABEL_SERVICE, "tools-status")]);
    harden(&mut spec);
    spec.entrypoint = Some(vec!["true".into()]);
    spec.mounts.push(MountSpec::volume(
        m.tools.volume.clone(),
        m.tools.mount.clone(),
        true,
    ));
    engine
        .create_container(&spec)
        .await
        .map_err(|e| e.to_string())?;
    let read = engine
        .read_file(
            STATUS_CONTAINER,
            &format!("{}/{RESULT_FILE}", m.tools.mount),
        )
        .await;
    let _ = engine.remove_container(STATUS_CONTAINER).await;
    let last = match read {
        Ok(b) => Some(interpret(&parse_result(&b)?, None)),
        Err(EngineError::NotFound(_)) => None,
        Err(e) => return Err(e.to_string()),
    };
    Ok(ToolsStatus {
        running: running_now,
        last,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use crate::local::manifest;
    use std::sync::Arc;

    fn result(finished: bool, tools: serde_json::Value) -> UpdaterResult {
        serde_json::from_value(serde_json::json!({
            "schema": 1,
            "started_at": "2026-12-16T01:21:43Z",
            "finished_at": if finished { serde_json::json!("2026-12-16T01:22:43Z") } else { serde_json::Value::Null },
            "tools": tools,
        }))
        .unwrap()
    }

    #[test]
    fn maps_fixed_reasons_to_actionable_errors() {
        let r = result(
            true,
            serde_json::json!([
                {"name": "claude", "state": "installed", "version": "2.1.348", "reason": null},
                {"name": "claude-agent-acp", "state": "failed", "version": null,
                 "reason": "a certificate is not trusted; the company's certificates may be missing"},
                {"name": "agy", "state": "failed", "version": "1.0",
                 "reason": "the proxy could not be reached or refused the connection"},
                {"name": "copilot", "state": "failed", "version": null, "reason": "exit code 3"},
                {"name": "sharkfin", "state": "skipped", "version": "0.69.1", "reason": "not selected in TOOLS_ENABLED"}
            ]),
        );
        let asked: Vec<String> = ["claude", "claude-agent-acp", "agy", "copilot"]
            .map(String::from)
            .to_vec();
        let o = interpret(&r, Some(&asked));
        assert!(!o.ok);
        assert!(!o.interrupted);
        assert!(o.network_problem);
        assert_eq!(o.tools.len(), 4, "unselected tools are left out");
        assert!(o.tools[0].ok);
        assert_eq!(o.tools[0].version.as_deref(), Some("2.1.348"));
        assert_eq!(o.tools[1].error, Some(ToolError::CertificateUntrusted));
        assert!(o.tools[1]
            .recovery
            .as_deref()
            .unwrap()
            .contains("root certificates"));
        assert_eq!(o.tools[2].error, Some(ToolError::ProxyUnreachable));
        assert_eq!(
            o.tools[3].error,
            Some(ToolError::Failed {
                reason: "exit code 3".into()
            })
        );

        assert_eq!(
            ToolError::from_reason("the proxy settings are missing or not valid"),
            ToolError::ProxySettingsInvalid
        );
        assert_eq!(
            ToolError::from_reason("the extra certificates are missing or not valid"),
            ToolError::ExtraCertificatesInvalid
        );
        assert!(ToolError::ProxySettingsInvalid.network_related());
        assert!(!ToolError::Interrupted.network_related());
    }

    #[test]
    fn unfinished_run_is_interrupted() {
        let r = result(
            false,
            serde_json::json!([
                {"name": "claude", "state": "installed", "version": "2", "reason": null},
                {"name": "agy", "state": "running", "version": null, "reason": null}
            ]),
        );
        let o = interpret(&r, None);
        assert!(o.interrupted);
        assert!(!o.ok);
        assert!(o.tools[0].ok);
        assert_eq!(o.tools[1].error, Some(ToolError::Interrupted));
        assert!(!o.network_problem);
    }

    #[test]
    fn tool_lists_are_checked() {
        assert_eq!(
            normalize_tools(&["claude".into(), "claude-agent-acp".into(), "claude".into()])
                .unwrap(),
            vec!["claude", "claude-agent-acp"]
        );
        assert!(normalize_tools(&["rm -rf".into()]).is_err());
        assert!(normalize_tools(&[]).is_err());
        assert_eq!(
            tools_for_kind("claude").unwrap(),
            ["claude", "claude-agent-acp"]
        );
        assert_eq!(tools_for_kind("github_copilot").unwrap(), ["copilot"]);
    }

    #[test]
    fn updater_container_is_hardened_and_off_the_workfort_network() {
        let m = manifest::embedded();
        let net = NetworkRuntime {
            volume: Some("workfort-network".into()),
            env: vec![(
                "ADJUTANT_PROXY_FILE".into(),
                "/run/workfort/network/proxy.env".into(),
            )],
        };
        let s = updater_spec(m, &["claude".into(), "claude-agent-acp".into()], &net);
        assert_eq!(s.image, "ghcr.io/work-fort/adjutant-tools-updater:v0.117.2");
        assert_eq!(s.network, NetworkAttach::Default);
        assert_eq!(s.cap_drop, vec!["NET_RAW", "NET_ADMIN"]);
        assert_eq!(s.security_opt, vec!["no-new-privileges"]);
        assert!(s.ports.is_empty());
        assert_eq!(
            s.env_value("TOOLS_ENABLED"),
            Some("claude,claude-agent-acp")
        );
        assert_eq!(s.env_value("UPDATE_INTERVAL"), Some("0"));
        assert_eq!(s.env_value("TOOLS_KEEP_VERSIONS"), Some("2"));
        assert_eq!(
            s.env_value("ADJUTANT_PROXY_FILE"),
            Some("/run/workfort/network/proxy.env")
        );
        assert!(s.mounts.contains(&MountSpec::volume(
            "workfort-tools",
            "/opt/workfort/tools",
            false
        )));
        assert!(s.mounts.contains(&MountSpec::volume(
            "workfort-network",
            "/run/workfort/network",
            true
        )));
    }

    /// Tests run in parallel; each uses its own tools volume for the guard.
    fn manifest_with_volume(volume: &str) -> &'static StackManifest {
        let mut m = manifest::embedded().clone();
        m.tools.volume = volume.into();
        Box::leak(Box::new(m))
    }

    fn finished_result_json() -> Vec<u8> {
        serde_json::json!({
            "schema": 1, "started_at": "a", "finished_at": "b",
            "tools": [{"name": "agy", "state": "updated", "version": "1.2", "reason": null}]
        })
        .to_string()
        .into_bytes()
    }

    #[tokio::test]
    async fn download_runs_once_and_reads_the_result() {
        let e = MockEngine::new();
        e.with(|s| {
            s.files.insert(
                (
                    UPDATER_CONTAINER.into(),
                    "/opt/workfort/tools/tools-updater-result.json".into(),
                ),
                finished_result_json(),
            );
        });
        let m = manifest_with_volume("tools-a");
        let run = download(&e, m, &["agy".into()], &NetworkRuntime::default())
            .await
            .unwrap();
        assert_eq!(run.exit_code, 0);
        let o = run.outcome.unwrap();
        assert!(o.ok);
        assert_eq!(o.tools[0].version.as_deref(), Some("1.2"));
        e.with(|s| {
            assert!(!s.containers.contains_key(UPDATER_CONTAINER));
            let prep = s
                .created
                .iter()
                .find(|c| c.name == PREPARE_CONTAINER)
                .unwrap();
            assert_eq!(
                prep.entrypoint.as_ref().unwrap(),
                &["chown", "-hR", "1000:1000", "/target"]
                    .map(String::from)
                    .to_vec()
            );
            assert_eq!(prep.network, NetworkAttach::Default);
        });
    }

    #[tokio::test]
    async fn concurrent_updaters_on_one_volume_are_refused() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let e = Arc::new(MockEngine {
            wait_gate: Some(gate.clone()),
            ..MockEngine::new()
        });
        e.with(|s| {
            s.files.insert(
                (
                    UPDATER_CONTAINER.into(),
                    "/opt/workfort/tools/tools-updater-result.json".into(),
                ),
                finished_result_json(),
            );
        });
        let m = manifest_with_volume("tools-b");
        let e1 = e.clone();
        let first = tokio::spawn(async move {
            download(&*e1, m, &["agy".into()], &NetworkRuntime::default()).await
        });
        // Let the first run reach its first wait.
        for _ in 0..50 {
            if e.calls().iter().any(|c| c.starts_with("wait ")) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let second = download(&*e, m, &["agy".into()], &NetworkRuntime::default()).await;
        assert!(second.unwrap_err().contains("already being downloaded"));
        // Release the chown wait and the updater wait.
        gate.notify_one();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        gate.notify_one();
        assert!(first.await.unwrap().unwrap().outcome.unwrap().ok);
        // The guard is released afterwards.
        assert!(UpdaterGuard::acquire("tools-b").is_ok());
    }

    #[tokio::test]
    async fn an_updater_from_an_earlier_session_blocks_a_new_one() {
        let e = MockEngine::new();
        let mut stale = ContainerSpec::new(UPDATER_CONTAINER, "x");
        stale.labels = labels(&[(LABEL_SERVICE, "tools-updater")]);
        e.create_container(&stale).await.unwrap();
        e.start_container(UPDATER_CONTAINER).await.unwrap();
        let err = download(
            &e,
            manifest_with_volume("tools-c"),
            &["agy".into()],
            &NetworkRuntime::default(),
        )
        .await
        .unwrap_err();
        assert!(err.contains("already"));
    }
}
