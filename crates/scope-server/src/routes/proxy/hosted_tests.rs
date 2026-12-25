//! Hosted services reach only the caller Pylon lists them for.

use crate::state::AppState;
use axum::{extract::Request, http::HeaderMap, routing::get, Json, Router};
use scope_core::domain::Fort;
use scope_core::infra::proxy::ProxyHandler;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex};

use super::media_tests::serve;

const ALICE: &str = "better-auth.session_token=alice";
const BOB: &str = "better-auth.session_token=bob";

/// A Scope server whose Pylon lists Flow for everyone, and for each user the
/// hosted service of their own project.
async fn setup() -> String {
    let backend = serve(
        Router::new()
            .route(
                "/credentials",
                get(|h: HeaderMap| async move {
                    let seen = |name| h.get(name).map_or("none", |v| v.to_str().unwrap());
                    format!("{}|{}", seen("authorization"), seen("cookie"))
                }),
            )
            .fallback(|req: Request| async move { format!("hosted {}", req.uri().path()) }),
    )
    .await;
    let hosted_url = backend.clone();
    let pylon = serve(Router::new().route(
        "/api/services",
        get(move |h: HeaderMap| async move {
            let auth = h
                .get("authorization")
                .map(|v| v.to_str().unwrap().to_string());
            let mut list = vec![json!({
                "name": "flow", "label": "Flow", "route": "/flow", "ui": true, "connected": true,
                "base_url": hosted_url,
            })];
            if let Some(user) = auth.as_deref().and_then(|a| a.strip_prefix("Bearer jwt-")) {
                list.push(json!({
                    "name": format!("rt_{user}"), "label": "Admin", "route": format!("/rt_{user}"),
                    "ui": true, "connected": true, "base_url": hosted_url,
                    "project_id": format!("prj_{user}"),
                }));
            }
            Json(json!({ "services": list }))
        }),
    ))
    .await;

    let store = scope_core::open_store(":memory:").await.unwrap();
    let fort = Fort {
        name: "acme".into(),
        local: false,
        pylon: Some(pylon),
        services: vec![],
    };
    store.upsert_fort(&fort).await.unwrap();
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    // The background poll runs with the first user's token.
    discovery.fetch_from_pylon(&fort, Some("jwt-alice")).await;
    let mut tokens = crate::tokens::TokenCache::default();
    tokens.insert("acme", ALICE, "jwt-alice");
    tokens.insert("acme", BOB, "jwt-bob");
    let state = Arc::new(AppState {
        store,
        discovery,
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
    serve(crate::build_app(state, "no-spa")).await
}

async fn ask(url: String, cookie: Option<&str>) -> reqwest::Response {
    let mut req = reqwest::Client::new().get(url);
    if let Some(c) = cookie {
        req = req.header("cookie", c);
    }
    req.send().await.unwrap()
}

#[tokio::test]
async fn everyone_gets_their_own_hosted_services() {
    let scope = setup().await;
    let listed = |cookie: Option<&'static str>| {
        let url = format!("{scope}/forts/acme/api/services");
        async move {
            let body: Value = ask(url, cookie).await.json().await.unwrap();
            body["services"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| (s["name"].to_string(), s["project_id"].to_string()))
                .collect::<Vec<_>>()
        }
    };
    let want = |rows: &[(&str, &str)]| {
        rows.iter()
            .map(|(n, p)| {
                (
                    json!(n).to_string(),
                    if p.is_empty() {
                        "null".into()
                    } else {
                        json!(p).to_string()
                    },
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        listed(Some(ALICE)).await,
        want(&[("flow", ""), ("rt_alice", "prj_alice")])
    );
    assert_eq!(
        listed(Some(BOB)).await,
        want(&[("flow", ""), ("rt_bob", "prj_bob")])
    );
    assert_eq!(listed(None).await, want(&[("flow", "")]));
}

#[tokio::test]
async fn the_proxy_finds_a_hosted_service_only_for_its_caller() {
    let scope = setup().await;
    let url = format!("{scope}/forts/acme/api/rt_bob/ui/remoteEntry.js");
    let bob = ask(url.clone(), Some(BOB)).await;
    assert_eq!(bob.status().as_u16(), 200);
    assert_eq!(bob.text().await.unwrap(), "hosted /ui/remoteEntry.js");
    // The same answer as for a service that doesn't exist.
    for cookie in [Some(ALICE), None] {
        let other = ask(url.clone(), cookie).await;
        assert_eq!(other.status().as_u16(), 502);
        assert_eq!(other.text().await.unwrap(), "service not found: rt_bob");
    }
}

#[tokio::test]
async fn a_hosted_service_never_gets_the_session_cookie() {
    let scope = setup().await;
    for service in ["rt_bob", "flow"] {
        let url = format!("{scope}/forts/acme/api/{service}/credentials");
        let seen = ask(url, Some(BOB)).await.text().await.unwrap();
        assert_eq!(seen, "Bearer jwt-bob|none", "{service}");
    }
}
