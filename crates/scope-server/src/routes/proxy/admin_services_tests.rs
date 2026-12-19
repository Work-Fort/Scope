//! `/forts/{fort}/api/admin/services...` against a stub Pylon.

use super::admin_services;
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, RawQuery},
    http::{HeaderMap, Method, StatusCode},
    response::IntoResponse,
    routing::{any, get, post},
    Json, Router,
};
use scope_core::domain::Fort;
use scope_core::infra::proxy::ProxyHandler;
use serde_json::{json, Value};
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

/// A Scope server with one fort, `default`, using `pylon` (if any), and the
/// same admin routes as `main.rs`.
async fn scope(pylon: Option<String>) -> String {
    scope_with_token(pylon, "fort-jwt").await
}

async fn scope_with_token(pylon: Option<String>, jwt: &str) -> String {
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
            jwt: jwt.into(),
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
        .route("/forts/{fort}/api/admin/services", any(admin_services))
        .route(
            "/forts/{fort}/api/admin/services/{*rest}",
            any(admin_services),
        )
        .with_state(state);
    serve(app).await
}

/// Echoes what Pylon saw: method, path, query, bearer and body. Answers 403
/// to any token but `fort-jwt`.
async fn echo(
    method: Method,
    path: String,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Bytes,
) -> axum::response::Response {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if auth != "Bearer fort-jwt" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "operator role required" })),
        )
            .into_response();
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let status = match method {
        Method::POST if path == "/api/admin/services" => StatusCode::CREATED,
        Method::DELETE => return StatusCode::NO_CONTENT.into_response(),
        _ => StatusCode::OK,
    };
    (
        status,
        Json(json!({
            "method": method.as_str(),
            "path": path,
            "query": query,
            "content_type": headers.get("content-type").and_then(|v| v.to_str().ok()),
            "body": body,
        })),
    )
        .into_response()
}

async fn pylon() -> String {
    serve(
        Router::new()
            .route(
                "/api/admin/services",
                get(|m, q, h, b| echo(m, "/api/admin/services".into(), q, h, b))
                    .post(|m, q, h, b| echo(m, "/api/admin/services".into(), q, h, b)),
            )
            .route(
                "/api/admin/services/probe",
                post(|m, q, h, b| echo(m, "/api/admin/services/probe".into(), q, h, b)),
            )
            .route(
                "/api/admin/services/{name}",
                any(|Path(name): Path<String>, m, q, h, b| async move {
                    if name == "missing" {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    if name == "taken" {
                        return (StatusCode::CONFLICT, Json(json!({"error": "exists"})))
                            .into_response();
                    }
                    echo(m, format!("/api/admin/services/{name}"), q, h, b).await
                }),
            ),
    )
    .await
}

async fn call(method: reqwest::Method, url: String, body: Option<Value>) -> (StatusCode, Value) {
    let mut req = reqwest::Client::new().request(method, url);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap();
    let text = resp.text().await.unwrap();
    (
        status,
        serde_json::from_str(&text).unwrap_or(Value::String(text)),
    )
}

#[tokio::test]
async fn lists_services_with_the_fort_token() {
    let scope = scope(Some(format!("{}/", pylon().await))).await;
    let (status, body) = call(
        reqwest::Method::GET,
        format!("{scope}/forts/default/api/admin/services"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["method"], "GET");
    assert_eq!(body["path"], "/api/admin/services");
}

#[tokio::test]
async fn registers_with_wait_and_body() {
    let scope = scope(Some(pylon().await)).await;
    let (status, body) = call(
        reqwest::Method::POST,
        format!("{scope}/forts/default/api/admin/services?wait=true"),
        Some(json!({ "name": "my-app", "url": "http://my-app:8080" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body["query"], "wait=true");
    assert_eq!(body["content_type"], "application/json");
    assert_eq!(body["body"]["name"], "my-app");
}

#[tokio::test]
async fn probes() {
    let scope = scope(Some(pylon().await)).await;
    let (status, body) = call(
        reqwest::Method::POST,
        format!("{scope}/forts/default/api/admin/services/probe"),
        Some(json!({ "url": "http://my-app:8080" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["path"], "/api/admin/services/probe");
    assert_eq!(body["body"]["url"], "http://my-app:8080");
}

#[tokio::test]
async fn gets_updates_and_deletes_by_name() {
    let scope = scope(Some(pylon().await)).await;
    let url = format!("{scope}/forts/default/api/admin/services/svc_0a1b");
    let (status, body) = call(reqwest::Method::GET, url.clone(), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["path"], "/api/admin/services/svc_0a1b");

    let (status, body) = call(
        reqwest::Method::PUT,
        format!("{url}?wait=true"),
        Some(json!({ "label": "My App" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["method"], "PUT");
    assert_eq!(body["query"], "wait=true");
    assert_eq!(body["body"]["label"], "My App");

    let (status, _) = call(reqwest::Method::DELETE, url, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn passes_pylon_errors_through() {
    let scope = scope(Some(pylon().await)).await;
    let base = format!("{scope}/forts/default/api/admin/services");
    let (status, _) = call(reqwest::Method::GET, format!("{base}/missing"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = call(
        reqwest::Method::PUT,
        format!("{base}/taken"),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "exists");
}

#[tokio::test]
async fn passes_forbidden_through_for_a_non_operator() {
    let scope = scope_with_token(Some(pylon().await), "member-jwt").await;
    let (status, body) = call(
        reqwest::Method::GET,
        format!("{scope}/forts/default/api/admin/services"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "operator role required");
}

#[tokio::test]
async fn refuses_invalid_names_and_methods() {
    let scope = scope(Some(pylon().await)).await;
    let base = format!("{scope}/forts/default/api/admin/services");
    // (`%2e%2e` is resolved by the client URL parser before it is sent.)
    for name in ["a%2Fb", "a.b", "_x", "-x", "..%2Ftheme", "%2e%2e%2Ftheme"] {
        let (status, _) = call(reqwest::Method::GET, format!("{base}/{name}"), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}");
    }
    let (status, _) = call(reqwest::Method::GET, format!("{base}/a/b"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(reqwest::Method::DELETE, base.clone(), None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    let (status, _) = call(reqwest::Method::GET, format!("{base}/probe"), None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn not_found_for_a_fort_without_pylon() {
    let scope = scope(None).await;
    let (status, _) = call(
        reqwest::Method::GET,
        format!("{scope}/forts/default/api/admin/services"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
