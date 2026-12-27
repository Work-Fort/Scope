//! `POST /forts/{fort}/api/apps/launch` against a stub Pylon.

use super::{ceremony_origins, launch_app};
use crate::state::AppState;
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use scope_core::domain::Fort;
use scope_core::infra::proxy::ProxyHandler;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};

/// The session the cached `fort-jwt` belongs to; sent with every request.
pub(super) const SESSION_COOKIE: &str = "better-auth.session_token=fort";

pub(super) async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// A Scope server with one fort, `default`, using `pylon` (if any), and the
/// same Pylon routes as `main.rs`.
pub(super) async fn scope(pylon: Option<String>) -> String {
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
    let mut tokens = crate::tokens::TokenCache::default();
    tokens.insert("default", SESSION_COOKIE, "fort-jwt");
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
        .route("/forts/{fort}/api/apps/launch", post(launch_app))
        .route("/forts/{fort}/api/ceremony-origins", get(ceremony_origins))
        .with_state(state);
    serve(app).await
}

/// Refuses app `gone`; answers other apps with what Pylon saw.
async fn pylon() -> String {
    serve(Router::new().route(
        "/api/apps/launch",
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            if body["app_id"] == "gone" {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({ "code": "build_not_available" })),
                )
                    .into_response();
            }
            let seen = |name: &str| headers.get(name).map(|v| v.to_str().unwrap().to_string());
            Json(json!({
                "launch_url": "https://k7q2m9.apps.example/#ticket",
                "authorization": seen("authorization"),
                "cookie": seen("cookie"),
                "body": body,
            }))
            .into_response()
        }),
    ))
    .await
}

async fn launch(scope: &str, app: &str) -> (u16, String) {
    let resp = reqwest::Client::new()
        .post(format!("{scope}/forts/default/api/apps/launch"))
        .header("cookie", SESSION_COOKIE)
        .json(&json!({ "project_id": "prj", "app_id": app }))
        .send()
        .await
        .unwrap();
    (resp.status().as_u16(), resp.text().await.unwrap())
}

#[tokio::test]
async fn launches_with_the_fort_token_and_keeps_the_fragment() {
    let scope = scope(Some(format!("{}/", pylon().await))).await;
    let (status, body) = launch(&scope, "app").await;
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["launch_url"], "https://k7q2m9.apps.example/#ticket");
    assert_eq!(body["authorization"], "Bearer fort-jwt");
    assert_eq!(body["cookie"], Value::Null);
    assert_eq!(
        body["body"],
        json!({ "project_id": "prj", "app_id": "app" })
    );
}

#[tokio::test]
async fn passes_refusals_through() {
    let scope = scope(Some(pylon().await)).await;
    let (status, body) = launch(&scope, "gone").await;
    assert_eq!(status, 409);
    assert!(body.contains("build_not_available"));
}

#[tokio::test]
async fn answers_without_a_reachable_pylon() {
    assert_eq!(launch(&scope(None).await, "app").await.0, 404);
    let down = scope(Some("http://127.0.0.1:9".into())).await;
    assert_eq!(launch(&down, "app").await.0, 502);
}

#[tokio::test]
async fn refuses_a_launch_that_another_site_asks_for() {
    let scope = scope(Some(pylon().await)).await;
    let ask = |content_type: &'static str, site: Option<&'static str>| {
        let mut req = reqwest::Client::new()
            .post(format!("{scope}/forts/default/api/apps/launch"))
            .header("cookie", SESSION_COOKIE)
            .header("content-type", content_type)
            .body(r#"{"route_id":"rte_1"}"#);
        if let Some(site) = site {
            req = req.header("sec-fetch-site", site);
        }
        async move { req.send().await.unwrap() }
    };
    const JSON: &str = "application/json";
    for site in ["cross-site", "same-site", "none", ""] {
        let resp = ask(JSON, Some(site)).await;
        assert_eq!(resp.status(), 403, "{site:?}");
        assert!(!resp.text().await.unwrap().contains("ticket"));
    }
    // What a form or a simple request can send, from a browser without the header.
    for content_type in ["text/plain", "application/x-www-form-urlencoded", ""] {
        assert_eq!(ask(content_type, None).await.status(), 403);
    }
    // Scope's page, and the desktop app.
    for site in [Some("same-origin"), None] {
        let resp = ask("application/json; charset=utf-8", site).await;
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["body"], json!({ "route_id": "rte_1" }));
    }
}
