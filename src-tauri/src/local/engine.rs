//! The container engine seen by the orchestrator.
//!
//! All orchestration logic talks to [`ContainerEngine`], so it can be tested
//! with [`mock::MockEngine`] without a Docker or Podman daemon. The real
//! implementation is [`super::bollard_engine::BollardEngine`].

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub type EngineResult<T> = Result<T, EngineError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    NotFound(String),
    Conflict(String),
    Other(String),
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EngineError::NotFound(s) => write!(f, "not found: {s}"),
            EngineError::Conflict(s) => write!(f, "conflict: {s}"),
            EngineError::Other(s) => f.write_str(s),
        }
    }
}

impl std::error::Error for EngineError {}

/// What the engine reports about itself (`GET /version` + `GET /info`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EngineInfo {
    /// `docker` or `podman`.
    pub flavor: String,
    pub version: String,
    pub api_version: String,
    pub os: String,
    /// `amd64` or `arm64` (normalized).
    pub arch: String,
    /// Memory available to containers, in bytes.
    pub mem_total: u64,
    pub cpus: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MountKind {
    Volume,
    Bind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountSpec {
    pub kind: MountKind,
    pub source: String,
    pub target: String,
    pub read_only: bool,
}

impl MountSpec {
    pub fn volume(source: impl Into<String>, target: impl Into<String>, read_only: bool) -> Self {
        Self {
            kind: MountKind::Volume,
            source: source.into(),
            target: target.into(),
            read_only,
        }
    }

    pub fn bind(source: impl Into<String>, target: impl Into<String>, read_only: bool) -> Self {
        Self {
            kind: MountKind::Bind,
            source: source.into(),
            target: target.into(),
            read_only,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortPublish {
    pub container_port: u16,
    pub host_ip: String,
    pub host_port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum NetworkAttach {
    /// The engine's default network (internet access, no WorkFort services).
    Default,
    /// A named network, with aliases on it.
    Named { name: String, aliases: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerSpec {
    pub name: String,
    pub image: String,
    pub entrypoint: Option<Vec<String>>,
    pub cmd: Vec<String>,
    pub env: Vec<(String, String)>,
    pub user: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub mounts: Vec<MountSpec>,
    pub ports: Vec<PortPublish>,
    pub network: NetworkAttach,
    pub cap_drop: Vec<String>,
    pub security_opt: Vec<String>,
    /// `unless-stopped` for services; `None` for one-shot containers.
    pub restart_policy: Option<String>,
    /// Hostnames mapped to the host gateway (`host-gateway`).
    pub extra_hosts: Vec<String>,
}

impl ContainerSpec {
    pub fn new(name: impl Into<String>, image: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            image: image.into(),
            entrypoint: None,
            cmd: Vec::new(),
            env: Vec::new(),
            user: None,
            labels: BTreeMap::new(),
            mounts: Vec::new(),
            ports: Vec::new(),
            network: NetworkAttach::Default,
            cap_drop: Vec::new(),
            security_opt: Vec::new(),
            restart_policy: None,
            extra_hosts: Vec::new(),
        }
    }

    #[cfg(test)]
    pub fn env_value(&self, key: &str) -> Option<&str> {
        self.env
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerSummary {
    pub name: String,
    pub image: String,
    /// `created`, `running`, `exited`, ...
    pub state: String,
    pub status: String,
    pub labels: BTreeMap<String, String>,
}

#[async_trait]
pub trait ContainerEngine: Send + Sync {
    async fn info(&self) -> EngineResult<EngineInfo>;

    async fn pull_image(&self, image: &str) -> EngineResult<()>;
    async fn image_exists(&self, image: &str) -> EngineResult<bool>;

    async fn create_network(
        &self,
        name: &str,
        labels: &BTreeMap<String, String>,
    ) -> EngineResult<()>;
    async fn network_exists(&self, name: &str) -> EngineResult<bool>;
    async fn remove_network(&self, name: &str) -> EngineResult<()>;

    async fn create_volume(
        &self,
        name: &str,
        labels: &BTreeMap<String, String>,
    ) -> EngineResult<()>;
    async fn volume_exists(&self, name: &str) -> EngineResult<bool>;
    async fn remove_volume(&self, name: &str) -> EngineResult<()>;
    /// Names of the volumes carrying `label=value`.
    async fn list_volumes(&self, label: &str, value: &str) -> EngineResult<Vec<String>>;

    async fn create_container(&self, spec: &ContainerSpec) -> EngineResult<()>;
    async fn start_container(&self, name: &str) -> EngineResult<()>;
    async fn stop_container(&self, name: &str) -> EngineResult<()>;
    async fn remove_container(&self, name: &str) -> EngineResult<()>;
    /// Waits for the container to exit and returns its exit code.
    async fn wait_container(&self, name: &str) -> EngineResult<i64>;
    /// Containers (also stopped ones) carrying `label=value`.
    async fn list_containers(
        &self,
        label: &str,
        value: &str,
    ) -> EngineResult<Vec<ContainerSummary>>;
    /// The last `tail` lines of stdout and stderr.
    async fn logs(&self, name: &str, tail: usize) -> EngineResult<String>;
    /// Reads one regular file out of a container (also a stopped one).
    async fn read_file(&self, container: &str, path: &str) -> EngineResult<Vec<u8>>;
    /// Writes files into directory `dir` of a created container (also into
    /// volumes mounted there), with the given owner and mode.
    async fn upload_files(
        &self,
        container: &str,
        dir: &str,
        files: &[UploadFile],
    ) -> EngineResult<()>;
}

/// A file for [`ContainerEngine::upload_files`].
#[derive(Clone, PartialEq, Eq)]
pub struct UploadFile {
    pub name: String,
    pub data: Vec<u8>,
    pub mode: u32,
    pub uid: u64,
    pub gid: u64,
}

impl std::fmt::Debug for UploadFile {
    // Contents can be secret (proxy passwords).
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UploadFile")
            .field("name", &self.name)
            .field("len", &self.data.len())
            .field("mode", &format_args!("{:o}", self.mode))
            .field("uid", &self.uid)
            .field("gid", &self.gid)
            .finish()
    }
}

/// Lines of a log stream, called as they arrive (sign-in helper).
pub type LogSink = Box<dyn FnMut(String) + Send>;

/// Engines that can follow a container's log until it exits.
#[async_trait]
pub trait LogFollow: Send + Sync {
    async fn follow_logs(&self, name: &str, sink: LogSink) -> EngineResult<()>;
}

#[cfg(test)]
pub mod mock {
    //! An in-memory engine that records every call.

    use super::*;
    use std::collections::{BTreeSet, HashMap};
    use std::sync::Mutex;

    #[derive(Debug, Clone, Default)]
    pub struct MockContainer {
        pub spec: Option<ContainerSpec>,
        pub running: bool,
        pub exit_code: i64,
    }

    #[derive(Default)]
    pub struct MockState {
        pub info: EngineInfo,
        pub calls: Vec<String>,
        pub pulled: Vec<String>,
        pub networks: BTreeMap<String, BTreeMap<String, String>>,
        pub volumes: BTreeMap<String, BTreeMap<String, String>>,
        pub containers: BTreeMap<String, MockContainer>,
        pub created: Vec<ContainerSpec>,
        /// `(container, path) -> contents` served by `read_file`.
        pub files: HashMap<(String, String), Vec<u8>>,
        /// Exit codes by container name; default 0.
        pub exit_codes: HashMap<String, i64>,
        pub logs: HashMap<String, Vec<String>>,
        /// Volumes whose removal silently does nothing (to test verification).
        pub sticky_volumes: BTreeSet<String>,
        /// Fail `pull_image` for these.
        pub pull_failures: BTreeSet<String>,
        /// `(container, dir, file)` written by `upload_files`.
        pub uploads: Vec<(String, String, UploadFile)>,
    }

    #[derive(Default)]
    pub struct MockEngine {
        pub state: Mutex<MockState>,
        /// Lets tests run code while `wait_container` is pending.
        pub wait_gate: Option<std::sync::Arc<tokio::sync::Notify>>,
    }

    impl MockEngine {
        pub fn new() -> Self {
            let me = Self::default();
            me.state.lock().unwrap().info = EngineInfo {
                flavor: "docker".into(),
                version: "27.0.0".into(),
                api_version: "1.46".into(),
                os: "linux".into(),
                arch: "amd64".into(),
                mem_total: 16 << 30,
                cpus: 8,
            };
            me
        }

        pub fn with<R>(&self, f: impl FnOnce(&mut MockState) -> R) -> R {
            f(&mut self.state.lock().unwrap())
        }

        pub fn created(&self, name: &str) -> ContainerSpec {
            self.with(|s| {
                s.created
                    .iter()
                    .rev()
                    .find(|c| c.name == name)
                    .cloned()
                    .unwrap_or_else(|| panic!("container {name} was never created"))
            })
        }

        pub fn calls(&self) -> Vec<String> {
            self.with(|s| s.calls.clone())
        }

        fn log(&self, call: String) {
            self.with(|s| s.calls.push(call));
        }
    }

    fn matches(labels: &BTreeMap<String, String>, label: &str, value: &str) -> bool {
        labels.get(label).map(String::as_str) == Some(value)
    }

    #[async_trait]
    impl ContainerEngine for MockEngine {
        async fn info(&self) -> EngineResult<EngineInfo> {
            self.log("info".into());
            Ok(self.with(|s| s.info.clone()))
        }

        async fn pull_image(&self, image: &str) -> EngineResult<()> {
            self.log(format!("pull {image}"));
            self.with(|s| {
                if s.pull_failures.contains(image) {
                    return Err(EngineError::Other(format!("pull {image} failed")));
                }
                s.pulled.push(image.to_string());
                Ok(())
            })
        }

        async fn image_exists(&self, image: &str) -> EngineResult<bool> {
            Ok(self.with(|s| s.pulled.iter().any(|p| p == image)))
        }

        async fn create_network(
            &self,
            name: &str,
            labels: &BTreeMap<String, String>,
        ) -> EngineResult<()> {
            self.log(format!("create_network {name}"));
            self.with(|s| s.networks.insert(name.into(), labels.clone()));
            Ok(())
        }

        async fn network_exists(&self, name: &str) -> EngineResult<bool> {
            Ok(self.with(|s| s.networks.contains_key(name)))
        }

        async fn remove_network(&self, name: &str) -> EngineResult<()> {
            self.log(format!("remove_network {name}"));
            self.with(|s| s.networks.remove(name))
                .map(|_| ())
                .ok_or_else(|| EngineError::NotFound(name.into()))
        }

        async fn create_volume(
            &self,
            name: &str,
            labels: &BTreeMap<String, String>,
        ) -> EngineResult<()> {
            self.log(format!("create_volume {name}"));
            self.with(|s| s.volumes.insert(name.into(), labels.clone()));
            Ok(())
        }

        async fn volume_exists(&self, name: &str) -> EngineResult<bool> {
            Ok(self.with(|s| s.volumes.contains_key(name)))
        }

        async fn remove_volume(&self, name: &str) -> EngineResult<()> {
            self.log(format!("remove_volume {name}"));
            self.with(|s| {
                if s.sticky_volumes.contains(name) {
                    return Ok(());
                }
                s.volumes
                    .remove(name)
                    .map(|_| ())
                    .ok_or_else(|| EngineError::NotFound(name.into()))
            })
        }

        async fn list_volumes(&self, label: &str, value: &str) -> EngineResult<Vec<String>> {
            Ok(self.with(|s| {
                s.volumes
                    .iter()
                    .filter(|(_, l)| matches(l, label, value))
                    .map(|(n, _)| n.clone())
                    .collect()
            }))
        }

        async fn create_container(&self, spec: &ContainerSpec) -> EngineResult<()> {
            self.log(format!("create {}", spec.name));
            self.with(|s| {
                if s.containers.contains_key(&spec.name) {
                    return Err(EngineError::Conflict(spec.name.clone()));
                }
                for m in &spec.mounts {
                    if m.kind == MountKind::Volume && !s.volumes.contains_key(&m.source) {
                        // Engines create missing named volumes on demand.
                        s.volumes.insert(m.source.clone(), BTreeMap::new());
                    }
                }
                s.created.push(spec.clone());
                s.containers.insert(
                    spec.name.clone(),
                    MockContainer {
                        spec: Some(spec.clone()),
                        running: false,
                        exit_code: 0,
                    },
                );
                Ok(())
            })
        }

        async fn start_container(&self, name: &str) -> EngineResult<()> {
            self.log(format!("start {name}"));
            self.with(|s| match s.containers.get_mut(name) {
                Some(c) => {
                    c.running = true;
                    Ok(())
                }
                None => Err(EngineError::NotFound(name.into())),
            })
        }

        async fn stop_container(&self, name: &str) -> EngineResult<()> {
            self.log(format!("stop {name}"));
            self.with(|s| match s.containers.get_mut(name) {
                Some(c) => {
                    c.running = false;
                    Ok(())
                }
                None => Err(EngineError::NotFound(name.into())),
            })
        }

        async fn remove_container(&self, name: &str) -> EngineResult<()> {
            self.log(format!("remove {name}"));
            self.with(|s| s.containers.remove(name))
                .map(|_| ())
                .ok_or_else(|| EngineError::NotFound(name.into()))
        }

        async fn wait_container(&self, name: &str) -> EngineResult<i64> {
            self.log(format!("wait {name}"));
            if let Some(gate) = &self.wait_gate {
                gate.notified().await;
            }
            self.with(|s| {
                let code = s.exit_codes.get(name).copied().unwrap_or(0);
                match s.containers.get_mut(name) {
                    Some(c) => {
                        c.running = false;
                        c.exit_code = code;
                        Ok(code)
                    }
                    None => Err(EngineError::NotFound(name.into())),
                }
            })
        }

        async fn list_containers(
            &self,
            label: &str,
            value: &str,
        ) -> EngineResult<Vec<ContainerSummary>> {
            Ok(self.with(|s| {
                s.containers
                    .iter()
                    .filter_map(|(n, c)| {
                        let spec = c.spec.as_ref()?;
                        matches(&spec.labels, label, value).then(|| ContainerSummary {
                            name: n.clone(),
                            image: spec.image.clone(),
                            state: if c.running { "running" } else { "exited" }.into(),
                            status: String::new(),
                            labels: spec.labels.clone(),
                        })
                    })
                    .collect()
            }))
        }

        async fn logs(&self, name: &str, tail: usize) -> EngineResult<String> {
            Ok(self.with(|s| {
                let lines = s.logs.get(name).cloned().unwrap_or_default();
                let start = lines.len().saturating_sub(tail);
                lines[start..].join("\n")
            }))
        }

        async fn read_file(&self, container: &str, path: &str) -> EngineResult<Vec<u8>> {
            self.log(format!("read_file {container} {path}"));
            self.with(|s| {
                s.files
                    .get(&(container.to_string(), path.to_string()))
                    .cloned()
                    .ok_or_else(|| EngineError::NotFound(format!("{container}:{path}")))
            })
        }

        async fn upload_files(
            &self,
            container: &str,
            dir: &str,
            files: &[UploadFile],
        ) -> EngineResult<()> {
            self.log(format!("upload {container} {dir}"));
            self.with(|s| {
                if !s.containers.contains_key(container) {
                    return Err(EngineError::NotFound(container.into()));
                }
                for f in files {
                    s.uploads
                        .push((container.to_string(), dir.to_string(), f.clone()));
                }
                Ok(())
            })
        }
    }

    #[async_trait]
    impl LogFollow for MockEngine {
        async fn follow_logs(&self, name: &str, mut sink: LogSink) -> EngineResult<()> {
            let lines = self.with(|s| s.logs.get(name).cloned().unwrap_or_default());
            for l in lines {
                sink(l);
            }
            Ok(())
        }
    }
}
