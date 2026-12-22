//! The tester variant against a stand-in for the public front: Sharkfin at the
//! root, Flow under `/flow` (the front strips the prefix; the stub sees it), no
//! theme and no Hive.

use super::*;
use crate::proxy::{direct_bearer, proxy_request, resolve_direct_target, start_ws_proxy, AppState};
use axum::extract::Request;
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use serde_json::json;
use std::sync::{Arc, Mutex};

const TESTER: &str = include_str!("../../variants/tester.json");

fn tester() -> AppVariant {
    let v: serde_json::Value = serde_json::from_str(TESTER).unwrap();
    let apps: Vec<&str> = v["apps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a.as_str().unwrap())
        .collect();
    AppVariant::parse(v["fort_url"].as_str(), Some(&apps.join(",")))
}

/// `(path, authorization)` of every request the front got.
type Seen = Arc<Mutex<Vec<(String, String)>>>;

async fn front() -> (String, Seen) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Seen::default();
    let (base, log) = (url.clone(), seen.clone());
    let app = Router::new().fallback(any(move |req: Request| {
        let (base, log) = (base.clone(), log.clone());
        async move {
            let path = req.uri().path().to_string();
            let auth = req
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_string();
            log.lock().unwrap().push((path.clone(), auth));
            answer(&base, &path)
        }
    }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, seen)
}

fn answer(base: &str, path: &str) -> Response {
    let service = |name: &str, prefix: &str| {
        json!({
            "name": name, "label": name, "route": format!("/{name}"),
            "base_url": format!("{base}{prefix}"), "ui": true, "connected": true,
            "notification_path": "/notifications/subscribe"
        })
    };
    match path {
        "/api/services" => Json(json!({ "services": [
            service("hive", "/hive"),
            service("sharkfin", ""),
            service("flow", "/flow"),
            service("combine", "/combine"),
        ]}))
        .into_response(),
        "/api/theme" => axum::http::StatusCode::NOT_FOUND.into_response(),
        _ => "ok".into_response(),
    }
}

async fn signed_in(variant: AppVariant) -> (AppState, Seen, tempfile::TempDir) {
    let (url, seen) = front().await;
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    let mut state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
    state.variant = Arc::new(variant);
    let session = serde_json::from_value(json!({
        "fort_name": "default", "server_url": url, "issuer_url": url,
        "client_id": "c", "redirect_uri": "workfort://auth/callback",
        "pylon_url": url, "session_token": "sharkfin-session", "oidc_token": "oidc"
    }))
    .unwrap();
    state.store.upsert_oidc_session(&session).await.unwrap();
    (state, seen, dir)
}

fn names(services: &[TrackedService]) -> Vec<&str> {
    services.iter().map(|s| s.name.as_str()).collect()
}

#[test]
fn the_normal_build_has_no_fort_and_no_allowlist() {
    let normal = AppVariant::parse(None, None);
    assert_eq!(normal, AppVariant::default());
    assert_eq!(normal.fort_url_or("fort.example".into()), "fort.example");
}

#[test]
fn the_tester_build_always_signs_in_to_its_own_fort() {
    assert_eq!(
        tester().fort_url_or("https://other.example".into()),
        "https://fort.kazatronics.com"
    );
}

#[tokio::test]
async fn the_allowlist_hides_every_other_service() {
    let (state, _, _dir) = signed_in(tester()).await;
    let services = crate::auth::refresh_fort_services(&state, "default").await;
    assert_eq!(names(&services), ["sharkfin", "flow"]);
    assert!(resolve_direct_target(&state, "default", "hive")
        .await
        .is_none());

    let (state, _, _dir) = signed_in(AppVariant::default()).await;
    let services = crate::auth::refresh_fort_services(&state, "default").await;
    assert_eq!(names(&services), ["hive", "sharkfin", "flow", "combine"]);
}

#[tokio::test]
async fn the_allowlist_also_applies_to_the_saved_service_list() {
    let (mut state, _, _dir) = signed_in(AppVariant::default()).await;
    crate::auth::refresh_fort_services(&state, "default").await;
    state.variant = Arc::new(tester());
    state.hydrate_discovered_services("default");
    assert_eq!(
        names(&state.get_discovered_services("default")),
        ["sharkfin", "flow"]
    );
}

#[tokio::test]
async fn flow_under_sharkfins_host_gets_its_path_and_the_oidc_token() {
    let (state, seen, _dir) = signed_in(tester()).await;
    crate::auth::refresh_fort_services(&state, "default").await;
    seen.lock().unwrap().clear();

    for path in [
        "/forts/default/api/flow/v1/items",
        "/forts/default/api/flow/ui/remoteEntry.js",
        "/forts/default/api/sharkfin/api/v1/channels",
    ] {
        let resp = proxy_request(&state, "GET", path, None, None, &[])
            .await
            .unwrap();
        assert_eq!(resp.status, 200, "{path}");
    }
    let port = start_ws_proxy(state.clone()).await.unwrap();
    // The stub refuses the upgrade, but has seen the request by then.
    if let Ok((mut ws, _)) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{port}/forts/default/api/flow/notifications/subscribe"
    ))
    .await
    {
        use futures_util::StreamExt;
        while let Some(Ok(_)) = ws.next().await {}
    }

    let flow = |path: &str| (path.to_string(), "Bearer oidc".to_string());
    assert_eq!(
        *seen.lock().unwrap(),
        [
            flow("/flow/v1/items"),
            flow("/flow/ui/remoteEntry.js"),
            (
                "/api/v1/channels".to_string(),
                "Bearer sharkfin-session".to_string()
            ),
            flow("/flow/notifications/subscribe"),
        ]
    );

    let target = resolve_direct_target(&state, "default", "flow")
        .await
        .unwrap();
    assert!(!target.is_sharkfin);
    assert_eq!(
        direct_bearer(&state, "default", &target).as_deref(),
        Some("oidc")
    );
}

#[tokio::test]
async fn a_front_without_a_theme_means_no_theme() {
    let (state, _, _dir) = signed_in(tester()).await;
    let stored = state
        .store
        .get_oidc_session("default")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        crate::fort_theme::fetch(&state, "default", &stored).await.0,
        404
    );
}
