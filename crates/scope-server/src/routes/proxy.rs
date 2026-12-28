use axum::{
    body::Body,
    extract::{ws::WebSocketUpgrade, FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use scope_core::domain::TrackedService;
use std::sync::Arc;

use crate::session::{foreign_origin, is_own_origin};
use crate::state::AppState;

/// Largest buffered request body passed to a backend. Streaming uploads (see
/// [`scope_core::infra::proxy::is_streaming_upload_request`]) have no cap here.
const MAX_BODY_LEN: usize = scope_core::infra::proxy::MAX_BUFFERED_BODY_LEN;

/// The fort's sign-in service, by the name Scope proxies it under.
const AUTH_SERVICE: &str = "auth";

/// A client for sending the session cookie to the sign-in service. It never
/// follows a redirect, so the cookie can't end up anywhere else.
pub(crate) fn sign_in_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(SIGN_IN_TIMEOUT)
        .build()
        .expect("sign-in client")
}

/// A sign-in service that takes longer than this counts as unavailable.
const SIGN_IN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Exchange the request's session cookie for a JWT via Passport's /v1/token
/// endpoint (Better Auth JWT plugin), without checking the cache, and cache it
/// for that cookie. Also used by fort_session to bootstrap Pylon auth.
pub async fn exchange_cookie_for_token(
    state: &AppState,
    fort: &str,
    headers: &HeaderMap,
) -> Option<String> {
    exchange_cookie(state, fort, headers.get("cookie")?.to_str().ok()?).await
}

async fn exchange_cookie(state: &AppState, fort: &str, cookie: &str) -> Option<String> {
    let auth_url = state.passport_urls.lock().await.get(fort).cloned()?;
    let resp = state
        .sign_in
        .get(format!("{auth_url}/v1/token"))
        .header("cookie", cookie)
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        log::warn!("token exchange failed: {}", resp.status());
        return None;
    }

    let body: serde_json::Value = resp.json().await.ok()?;
    let jwt = body.get("token").and_then(|t| t.as_str())?.to_string();
    state.tokens.lock().await.insert(fort, cookie, &jwt);
    Some(jwt)
}

/// The JWT of the request's own session: cached for its cookie, or newly
/// exchanged. `None` for a request without a cookie.
async fn get_or_refresh_token(state: &AppState, fort: &str, headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get("cookie")?.to_str().ok()?;
    session_token(state, fort, cookie).await
}

/// The JWT of the session behind `cookie`, cached or newly exchanged.
pub(crate) async fn session_token(state: &AppState, fort: &str, cookie: &str) -> Option<String> {
    let cached = state.tokens.lock().await.session(fort, cookie);
    match cached {
        Some(jwt) => Some(jwt),
        None => exchange_cookie(state, fort, cookie).await,
    }
}

/// The hosted services Pylon lists for the request's own session. Scope makes
/// no access decision: it asks with the caller's token and shows the answer to
/// that caller only.
pub(crate) async fn hosted_services(
    state: &AppState,
    fort: &str,
    headers: &HeaderMap,
) -> Vec<TrackedService> {
    let Ok(config) = state.store.get_fort(fort).await else {
        return Vec::new();
    };
    if config.pylon.is_none() {
        return Vec::new();
    }
    let token = get_or_refresh_token(state, fort, headers).await;
    state
        .discovery
        .hosted_services(&config, token.as_deref())
        .await
}

/// Where a proxied request goes, and which credentials may go with it.
struct Backend {
    base_url: String,
    /// The session cookie: only for the sign-in service.
    cookie: bool,
    /// The user's token: for the sign-in service and the fort-wide services
    /// Pylon lists.
    token: bool,
}

/// The backend called `name`. `auth` is always the fort's sign-in service, never
/// a service that gives itself that name. Hosted services are not proxied: they
/// answer like ones that don't exist.
async fn resolve_backend(state: &AppState, fort: &str, name: &str) -> Option<Backend> {
    if name == AUTH_SERVICE {
        let base_url = state.passport_urls.lock().await.get(fort).cloned()?;
        return Some(Backend {
            base_url,
            cookie: true,
            token: true,
        });
    }
    let services = state.discovery.services().await;
    let service = services
        .into_iter()
        .find(|s| s.name == name && !s.is_hosted())?;
    Some(Backend {
        token: service.may_get_user_token(),
        cookie: false,
        base_url: service.base_url,
    })
}

/// The token of the request's own session, if `backend` may get it.
async fn token_for(
    state: &AppState,
    fort: &str,
    backend: &Backend,
    headers: &HeaderMap,
) -> Option<String> {
    if !backend.token {
        return None;
    }
    get_or_refresh_token(state, fort, headers).await
}

fn build_ws_url(base_url: &str, service_path: &str, query: Option<&str>) -> String {
    let ws_base = base_url
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    match query {
        Some(q) if !q.is_empty() => format!("{ws_base}{service_path}?{q}"),
        _ => format!("{ws_base}{service_path}"),
    }
}

/// A response the proxy produced because the backend could not be resolved or
/// reached, tagged so `/metrics` counts it as `status_class="error"`.
fn proxy_failure(status: StatusCode, body: impl IntoResponse) -> Response {
    let mut resp = (status, body).into_response();
    resp.extensions_mut().insert(crate::metrics::ProxyFailure);
    resp
}

/// ANY /forts/{fort}/api/{*rest}
/// Handles both HTTP requests and WebSocket upgrades. An upgrade from another
/// origin gets 403 before anything is done with its cookie: browsers send that
/// along, and CORS doesn't cover WebSockets.
pub async fn proxy_handler(
    State(state): State<Arc<AppState>>,
    Path((fort, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    // Check for WebSocket upgrade
    let is_ws_upgrade = req
        .headers()
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if is_ws_upgrade && !is_own_origin(req.headers(), state.public_origin.as_deref()) {
        return foreign_origin();
    }
    // Extract service name from rest path (first segment)
    let parts: Vec<&str> = rest.splitn(2, '/').collect();
    let service_name = parts[0];
    let service_path = if parts.len() > 1 {
        format!("/{}", parts[1])
    } else {
        "/".into()
    };

    let Some(backend) = resolve_backend(&state, &fort, service_name).await else {
        let msg = if service_name == AUTH_SERVICE {
            "auth service not available".to_string()
        } else {
            format!("service not found: {service_name}")
        };
        return proxy_failure(StatusCode::BAD_GATEWAY, msg);
    };
    let base_url = backend.base_url.as_str();

    let query = req.uri().query().map(|q| q.to_string());

    // Signed media of any service (`/media/{seg}[/...]?exp&sig`): the
    // signature is the authorization. Never attach a token or forward credentials.
    let signed_media = !is_ws_upgrade
        && matches!(req.method().as_str(), "GET" | "HEAD")
        && scope_core::infra::proxy::is_signed_media_path(&service_path, query.as_deref());

    // Get or exchange token for this fort
    let token = if signed_media {
        None
    } else {
        token_for(&state, &fort, &backend, req.headers()).await
    };

    // If this is a WebSocket upgrade, handle it as WS proxy
    if is_ws_upgrade {
        let ws_url = build_ws_url(base_url, &service_path, query.as_deref());
        let svc_name = service_name.to_string();

        // The query string may carry credentials or signatures: log the path only.
        log::info!("WS proxy: {svc_name}{service_path}");

        // Extract WebSocketUpgrade from the request
        match WebSocketUpgrade::from_request(req, &state).await {
            Ok(ws) => {
                return ws
                    .on_upgrade(move |socket| async move {
                        if let Err(e) = handle_ws_pipe(socket, &ws_url, token.as_deref()).await {
                            log::error!("WS proxy error for {svc_name}: {e}");
                        }
                    })
                    .into_response();
            }
            Err(e) => {
                return (StatusCode::BAD_REQUEST, format!("WS upgrade failed: {e}"))
                    .into_response();
            }
        }
    }

    // The session cookie can be exchanged for the user's token, so only the
    // sign-in service gets it. No service gets the client's own `Authorization`,
    // just the token attached here.
    let forward_cookie = backend.cookie && !signed_media;
    let method = req.method().to_string();
    let headers: Vec<(String, String)> = req
        .headers()
        .iter()
        .filter(|(k, _)| match k.as_str() {
            "authorization" => false,
            "cookie" => forward_cookie,
            _ => true,
        })
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
        .collect();

    // Signing out ends the user's shell connections and streams before the session
    // goes, and again after, for a connection made in between.
    let signing_out = if service_name == AUTH_SERVICE
        && method == "POST"
        && service_path.trim_end_matches('/') == "/v1/sign-out"
    {
        let cookie = req.headers().get("cookie").and_then(|v| v.to_str().ok());
        let caller = crate::session::authenticate(&state, Some(&fort), req.headers()).await;
        let owner = caller.ok().map(|c| c.owner);
        state.end_user(owner.as_ref(), cookie).await;
        Some((owner, cookie.map(str::to_string)))
    } else {
        None
    };

    let query = query.as_deref();
    let auth = scope_core::infra::proxy::ForwardAuth {
        token: token.as_deref(),
        forward_auth_cookie: forward_cookie,
    };
    let streaming_upload = scope_core::infra::proxy::is_streaming_upload_request(
        &method,
        &service_path,
        headers.iter().map(|(k, v)| (k.as_str(), v.as_str())),
    );
    let result = if streaming_upload {
        // Streamed and without a cap, for any fort service: the backend
        // enforces its own limit and answers 413 itself. `Content-Length`
        // is forwarded so it can refuse a large body at once.
        let body = scope_core::infra::proxy::Upload::new(req.into_body().into_data_stream());
        state
            .proxy
            .forward_upload(
                base_url,
                &method,
                &service_path,
                query,
                &headers,
                body,
                auth,
            )
            .await
    } else {
        let body = match read_body(req).await {
            Ok(b) => b,
            Err(resp) => return *resp,
        };
        state
            .proxy
            .forward_stream(
                base_url,
                &method,
                &service_path,
                query,
                &headers,
                body,
                auth,
            )
            .await
    };
    if let Some((owner, cookie)) = signing_out {
        state.end_user(owner.as_ref(), cookie.as_deref()).await;
    }
    match result {
        Ok(resp) => streamed_response(resp),
        Err(e) => proxy_failure(e.status(), e.to_string()),
    }
}

/// GET /forts/{fort}/api/theme
///
/// The fort-wide theme from Pylon's `GET /api/theme`: 200 with the stored JSON
/// or 204 when none is set, passed through as-is. 404 for a fort without Pylon.
pub async fn fort_theme(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    headers: HeaderMap,
) -> Response {
    let pylon = match state.store.get_fort(&fort).await {
        Ok(f) => f.pylon.filter(|u| !u.trim().is_empty()),
        Err(_) => None,
    };
    let Some(pylon) = pylon else {
        return (StatusCode::NOT_FOUND, "fort has no pylon").into_response();
    };
    let base = pylon.trim().trim_end_matches('/').to_string();
    let token = get_or_refresh_token(&state, &fort, &headers).await;
    let forward = [("accept".to_string(), "application/json".to_string())];
    match state
        .proxy
        .forward_stream(
            &base,
            "GET",
            "/api/theme",
            None,
            &forward,
            None,
            token.as_deref(),
        )
        .await
    {
        Ok(resp) => streamed_response(resp),
        Err(e) => proxy_failure(e.status(), e.to_string()),
    }
}

/// GET /forts/{fort}/api/ceremony-origins
///
/// The origins registered for hardware-key ceremonies, read from Pylon's
/// `GET /api/services` with the user's bearer at every call. Never from the
/// service list Scope keeps: a ceremony must not open on a registration that has
/// changed since. 404 for a fort without Pylon, 502 for an unreadable answer.
pub async fn ceremony_origins(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    headers: HeaderMap,
) -> Response {
    let pylon = match state.store.get_fort(&fort).await {
        Ok(f) => f.pylon.filter(|u| !u.trim().is_empty()),
        Err(_) => None,
    };
    let Some(pylon) = pylon else {
        return (StatusCode::NOT_FOUND, "fort has no pylon").into_response();
    };
    let base = pylon.trim().trim_end_matches('/').to_string();
    let token = get_or_refresh_token(&state, &fort, &headers).await;
    let forward = [("accept".to_string(), "application/json".to_string())];
    let answer = match state
        .proxy
        .forward_stream(
            &base,
            "GET",
            "/api/services",
            None,
            &forward,
            None,
            token.as_deref(),
        )
        .await
    {
        Ok(resp) => streamed_response(resp),
        Err(e) => return proxy_failure(e.status(), e.to_string()),
    };
    if !answer.status().is_success() {
        return answer;
    }
    let body = axum::body::to_bytes(answer.into_body(), MAX_SERVICE_LIST).await;
    let origins = body.ok().and_then(|b| {
        scope_core::infra::wire::ceremony_origins_json(std::str::from_utf8(&b).ok()?).ok()
    });
    match origins {
        Some(json) => (
            [
                ("content-type", "application/json"),
                ("cache-control", "no-store"),
            ],
            json,
        )
            .into_response(),
        None => proxy_failure(StatusCode::BAD_GATEWAY, "unreadable service list"),
    }
}

/// The most that is read of Pylon's service list.
const MAX_SERVICE_LIST: usize = 16 * 1024 * 1024;

/// Whether a launch request can only come from Scope's own page, or from the
/// desktop and Android apps, which drop the `Sec-` headers. A cookie alone
/// doesn't say so: a project-hosted service may be on the same site as Scope,
/// where `SameSite` doesn't stop it.
///
/// Browsers put the caller in `Sec-Fetch-Site`, which a page can't change. For
/// those that don't, the JSON content type is what another origin can't send
/// without a CORS preflight, and Scope answers none.
fn from_own_page(headers: &HeaderMap) -> bool {
    let value = |name: &str| headers.get(name).map(|v| v.to_str().unwrap_or(""));
    let json = value("content-type")
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    json && value("sec-fetch-site").is_none_or(|site| site == "same-origin")
}

/// POST /forts/{fort}/api/apps/launch
///
/// Asks Pylon to open an app for the signed-in user (`POST /api/apps/launch`,
/// `workfort.pylon.v1` `CreateAppLaunchRequest`), with the user's bearer.
/// Status and JSON body pass through unchanged. The answer carries a single-use
/// ticket: never log it. 404 for a fort without Pylon, 403 for a request that
/// didn't come from Scope's own page (see [`from_own_page`]).
pub async fn launch_app(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    req: Request,
) -> Response {
    if !from_own_page(req.headers()) {
        return (StatusCode::FORBIDDEN, "not a request of the app's own page").into_response();
    }
    let pylon = match state.store.get_fort(&fort).await {
        Ok(f) => f.pylon.filter(|u| !u.trim().is_empty()),
        Err(_) => None,
    };
    let Some(pylon) = pylon else {
        return (StatusCode::NOT_FOUND, "fort has no pylon").into_response();
    };
    let base = pylon.trim().trim_end_matches('/').to_string();
    let token = get_or_refresh_token(&state, &fort, req.headers()).await;
    let forward = [
        ("accept".to_string(), "application/json".to_string()),
        ("content-type".to_string(), "application/json".to_string()),
    ];
    let body = match read_body(req).await {
        Ok(b) => b,
        Err(resp) => return *resp,
    };
    match state
        .proxy
        .forward_stream(
            &base,
            "POST",
            "/api/apps/launch",
            None,
            &forward,
            body,
            token.as_deref(),
        )
        .await
    {
        Ok(resp) => streamed_response(resp),
        Err(e) => proxy_failure(e.status(), e.to_string()),
    }
}

/// ANY /forts/{fort}/api/admin/services[/{probe|id}]
///
/// Pylon's service-admin API (`/api/admin/services`, Pylon `v0.13.0`), passed
/// through with the user's bearer: status, JSON body and query (`?wait=true`)
/// unchanged, so a non-operator's 403 reaches the shell as-is. 400 for an
/// invalid service id, 405 for a method the route does not take, 404 for a
/// fort without Pylon.
pub async fn admin_services(
    State(state): State<Arc<AppState>>,
    Path(params): Path<std::collections::HashMap<String, String>>,
    req: Request,
) -> Response {
    let Some(fort) = params.get("fort").cloned() else {
        return (StatusCode::NOT_FOUND, "no fort").into_response();
    };
    let raw_path = req.uri().path().to_string();
    // The raw (still percent-encoded) path: `%2e%2e` or `%2f` fail the id check.
    let rest = raw_path
        .strip_prefix("/forts/")
        .and_then(|p| p.split_once('/'))
        .and_then(|(_, p)| p.strip_prefix("api/admin"))
        .unwrap_or_default();
    let method = req.method().as_str().to_string();
    let Some(pylon_path) = scope_core::infra::proxy::pylon_admin_services_path(&method, rest)
    else {
        let name = rest
            .trim_end_matches('/')
            .strip_prefix("/services/")
            .unwrap_or_default();
        if !name.is_empty() && name != "probe" && !scope_core::infra::proxy::is_service_ref(name) {
            return (StatusCode::BAD_REQUEST, "invalid service id").into_response();
        }
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    };

    let pylon = match state.store.get_fort(&fort).await {
        Ok(f) => f.pylon.filter(|u| !u.trim().is_empty()),
        Err(_) => None,
    };
    let Some(pylon) = pylon else {
        return (StatusCode::NOT_FOUND, "fort has no pylon").into_response();
    };
    let base = pylon.trim().trim_end_matches('/').to_string();
    let token = get_or_refresh_token(&state, &fort, req.headers()).await;
    let query = req.uri().query().map(str::to_string);
    let mut forward = vec![("accept".to_string(), "application/json".to_string())];
    if let Some(ct) = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
    {
        forward.push(("content-type".to_string(), ct.to_string()));
    }
    let body = match read_body(req).await {
        Ok(b) => b,
        Err(resp) => return *resp,
    };
    match state
        .proxy
        .forward_stream(
            &base,
            &method,
            &pylon_path,
            query.as_deref(),
            &forward,
            body,
            token.as_deref(),
        )
        .await
    {
        Ok(resp) => {
            // A registered, changed or removed service shows in the shell at
            // once: refresh discovery from Pylon before answering, and push it.
            let mutated = method != "GET" && !pylon_path.ends_with("/probe");
            if mutated && resp.status().is_success() {
                if let Ok(f) = state.store.get_fort(&fort).await {
                    state.discovery.fetch_from_pylon(&f, token.as_deref()).await;
                    let _ = state.services_tx.send(state.discovery.services().await);
                }
            }
            streamed_response(resp)
        }
        Err(e) => proxy_failure(e.status(), e.to_string()),
    }
}

/// Buffers a request body of at most [`MAX_BODY_LEN`]; `Err` is the answer to a
/// larger or broken one.
async fn read_body(req: Request) -> Result<Option<axum::body::Bytes>, Box<Response>> {
    let mut stream = req.into_body().into_data_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            Box::new((StatusCode::BAD_REQUEST, format!("body read failed: {e}")).into_response())
        })?;
        if body.len() + chunk.len() > MAX_BODY_LEN {
            scope_core::infra::proxy::discard_body(stream);
            return Err(Box::new(
                (StatusCode::PAYLOAD_TOO_LARGE, "request body too large").into_response(),
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((!body.is_empty()).then(|| body.into()))
}

/// Converts a backend response into an axum response without buffering it.
///
/// Status (200/206/304/...) and every end-to-end header pass through,
/// including `Content-Length`, `Content-Range`, `Accept-Ranges`, `ETag`,
/// `Content-Disposition`, `Cache-Control`, CSP and `X-Content-Type-Options`.
/// Hop-by-hop headers are dropped: the outer server owns the framing.
fn streamed_response(resp: scope_core::infra::proxy::StreamedResponse) -> Response {
    let mut response = Response::builder().status(resp.status().as_u16());
    for (key, value) in resp.headers() {
        if scope_core::infra::proxy::is_hop_by_hop(key.as_str()) {
            continue;
        }
        response = response.header(key.as_str(), value.as_bytes());
    }
    match response.body(Body::from_stream(resp.bytes_stream())) {
        Ok(r) => r,
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            format!("proxy response build failed: {e}"),
        )
            .into_response(),
    }
}

/// GET /forts/{fort}/api/{service}/ws
#[allow(dead_code)] // not yet routed; kept for service-specific WS endpoints
pub async fn ws_proxy_handler_ws(
    state: State<Arc<AppState>>,
    path: Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws_proxy_handler_for(state, path, headers, ws, "/ws").await
}

/// GET /forts/{fort}/api/{service}/presence
#[allow(dead_code)] // not yet routed; kept for service-specific WS endpoints
pub async fn ws_proxy_handler_presence(
    state: State<Arc<AppState>>,
    path: Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws_proxy_handler_for(state, path, headers, ws, "/presence").await
}

/// Shared WS proxy logic for service-specific endpoints.
#[allow(dead_code)] // not yet routed; kept for service-specific WS endpoints
async fn ws_proxy_handler_for(
    State(state): State<Arc<AppState>>,
    Path((fort, service)): Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    ws_path: &'static str,
) -> Response {
    if !is_own_origin(&headers, state.public_origin.as_deref()) {
        return foreign_origin();
    }
    let Some(backend) = resolve_backend(&state, &fort, &service).await else {
        return (
            StatusCode::BAD_GATEWAY,
            format!("service not found: {service}"),
        )
            .into_response();
    };
    let token = token_for(&state, &fort, &backend, &headers).await;

    let ws_url = build_ws_url(&backend.base_url, ws_path, None);

    log::info!("WS proxy: {service}{ws_path} → {ws_url}");

    ws.on_upgrade(move |socket| async move {
        if let Err(e) = handle_ws_pipe(socket, &ws_url, token.as_deref()).await {
            log::error!("WS proxy error for {service}: {e}");
        }
    })
}

/// ANY /forts/{fort}/ws/{*rest}: 403 from another origin, as in [`proxy_handler`].
pub async fn ws_proxy_handler(
    State(state): State<Arc<AppState>>,
    Path((fort, rest)): Path<(String, String)>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !is_own_origin(&headers, state.public_origin.as_deref()) {
        return foreign_origin();
    }
    // Extract service name from rest path (first segment)
    let parts: Vec<&str> = rest.splitn(2, '/').collect();
    let service_name = parts[0].to_string();
    let service_path = if parts.len() > 1 {
        format!("/{}", parts[1])
    } else {
        "/".into()
    };

    let Some(backend) = resolve_backend(&state, &fort, &service_name).await else {
        return (
            StatusCode::BAD_GATEWAY,
            format!("service not found: {service_name}"),
        )
            .into_response();
    };
    let token = token_for(&state, &fort, &backend, &headers).await;

    let ws_url = build_ws_url(&backend.base_url, &service_path, uri.query());

    ws.on_upgrade(move |socket| async move {
        if let Err(e) = handle_ws_pipe(socket, &ws_url, token.as_deref()).await {
            log::error!("WS proxy error: {e}");
        }
    })
}

/// Bridge an axum WebSocket to a backend tokio-tungstenite WebSocket.
///
/// Axum and tokio-tungstenite have different Message types, so we convert
/// between them in each direction.
async fn handle_ws_pipe(
    mut socket: axum::extract::ws::WebSocket,
    ws_url: &str,
    token: Option<&str>,
) -> Result<(), scope_core::Error> {
    use axum::extract::ws::{CloseFrame, Message as AxumMsg};
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as TungsteniteMsg};

    // Build the backend WS request with optional auth
    let mut request = ws_url
        .into_client_request()
        .map_err(|e| scope_core::Error::Other(format!("invalid WS URL: {e}")))?;

    if let Some(tok) = token {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {tok}")
                .parse()
                .map_err(|e| scope_core::Error::Other(format!("invalid auth header: {e}")))?,
        );
    }

    let connector = scope_core::infra::tls::build_ws_connector(&[]).ok();
    let (backend_ws, _resp) =
        match tokio_tungstenite::connect_async_tls_with_config(request, None, false, connector)
            .await
        {
            Ok(pair) => pair,
            Err(e) => {
                let (code, reason) = scope_core::infra::proxy::map_ws_connect_error_to_close(&e);
                let _ = socket
                    .send(AxumMsg::Close(Some(CloseFrame {
                        code,
                        reason: reason.into(),
                    })))
                    .await;
                return Err(scope_core::Error::Other(format!(
                    "backend WS connect failed: {e}"
                )));
            }
        };

    let (mut backend_tx, mut backend_rx) = backend_ws.split();
    let (mut client_tx, mut client_rx) = socket.split();

    // client → backend
    let c2b = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let tung_msg = match msg {
                AxumMsg::Text(t) => TungsteniteMsg::Text(t.to_string().into()),
                AxumMsg::Binary(b) => TungsteniteMsg::Binary(b.to_vec().into()),
                AxumMsg::Ping(p) => TungsteniteMsg::Ping(p.to_vec().into()),
                AxumMsg::Pong(p) => TungsteniteMsg::Pong(p.to_vec().into()),
                AxumMsg::Close(_) => {
                    let _ = backend_tx.close().await;
                    break;
                }
            };
            if backend_tx.send(tung_msg).await.is_err() {
                break;
            }
        }
    };

    // backend → client
    let b2c = async {
        while let Some(Ok(msg)) = backend_rx.next().await {
            let axum_msg = match msg {
                TungsteniteMsg::Text(t) => AxumMsg::Text(t.to_string().into()),
                TungsteniteMsg::Binary(b) => AxumMsg::Binary(b.to_vec().into()),
                TungsteniteMsg::Ping(p) => AxumMsg::Ping(p.to_vec().into()),
                TungsteniteMsg::Pong(p) => AxumMsg::Pong(p.to_vec().into()),
                TungsteniteMsg::Close(_) => {
                    let _ = client_tx.close().await;
                    break;
                }
                TungsteniteMsg::Frame(_) => continue,
            };
            if client_tx.send(axum_msg).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        _ = c2b => {},
        _ = b2c => {},
    }

    Ok(())
}

#[cfg(test)]
mod sse_tests;

#[cfg(test)]
mod hosted_tests;

#[cfg(test)]
mod session_token_tests;

#[cfg(test)]
mod credential_tests;

#[cfg(test)]
mod ws_origin_tests;

#[cfg(test)]
mod media_tests;

#[cfg(test)]
mod theme_tests;

#[cfg(test)]
mod admin_services_tests;

#[cfg(test)]
mod ceremony_origins_tests;
#[cfg(test)]
mod launch_app_tests;

#[cfg(test)]
mod preferences_tests;

#[cfg(test)]
mod tests {
    use super::build_ws_url;

    #[test]
    fn build_ws_url_preserves_query_and_scheme() {
        assert_eq!(
            build_ws_url(
                "http://127.0.0.1:8377",
                "/v1/vms/vm-1/console",
                Some("cmd=%2Fbin%2Fsh&cols=120&rows=40")
            ),
            "ws://127.0.0.1:8377/v1/vms/vm-1/console?cmd=%2Fbin%2Fsh&cols=120&rows=40"
        );
        assert_eq!(
            build_ws_url(
                "https://nexus.prv.mltvs.net",
                "/v1/vms/vm-1/console",
                Some("cols=80&rows=24")
            ),
            "wss://nexus.prv.mltvs.net/v1/vms/vm-1/console?cols=80&rows=24"
        );
        assert_eq!(
            build_ws_url(
                "https://nexus.prv.mltvs.net",
                "/v1/vms/vm-1/console",
                Some("")
            ),
            "wss://nexus.prv.mltvs.net/v1/vms/vm-1/console"
        );
        assert_eq!(
            build_ws_url("http://127.0.0.1:8377", "/v1/vms/vm-1/console", None),
            "ws://127.0.0.1:8377/v1/vms/vm-1/console"
        );
    }
}
