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

/// Every `Authorization` and `Cookie` a backend received, as `auth|cookie`.
fn credentials(h: &HeaderMap) -> String {
    let all = |name| {
        let values: Vec<_> = h.get_all(name).iter().collect();
        let values: Vec<_> = values.iter().map(|v| v.to_str().unwrap()).collect();
        if values.is_empty() {
            "none".to_string()
        } else {
            values.join(",")
        }
    };
    format!("{}|{}", all("authorization"), all("cookie"))
}

/// A Scope server for a mock Passport (`jwt-<session>` per cookie) and a
/// service that answers with the `Authorization` it got. Both answer
/// `/credentials` with [`credentials`]. Also returns the number of token
/// exchanges.
async fn setup() -> (String, Arc<AtomicUsize>) {
    let (scope, exchanges, _) = setup_state().await;
    (scope, exchanges)
}

/// [`setup`], and the server's state.
pub(super) async fn setup_state() -> (String, Arc<AtomicUsize>, Arc<AppState>) {
    let exchanges = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&exchanges);
    let echo_credentials = any(|h: HeaderMap| async move { credentials(&h) });
    let passport = serve(
        Router::new()
            .route("/credentials", echo_credentials.clone())
            .route(
                "/v1/token",
                get(move |h: HeaderMap| async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    match h
                        .get("cookie")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|c| c.strip_prefix("better-auth.session_token="))
                    {
                        Some(user) if user != "invalid" => {
                            Json(serde_json::json!({ "token": format!("jwt-{user}") }))
                                .into_response()
                        }
                        _ => StatusCode::UNAUTHORIZED.into_response(),
                    }
                }),
            ),
    )
    .await;
    let echo = serve(
        Router::new()
            .route("/credentials", echo_credentials.clone())
            .route("/media/{id}", echo_credentials)
            .route(
                "/ws-credentials",
                any(
                    |h: HeaderMap, ws: axum::extract::ws::WebSocketUpgrade| async move {
                        ws.on_upgrade(move |mut s| async move {
                            let _ = s.send(credentials(&h).into()).await;
                        })
                    },
                ),
            )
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
    let mut services: Vec<scope_core::domain::TrackedService> =
        serde_json::from_value(serde_json::json!([
            { "name": "echo", "label": "Echo", "route": "/echo", "base_url": echo, "ui": true, "connected": true }
        ]))
        .unwrap();
    services.iter_mut().for_each(|s| s.from_pylon = true);
    discovery.set_services(services).await;
    let state = Arc::new(AppState {
        store: scope_core::open_store(":memory:").await.unwrap(),
        discovery,
        services_tx: broadcast::channel(4).0,
        users: Default::default(),
        proxy: ProxyHandler::new(),
        tokens: Default::default(),
        passport_urls: Mutex::new(HashMap::from([("default".to_string(), passport)])),
        sign_in: crate::routes::proxy::sign_in_client(),
        public_origin: None,
        metrics: Default::default(),
    });
    let app = Router::new()
        .route("/forts/{fort}/api/{*rest}", any(proxy_handler))
        .route("/forts/{fort}/ws/{*rest}", get(ws_proxy_handler))
        .with_state(Arc::clone(&state));
    (serve(app).await, exchanges, state)
}

async fn whoami(scope: &str, cookie: Option<&str>) -> String {
    let mut req = reqwest::Client::new().get(format!("{scope}/forts/default/api/echo/whoami"));
    if let Some(c) = cookie {
        req = req.header("cookie", c);
    }
    req.send().await.unwrap().text().await.unwrap()
}

async fn ws_whoami(scope: &str, route: &str, cookie: Option<&str>) -> String {
    let headers: Vec<_> = cookie.map(|c| ("cookie", c)).into_iter().collect();
    ws_first_message(scope, &format!("{route}/echo/ws"), &headers).await
}

async fn ws_first_message(scope: &str, path: &str, headers: &[(&'static str, &str)]) -> String {
    let url = scope.replacen("http", "ws", 1);
    let mut req = format!("{url}/forts/default/{path}")
        .into_client_request()
        .unwrap();
    req.headers_mut().insert("origin", scope.parse().unwrap());
    for (k, v) in headers {
        req.headers_mut().insert(*k, v.parse().unwrap());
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

/// What a browser (or a hostile page) might send along.
const COOKIES: &str =
    "theme=dark; better-auth.session_token=alice; better-auth.session_data=origin";
const CLIENT_AUTH: &str = "Bearer from-client";

/// Asks for `path` with [`COOKIES`] and [`CLIENT_AUTH`]; Alice's token is
/// cached first, for exactly this cookie header.
async fn ask(scope: &str, method: reqwest::Method, path: &str, content_type: &str) -> String {
    reqwest::Client::new()
        .request(method, format!("{scope}/forts/default/api/{path}"))
        .header("cookie", COOKIES)
        .header("authorization", CLIENT_AUTH)
        .header("content-type", content_type)
        .body("{}")
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
}

/// A Scope server that has a token cached for [`COOKIES`].
async fn setup_with_credentials() -> String {
    let (scope, _, state) = setup_state().await;
    let mut tokens = state.tokens.lock().await;
    tokens.insert("default", COOKIES, "jwt-alice");
    drop(tokens);
    scope
}

#[tokio::test]
async fn only_the_sign_in_service_gets_the_session_cookie() {
    let scope = setup_with_credentials().await;
    let (get, post) = (reqwest::Method::GET, reqwest::Method::POST);
    // Buffered, and a streaming upload.
    for (method, content_type) in [
        (get, "application/json"),
        (post.clone(), "application/json"),
        (post, "application/octet-stream"),
    ] {
        let seen = ask(&scope, method.clone(), "auth/credentials", content_type).await;
        let (_, cookie) = seen.split_once('|').unwrap();
        assert_eq!(cookie, ALICE, "{method} {content_type}");
        assert_eq!(
            ask(&scope, method.clone(), "echo/credentials", content_type).await,
            "Bearer jwt-alice|none",
            "{method} {content_type}"
        );
    }
}

#[tokio::test]
async fn signed_media_gets_no_credentials() {
    let scope = setup_with_credentials().await;
    let path = "echo/media/att_1?exp=1&sig=abc";
    let seen = ask(&scope, reqwest::Method::GET, path, "text/plain").await;
    assert_eq!(seen, "none|none");
}

#[tokio::test]
async fn websockets_get_no_client_credentials() {
    let scope = setup_with_credentials().await;
    let headers = [("cookie", COOKIES), ("authorization", CLIENT_AUTH)];
    for route in ["api", "ws"] {
        let path = format!("{route}/echo/ws-credentials");
        assert_eq!(
            ws_first_message(&scope, &path, &headers).await,
            "Bearer jwt-alice|none"
        );
    }
}
