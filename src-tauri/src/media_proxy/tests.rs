//! Desktop media proxy checks against a small stub server (no Sharkfin UI).

use super::*;
use crate::proxy::{proxy_request, AppState};
use axum::routing::any;
use futures_util::StreamExt;
use scope_core::domain::session::FortTokens;
use std::sync::atomic::{AtomicUsize, Ordering};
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
    path: String,
    query: Option<String>,
    authorization: Option<String>,
    cookie: Option<String>,
    secret: Option<String>,
    filename: Option<String>,
    content_length: Option<String>,
    body_len: usize,
    body_sum: u64,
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
                path: path.clone(),
                query: req.uri().query().map(str::to_string),
                authorization: h(&headers, "authorization"),
                cookie: h(&headers, "cookie"),
                secret: h(&headers, SECRET_HEADER),
                filename: h(&headers, "x-filename"),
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
                    for b in chunk.unwrap() {
                        rec.body_sum = rec.body_sum.wrapping_mul(31).wrapping_add(b as u64);
                        rec.body_len += 1;
                    }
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
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Stub {
        url: format!("http://{addr}"),
        seen,
        hits,
    }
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
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    // Unreachable fallback: every test must take the direct route.
    let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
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

#[test]
fn classifies_only_signed_media_and_upload_routes() {
    let q = Some("exp=1&sig=x");
    assert_eq!(classify(MEDIA_PATH, q), Some(Kind::Media));
    assert_eq!(classify(MEDIA_PATH, Some("exp=1")), None);
    assert_eq!(classify(UPLOAD_PATH, None), Some(Kind::Upload));
    assert_eq!(
        classify("/forts/default/api/sharkfin/api/v1/channels", None),
        None
    );
    assert_eq!(
        classify(
            "/forts/default/api/sharkfin/api/v1/channels/a/b/attachments",
            None
        ),
        None
    );
    assert_eq!(
        classify("/forts/default/api/sharkfin/api/v1/whoami", None),
        None
    );
    assert_eq!(classify("/api/forts", None), None);
    assert_eq!(
        classify("/forts/default/api/sharkfin/media/..%2Fx", q),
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
fn secret_is_random_per_launch() {
    let (a, b) = (random_secret(), random_secret());
    assert_eq!(a.len(), 64);
    assert_ne!(a, b);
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

#[tokio::test]
async fn rejects_non_media_paths_and_unsigned_media() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    for path in [
        "/forts/default/api/sharkfin/api/v1/whoami".to_string(),
        format!("{MEDIA_PATH}?exp=1"),
        "/api/forts".to_string(),
        "/".to_string(),
    ] {
        let resp = client()
            .get(format!("{}{path}", hx.base))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "{path}");
    }
    // A POST to a media path or a GET to the upload path is refused too.
    let resp = client()
        .post(format!("{}{MEDIA_PATH}?{SIGNED_QUERY}", hx.base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 405);
    let resp = client()
        .get(format!("{}{UPLOAD_PATH}", hx.base))
        .header(SECRET_HEADER, &hx.secret)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 405);
    assert_eq!(
        stub.hits.load(Ordering::SeqCst),
        0,
        "nothing may reach upstream"
    );
}

#[tokio::test]
async fn upload_requires_the_secret() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    for secret in [None, Some("wrong"), Some("")] {
        let mut req = client().post(format!("{}{UPLOAD_PATH}", hx.base)).body("x");
        if let Some(s) = secret {
            req = req.header(SECRET_HEADER, s);
        }
        assert_eq!(req.send().await.unwrap().status(), 403);
    }
    assert_eq!(stub.hits.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn fifty_mib_upload_with_secret_gets_token_once() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    const LEN: usize = 50 * 1024 * 1024;
    let data: Vec<u8> = (0..LEN).map(|i| (i * 13 % 256) as u8).collect();
    let sum = data
        .iter()
        .fold(0u64, |s, b| s.wrapping_mul(31).wrapping_add(*b as u64));
    let resp = client()
        .post(format!("{}{UPLOAD_PATH}?draft=1", hx.base))
        .header(SECRET_HEADER, &hx.secret)
        .header("origin", "tauri://localhost")
        .header("content-type", "image/png")
        .header("x-filename", "shot.png")
        .header("cookie", "a=b")
        .body(data)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    assert_eq!(
        resp.headers()["access-control-allow-origin"],
        "tauri://localhost",
        "upstream's wildcard ACAO is replaced by the app origin"
    );
    let seen = stub.seen.lock().unwrap().clone();
    assert_eq!(seen.path, "/api/v1/channels/general/attachments");
    assert_eq!(seen.query.as_deref(), Some("draft=1"));
    assert_eq!(seen.body_len, LEN);
    assert_eq!(seen.body_sum, sum);
    assert_eq!(
        seen.content_length.as_deref(),
        Some(LEN.to_string().as_str())
    );
    assert_eq!(
        seen.authorization.as_deref(),
        Some("Bearer sharkfin-session")
    );
    assert_eq!(seen.filename.as_deref(), Some("shot.png"));
    assert_eq!(seen.secret, None, "the secret must not leak upstream");
    assert_eq!(seen.cookie, None);
    assert_eq!(stub.hits.load(Ordering::SeqCst), 1);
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
    assert_eq!(resp.headers()["access-control-allow-methods"], "POST");
    assert_eq!(
        resp.headers()["access-control-allow-headers"],
        "content-type, x-workfort-media-secret, x-filename"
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

#[tokio::test]
async fn get_media_proxy_view_reports_port_and_secret() {
    let stub = stub().await;
    let hx = harness(&stub.url).await;
    let v = view(&hx.state);
    assert_eq!(v.port, hx.port);
    assert_eq!(v.secret, hx.secret);
}
