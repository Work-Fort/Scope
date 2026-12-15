//! End-to-end tests of the `/forts/{fort}/api/{*rest}` proxy against a stub
//! backend that behaves like Sharkfin's signed `/media` and upload routes.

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
use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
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

async fn serve(app: Router) -> String {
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

/// Uploads: counts bytes and a running checksum without buffering.
async fn upload_handler(req: Request) -> impl IntoResponse {
    let auth = header(req.headers(), "authorization").unwrap_or_default();
    let filename = header(req.headers(), "x-filename").unwrap_or_default();
    let declared = header(req.headers(), "content-length").unwrap_or_default();
    let mut stream = req.into_body().into_data_stream();
    let (mut n, mut sum) = (0u64, 0u64);
    while let Some(chunk) = stream.next().await {
        for b in chunk.unwrap() {
            sum = sum.wrapping_mul(31).wrapping_add(b as u64);
            n += 1;
        }
    }
    format!("{n} {sum} {auth} {filename} {declared}")
}

async fn proxy_app(backend: &str, proxy: scope_core::infra::proxy::ProxyHandler) -> String {
    let store = scope_core::open_store(":memory:").await.unwrap();
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    let svc: scope_core::domain::TrackedService = serde_json::from_value(serde_json::json!({
        "name": "sharkfin", "label": "Sharkfin", "route": "/chat",
        "base_url": backend, "ui": true, "connected": true
    }))
    .unwrap();
    discovery.set_services(vec![svc]).await;
    let mut tokens = HashMap::new();
    tokens.insert(
        "default".to_string(),
        scope_core::domain::session::FortTokens {
            jwt: "fort-jwt".into(),
            refresh_token: String::new(),
            expiry: Instant::now() + Duration::from_secs(3600),
            auth_url: String::new(),
        },
    );
    let state = Arc::new(AppState {
        store,
        discovery,
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        proxy,
        tokens: Mutex::new(tokens),
        passport_urls: Mutex::new(HashMap::new()),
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
            get(move |req: Request| media_handler(s.clone(), req)),
        )
        .route(
            "/api/v1/channels/{channel}/attachments",
            post(upload_handler),
        )
        .route(
            "/api/v1/whoami",
            get(|h: HeaderMap| async move { header(&h, "authorization").unwrap_or_default() }),
        );
    (serve(app).await, seen)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_gzip().build().unwrap()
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

#[tokio::test]
async fn fifty_mib_upload_streams_through() {
    let (backend, _seen) = media_backend().await;
    let proxy = proxy_app(&backend, Default::default()).await;
    const LEN: usize = 50 * 1024 * 1024;
    let data: Vec<u8> = (0..LEN).map(|i| (i * 7 % 256) as u8).collect();
    let expected_sum = data
        .iter()
        .fold(0u64, |s, b| s.wrapping_mul(31).wrapping_add(*b as u64));

    let resp = client()
        .post(format!(
            "{proxy}/forts/default/api/sharkfin/api/v1/channels/general/attachments"
        ))
        .header("content-type", "application/octet-stream")
        .header("x-filename", "big.bin")
        .body(data)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let text = resp.text().await.unwrap();
    assert_eq!(
        text,
        format!("{LEN} {expected_sum} Bearer fort-jwt big.bin {LEN}")
    );
}

#[tokio::test]
async fn large_response_streams_with_bounded_in_flight_data() {
    const CHUNK: usize = 1024 * 1024;
    const CHUNKS: u64 = 256; // 256 MiB
    let produced = Arc::new(AtomicU64::new(0));
    let p = produced.clone();
    let app = Router::new().route(
        "/big",
        get(move || {
            let p = p.clone();
            async move {
                let stream = futures_util::stream::iter(0..CHUNKS).map(move |_| {
                    p.fetch_add(CHUNK as u64, Ordering::SeqCst);
                    Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![7u8; CHUNK]))
                });
                Response::builder()
                    .header("content-length", CHUNK as u64 * CHUNKS)
                    .body(Body::from_stream(stream))
                    .unwrap()
            }
        }),
    );
    let backend = serve(app).await;
    let proxy = proxy_app(&backend, Default::default()).await;

    let resp = client()
        .get(format!("{proxy}/forts/default/api/sharkfin/big"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(
        resp.headers()["content-length"],
        (CHUNK as u64 * CHUNKS).to_string()
    );
    let mut stream = resp.bytes_stream();
    let (mut received, mut max_in_flight, mut n) = (0u64, 0u64, 0u64);
    while let Some(chunk) = stream.next().await {
        received += chunk.unwrap().len() as u64;
        let in_flight = produced.load(Ordering::SeqCst).saturating_sub(received);
        max_in_flight = max_in_flight.max(in_flight);
        n += 1;
        if n % 64 == 0 {
            // A slow reader: the proxy must apply backpressure, not buffer.
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    assert_eq!(received, CHUNK as u64 * CHUNKS);
    // Data produced by the backend but not yet received by the client is
    // all that can sit in the proxy (plus kernel socket buffers). A buffering
    // proxy would hold the full 256 MiB.
    assert!(
        max_in_flight < 48 * 1024 * 1024,
        "proxy held {max_in_flight} bytes in flight"
    );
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
    let handler = scope_core::infra::proxy::ProxyHandler::with_stream_timeouts(
        Duration::from_secs(2),
        Duration::from_millis(500),
    );
    let proxy = proxy_app(&backend, handler).await;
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
