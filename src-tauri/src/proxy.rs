use crate::app_variant::AppVariant;
use scope_core::domain::session::FortTokens;
use scope_core::domain::Store;
use scope_core::infra::discovery::ServiceDiscovery;
use scope_core::infra::oidc::{OidcConfig, OidcDiscovery, PkceChallenge};
use scope_core::infra::proxy::{ProxyHandler, BUFFERED_TIMEOUT};
use scope_core::infra::tls;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU16, Ordering};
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
    pub pylon_url: Option<String>,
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

/// Total time limits for buffered requests (tests use short ones).
#[derive(Debug, Clone, Copy)]
pub struct BufferedTimeouts {
    /// Every request without a limit of its own.
    pub normal: Duration,
    /// Flow's provider test, which can take a little over a minute.
    pub provider_test: Duration,
}

impl Default for BufferedTimeouts {
    fn default() -> Self {
        Self {
            normal: BUFFERED_TIMEOUT,
            provider_test: Duration::from_secs(120),
        }
    }
}

impl BufferedTimeouts {
    /// The limit for a request to `path` as the webview sent it (`/forts/...`).
    fn for_request(&self, method: &str, path: &str) -> Duration {
        if is_provider_test_request(method, path) {
            self.provider_test
        } else {
            self.normal
        }
    }
}

/// State shared across the Tauri app.
/// Uses scope-core's ProxyHandler for HTTP forwarding and Store for persistence.
#[derive(Clone)]
pub struct AppState {
    pub client: reqwest::Client,
    pub proxy: Arc<ProxyHandler>,
    pub buffered_timeouts: BufferedTimeouts,
    pub tokens: TokenStore,
    pub pending_oidc: PendingOidcStore,
    pub store: Arc<dyn Store>,
    #[allow(dead_code)]
    pub discovery: Arc<ServiceDiscovery>,
    pub api_base: Url,
    pub ws_proxy_port: Arc<AtomicU16>,
    /// Loopback media proxy port and upload secret, once started.
    pub media_proxy: Arc<std::sync::OnceLock<crate::media_proxy::MediaProxyInfo>>,
    pub data_dir: std::path::PathBuf,
    pub discovered_services: Arc<Mutex<HashMap<String, Vec<scope_core::domain::TrackedService>>>>,
    pub oidc_refresh_lock: Arc<tokio::sync::Mutex<()>>,
    pub services_last_refreshed: Arc<Mutex<HashMap<String, Instant>>>,
    /// Current app badge count per service of the default fort (the
    /// `{"type":"badge"}` notification frames); only non-zero counts are kept.
    pub service_badges: Arc<Mutex<HashMap<String, u64>>>,
    /// Fort and app allowlist built into this binary, if any.
    pub variant: Arc<AppVariant>,
}

/// Tauri event carrying one service's app badge count (`{ service, count }`).
pub const SERVICE_BADGE_EVENT: &str = "workfort://service-badge";

/// Tells the webview a service's app badge count changed.
pub fn emit_service_badge<R: tauri::Runtime>(app: &tauri::AppHandle<R>, service: &str, count: u64) {
    use tauri::Emitter;
    if let Err(e) = app.emit(
        SERVICE_BADGE_EVENT,
        serde_json::json!({ "service": service, "count": count }),
    ) {
        log::warn!("failed to emit service badge event: {e}");
    }
}

impl AppState {
    pub fn new(api_base_url: &str, store: Arc<dyn Store>, data_dir: std::path::PathBuf) -> Self {
        let client = tls::build_reqwest_client(Duration::from_secs(15), &[]).unwrap_or_else(|e| {
            log::warn!("falling back to default Tauri reqwest client: {e}");
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()
                .expect("Failed to build HTTP client")
        });

        Self {
            client,
            proxy: Arc::new(ProxyHandler::new()),
            buffered_timeouts: BufferedTimeouts::default(),
            tokens: TokenStore::new(),
            pending_oidc: PendingOidcStore::new(),
            store,
            discovery: Arc::new(ServiceDiscovery::new()),
            api_base: Url::parse(api_base_url).expect("Invalid API base URL"),
            ws_proxy_port: Arc::new(AtomicU16::new(0)),
            media_proxy: Arc::new(std::sync::OnceLock::new()),
            data_dir,
            discovered_services: Arc::new(Mutex::new(HashMap::new())),
            oidc_refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
            services_last_refreshed: Arc::new(Mutex::new(HashMap::new())),
            service_badges: Arc::new(Mutex::new(HashMap::new())),
            variant: Arc::new(AppVariant::built_in()),
        }
    }

    /// Stores a service's badge count; returns whether it changed.
    pub fn set_service_badge(&self, service: &str, count: u64) -> bool {
        let mut badges = self.service_badges.lock().unwrap();
        let prev = if count == 0 {
            badges.remove(service)
        } else {
            badges.insert(service.to_string(), count)
        };
        prev.unwrap_or(0) != count
    }

    /// The current non-zero badge counts.
    pub fn service_badges(&self) -> HashMap<String, u64> {
        self.service_badges.lock().unwrap().clone()
    }

    /// Clears every badge whose service `keep` rejects; returns the cleared
    /// service names.
    pub fn retain_service_badges(&self, keep: impl Fn(&str) -> bool) -> Vec<String> {
        let mut badges = self.service_badges.lock().unwrap();
        let mut cleared: Vec<String> = badges.keys().filter(|name| !keep(name)).cloned().collect();
        cleared.sort();
        for name in &cleared {
            badges.remove(name);
        }
        cleared
    }

    fn services_cache_path(&self, fort: &str) -> std::path::PathBuf {
        let safe: String = fort
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        self.data_dir.join(format!("services-{safe}.json"))
    }

    /// Keeps the fort's services, without those this build doesn't show, and
    /// returns what it kept.
    pub fn set_discovered_services(
        &self,
        fort: &str,
        services: Vec<scope_core::domain::TrackedService>,
    ) -> Vec<scope_core::domain::TrackedService> {
        let services = self.variant.filter_services(services);
        let path = self.services_cache_path(fort);
        if let Ok(json) = serde_json::to_string(&services) {
            let _ = std::fs::write(path, json);
        }
        self.discovered_services
            .lock()
            .unwrap()
            .insert(fort.to_string(), services.clone());
        services
    }

    pub fn get_discovered_services(&self, fort: &str) -> Vec<scope_core::domain::TrackedService> {
        self.discovered_services
            .lock()
            .unwrap()
            .get(fort)
            .cloned()
            .unwrap_or_default()
    }

    pub fn hydrate_discovered_services(&self, fort: &str) {
        let path = self.services_cache_path(fort);
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(services) =
                serde_json::from_str::<Vec<scope_core::domain::TrackedService>>(&raw)
            {
                self.discovered_services
                    .lock()
                    .unwrap()
                    .insert(fort.to_string(), self.variant.filter_services(services));
            }
        }
    }

    pub fn resolve_service_base_url(&self, fort: &str, service: &str) -> Option<String> {
        self.discovered_services
            .lock()
            .unwrap()
            .get(fort)
            .and_then(|svcs| svcs.iter().find(|s| s.name == service && !s.is_hosted()))
            .map(|s| s.base_url.trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
    }

    /// Whether `service` is hosted by a project (and no fort-wide service has the
    /// same name). Such a service is never proxied: it would get the user's token.
    pub fn is_hosted_service(&self, fort: &str, service: &str) -> bool {
        let services = self.discovered_services.lock().unwrap();
        let mut named = services
            .get(fort)
            .into_iter()
            .flatten()
            .filter(|s| s.name == service)
            .peekable();
        named.peek().is_some() && named.all(|s| s.is_hosted())
    }

    /// Clears every badge of the (default) fort on sign-out and tells the
    /// webview (`count: 0` per service).
    pub fn clear_service_badges_on_sign_out<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        fort: &str,
    ) {
        if fort != "default" {
            return;
        }
        for service in self.retain_service_badges(|_| false) {
            emit_service_badge(app, &service, 0);
        }
    }

    pub fn clear_discovered_services(&self, fort: &str) {
        self.discovered_services.lock().unwrap().remove(fort);
        self.services_last_refreshed.lock().unwrap().remove(fort);
        let _ = std::fs::remove_file(self.services_cache_path(fort));
    }
}

fn is_sharkfin_service(
    service: &str,
    base_url: &str,
    stored: Option<&scope_core::domain::StoredOidcSession>,
) -> bool {
    service == "sharkfin"
        || stored.is_some_and(|s| {
            !s.server_url.is_empty()
                && s.server_url.trim_end_matches('/') == base_url.trim_end_matches('/')
        })
}

/// Determines whether a request path should be proxied to the API backend.
pub fn should_proxy(path: &str) -> bool {
    path.starts_with("/api/") || extract_fort_service_path(path).is_some()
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

/// A fort service reached directly (OIDC session), bypassing `scope-server`.
pub struct DirectTarget {
    pub base_url: String,
    pub is_sharkfin: bool,
    pub oidc: Option<scope_core::domain::StoredOidcSession>,
}

impl DirectTarget {
    /// Whether the fort's OIDC token may go to this service: only to the ones
    /// Pylon lists, so never in a session without Pylon. Sharkfin has its own
    /// session token instead.
    fn takes_oidc_token(&self) -> bool {
        !self.is_sharkfin
            && self
                .oidc
                .as_ref()
                .and_then(|o| o.pylon_url.as_deref())
                .is_some_and(|u| !u.trim().is_empty())
    }
}

/// The answer to a request for a hosted service.
pub const HOSTED_REFUSED: &str = "hosted services are not available through the proxy";

/// Fort services answered locally (see `lib.rs`) rather than proxied directly.
pub fn is_local_fort_service(service: &str) -> bool {
    matches!(
        service,
        "services" | "session" | "notifications" | "config" | "theme"
    )
}

/// Resolves a fort service to its direct base URL, when one is known. `None` for
/// a hosted service; callers with a fallback must refuse it themselves (see
/// [`AppState::is_hosted_service`]).
pub async fn resolve_direct_target(
    state: &AppState,
    fort: &str,
    service: &str,
) -> Option<DirectTarget> {
    if is_local_fort_service(service) || state.is_hosted_service(fort, service) {
        return None;
    }
    let oidc = state.store.get_oidc_session(fort).await.ok().flatten();
    let base_url = state.resolve_service_base_url(fort, service).or_else(|| {
        if service == "sharkfin" {
            oidc.as_ref()
                .map(|o| o.server_url.clone())
                .filter(|u| !u.is_empty())
        } else {
            None
        }
    })?;
    let is_sharkfin = is_sharkfin_service(service, &base_url, oidc.as_ref());
    Some(DirectTarget {
        base_url,
        is_sharkfin,
        oidc,
    })
}

/// Bearer for a direct target: the Sharkfin session token, or the fort's
/// OIDC access token for the other services Pylon lists.
pub fn direct_bearer(state: &AppState, fort: &str, target: &DirectTarget) -> Option<String> {
    if target.is_sharkfin {
        state
            .tokens
            .get(fort)
            .map(|t| t.jwt)
            .or_else(|| target.oidc.as_ref().and_then(|o| o.session_token.clone()))
    } else if !target.takes_oidc_token() {
        None
    } else {
        target
            .oidc
            .as_ref()
            .and_then(|o| o.oidc_token.clone())
            .filter(|t| !t.is_empty())
    }
}

/// A freshly refreshed OIDC token for a direct target, if it may get one.
pub async fn refresh_direct_bearer(
    state: &AppState,
    fort: &str,
    target: &DirectTarget,
) -> Option<String> {
    if !target.takes_oidc_token() {
        return None;
    }
    crate::auth::refresh_oidc_token(state, fort).await
}

/// True when the request is a signed media GET/HEAD
/// (`/forts/{fort}/api/{service}/media/{att_id}?exp&sig`). The signature is the
/// authorization: such requests never get a token.
pub fn is_signed_media_request(method: &str, path: &str, query: Option<&str>) -> bool {
    matches!(method, "GET" | "HEAD")
        && extract_fort_service_path(path).is_some_and(|(_, _, rest)| {
            scope_core::infra::proxy::is_signed_media_path(&rest, query)
        })
}

/// True for Flow's provider test:
/// `POST /forts/{fort}/api/flow/v1/agent-providers/{id}/test`.
fn is_provider_test_request(method: &str, path: &str) -> bool {
    method == "POST"
        && extract_fort_service_path(path).is_some_and(|(_, service, rest)| {
            service == "flow"
                && rest
                    .strip_prefix("/v1/agent-providers/")
                    .and_then(|rest| rest.strip_suffix("/test"))
                    .is_some_and(|id| !id.is_empty() && !id.contains('/'))
        })
}

/// Request headers worth forwarding from the webview: everything end-to-end
/// (`Range`, `If-Range`, `If-None-Match`, `Accept`, custom `X-*` headers, ...)
/// except credentials, framing and browser-context headers. The proxy adds its
/// own bearer token; bodies are re-framed; responses stay identity-encoded.
pub fn forwardable_request_headers<'a>(
    headers: impl IntoIterator<Item = (&'a str, &'a [u8])>,
) -> Vec<(String, String)> {
    headers
        .into_iter()
        .filter(|(name, _)| {
            let n = name.to_ascii_lowercase();
            !(scope_core::infra::proxy::is_hop_by_hop(&n)
                || n.starts_with("sec-")
                || matches!(
                    n.as_str(),
                    "host"
                        | "cookie"
                        | "authorization"
                        | "origin"
                        | "referer"
                        | "content-length"
                        | "accept-encoding"
                ))
        })
        .filter_map(|(name, value)| {
            std::str::from_utf8(value)
                .ok()
                .map(|v| (name.to_string(), v.to_string()))
        })
        .collect()
}

/// Request headers for the `proxy_http` command (non-GET fetches from the
/// webview): the page's forwardable headers (`If-Match`, `If-None-Match`,
/// `Accept`, ...; see [`forwardable_request_headers`]) plus the body's content
/// type, which wins over any `Content-Type` among `headers`.
pub fn proxy_http_request_headers(
    content_type: Option<String>,
    headers: Option<Vec<(String, String)>>,
) -> Vec<(String, String)> {
    let headers = headers.unwrap_or_default();
    let mut out: Vec<(String, String)> =
        forwardable_request_headers(headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())))
            .into_iter()
            .filter(|(k, _)| !(content_type.is_some() && k.eq_ignore_ascii_case("content-type")))
            .collect();
    if let Some(ct) = content_type {
        out.push(("Content-Type".to_string(), ct));
    }
    out
}

/// Response headers returned to the webview: every end-to-end header
/// (`Content-Range`, `Accept-Ranges`, `ETag`, `Content-Disposition`,
/// `Cache-Control`, CSP, `X-Content-Type-Options`, ...). Hop-by-hop headers,
/// `Content-Length` (re-framed by the webview) and `Set-Cookie` are dropped.
pub fn passthrough_response_headers(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(k, _)| {
            !scope_core::infra::proxy::is_hop_by_hop(k)
                && !k.eq_ignore_ascii_case("content-length")
                && !k.eq_ignore_ascii_case("access-control-allow-origin")
                // Credentials stay in Rust: the webview never held these cookies.
                && !k.eq_ignore_ascii_case("set-cookie")
        })
        .cloned()
        .collect()
}

/// A proxied response: status, end-to-end headers and the buffered body.
pub struct ProxiedResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl ProxiedResponse {
    pub fn content_type(&self) -> String {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.clone())
            .unwrap_or_else(|| "application/octet-stream".to_string())
    }

    fn from_core(resp: scope_core::infra::proxy::ProxyResponse) -> Self {
        Self {
            status: resp.status,
            headers: resp.headers,
            body: resp.body,
        }
    }
}

/// Signed media through the custom protocol: no token, connect/idle timeouts
/// instead of the 30s total timeout. The body is still buffered here (the
/// custom-protocol responder needs it whole); the Sharkfin UI uses the loopback
/// media proxy (`media_proxy.rs`) instead, which streams.
async fn forward_signed_media(
    state: &AppState,
    base_url: &str,
    method: &str,
    path: &str,
    query: Option<&str>,
    headers: &[(String, String)],
) -> Result<ProxiedResponse, String> {
    let resp = state
        .proxy
        .forward_stream(base_url, method, path, query, headers, None, None)
        .await
        .map_err(|e| format!("Media proxy error: {e}"))?;
    let status = resp.status().as_u16();
    let resp_headers = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
        .collect();
    let body = resp
        .bytes()
        .await
        .map_err(|e| format!("Media proxy read error: {e}"))?;
    Ok(ProxiedResponse {
        status,
        headers: resp_headers,
        body,
    })
}

/// Proxies a request to the direct Sharkfin server when an OIDC fort session is
/// stored in SQLite, or falls back to `WORKFORT_API_URL` (`scope-server`).
pub async fn proxy_request(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<Vec<u8>>,
    headers: &[(String, String)],
) -> Result<ProxiedResponse, String> {
    let signed_media = is_signed_media_request(method, path, query);
    let timeout = state.buffered_timeouts.for_request(method, path);
    let fort_name = extract_fort_name(path);
    let in_mem_token = fort_name
        .and_then(|name| state.tokens.get(name))
        .map(|t| t.jwt);

    if let Some((fort, service, service_path)) = extract_fort_service_path(path) {
        if state.is_hosted_service(fort, service) {
            return Ok(ProxiedResponse {
                status: 403,
                headers: vec![("content-type".into(), "text/plain".into())],
                body: HOSTED_REFUSED.into(),
            });
        }
        if let Some(target) = resolve_direct_target(state, fort, service).await {
            if signed_media {
                return forward_signed_media(
                    state,
                    &target.base_url,
                    method,
                    &service_path,
                    query,
                    headers,
                )
                .await;
            }
            let bearer = direct_bearer(state, fort, &target);
            let retry_body = body.clone();
            let mut resp = state
                .proxy
                .forward_http_within(
                    timeout,
                    &target.base_url,
                    method,
                    &service_path,
                    query,
                    headers,
                    body,
                    bearer.as_deref(),
                )
                .await
                .map_err(|e| format!("Direct proxy error: {e}"))?;

            if resp.status == 401 {
                if let Some(fresh_jwt) = refresh_direct_bearer(state, fort, &target).await {
                    resp = state
                        .proxy
                        .forward_http_within(
                            timeout,
                            &target.base_url,
                            method,
                            &service_path,
                            query,
                            headers,
                            retry_body,
                            Some(fresh_jwt.as_str()),
                        )
                        .await
                        .map_err(|e| format!("Direct proxy retry error: {e}"))?;
                }
            }

            return Ok(ProxiedResponse::from_core(resp));
        }
    }

    let service_url = state.api_base.as_str().trim_end_matches('/');
    if signed_media {
        return forward_signed_media(state, service_url, method, path, query, headers).await;
    }
    let resp = state
        .proxy
        .forward_http_within(
            timeout,
            service_url,
            method,
            path,
            query,
            headers,
            body,
            in_mem_token.as_deref(),
        )
        .await
        .map_err(|e| format!("Proxy error: {e}"))?;

    Ok(ProxiedResponse::from_core(resp))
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
/// attempt a per-fort token refresh and retry once. The body here is buffered,
/// so replaying it is safe; streamed uploads go through `media_proxy.rs`, which
/// never replays a body. Only an answered 401 is retried: a timeout is an error
/// and returns at once, as the backend may still be working on the request.
pub async fn proxy_with_refresh(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<Vec<u8>>,
    headers: &[(String, String)],
) -> Result<ProxiedResponse, String> {
    let result = proxy_request(state, method, path, query, body.clone(), headers).await?;

    if result.status == 401 && !is_signed_media_request(method, path, query) {
        if let Some(fort_name) = extract_fort_name(path) {
            if try_refresh(state, fort_name).await {
                return proxy_request(state, method, path, query, body, headers).await;
            }
        }
    }

    Ok(result)
}

fn to_ws_base(http_url: &str) -> String {
    let trimmed = http_url.trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_string()
    }
}

/// Starts a loopback WebSocket proxy on `127.0.0.1:0` so Android WebView WebSockets
/// reach Sharkfin / `scope-server` with bearer authentication and custom user CAs.
pub async fn start_ws_proxy(state: AppState) -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind WS proxy: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read WS proxy address: {e}"))?
        .port();
    state.ws_proxy_port.store(port, Ordering::Relaxed);

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let state = state.clone();
            tokio::spawn(async move {
                if let Err(e) = handle_ws_connection(state, stream).await {
                    log::warn!("WS proxy connection ended: {e}");
                }
            });
        }
    });

    Ok(port)
}

#[allow(clippy::result_large_err)] // tungstenite's handshake callback signature
async fn handle_ws_connection(
    state: AppState,
    stream: tokio::net::TcpStream,
) -> Result<(), String> {
    use futures_util::StreamExt;

    let mut req_uri = None::<String>;
    let ws_stream = tokio_tungstenite::accept_hdr_async(
        stream,
        |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
         resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
            req_uri = Some(req.uri().to_string());
            Ok(resp)
        },
    )
    .await
    .map_err(|e| format!("WS handshake failed: {e}"))?;

    let full_uri = req_uri.unwrap_or_else(|| "/".to_string());
    let (path, query) = match full_uri.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (full_uri.as_str(), None),
    };

    if let Some((fort, service, _)) = extract_fort_service_path(path) {
        if state.is_hosted_service(fort, service) {
            return Err(HOSTED_REFUSED.into());
        }
    }
    let direct = match extract_fort_service_path(path) {
        Some((fort, service, service_path)) => resolve_direct_target(&state, fort, service)
            .await
            .map(|t| (fort, service_path, t)),
        None => None,
    };
    let (backend_base, target_path, bearer) = if let Some((fort, service_path, target)) = direct {
        let ws_bearer = match direct_bearer(&state, fort, &target) {
            Some(tok) => Some(tok),
            None => refresh_direct_bearer(&state, fort, &target).await,
        };
        (to_ws_base(&target.base_url), service_path, ws_bearer)
    } else {
        let in_mem = extract_fort_name(path)
            .and_then(|name| state.tokens.get(name))
            .map(|t| t.jwt);
        (
            to_ws_base(state.api_base.as_str()),
            path.to_string(),
            in_mem,
        )
    };

    let mut backend_ws_url = format!("{backend_base}{target_path}");
    if let Some(q) = query.filter(|q| !q.is_empty()) {
        backend_ws_url.push('?');
        backend_ws_url.push_str(q);
    }

    let (client_tx, client_rx) = ws_stream.split();
    scope_core::infra::proxy::pipe_ws(&backend_ws_url, bearer.as_deref(), client_rx, client_tx)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod timeout_tests;

#[cfg(test)]
mod preferences_tests;

#[cfg(test)]
mod credential_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_proxy_matches_api_and_fort_service_paths_only() {
        assert!(should_proxy("/api/forts"));
        assert!(should_proxy("/forts/default/api/services"));
        assert!(should_proxy(
            "/forts/default/api/sharkfin/ui/remoteEntry.js"
        ));
        assert!(!should_proxy("/forts/default"));
        assert!(!should_proxy("/forts/default/chat"));
        assert!(!should_proxy("/assets/index.js"));
    }

    #[test]
    fn parses_fort_and_service_paths() {
        assert_eq!(
            extract_fort_name("/forts/default/api/services"),
            Some("default")
        );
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
                pylon_url: None,
            },
        );
        let taken = store.take("default").unwrap();
        assert_eq!(taken.pkce.state, pkce.state);
        assert!(store.take("default").is_none());
    }
}
