use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

pub struct ProxyHandler {
    client: Client,
}

pub struct ProxyResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl ProxyHandler {
    pub fn new() -> Self {
        let client = crate::infra::tls::build_reqwest_client(Duration::from_secs(30), &[])
            .unwrap_or_else(|e| {
                log::warn!("falling back to default reqwest client: {e}");
                Client::builder()
                    .timeout(Duration::from_secs(30))
                    .build()
                    .expect("failed to build HTTP client")
            });
        Self { client }
    }

    /// Forward an HTTP request to a backend service.
    /// Copies method, path, query, headers, and body.
    /// Attaches Authorization header if token is provided.
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_http(
        &self,
        service_url: &str,
        method: &str,
        path: &str,
        query: Option<&str>,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        token: Option<&str>,
    ) -> Result<ProxyResponse, crate::Error> {
        // Build target URL
        let base = service_url.trim_end_matches('/');
        let path = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        let target = match query {
            Some(q) if !q.is_empty() => format!("{base}{path}?{q}"),
            _ => format!("{base}{path}"),
        };

        let method = method
            .parse::<reqwest::Method>()
            .map_err(|e| crate::Error::Other(format!("invalid HTTP method: {e}")))?;

        let mut req = self.client.request(method, &target);

        // Rewrite headers for proxying. The BFF is the trust boundary —
        // backend services see scope-server as the client, not the browser.
        //
        // Host: reqwest sets from target URL.
        // Origin: rewritten to the target service's origin (required by Better Auth CSRF).
        // Referer: stripped (leaks browser URL, not useful for backend).
        let target_origin = {
            let u =
                url::Url::parse(&target).unwrap_or_else(|_| url::Url::parse(service_url).unwrap());
            format!("{}://{}", u.scheme(), u.host_str().unwrap_or("localhost"))
                + &u.port().map(|p| format!(":{p}")).unwrap_or_default()
        };

        let mut has_origin = false;
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("host")
                || name.eq_ignore_ascii_case("referer")
                || name.starts_with("sec-")
            {
                continue;
            }
            if name.eq_ignore_ascii_case("origin") {
                log::debug!(
                    "proxy: rewriting Origin from '{}' to '{}'",
                    value,
                    target_origin
                );
                has_origin = true;
                req = req.header("origin", &target_origin);
                continue;
            }
            // Forward session token cookie but strip session_data (contains origin info
            // that causes CSRF rejection). Other cookies are also stripped.
            if name.eq_ignore_ascii_case("cookie") {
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
        // If browser didn't send Origin (e.g. same-origin navigation), add it
        // for backend services that require it (like Better Auth CSRF).
        if !has_origin {
            log::debug!("proxy: adding Origin header: {}", target_origin);
            req = req.header("origin", &target_origin);
        }

        // Debug: log all outgoing headers
        if let Some(built) = req.try_clone() {
            let built = built.build().ok();
            if let Some(r) = built {
                for (k, v) in r.headers() {
                    log::debug!("proxy outgoing: {} = {}", k, v.to_str().unwrap_or("?"));
                }
            }
        }

        // Attach auth token
        if let Some(tok) = token {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }

        // Attach body
        if let Some(b) = body {
            req = req.body(b);
        }

        log::debug!("proxy: sending to {}", target);
        let resp = req
            .send()
            .await
            .map_err(|e| crate::Error::Other(format!("proxy request failed: {e}")))?;
        log::debug!(
            "proxy: got response status={} from {}",
            resp.status(),
            target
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
            .map_err(|e| crate::Error::Other(format!("proxy response read failed: {e}")))?
            .to_vec();

        Ok(ProxyResponse {
            status,
            headers: resp_headers,
            body: resp_body,
        })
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
