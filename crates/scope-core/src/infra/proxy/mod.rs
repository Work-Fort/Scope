use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

mod admin_services;
mod stream;
mod upload_client;
pub use admin_services::{is_service_ref, pylon_admin_services_path, MAX_SERVICE_REF_LEN};
pub use stream::{discard_body, StreamError, StreamTimeouts, StreamedResponse, Upload};

/// Default total timeout for buffered (JSON/API) proxy requests.
pub const BUFFERED_TIMEOUT: Duration = Duration::from_secs(30);
pub struct ProxyHandler {
    client: Client,
    stream_client: Client,
    /// `None` if the TLS setup is broken (a bad CA file, say).
    upload_client: Option<upload_client::UploadClient>,
    stream_timeouts: StreamTimeouts,
}

pub struct ProxyResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// The credentials a proxied request carries. A plain `Option<&str>` token
/// converts into one that never forwards the session cookie.
#[derive(Clone, Copy, Default)]
pub struct ForwardAuth<'a> {
    /// Sent as `Authorization: Bearer <token>`.
    pub token: Option<&'a str>,
    /// Forward the caller's `better-auth.session_token` cookie. Whoever holds
    /// it can get a token for the user, so set this only for the sign-in
    /// service. When false, the backend gets no `Cookie` header at all.
    pub forward_auth_cookie: bool,
}

impl<'a> From<Option<&'a str>> for ForwardAuth<'a> {
    fn from(token: Option<&'a str>) -> Self {
        Self {
            token,
            forward_auth_cookie: false,
        }
    }
}

/// Hop-by-hop headers (RFC 9110 §7.6.1) that a proxy must not forward.
pub fn is_hop_by_hop(name: &str) -> bool {
    const HOP: [&str; 9] = [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ];
    HOP.iter().any(|h| name.eq_ignore_ascii_case(h))
}

/// Largest request body the proxies buffer; bigger declared bodies are
/// streamed (see [`is_streaming_upload_request`]).
pub const MAX_BUFFERED_BODY_LEN: usize = 10 * 1024 * 1024;

/// A media path segment: `[A-Za-z0-9._-]`, not `.` or `..`. Excludes empty
/// segments, backslashes and percent-encoded separators or dots.
fn is_safe_media_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// True for a signed media request of any fort service: `/media/{seg}[/{seg}...]`
/// (relative to the service base, e.g. `/media/att_1`, `/media/clips/clip_1`)
/// with non-empty `exp` and `sig` query parameters. The signature is the
/// authorization, so these requests are forwarded without a token or cookie.
pub fn is_signed_media_path(service_path: &str, query: Option<&str>) -> bool {
    let Some(rest) = service_path.strip_prefix("/media/") else {
        return false;
    };
    if rest.is_empty() || !rest.split('/').all(is_safe_media_segment) {
        return false;
    }
    let Some(q) = query else {
        return false;
    };
    let has = |key: &str| {
        q.split('&')
            .any(|pair| pair.split('=').next() == Some(key) && pair.len() > key.len() + 1)
    };
    has("exp") && has("sig")
}

/// True when a request body should be streamed to the backend without a size
/// cap instead of buffered: a `POST`, `PUT` or `PATCH` that is a Sharkfin
/// attachment upload, carries a binary or multipart media type
/// (`multipart/*`, `application/octet-stream`, `audio/*`, `video/*`,
/// `image/*`), or declares a `Content-Length` above [`MAX_BUFFERED_BODY_LEN`].
/// The backend enforces its own size limit.
pub fn is_streaming_upload_request<'a, I>(method: &str, service_path: &str, headers: I) -> bool
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    if !matches!(method, "POST" | "PUT" | "PATCH") {
        return false;
    }
    if is_attachment_upload_path(service_path) {
        return true;
    }
    headers.into_iter().any(|(name, value)| {
        if name.eq_ignore_ascii_case("content-type") {
            let mime = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            mime.starts_with("multipart/")
                || mime == "application/octet-stream"
                || mime.starts_with("audio/")
                || mime.starts_with("video/")
                || mime.starts_with("image/")
        } else if name.eq_ignore_ascii_case("content-length") {
            value
                .trim()
                .parse::<u64>()
                .is_ok_and(|n| n > MAX_BUFFERED_BODY_LEN as u64)
        } else {
            false
        }
    })
}

/// True for Sharkfin's attachment upload route (relative to the service base):
/// `/api/v1/channels/{channel}/attachments`. Sharkfin enforces the size limit.
pub fn is_attachment_upload_path(service_path: &str) -> bool {
    service_path
        .strip_prefix("/api/v1/channels/")
        .and_then(|rest| rest.strip_suffix("/attachments"))
        .is_some_and(|channel| !channel.is_empty() && !channel.contains('/'))
}

/// Builds the backend URL. The query string is appended verbatim.
fn target_url(service_url: &str, path: &str, query: Option<&str>) -> String {
    let base = service_url.trim_end_matches('/');
    let path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    match query {
        Some(q) if !q.is_empty() => format!("{base}{path}?{q}"),
        _ => format!("{base}{path}"),
    }
}

/// Target URL without its query string, for logs: queries can carry media
/// signatures and must never be logged.
fn loggable(target: &str) -> &str {
    target.split('?').next().unwrap_or(target)
}

impl ProxyHandler {
    pub fn new() -> Self {
        Self::with_stream_timeouts(StreamTimeouts::default())
    }

    /// Like [`ProxyHandler::new`] with custom time limits for streamed requests
    /// (tests use short ones).
    pub fn with_stream_timeouts(stream_timeouts: StreamTimeouts) -> Self {
        let connect = stream_timeouts.connect;
        let client =
            crate::infra::tls::build_reqwest_client(BUFFERED_TIMEOUT, &[]).unwrap_or_else(|e| {
                log::warn!("falling back to default reqwest client: {e}");
                Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(BUFFERED_TIMEOUT)
                    .build()
                    .expect("failed to build HTTP client")
            });
        let stream_client = crate::infra::tls::build_streaming_reqwest_client(connect, &[])
            .unwrap_or_else(|e| {
                log::warn!("falling back to default streaming reqwest client: {e}");
                Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(connect)
                    .no_gzip()
                    .no_brotli()
                    .no_deflate()
                    .no_zstd()
                    .build()
                    .expect("failed to build streaming HTTP client")
            });
        let upload_client = crate::infra::tls::build_rustls_config(&[])
            .map(|tls| upload_client::build(connect, (*tls).clone()))
            .map_err(|e| log::warn!("uploads are unavailable: {e}"))
            .ok();
        Self {
            client,
            stream_client,
            upload_client,
            stream_timeouts,
        }
    }

    /// Builds a proxied request: method, target URL, rewritten headers and
    /// the credentials in `auth`.
    #[allow(clippy::too_many_arguments)]
    fn build_request(
        client: &Client,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        auth: ForwardAuth<'_>,
    ) -> Result<(reqwest::RequestBuilder, String), crate::Error> {
        let target = target_url(service_url, path, query);

        let method = method
            .parse::<reqwest::Method>()
            .map_err(|e| crate::Error::Other(format!("invalid HTTP method: {e}")))?;

        let mut req = client.request(method, &target);

        // Rewrite headers for proxying. The BFF is the trust boundary —
        // backend services see scope-server as the client, not the browser.
        //
        // Host: reqwest sets from target URL.
        // Origin: rewritten to the target service's origin (required by Better Auth CSRF).
        // Referer: stripped (leaks browser URL, not useful for backend).
        // Hop-by-hop headers: stripped; the outgoing connection owns its framing.
        let target_origin = {
            let u =
                url::Url::parse(&target).unwrap_or_else(|_| url::Url::parse(service_url).unwrap());
            format!("{}://{}", u.scheme(), u.host_str().unwrap_or("localhost"))
                + &u.port().map(|p| format!(":{p}")).unwrap_or_default()
        };

        for (name, value) in headers {
            if name.eq_ignore_ascii_case("host")
                || name.eq_ignore_ascii_case("referer")
                || name.eq_ignore_ascii_case("origin")
                || name.to_ascii_lowercase().starts_with("sec-")
                || is_hop_by_hop(name)
            {
                continue;
            }
            // Only the token in `auth` is ever sent, never the client's own.
            if name.eq_ignore_ascii_case("authorization") {
                continue;
            }
            // Cookies reach only the sign-in service, and only the session token:
            // session_data contains origin info that causes CSRF rejection.
            if name.eq_ignore_ascii_case("cookie") {
                if !auth.forward_auth_cookie {
                    continue;
                }
                let filtered: Vec<&str> = value
                    .split(';')
                    .map(|c| c.trim())
                    .filter(|c| c.starts_with("better-auth.session_token="))
                    .collect();
                if !filtered.is_empty() {
                    req = req.header("cookie", filtered.join("; "));
                }
                continue;
            }
            req = req.header(name.as_str(), value.as_str());
        }
        // Always send the backend's own origin (Better Auth CSRF), whether or
        // not the browser sent one.
        req = req.header("origin", &target_origin);

        // Attach auth token
        if let Some(tok) = auth.token {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }

        Ok((req, target))
    }

    /// Forward an HTTP request to a backend service and buffer the response.
    /// Copies method, path, query, headers, and body.
    /// Attaches Authorization header if token is provided.
    /// Uses a 30s total timeout ([`BUFFERED_TIMEOUT`]): meant for JSON APIs and
    /// small assets.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_http(
        &self,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        auth: impl Into<ForwardAuth<'_>>,
    ) -> Result<ProxyResponse, crate::Error> {
        self.forward_http_within(
            BUFFERED_TIMEOUT,
            service_url,
            method,
            path,
            query,
            headers,
            body,
            auth,
        )
        .await
    }

    /// Like [`ProxyHandler::forward_http`] with another total timeout, which
    /// covers everything from connecting to the last byte of the response.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_http_within(
        &self,
        timeout: Duration,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        auth: impl Into<ForwardAuth<'_>>,
    ) -> Result<ProxyResponse, crate::Error> {
        let (mut req, target) = Self::build_request(
            &self.client,
            service_url,
            method,
            path,
            query,
            headers,
            auth.into(),
        )?;

        req = req.timeout(timeout);
        if let Some(b) = body {
            req = req.body(b);
        }

        log::debug!("proxy: sending {method} {}", loggable(&target));
        let resp = req.send().await.map_err(|e| {
            crate::Error::Other(format!("proxy request failed: {}", e.without_url()))
        })?;
        log::debug!(
            "proxy: got response status={} from {}",
            resp.status(),
            loggable(&target)
        );

        let status = resp.status().as_u16();
        let resp_headers: Vec<(String, String)> = resp
            .headers()
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
            .collect();
        let resp_body = resp
            .bytes()
            .await
            .map_err(|e| {
                crate::Error::Other(format!("proxy response read failed: {}", e.without_url()))
            })?
            .to_vec();

        Ok(ProxyResponse {
            status,
            headers: resp_headers,
            body: resp_body,
        })
    }

    /// Forward an HTTP request and stream the response.
    ///
    /// The limits are [`StreamTimeouts`]: there is no total timeout, so long
    /// playback survives. Request headers such as `Range`, `If-Range` and
    /// `If-None-Match` pass through, as do all end-to-end response headers.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_stream(
        &self,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        body: Option<bytes::Bytes>,
        auth: impl Into<ForwardAuth<'_>>,
    ) -> Result<StreamedResponse, StreamError> {
        let (mut req, target) = Self::build_request(
            &self.stream_client,
            service_url,
            method,
            path,
            query,
            headers,
            auth.into(),
        )
        .map_err(|e| StreamError::Failed(e.to_string()))?;
        if let Some(b) = body {
            req = req.body(b);
        }
        log::debug!("proxy: streaming {method} {}", loggable(&target));
        let resp = stream::send_buffered(req, &self.stream_timeouts).await?;
        log::debug!(
            "proxy: got streamed response status={} from {}",
            resp.status(),
            loggable(&target)
        );
        Ok(resp)
    }

    /// Like [`ProxyHandler::forward_stream`], but streams the request body too.
    /// A pause only counts while nothing moves, so slow uploads survive. The
    /// body is sent once, never replayed, and redirects are not followed.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_upload(
        &self,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        body: Upload,
        auth: impl Into<ForwardAuth<'_>>,
    ) -> Result<StreamedResponse, StreamError> {
        let (req, target) = Self::build_request(
            &self.stream_client,
            service_url,
            method,
            path,
            query,
            headers,
            auth.into(),
        )
        .map_err(|e| StreamError::Failed(e.to_string()))?;
        log::debug!("proxy: uploading {method} {}", loggable(&target));
        let client = self
            .upload_client
            .as_ref()
            .ok_or_else(|| StreamError::Failed("TLS is not configured".into()))?;
        let resp = body.send(client, req, &self.stream_timeouts).await?;
        log::debug!(
            "proxy: upload answered with status={} by {}",
            resp.status(),
            loggable(&target)
        );
        Ok(resp)
    }
}

impl Default for ProxyHandler {
    fn default() -> Self {
        Self::new()
    }
}

/// Maps a failed backend WebSocket connection attempt into a custom RFC 6455
/// close code (`4000-4999`) and a bounded reason string (`<= 100` UTF-8 bytes)
/// so browser clients can distinguish `401`/`403`/`400` rejections.
pub fn map_ws_connect_error_to_close(err: &tokio_tungstenite::tungstenite::Error) -> (u16, String) {
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            let status = resp.status().as_u16();
            let code = match status {
                // 400 -> 4400, 401 -> 4401, 403 -> 4403, 404 -> 4404, ...
                400..=499 => 4000 + status,
                _ => 4502,
            };
            let raw = resp
                .body()
                .as_deref()
                .and_then(|b| std::str::from_utf8(b).ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| resp.status().canonical_reason().unwrap_or("upstream error"));
            (code, truncate_close_reason(raw, 100))
        }
        _ => (4502, "upstream websocket unavailable".to_string()),
    }
}

fn truncate_close_reason(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = 0;
    for (idx, ch) in s.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    s[..end].to_string()
}

/// Pipe messages between a client WebSocket and a backend service WebSocket.
/// Returns when either side closes.
pub async fn pipe_ws(
    service_ws_url: &str,
    token: Option<&str>,
    mut client_rx: impl futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + Unpin,
    mut client_tx: impl futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
        + Unpin,
) -> Result<(), crate::Error> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;

    let mut request = service_ws_url
        .into_client_request()
        .map_err(|e| crate::Error::Other(format!("invalid WS URL: {e}")))?;

    if let Some(tok) = token {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {tok}")
                .parse()
                .map_err(|e| crate::Error::Other(format!("invalid auth header: {e}")))?,
        );
    }

    let connector = crate::infra::tls::build_ws_connector(&[]).ok();
    let (backend_ws, _resp) =
        match tokio_tungstenite::connect_async_tls_with_config(request, None, false, connector)
            .await
        {
            Ok(pair) => pair,
            Err(e) => {
                let (code, reason) = map_ws_connect_error_to_close(&e);
                let _ = client_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Library(code),
                        reason: reason.into(),
                    })))
                    .await;
                let _ = client_tx.close().await;
                return Err(crate::Error::Other(format!(
                    "backend WS connect failed: {e}"
                )));
            }
        };

    let (mut backend_tx, mut backend_rx) = backend_ws.split();

    // client → backend
    let c2b = async {
        while let Some(msg) = client_rx.next().await {
            match msg {
                Ok(m) => {
                    if backend_tx.send(m).await.is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = backend_tx.close().await;
    };

    // backend → client
    let b2c = async {
        while let Some(msg) = backend_rx.next().await {
            match msg {
                Ok(m) => {
                    if client_tx.send(m).await.is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = client_tx.close().await;
    };

    // Run both directions concurrently; when either finishes, the other
    // will see a closed channel on its next send/recv and exit.
    tokio::select! {
        _ = c2b => {},
        _ = b2c => {},
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Request, routing::get, Router};
    use std::net::SocketAddr;
    use tokio::net::TcpListener;

    /// Start a simple axum server on a random port, returning the base URL.
    async fn start_echo_server() -> String {
        let app = Router::new()
            .route(
                "/echo",
                get(|| async { "hello from echo" }).post(|req: Request| async move {
                    let body = axum::body::to_bytes(req.into_body(), 1024 * 1024)
                        .await
                        .unwrap();
                    String::from_utf8(body.to_vec()).unwrap()
                }),
            )
            .route(
                "/auth-check",
                get(|req: Request| async move {
                    req.headers()
                        .get("authorization")
                        .map(|v| v.to_str().unwrap().to_string())
                        .unwrap_or_else(|| "no-auth".to_string())
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr: SocketAddr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    #[test]
    fn signed_media_paths() {
        let q = Some("exp=1765843200&disp=inline&sig=abc");
        assert!(is_signed_media_path("/media/att_0a1b", q));
        assert!(!is_signed_media_path("/media/att_0a1b", Some("exp=1")));
        assert!(!is_signed_media_path("/media/att_0a1b", Some("exp=&sig=")));
        assert!(!is_signed_media_path("/media/att_0a1b", None));
        assert!(!is_signed_media_path("/media/", q));
        assert!(!is_signed_media_path("/media/..", q));
        assert!(!is_signed_media_path("/api/v1/media/att_0a1b", q));
    }

    #[test]
    fn signed_media_paths_with_several_segments() {
        let q = Some("exp=1765843200&sig=abc");
        for ok in [
            "/media/a/b",
            "/media/clips/clip_1",
            "/media/takes/t1",
            "/media/takes/t1/audio.v2.ogg",
        ] {
            assert!(is_signed_media_path(ok, q), "{ok}");
        }
        for bad in [
            "/media",
            "/media/",
            "/media//x",
            "/media/clips/",
            "/media/clips//t1",
            "/media/.",
            "/media/clips/..",
            "/media/../admin",
            "/media/clips/./t1",
            "/media/a\\b",
            "/media/..%2fadmin",
            "/media/a%2Fb",
            "/media/a%5cb",
            "/media/a%5Cb",
            "/media/%2e%2e/x",
            "/media/%2E%2E",
            "/media/a b",
            "/media/a?b",
            "/media/clips/t1#x",
        ] {
            assert!(!is_signed_media_path(bad, q), "{bad}");
        }
        assert!(!is_signed_media_path("/media/clips/clip_1", Some("sig=x")));
        assert!(!is_signed_media_path("/media/clips/clip_1", None));
    }

    #[test]
    fn streaming_upload_requests() {
        let none: [(&str, &str); 0] = [];
        let ct = |v: &'static str| [("Content-Type", v)];
        // Sharkfin attachments stream whatever their type.
        assert!(is_streaming_upload_request(
            "POST",
            "/api/v1/channels/general/attachments",
            none
        ));
        for method in ["POST", "PUT", "PATCH"] {
            for mime in [
                "multipart/form-data; boundary=x",
                "MULTIPART/mixed",
                "application/octet-stream",
                "Application/Octet-Stream; foo=bar",
                "audio/ogg",
                "video/mp4",
                "image/png",
            ] {
                assert!(
                    is_streaming_upload_request(method, "/v1/takes", ct(mime)),
                    "{method} {mime}"
                );
            }
        }
        for mime in [
            "application/json",
            "text/plain",
            "application/x-www-form-urlencoded",
        ] {
            assert!(!is_streaming_upload_request("POST", "/v1/takes", ct(mime)));
        }
        // Declared length above the buffered cap.
        let big = (MAX_BUFFERED_BODY_LEN + 1).to_string();
        let exact = MAX_BUFFERED_BODY_LEN.to_string();
        assert!(is_streaming_upload_request(
            "PUT",
            "/v1/import",
            [("content-length", big.as_str())]
        ));
        assert!(!is_streaming_upload_request(
            "PUT",
            "/v1/import",
            [("content-length", exact.as_str())]
        ));
        assert!(!is_streaming_upload_request(
            "PUT",
            "/v1/import",
            [("content-length", "nope")]
        ));
        // Other methods never stream their body.
        for method in ["GET", "HEAD", "DELETE", "OPTIONS"] {
            assert!(!is_streaming_upload_request(
                method,
                "/api/v1/channels/general/attachments",
                ct("video/mp4")
            ));
        }
        assert!(!is_streaming_upload_request("POST", "/v1/takes", none));
    }

    #[test]
    fn attachment_upload_paths() {
        for ok in ["general", "dm%3A1", "a.b"] {
            assert!(is_attachment_upload_path(&format!(
                "/api/v1/channels/{ok}/attachments"
            )));
        }
        for bad in [
            "/api/v1/channels//attachments",
            "/api/v1/channels/a/b/attachments",
            "/api/v1/channels/a/attachments/att_1",
            "/api/v1/channels/attachments",
            "/x/api/v1/channels/a/attachments",
        ] {
            assert!(!is_attachment_upload_path(bad), "{bad}");
        }
    }

    #[test]
    fn logs_never_include_queries() {
        assert_eq!(
            loggable("http://h/media/att_1?exp=1&sig=secret"),
            "http://h/media/att_1"
        );
        assert_eq!(
            target_url("http://h/", "media/x", Some("a=%2B&b=~")),
            "http://h/media/x?a=%2B&b=~"
        );
    }

    #[tokio::test]
    async fn proxy_strips_hop_by_hop_request_headers() {
        let app = Router::new().route(
            "/hdr",
            get(|req: Request| async move {
                let h = req.headers();
                format!(
                    "{}|{}|{}",
                    h.contains_key("keep-alive"),
                    h.get("range").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    h.get("origin").and_then(|v| v.to_str().ok()).unwrap_or("")
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");
        let resp = ProxyHandler::new()
            .forward_stream(
                &base,
                "GET",
                "/hdr",
                None,
                &[
                    ("Keep-Alive".into(), "timeout=5".into()),
                    ("Range".into(), "bytes=0-9".into()),
                    ("Origin".into(), "tauri://localhost".into()),
                ],
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            resp.bytes().await.unwrap(),
            format!("false|bytes=0-9|{base}").into_bytes()
        );
    }

    #[tokio::test]
    async fn proxy_forwards_get() {
        let base = start_echo_server().await;
        let proxy = ProxyHandler::new();

        let resp = proxy
            .forward_http(&base, "GET", "/echo", None, &[], None, None)
            .await
            .unwrap();

        assert_eq!(resp.status, 200);
        assert_eq!(String::from_utf8(resp.body).unwrap(), "hello from echo");
    }

    #[tokio::test]
    async fn proxy_forwards_post_body() {
        let base = start_echo_server().await;
        let proxy = ProxyHandler::new();

        let resp = proxy
            .forward_http(
                &base,
                "POST",
                "/echo",
                None,
                &[],
                Some(b"request body here".to_vec()),
                None,
            )
            .await
            .unwrap();

        assert_eq!(resp.status, 200);
        assert_eq!(String::from_utf8(resp.body).unwrap(), "request body here");
    }

    #[tokio::test]
    async fn proxy_attaches_auth_header() {
        let base = start_echo_server().await;
        let proxy = ProxyHandler::new();

        let resp = proxy
            .forward_http(
                &base,
                "GET",
                "/auth-check",
                None,
                &[],
                None,
                Some("my-secret-token"),
            )
            .await
            .unwrap();

        assert_eq!(resp.status, 200);
        assert_eq!(
            String::from_utf8(resp.body).unwrap(),
            "Bearer my-secret-token"
        );
    }

    #[tokio::test]
    async fn session_cookie_is_forwarded_only_when_asked_for() {
        let cookie = |req: Request| async move {
            let h = req.headers();
            h.get("cookie")
                .map_or("none", |v| v.to_str().unwrap())
                .to_string()
        };
        let app = Router::new().route("/cookie", get(cookie).post(cookie));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let proxy = ProxyHandler::new();
        let headers = [(
            "Cookie".to_string(),
            "a=1; better-auth.session_token=s; better-auth.session_data=d".to_string(),
        )];
        let to_auth = ForwardAuth {
            token: None,
            forward_auth_cookie: true,
        };
        for (auth, want) in [
            (ForwardAuth::default(), "none"),
            (Some("jwt").into(), "none"),
            (to_auth, "better-auth.session_token=s"),
        ] {
            let resp = proxy
                .forward_http(&base, "GET", "/cookie", None, &headers, None, auth)
                .await
                .unwrap();
            assert_eq!(resp.body, want.as_bytes(), "buffered");
            let resp = proxy
                .forward_stream(&base, "GET", "/cookie", None, &headers, None, auth)
                .await
                .unwrap();
            assert_eq!(resp.bytes().await.unwrap(), want.as_bytes(), "streamed");
            let body = Upload::new(futures_util::stream::iter([Ok::<_, std::io::Error>(
                bytes::Bytes::from_static(b"x"),
            )]));
            let resp = proxy
                .forward_upload(&base, "POST", "/cookie", None, &headers, body, auth)
                .await
                .unwrap();
            assert_eq!(resp.bytes().await.unwrap(), want.as_bytes(), "upload");
        }
    }

    #[tokio::test]
    async fn proxy_forwards_query_string() {
        let app = Router::new().route(
            "/qs",
            get(|req: Request| async move { req.uri().query().unwrap_or("none").to_string() }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");

        let proxy = ProxyHandler::new();
        let resp = proxy
            .forward_http(&base, "GET", "/qs", Some("foo=bar&x=1"), &[], None, None)
            .await
            .unwrap();

        assert_eq!(resp.status, 200);
        assert_eq!(String::from_utf8(resp.body).unwrap(), "foo=bar&x=1");
    }

    #[tokio::test]
    async fn proxy_skips_host_header() {
        let app = Router::new().route(
            "/host-check",
            get(|req: Request| async move {
                req.headers()
                    .get("host")
                    .map(|v| v.to_str().unwrap().to_string())
                    .unwrap_or_else(|| "no-host".to_string())
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("http://{addr}");

        let proxy = ProxyHandler::new();
        let resp = proxy
            .forward_http(
                &base,
                "GET",
                "/host-check",
                None,
                &[("Host".to_string(), "evil.example.com".to_string())],
                None,
                None,
            )
            .await
            .unwrap();

        assert_eq!(resp.status, 200);
        // The Host header should be set by reqwest to the target, not the custom one
        let body = String::from_utf8(resp.body).unwrap();
        assert!(
            !body.contains("evil.example.com"),
            "Host header should be overridden, got: {body}"
        );
    }

    #[tokio::test]
    async fn pipe_ws_forwards_query_auth_binary_and_text_frames() {
        use axum::extract::ws::{Message as AxumMsg, WebSocketUpgrade};
        use axum::http::{HeaderMap, Uri};
        use tokio::sync::oneshot;

        let (seen_tx, seen_rx) = oneshot::channel::<(Option<String>, Option<String>)>();
        let seen_tx = std::sync::Arc::new(tokio::sync::Mutex::new(Some(seen_tx)));

        let app = Router::new().route(
            "/v1/vms/vm-1/console",
            get(
                move |uri: Uri, headers: HeaderMap, ws: WebSocketUpgrade| async move {
                    let query = uri.query().map(|q| q.to_string());
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    if let Some(tx) = seen_tx.lock().await.take() {
                        let _ = tx.send((query, auth));
                    }
                    ws.on_upgrade(|mut socket| async move {
                        while let Some(Ok(msg)) = socket.recv().await {
                            match msg {
                                AxumMsg::Binary(data) => {
                                    let mut out = b"pty:".to_vec();
                                    out.extend_from_slice(&data);
                                    if socket.send(AxumMsg::Binary(out.into())).await.is_err() {
                                        break;
                                    }
                                }
                                AxumMsg::Text(txt) => {
                                    if txt.as_str().contains("\"resize\"") {
                                        let _ = socket
                                            .send(AxumMsg::Text(
                                                r#"{"type":"exit","exit_code":0}"#.into(),
                                            ))
                                            .await;
                                        break;
                                    }
                                }
                                AxumMsg::Close(_) => break,
                                _ => {}
                            }
                        }
                    })
                },
            ),
        );

        let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(backend_listener, app).await.unwrap();
        });

        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let target_ws_url =
            format!("ws://{backend_addr}/v1/vms/vm-1/console?cmd=%2Fbin%2Fsh&cols=120&rows=40");
        let pipe_task = tokio::spawn(async move {
            let (stream, _) = proxy_listener.accept().await.unwrap();
            let ws_stream = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (client_tx, client_rx) = ws_stream.split();
            pipe_ws(&target_ws_url, Some("pty-test-token"), client_rx, client_tx)
                .await
                .unwrap();
        });

        let (mut client_ws, _) = tokio_tungstenite::connect_async(format!("ws://{proxy_addr}"))
            .await
            .unwrap();

        let (seen_query, seen_auth) = seen_rx.await.unwrap();
        assert_eq!(
            seen_query.as_deref(),
            Some("cmd=%2Fbin%2Fsh&cols=120&rows=40")
        );
        assert_eq!(seen_auth.as_deref(), Some("Bearer pty-test-token"));

        client_ws
            .send(Message::Binary(b"echo hi\n".to_vec().into()))
            .await
            .unwrap();
        let first = client_ws.next().await.unwrap().unwrap();
        assert_eq!(first, Message::Binary(b"pty:echo hi\n".to_vec().into()));

        client_ws
            .send(Message::Text(
                r#"{"type":"resize","cols":120,"rows":40}"#.into(),
            ))
            .await
            .unwrap();
        let second = client_ws.next().await.unwrap().unwrap();
        assert_eq!(
            second,
            Message::Text(r#"{"type":"exit","exit_code":0}"#.into())
        );

        let _ = client_ws.close(None).await;
        pipe_task.await.unwrap();
    }

    #[tokio::test]
    async fn pipe_ws_maps_upstream_401_and_403_to_custom_close_codes() {
        use axum::http::StatusCode;
        use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

        let app = Router::new()
            .route(
                "/unauth",
                get(|| async { (StatusCode::UNAUTHORIZED, "missing token") }),
            )
            .route(
                "/forbidden",
                get(|| async { (StatusCode::FORBIDDEN, "vm:exec required") }),
            )
            .route(
                "/bad",
                get(|| async { (StatusCode::BAD_REQUEST, "vm stopped") }),
            );

        let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(backend_listener, app).await.unwrap();
        });

        for (path, expected_code, expected_reason) in [
            ("/unauth", 4401u16, "missing token"),
            ("/forbidden", 4403u16, "vm:exec required"),
            ("/bad", 4400u16, "vm stopped"),
        ] {
            let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy_addr = proxy_listener.local_addr().unwrap();
            let target_ws_url = format!("ws://{backend_addr}{path}");
            let pipe_task = tokio::spawn(async move {
                let (stream, _) = proxy_listener.accept().await.unwrap();
                let ws_stream = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (client_tx, client_rx) = ws_stream.split();
                let res = pipe_ws(&target_ws_url, None, client_rx, client_tx).await;
                assert!(res.is_err());
            });

            let (mut client_ws, _) = tokio_tungstenite::connect_async(format!("ws://{proxy_addr}"))
                .await
                .unwrap();
            let msg = client_ws.next().await.unwrap().unwrap();
            match msg {
                Message::Close(Some(frame)) => {
                    assert_eq!(frame.code, CloseCode::Library(expected_code));
                    assert_eq!(frame.reason.as_str(), expected_reason);
                }
                other => panic!("expected close frame for {path}, got {other:?}"),
            }
            pipe_task.await.unwrap();
        }
    }
}

#[cfg(test)]
mod stream_tests;
