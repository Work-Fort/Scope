//! `GET /forts/{fort}/api/theme` against a stub Pylon.

use super::fort_theme;
use crate::state::AppState;
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use scope_core::domain::Fort;
use scope_core::infra::proxy::ProxyHandler;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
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

/// A Scope server with one fort, `default`, using `pylon` (if any).
async fn scope(pylon: Option<String>) -> String {
    let store = scope_core::open_store(":memory:").await.unwrap();
    store
        .upsert_fort(&Fort {
            name: "default".into(),
            local: false,
            pylon,
            services: vec![],
        })
        .await
        .unwrap();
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
        discovery: Arc::new(scope_core::infra::discovery::ServiceDiscovery::new()),
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        badges: Default::default(),
        badge_tx: broadcast::channel(4).0,
        proxy: ProxyHandler::new(),
        tokens: Mutex::new(tokens),
        passport_urls: Mutex::new(HashMap::new()),
        metrics: Default::default(),
    });
    let app = Router::new()
        .route("/forts/{fort}/api/theme", get(fort_theme))
        .with_state(state);
    serve(app).await
}

async fn get_theme(scope: &str) -> (StatusCode, String) {
    let resp = reqwest::get(format!("{scope}/forts/default/api/theme"))
        .await
        .unwrap();
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap();
    (status, resp.text().await.unwrap())
}

#[tokio::test]
async fn passes_the_stored_theme_through_with_the_fort_token() {
    let pylon = serve(Router::new().route(
        "/api/theme",
        get(|h: HeaderMap| async move {
            let auth = h
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_string();
            if auth != "Bearer fort-jwt" {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            Json(serde_json::json!({ "theme": "dune" })).into_response()
        }),
    ))
    .await;
    let scope = scope(Some(format!("{pylon}/"))).await;
    let (status, body) = get_theme(&scope).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json, serde_json::json!({ "theme": "dune" }));
}

#[tokio::test]
async fn passes_no_content_through() {
    let pylon =
        serve(Router::new().route("/api/theme", get(|| async { StatusCode::NO_CONTENT }))).await;
    let scope = scope(Some(pylon)).await;
    assert_eq!(get_theme(&scope).await.0, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn passes_not_found_through_for_an_older_pylon() {
    let pylon = serve(Router::new()).await;
    let scope = scope(Some(pylon)).await;
    assert_eq!(get_theme(&scope).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn not_found_for_a_fort_without_pylon() {
    let scope = scope(None).await;
    assert_eq!(get_theme(&scope).await.0, StatusCode::NOT_FOUND);
}
