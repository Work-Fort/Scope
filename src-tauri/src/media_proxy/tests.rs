//! Desktop media proxy checks against a small stub server (no Sharkfin UI).

#[path = "../../../crates/scope-core/src/infra/proxy/big_transfer.rs"]
mod big_transfer;

use super::*;
use crate::proxy::{proxy_request, AppState};
use axum::routing::any;
use big_transfer::{
    big_body, big_response, check_big_body, check_upload, post_then_read, BIG, MAX_IN_FLIGHT,
};
use futures_util::StreamExt;
use scope_core::domain::session::FortTokens;
use scope_core::infra::proxy::{ProxyHandler, StreamTimeouts};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex as StdMutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const SIGNED_QUERY: &str = "exp=1765843200&disp=inline&sig=AbC-_d%2Bx%3D%3D~.9";
const MEDIA_LEN: usize = 100_000;

fn media_bytes() -> Vec<u8> {
    (0..MEDIA_LEN).map(|i| (i % 251) as u8).collect()
}

#[derive(Default, Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    query: Option<String>,
    authorization: Option<String>,
    cookie: Option<String>,
    secret: Option<String>,
    content_length: Option<String>,
    body_len: usize,
}

struct Stub {
    url: String,
    seen: Arc<StdMutex<Seen>>,
    hits: Arc<AtomicUsize>,
}

fn h(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// Sharkfin-like stub: `/media/{id}` with Range/206 + media headers, an upload
/// route that records what arrived, and uploads to channel `expired` get 401.
async fn stub() -> Stub {
    let seen = Arc::new(StdMutex::new(Seen::default()));
    let hits = Arc::new(AtomicUsize::new(0));
    let (s, n) = (seen.clone(), hits.clone());
    let app = Router::new().fallback(any(move |req: Request| {
        let (seen, hits) = (s.clone(), n.clone());
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let headers = req.headers().clone();
            let path = req.uri().path().to_string();
            let mut rec = Seen {
                method: req.method().to_string(),
                path: path.clone(),
                query: req.uri().query().map(str::to_string),
                authorization: h(&headers, "authorization"),
                cookie: h(&headers, "cookie"),
                secret: h(&headers, SECRET_HEADER),
                content_length: h(&headers, "content-length"),
                ..Default::default()
            };
            if path.contains("/channels/expired/") {
                *seen.lock().unwrap() = rec;
                return Response::builder()
                    .status(401)
                    .body(Body::from("token expired"))
                    .unwrap();
            }
            if path.ends_with("/attachments") {
                let mut stream = req.into_body().into_data_stream();
                while let Some(chunk) = stream.next().await {
                    rec.body_len += chunk.unwrap().len();
                }
                *seen.lock().unwrap() = rec;
                return Response::builder()
                    .status(201)
                    .header("content-type", "application/json")
                    .header("access-control-allow-origin", "*")
                    .body(Body::from(r#"{"id":"att_1"}"#))
                    .unwrap();
            }
            *seen.lock().unwrap() = rec;
            if path.contains("/attachments/") {
                return Response::builder().status(204).body(Body::empty()).unwrap();
            }
            if path.contains("limited") {
                return Response::builder()
                    .status(429)
                    .header("retry-after", "7")
                    .body(Body::from("slow down"))
                    .unwrap();
            }
            let data = media_bytes();
            let mut b = Response::builder()
                .header("etag", "\"e1\"")
                .header("accept-ranges", "bytes")
                .header("content-type", "audio/ogg")
                .header("content-disposition", "inline; filename=a.ogg")
                .header("cache-control", "private, max-age=600")
                .header("content-security-policy", "default-src 'none'; sandbox")
                .header("x-content-type-options", "nosniff");
            if let Some(range) = h(&headers, "range") {
                let (a, z) = range.trim_start_matches("bytes=").split_once('-').unwrap();
                let start: usize = a.parse().unwrap();
                let end: usize = if z.is_empty() {
                    MEDIA_LEN - 1
                } else {
                    z.parse().unwrap()
                };
                b = b
                    .status(206)
                    .header("content-range", format!("bytes {start}-{end}/{MEDIA_LEN}"))
                    .header("content-length", end - start + 1);
                return b.body(Body::from(data[start..=end].to_vec())).unwrap();
            }
            b.header("content-length", MEDIA_LEN)
                .body(Body::from(data))
                .unwrap()
        }
    }));
    Stub {
        url: serve(app).await,
        seen,
        hits,
    }
}

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

struct Harness {
    base: String,
    port: u16,
    secret: String,
    state: AppState,
    _dir: tempfile::TempDir,
}

/// App state with a direct Sharkfin service at `backend` and a fort token,
/// plus a running loopback media proxy.
async fn harness(backend: &str) -> Harness {
    harness_with(backend, ProxyHandler::new()).await
}

async fn harness_with(backend: &str, proxy: ProxyHandler) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    // Unreachable fallback: every test must take the direct route.
    let mut state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
    state.proxy = Arc::new(proxy);
    let svc: scope_core::domain::TrackedService = serde_json::from_value(serde_json::json!({
        "name": "sharkfin", "label": "Sharkfin", "route": "/chat",
        "base_url": backend, "ui": true, "connected": true
    }))
    .unwrap();
    state.set_discovered_services("default", vec![svc]);
    state.tokens.set(
        "default",
        FortTokens {
            jwt: "sharkfin-session".into(),
            refresh_token: String::new(),
            expiry: Instant::now() + Duration::from_secs(3600),
            auth_url: String::new(),
        },
    );
    let port = start(state.clone()).await.unwrap();
    let secret = state.media_proxy.get().unwrap().secret.clone();
    Harness {
        base: format!("http://127.0.0.1:{port}"),
        port,
        secret,
        state,
        _dir: dir,
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_gzip().build().unwrap()
}

const MEDIA_PATH: &str = "/forts/default/api/sharkfin/media/att_0a1b";
const UPLOAD_PATH: &str = "/forts/default/api/sharkfin/api/v1/channels/general/attachments";
const DELETE_PATH: &str =
    "/forts/default/api/sharkfin/api/v1/channels/general/attachments/att_0a1b";
const ORIGIN: &str = "tauri://localhost";
const WR_MEDIA_PATH: &str = "/forts/default/api/writersroom/media/takes/t1";
const WR_UPLOAD_PATH: &str = "/forts/default/api/writersroom/v1/takes";

fn signed(path: &str, query: Option<&str>) -> Option<bool> {
    classify(path, query).map(|r| r.signed)
}

#[test]
fn classifies_only_the_agreed_routes() {
    let q = Some("exp=1&sig=x");
    assert_eq!(signed(MEDIA_PATH, q), Some(true));
    assert_eq!(signed(MEDIA_PATH, Some("exp=1")), Some(false));
    assert_eq!(signed(UPLOAD_PATH, None), Some(false));
    assert_eq!(signed(DELETE_PATH, None), Some(false));
    // Any discovered fort service, with media paths of several segments.
    assert_eq!(signed(WR_MEDIA_PATH, q), Some(true));
    assert_eq!(
        signed("/forts/default/api/nexus/media/att_0a1b", q),
        Some(true)
    );
    assert_eq!(signed(WR_UPLOAD_PATH, None), Some(false));
    for bad in [
        // Answered locally, never through the loopback.
        "/forts/default/api/services/media/att_0a1b",
        "/forts/default/api/session/media/att_0a1b",
        "/forts/default/api/notifications/x",
        "/forts/default/api/config/media/att_0a1b",
        "/forts/default/api/theme",
        "/forts/default/api/sharkfin/api/v1/channels/a/attachments/",
        "/forts/default/api/sharkfin/api/v1/channels/a/attachments/..",
        "/forts/default/api/sharkfin/api/v1/channels/a/attachments/%2e%2e",
        "/forts/default/api/sharkfin/api/v1/channels/../attachments",
        "/forts/%2e%2e/api/sharkfin/media/att_0a1b",
        "/forts/default/api/writersroom/media/takes/../t1",
        "/forts/default/api/writersroom/media//t1",
        "/forts/default/api//media/t1",
        "/api/forts",
    ] {
        assert_eq!(classify(bad, q), None, "{bad}");
    }
    assert_eq!(
        classify("/forts/default/api/sharkfin/media/..%2Fx", q),
        None
    );
    assert_eq!(
        classify("/forts/default/api/writersroom/media/takes%2ft1", q),
        None
    );
    assert_eq!(
        classify(
            "/forts/default/api/sharkfin/api/v1/channels/..%2F..%2Fadmin/attachments",
            None
        ),
        None
    );
}

#[test]
fn methods_map_to_kinds() {
    use axum::http::Method as M;
    assert_eq!(Kind::of(&M::GET, true), Ok(Kind::Media));
    assert_eq!(Kind::of(&M::HEAD, true), Ok(Kind::Media));
    assert_eq!(Kind::of(&M::GET, false), Err(StatusCode::NOT_FOUND));
    assert_eq!(Kind::of(&M::HEAD, false), Err(StatusCode::NOT_FOUND));
    for signed in [true, false] {
        for m in [M::POST, M::PUT, M::PATCH] {
            assert_eq!(Kind::of(&m, signed), Ok(Kind::Upload));
        }
        assert_eq!(Kind::of(&M::DELETE, signed), Ok(Kind::Delete));
        assert_eq!(
            Kind::of(&M::TRACE, signed),
            Err(StatusCode::METHOD_NOT_ALLOWED)
        );
    }
}

#[test]
fn secret_is_random_per_launch() {
    let (a, b) = (random_secret(), random_secret());
    assert_eq!(a.len(), 64);
    assert_ne!(a, b);
}

/// Several inline `<video>` players read the same and different ranges at
/// once (#sharkfin#2112): every response is a whole, correct 206.
#[tokio::test]
async fn concurrent_signed_range_requests_stay_whole() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let ranges: Vec<(usize, usize)> = (0..24)
        .map(|i| {
            let start = (i * 4_099) % (MEDIA_LEN - 10_000);
            (start, start + 1_000 + i * 337)
        })
        .collect();
    let tasks = ranges.iter().map(|&(start, end)| {
        let url = format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base);
        async move {
            let resp = client()
                .get(url)
                .header("range", format!("bytes={start}-{end}"))
                .header("origin", "tauri://localhost")
                .send()
                .await
                .unwrap();
            let status = resp.status();
            let range = resp.headers()["content-range"]
                .to_str()
                .unwrap()
                .to_string();
            (status, range, resp.bytes().await.unwrap())
        }
    });
    let results = futures_util::future::join_all(tasks).await;
    let data = media_bytes();
    for ((start, end), (status, range, body)) in ranges.into_iter().zip(results) {
        assert_eq!(status, 206);
        assert_eq!(range, format!("bytes {start}-{end}/{MEDIA_LEN}"));
        assert_eq!(&body[..], &data[start..=end], "bytes {start}-{end}");
    }
}

#[tokio::test]
async fn signed_media_streams_206_without_credentials() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let resp = client()
        .get(format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base))
        .header("range", "bytes=100-199")
        .header("cookie", "better-auth.session_token=leak")
        .header("authorization", "Bearer leak")
        .header("origin", "tauri://localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    let hd = resp.headers().clone();
    assert_eq!(hd["content-range"], format!("bytes 100-199/{MEDIA_LEN}"));
    assert_eq!(hd["content-length"], "100");
    assert_eq!(hd["accept-ranges"], "bytes");
    assert_eq!(hd["etag"], "\"e1\"");
    assert_eq!(hd["content-disposition"], "inline; filename=a.ogg");
    assert_eq!(hd["cache-control"], "private, max-age=600");
    assert_eq!(hd["content-security-policy"], "default-src 'none'; sandbox");
    assert_eq!(hd["x-content-type-options"], "nosniff");
    assert_eq!(hd["access-control-allow-origin"], "tauri://localhost");
    assert_eq!(&resp.bytes().await.unwrap()[..], &media_bytes()[100..200]);

    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.path, "/media/att_0a1b");
    assert_eq!(
        seen.query.as_deref(),
        Some(SIGNED_QUERY),
        "query must be byte-identical"
    );
    assert_eq!(
        seen.authorization, None,
        "no Authorization on signed /media"
    );
    assert_eq!(seen.cookie, None);
}

#[tokio::test]
async fn head_and_full_get_keep_length() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let url = format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base);
    let resp = client().head(&url).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["content-length"], MEDIA_LEN.to_string());
    let resp = client().get(&url).send().await.unwrap();
    assert_eq!(resp.headers()["content-length"], MEDIA_LEN.to_string());
    assert_eq!(resp.bytes().await.unwrap().len(), MEDIA_LEN);
}

/// Our own errors carry CORS headers for the app, or the page would only see a
/// network error.
fn assert_readable_by_app(resp: &reqwest::Response) {
    let hd = resp.headers();
    assert_eq!(hd["access-control-allow-origin"], ORIGIN);
    let exposed = hd["access-control-expose-headers"].to_str().unwrap();
    for name in ["Retry-After", "Content-Range"] {
        assert!(exposed.contains(name), "{exposed}");
    }
}

#[tokio::test]
async fn rejects_non_media_paths_and_wrong_methods() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let signed = format!("{MEDIA_PATH}?{SIGNED_QUERY}");
    for (method, path, status) in [
        ("GET", "/forts/default/api/sharkfin/api/v1/whoami", 404),
        ("GET", &format!("{MEDIA_PATH}?exp=1"), 404),
        ("HEAD", &format!("{WR_MEDIA_PATH}?sig=x"), 404),
        ("GET", WR_UPLOAD_PATH, 404),
        ("GET", UPLOAD_PATH, 404),
        ("GET", "/api/forts", 404),
        ("GET", "/", 404),
        ("POST", "/forts/default/api/services/x", 404),
        ("PUT", "/forts/default/api/session", 404),
        ("DELETE", "/forts/default/api/theme/x", 404),
        ("TRACE", &signed, 405),
        ("TRACE", WR_UPLOAD_PATH, 405),
    ] {
        let resp = client()
            .request(method.parse().unwrap(), format!("{}{path}", hx.base))
            .header("origin", ORIGIN)
            .header(SECRET_HEADER, &hx.secret)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), status, "{method} {path}");
        assert_readable_by_app(&resp);
    }
    assert_eq!(
        stub.hits.load(Ordering::SeqCst),
        0,
        "nothing may reach upstream"
    );
}

#[tokio::test]
async fn upload_and_delete_require_the_secret() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    for secret in [None, Some("wrong"), Some("")] {
        for (method, path) in [
            ("POST", UPLOAD_PATH),
            ("DELETE", DELETE_PATH),
            ("POST", WR_UPLOAD_PATH),
            ("PUT", WR_UPLOAD_PATH),
            ("PATCH", WR_UPLOAD_PATH),
            ("DELETE", WR_MEDIA_PATH),
        ] {
            let mut req = client()
                .request(method.parse().unwrap(), format!("{}{path}", hx.base))
                .header("origin", ORIGIN);
            if let Some(s) = secret {
                req = req.header(SECRET_HEADER, s);
            }
            let resp = req.send().await.unwrap();
            assert_eq!(resp.status(), 403);
            assert_readable_by_app(&resp);
        }
    }
    assert_eq!(stub.hits.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn unreachable_sharkfin_is_a_readable_502() {
    let hx = harness("http://127.0.0.1:9").await;
    for (method, path) in [
        ("GET", format!("{MEDIA_PATH}?{SIGNED_QUERY}")),
        ("POST", UPLOAD_PATH.to_string()),
        ("DELETE", DELETE_PATH.to_string()),
    ] {
        let resp = client()
            .request(method.parse().unwrap(), format!("{}{path}", hx.base))
            .header("origin", ORIGIN)
            .header(SECRET_HEADER, &hx.secret)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 502, "{method}");
        assert_readable_by_app(&resp);
    }
}

#[tokio::test]
async fn delete_gets_the_token() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let resp = client()
        .delete(format!("{}{DELETE_PATH}", hx.base))
        .header("origin", ORIGIN)
        .header(SECRET_HEADER, &hx.secret)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    assert_readable_by_app(&resp);
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.method, "DELETE");
    assert_eq!(seen.path, "/api/v1/channels/general/attachments/att_0a1b");
    assert_eq!(
        seen.authorization.as_deref(),
        Some("Bearer sharkfin-session")
    );
    assert_eq!(seen.secret, None, "the secret must not leak upstream");
}

#[tokio::test]
async fn upload_passes_raw_path_and_query_and_gets_the_token_once() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let query = "filename=sc%C3%A9ne%20%26%20a%2Fb.png&width=3&height=2&duration_ms=1";
    let resp = client()
        .post(format!(
            "{}/forts/default/api/sharkfin/api/v1/channels/dm%3Aa%20b/attachments?{query}",
            hx.base
        ))
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", ORIGIN)
        .header("content-type", "image/png")
        .header("cookie", "a=b")
        .body(vec![1u8; 5000])
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    // Sharkfin's wildcard is replaced by the app origin.
    assert_readable_by_app(&resp);
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.path, "/api/v1/channels/dm%3Aa%20b/attachments");
    assert_eq!(seen.query.as_deref(), Some(query));
    assert_eq!(seen.body_len, 5000);
    assert_eq!(seen.content_length.as_deref(), Some("5000"));
    assert_eq!(
        seen.authorization.as_deref(),
        Some("Bearer sharkfin-session")
    );
    assert_eq!(seen.secret, None, "the secret must not leak upstream");
    assert_eq!(seen.cookie, None);
    assert_eq!(stub.hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn retry_after_is_passed_and_readable() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let resp = client()
        .get(format!(
            "{}/forts/default/api/sharkfin/media/limited?{SIGNED_QUERY}",
            hx.base
        ))
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 429);
    assert_eq!(resp.headers()["retry-after"], "7");
    assert_readable_by_app(&resp);
}

#[tokio::test(flavor = "multi_thread")]
async fn upload_of_500_mib_streams_with_bounded_memory() {
    let sent = Arc::new(AtomicU64::new(0));
    let s = sent.clone();
    let app = Router::new().fallback(any(move |req: Request| check_upload(req, s.clone())));
    let hx = harness(&serve(app).await).await;
    let resp = client()
        .post(format!("{}{UPLOAD_PATH}", hx.base))
        .header(SECRET_HEADER, &hx.secret)
        .header("content-length", BIG)
        .body(reqwest::Body::wrap_stream(big_body(sent)))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let text = resp.text().await.unwrap();
    let (len, in_flight) = text.split_once(' ').unwrap();
    assert_eq!(len, BIG.to_string());
    let in_flight: u64 = in_flight.parse().unwrap();
    assert!(in_flight < MAX_IN_FLIGHT, "{in_flight} bytes in flight");
}

#[tokio::test(flavor = "multi_thread")]
async fn download_of_500_mib_streams_with_bounded_memory() {
    let sent = Arc::new(AtomicU64::new(0));
    let s = sent.clone();
    let app = Router::new().fallback(any(move || async move { big_response(s) }));
    let hx = harness(&serve(app).await).await;
    let resp = client()
        .get(format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.headers()["content-length"], BIG.to_string());
    let (len, in_flight) = check_big_body(resp.bytes_stream(), &sent).await;
    assert_eq!(len, BIG);
    assert!(in_flight < MAX_IN_FLIGHT, "{in_flight} bytes in flight");
}

/// A backend that refuses every request at once and then closes the way Go's
/// net/http and nginx do: it sends its end of the connection and discards the
/// rest of the body for a while before letting go.
///
/// A bare hyper server closes abruptly instead, so the kernel resets the
/// connection, and Windows throws away a response that has arrived but not
/// been read yet when the reset comes: the 413 is lost before the proxy can
/// see it, whatever the proxy does. That case is covered on Linux by
/// `early_413_survives_a_backend_that_closes` in scope-core.
async fn refusing_backend() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut buf = vec![0u8; 64 * 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                }
                let body = "file too large END";
                let resp = format!(
                    "HTTP/1.1 413 Payload Too Large\r\ncontent-type: text/plain\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                if sock.write_all(resp.as_bytes()).await.is_err() {
                    return;
                }
                let _ = sock.shutdown().await;
                let linger = Duration::from_secs(5);
                while let Ok(Ok(n)) = tokio::time::timeout(linger, sock.read(&mut buf)).await {
                    if n == 0 {
                        break;
                    }
                }
            });
        }
    });
    format!("http://{addr}")
}

/// Sharkfin refuses at once and closes; the webview is still sending.
#[tokio::test(flavor = "multi_thread")]
async fn early_413_reaches_a_page_that_is_still_sending() {
    let hx = harness(&refusing_backend().await).await;
    let addr = format!("127.0.0.1:{}", hx.port);
    let headers = format!("Origin: {ORIGIN}\r\n{SECRET_HEADER}: {}\r\n", hx.secret);
    for _ in 0..10 {
        let resp = post_then_read(&addr, UPLOAD_PATH, &headers, 64 * 1024 * 1024).await;
        assert!(resp.starts_with("HTTP/1.1 413"), "{resp}");
        assert!(resp.contains("access-control-allow-origin: tauri://localhost"));
        assert!(resp.ends_with("file too large END"), "{resp}");
    }
}

#[tokio::test]
async fn slow_upload_survives_and_stalled_upload_fails() {
    let stub = stub().await;
    let limits = StreamTimeouts {
        connect: Duration::from_secs(2),
        idle: Duration::from_millis(500),
        response: Duration::from_secs(2),
        upload_response: Duration::from_secs(2),
    };
    let hx = harness_with(&stub.url, ProxyHandler::with_stream_timeouts(limits)).await;
    let post = |body| {
        client()
            .post(format!("{}{UPLOAD_PATH}", hx.base))
            .header(SECRET_HEADER, &hx.secret)
            .header("origin", ORIGIN)
            .body(body)
            .send()
    };
    let steady = futures_util::stream::iter(0..20).then(|_| async {
        tokio::time::sleep(Duration::from_millis(125)).await;
        Ok::<_, std::io::Error>(vec![0u8; 100])
    });
    let started = Instant::now();
    let resp = post(reqwest::Body::wrap_stream(steady)).await.unwrap();
    assert!(started.elapsed() > Duration::from_secs(2));
    assert_eq!(resp.status(), 201);
    assert_eq!(stub.seen.lock().unwrap().body_len, 2000);

    let stalled = futures_util::stream::iter([Ok::<_, std::io::Error>(vec![0u8; 100])])
        .chain(futures_util::stream::pending());
    let started = Instant::now();
    let resp = post(reqwest::Body::wrap_stream(stalled)).await.unwrap();
    assert_eq!(resp.status(), 504);
    assert_readable_by_app(&resp);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[cfg(desktop)]
#[tokio::test]
async fn clicked_files_are_saved_under_a_free_name() {
    use crate::media_download::save;
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let dir = tempfile::tempdir().unwrap();
    let url = |path: &str| format!("{}{path}", hx.base).parse::<url::Url>().unwrap();
    let file = url(&format!("{MEDIA_PATH}?{SIGNED_QUERY}"));
    for name in ["a.ogg", "a (1).ogg"] {
        let saved = save(&hx.state, &file, dir.path()).await.unwrap();
        assert_eq!(saved.content_type.as_deref(), Some("audio/ogg"));
        let path = saved.path;
        assert_eq!(path, dir.path().join(name));
        assert_eq!(std::fs::read(path).unwrap(), media_bytes());
    }
    assert_eq!(
        stub.seen.lock().unwrap().query.as_deref(),
        Some(SIGNED_QUERY)
    );

    let refused = url(&format!(
        "/forts/default/api/sharkfin/media/limited?{SIGNED_QUERY}"
    ));
    let err = save(&hx.state, &refused, dir.path()).await.unwrap_err();
    assert!(err.to_string().contains("429"), "{err}");
    for other in [url("/api/forts"), "http://127.0.0.1:1/x".parse().unwrap()] {
        assert!(save(&hx.state, &other, dir.path()).await.is_err());
    }
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[tokio::test]
async fn upload_401_is_returned_not_replayed() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let resp = client()
        .post(format!(
            "{}/forts/default/api/sharkfin/api/v1/channels/expired/attachments",
            hx.base
        ))
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", "tauri://localhost")
        .body(vec![1u8; 1024])
        .send()
        .await
        .unwrap();
    // A clean, retryable 401 for the client; the body is never sent twice.
    assert_eq!(resp.status(), 401);
    assert_eq!(
        resp.headers()["access-control-allow-origin"],
        "tauri://localhost"
    );
    assert_eq!(stub.hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn host_and_origin_are_validated() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let url = format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base);
    let resp = client()
        .get(&url)
        .header("origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
    let resp = client()
        .get(&url)
        .header("origin", "null")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);

    // DNS rebinding: a request naming another host is refused.
    let mut s = TcpStream::connect(("127.0.0.1", hx.port)).await.unwrap();
    s.write_all(
        format!(
            "GET {MEDIA_PATH}?{SIGNED_QUERY} HTTP/1.1\r\nHost: attacker.example:{}\r\nConnection: close\r\n\r\n",
            hx.port
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    assert!(out.starts_with("HTTP/1.1 421"), "{out}");
    assert_eq!(stub.hits.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn preflight_only_for_the_app_origin() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let resp = client()
        .request(
            reqwest::Method::OPTIONS,
            format!("{}{UPLOAD_PATH}", hx.base),
        )
        .header("origin", "http://tauri.localhost")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "content-type, x-workfort-media-secret, x-filename",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    assert_eq!(
        resp.headers()["access-control-allow-origin"],
        "http://tauri.localhost"
    );
    assert_eq!(
        resp.headers()["access-control-allow-methods"],
        "POST, PUT, PATCH, DELETE"
    );
    assert_eq!(
        resp.headers()["access-control-allow-headers"],
        "content-type, x-workfort-media-secret, x-filename"
    );
    let resp = client()
        .request(
            reqwest::Method::OPTIONS,
            format!("{}{DELETE_PATH}", hx.base),
        )
        .header("origin", ORIGIN)
        .header("access-control-request-method", "DELETE")
        .header("access-control-request-headers", SECRET_HEADER)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    assert_eq!(
        resp.headers()["access-control-allow-methods"],
        "POST, PUT, PATCH, DELETE"
    );
    assert_eq!(
        resp.headers()["access-control-allow-headers"],
        SECRET_HEADER
    );
    let resp = client()
        .request(
            reqwest::Method::OPTIONS,
            format!("{}{UPLOAD_PATH}", hx.base),
        )
        .header("origin", "https://evil.example")
        .header("access-control-request-method", "POST")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
}

#[tokio::test]
async fn custom_protocol_path_forwards_headers_and_skips_token_for_signed_media() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let headers = crate::proxy::forwardable_request_headers([
        ("Range", b"bytes=0-9".as_slice()),
        ("If-None-Match", b"\"zz\"".as_slice()),
        ("Cookie", b"x=y".as_slice()),
        ("Authorization", b"Bearer page".as_slice()),
        ("Accept-Encoding", b"gzip".as_slice()),
        ("Connection", b"keep-alive".as_slice()),
    ]);
    assert_eq!(
        headers,
        vec![
            ("Range".to_string(), "bytes=0-9".to_string()),
            ("If-None-Match".to_string(), "\"zz\"".to_string()),
        ]
    );
    let resp = proxy_request(
        &hx.state,
        "GET",
        MEDIA_PATH,
        Some(SIGNED_QUERY),
        None,
        &headers,
    )
    .await
    .unwrap();
    assert_eq!(resp.status, 206);
    assert_eq!(resp.body, media_bytes()[0..10].to_vec());
    let out = crate::proxy::passthrough_response_headers(&resp.headers);
    let get = |k: &str| {
        out.iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(k))
            .map(|(_, v)| v.as_str())
    };
    assert_eq!(get("content-range"), Some("bytes 0-9/100000"));
    assert_eq!(get("etag"), Some("\"e1\""));
    assert_eq!(get("content-disposition"), Some("inline; filename=a.ogg"));
    assert_eq!(get("x-content-type-options"), Some("nosniff"));
    assert_eq!(get("content-length"), None);
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.authorization, None);
    assert_eq!(seen.query.as_deref(), Some(SIGNED_QUERY));

    // A non-media API request still gets the Sharkfin token.
    let _ = proxy_request(
        &hx.state,
        "GET",
        "/forts/default/api/sharkfin/api/v1/whoami",
        None,
        None,
        &[],
    )
    .await
    .unwrap();
    assert_eq!(
        stub.seen.lock().unwrap().authorization.as_deref(),
        Some("Bearer sharkfin-session")
    );
}

/// App state with a direct `writersroom` service (not Sharkfin) at `backend`
/// and an OIDC session whose access token it gets.
async fn writersroom_harness(backend: &str) -> Harness {
    let hx = harness("http://127.0.0.1:9").await;
    let svc: scope_core::domain::TrackedService = serde_json::from_value(serde_json::json!({
        "name": "writersroom", "label": "Writers Room", "route": "/writersroom",
        "base_url": backend, "ui": true, "connected": true
    }))
    .unwrap();
    hx.state.set_discovered_services("default", vec![svc]);
    hx.state
        .store
        .upsert_oidc_session(&scope_core::domain::StoredOidcSession {
            fort_name: "default".into(),
            server_url: "http://127.0.0.1:9".into(),
            issuer_url: String::new(),
            client_id: String::new(),
            redirect_uri: String::new(),
            session_token: Some("sharkfin-session".into()),
            expires_at: None,
            identity_json: None,
            last_notification_id: 0,
            pylon_url: Some("http://127.0.0.1:9".into()),
            oidc_token: Some("wr-oidc".into()),
            oidc_refresh_token: None,
        })
        .await
        .unwrap();
    hx
}

#[tokio::test]
async fn other_service_signed_media_streams_206_without_credentials() {
    let stub = stub().await;
    let hx = writersroom_harness(&stub.url).await;
    let resp = client()
        .get(format!("{}{WR_MEDIA_PATH}?{SIGNED_QUERY}", hx.base))
        .header("range", "bytes=10-19")
        .header("cookie", "better-auth.session_token=leak")
        .header("authorization", "Bearer leak")
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(
        resp.headers()["content-range"],
        format!("bytes 10-19/{MEDIA_LEN}")
    );
    assert_readable_by_app(&resp);
    assert_eq!(&resp.bytes().await.unwrap()[..], &media_bytes()[10..20]);
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.path, "/media/takes/t1");
    assert_eq!(seen.query.as_deref(), Some(SIGNED_QUERY));
    assert_eq!(
        seen.authorization, None,
        "signed media must not get a token"
    );
    assert_eq!(seen.cookie, None);
    assert_eq!(seen.secret, None);

    // Downloads of a clicked link work for any service too.
    let url: url::Url = format!("{}{WR_MEDIA_PATH}?{SIGNED_QUERY}", hx.base)
        .parse()
        .unwrap();
    assert!(is_media_url(&hx.state, &url));
    let unsigned: url::Url = format!("{}{WR_MEDIA_PATH}", hx.base).parse().unwrap();
    assert!(!is_media_url(&hx.state, &unsigned));
}

#[tokio::test]
async fn other_service_uploads_stream_with_the_token() {
    let stub = stub().await;
    let hx = writersroom_harness(&stub.url).await;
    for method in ["POST", "PUT", "PATCH"] {
        let resp = client()
            .request(
                method.parse().unwrap(),
                format!(
                    "{}/forts/default/api/writersroom/v1/takes/attachments?x=1",
                    hx.base
                ),
            )
            .header(SECRET_HEADER, &hx.secret)
            .header("origin", ORIGIN)
            .header("content-type", "multipart/form-data; boundary=b")
            .header("cookie", "a=b")
            .body(vec![7u8; 4321])
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201, "{method}");
        assert_readable_by_app(&resp);
        let seen = stub.seen.lock().unwrap().clone();
        assert_eq!(seen.method, method);
        assert_eq!(seen.path, "/v1/takes/attachments");
        assert_eq!(seen.query.as_deref(), Some("x=1"));
        assert_eq!(seen.body_len, 4321);
        assert_eq!(seen.content_length.as_deref(), Some("4321"));
        assert_eq!(seen.authorization.as_deref(), Some("Bearer wr-oidc"));
        assert_eq!(seen.secret, None, "the secret must not leak upstream");
        assert_eq!(seen.cookie, None);
    }
    assert_eq!(stub.hits.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn other_service_delete_gets_the_token() {
    let stub = stub().await;
    let hx = writersroom_harness(&stub.url).await;
    let resp = client()
        .delete(format!(
            "{}/forts/default/api/writersroom/v1/takes/attachments/t1",
            hx.base
        ))
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.method, "DELETE");
    assert_eq!(seen.authorization.as_deref(), Some("Bearer wr-oidc"));
}

#[tokio::test]
async fn other_service_requests_without_the_secret_are_refused() {
    let stub = stub().await;
    let hx = writersroom_harness(&stub.url).await;
    for secret in [None, Some("wrong")] {
        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            let mut req = client()
                .request(
                    method.parse().unwrap(),
                    format!("{}{WR_UPLOAD_PATH}", hx.base),
                )
                .header("origin", ORIGIN)
                .body(vec![1u8; 10]);
            if let Some(s) = secret {
                req = req.header(SECRET_HEADER, s);
            }
            let resp = req.send().await.unwrap();
            assert_eq!(resp.status(), 403, "{method} {secret:?}");
            assert_readable_by_app(&resp);
        }
    }
    // Unsigned reads are refused even with the secret.
    let resp = client()
        .get(format!("{}{WR_MEDIA_PATH}", hx.base))
        .header(SECRET_HEADER, &hx.secret)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    assert_eq!(stub.hits.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn other_service_early_413_reaches_a_page_that_is_still_sending() {
    let hx = writersroom_harness(&refusing_backend().await).await;
    let addr = format!("127.0.0.1:{}", hx.port);
    let headers = format!("Origin: {ORIGIN}\r\n{SECRET_HEADER}: {}\r\n", hx.secret);
    for _ in 0..3 {
        let resp = post_then_read(&addr, WR_UPLOAD_PATH, &headers, 64 * 1024 * 1024).await;
        assert!(resp.starts_with("HTTP/1.1 413"), "{resp}");
        assert!(resp.ends_with("file too large END"), "{resp}");
    }
}

/// Requests a resumable-download stub received: (Range, If-Range).
type RangeLog = Arc<StdMutex<Vec<(Option<String>, Option<String>)>>>;

/// The last progress a download reported.
type ProgressWatch = tokio::sync::watch::Receiver<Option<crate::media_download::Progress>>;

/// `stall_after` of the downloads in these tests.
const TEST_STALL: Duration = Duration::from_millis(200);

/// Stops tokio's clock until dropped: only `tokio::time::advance` moves it.
///
/// `tokio::time::pause` alone isn't enough next to real sockets. It jumps to the
/// next timer whenever the runtime is idle, also while data is on its way. A
/// running blocking task prevents that.
struct FrozenClock {
    _running: std::sync::mpsc::Sender<()>,
}

impl FrozenClock {
    fn new() -> Self {
        let (running, dropped) = std::sync::mpsc::channel::<()>();
        // The limit only matters when a test is broken: the clock jumps again
        // then, so the download times out instead of hanging.
        tokio::task::spawn_blocking(move || dropped.recv_timeout(Duration::from_secs(60)));
        tokio::time::pause();
        Self { _running: running }
    }
}

impl Drop for FrozenClock {
    fn drop(&mut self) {
        tokio::time::resume();
    }
}

/// First answer of the `paced` and `quiet` stubs. Every step waits until the
/// download has reported the one before, so a slow host can't reorder them.
fn stepped_body(data: Vec<u8>, mut progress: ProgressWatch, quiet: bool) -> Body {
    // 1 %, so each piece is reported. Small enough to arrive in one read.
    const PIECE: usize = MEDIA_LEN / 100;
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    tokio::spawn(async move {
        let piece = |from: usize, to: usize| Ok(axum::body::Bytes::from(data[from..to].to_vec()));
        let clock = FrozenClock::new();
        tx.send(piece(0, PIECE)).await.unwrap();
        progress.wait_for(|p| p.is_some()).await.unwrap();
        tokio::time::advance(Duration::from_millis(800)).await;
        tx.send(piece(PIECE, 2 * PIECE)).await.unwrap();
        let speed = |p: &Option<crate::media_download::Progress>| p.unwrap().bytes_per_sec;
        progress.wait_for(|p| speed(p).is_some()).await.unwrap();
        if quiet {
            tokio::time::advance(TEST_STALL * 2).await;
        } else {
            let reset = std::io::Error::other("connection reset");
            tx.send(Err(reset)).await.unwrap();
        }
        progress.wait_for(|p| speed(p).is_none()).await.unwrap();
        drop(clock);
        if quiet {
            tx.send(piece(2 * PIECE, MEDIA_LEN)).await.unwrap();
        }
    });
    Body::from_stream(futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    }))
}

/// Media stub for downloads, by the last path segment:
/// - `drop`: the first answer breaks off halfway; ranged requests honour
///   `If-Range` against ETag `"v1"`.
/// - `changed`: like `drop`, but the file is `"v2"` on the retry, so the
///   `If-Range` fails and the server answers 200 with the new file.
/// - `norange`: like `drop`, without `Accept-Ranges`.
/// - `gone`: like `drop`, then 410 (the signed link expired).
/// - `flaky`: 503 first, then the whole file.
/// - `stall`: some bytes, then nothing.
/// - `paced`: two pieces, 800 ms apart on a [`FrozenClock`] (enough to measure a
///   speed), then the first answer breaks off.
/// - `quiet`: like `paced`, but the rest follows after a silence longer than
///   [`TEST_STALL`].
///
/// `progress` is what the download reported last; `paced` and `quiet` follow it.
async fn download_stub(progress: ProgressWatch) -> (String, RangeLog) {
    let log: RangeLog = Arc::default();
    let hits = Arc::new(AtomicUsize::new(0));
    let l = log.clone();
    let app = Router::new().fallback(any(move |req: Request| {
        let (log, hits, progress) = (l.clone(), hits.clone(), progress.clone());
        async move {
            let n = hits.fetch_add(1, Ordering::SeqCst);
            let mode = req.uri().path().rsplit('/').next().unwrap().to_string();
            let range = h(req.headers(), "range");
            let if_range = h(req.headers(), "if-range");
            log.lock().unwrap().push((range.clone(), if_range.clone()));
            let data = media_bytes();
            let etag = if mode == "changed" && n > 0 {
                "\"v2\""
            } else {
                "\"v1\""
            };
            let mut b = Response::builder()
                .header("etag", etag)
                .header("content-type", "application/octet-stream")
                .header(
                    "content-disposition",
                    format!("attachment; filename={mode}.apk"),
                );
            if mode != "norange" {
                b = b.header("accept-ranges", "bytes");
            }
            match mode.as_str() {
                "flaky" if n == 0 => return b.status(503).body(Body::empty()).unwrap(),
                "gone" if n > 0 => return b.status(410).body(Body::empty()).unwrap(),
                "stall" => {
                    let body = futures_util::stream::iter([Ok::<_, std::io::Error>(
                        axum::body::Bytes::from(data[..1000].to_vec()),
                    )])
                    .chain(futures_util::stream::pending());
                    return b
                        .header("content-length", MEDIA_LEN)
                        .body(Body::from_stream(body))
                        .unwrap();
                }
                "paced" | "quiet" if n == 0 => {
                    let body = stepped_body(data, progress, mode == "quiet");
                    return b.header("content-length", MEDIA_LEN).body(body).unwrap();
                }
                _ => {}
            }
            let start = match (&range, &if_range) {
                (Some(r), ir) if mode != "norange" && ir.as_deref().is_none_or(|v| v == etag) => r
                    .trim_start_matches("bytes=")
                    .trim_end_matches('-')
                    .parse::<usize>()
                    .unwrap(),
                _ => 0,
            };
            let rest = data[start..].to_vec();
            if start > 0 {
                b = b.status(206).header(
                    "content-range",
                    format!("bytes {start}-{}/{MEDIA_LEN}", MEDIA_LEN - 1),
                );
            }
            b = b.header("content-length", rest.len());
            if n == 0 && mode != "flaky" {
                // Half the bytes, then the connection breaks.
                let half = rest.len() / 2;
                let first = axum::body::Bytes::from(rest[..half].to_vec());
                let body = futures_util::stream::once(async move { Ok(first) }).chain(
                    futures_util::stream::once(async {
                        // Let the first half reach the client first.
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Err(std::io::Error::other("connection reset"))
                    }),
                );
                return b.body(Body::from_stream(body)).unwrap();
            }
            b.body(Body::from(rest)).unwrap()
        }
    }));
    (serve(app).await, log)
}

#[cfg(desktop)]
async fn download(
    mode: &str,
    cancel: crate::media_download::Cancel,
) -> (
    Result<crate::media_download::Saved, crate::media_download::SaveError>,
    Vec<crate::media_download::Event>,
    RangeLog,
    tempfile::TempDir,
) {
    download_with(mode, cancel, |_| {}).await
}

/// Like [`download`], but calls `hook` with every event as it arrives (before
/// it is recorded), so a test can react to the transfer's progress.
#[cfg(desktop)]
async fn download_with(
    mode: &str,
    cancel: crate::media_download::Cancel,
    mut hook: impl FnMut(&crate::media_download::Event) + Send,
) -> (
    Result<crate::media_download::Saved, crate::media_download::SaveError>,
    Vec<crate::media_download::Event>,
    RangeLog,
    tempfile::TempDir,
) {
    use crate::media_download::{save_with, Options, Retry};
    let (reported, progress) = tokio::sync::watch::channel(None);
    let (backend, log) = download_stub(progress).await;
    let hx = harness(&backend).await;
    let dir = tempfile::tempdir().unwrap();
    let url: url::Url = format!(
        "{}/forts/default/api/sharkfin/media/{mode}?{SIGNED_QUERY}",
        hx.base
    )
    .parse()
    .unwrap();
    let mut events = Vec::new();
    let mut on_event = |e: crate::media_download::Event| {
        hook(&e);
        if let crate::media_download::Event::Progress(p) = &e {
            reported.send_replace(Some(*p));
        }
        events.push(e);
    };
    let opts = Options {
        cancel,
        retry: Retry {
            attempts: 3,
            base_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(50),
        },
        stall_after: TEST_STALL,
        on_event: &mut on_event,
    };
    let result = save_with(&hx.state, &url, dir.path(), opts).await;
    (result, events, log, dir)
}

#[cfg(desktop)]
fn files_in(dir: &tempfile::TempDir) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[cfg(desktop)]
#[tokio::test]
async fn dropped_download_resumes_with_range_and_if_range() {
    use crate::media_download::{Cancel, Event, Progress};
    let (result, events, log, dir) = download("drop", Cancel::default()).await;
    let saved = result.unwrap();
    assert_eq!(std::fs::read(&saved.path).unwrap(), media_bytes());
    assert_eq!(
        saved.content_type.as_deref(),
        Some("application/octet-stream")
    );
    assert_eq!(files_in(&dir), vec!["drop.apk"], "no .part left");
    let log = log.lock().unwrap().clone();
    assert_eq!(log.len(), 2);
    assert_eq!(log[0], (None, None));
    assert_eq!(
        log[1],
        (
            Some(format!("bytes={}-", MEDIA_LEN / 2)),
            Some("\"v1\"".to_string())
        )
    );
    assert_eq!(events[0], Event::Named("drop.apk".into()));
    assert_eq!(
        events.last(),
        Some(&Event::Progress(Progress {
            downloaded: MEDIA_LEN as u64,
            total: Some(MEDIA_LEN as u64),
            bytes_per_sec: None,
        }))
    );
}

#[cfg(desktop)]
#[tokio::test]
async fn speed_is_reported_and_withdrawn_when_bytes_stop() {
    use crate::media_download::{Cancel, Event, Progress};
    for (mode, requests) in [("paced", 2), ("quiet", 1)] {
        let (result, events, log, _dir) = download(mode, Cancel::default()).await;
        let saved = result.unwrap();
        assert_eq!(std::fs::read(&saved.path).unwrap(), media_bytes(), "{mode}");
        assert_eq!(log.lock().unwrap().len(), requests, "{mode}");
        let progress: Vec<Progress> = events
            .into_iter()
            .filter_map(|e| match e {
                Event::Progress(p) => Some(p),
                Event::Named(_) => None,
            })
            .collect();
        assert_eq!(progress[0].bytes_per_sec, None, "{mode}: not measured yet");
        let known = progress
            .iter()
            .position(|p| p.bytes_per_sec.is_some())
            .unwrap_or_else(|| panic!("{mode}: no speed in {progress:?}"));
        // The same bytes again, now without the speed.
        let withdrawn = Progress {
            bytes_per_sec: None,
            ..progress[known]
        };
        assert_eq!(progress[known + 1], withdrawn, "{mode}: {progress:?}");
    }
}

#[cfg(desktop)]
#[tokio::test]
async fn changed_file_restarts_from_zero() {
    use crate::media_download::Cancel;
    let (result, _, log, dir) = download("changed", Cancel::default()).await;
    let saved = result.unwrap();
    // The 200 replaced the half file instead of being appended to it.
    assert_eq!(std::fs::read(&saved.path).unwrap(), media_bytes());
    assert_eq!(files_in(&dir), vec!["changed.apk"]);
    assert_eq!(log.lock().unwrap()[1].1.as_deref(), Some("\"v1\""));
}

#[cfg(desktop)]
#[tokio::test]
async fn servers_without_ranges_restart_and_5xx_is_retried() {
    use crate::media_download::Cancel;
    for mode in ["norange", "flaky"] {
        let (result, _, log, dir) = download(mode, Cancel::default()).await;
        let saved = result.unwrap();
        assert_eq!(std::fs::read(&saved.path).unwrap(), media_bytes(), "{mode}");
        assert_eq!(files_in(&dir), vec![format!("{mode}.apk")]);
        let log = log.lock().unwrap().clone();
        assert_eq!(log.len(), 2, "{mode}");
        assert_eq!(
            log[1],
            (None, None),
            "{mode}: no Range without Accept-Ranges"
        );
    }
}

#[cfg(desktop)]
#[tokio::test]
async fn expired_link_fails_at_once_and_cleans_up() {
    use crate::media_download::{Cancel, SaveError};
    let (result, _, log, dir) = download("gone", Cancel::default()).await;
    let err = result.unwrap_err();
    assert_eq!(err, SaveError::Refused(StatusCode::GONE));
    assert!(!err.retryable());
    assert_eq!(log.lock().unwrap().len(), 2, "410 is not retried");
    assert!(files_in(&dir).is_empty(), "the .part file is removed");
}

#[cfg(desktop)]
#[tokio::test]
async fn cancel_stops_the_transfer_and_removes_the_part_file() {
    use crate::media_download::{Cancel, Event, SaveError};
    let cancel = Cancel::default();
    let c = cancel.clone();
    // Cancel once the first bytes arrived rather than after a fixed delay:
    // the harness setup alone can outlast a wall-clock sleep on slow runners.
    let started = Instant::now();
    let (result, events, _, dir) = download_with("stall", cancel, move |e| {
        if matches!(e, Event::Progress(_)) {
            c.cancel();
        }
    })
    .await;
    assert_eq!(result.unwrap_err(), SaveError::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(!events.is_empty(), "progress was reported before the stall");
    assert!(files_in(&dir).is_empty(), "{:?}", files_in(&dir));
}

/// A desktop download through [`media_download::desktop`], followed by its events.
#[cfg(desktop)]
struct DesktopDownload {
    app: tauri::App<tauri::test::MockRuntime>,
    first: u64,
    events: tokio::sync::mpsc::UnboundedReceiver<serde_json::Value>,
    dir: tempfile::TempDir,
    log: RangeLog,
    _harness: Harness,
}

#[cfg(desktop)]
impl DesktopDownload {
    /// Downloads the stub's `mode` file, with `attempts` retries.
    async fn start(mode: &str, attempts: u32) -> Self {
        use crate::media_download::{desktop, Retry};
        use tauri::{Listener, Manager};
        let (backend, log) = download_stub(tokio::sync::watch::channel(None).1).await;
        let hx = harness(&backend).await;
        let dir = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_app();
        app.manage(desktop::Downloads::default());
        let (tx, events) = tokio::sync::mpsc::unbounded_channel();
        app.listen(desktop::EVENT, move |e| {
            let _ = tx.send(serde_json::from_str(e.payload()).unwrap());
        });
        let url = format!(
            "{}/forts/default/api/sharkfin/media/{mode}?{SIGNED_QUERY}",
            hx.base
        );
        let target = desktop::Target {
            dir: Ok(dir.path().to_path_buf()),
            retry: Retry {
                attempts,
                base_delay: Duration::from_millis(10),
                max_delay: Duration::from_millis(50),
            },
        };
        let url = url.parse().unwrap();
        let first = desktop::start_in(app.handle().clone(), hx.state.clone(), url, target);
        Self {
            app,
            first,
            events,
            dir,
            log,
            _harness: hx,
        }
    }

    /// The events up to the one whose newest download fits, as that download.
    async fn until(&mut self, fits: impl Fn(&serde_json::Value) -> bool) -> Vec<serde_json::Value> {
        let mut seen = Vec::new();
        let limit = Duration::from_secs(20);
        loop {
            let event = tokio::time::timeout(limit, self.events.recv()).await;
            let event = event.expect("no fitting event").unwrap();
            let newest = event["downloads"][0].clone();
            seen.push(newest.clone());
            if fits(&newest) {
                return seen;
            }
        }
    }

    async fn until_state(&mut self, state: &str) -> Vec<serde_json::Value> {
        self.until(|d| d["state"] == state).await
    }

    fn list(&self) -> Vec<serde_json::Value> {
        use tauri::Manager;
        let list = crate::media_download::desktop::list_media_downloads(self.app.state());
        serde_json::to_value(list.downloads)
            .unwrap()
            .as_array()
            .unwrap()
            .clone()
    }

    /// The notifications so far, once the download's task had time to end.
    async fn announced(&self, count: usize) -> Vec<(String, String)> {
        use tauri::Manager;
        let downloads = self
            .app
            .state::<crate::media_download::desktop::Downloads>();
        for _ in 0..100 {
            if downloads.announced.lock().unwrap().len() >= count.max(1) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(if count == 0 { 2 } else { 20 })).await;
        }
        let announced = downloads.announced.lock().unwrap().clone();
        assert_eq!(announced.len(), count, "{announced:?}");
        announced
    }
}

#[cfg(desktop)]
#[tokio::test]
async fn desktop_download_reports_its_life_and_can_be_dismissed() {
    use crate::media_download::desktop::{dismiss_media_download, reveal_media_download};
    let mut dl = DesktopDownload::start("drop", 3).await;
    let id = dl.first;
    assert_eq!(dl.list()[0]["state"], "running", "listed at once");
    let seen = dl.until_state("finished").await;
    assert_eq!(
        (&seen[0]["state"], &seen[0]["name"]),
        (&"running".into(), &().into())
    );
    let named = seen.iter().position(|d| d["name"] == "drop.apk").unwrap();
    let moved = seen.iter().position(|d| d["downloaded"] != 0).unwrap();
    assert!(named < moved, "{seen:?}");
    assert_eq!(seen[moved]["total"], MEDIA_LEN);
    let path = dl.dir.path().join("drop.apk");
    let last = seen.last().unwrap();
    assert_eq!(last["path"], path.to_str().unwrap());
    assert_eq!(last["downloaded"], MEDIA_LEN);
    assert_eq!(
        dl.list(),
        std::slice::from_ref(last),
        "a reloaded shell sees it"
    );
    assert_eq!(files_in(&dl.dir), vec!["drop.apk"]);
    assert_eq!(
        dl.announced(1).await[0],
        ("Download finished".into(), path.to_str().unwrap().into())
    );

    let app = dl.app.handle().clone();
    let unknown = reveal_media_download(app.clone(), id + 1_000_000).await;
    assert_eq!(unknown.unwrap_err(), "This download has no saved file");
    std::fs::remove_file(&path).unwrap();
    let gone = reveal_media_download(app.clone(), id).await;
    assert_eq!(gone.unwrap_err(), "The file was moved or deleted");

    assert!(dismiss_media_download(app.clone(), id));
    assert!(dl.list().is_empty());
    assert!(!dismiss_media_download(app, id), "already gone");
}

#[cfg(desktop)]
#[tokio::test]
async fn desktop_download_can_be_cancelled_without_a_notification() {
    use crate::media_download::desktop::{
        cancel_media_download, dismiss_media_download, retry_media_download,
    };
    let mut dl = DesktopDownload::start("stall", 3).await;
    let (id, app) = (dl.first, dl.app.handle().clone());
    dl.until(|d| d["downloaded"] != 0).await;
    assert!(!dismiss_media_download(app.clone(), id), "still running");
    assert!(!retry_media_download(app.clone(), id), "still running");
    assert_eq!(dl.list().len(), 1);
    assert!(cancel_media_download(id));
    let seen = dl.until_state("cancelled").await;
    assert_eq!(seen.last().unwrap()["path"], serde_json::Value::Null);
    assert!(!cancel_media_download(id), "already cancelled");
    assert!(files_in(&dl.dir).is_empty());
    dl.announced(0).await;
}

#[cfg(desktop)]
#[tokio::test]
async fn failed_desktop_download_is_replaced_by_its_retry() {
    use crate::media_download::desktop::retry_media_download;
    let mut dl = DesktopDownload::start("flaky", 0).await;
    let (id, app) = (dl.first, dl.app.handle().clone());
    let failed = dl.until_state("failed").await.pop().unwrap();
    assert_eq!(failed["retryable"], true);
    assert_eq!(failed["reason"], "Network error");
    let first = dl.announced(1).await;
    assert_eq!(first[0], ("Download failed".into(), "Network error".into()));

    assert!(retry_media_download(app.clone(), id));
    let seen = dl.until_state("finished").await;
    assert_ne!(seen.last().unwrap()["id"], id);
    assert_eq!(dl.list().len(), 1, "the failed one is gone");
    assert_eq!(files_in(&dl.dir), vec!["flaky.apk"]);
    assert_eq!(dl.announced(2).await[1].0, "Download finished");
    assert!(!retry_media_download(app, id), "only once");
}

#[cfg(desktop)]
#[tokio::test]
async fn expired_desktop_download_offers_no_retry() {
    use crate::media_download::desktop::retry_media_download;
    let mut dl = DesktopDownload::start("gone", 3).await;
    let failed = dl.until_state("failed").await.pop().unwrap();
    assert_eq!(failed["retryable"], false);
    assert_eq!(failed["reason"], "Link expired");
    assert_eq!(dl.log.lock().unwrap().len(), 2);
    assert_eq!(dl.announced(1).await[0].1, "gone.apk: Link expired");
    assert!(!retry_media_download(dl.app.handle().clone(), dl.first));
}

#[tokio::test]
async fn hosted_services_get_no_uploads_or_media_requests() {
    let stub = stub().await;
    let hx = writersroom_harness(&stub.url).await;
    let mut services = hx.state.get_discovered_services("default");
    services[0].project_id = Some("prj_1".into());
    hx.state.set_discovered_services("default", services);
    let media = client()
        .get(format!("{}{WR_MEDIA_PATH}?{SIGNED_QUERY}", hx.base))
        .header("origin", ORIGIN);
    let upload = client()
        .post(format!(
            "{}/forts/default/api/writersroom/v1/takes/attachments",
            hx.base
        ))
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", ORIGIN)
        .header("content-type", "multipart/form-data; boundary=b")
        .body(vec![7u8; 10]);
    for req in [media, upload] {
        assert_eq!(req.send().await.unwrap().status(), 502);
    }
    assert_eq!(stub.hits.load(Ordering::SeqCst), 0);
}
