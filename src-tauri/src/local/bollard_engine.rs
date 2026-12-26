//! [`ContainerEngine`] over the Docker Engine API (`bollard`). Podman serves the
//! same API on its compatible socket, so this covers Docker Desktop, OrbStack,
//! Colima, Podman Desktop and native Linux engines.

use super::engine::{
    ContainerEngine, ContainerSpec, ContainerSummary, EngineError, EngineInfo, EngineResult,
    ImageSummary, MountKind, NetworkAttach, UploadFile,
};
use async_trait::async_trait;
use bollard::models::{
    ContainerCreateBody, EndpointSettings, HostConfig, Mount, MountTypeEnum, NetworkCreateRequest,
    NetworkingConfig, PortBinding, RestartPolicy, RestartPolicyNameEnum, VolumeCreateOptions,
};
use bollard::query_parameters::{
    CreateContainerOptions, CreateImageOptions, DownloadFromContainerOptions,
    ListContainersOptions, ListImagesOptions, ListVolumesOptions, LogsOptions,
    RemoveContainerOptions, RemoveImageOptions, RemoveVolumeOptions, StopContainerOptions,
    UploadToContainerOptions, WaitContainerOptions,
};
use bollard::Docker;
use futures_util::StreamExt;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;

/// Seconds an Engine API request may take (pulls stream, so this is per read).
const API_TIMEOUT_SECS: u64 = 120;

pub struct BollardEngine {
    docker: Docker,
}

impl BollardEngine {
    /// Connects to `endpoint`: `unix:///path`, `npipe:////./pipe/name`, or
    /// `tcp://host:port` / `http://host:port`.
    pub fn connect(endpoint: &str) -> EngineResult<Self> {
        let v = bollard::API_DEFAULT_VERSION;
        let docker = if endpoint.starts_with("tcp://") || endpoint.starts_with("http://") {
            let addr = endpoint.replacen("tcp://", "http://", 1);
            Docker::connect_with_http(&addr, API_TIMEOUT_SECS, v)
        } else if endpoint.starts_with("npipe://") {
            #[cfg(windows)]
            {
                Docker::connect_with_named_pipe(endpoint, API_TIMEOUT_SECS, v)
            }
            #[cfg(not(windows))]
            {
                return Err(EngineError::Other(
                    "named pipes exist only on Windows".into(),
                ));
            }
        } else {
            #[cfg(unix)]
            {
                Docker::connect_with_unix(endpoint, API_TIMEOUT_SECS, v)
            }
            #[cfg(not(unix))]
            {
                return Err(EngineError::Other(format!(
                    "unsupported engine endpoint {endpoint}"
                )));
            }
        }
        .map_err(map_err)?;
        Ok(Self { docker })
    }
}

fn map_err(e: bollard::errors::Error) -> EngineError {
    match e {
        bollard::errors::Error::DockerResponseServerError {
            status_code: 404,
            message,
        } => EngineError::NotFound(message),
        bollard::errors::Error::DockerResponseServerError {
            status_code: 409,
            message,
        } => EngineError::Conflict(message),
        other => EngineError::Other(other.to_string()),
    }
}

fn label_filter(label: &str, value: &str) -> HashMap<String, Vec<String>> {
    HashMap::from([("label".to_string(), vec![format!("{label}={value}")])])
}

fn hashmap(m: &BTreeMap<String, String>) -> HashMap<String, String> {
    m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
}

/// `x86_64` → `amd64`, `aarch64` → `arm64` (Docker and Podman report either).
pub fn normalize_arch(arch: &str) -> String {
    match arch {
        "x86_64" | "amd64" => "amd64".into(),
        "aarch64" | "arm64" => "arm64".into(),
        other => other.to_string(),
    }
}

/// Builds the Engine API body for `spec`.
pub(crate) fn create_body(spec: &ContainerSpec) -> ContainerCreateBody {
    // A shared bind mount needs `:z`, which only the `Binds` form can say.
    let binds: Vec<String> = spec
        .mounts
        .iter()
        .filter(|m| m.kind == MountKind::Bind && m.shared_label)
        .map(|m| {
            let opts = if m.read_only { "ro,z" } else { "z" };
            format!("{}:{}:{opts}", m.source, m.target)
        })
        .collect();
    let mounts = spec
        .mounts
        .iter()
        .filter(|m| !(m.kind == MountKind::Bind && m.shared_label))
        .map(|m| Mount {
            target: Some(m.target.clone()),
            source: Some(m.source.clone()),
            typ: Some(match m.kind {
                MountKind::Volume => MountTypeEnum::VOLUME,
                MountKind::Bind => MountTypeEnum::BIND,
            }),
            read_only: Some(m.read_only),
            ..Default::default()
        })
        .collect();

    let mut exposed: HashMap<String, HashMap<(), ()>> = HashMap::new();
    let mut bindings: HashMap<String, Option<Vec<PortBinding>>> = HashMap::new();
    for p in &spec.ports {
        let key = format!("{}/tcp", p.container_port);
        exposed.insert(key.clone(), HashMap::new());
        // One container port can be published on several host addresses.
        bindings
            .entry(key)
            .or_default()
            .get_or_insert_default()
            .push(PortBinding {
                host_ip: Some(p.host_ip.clone()),
                host_port: Some(p.host_port.to_string()),
            });
    }

    let (network_mode, networking_config) = match &spec.network {
        NetworkAttach::Default => (None, None),
        NetworkAttach::Named { name, aliases } => (
            Some(name.clone()),
            Some(NetworkingConfig {
                endpoints_config: Some(HashMap::from([(
                    name.clone(),
                    EndpointSettings {
                        aliases: Some(aliases.clone()),
                        ..Default::default()
                    },
                )])),
            }),
        ),
    };

    let restart_policy = spec.restart_policy.as_deref().map(|p| RestartPolicy {
        name: Some(match p {
            "always" => RestartPolicyNameEnum::ALWAYS,
            "unless-stopped" => RestartPolicyNameEnum::UNLESS_STOPPED,
            "on-failure" => RestartPolicyNameEnum::ON_FAILURE,
            _ => RestartPolicyNameEnum::NO,
        }),
        maximum_retry_count: None,
    });

    ContainerCreateBody {
        image: Some(spec.image.clone()),
        entrypoint: spec.entrypoint.clone(),
        cmd: (!spec.cmd.is_empty()).then(|| spec.cmd.clone()),
        env: Some(spec.env.iter().map(|(k, v)| format!("{k}={v}")).collect()),
        user: spec.user.clone(),
        labels: Some(hashmap(&spec.labels)),
        exposed_ports: (!exposed.is_empty()).then_some(exposed),
        host_config: Some(HostConfig {
            mounts: Some(mounts),
            binds: (!binds.is_empty()).then_some(binds),
            port_bindings: (!bindings.is_empty()).then_some(bindings),
            network_mode,
            cap_drop: (!spec.cap_drop.is_empty()).then(|| spec.cap_drop.clone()),
            security_opt: (!spec.security_opt.is_empty()).then(|| spec.security_opt.clone()),
            restart_policy,
            extra_hosts: (!spec.extra_hosts.is_empty()).then(|| spec.extra_hosts.clone()),
            ..Default::default()
        }),
        networking_config,
        ..Default::default()
    }
}

#[async_trait]
impl ContainerEngine for BollardEngine {
    async fn info(&self) -> EngineResult<EngineInfo> {
        let version = self.docker.version().await.map_err(map_err)?;
        let info = self.docker.info().await.map_err(map_err)?;
        let podman = version
            .components
            .as_ref()
            .is_some_and(|c| c.iter().any(|c| c.name.to_lowercase().contains("podman")));
        Ok(EngineInfo {
            flavor: if podman { "podman" } else { "docker" }.into(),
            version: version.version.unwrap_or_default(),
            api_version: version.api_version.unwrap_or_default(),
            os: version.os.or(info.os_type).unwrap_or_default(),
            arch: normalize_arch(&version.arch.or(info.architecture).unwrap_or_default()),
            mem_total: info.mem_total.unwrap_or(0).max(0) as u64,
            cpus: info.ncpu.unwrap_or(0).max(0) as u32,
        })
    }

    async fn pull_image(&self, image: &str) -> EngineResult<()> {
        let opts = CreateImageOptions {
            from_image: Some(image.to_string()),
            ..Default::default()
        };
        let mut stream = self.docker.create_image(Some(opts), None, None);
        while let Some(item) = stream.next().await {
            let info = item.map_err(map_err)?;
            if let Some(err) = info.error_detail.and_then(|d| d.message) {
                return Err(EngineError::Other(format!("pull {image}: {err}")));
            }
        }
        Ok(())
    }

    async fn image_exists(&self, image: &str) -> EngineResult<bool> {
        match self.docker.inspect_image(image).await {
            Ok(_) => Ok(true),
            Err(e) => match map_err(e) {
                EngineError::NotFound(_) => Ok(false),
                other => Err(other),
            },
        }
    }

    async fn image_id(&self, image: &str) -> EngineResult<Option<String>> {
        match self.docker.inspect_image(image).await {
            Ok(i) => Ok(i.id),
            Err(e) => match map_err(e) {
                EngineError::NotFound(_) => Ok(None),
                other => Err(other),
            },
        }
    }

    async fn list_images(&self, reference: &str) -> EngineResult<Vec<ImageSummary>> {
        let list = self
            .docker
            .list_images(Some(ListImagesOptions {
                filters: Some(HashMap::from([(
                    "reference".to_string(),
                    vec![reference.to_string()],
                )])),
                // Not `digests: true`: Podman answers that with an empty body,
                // and both engines list the digests without it.
                ..Default::default()
            }))
            .await
            .map_err(map_err)?;
        Ok(list
            .into_iter()
            .map(|i| ImageSummary {
                id: i.id,
                repo_tags: i.repo_tags,
                repo_digests: i.repo_digests,
            })
            .collect())
    }

    async fn remove_image(&self, image: &str) -> EngineResult<()> {
        self.docker
            .remove_image(
                image,
                Some(RemoveImageOptions {
                    force: false,
                    noprune: false,
                }),
                None,
            )
            .await
            .map(|_| ())
            .map_err(map_err)
    }

    async fn create_network(
        &self,
        name: &str,
        labels: &BTreeMap<String, String>,
    ) -> EngineResult<()> {
        self.docker
            .create_network(NetworkCreateRequest {
                name: name.to_string(),
                driver: Some("bridge".into()),
                labels: Some(hashmap(labels)),
                ..Default::default()
            })
            .await
            .map(|_| ())
            .map_err(map_err)
    }

    async fn network_exists(&self, name: &str) -> EngineResult<bool> {
        match self
            .docker
            .inspect_network(
                name,
                None::<bollard::query_parameters::InspectNetworkOptions>,
            )
            .await
        {
            Ok(_) => Ok(true),
            Err(e) => match map_err(e) {
                EngineError::NotFound(_) => Ok(false),
                other => Err(other),
            },
        }
    }

    async fn remove_network(&self, name: &str) -> EngineResult<()> {
        self.docker.remove_network(name).await.map_err(map_err)
    }

    async fn create_volume(
        &self,
        name: &str,
        labels: &BTreeMap<String, String>,
    ) -> EngineResult<()> {
        self.docker
            .create_volume(VolumeCreateOptions {
                name: Some(name.to_string()),
                labels: Some(hashmap(labels)),
                ..Default::default()
            })
            .await
            .map(|_| ())
            .map_err(map_err)
    }

    /// Podman can answer for another volume whose name starts with `name`, so
    /// only the exact name counts.
    async fn volume_exists(&self, name: &str) -> EngineResult<bool> {
        match self.docker.inspect_volume(name).await {
            Ok(v) => Ok(v.name == name),
            Err(e) => match map_err(e) {
                EngineError::NotFound(_) => Ok(false),
                other => Err(other),
            },
        }
    }

    /// With no volume called `name`, Podman removes the only one whose name
    /// starts with it, so look first.
    async fn remove_volume(&self, name: &str) -> EngineResult<()> {
        if !self.volume_exists(name).await? {
            return Err(EngineError::NotFound(format!("no such volume: {name}")));
        }
        self.docker
            .remove_volume(name, None::<RemoveVolumeOptions>)
            .await
            .map_err(map_err)
    }

    async fn list_volumes(&self, label: &str, value: &str) -> EngineResult<Vec<String>> {
        let resp = self
            .docker
            .list_volumes(Some(ListVolumesOptions {
                filters: Some(label_filter(label, value)),
            }))
            .await
            .map_err(map_err)?;
        Ok(resp
            .volumes
            .unwrap_or_default()
            .into_iter()
            .map(|v| v.name)
            .collect())
    }

    async fn create_container(&self, spec: &ContainerSpec) -> EngineResult<()> {
        self.docker
            .create_container(
                Some(CreateContainerOptions {
                    name: Some(spec.name.clone()),
                    ..Default::default()
                }),
                create_body(spec),
            )
            .await
            .map(|_| ())
            .map_err(map_err)
    }

    async fn start_container(&self, name: &str) -> EngineResult<()> {
        self.docker
            .start_container(
                name,
                None::<bollard::query_parameters::StartContainerOptions>,
            )
            .await
            .map_err(map_err)
    }

    async fn stop_container(&self, name: &str) -> EngineResult<()> {
        match self
            .docker
            .stop_container(
                name,
                Some(StopContainerOptions {
                    t: Some(20),
                    ..Default::default()
                }),
            )
            .await
        {
            Ok(()) => Ok(()),
            // 304: already stopped.
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 304, ..
            }) => Ok(()),
            Err(e) => Err(map_err(e)),
        }
    }

    async fn remove_container(&self, name: &str) -> EngineResult<()> {
        self.docker
            .remove_container(
                name,
                Some(RemoveContainerOptions {
                    force: true,
                    ..Default::default()
                }),
            )
            .await
            .map_err(map_err)
    }

    async fn wait_container(&self, name: &str) -> EngineResult<i64> {
        let mut stream = self
            .docker
            .wait_container(name, None::<WaitContainerOptions>);
        let mut code = 0;
        while let Some(item) = stream.next().await {
            match item {
                Ok(r) => code = r.status_code,
                // bollard reports a non-zero exit as an error carrying the code.
                Err(bollard::errors::Error::DockerContainerWaitError { code: c, .. }) => code = c,
                Err(e) => return Err(map_err(e)),
            }
        }
        Ok(code)
    }

    async fn list_containers(
        &self,
        label: &str,
        value: &str,
    ) -> EngineResult<Vec<ContainerSummary>> {
        let list = self
            .docker
            .list_containers(Some(ListContainersOptions {
                all: true,
                filters: Some(label_filter(label, value)),
                ..Default::default()
            }))
            .await
            .map_err(map_err)?;
        Ok(list
            .into_iter()
            .map(|c| ContainerSummary {
                name: c
                    .names
                    .unwrap_or_default()
                    .first()
                    .map(|n| n.trim_start_matches('/').to_string())
                    .unwrap_or_default(),
                image: c.image.unwrap_or_default(),
                state: c.state.map(|s| s.to_string()).unwrap_or_default(),
                status: c.status.unwrap_or_default(),
                labels: c.labels.unwrap_or_default().into_iter().collect(),
                image_id: c.image_id.filter(|i| !i.is_empty()),
            })
            .collect())
    }

    async fn logs(&self, name: &str, tail: usize) -> EngineResult<String> {
        let mut stream = self.docker.logs(
            name,
            Some(LogsOptions {
                stdout: true,
                stderr: true,
                tail: tail.to_string(),
                ..Default::default()
            }),
        );
        let mut out = String::new();
        while let Some(item) = stream.next().await {
            out.push_str(&item.map_err(map_err)?.to_string());
        }
        Ok(out)
    }

    async fn read_file(&self, container: &str, path: &str) -> EngineResult<Vec<u8>> {
        let mut stream = self.docker.download_from_container(
            container,
            Some(DownloadFromContainerOptions {
                path: path.to_string(),
            }),
        );
        let mut archive = Vec::new();
        while let Some(chunk) = stream.next().await {
            archive.extend_from_slice(&chunk.map_err(map_err)?);
        }
        first_file_in_tar(&archive)
    }

    async fn upload_files(
        &self,
        container: &str,
        dir: &str,
        files: &[UploadFile],
    ) -> EngineResult<()> {
        let archive = tar_of(files)?;
        self.docker
            .upload_to_container(
                container,
                Some(UploadToContainerOptions {
                    path: dir.to_string(),
                    // Not `copy_uidgid`: Docker then looks the container's user
                    // up in its passwd file, which fails for a numeric user.
                    // Without it the archive's owner and mode are kept.
                    ..Default::default()
                }),
                bollard::body_full(archive.into()),
            )
            .await
            .map_err(map_err)
    }
}

/// A tar archive of `files` with their owner and mode.
pub(crate) fn tar_of(files: &[UploadFile]) -> EngineResult<Vec<u8>> {
    let mut b = tar::Builder::new(Vec::new());
    for f in files {
        let mut h = tar::Header::new_gnu();
        h.set_size(f.data.len() as u64);
        h.set_mode(f.mode);
        h.set_uid(f.uid);
        h.set_gid(f.gid);
        h.set_mtime(0);
        h.set_cksum();
        b.append_data(&mut h, &f.name, f.data.as_slice())
            .map_err(|e| EngineError::Other(format!("archive: {e}")))?;
    }
    b.into_inner()
        .map_err(|e| EngineError::Other(format!("archive: {e}")))
}

/// The contents of the first regular file in a tar archive (the Engine API
/// wraps `GET /containers/{id}/archive` in one).
pub(crate) fn first_file_in_tar(archive: &[u8]) -> EngineResult<Vec<u8>> {
    let mut tar = tar::Archive::new(archive);
    let entries = tar
        .entries()
        .map_err(|e| EngineError::Other(format!("invalid archive: {e}")))?;
    for entry in entries {
        let mut entry = entry.map_err(|e| EngineError::Other(format!("invalid archive: {e}")))?;
        if entry.header().entry_type().is_file() {
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| EngineError::Other(format!("invalid archive: {e}")))?;
            return Ok(buf);
        }
    }
    Err(EngineError::NotFound("no file in archive".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::{MountSpec, PortPublish};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// An engine that answers one request with `body`; the task returns the
    /// request line.
    async fn one_request_engine(
        body: &'static str,
    ) -> (BollardEngine, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0, "the request ended early");
                request.extend_from_slice(&buf[..n]);
            }
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            // Take the rest of the upload, so closing does not reset it.
            while matches!(socket.read(&mut buf).await, Ok(n) if n > 0) {}
            let text = String::from_utf8_lossy(&request).into_owned();
            text.lines().next().unwrap_or_default().to_string()
        });
        (BollardEngine::connect(&endpoint).unwrap(), server)
    }

    #[tokio::test]
    async fn listing_images_does_not_ask_for_digests() {
        let (engine, server) = one_request_engine("[]").await;
        assert!(engine
            .list_images("ghcr.io/x/flow")
            .await
            .unwrap()
            .is_empty());
        drop(engine);
        let line = server.await.unwrap();
        assert!(line.contains("/images/json"), "{line}");
        assert!(!line.contains("digests=true"), "{line}");
    }

    /// A small public image by tag and multi-arch index digest.
    const TAG_AND_DIGEST: &str = "docker.io/library/busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";

    /// Docker and Podman both take the digest from such a reference and ignore
    /// its tag, so the reference needs no splitting.
    #[tokio::test]
    async fn pulls_a_tag_with_a_digest_as_one_reference() {
        let (engine, server) = one_request_engine("{}").await;
        engine.pull_image(TAG_AND_DIGEST).await.unwrap();
        drop(engine);
        let line = server.await.unwrap();
        let target = line.split(' ').nth(1).unwrap();
        let url = reqwest::Url::parse(&format!("http://engine{target}")).unwrap();
        assert!(url.path().ends_with("/images/create"), "{line}");
        let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(query["fromImage"], TAG_AND_DIGEST);
        assert!(query.get("tag").is_none_or(|t| t.is_empty()), "{line}");
    }

    #[tokio::test]
    async fn inspects_a_tag_with_a_digest_as_one_reference() {
        let (engine, server) = one_request_engine(r#"{"Id":"sha256:abc"}"#).await;
        let id = engine.image_id(TAG_AND_DIGEST).await.unwrap();
        assert_eq!(id.as_deref(), Some("sha256:abc"));
        drop(engine);
        let line = server.await.unwrap();
        let path = format!("/images/{TAG_AND_DIGEST}/json");
        assert!(line.contains(&path), "{line}");
    }

    /// What an app install and uninstall do with such an image, on a real
    /// engine. The image is removed again unless it was there before.
    #[tokio::test]
    #[ignore = "needs an engine: set WORKFORT_TEST_ENGINE to its endpoint"]
    async fn real_engine_runs_an_image_by_tag_and_digest() {
        let endpoint = std::env::var("WORKFORT_TEST_ENGINE").expect("WORKFORT_TEST_ENGINE");
        let engine = BollardEngine::connect(&endpoint).unwrap();
        let info = engine.info().await.unwrap();
        println!("engine: {} {}", info.flavor, info.version);

        let was_there = engine.image_exists(TAG_AND_DIGEST).await.unwrap();
        println!("present before the pull: {was_there}");
        engine.pull_image(TAG_AND_DIGEST).await.unwrap();
        assert!(engine.image_exists(TAG_AND_DIGEST).await.unwrap());
        let id = engine.image_id(TAG_AND_DIGEST).await.unwrap();
        println!("image ID: {id:?}");
        assert!(id.is_some());
        let (repo, digest) = TAG_AND_DIGEST.split_once(":1.37.0").unwrap();
        let by_digest = format!("{repo}{digest}");
        assert_eq!(engine.image_id(&by_digest).await.unwrap(), id);

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        let name = format!("workfort-test-{}", now.as_nanos());
        let mut spec = ContainerSpec::new(&name, TAG_AND_DIGEST);
        spec.cmd = vec!["sleep".into(), "300".into()];
        spec.labels.insert("workfort.test".into(), name.clone());
        engine.create_container(&spec).await.unwrap();
        let started = engine.start_container(&name).await;
        let listed = engine.list_containers("workfort.test", &name).await;
        let removed = engine.remove_container(&name).await;
        started.unwrap();
        let listed = listed.unwrap();
        println!("container: {listed:?}");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].state, "running");
        assert_eq!(listed[0].image_id, id);
        removed.unwrap();
        let left = engine.list_containers("workfort.test", &name).await;
        assert!(left.unwrap().is_empty());

        if !was_there {
            engine.remove_image(TAG_AND_DIGEST).await.unwrap();
            assert!(!engine.image_exists(TAG_AND_DIGEST).await.unwrap());
            assert_eq!(engine.image_id(TAG_AND_DIGEST).await.unwrap(), None);
        }
    }

    #[tokio::test]
    async fn uploading_does_not_ask_for_a_passwd_lookup() {
        let (engine, server) = one_request_engine("").await;
        let file = UploadFile {
            name: "key".into(),
            data: b"x".to_vec(),
            mode: 0o600,
            uid: 1000,
            gid: 1000,
        };
        engine
            .upload_files("keeper", "/state", &[file])
            .await
            .unwrap();
        drop(engine);
        let line = server.await.unwrap();
        assert!(line.contains("/containers/keeper/archive"), "{line}");
        assert!(!line.to_lowercase().contains("copyuidgid"), "{line}");
    }

    /// An engine that looks volumes up as Podman does: by the exact name, or
    /// else by a prefix that only one volume has. Returns the volumes left.
    async fn volume_engine(volumes: &[&str]) -> (BollardEngine, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let left = Arc::new(Mutex::new(
            volumes.iter().map(|v| v.to_string()).collect::<Vec<_>>(),
        ));
        let state = left.clone();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = socket.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..n]);
                }
                let text = String::from_utf8_lossy(&request).into_owned();
                let mut words = text.split_whitespace();
                let method = words.next().unwrap_or_default();
                let path = words.next().unwrap_or_default();
                let path = path.split('?').next().unwrap_or_default();
                let asked = path.rsplit('/').next().unwrap_or_default();
                let (status, body) = {
                    let mut vols = state.lock().unwrap();
                    let found = vols.iter().position(|v| v == asked).or_else(|| {
                        let mut hits = (0..vols.len()).filter(|&i| vols[i].starts_with(asked));
                        hits.next().filter(|_| hits.next().is_none())
                    });
                    match (method, found) {
                        ("GET", Some(i)) => (
                            "200 OK",
                            serde_json::json!({
                                "Name": vols[i], "Driver": "local", "Mountpoint": "/v",
                                "Labels": {}, "Scope": "local", "Options": {},
                            })
                            .to_string(),
                        ),
                        ("DELETE", Some(i)) => {
                            vols.remove(i);
                            ("204 No Content", String::new())
                        }
                        _ => (
                            "404 Not Found",
                            r#"{"message":"no such volume"}"#.to_string(),
                        ),
                    }
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (BollardEngine::connect(&endpoint).unwrap(), left)
    }

    #[tokio::test]
    async fn a_longer_volume_name_does_not_stand_in_for_a_missing_one() {
        let longer = "workfort-app-notes-data-x";
        let (engine, left) = volume_engine(&[longer]).await;
        let missing = "workfort-app-notes-data";
        assert!(!engine.volume_exists(missing).await.unwrap());
        assert!(matches!(
            engine.remove_volume(missing).await,
            Err(EngineError::NotFound(_))
        ));
        assert_eq!(*left.lock().unwrap(), vec![longer]);
    }

    #[tokio::test]
    async fn removes_the_volume_with_the_exact_name() {
        let (engine, left) =
            volume_engine(&["workfort-app-notes-data", "workfort-app-notes-data-x"]).await;
        let name = "workfort-app-notes-data";
        assert!(engine.volume_exists(name).await.unwrap());
        engine.remove_volume(name).await.unwrap();
        assert_eq!(*left.lock().unwrap(), vec!["workfort-app-notes-data-x"]);
        assert!(!engine.volume_exists(name).await.unwrap());
    }

    /// The same against a real engine. It only touches volumes it creates.
    #[tokio::test]
    #[ignore = "needs an engine: set WORKFORT_TEST_ENGINE to its endpoint"]
    async fn real_engine_removes_volumes_only_by_exact_name() {
        let endpoint = std::env::var("WORKFORT_TEST_ENGINE").expect("WORKFORT_TEST_ENGINE");
        let engine = BollardEngine::connect(&endpoint).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        let name = format!("workfort-test-{}", now.as_nanos());
        let longer = format!("{name}-x");
        let labels = BTreeMap::new();
        engine.create_volume(&longer, &labels).await.unwrap();

        assert!(!engine.volume_exists(&name).await.unwrap());
        assert!(matches!(
            engine.remove_volume(&name).await,
            Err(EngineError::NotFound(_))
        ));
        assert!(engine.volume_exists(&longer).await.unwrap());

        engine.create_volume(&name, &labels).await.unwrap();
        engine.remove_volume(&name).await.unwrap();
        assert!(!engine.volume_exists(&name).await.unwrap());
        assert!(engine.volume_exists(&longer).await.unwrap());
        engine.remove_volume(&longer).await.unwrap();
        assert!(!engine.volume_exists(&longer).await.unwrap());
    }

    #[test]
    fn create_body_binds_loopback_and_attaches_the_network() {
        let mut spec = ContainerSpec::new("workfort-pylon", "img");
        spec.ports.push(PortPublish {
            container_port: 18000,
            host_ip: "127.0.0.1".into(),
            host_port: 16180,
        });
        spec.mounts
            .push(MountSpec::volume("workfort-pylon-data", "/data", false));
        spec.network = NetworkAttach::Named {
            name: "workfort-local".into(),
            aliases: vec!["pylon".into()],
        };
        spec.cap_drop = vec!["NET_RAW".into()];
        let body = create_body(&spec);
        let hc = body.host_config.unwrap();
        let b = &hc.port_bindings.unwrap()["18000/tcp"].clone().unwrap()[0];
        assert_eq!(b.host_ip.as_deref(), Some("127.0.0.1"));
        assert_eq!(b.host_port.as_deref(), Some("16180"));
        assert_eq!(hc.network_mode.as_deref(), Some("workfort-local"));
        assert_eq!(hc.cap_drop.unwrap(), vec!["NET_RAW"]);
        let m = &hc.mounts.unwrap()[0];
        assert_eq!(m.typ, Some(MountTypeEnum::VOLUME));
        let eps = body.networking_config.unwrap().endpoints_config.unwrap();
        assert_eq!(
            eps["workfort-local"].aliases.clone().unwrap(),
            vec!["pylon"]
        );
    }

    #[test]
    fn create_body_publishes_one_port_on_several_addresses() {
        let mut spec = ContainerSpec::new("workfort-pylon", "img");
        for host_ip in ["127.0.0.1", "::1"] {
            spec.ports.push(PortPublish {
                container_port: 17000,
                host_ip: host_ip.into(),
                host_port: 16189,
            });
        }
        let bindings = create_body(&spec).host_config.unwrap().port_bindings;
        let ips: Vec<_> = bindings.unwrap()["17000/tcp"]
            .clone()
            .unwrap()
            .into_iter()
            .map(|b| (b.host_ip.unwrap(), b.host_port.unwrap()))
            .collect();
        let port = || "16189".to_string();
        assert_eq!(
            ips,
            vec![("127.0.0.1".into(), port()), ("::1".into(), port())]
        );
    }

    #[test]
    fn shared_bind_mounts_use_the_binds_form_with_a_shared_label() {
        let mut spec = ContainerSpec::new("workfort-auth-keeper", "img");
        spec.mounts.push(MountSpec::volume(
            "workfort-auth-keeper-state",
            "/state",
            false,
        ));
        spec.mounts.push(MountSpec::shared_bind(
            "/home/me/share",
            "/run/share",
            false,
        ));
        spec.mounts
            .push(MountSpec::bind("/run/e.sock", "/e.sock", false));
        let hc = create_body(&spec).host_config.unwrap();
        assert_eq!(hc.binds.unwrap(), vec!["/home/me/share:/run/share:z"]);
        let targets: Vec<_> = hc
            .mounts
            .unwrap()
            .into_iter()
            .map(|m| m.target.unwrap())
            .collect();
        assert_eq!(targets, vec!["/state", "/e.sock"]);
    }

    #[test]
    fn reads_the_file_out_of_an_engine_archive() {
        let mut b = tar::Builder::new(Vec::new());
        let data = br#"{"schema":"x"}"#;
        let mut h = tar::Header::new_gnu();
        h.set_size(data.len() as u64);
        h.set_mode(0o400);
        h.set_cksum();
        b.append_data(&mut h, "seed.json", &data[..]).unwrap();
        let archive = b.into_inner().unwrap();
        assert_eq!(first_file_in_tar(&archive).unwrap(), data);
    }

    #[test]
    fn upload_archive_keeps_owner_and_mode() {
        let archive = tar_of(&[UploadFile {
            name: "proxy.env".into(),
            data: b"HTTPS_PROXY=http://p:3128\n".to_vec(),
            mode: 0o400,
            uid: 1000,
            gid: 1000,
        }])
        .unwrap();
        let mut a = tar::Archive::new(archive.as_slice());
        let e = a.entries().unwrap().next().unwrap().unwrap();
        assert_eq!(e.header().uid().unwrap(), 1000);
        assert_eq!(e.header().mode().unwrap(), 0o400);
        assert_eq!(e.path().unwrap().to_str(), Some("proxy.env"));
    }

    #[test]
    fn normalizes_architectures() {
        assert_eq!(normalize_arch("x86_64"), "amd64");
        assert_eq!(normalize_arch("aarch64"), "arm64");
        assert_eq!(normalize_arch("arm64"), "arm64");
    }
}
