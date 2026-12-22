//! Every request gets the token of its own session, never another user's.

use super::{proxy_handler, ws_proxy_handler};
use crate::state::AppState;
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{any, get},
    Json, Router,
};
use scope_core::infra::proxy::ProxyHandler;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const ALICE: &str = "better-auth.session_token=alice";
const BOB: &str = "better-auth.session_token=bob";

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

fn authorization(h: &HeaderMap) -> String {
    h.get("authorization")
        .map(|v| v.to_str().unwrap().to_string())
        .unwrap_or_else(|| "none".into())
}

/// A Scope server for a mock Passport (`jwt-<session>` per cookie) and a
/// service that answers with the `Authorization` it got. Also returns the
/// number of token exchanges.
async fn setup() -> (String, Arc<AtomicUsize>) {
    let exchanges = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&exchanges);
    let passport = serve(Router::new().route(
        "/v1/token",
        get(move |h: HeaderMap| async move {
            count.fetch_add(1, Ordering::SeqCst);
            match h
                .get("cookie")
                .and_then(|v| v.to_str().ok())
                .and_then(|c| c.strip_prefix("better-auth.session_token="))
            {
                Some(user) if user != "invalid" => {
                    Json(serde_json::json!({ "token": format!("jwt-{user}") })).into_response()
                }
                _ => StatusCode::UNAUTHORIZED.into_response(),
            }
        }),
    ))
    .await;
    let echo = serve(
        Router::new()
            .route(
                "/whoami",
                get(|h: HeaderMap| async move { authorization(&h) }),
            )
            .route(
                "/ws",
                any(
                    |h: HeaderMap, ws: axum::extract::ws::WebSocketUpgrade| async move {
                        ws.on_upgrade(move |mut s| async move {
                            let _ = s.send(authorization(&h).into()).await;
                        })
                    },
                ),
            ),
    )
    .await;

    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    let services: Vec<scope_core::domain::TrackedService> =
        serde_json::from_value(serde_json::json!([
            { "name": "auth", "label": "Auth", "route": "/auth", "base_url": passport, "ui": false, "connected": true },
            { "name": "echo", "label": "Echo", "route": "/echo", "base_url": echo, "ui": true, "connected": true }
        ]))
        .unwrap();
    discovery.set_services(services).await;
    let state = Arc::new(AppState {
        store: scope_core::open_store(":memory:").await.unwrap(),
        discovery,
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        badges: Default::default(),
        badge_tx: broadcast::channel(4).0,
        proxy: ProxyHandler::new(),
        tokens: Default::default(),
        passport_urls: Mutex::new(HashMap::new()),
        metrics: Default::default(),
    });
    let app = Router::new()
        .route("/forts/{fort}/api/{*rest}", any(proxy_handler))
        .route("/forts/{fort}/ws/{*rest}", get(ws_proxy_handler))
        .with_state(state);
    (serve(app).await, exchanges)
}

async fn whoami(scope: &str, cookie: Option<&str>) -> String {
    let mut req = reqwest::Client::new().get(format!("{scope}/forts/default/api/echo/whoami"));
    if let Some(c) = cookie {
        req = req.header("cookie", c);
    }
    req.send().await.unwrap().text().await.unwrap()
}

async fn ws_whoami(scope: &str, route: &str, cookie: Option<&str>) -> String {
    let url = scope.replacen("http", "ws", 1);
    let mut req = format!("{url}/forts/default/{route}/echo/ws")
        .into_client_request()
        .unwrap();
    if let Some(c) = cookie {
        req.headers_mut().insert("cookie", c.parse().unwrap());
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    match futures_util::StreamExt::next(&mut ws).await {
        Some(Ok(Message::Text(t))) => t.to_string(),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn two_sessions_on_one_fort_get_their_own_tokens() {
    let (scope, _) = setup().await;
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
    assert_eq!(whoami(&scope, Some(BOB)).await, "Bearer jwt-bob");
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
}

#[tokio::test]
async fn no_or_invalid_session_gets_no_token_while_one_is_cached() {
    let (scope, _) = setup().await;
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
    assert_eq!(whoami(&scope, None).await, "none");
    let invalid = "better-auth.session_token=invalid";
    assert_eq!(whoami(&scope, Some(invalid)).await, "none");
}

#[tokio::test]
async fn the_same_session_reuses_its_cached_token() {
    let (scope, exchanges) = setup().await;
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
    assert_eq!(exchanges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn websockets_get_their_own_sessions_token() {
    let (scope, _) = setup().await;
    assert_eq!(whoami(&scope, Some(ALICE)).await, "Bearer jwt-alice");
    for route in ["api", "ws"] {
        assert_eq!(ws_whoami(&scope, route, Some(BOB)).await, "Bearer jwt-bob");
        assert_eq!(ws_whoami(&scope, route, None).await, "none");
    }
}
