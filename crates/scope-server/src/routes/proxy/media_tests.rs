//! End-to-end tests of the `/forts/{fort}/api/{*rest}` proxy against a stub
//! backend that behaves like Sharkfin's signed `/media` and upload routes, and
//! like another fort service (`writersroom`) with nested media and uploads.

#[path = "../../../../scope-core/src/infra/proxy/big_transfer.rs"]
mod big_transfer;

use super::proxy_handler;
use crate::state::AppState;
use axum::{
    body::Body,
    extract::Request,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Router,
};
use big_transfer::{
    big_body, big_response, check_big_body, check_upload, post_then_read, BIG, MAX_IN_FLIGHT,
};
use futures_util::StreamExt;
use scope_core::infra::proxy::{ProxyHandler, StreamTimeouts};
use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};

const MEDIA_LEN: usize = 1_000_000;
const ETAG: &str = "\"sha256-abc\"";
const SIGNED_QUERY: &str = "exp=1765843200&disp=inline&sig=AbC-_d%2Bx%3D%3D~.9";

fn media_bytes() -> Vec<u8> {
    (0..MEDIA_LEN).map(|i| (i % 251) as u8).collect()
}

/// What the stub backend saw on its last media request.
#[derive(Default, Clone, Debug)]
struct Seen {
    query: Option<String>,
    authorization: Option<String>,
    cookie: Option<String>,
}

/// The session the cached `fort-jwt` belongs to; sent with every request.
const SESSION_COOKIE: &str = "better-auth.session_token=fort";

pub(super) async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// Minimal Sharkfin-like `/media/{id}`: Range/206, If-None-Match/304 and the
/// security headers `http.ServeContent` + Sharkfin set.
async fn media_handler(seen: Arc<Mutex<Seen>>, req: Request) -> Response {
    let headers = req.headers();
    *seen.lock().await = Seen {
        query: req.uri().query().map(str::to_string),
        authorization: header(headers, "authorization"),
        cookie: header(headers, "cookie"),
    };
    let common = [
        ("etag", ETAG),
        ("accept-ranges", "bytes"),
        ("content-type", "video/mp4"),
        ("content-disposition", "inline; filename*=UTF-8''clip.mp4"),
        ("cache-control", "private, max-age=600"),
        ("content-security-policy", "default-src 'none'; sandbox"),
        ("x-content-type-options", "nosniff"),
    ];
    let mut b = Response::builder();
    for (k, v) in common {
        b = b.header(k, v);
    }
    if header(headers, "if-none-match").as_deref() == Some(ETAG) {
        return b.status(304).body(Body::empty()).unwrap();
    }
    let data = media_bytes();
    if let Some(range) = header(headers, "range") {
        let spec = range.trim_start_matches("bytes=");
        let (a, z) = spec.split_once('-').unwrap();
        let start: usize = a.parse().unwrap();
        let end: usize = if z.is_empty() {
            MEDIA_LEN - 1
        } else {
            z.parse::<usize>().unwrap().min(MEDIA_LEN - 1)
        };
        let part = data[start..=end].to_vec();
        return b
            .status(206)
            .header("content-range", format!("bytes {start}-{end}/{MEDIA_LEN}"))
            .header("content-length", part.len())
            .body(Body::from(part))
            .unwrap();
    }
    b.status(200)
        .header("content-length", MEDIA_LEN)
        .body(Body::from(data))
        .unwrap()
}

fn header(h: &HeaderMap, name: &str) -> Option<String> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// Uploads: counts the bytes without buffering them.
async fn upload_handler(req: Request) -> impl IntoResponse {
    let query = req.uri().query().unwrap_or_default().to_string();
    let auth = header(req.headers(), "authorization").unwrap_or_default();
    let declared = header(req.headers(), "content-length").unwrap_or_default();
    let mut stream = req.into_body().into_data_stream();
    let mut n = 0;
    while let Some(Ok(chunk)) = stream.next().await {
        n += chunk.len();
    }
    format!("{n} {declared} {query} {auth}")
}

pub(super) async fn proxy_app(backend: &str, proxy: ProxyHandler) -> String {
    let store = scope_core::open_store(":memory:").await.unwrap();
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    let mut svcs: Vec<scope_core::domain::TrackedService> =
        serde_json::from_value(serde_json::json!([
            {
                "name": "sharkfin", "label": "Sharkfin", "route": "/chat",
                "base_url": backend, "ui": true, "connected": true
            },
            {
                "name": "writersroom", "label": "Writers Room", "route": "/writersroom",
                "base_url": backend, "ui": true, "connected": true
            }
        ]))
        .unwrap();
    svcs.iter_mut().for_each(|s| s.from_pylon = true);
    discovery.set_services(svcs).await;
    let mut tokens = crate::tokens::TokenCache::default();
    tokens.insert("default", SESSION_COOKIE, "fort-jwt");
    let state = Arc::new(AppState {
        store,
        discovery,
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        badges: Default::default(),
        badge_tx: broadcast::channel(4).0,
        proxy,
        tokens: Mutex::new(tokens),
        passport_urls: Mutex::new(HashMap::new()),
        metrics: Default::default(),
    });
    let app = Router::new()
        .route("/forts/{fort}/api/{*rest}", any(proxy_handler))
        .with_state(state);
    serve(app).await
}

async fn media_backend() -> (String, Arc<Mutex<Seen>>) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s = seen.clone();
    let app = Router::new()
        .route(
            "/media/{id}",
            get({
                let s = s.clone();
                move |req: Request| media_handler(s.clone(), req)
            }),
        )
        .route(
            "/media/clips/{id}",
            get(move |req: Request| media_handler(s.clone(), req)),
        )
        .route(
            "/api/v1/channels/{channel}/attachments",
            post(upload_handler),
        )
        .route(
            "/v1/takes",
            post(upload_handler)
                .put(upload_handler)
                .patch(upload_handler)
                .layer(axum::extract::DefaultBodyLimit::disable()),
        )
        .route(
            "/api/v1/whoami",
            get(|h: HeaderMap| async move { header(&h, "authorization").unwrap_or_default() }),
        );
    (serve(app).await, seen)
}

pub(super) fn client() -> reqwest::Client {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("cookie", SESSION_COOKIE.parse().unwrap());
    reqwest::Client::builder()
        .no_gzip()
        .default_headers(headers)
        .build()
        .unwrap()
}

#[tokio::test]
async fn range_206_round_trip_with_media_headers() {
    let (backend, seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let url = format!("{proxy}/forts/default/api/sharkfin/media/att_0a1b?{SIGNED_QUERY}");

    let resp = client()
        .get(&url)
        .header("range", "bytes=1000-1999")
        .header("cookie", "better-auth.session_token=secret")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    let h = resp.headers().clone();
    assert_eq!(h["content-range"], format!("bytes 1000-1999/{MEDIA_LEN}"));
    assert_eq!(h["content-length"], "1000");
    assert_eq!(h["accept-ranges"], "bytes");
    assert_eq!(h["etag"], ETAG);
    assert_eq!(h["content-type"], "video/mp4");
    assert_eq!(
        h["content-disposition"],
        "inline; filename*=UTF-8''clip.mp4"
    );
    assert_eq!(h["cache-control"], "private, max-age=600");
    assert_eq!(h["content-security-policy"], "default-src 'none'; sandbox");
    assert_eq!(h["x-content-type-options"], "nosniff");
    let body = resp.bytes().await.unwrap();
    assert_eq!(&body[..], &media_bytes()[1000..2000]);

    // Signed media: byte-identical query, no token, no cookie.
    let s = seen.lock().await.clone();
    assert_eq!(s.query.as_deref(), Some(SIGNED_QUERY));
    assert_eq!(s.authorization, None, "signed /media must not get a token");
    assert_eq!(s.cookie, None, "signed /media must not get cookies");

    // Open-ended range.
    let resp = client()
        .get(&url)
        .header("range", "bytes=999000-")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(
        resp.headers()["content-range"],
        format!("bytes 999000-999999/{MEDIA_LEN}")
    );
    assert_eq!(resp.bytes().await.unwrap().len(), 1000);
}

#[tokio::test]
async fn conditional_304_head_and_full_get() {
    let (backend, _seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let url = format!("{proxy}/forts/default/api/sharkfin/media/att_0a1b?{SIGNED_QUERY}");

    let resp = client()
        .get(&url)
        .header("if-none-match", ETAG)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 304);
    assert_eq!(resp.headers()["etag"], ETAG);

    let resp = client().head(&url).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["content-length"], MEDIA_LEN.to_string());

    let resp = client().get(&url).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["content-length"], MEDIA_LEN.to_string());
    assert_eq!(&resp.bytes().await.unwrap()[..], &media_bytes()[..]);
}

#[tokio::test]
async fn unsigned_requests_still_get_the_fort_token() {
    let (backend, seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;

    let body = client()
        .get(format!("{proxy}/forts/default/api/sharkfin/api/v1/whoami"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(body, "Bearer fort-jwt");

    // /media without a signature is not treated as signed.
    let _ = client()
        .get(format!(
            "{proxy}/forts/default/api/sharkfin/media/att_0a1b?exp=1"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(
        seen.lock().await.authorization.as_deref(),
        Some("Bearer fort-jwt")
    );
}

const UPLOAD: &str = "/forts/default/api/sharkfin/api/v1/channels/dm%3A1/attachments";

#[tokio::test]
async fn upload_keeps_length_query_and_gets_the_token() {
    let (backend, _seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let text = client()
        .post(format!("{proxy}{UPLOAD}?filename=a%20b.png&width=3"))
        .body(vec![1; 5000])
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(text, "5000 5000 filename=a%20b.png&width=3 Bearer fort-jwt");
}

#[tokio::test(flavor = "multi_thread")]
async fn upload_of_500_mib_streams_with_bounded_memory() {
    let sent = Arc::new(AtomicU64::new(0));
    let s = sent.clone();
    let app = Router::new().route(
        "/api/v1/channels/{channel}/attachments",
        post(move |req: Request| check_upload(req, s.clone())),
    );
    let proxy = proxy_app(&serve(app).await, Default::default()).await;
    let resp = client()
        .post(format!("{proxy}{UPLOAD}"))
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
    let app = Router::new().route("/media/{id}", get(move || async move { big_response(s) }));
    let proxy = proxy_app(&serve(app).await, Default::default()).await;
    let resp = client()
        .get(format!(
            "{proxy}/forts/default/api/sharkfin/media/att_1?{SIGNED_QUERY}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.headers()["content-length"], BIG.to_string());
    let (len, in_flight) = check_big_body(resp.bytes_stream(), &sent).await;
    assert_eq!(len, BIG);
    assert!(in_flight < MAX_IN_FLIGHT, "{in_flight} bytes in flight");
}

/// Sharkfin refuses at once and closes; the browser is still sending.
#[tokio::test(flavor = "multi_thread")]
async fn early_413_reaches_a_client_that_is_still_sending() {
    let app = Router::new().route(
        "/api/v1/channels/{channel}/attachments",
        post(|| async { (StatusCode::PAYLOAD_TOO_LARGE, "file too large END") }),
    );
    let proxy = proxy_app(&serve(app).await, Default::default()).await;
    let addr = proxy.trim_start_matches("http://");
    for _ in 0..10 {
        let resp = post_then_read(addr, UPLOAD, "", 64 * 1024 * 1024).await;
        assert!(resp.starts_with("HTTP/1.1 413"), "{resp}");
        assert!(resp.ends_with("file too large END"), "{resp}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn other_routes_keep_the_body_cap() {
    let app = Router::new().route(
        "/api/v1/import",
        post(|b: axum::body::Bytes| async move { b.len().to_string() })
            .layer(axum::extract::DefaultBodyLimit::disable()),
    );
    let proxy = proxy_app(&serve(app).await, Default::default()).await;
    let path = "/forts/default/api/sharkfin/api/v1/import";
    let ok = client()
        .post(format!("{proxy}{path}"))
        .header("content-type", "application/json")
        .body(vec![0; super::MAX_BODY_LEN])
        .send()
        .await
        .unwrap();
    assert_eq!(ok.text().await.unwrap(), super::MAX_BODY_LEN.to_string());
    // A JSON body without a declared length is buffered and refused past the
    // cap, and the client that is still sending sees why.
    let chunks =
        futures_util::stream::iter(0..12).map(|_| Ok::<_, std::io::Error>(vec![0u8; 1024 * 1024]));
    let resp = client()
        .post(format!("{proxy}{path}"))
        .header("content-type", "application/json")
        .body(reqwest::Body::wrap_stream(chunks))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 413);
}

const WR_MEDIA: &str = "/forts/default/api/writersroom/media/clips/clip_1";
const WR_UPLOAD: &str = "/forts/default/api/writersroom/v1/takes";

#[tokio::test]
async fn other_service_signed_media_range_206_without_credentials() {
    let (backend, seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let url = format!("{proxy}{WR_MEDIA}?{SIGNED_QUERY}");
    let resp = client()
        .get(&url)
        .header("range", "bytes=0-99")
        .header("cookie", "better-auth.session_token=secret")
        .header("authorization", "Bearer page")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(
        resp.headers()["content-range"],
        format!("bytes 0-99/{MEDIA_LEN}")
    );
    assert_eq!(&resp.bytes().await.unwrap()[..], &media_bytes()[..100]);
    let s = seen.lock().await.clone();
    assert_eq!(s.query.as_deref(), Some(SIGNED_QUERY));
    assert_eq!(s.authorization, None, "signed /media must not get a token");
    assert_eq!(s.cookie, None, "signed /media must not get cookies");

    let resp = client()
        .head(&url)
        .header("range", "bytes=10-19")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(
        resp.headers()["content-range"],
        format!("bytes 10-19/{MEDIA_LEN}")
    );
    assert_eq!(seen.lock().await.authorization, None);

    // Unsigned: a normal API request that gets the fort token.
    let _ = client()
        .get(format!("{proxy}{WR_MEDIA}"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        seen.lock().await.authorization.as_deref(),
        Some("Bearer fort-jwt")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn other_service_multipart_uploads_over_the_cap_are_streamed() {
    let (backend, _seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let len = super::MAX_BODY_LEN + 1024 * 1024;
    for method in [reqwest::Method::POST, reqwest::Method::PUT] {
        let text = client()
            .request(method.clone(), format!("{proxy}{WR_UPLOAD}?kind=take"))
            .header("content-type", "multipart/form-data; boundary=x")
            .body(vec![1u8; len])
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(
            text,
            format!("{len} {len} kind=take Bearer fort-jwt"),
            "{method}"
        );
    }
    // Chunked (no declared length) multipart is streamed too.
    let chunks =
        futures_util::stream::iter(0..12).map(|_| Ok::<_, std::io::Error>(vec![0u8; 1024 * 1024]));
    let text = client()
        .patch(format!("{proxy}{WR_UPLOAD}"))
        .header("content-type", "audio/ogg")
        .body(reqwest::Body::wrap_stream(chunks))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        text.starts_with(&format!("{} ", 12 * 1024 * 1024)),
        "{text}"
    );
    // Declared length over the cap streams whatever the type.
    let text = client()
        .post(format!("{proxy}{WR_UPLOAD}"))
        .header("content-type", "application/json")
        .body(vec![b' '; len])
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(text.starts_with(&format!("{len} {len} ")), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn other_service_early_413_reaches_a_client_that_is_still_sending() {
    let app = Router::new().route(
        "/v1/takes",
        post(|| async { (StatusCode::PAYLOAD_TOO_LARGE, "file too large END") }),
    );
    let proxy = proxy_app(&serve(app).await, Default::default()).await;
    let addr = proxy.trim_start_matches("http://");
    let headers = "Content-Type: multipart/form-data; boundary=x\r\n";
    for _ in 0..5 {
        let resp = post_then_read(addr, WR_UPLOAD, headers, 64 * 1024 * 1024).await;
        assert!(resp.starts_with("HTTP/1.1 413"), "{resp}");
        assert!(resp.ends_with("file too large END"), "{resp}");
    }
}

fn short_limits() -> ProxyHandler {
    ProxyHandler::with_stream_timeouts(StreamTimeouts {
        connect: Duration::from_secs(2),
        idle: Duration::from_millis(500),
        response: Duration::from_secs(2),
        upload_response: Duration::from_secs(2),
    })
}

#[tokio::test]
async fn slow_upload_survives_and_stalled_upload_fails() {
    let (backend, _seen) = media_backend().await;
    let proxy = proxy_app(&backend, short_limits()).await;
    let steady = futures_util::stream::iter(0..20).then(|_| async {
        tokio::time::sleep(Duration::from_millis(125)).await;
        Ok::<_, std::io::Error>(vec![0u8; 100])
    });
    let started = Instant::now();
    let resp = client()
        .post(format!("{proxy}{UPLOAD}"))
        .body(reqwest::Body::wrap_stream(steady))
        .send()
        .await
        .unwrap();
    assert!(started.elapsed() > Duration::from_secs(2));
    assert_eq!(resp.status(), 200);
    assert!(resp.text().await.unwrap().starts_with("2000 "));

    let stalled = futures_util::stream::iter([Ok::<_, std::io::Error>(vec![0u8; 100])])
        .chain(futures_util::stream::pending());
    let started = Instant::now();
    let resp = client()
        .post(format!("{proxy}{UPLOAD}"))
        .body(reqwest::Body::wrap_stream(stalled))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 504);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn stream_longer_than_30s_survives() {
    // Default handler: the old 30s total timeout would cut this off.
    let app = Router::new().route(
        "/slow",
        get(|| async {
            let stream = futures_util::stream::iter(0..33u32).then(|i| async move {
                if i > 0 {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'x'; 1024]))
            });
            Body::from_stream(stream)
        }),
    );
    let backend = serve(app).await;
    let proxy = proxy_app(&backend, Default::default()).await;
    let started = Instant::now();
    let resp = client()
        .get(format!("{proxy}/forts/default/api/sharkfin/slow"))
        .send()
        .await
        .unwrap();
    let body = resp.bytes().await.unwrap();
    assert!(started.elapsed() > Duration::from_secs(30));
    assert_eq!(body.len(), 33 * 1024);
}

#[tokio::test]
async fn stalled_stream_hits_idle_timeout() {
    let app = Router::new().route(
        "/stall",
        get(|| async {
            let stream = futures_util::stream::iter(0..2u32).then(|i| async move {
                if i == 1 {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'x'; 1024]))
            });
            Body::from_stream(stream)
        }),
    );
    let backend = serve(app).await;
    let proxy = proxy_app(&backend, short_limits()).await;
    let started = Instant::now();
    let resp = client()
        .get(format!("{proxy}/forts/default/api/sharkfin/stall"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.bytes().await.is_err(), "stalled body must be cut off");
    assert!(started.elapsed() < Duration::from_secs(4));
}
