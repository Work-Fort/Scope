use axum::{
    body::Body,
    extract::{ws::WebSocketUpgrade, FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use scope_core::domain::TrackedService;
use std::sync::Arc;

use crate::state::AppState;

/// Largest buffered request body passed to a backend. Streaming uploads (see
/// [`scope_core::infra::proxy::is_streaming_upload_request`]) have no cap here.
const MAX_BODY_LEN: usize = scope_core::infra::proxy::MAX_BUFFERED_BODY_LEN;

/// Exchange the request's session cookie for a JWT via Passport's /v1/token
/// endpoint (Better Auth JWT plugin), without checking the cache, and cache it
/// for that cookie. Also used by fort_session to bootstrap Pylon auth.
pub async fn exchange_cookie_for_token(
    state: &AppState,
    fort: &str,
    headers: &HeaderMap,
) -> Option<String> {
    let cookie = headers.get("cookie")?.to_str().ok()?;

    let services = state.discovery.services().await;
    let auth_url = match services.iter().find(|s| s.name == "auth") {
        Some(svc) => svc.base_url.clone(),
        None => state.passport_urls.lock().await.get(fort).cloned()?,
    };

    let client = reqwest::Client::new();
    let resp = client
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
    let cached = state.tokens.lock().await.session(fort, cookie);
    match cached {
        Some(jwt) => Some(jwt),
        None => exchange_cookie_for_token(state, fort, headers).await,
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

/// Base URL of the service called `name`: a fort-wide one, else one of the
/// caller's hosted services.
async fn service_base_url(
    state: &AppState,
    fort: &str,
    name: &str,
    headers: &HeaderMap,
) -> Option<String> {
    let find = |list: Vec<TrackedService>| list.into_iter().find(|s| s.name == name);
    let service = match find(state.discovery.services().await) {
        Some(s) => Some(s),
        // Passport is never hosted, and the token exchange itself needs it.
        None if name == "auth" => None,
        None => find(hosted_services(state, fort, headers).await),
    };
    service.map(|s| s.base_url)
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
/// Handles both HTTP requests and WebSocket upgrades.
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
    // Extract service name from rest path (first segment)
    let parts: Vec<&str> = rest.splitn(2, '/').collect();
    let service_name = parts[0];
    let service_path = if parts.len() > 1 {
        format!("/{}", parts[1])
    } else {
        "/".into()
    };

    // Find service URL from discovery, falling back to passport_url for auth
    let base_url = match service_base_url(&state, &fort, service_name, req.headers()).await {
        Some(url) => url,
        None if service_name == "auth" => {
            match state.passport_urls.lock().await.get(&fort).cloned() {
                Some(url) => url,
                None => {
                    return proxy_failure(StatusCode::BAD_GATEWAY, "auth service not available")
                }
            }
        }
        None => {
            return proxy_failure(
                StatusCode::BAD_GATEWAY,
                format!("service not found: {service_name}"),
            )
        }
    };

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
        get_or_refresh_token(&state, &fort, req.headers()).await
    };

    // If this is a WebSocket upgrade, handle it as WS proxy
    if is_ws_upgrade {
        let ws_url = build_ws_url(&base_url, &service_path, query.as_deref());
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
    // sign-in service gets it. Every other service gets no client credentials,
    // just the token attached here.
    let forward_credentials = service_name == "auth" && !signed_media;
    let method = req.method().to_string();
    let headers: Vec<(String, String)> = req
        .headers()
        .iter()
        .filter(|(k, _)| forward_credentials || !matches!(k.as_str(), "cookie" | "authorization"))
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
        .collect();

    let query = query.as_deref();
    let auth = scope_core::infra::proxy::ForwardAuth {
        token: token.as_deref(),
        forward_auth_cookie: forward_credentials,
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
                &base_url,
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
                &base_url,
                &method,
                &service_path,
                query,
                &headers,
                body,
                auth,
            )
            .await
    };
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

/// POST /forts/{fort}/api/apps/launch
///
/// Asks Pylon to open an app for the signed-in user (`POST /api/apps/launch`,
/// `workfort.pylon.v1` `CreateAppLaunchRequest`), with the user's bearer.
/// Status and JSON body pass through unchanged. The answer carries a single-use
/// ticket: never log it. 404 for a fort without Pylon.
pub async fn launch_app(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    req: Request,
) -> Response {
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
) -> impl IntoResponse {
    // Find service URL from discovery
    let services = state.discovery.services().await;
    let svc = services.iter().find(|s| s.name == service);
    let base_url = match svc {
        Some(s) => s.base_url.clone(),
        None => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("service not found: {service}"),
            )
                .into_response()
        }
    };

    // Get or exchange token
    let token = get_or_refresh_token(&state, &fort, &headers).await;

    let ws_url = build_ws_url(&base_url, ws_path, None);

    log::info!("WS proxy: {service}{ws_path} → {ws_url}");

    ws.on_upgrade(move |socket| async move {
        if let Err(e) = handle_ws_pipe(socket, &ws_url, token.as_deref()).await {
            log::error!("WS proxy error for {service}: {e}");
        }
    })
}

/// ANY /forts/{fort}/ws/{*rest}
pub async fn ws_proxy_handler(
    State(state): State<Arc<AppState>>,
    Path((fort, rest)): Path<(String, String)>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    // Extract service name from rest path (first segment)
    let parts: Vec<&str> = rest.splitn(2, '/').collect();
    let service_name = parts[0].to_string();
    let service_path = if parts.len() > 1 {
        format!("/{}", parts[1])
    } else {
        "/".into()
    };

    // Find service URL from discovery
    let base_url = match service_base_url(&state, &fort, &service_name, &headers).await {
        Some(url) => url,
        None => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("service not found: {service_name}"),
            )
                .into_response()
        }
    };

    // Get or exchange token for this fort
    let token = get_or_refresh_token(&state, &fort, &headers).await;

    let ws_url = build_ws_url(&base_url, &service_path, uri.query());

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
mod media_tests;

#[cfg(test)]
mod theme_tests;

#[cfg(test)]
mod admin_services_tests;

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
