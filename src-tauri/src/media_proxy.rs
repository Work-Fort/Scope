//! Loopback HTTP proxy for Sharkfin media (`http://127.0.0.1:<port>`).
//!
//! The custom `tauri://` protocol has to hand the webview a whole body, so
//! video and audio would be buffered and seeking would be slow. This listener
//! streams them instead (same pattern as the WebSocket proxy in `proxy.rs`).
//!
//! It is reachable by every local program and every web page, so it is not an
//! open proxy and never adds credentials to arbitrary requests:
//! - Signed `GET`/`HEAD /forts/{fort}/api/{service}/media/{att_id}?exp&sig`
//!   is forwarded **without** a token or cookie; the signature is the
//!   authorization and the query string is passed on byte for byte.
//! - `POST /forts/{fort}/api/{service}/api/v1/channels/{channel}/attachments`
//!   (attachment upload) needs the per-launch secret in
//!   [`SECRET_HEADER`]; only then is the fort token added. The body is
//!   streamed once and never replayed.
//! - Every other path is 404. The `Host` header must name this listener
//!   (DNS-rebinding guard), and a request carrying an `Origin` must come from
//!   the app (`tauri://localhost`, `http(s)://tauri.localhost`). CORS answers
//!   only those origins.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Router,
};

use crate::proxy::{
    direct_bearer, extract_fort_service_path, forwardable_request_headers, resolve_direct_target,
    AppState, DirectTarget,
};

/// Header carrying the per-launch upload secret.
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
    "Content-Range, Accept-Ranges, Content-Length, Content-Type, ETag, Content-Disposition, Cache-Control";

/// Refresh a JWT that expires within this window before streaming an upload,
/// since a streamed body cannot be replayed after a 401.
const REFRESH_BEFORE_UPLOAD: Duration = Duration::from_secs(60);

/// Port and secret of the running listener.
#[derive(Clone)]
pub struct MediaProxyInfo {
    pub port: u16,
    pub secret: String,
}

/// What the webview learns through `get_media_proxy` (`port` 0 = not running).
#[derive(serde::Serialize)]
pub struct MediaProxyView {
    pub port: u16,
    pub secret: String,
}

pub fn view(state: &AppState) -> MediaProxyView {
    match state.media_proxy.get() {
        Some(info) => MediaProxyView {
            port: info.port,
            secret: info.secret.clone(),
        },
        None => MediaProxyView {
            port: 0,
            secret: String::new(),
        },
    }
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

/// Classifies the path (method checked by the caller).
fn classify(path: &str, query: Option<&str>) -> Option<Kind> {
    let (_fort, _service, rest) = extract_fort_service_path(path)?;
    if !path.trim_start_matches('/').split('/').all(safe_segment) {
        return None;
    }
    if scope_core::infra::proxy::is_signed_media_path(&rest, query) {
        return Some(Kind::Media);
    }
    let channel = rest
        .strip_prefix("/api/v1/channels/")?
        .strip_suffix("/attachments")?;
    (!channel.contains('/')).then_some(Kind::Upload)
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
    let Some(origin) = origin else { return };
    let h = resp.headers_mut();
    h.remove("access-control-allow-origin");
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert("access-control-allow-origin", v);
    }
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    h.append("vary", HeaderValue::from_static("Origin"));
}

fn preflight(kind: Kind, headers: &HeaderMap, origin: &str) -> Response {
    let methods = match kind {
        Kind::Media => "GET, HEAD",
        Kind::Upload => "POST",
    };
    let mut resp = StatusCode::NO_CONTENT.into_response();
    let h = resp.headers_mut();
    h.insert(
        "access-control-allow-methods",
        HeaderValue::from_static(methods),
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
    add_cors(&mut resp, Some(origin));
    resp
}

/// Bearer for an upload, refreshed first when it is about to expire: the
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
                if let Some(fresh) = crate::auth::refresh_oidc_token(state, fort).await {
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

async fn handle(State(ctx): State<Arc<Ctx>>, req: Request) -> Response {
    let headers = req.headers().clone();
    if !host_allowed(&headers, ctx.info.port) {
        return plain(StatusCode::MISDIRECTED_REQUEST, "unexpected host");
    }
    let origin = match headers.get("origin").map(|v| v.to_str()) {
        None => None,
        Some(Ok(o)) if origin_allowed(o) => Some(o.to_string()),
        Some(_) => return plain(StatusCode::FORBIDDEN, "origin not allowed"),
    };

    let path = req.uri().path().to_string();
    let query = req.uri().query().map(str::to_string);
    let Some(kind) = classify(&path, query.as_deref()) else {
        return plain(StatusCode::NOT_FOUND, "not found");
    };
    let method = req.method().clone();

    if method == Method::OPTIONS {
        return match origin {
            Some(o) => preflight(kind, &headers, &o),
            None => plain(StatusCode::FORBIDDEN, "origin required"),
        };
    }
    match (kind, &method) {
        (Kind::Media, &Method::GET | &Method::HEAD) | (Kind::Upload, &Method::POST) => {}
        _ => return plain(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"),
    }
    if kind == Kind::Upload {
        let ok = headers
            .get(SECRET_HEADER)
            .is_some_and(|v| constant_time_eq(v.as_bytes(), ctx.info.secret.as_bytes()));
        if !ok {
            let mut resp = plain(
                StatusCode::FORBIDDEN,
                "missing or invalid media proxy secret",
            );
            add_cors(&mut resp, origin.as_deref());
            return resp;
        }
    }

    let Some((fort, service, rest)) = extract_fort_service_path(&path) else {
        return plain(StatusCode::NOT_FOUND, "not found");
    };
    let state = &ctx.state;
    let target = resolve_direct_target(state, fort, service).await;
    let (base_url, target_path) = match &target {
        Some(t) => (t.base_url.clone(), rest.clone()),
        None => (
            state.api_base.as_str().trim_end_matches('/').to_string(),
            path.clone(),
        ),
    };

    let (fwd_headers, token, body) = match kind {
        Kind::Media => {
            let fwd: Vec<(String, String)> = headers
                .iter()
                .filter(|(k, _)| MEDIA_REQUEST_HEADERS.contains(&k.as_str()))
                .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
                .collect();
            (fwd, None, None)
        }
        Kind::Upload => {
            let fwd: Vec<(String, String)> = forwardable_request_headers(
                headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())),
            )
            .into_iter()
            .filter(|(k, _)| !k.eq_ignore_ascii_case(SECRET_HEADER))
            // Keep the declared length so the backend sees a sized upload.
            .chain(
                headers
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .map(|v| ("content-length".to_string(), v.to_string())),
            )
            .collect();
            let token = upload_bearer(state, fort, target.as_ref()).await;
            let body = reqwest::Body::wrap_stream(req.into_body().into_data_stream());
            (fwd, token, Some(body))
        }
    };

    let resp = match state
        .proxy
        .forward_stream(
            &base_url,
            method.as_str(),
            &target_path,
            query.as_deref(),
            &fwd_headers,
            body,
            token.as_deref(),
        )
        .await
    {
        Ok(r) => r,
        Err(e) => {
            log::warn!("media proxy: {kind:?} request failed: {e}");
            let mut resp = plain(StatusCode::BAD_GATEWAY, "upstream unavailable");
            add_cors(&mut resp, origin.as_deref());
            return resp;
        }
    };

    let mut builder = Response::builder().status(resp.status().as_u16());
    for (k, v) in resp.headers() {
        let name = k.as_str();
        if scope_core::infra::proxy::is_hop_by_hop(name) || name.starts_with("access-control-") {
            continue;
        }
        builder = builder.header(k, v);
    }
    let mut out = builder
        .body(Body::from_stream(resp.bytes_stream()))
        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "bad upstream response"));
    add_cors(&mut out, origin.as_deref());
    out
}

#[cfg(test)]
mod tests;
