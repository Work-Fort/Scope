use scope_core::domain::session::FortTokens;
use scope_core::domain::Store;
use scope_core::infra::discovery::ServiceDiscovery;
use scope_core::infra::oidc::{OidcConfig, OidcDiscovery, PkceChallenge};
use scope_core::infra::proxy::ProxyHandler;
use scope_core::infra::tls;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;

/// In-memory token store. Keyed by fort name.
/// JWTs and session tokens live here — never in the webview.
#[derive(Clone)]
pub struct TokenStore {
    pub forts: Arc<Mutex<HashMap<String, FortTokens>>>,
}

impl TokenStore {
    pub fn new() -> Self {
        Self {
            forts: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn get(&self, fort: &str) -> Option<FortTokens> {
        let map = self.forts.lock().unwrap();
        let t = map.get(fort)?;
        Some(FortTokens {
            jwt: t.jwt.clone(),
            refresh_token: t.refresh_token.clone(),
            expiry: t.expiry,
            auth_url: t.auth_url.clone(),
        })
    }

    pub fn set(&self, fort: &str, tokens: FortTokens) {
        self.forts.lock().unwrap().insert(fort.to_string(), tokens);
    }

    pub fn remove(&self, fort: &str) {
        self.forts.lock().unwrap().remove(fort);
    }

    /// Returns a snapshot of all fort names and their tokens.
    pub fn all(&self) -> Vec<(String, FortTokens)> {
        self.forts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| {
                (
                    k.clone(),
                    FortTokens {
                        jwt: v.jwt.clone(),
                        refresh_token: v.refresh_token.clone(),
                        expiry: v.expiry,
                        auth_url: v.auth_url.clone(),
                    },
                )
            })
            .collect()
    }
}

/// In-flight OIDC PKCE login state keyed by fort name.
#[derive(Clone)]
pub struct PendingOidcLogin {
    pub config: OidcConfig,
    pub discovery: OidcDiscovery,
    pub pkce: PkceChallenge,
}

#[derive(Clone, Default)]
pub struct PendingOidcStore {
    inner: Arc<Mutex<HashMap<String, PendingOidcLogin>>>,
}

impl PendingOidcStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, fort: &str, pending: PendingOidcLogin) {
        self.inner.lock().unwrap().insert(fort.to_string(), pending);
    }

    pub fn take(&self, fort: &str) -> Option<PendingOidcLogin> {
        self.inner.lock().unwrap().remove(fort)
    }
}

/// State shared across the Tauri app.
/// Uses scope-core's ProxyHandler for HTTP forwarding and Store for persistence.
#[derive(Clone)]
pub struct AppState {
    pub client: reqwest::Client,
    pub proxy: Arc<ProxyHandler>,
    pub tokens: TokenStore,
    pub pending_oidc: PendingOidcStore,
    pub store: Arc<dyn Store>,
    pub discovery: Arc<ServiceDiscovery>,
    pub api_base: Url,
}

impl AppState {
    pub fn new(api_base_url: &str, store: Arc<dyn Store>) -> Self {
        let client = tls::build_reqwest_client(Duration::from_secs(15), &[]).unwrap_or_else(|e| {
            log::warn!("falling back to default Tauri reqwest client: {e}");
            reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .expect("Failed to build HTTP client")
        });

        Self {
            client,
            proxy: Arc::new(ProxyHandler::new()),
            tokens: TokenStore::new(),
            pending_oidc: PendingOidcStore::new(),
            store,
            discovery: Arc::new(ServiceDiscovery::new()),
            api_base: Url::parse(api_base_url).expect("Invalid API base URL"),
        }
    }
}

/// Determines whether a request path should be proxied to the API backend.
pub fn should_proxy(path: &str) -> bool {
    path.starts_with("/api/") || path.starts_with("/forts/")
}

/// Extracts the fort name from a path like `/forts/{fort}/api/...`.
/// Returns None for paths that don't match the pattern (e.g. `/api/forts`).
pub fn extract_fort_name(path: &str) -> Option<&str> {
    let path = path.strip_prefix("/forts/")?;
    path.split('/').next().filter(|s| !s.is_empty())
}

/// Extracts `(fort, service, rest_path)` from `/forts/{fort}/api/{service}/{rest...}`.
pub fn extract_fort_service_path(path: &str) -> Option<(&str, &str, String)> {
    let after_forts = path.strip_prefix("/forts/")?;
    let (fort, rest) = after_forts.split_once('/')?;
    if fort.is_empty() {
        return None;
    }
    let after_api = rest.strip_prefix("api/")?;
    if let Some((service, service_rest)) = after_api.split_once('/') {
        Some((fort, service, format!("/{service_rest}")))
    } else if !after_api.is_empty() {
        Some((fort, after_api, "/".to_string()))
    } else {
        None
    }
}

/// Proxies a request to the direct Sharkfin server when an OIDC fort session is
/// stored in SQLite, or falls back to `WORKFORT_API_URL` (`scope-server`).
pub async fn proxy_request(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<Vec<u8>>,
    content_type: Option<&str>,
) -> Result<(Vec<u8>, u16, String), String> {
    let mut headers = Vec::new();
    if let Some(ct) = content_type {
        headers.push(("Content-Type".to_string(), ct.to_string()));
    }

    let fort_name = extract_fort_name(path);
    let in_mem_token = fort_name
        .and_then(|name| state.tokens.get(name))
        .map(|t| t.jwt);

    if let Some((fort, service, service_path)) = extract_fort_service_path(path) {
        if let Ok(Some(oidc)) = state.store.get_oidc_session(fort).await {
            if service != "services" && service != "session" && service != "notifications" && service != "config" {
                let bearer = in_mem_token.or(oidc.session_token);
                let resp = state
                    .proxy
                    .forward_http(
                        &oidc.server_url,
                        method,
                        &service_path,
                        query,
                        &headers,
                        body,
                        bearer.as_deref(),
                    )
                    .await
                    .map_err(|e| format!("Direct proxy error: {e}"))?;

                let ct = resp
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                    .map(|(_, v)| v.clone())
                    .unwrap_or_else(|| "application/octet-stream".to_string());
                return Ok((resp.body, resp.status, ct));
            }
        }
    }

    let service_url = state.api_base.as_str().trim_end_matches('/');
    let resp = state
        .proxy
        .forward_http(
            service_url,
            method,
            path,
            query,
            &headers,
            body,
            in_mem_token.as_deref(),
        )
        .await
        .map_err(|e| format!("Proxy error: {e}"))?;

    let ct = resp
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "application/octet-stream".to_string());

    Ok((resp.body, resp.status, ct))
}

/// Attempts to refresh the JWT for a specific fort using its stored refresh token.
/// OIDC-backed forts use long-lived revocable Sharkfin sessions (not Passport refresh),
/// so they return false when `refresh_token` is empty.
pub async fn try_refresh(state: &AppState, fort_name: &str) -> bool {
    let tokens = match state.tokens.get(fort_name) {
        Some(t) => t,
        None => return false,
    };

    if tokens.refresh_token.is_empty() {
        return false;
    }

    let target = format!("{}/v1/auth/refresh", tokens.auth_url);
    let resp = state
        .client
        .post(&target)
        .json(&serde_json::json!({ "refresh_token": tokens.refresh_token }))
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            if let Ok(body) = r.json::<serde_json::Value>().await {
                let jwt = body.get("token").and_then(|v| v.as_str());
                let rt = body.get("refresh_token").and_then(|v| v.as_str());
                let exp = body.get("expires_in").and_then(|v| v.as_u64());

                if let (Some(jwt), Some(rt)) = (jwt, rt) {
                    let expiry = Instant::now() + Duration::from_secs(exp.unwrap_or(900));
                    state.tokens.set(
                        fort_name,
                        FortTokens {
                            jwt: jwt.to_string(),
                            refresh_token: rt.to_string(),
                            expiry,
                            auth_url: tokens.auth_url.clone(),
                        },
                    );
                    return true;
                }
            }
            false
        }
        _ => {
            state.tokens.remove(fort_name);
            false
        }
    }
}

/// Proxy with automatic 401 retry: if the first request returns 401,
/// attempt a per-fort token refresh and retry once.
pub async fn proxy_with_refresh(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<Vec<u8>>,
    content_type: Option<&str>,
) -> Result<(Vec<u8>, u16, String), String> {
    let result = proxy_request(state, method, path, query, body.clone(), content_type).await?;

    if result.1 == 401 {
        if let Some(fort_name) = extract_fort_name(path) {
            if try_refresh(state, fort_name).await {
                return proxy_request(state, method, path, query, body, content_type).await;
            }
        }
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fort_and_service_paths() {
        assert_eq!(extract_fort_name("/forts/default/api/services"), Some("default"));
        assert_eq!(extract_fort_name("/api/forts"), None);
        assert_eq!(
            extract_fort_service_path("/forts/default/api/sharkfin/v1/channels"),
            Some(("default", "sharkfin", "/v1/channels".to_string()))
        );
        assert_eq!(
            extract_fort_service_path("/forts/default/api/services"),
            Some(("default", "services", "/".to_string()))
        );
    }

    #[test]
    fn pending_oidc_store_roundtrip() {
        let store = PendingOidcStore::new();
        let pkce = scope_core::infra::oidc::generate_pkce();
        store.insert(
            "default",
            PendingOidcLogin {
                config: OidcConfig {
                    server_url: "https://chat.example.com".into(),
                    issuer_url: "https://id.example.com".into(),
                    client_id: "client-1".into(),
                    redirect_uri: "workfort://auth/callback".into(),
                    scopes: vec!["openid".into()],
                },
                discovery: OidcDiscovery {
                    authorization_endpoint: "https://id.example.com/authorize".into(),
                    token_endpoint: "https://id.example.com/token".into(),
                    end_session_endpoint: None,
                },
                pkce: pkce.clone(),
            },
        );
        let taken = store.take("default").unwrap();
        assert_eq!(taken.pkce.state, pkce.state);
        assert!(store.take("default").is_none());
    }
}
