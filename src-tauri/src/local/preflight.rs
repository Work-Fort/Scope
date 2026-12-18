//! `local_preflight`: what the machine offers for a Local WorkFort. It runs
//! only when the user asks for it (#workfort-product#88): nothing here is
//! called at app start.

use super::engine::{ContainerEngine, EngineInfo};
use super::manifest::PortBlockSpec;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const GIB: u64 = 1 << 30;
/// Below this the stack runs, but slowly; warn.
pub const RAM_WARN_BYTES: u64 = 6 * GIB;
/// Below this run one agent at a time.
pub const RAM_LOW_BYTES: u64 = 8 * GIB;
/// Images, volumes and tool downloads need about this much.
pub const DISK_WARN_BYTES: u64 = 10 * GIB;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Linux,
    MacOs,
    Windows,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Platform::MacOs
        } else if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Linux
        }
    }
}

/// One place an engine socket may be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointCandidate {
    /// `unix:///…`, `npipe:////./pipe/…` or `tcp://…`.
    pub endpoint: String,
    /// Where the candidate came from (`DOCKER_HOST`, `Docker Desktop`, …).
    pub source: String,
}

/// What preflight needs from the environment, so tests can supply it.
#[derive(Debug, Clone, Default)]
pub struct HostEnv {
    pub vars: HashMap<String, String>,
    pub home: Option<PathBuf>,
    pub uid: Option<u32>,
}

impl HostEnv {
    pub fn current() -> Self {
        Self {
            vars: std::env::vars().collect(),
            home: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from),
            #[cfg(unix)]
            uid: Some(unsafe { libc::getuid() }),
            #[cfg(not(unix))]
            uid: None,
        }
    }

    fn var(&self, k: &str) -> Option<&str> {
        self.vars
            .get(k)
            .map(String::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
    }

    /// Upper- or lower-case variable (proxy variables come in both).
    fn var_any_case(&self, k: &str) -> Option<&str> {
        self.var(k).or_else(|| self.var(&k.to_lowercase()))
    }
}

/// Candidate engine endpoints, most specific first.
pub fn candidate_endpoints(platform: Platform, env: &HostEnv) -> Vec<EndpointCandidate> {
    let mut out = Vec::new();
    let mut push = |endpoint: String, source: &str| {
        if !out
            .iter()
            .any(|c: &EndpointCandidate| c.endpoint == endpoint)
        {
            out.push(EndpointCandidate {
                endpoint,
                source: source.into(),
            });
        }
    };
    if let Some(h) = env.var("DOCKER_HOST") {
        push(h.to_string(), "DOCKER_HOST");
    }
    let home = env.home.clone();
    let in_home = |rel: &str| {
        home.as_ref()
            .map(|h| format!("unix://{}", h.join(rel).display()))
    };
    match platform {
        Platform::Windows => {
            push("npipe:////./pipe/docker_engine".into(), "Docker Desktop");
            push(
                "npipe:////./pipe/podman-machine-default".into(),
                "Podman Desktop",
            );
        }
        Platform::MacOs => {
            if let Some(e) = in_home(".docker/run/docker.sock") {
                push(e, "Docker Desktop");
            }
            if let Some(e) = in_home(".orbstack/run/docker.sock") {
                push(e, "OrbStack");
            }
            if let Some(e) = in_home(".colima/default/docker.sock") {
                push(e, "Colima");
            }
            if let Some(e) = in_home(".colima/docker.sock") {
                push(e, "Colima");
            }
            if let Some(e) = in_home(".local/share/containers/podman/machine/podman.sock") {
                push(e, "Podman Desktop");
            }
            if let Some(e) = in_home(".local/share/containers/podman/machine/qemu/podman.sock") {
                push(e, "Podman Desktop");
            }
            push("unix:///var/run/docker.sock".into(), "Docker");
        }
        Platform::Linux => {
            push("unix:///var/run/docker.sock".into(), "Docker");
            if let Some(e) = in_home(".docker/desktop/docker.sock") {
                push(e, "Docker Desktop");
            }
            if let Some(rt) = env.var("XDG_RUNTIME_DIR") {
                push(
                    format!("unix://{rt}/podman/podman.sock"),
                    "Podman (rootless)",
                );
                push(format!("unix://{rt}/docker.sock"), "Docker (rootless)");
            }
            if let Some(uid) = env.uid {
                push(
                    format!("unix:///run/user/{uid}/podman/podman.sock"),
                    "Podman (rootless)",
                );
            }
            push("unix:///run/podman/podman.sock".into(), "Podman (rootful)");
            if let Some(e) = in_home(".colima/default/docker.sock") {
                push(e, "Colima");
            }
        }
    }
    out
}

/// Unix socket candidates that don't exist can be skipped without connecting.
pub fn endpoint_may_exist(endpoint: &str) -> bool {
    match endpoint.strip_prefix("unix://") {
        Some(path) => Path::new(path).exists(),
        None => true,
    }
}

/// How containers reach the host.
pub fn host_alias(flavor: &str) -> &'static str {
    if flavor == "podman" {
        "host.containers.internal"
    } else {
        "host.docker.internal"
    }
}

/// Where Flow finds the engine socket to spawn workers: on Linux the host
/// path; in the Docker Desktop / OrbStack / Colima / Podman machine VMs the
/// socket inside the VM.
pub fn engine_socket_bind_source(
    platform: Platform,
    flavor: &str,
    endpoint: &str,
) -> Option<String> {
    if !endpoint.starts_with("unix://") && !endpoint.starts_with("npipe://") {
        return None; // a TCP engine has no socket to mount
    }
    match platform {
        Platform::Linux => endpoint.strip_prefix("unix://").map(str::to_string),
        _ if flavor == "podman" => Some("/run/podman/podman.sock".into()),
        _ => Some("/var/run/docker.sock".into()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortBlock {
    pub base: u16,
    pub size: u16,
}

impl PortBlock {
    pub fn ports(&self) -> impl Iterator<Item = u16> {
        let base = self.base;
        (0..self.size).map(move |i| base + i)
    }
}

/// The first block whose ports are all free, avoiding reserved ports. A frozen
/// block (after init) is the only candidate.
pub fn select_port_block(
    spec: &PortBlockSpec,
    frozen: Option<u16>,
    is_free: impl Fn(u16) -> bool,
) -> Result<PortBlock, String> {
    let candidates: Vec<u16> = match frozen {
        Some(b) => vec![b],
        None => (0..spec.max_candidates)
            .filter_map(|i| spec.first_base.checked_add(i.checked_mul(spec.size)?))
            .collect(),
    };
    for base in candidates {
        let block = PortBlock {
            base,
            size: spec.size,
        };
        let Some(_) = base.checked_add(spec.size - 1) else {
            continue;
        };
        if block.ports().any(|p| spec.reserved.contains(&p)) {
            continue;
        }
        if block.ports().all(&is_free) {
            return Ok(block);
        }
        if frozen.is_some() {
            return Err(format!(
                "the Local WorkFort ports {}–{} are in use by another program; \
                 free them, or reset Local WorkFort to choose new ports",
                base,
                base + spec.size - 1
            ));
        }
    }
    Err("no free block of local ports was found".into())
}

/// Whether nothing listens on `127.0.0.1:port`.
pub fn loopback_port_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Resources {
    pub mem_total_bytes: u64,
    pub disk_free_bytes: Option<u64>,
    /// How many agents to run at once.
    pub concurrency_hint: u32,
    pub warnings: Vec<String>,
}

pub fn assess_resources(mem_total: u64, disk_free: Option<u64>) -> Resources {
    let mut warnings = Vec::new();
    let gib = mem_total / GIB;
    let concurrency_hint = if mem_total < RAM_LOW_BYTES {
        1
    } else {
        ((gib / 8) as u32 + 1).min(4)
    };
    if mem_total < RAM_WARN_BYTES {
        warnings.push(format!(
            "Only {:.1} GiB of memory is available to containers; Local WorkFort needs at least 6 GiB to run well.",
            mem_total as f64 / GIB as f64
        ));
    }
    if let Some(d) = disk_free {
        if d < DISK_WARN_BYTES {
            warnings.push(format!(
                "Only {:.1} GiB of disk space is free; Local WorkFort needs about 10 GiB.",
                d as f64 / GIB as f64
            ));
        }
    }
    Resources {
        mem_total_bytes: mem_total,
        disk_free_bytes: disk_free,
        concurrency_hint,
        warnings,
    }
}

/// Proxy settings found on this machine; credentials are never returned.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProxyEnv {
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub no_proxy: Option<String>,
    pub has_credentials: bool,
}

/// Removes `user:password@` from a proxy URL.
pub fn redact_proxy(url: &str) -> (String, bool) {
    match url::Url::parse(url) {
        Ok(mut u) if !u.username().is_empty() || u.password().is_some() => {
            let _ = u.set_username("");
            let _ = u.set_password(None);
            (u.to_string(), true)
        }
        Ok(u) => (u.to_string(), false),
        Err(_) => ("(not a valid URL)".into(), false),
    }
}

pub fn read_proxy_env(env: &HostEnv) -> ProxyEnv {
    let mut creds = false;
    let mut get = |k: &str| {
        env.var_any_case(k).map(|v| {
            let (r, c) = redact_proxy(v);
            creds |= c;
            r
        })
    };
    let http_proxy = get("HTTP_PROXY");
    let https_proxy = get("HTTPS_PROXY");
    ProxyEnv {
        http_proxy,
        https_proxy,
        no_proxy: env.var_any_case("NO_PROXY").map(str::to_string),
        has_credentials: creds,
    }
}

/// An extra CA bundle named by the environment.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CaBundle {
    pub source: String,
    pub path: String,
    pub certificates: usize,
}

const CA_VARS: [&str; 4] = [
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
];

/// Reads (never writes) the CA bundles the environment points at.
pub fn read_ca_bundles(env: &HostEnv) -> Vec<CaBundle> {
    let mut out: Vec<CaBundle> = Vec::new();
    for var in CA_VARS {
        let Some(path) = env.var(var) else { continue };
        if out.iter().any(|b| b.path == path) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let certificates = count_pem_certificates(&text);
        if certificates > 0 {
            out.push(CaBundle {
                source: var.into(),
                path: path.into(),
                certificates,
            });
        }
    }
    out
}

pub fn count_pem_certificates(pem: &str) -> usize {
    pem.matches("-----BEGIN CERTIFICATE-----").count()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineProbe {
    pub endpoint: String,
    pub source: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreflightReport {
    /// The engine that answered, if any.
    pub engine: Option<EngineInfo>,
    pub engine_endpoint: Option<String>,
    pub engines_tried: Vec<EngineProbe>,
    pub arch_supported: bool,
    pub resources: Option<Resources>,
    pub port_block: Option<PortBlock>,
    pub port_error: Option<String>,
    pub host_alias: Option<String>,
    pub proxy: ProxyEnv,
    pub ca_bundles: Vec<CaBundle>,
    /// Already initialized (the port block is frozen).
    pub initialized: bool,
    /// Install guidance when no engine answered.
    pub guidance: Option<String>,
}

pub const NO_ENGINE_GUIDANCE: &str = "No Docker or Podman was found. Install Docker Desktop \
(https://docs.docker.com/get-docker/), OrbStack (https://orbstack.dev), Colima \
(https://github.com/abiosoft/colima) or Podman Desktop (https://podman-desktop.io), start it, \
and run the check again.";

/// Builds the report from an engine that answered (or none).
#[allow(clippy::too_many_arguments)]
pub async fn build_report(
    engine: Option<(&dyn ContainerEngine, String)>,
    engines_tried: Vec<EngineProbe>,
    port_spec: &PortBlockSpec,
    frozen_base: Option<u16>,
    initialized: bool,
    is_free: impl Fn(u16) -> bool,
    disk_free: Option<u64>,
    env: &HostEnv,
) -> PreflightReport {
    let mut report = PreflightReport {
        engine: None,
        engine_endpoint: None,
        engines_tried,
        arch_supported: false,
        resources: None,
        port_block: None,
        port_error: None,
        host_alias: None,
        proxy: read_proxy_env(env),
        ca_bundles: read_ca_bundles(env),
        initialized,
        guidance: None,
    };
    let Some((engine, endpoint)) = engine else {
        report.guidance = Some(NO_ENGINE_GUIDANCE.into());
        return report;
    };
    match engine.info().await {
        Ok(info) => {
            report.arch_supported = matches!(info.arch.as_str(), "amd64" | "arm64");
            report.resources = Some(assess_resources(info.mem_total, disk_free));
            report.host_alias = Some(host_alias(&info.flavor).into());
            report.engine = Some(info);
            report.engine_endpoint = Some(endpoint);
        }
        Err(e) => {
            report.guidance = Some(format!("The container engine did not answer: {e}"));
            return report;
        }
    }
    // Once initialized, our own containers hold the frozen ports.
    let free = |p: u16| initialized || is_free(p);
    match select_port_block(port_spec, frozen_base, free) {
        Ok(b) => report.port_block = Some(b),
        Err(e) => report.port_error = Some(e),
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use crate::local::manifest;

    fn spec() -> PortBlockSpec {
        manifest::embedded().port_block.clone()
    }

    #[test]
    fn port_block_defaults_to_16180() {
        let b = select_port_block(&spec(), None, |_| true).unwrap();
        assert_eq!(
            b,
            PortBlock {
                base: 16180,
                size: 10
            }
        );
    }

    #[test]
    fn port_block_skips_busy_blocks_and_the_reserved_callback_port() {
        // 16185 busy → 16180 block fails; 16190–16199 contains 16199 → skipped.
        let b = select_port_block(&spec(), None, |p| p != 16185).unwrap();
        assert_eq!(b.base, 16200);
        assert!(!b.ports().any(|p| p == 16199));
    }

    #[test]
    fn frozen_port_block_never_moves() {
        let err = select_port_block(&spec(), Some(16180), |p| p != 16181).unwrap_err();
        assert!(err.contains("reset"));
        let b = select_port_block(&spec(), Some(16200), |_| true).unwrap();
        assert_eq!(b.base, 16200);
    }

    #[test]
    fn no_free_block() {
        assert!(select_port_block(&spec(), None, |_| false).is_err());
    }

    #[test]
    fn ram_thresholds_set_concurrency_and_warnings() {
        let r = assess_resources(5 * GIB, Some(100 * GIB));
        assert_eq!(r.concurrency_hint, 1);
        assert_eq!(r.warnings.len(), 1);
        let r = assess_resources(7 * GIB, Some(100 * GIB));
        assert_eq!(r.concurrency_hint, 1);
        assert!(r.warnings.is_empty());
        let r = assess_resources(8 * GIB, Some(100 * GIB));
        assert_eq!(r.concurrency_hint, 2);
        let r = assess_resources(64 * GIB, Some(GIB));
        assert_eq!(r.concurrency_hint, 4);
        assert_eq!(r.warnings.len(), 1);
    }

    #[test]
    fn endpoint_candidates_per_platform() {
        let env = HostEnv {
            vars: HashMap::from([
                ("DOCKER_HOST".into(), "tcp://127.0.0.1:2375".into()),
                ("XDG_RUNTIME_DIR".into(), "/run/user/1000".into()),
            ]),
            home: Some("/home/u".into()),
            uid: Some(1000),
        };
        let linux = candidate_endpoints(Platform::Linux, &env);
        assert_eq!(linux[0].endpoint, "tcp://127.0.0.1:2375");
        assert!(linux
            .iter()
            .any(|c| c.endpoint == "unix:///run/user/1000/podman/podman.sock"));
        assert!(linux
            .iter()
            .any(|c| c.endpoint == "unix:///run/podman/podman.sock"));
        // No duplicates (XDG_RUNTIME_DIR and the uid give the same path).
        let n = linux
            .iter()
            .filter(|c| c.endpoint == "unix:///run/user/1000/podman/podman.sock")
            .count();
        assert_eq!(n, 1);

        let mac = candidate_endpoints(
            Platform::MacOs,
            &HostEnv {
                home: Some("/Users/u".into()),
                ..Default::default()
            },
        );
        let srcs: Vec<&str> = mac.iter().map(|c| c.source.as_str()).collect();
        assert!(srcs.contains(&"Docker Desktop"));
        assert!(srcs.contains(&"OrbStack"));
        assert!(srcs.contains(&"Colima"));
        assert!(srcs.contains(&"Podman Desktop"));

        let win = candidate_endpoints(Platform::Windows, &HostEnv::default());
        assert_eq!(win[0].endpoint, "npipe:////./pipe/docker_engine");
    }

    #[test]
    fn host_alias_and_socket_mount_follow_the_engine() {
        assert_eq!(host_alias("podman"), "host.containers.internal");
        assert_eq!(host_alias("docker"), "host.docker.internal");
        assert_eq!(
            engine_socket_bind_source(
                Platform::Linux,
                "podman",
                "unix:///run/user/1000/podman/podman.sock"
            )
            .as_deref(),
            Some("/run/user/1000/podman/podman.sock")
        );
        assert_eq!(
            engine_socket_bind_source(
                Platform::MacOs,
                "docker",
                "unix:///Users/u/.docker/run/docker.sock"
            )
            .as_deref(),
            Some("/var/run/docker.sock")
        );
        assert_eq!(
            engine_socket_bind_source(
                Platform::Windows,
                "podman",
                "npipe:////./pipe/podman-machine-default"
            )
            .as_deref(),
            Some("/run/podman/podman.sock")
        );
        assert_eq!(
            engine_socket_bind_source(Platform::Linux, "docker", "tcp://h:2375"),
            None
        );
    }

    #[test]
    fn proxy_env_is_read_without_credentials() {
        let env = HostEnv {
            vars: HashMap::from([
                (
                    "https_proxy".into(),
                    "http://u:p%40ss@proxy.corp:3128".into(),
                ),
                ("NO_PROXY".into(), "intranet.corp".into()),
            ]),
            ..Default::default()
        };
        let p = read_proxy_env(&env);
        assert_eq!(p.https_proxy.as_deref(), Some("http://proxy.corp:3128/"));
        assert!(p.has_credentials);
        assert_eq!(p.no_proxy.as_deref(), Some("intranet.corp"));
        assert_eq!(p.http_proxy, None);
    }

    #[test]
    fn ca_bundles_are_counted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("corp.pem");
        std::fs::write(
            &path,
            "-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nB\n-----END CERTIFICATE-----\n",
        )
        .unwrap();
        let env = HostEnv {
            vars: HashMap::from([
                ("NODE_EXTRA_CA_CERTS".into(), path.display().to_string()),
                ("SSL_CERT_FILE".into(), path.display().to_string()),
            ]),
            ..Default::default()
        };
        let b = read_ca_bundles(&env);
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].certificates, 2);
    }

    #[tokio::test]
    async fn report_with_and_without_an_engine() {
        let r = build_report(
            None,
            vec![],
            &spec(),
            None,
            false,
            |_| true,
            None,
            &HostEnv::default(),
        )
        .await;
        assert!(r.guidance.is_some());
        assert!(r.engine.is_none());

        let e = MockEngine::new();
        e.with(|s| {
            s.info.flavor = "podman".into();
            s.info.mem_total = 4 << 30;
        });
        let r = build_report(
            Some((&e, "unix:///run/podman/podman.sock".into())),
            vec![],
            &spec(),
            None,
            false,
            |p| p >= 16200,
            Some(50 << 30),
            &HostEnv::default(),
        )
        .await;
        assert!(r.arch_supported);
        assert_eq!(r.host_alias.as_deref(), Some("host.containers.internal"));
        assert_eq!(r.port_block.unwrap().base, 16200);
        let res = r.resources.unwrap();
        assert_eq!(res.concurrency_hint, 1);
        assert_eq!(res.warnings.len(), 1);
    }
}
