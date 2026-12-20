//! Company proxy and extra certificates (`local_get_network_config`,
//! `local_apply_network_config`).
//!
//! The full settings, proxy password included, live in the keychain. They are
//! pushed to Flow (`PUT /v1/agent-network`) and Combine (`PUT /api/v1/network`)
//! straight from there: their GET answers leave the password out, so they are
//! never read back and re-sent. Helper containers get them as files on the
//! `workfort-network` volume, readable by uid 1000 only.

use super::engine::{ContainerEngine, ContainerSpec, EngineError, MountSpec, UploadFile};
use super::secrets::{SecretStore, NETWORK_CONFIG_KEY};
use super::{bootstrap::labels, LABEL_SERVICE};
use serde::{Deserialize, Serialize};

pub const NETWORK_VOLUME: &str = "workfort-network";
pub const NETWORK_DIR: &str = "/run/workfort/network";
pub const PROXY_FILE: &str = "proxy.env";
pub const CA_FILE: &str = "extra-ca.pem";
const WRITER_CONTAINER: &str = "workfort-network-writer";
/// Adjutant images run as this user.
pub const HELPER_UID: u64 = 1000;

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetworkConfig {
    #[serde(default)]
    pub http_proxy: Option<String>,
    #[serde(default)]
    pub https_proxy: Option<String>,
    /// Applied to both proxies unless their URL already has credentials.
    #[serde(default)]
    pub proxy_username: Option<String>,
    #[serde(default)]
    pub proxy_password: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
    /// PEM certificates to trust in addition to the normal ones.
    #[serde(default)]
    pub extra_ca_pem: Option<String>,
}

impl std::fmt::Debug for NetworkConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NetworkConfig")
            .field("http_proxy", &self.http_proxy.as_deref().map(redacted))
            .field("https_proxy", &self.https_proxy.as_deref().map(redacted))
            .field("has_credentials", &self.has_credentials())
            .field("no_proxy", &self.no_proxy)
            .field("extra_ca_pem", &self.extra_ca_pem.as_ref().map(|p| p.len()))
            .finish()
    }
}

/// What the UI sees: never the user name or password.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetworkConfigView {
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub has_credentials: bool,
    pub no_proxy: Option<String>,
    pub extra_ca_pem: Option<String>,
    pub extra_ca_count: usize,
}

fn non_empty(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn redacted(url: &str) -> String {
    super::preflight::redact_proxy(url).0
}

impl NetworkConfig {
    pub fn has_credentials(&self) -> bool {
        non_empty(&self.proxy_username).is_some()
            || non_empty(&self.proxy_password).is_some()
            || [&self.http_proxy, &self.https_proxy]
                .iter()
                .any(|u| non_empty(u).is_some_and(|u| super::preflight::redact_proxy(u).1))
    }

    pub fn view(&self) -> NetworkConfigView {
        NetworkConfigView {
            http_proxy: non_empty(&self.http_proxy).map(redacted),
            https_proxy: non_empty(&self.https_proxy).map(redacted),
            has_credentials: self.has_credentials(),
            no_proxy: non_empty(&self.no_proxy).map(str::to_string),
            extra_ca_pem: non_empty(&self.extra_ca_pem).map(str::to_string),
            extra_ca_count: non_empty(&self.extra_ca_pem)
                .map(super::preflight::count_pem_certificates)
                .unwrap_or(0),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        for (name, v) in [
            ("HTTP proxy", &self.http_proxy),
            ("HTTPS proxy", &self.https_proxy),
        ] {
            if let Some(u) = non_empty(v) {
                let url = url::Url::parse(u).map_err(|_| format!("the {name} is not a URL"))?;
                if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                    return Err(format!("the {name} must be an http:// or https:// URL"));
                }
            }
        }
        if (non_empty(&self.proxy_username).is_some() || non_empty(&self.proxy_password).is_some())
            && non_empty(&self.http_proxy).is_none()
            && non_empty(&self.https_proxy).is_none()
        {
            return Err("a proxy user name or password needs a proxy".into());
        }
        if let Some(pem) = non_empty(&self.extra_ca_pem) {
            if super::preflight::count_pem_certificates(pem) == 0 {
                return Err("the extra certificates are not PEM certificates".into());
            }
        }
        Ok(())
    }

    /// The proxy URL with the URL-encoded user name and password.
    fn with_credentials(&self, url: Option<&str>) -> Option<String> {
        let raw = url?;
        let mut u = url::Url::parse(raw).ok()?;
        if u.username().is_empty() && u.password().is_none() {
            if let Some(user) = non_empty(&self.proxy_username) {
                let _ = u.set_username(user);
            }
            if let Some(pass) = non_empty(&self.proxy_password) {
                let _ = u.set_password(Some(pass));
            }
        }
        let s = u.to_string();
        // `Url` adds a trailing `/` to a bare origin; proxies don't want one.
        Some(if raw.ends_with('/') {
            s
        } else {
            s.trim_end_matches('/').to_string()
        })
    }

    pub fn effective_http_proxy(&self) -> Option<String> {
        self.with_credentials(non_empty(&self.http_proxy))
    }

    pub fn effective_https_proxy(&self) -> Option<String> {
        self.with_credentials(non_empty(&self.https_proxy))
    }

    pub fn has_proxy(&self) -> bool {
        non_empty(&self.http_proxy).is_some() || non_empty(&self.https_proxy).is_some()
    }

    /// The body of Flow's `PUT /v1/agent-network` and Combine's `PUT /api/v1/network`.
    pub fn push_body(&self) -> serde_json::Value {
        serde_json::json!({
            "http_proxy": self.effective_http_proxy().unwrap_or_default(),
            "https_proxy": self.effective_https_proxy().unwrap_or_default(),
            "no_proxy": non_empty(&self.no_proxy).unwrap_or_default(),
            "ca_bundle": non_empty(&self.extra_ca_pem).unwrap_or_default(),
        })
    }

    /// `proxy.env` for `ADJUTANT_PROXY_FILE`: one literal `NAME=value` per line.
    pub fn proxy_env_file(&self) -> Option<String> {
        if !self.has_proxy() {
            return None;
        }
        let mut out = String::new();
        if let Some(p) = self.effective_http_proxy() {
            out.push_str(&format!("HTTP_PROXY={p}\n"));
        }
        if let Some(p) = self.effective_https_proxy() {
            out.push_str(&format!("HTTPS_PROXY={p}\n"));
        }
        if let Some(n) = non_empty(&self.no_proxy) {
            let n: String = n.chars().filter(|c| *c != '\n' && *c != '\r').collect();
            out.push_str(&format!("NO_PROXY={n}\n"));
        }
        Some(out)
    }
}

/// Takes the stored user name and password into `config` when it has none, so
/// a page that never saw them can save the other settings.
pub fn keep_credentials(config: &mut NetworkConfig, stored: &NetworkConfig) {
    if config.has_proxy()
        && non_empty(&config.proxy_username).is_none()
        && non_empty(&config.proxy_password).is_none()
    {
        config.proxy_username = stored.proxy_username.clone();
        config.proxy_password = stored.proxy_password.clone();
    }
}

pub fn load(secrets: &SecretStore) -> Result<NetworkConfig, String> {
    match secrets.get(NETWORK_CONFIG_KEY)? {
        Some(json) => {
            serde_json::from_str(&json).map_err(|e| format!("stored network settings: {e}"))
        }
        None => Ok(NetworkConfig::default()),
    }
}

pub fn save(secrets: &SecretStore, cfg: &NetworkConfig) -> Result<(), String> {
    cfg.validate()?;
    let json = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
    secrets.set(NETWORK_CONFIG_KEY, &json)
}

/// Where a service's network endpoint is and how to call it.
#[derive(Debug, Clone)]
pub struct PushTarget {
    pub service: String,
    pub url: String,
}

pub fn push_targets(flow_base: &str, combine_base: &str) -> Vec<PushTarget> {
    vec![
        PushTarget {
            service: "flow".into(),
            url: format!("{}/v1/agent-network", flow_base.trim_end_matches('/')),
        },
        PushTarget {
            service: "combine".into(),
            url: format!("{}/api/v1/network", combine_base.trim_end_matches('/')),
        },
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushResult {
    pub service: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Replaces the settings in each service with the full settings (`PUT` only).
pub async fn push(
    client: &reqwest::Client,
    cfg: &NetworkConfig,
    targets: &[PushTarget],
    bearer: &str,
) -> Vec<PushResult> {
    let body = cfg.push_body();
    let mut out = Vec::new();
    for t in targets {
        let r = client
            .put(&t.url)
            .bearer_auth(bearer)
            .json(&body)
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await;
        out.push(match r {
            Ok(resp) if resp.status().is_success() => PushResult {
                service: t.service.clone(),
                ok: true,
                error: None,
            },
            Ok(resp) => PushResult {
                service: t.service.clone(),
                ok: false,
                // The answer may describe the proxy; keep only the status.
                error: Some(format!("{} answered {}", t.service, resp.status().as_u16())),
            },
            Err(e) => PushResult {
                service: t.service.clone(),
                ok: false,
                error: Some(format!(
                    "{} could not be reached: {}",
                    t.service,
                    e.without_url()
                )),
            },
        });
    }
    out
}

/// How helper containers get the settings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NetworkRuntime {
    /// Volume to mount read-only at [`NETWORK_DIR`], if there are files.
    pub volume: Option<String>,
    pub env: Vec<(String, String)>,
}

impl NetworkRuntime {
    pub fn apply(&self, spec: &mut ContainerSpec) {
        if let Some(v) = &self.volume {
            spec.mounts
                .push(MountSpec::volume(v.clone(), NETWORK_DIR, true));
        }
        spec.env.extend(self.env.iter().cloned());
    }
}

/// The files helper containers mount at `/run/workfort/network/`.
pub fn runtime_files(cfg: &NetworkConfig) -> Vec<UploadFile> {
    let mut files = Vec::new();
    if let Some(p) = cfg.proxy_env_file() {
        files.push(UploadFile {
            name: PROXY_FILE.into(),
            data: p.into_bytes(),
            mode: 0o400,
            uid: HELPER_UID,
            gid: HELPER_UID,
        });
    }
    if let Some(pem) = non_empty(&cfg.extra_ca_pem) {
        files.push(UploadFile {
            name: CA_FILE.into(),
            data: format!("{}\n", pem.trim_end()).into_bytes(),
            mode: 0o444,
            uid: HELPER_UID,
            gid: HELPER_UID,
        });
    }
    files
}

/// Rewrites the `workfort-network` volume from `cfg` (a fresh volume, so a
/// removed password doesn't linger) and returns how to mount it.
pub async fn write_runtime(
    engine: &dyn ContainerEngine,
    image: &str,
    cfg: &NetworkConfig,
) -> Result<NetworkRuntime, String> {
    write_runtime_to(engine, image, cfg, NETWORK_VOLUME).await
}

/// How a container mounts the settings of `cfg` from `volume`, without writing
/// anything: the same answer as [`write_runtime_to`].
pub fn runtime_layout(cfg: &NetworkConfig, volume: &str) -> NetworkRuntime {
    let files = runtime_files(cfg);
    if files.is_empty() {
        return NetworkRuntime::default();
    }
    let env = files
        .iter()
        .map(|f| {
            let key = if f.name == PROXY_FILE {
                "ADJUTANT_PROXY_FILE"
            } else {
                "ADJUTANT_EXTRA_CA_FILE"
            };
            (key.to_string(), format!("{NETWORK_DIR}/{}", f.name))
        })
        .collect();
    NetworkRuntime {
        volume: Some(volume.into()),
        env,
    }
}

/// [`write_runtime`] into a volume of its own, for a container that stays
/// (the shared volume can't be removed while one uses it). The container must
/// be gone before this is called.
pub async fn write_runtime_to(
    engine: &dyn ContainerEngine,
    image: &str,
    cfg: &NetworkConfig,
    volume: &str,
) -> Result<NetworkRuntime, String> {
    let writer = if volume == NETWORK_VOLUME {
        WRITER_CONTAINER.to_string()
    } else {
        format!("{volume}-writer")
    };
    let _ = engine.remove_container(&writer).await;
    match engine.remove_volume(volume).await {
        Ok(()) | Err(EngineError::NotFound(_)) => {}
        Err(e) => return Err(format!("the network settings volume is in use: {e}")),
    }
    let files = runtime_files(cfg);
    if files.is_empty() {
        return Ok(NetworkRuntime::default());
    }
    engine
        .create_volume(volume, &labels(&[(LABEL_SERVICE, "network")]))
        .await
        .map_err(|e| e.to_string())?;
    let mut spec = ContainerSpec::new(&writer, image);
    spec.labels = labels(&[(LABEL_SERVICE, "network")]);
    spec.entrypoint = Some(vec!["true".into()]);
    spec.mounts
        .push(MountSpec::volume(volume, NETWORK_DIR, false));
    engine
        .create_container(&spec)
        .await
        .map_err(|e| e.to_string())?;
    let uploaded = engine.upload_files(&writer, NETWORK_DIR, &files).await;
    let _ = engine.remove_container(&writer).await;
    uploaded.map_err(|e| e.to_string())?;
    Ok(runtime_layout(cfg, volume))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use axum::{extract::State, http::HeaderMap, routing::any, Json, Router};
    use std::sync::{Arc, Mutex};

    fn corp() -> NetworkConfig {
        NetworkConfig {
            http_proxy: Some("http://proxy.corp:3128".into()),
            https_proxy: Some("http://proxy.corp:3128".into()),
            proxy_username: Some("kaz".into()),
            proxy_password: Some("p@ss:word/1".into()),
            no_proxy: Some("intranet.corp".into()),
            extra_ca_pem: Some(
                "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----".into(),
            ),
        }
    }

    #[test]
    fn saved_credentials_stay_when_the_page_sends_none() {
        let stored = corp();
        let mut edited = NetworkConfig {
            http_proxy: Some("http://other.corp:3128".into()),
            ..NetworkConfig::default()
        };
        keep_credentials(&mut edited, &stored);
        assert_eq!(edited.proxy_username.as_deref(), Some("kaz"));
        assert_eq!(edited.proxy_password.as_deref(), Some("p@ss:word/1"));
        assert_eq!(edited.http_proxy.as_deref(), Some("http://other.corp:3128"));

        // With no proxy left there is nothing to sign in to.
        let mut cleared = NetworkConfig::default();
        keep_credentials(&mut cleared, &stored);
        assert_eq!(cleared.proxy_username, None);
        assert_eq!(cleared.proxy_password, None);

        // A typed user name or password replaces them.
        let mut typed = NetworkConfig {
            http_proxy: Some("http://other.corp:3128".into()),
            proxy_username: Some("new".into()),
            ..NetworkConfig::default()
        };
        keep_credentials(&mut typed, &stored);
        assert_eq!(typed.proxy_username.as_deref(), Some("new"));
        assert_eq!(typed.proxy_password, None);
    }

    #[test]
    fn credentials_are_url_encoded_and_hidden_from_views() {
        let c = corp();
        assert_eq!(
            c.effective_https_proxy().as_deref(),
            Some("http://kaz:p%40ss%3Aword%2F1@proxy.corp:3128")
        );
        let v = c.view();
        assert!(v.has_credentials);
        assert_eq!(v.https_proxy.as_deref(), Some("http://proxy.corp:3128/"));
        assert_eq!(v.extra_ca_count, 1);
        let shown = format!("{:?} {}", c, serde_json::to_string(&v).unwrap());
        assert!(!shown.contains("p@ss") && !shown.contains("p%40ss") && !shown.contains("kaz"));
    }

    #[test]
    fn proxy_env_file_lists_literal_values() {
        let f = corp().proxy_env_file().unwrap();
        assert_eq!(
            f,
            "HTTP_PROXY=http://kaz:p%40ss%3Aword%2F1@proxy.corp:3128\n\
             HTTPS_PROXY=http://kaz:p%40ss%3Aword%2F1@proxy.corp:3128\n\
             NO_PROXY=intranet.corp\n"
        );
        assert_eq!(NetworkConfig::default().proxy_env_file(), None);
    }

    #[test]
    fn validation() {
        assert!(corp().validate().is_ok());
        let mut c = corp();
        c.https_proxy = Some("socks5://x:1".into());
        assert!(c.validate().is_err());
        let mut c = corp();
        c.extra_ca_pem = Some("not a cert".into());
        assert!(c.validate().is_err());
        let c = NetworkConfig {
            proxy_password: Some("x".into()),
            ..Default::default()
        };
        assert!(c.validate().is_err());
    }

    #[test]
    fn settings_round_trip_through_the_secret_store() {
        let dir = tempfile::tempdir().unwrap();
        let s = SecretStore::file_only(dir.path());
        assert_eq!(load(&s).unwrap(), NetworkConfig::default());
        save(&s, &corp()).unwrap();
        assert_eq!(load(&s).unwrap(), corp());
    }

    #[tokio::test]
    async fn push_sends_full_settings_with_put_and_never_reads_them_back() {
        type Seen = Arc<Mutex<Vec<(String, String, Option<String>, serde_json::Value)>>>;
        let seen: Seen = Arc::default();
        async fn record(
            State(seen): State<Seen>,
            method: axum::http::Method,
            uri: axum::http::Uri,
            headers: HeaderMap,
            body: String,
        ) -> Json<serde_json::Value> {
            let auth = headers
                .get("authorization")
                .map(|v| v.to_str().unwrap().to_string());
            let json = serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
            seen.lock()
                .unwrap()
                .push((method.to_string(), uri.path().to_string(), auth, json));
            // What a GET would return: no password. It must never be sent back.
            Json(
                serde_json::json!({"https_proxy": "http://proxy.corp:3128", "https_proxy_has_credentials": true}),
            )
        }
        let app = Router::new().fallback(any(record)).with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let res = push(
            &reqwest::Client::new(),
            &corp(),
            &push_targets(&base, &base),
            "jwt-1",
        )
        .await;
        assert!(res.iter().all(|r| r.ok), "{res:?}");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|(m, ..)| m == "PUT"));
        assert_eq!(seen[0].1, "/v1/agent-network");
        assert_eq!(seen[1].1, "/api/v1/network");
        for (_, _, auth, body) in seen.iter() {
            assert_eq!(auth.as_deref(), Some("Bearer jwt-1"));
            assert_eq!(
                body["https_proxy"],
                "http://kaz:p%40ss%3Aword%2F1@proxy.corp:3128"
            );
            assert_eq!(body["no_proxy"], "intranet.corp");
            assert!(body["ca_bundle"]
                .as_str()
                .unwrap()
                .contains("BEGIN CERTIFICATE"));
        }
    }

    #[tokio::test]
    async fn push_reports_failures_without_the_body() {
        let res = push(
            &reqwest::Client::new(),
            &corp(),
            &push_targets("http://127.0.0.1:9", "http://127.0.0.1:9"),
            "jwt",
        )
        .await;
        assert!(res.iter().all(|r| !r.ok));
        assert!(res
            .iter()
            .all(|r| !r.error.as_ref().unwrap().contains("p%40ss")));
    }

    #[tokio::test]
    async fn runtime_files_are_written_for_uid_1000_into_a_fresh_volume() {
        let e = MockEngine::new();
        let rt = write_runtime(&e, "tools-updater", &corp()).await.unwrap();
        assert_eq!(rt.volume.as_deref(), Some(NETWORK_VOLUME));
        assert!(rt.env.contains(&(
            "ADJUTANT_PROXY_FILE".into(),
            "/run/workfort/network/proxy.env".into()
        )));
        assert!(rt.env.contains(&(
            "ADJUTANT_EXTRA_CA_FILE".into(),
            "/run/workfort/network/extra-ca.pem".into()
        )));
        e.with(|s| {
            assert_eq!(s.uploads.len(), 2);
            for (c, dir, f) in &s.uploads {
                assert_eq!(c, WRITER_CONTAINER);
                assert_eq!(dir, NETWORK_DIR);
                assert_eq!(f.uid, 1000);
                assert_eq!(f.gid, 1000);
            }
            assert_eq!(s.uploads[0].2.mode, 0o400);
            assert!(!s.containers.contains_key(WRITER_CONTAINER));
            assert_eq!(
                s.volumes[NETWORK_VOLUME].get("dev.workfort.local").unwrap(),
                "1"
            );
        });
        let calls = e.calls();
        let removed = calls
            .iter()
            .position(|c| c == "remove_volume workfort-network")
            .unwrap();
        let created = calls
            .iter()
            .position(|c| c == "create_volume workfort-network")
            .unwrap();
        assert!(removed < created);

        // No settings: no files, no volume.
        let rt = write_runtime(&e, "tools-updater", &NetworkConfig::default())
            .await
            .unwrap();
        assert_eq!(rt, NetworkRuntime::default());
        assert!(!e.with(|s| s.volumes.contains_key(NETWORK_VOLUME)));
    }
}
