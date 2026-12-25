//! Loopback HTTP proxy for fort service media (`http://127.0.0.1:<port>`).
//!
//! The custom `tauri://` protocol hands whole bodies to and from the webview in
//! memory, so files of several hundred MiB go through this listener instead,
//! which streams them (same pattern as the WebSocket proxy in `proxy.rs`). The
//! shell tells service UIs about it in `window.__WORKFORT_MEDIA__`.
//!
//! It is reachable by every local program and every web page, so it is not an
//! open proxy and never adds credentials to unauthenticated requests. Below
//! `/forts/{fort}/api/{service}`, for any discovered fort service that is not
//! answered locally (`services`, `session`, ...), it serves only:
//! - Signed `GET`/`HEAD /media/{seg}[/{seg}...]?exp&sig`, forwarded
//!   **without** a token or cookie: the signature is the authorization.
//!   Unsigned `GET`/`HEAD` requests are refused.
//! - `POST`/`PUT`/`PATCH` (streamed upload) and `DELETE` on any service path.
//!   These need the per-launch secret in [`SECRET_HEADER`]; only then is the
//!   fort token added. The body is streamed once and never replayed.
//!
//! Every other path is 404. The `Host` header must name this listener
//! (DNS-rebinding guard), and a request carrying an `Origin` must come from the
//! app (`tauri://localhost`, `http(s)://tauri.localhost`). CORS answers only
//! those origins, on every response including our own errors.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{request::Parts, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use scope_core::infra::proxy::{StreamError, StreamedResponse, Upload};

use crate::proxy::{
    direct_bearer, extract_fort_service_path, forwardable_request_headers, is_local_fort_service,
    refresh_direct_bearer, resolve_direct_target, AppState, DirectTarget, HOSTED_REFUSED,
};

/// Header carrying the per-launch secret for uploads and deletes.
pub const SECRET_HEADER: &str = "x-workfort-media-secret";

/// Page origins of the app webview (Linux/macOS, Windows/Android).
const APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// Request headers forwarded for signed media (no credentials).
const MEDIA_REQUEST_HEADERS: [&str; 5] = [
    "range",
    "if-range",
    "if-none-match",
    "if-modified-since",
    "accept",
];

/// Response headers the app may read cross-origin (fetch / XHR).
const EXPOSE_HEADERS: &str =
    "Content-Range, Accept-Ranges, Content-Length, Content-Type, ETag, Content-Disposition, Cache-Control, Retry-After";

/// Refresh a JWT that expires within this window before streaming an upload,
/// since a streamed body cannot be replayed after a 401.
const REFRESH_BEFORE_UPLOAD: Duration = Duration::from_secs(60);

/// Port and secret of the running listener, as the shell learns them through
/// `get_media_proxy`.
#[derive(Clone, serde::Serialize)]
pub struct MediaProxyInfo {
    pub port: u16,
    pub secret: String,
}

fn random_secret() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Binds `127.0.0.1:0`, records port and a fresh secret in `state`, and
/// serves in the background.
pub async fn start(state: AppState) -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind media proxy: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read media proxy address: {e}"))?
        .port();
    let info = MediaProxyInfo {
        port,
        secret: random_secret(),
    };
    let _ = state.media_proxy.set(info.clone());
    let app = router(state, info);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            log::warn!("media proxy stopped: {e}");
        }
    });
    Ok(port)
}

struct Ctx {
    state: AppState,
    info: MediaProxyInfo,
}

pub fn router(state: AppState, info: MediaProxyInfo) -> Router {
    Router::new()
        .fallback(handle)
        .with_state(Arc::new(Ctx { state, info }))
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Kind {
    Media,
    Upload,
    Delete,
}

impl Kind {
    /// The kind of a request on a service path, or the status refusing it.
    /// `signed` is whether the path and query are signed media.
    fn of(method: &Method, signed: bool) -> Result<Kind, StatusCode> {
        match *method {
            Method::GET | Method::HEAD if signed => Ok(Kind::Media),
            // Unsigned reads would be an open, credential-less proxy at best.
            Method::GET | Method::HEAD => Err(StatusCode::NOT_FOUND),
            Method::POST | Method::PUT | Method::PATCH => Ok(Kind::Upload),
            Method::DELETE => Ok(Kind::Delete),
            _ => Err(StatusCode::METHOD_NOT_ALLOWED),
        }
    }
}

/// Methods a preflight may allow on a path.
fn allowed_methods(signed: bool) -> &'static str {
    if signed {
        "GET, HEAD, POST, PUT, PATCH, DELETE"
    } else {
        "POST, PUT, PATCH, DELETE"
    }
}

/// A path segment that cannot climb or smuggle a separator.
fn safe_segment(seg: &str) -> bool {
    let lower = seg.to_ascii_lowercase();
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.contains('\\')
        && !lower.contains("%2f")
        && !lower.contains("%5c")
        && !lower.contains("%2e")
}

/// A path the loopback serves: a non-local fort service with safe segments.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
struct Route {
    /// Signed media (`/media/...?exp&sig`), readable without credentials.
    signed: bool,
}

/// Classifies the raw path (method checked by the caller).
fn classify(path: &str, query: Option<&str>) -> Option<Route> {
    use scope_core::infra::proxy::is_signed_media_path;
    let (_fort, service, rest) = extract_fort_service_path(path)?;
    if service.is_empty()
        || is_local_fort_service(service)
        || !path.trim_start_matches('/').split('/').all(safe_segment)
    {
        return None;
    }
    Some(Route {
        signed: is_signed_media_path(&rest, query),
    })
}

fn origin_allowed(origin: &str) -> bool {
    APP_ORIGINS.contains(&origin)
}

fn host_allowed(headers: &HeaderMap, port: u16) -> bool {
    let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn plain(status: StatusCode, msg: &'static str) -> Response {
    (status, msg).into_response()
}

fn add_cors(resp: &mut Response, origin: Option<&str>) {
    let h = resp.headers_mut();
    // Always: a cached response to an <img> (no Origin) must not be reused for
    // a fetch() of the same URL, which needs the headers below.
    h.append("vary", HeaderValue::from_static("Origin"));
    let Some(origin) = origin else { return };
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert("access-control-allow-origin", v);
    }
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
}

fn preflight(route: Route, headers: &HeaderMap) -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    let h = resp.headers_mut();
    h.insert(
        "access-control-allow-methods",
        HeaderValue::from_static(allowed_methods(route.signed)),
    );
    if let Some(req_headers) = headers
        .get("access-control-request-headers")
        .and_then(|v| v.to_str().ok())
        .filter(|v| {
            v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b',' | b' '))
        })
    {
        if let Ok(v) = HeaderValue::from_str(req_headers) {
            h.insert("access-control-allow-headers", v);
        }
    }
    if headers
        .get("access-control-request-private-network")
        .is_some_and(|v| v == "true")
    {
        h.insert(
            "access-control-allow-private-network",
            HeaderValue::from_static("true"),
        );
    }
    h.insert("access-control-max-age", HeaderValue::from_static("600"));
    resp
}

/// Bearer for an upload or delete, refreshed first when it is about to expire: the
/// streamed body is sent once, so a 401 cannot be retried here.
async fn upload_bearer(
    state: &AppState,
    fort: &str,
    target: Option<&DirectTarget>,
) -> Option<String> {
    match target {
        Some(t) => {
            let tok = direct_bearer(state, fort, t);
            if !t.is_sharkfin
                && tok.as_deref().is_none_or(|tok| {
                    scope_core::infra::oidc::jwt_expires_within(tok, REFRESH_BEFORE_UPLOAD)
                })
            {
                if let Some(fresh) = refresh_direct_bearer(state, fort, t).await {
                    return Some(fresh);
                }
            }
            tok
        }
        None => {
            if let Some(t) = state.tokens.get(fort) {
                if !t.refresh_token.is_empty() && t.expiry <= Instant::now() + REFRESH_BEFORE_UPLOAD
                {
                    crate::proxy::try_refresh(state, fort).await;
                }
            }
            state.tokens.get(fort).map(|t| t.jwt)
        }
    }
}

/// Streams a signed `/media` path (`/forts/{fort}/api/{service}/media/...`)
/// from its fort service, without any credentials.
async fn open_media(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    headers: &[(String, String)],
) -> Result<StreamedResponse, StreamError> {
    let Some((fort, service, rest)) = extract_fort_service_path(path) else {
        return Err(StreamError::Failed("not a media path".into()));
    };
    if state.is_hosted_service(fort, service) {
        return Err(StreamError::Failed(HOSTED_REFUSED.into()));
    }
    let target = resolve_direct_target(state, fort, service).await;
    let (base_url, target_path) = upstream(state, target.as_ref(), path, &rest);
    state
        .proxy
        .forward_stream(&base_url, method, target_path, query, headers, None, None)
        .await
}

/// [`open_media`] for a loopback media URL; `None` if it is not one of ours.
/// `headers` may only carry [`MEDIA_REQUEST_HEADERS`] (`Range`, `If-Range`,
/// ...); others are dropped, so no credential can be added here.
#[cfg(any(desktop, target_os = "android"))]
pub async fn open_media_url(
    state: &AppState,
    url: &url::Url,
    headers: &[(String, String)],
) -> Option<Result<StreamedResponse, StreamError>> {
    if !is_media_url(state, url) {
        return None;
    }
    let headers: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| MEDIA_REQUEST_HEADERS.contains(&k.to_ascii_lowercase().as_str()))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
        .collect();
    Some(open_media(state, "GET", url.path(), url.query(), &headers).await)
}

/// True for a signed media URL on the running listener.
#[cfg(any(desktop, target_os = "android"))]
pub fn is_media_url(state: &AppState, url: &url::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.port() == state.media_proxy.get().map(|info| info.port)
        && classify(url.path(), url.query()).is_some_and(|r| r.signed)
}

/// Base URL and path for a request: the service itself when it is reached directly,
/// else scope-server with the unchanged path.
fn upstream<'a>(
    state: &AppState,
    target: Option<&DirectTarget>,
    path: &'a str,
    rest: &'a str,
) -> (String, &'a str) {
    match target {
        Some(t) => (t.base_url.clone(), rest),
        None => (
            state.api_base.as_str().trim_end_matches('/').to_string(),
            path,
        ),
    }
}

async fn handle(State(ctx): State<Arc<Ctx>>, req: Request) -> Response {
    let origin = match req.headers().get("origin").map(|v| v.to_str()) {
        None => None,
        Some(Ok(o)) if origin_allowed(o) => Some(o.to_string()),
        Some(_) => return plain(StatusCode::FORBIDDEN, "origin not allowed"),
    };
    let (parts, body) = req.into_parts();
    let mut resp = match check(&ctx, &parts, origin.is_some()) {
        Ok(kind) => forward(&ctx.state, kind, &parts, body).await,
        Err(resp) => {
            if origin.is_some() {
                scope_core::infra::proxy::discard_body(body.into_data_stream());
            }
            *resp
        }
    };
    add_cors(&mut resp, origin.as_deref());
    resp
}

/// Decides whether a request may be forwarded; `Err` is the final answer.
fn check(ctx: &Ctx, req: &Parts, has_origin: bool) -> Result<Kind, Box<Response>> {
    let refuse = |status, msg| Err(Box::new(plain(status, msg)));
    if !host_allowed(&req.headers, ctx.info.port) {
        return refuse(StatusCode::MISDIRECTED_REQUEST, "unexpected host");
    }
    let Some(route) = classify(req.uri.path(), req.uri.query()) else {
        return refuse(StatusCode::NOT_FOUND, "not found");
    };
    if req.method == Method::OPTIONS {
        if !has_origin {
            return refuse(StatusCode::FORBIDDEN, "origin required");
        }
        return Err(Box::new(preflight(route, &req.headers)));
    }
    let kind = match Kind::of(&req.method, route.signed) {
        Ok(kind) => kind,
        Err(status) if status == StatusCode::NOT_FOUND => return refuse(status, "not found"),
        Err(status) => return refuse(status, "method not allowed"),
    };
    let secret_ok = || {
        req.headers
            .get(SECRET_HEADER)
            .is_some_and(|v| constant_time_eq(v.as_bytes(), ctx.info.secret.as_bytes()))
    };
    if kind != Kind::Media && !secret_ok() {
        return refuse(
            StatusCode::FORBIDDEN,
            "missing or invalid media proxy secret",
        );
    }
    Ok(kind)
}

async fn forward(state: &AppState, kind: Kind, req: &Parts, body: Body) -> Response {
    let (path, query) = (req.uri.path(), req.uri.query());
    let method = req.method.as_str();
    let result = if kind == Kind::Media {
        let headers: Vec<(String, String)> = req
            .headers
            .iter()
            .filter(|(k, _)| MEDIA_REQUEST_HEADERS.contains(&k.as_str()))
            .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
            .collect();
        open_media(state, method, path, query, &headers).await
    } else {
        forward_authorized(state, kind, req, body).await
    };
    let resp = match result {
        Ok(r) => r,
        Err(e) => {
            log::warn!("media proxy: {kind:?} request failed: {e}");
            let msg = match &e {
                StreamError::Failed(_) => "upstream unavailable".to_string(),
                other => other.to_string(),
            };
            return (e.status(), msg).into_response();
        }
    };

    let mut builder = Response::builder().status(resp.status().as_u16());
    for (k, v) in resp.headers() {
        let name = k.as_str();
        if scope_core::infra::proxy::is_hop_by_hop(name)
            || name.starts_with("access-control-")
            // The page is on another origin than this listener, so a
            // same-origin policy from the service would block <img> and <video>.
            || name == "cross-origin-resource-policy"
            || name == "set-cookie"
        {
            continue;
        }
        builder = builder.header(k, v);
    }
    builder
        .body(Body::from_stream(resp.bytes_stream()))
        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "bad upstream response"))
}

/// Forwards an upload or delete, whose secret was checked, with the fort token.
async fn forward_authorized(
    state: &AppState,
    kind: Kind,
    req: &Parts,
    body: Body,
) -> Result<StreamedResponse, StreamError> {
    // Wrapped first, so that the body is discarded whatever goes wrong below.
    let upload = (kind == Kind::Upload).then(|| Upload::new(body.into_data_stream()));
    let path = req.uri.path();
    let Some((fort, service, rest)) = extract_fort_service_path(path) else {
        return Err(StreamError::Failed("not a service path".into()));
    };
    let mut headers = forwardable_request_headers(
        req.headers
            .iter()
            .filter(|(k, _)| k.as_str() != SECRET_HEADER)
            .map(|(k, v)| (k.as_str(), v.as_bytes())),
    );
    if upload.is_some() {
        // Keep the declared length so the service can refuse a large body at once.
        if let Some(len) = req
            .headers
            .get("content-length")
            .and_then(|v| v.to_str().ok())
        {
            headers.push(("content-length".into(), len.into()));
        }
    }
    if state.is_hosted_service(fort, service) {
        return Err(StreamError::Failed(HOSTED_REFUSED.into()));
    }
    let target = resolve_direct_target(state, fort, service).await;
    let token = upload_bearer(state, fort, target.as_ref()).await;
    let (base_url, target_path) = upstream(state, target.as_ref(), path, &rest);
    let (method, query) = (req.method.as_str(), req.uri.query());
    let token = token.as_deref();
    let proxy = &state.proxy;
    match upload {
        Some(body) => {
            proxy
                .forward_upload(&base_url, method, target_path, query, &headers, body, token)
                .await
        }
        None => {
            proxy
                .forward_stream(&base_url, method, target_path, query, &headers, None, token)
                .await
        }
    }
}

#[cfg(test)]
mod tests;
