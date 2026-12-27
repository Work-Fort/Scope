//! `GET /forts/{fort}/api/ceremony-origins` against a stub Pylon.

use super::launch_app_tests::{scope, serve, SESSION_COOKIE};
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Pylon with one origin, whose revision goes up at every reading. 401 without
/// the fort's token.
async fn pylon() -> String {
    let revision = Arc::new(AtomicU64::new(0));
    serve(Router::new().route(
        "/api/services",
        get(move |headers: HeaderMap| async move {
            if headers
                .get("authorization")
                .is_none_or(|v| v != "Bearer fort-jwt")
            {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            let revision = revision.fetch_add(1, Ordering::SeqCst) + 1;
            Json(json!({
                "services": [{ "name": "flow", "base_url": "http://flow.internal" }],
                "ceremony_origins": [{
                    "id": "keys", "origin": "https://keys.fort.example",
                    "rp_id": "keys.fort.example", "revision": revision.to_string()
                }]
            }))
            .into_response()
        }),
    ))
    .await
}

async fn read(scope: &str) -> reqwest::Response {
    reqwest::Client::new()
        .get(format!("{scope}/forts/default/api/ceremony-origins"))
        .header("cookie", SESSION_COOKIE)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn reads_the_registration_again_every_time_and_passes_on_nothing_else() {
    let scope = scope(Some(pylon().await)).await;
    for revision in ["1", "2"] {
        let resp = read(&scope).await;
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers()["cache-control"], "no-store");
        let body: Value = serde_json::from_str(&resp.text().await.unwrap()).unwrap();
        assert_eq!(body["ceremony_origins"][0]["revision"], revision);
        assert_eq!(body["services"], Value::Null);
    }
}

#[tokio::test]
async fn answers_without_a_usable_pylon() {
    assert_eq!(read(&scope(None).await).await.status(), 404);
    let down = scope(Some("http://127.0.0.1:9".into())).await;
    assert_eq!(read(&down).await.status(), 502);
    let signed_out = serve(Router::new().route(
        "/api/services",
        get(|| async { Json(json!({ "passport_url": "https://id.example" })) }),
    ))
    .await;
    assert_eq!(read(&scope(Some(signed_out)).await).await.status(), 502);
}
