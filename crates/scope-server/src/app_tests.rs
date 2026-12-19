//! The main router's `/v1/health` and the `/metrics` listener, end to end.

use super::{build_app, metrics};
use crate::state::AppState;
use axum::{http::StatusCode, routing::get, Router};
use futures_util::StreamExt;
use scope_core::domain::{Fort, Store};
use scope_core::infra::proxy::ProxyHandler;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

fn state(store: Arc<dyn Store>) -> Arc<AppState> {
    Arc::new(AppState {
        store,
        discovery: Arc::new(scope_core::infra::discovery::ServiceDiscovery::new()),
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        badges: Default::default(),
        badge_tx: broadcast::channel(4).0,
        proxy: ProxyHandler::new(),
        tokens: Mutex::new(HashMap::new()),
        passport_urls: Mutex::new(HashMap::new()),
        metrics: Default::default(),
    })
}

/// A SPA dir whose `index.html` answers every unknown path.
fn spa_dir() -> String {
    let dir = std::env::temp_dir().join(format!(
        "scope-server-spa-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("index.html"), "<!doctype html><title>spa</title>").unwrap();
    dir.to_string_lossy().into_owned()
}

async fn healthy_state() -> Arc<AppState> {
    state(scope_core::open_store(":memory:").await.unwrap())
}

async fn scrape(base: &str) -> (String, String) {
    let resp = reqwest::get(format!("{base}/metrics")).await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let ct = resp.headers()["content-type"].to_str().unwrap().to_string();
    (ct, resp.text().await.unwrap())
}

fn sample(text: &str, name: &str) -> String {
    text.lines()
        .find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(' ')))
        .unwrap_or_else(|| panic!("no sample {name} in\n{text}"))
        .to_string()
}

#[tokio::test]
async fn health_is_ok_with_a_live_store_and_not_the_spa() {
    let base = serve(build_app(healthy_state().await, &spa_dir())).await;
    // The fallback does serve the SPA for other paths.
    let spa = reqwest::get(format!("{base}/some/route")).await.unwrap();
    assert!(spa.text().await.unwrap().contains("<title>spa</title>"));

    let resp = reqwest::get(format!("{base}/v1/health")).await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert!(resp.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("application/json"));
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["status"], "ok");
    assert_eq!(body["version"], metrics::VERSION);
    assert_eq!(body["checks"]["store"]["status"], "ok");
}

#[tokio::test]
async fn health_is_503_when_the_store_fails() {
    let store = scope_core::infra::sqlite::SqliteStore::open(":memory:")
        .await
        .unwrap();
    store.close().await;
    let state = state(Arc::new(store));
    let base = serve(build_app(Arc::clone(&state), &spa_dir())).await;

    let resp = reqwest::get(format!("{base}/v1/health")).await.unwrap();
    assert_eq!(resp.status().as_u16(), 503);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["status"], "unhealthy");
    assert_eq!(body["checks"]["store"]["status"], "unhealthy");

    let (_, text) = scrape(&serve(metrics::metrics_router(state)).await).await;
    assert_eq!(sample(&text, "scope_server_store_up"), "0");
}

#[tokio::test]
async fn health_ignores_upstream_pylon_outages() {
    let store = scope_core::open_store(":memory:").await.unwrap();
    store
        .upsert_fort(&Fort {
            name: "default".into(),
            local: false,
            // Nothing listens here.
            pylon: Some("http://127.0.0.1:1".into()),
            services: vec![],
        })
        .await
        .unwrap();
    let state = state(store);
    let fort = state.store.get_fort("default").await.unwrap();
    state.discovery.fetch_from_pylon(&fort, None).await;

    let base = serve(build_app(Arc::clone(&state), &spa_dir())).await;
    let resp = reqwest::get(format!("{base}/v1/health")).await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);

    let (_, text) = scrape(&serve(metrics::metrics_router(state)).await).await;
    assert_eq!(sample(&text, "scope_server_discovery_errors_total"), "1");
}

#[tokio::test]
async fn metrics_serves_prometheus_text_with_every_family() {
    let state = healthy_state().await;
    let (ct, text) = scrape(&serve(metrics::metrics_router(Arc::clone(&state))).await).await;
    assert_eq!(ct, "text/plain; version=0.0.4; charset=utf-8");
    for family in [
        "scope_server_build_info",
        "scope_server_store_up",
        "scope_server_shell_ws_connections",
        "scope_server_proxy_requests_total",
        "scope_server_discovery_errors_total",
    ] {
        assert!(text.contains(&format!("# TYPE {family} ")), "{family}");
    }
    assert_eq!(sample(&text, "scope_server_store_up"), "1");
    assert_eq!(sample(&text, "scope_server_shell_ws_connections"), "0");
    assert_eq!(sample(&text, "scope_server_discovery_errors_total"), "0");
    // The metrics listener serves nothing else (no health, no SPA, no API).
    let base = serve(metrics::metrics_router(state)).await;
    let other = reqwest::get(format!("{base}/v1/health")).await.unwrap();
    assert_eq!(other.status().as_u16(), 404);
}

#[tokio::test]
async fn proxy_requests_are_counted_by_status_class() {
    let backend = serve(
        Router::new()
            .route("/ok", get(|| async { "ok" }))
            .route("/moved", get(|| async { StatusCode::NOT_MODIFIED }))
            .route("/boom", get(|| async { StatusCode::INTERNAL_SERVER_ERROR })),
    )
    .await;
    let state = healthy_state().await;
    let svcs: Vec<scope_core::domain::TrackedService> = serde_json::from_value(serde_json::json!([
        { "name": "up", "label": "Up", "route": "/up", "base_url": backend, "ui": true, "connected": true },
        { "name": "down", "label": "Down", "route": "/down", "base_url": "http://127.0.0.1:1", "ui": true, "connected": true }
    ]))
    .unwrap();
    state.discovery.set_services(svcs).await;
    let base = serve(build_app(Arc::clone(&state), &spa_dir())).await;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    for (path, want) in [
        ("up/ok", 200),
        ("up/ok", 200),
        ("up/moved", 304),
        ("up/missing", 404),
        ("up/boom", 500),
        ("down/x", 502),
        ("unknown/x", 502),
    ] {
        let resp = client
            .get(format!("{base}/forts/default/api/{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), want, "{path}");
    }
    // Local fort-scoped endpoints are not proxy requests.
    client
        .get(format!("{base}/forts/default/api/services"))
        .send()
        .await
        .unwrap();

    let (_, text) = scrape(&serve(metrics::metrics_router(state)).await).await;
    for (class, n) in [
        ("2xx", "2"),
        ("3xx", "1"),
        ("4xx", "1"),
        ("5xx", "1"),
        ("error", "2"),
    ] {
        assert_eq!(
            sample(
                &text,
                &format!("scope_server_proxy_requests_total{{status_class=\"{class}\"}}")
            ),
            n,
            "{class}"
        );
    }
}

#[tokio::test]
async fn shell_ws_connections_are_tracked() {
    let state = healthy_state().await;
    let base = serve(build_app(Arc::clone(&state), &spa_dir())).await;
    let metrics_base = serve(metrics::metrics_router(Arc::clone(&state))).await;
    let ws_url = format!("{}/ws/shell", base.replacen("http://", "ws://", 1));

    let (mut a, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    let (mut b, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    // The first frame (services_changed) means the handler is running.
    a.next().await.unwrap().unwrap();
    b.next().await.unwrap().unwrap();
    let (_, text) = scrape(&metrics_base).await;
    assert_eq!(sample(&text, "scope_server_shell_ws_connections"), "2");

    a.close(None).await.unwrap();
    drop(a);
    let mut gauge = String::new();
    for _ in 0..50 {
        gauge = sample(
            &scrape(&metrics_base).await.1,
            "scope_server_shell_ws_connections",
        );
        if gauge == "1" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(gauge, "1");
    drop(b);
}
