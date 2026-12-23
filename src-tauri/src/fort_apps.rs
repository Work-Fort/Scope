//! `POST /forts/{fort}/api/apps/launch` for a fort reached directly (OIDC
//! session): asks the fort's Pylon to open an app (`workfort.pylon.v1`
//! `CreateAppLaunchRequest`).
//!
//! `scope-server` serves this route on the web path
//! (`routes::proxy::launch_app`); without it, the app calls Pylon itself with
//! the fort's OIDC token, refreshed once on a 401. Status and JSON body pass
//! through unchanged. The answer carries a single-use ticket: never log it.

use std::time::Duration;

use scope_core::domain::StoredOidcSession;

use crate::fort_admin::send;
use crate::fort_theme::pylon_base;
use crate::proxy::AppState;

/// How long the fort's Pylon may take to answer.
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(20);

/// Answers a launch request: `(status, content type, body)`.
pub async fn launch(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
    body: Option<&[u8]>,
) -> (u16, String, String) {
    let Some(base) = pylon_base(stored) else {
        return text(404, "fort has no pylon");
    };
    let token = stored
        .oidc_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let call = |token: Option<String>| {
        send(
            state,
            "POST",
            format!("{base}/api/apps/launch"),
            token,
            body.map(<[u8]>::to_vec),
            LAUNCH_TIMEOUT,
        )
    };
    let mut result = call(token).await;
    if matches!(result, Ok((401, _, _))) {
        if let Some(fresh) = crate::auth::refresh_oidc_token(state, fort).await {
            result = call(Some(fresh)).await;
        }
    }
    result.unwrap_or_else(|e| {
        log::warn!("app launch call to Pylon failed for {fort}: {e}");
        text(502, "pylon unreachable")
    })
}

fn text(status: u16, msg: &str) -> (u16, String, String) {
    (status, "text/plain".to_string(), msg.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use serde_json::{json, Value};

    const URL: &str = "https://k7q2m9.apps.example/.well-known/workfort/app-launch/#ticket";

    /// Pylon and the sign-in server in one. 401 to any token but `good`.
    async fn stub() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let issuer = url.clone();
        let app = Router::new()
            .route(
                "/api/apps/launch",
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    if headers.get("authorization").unwrap() != "Bearer good" {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if body["app_id"] == "gone" {
                        let refusal = Json(json!({ "code": "build_not_available" }));
                        return (StatusCode::CONFLICT, refusal).into_response();
                    }
                    Json(json!({ "launch_url": URL, "app_domain": "apps.example" })).into_response()
                }),
            )
            .route(
                "/.well-known/openid-configuration",
                get(move || async move {
                    Json(json!({
                        "authorization_endpoint": format!("{issuer}/authorize"),
                        "token_endpoint": format!("{issuer}/token"),
                    }))
                }),
            )
            .route(
                "/token",
                post(|| async { Json(json!({ "access_token": "good" })) }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    /// Sends a launch request the way the shell does, through the app's routes.
    async fn play(pylon: Option<&str>, token: &str, app: &str) -> (u16, Value) {
        let dir = tempfile::tempdir().unwrap();
        let store = scope_core::open_store(":memory:").await.unwrap();
        let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        let stored: StoredOidcSession = serde_json::from_value(json!({
            "fort_name": "default", "server_url": "http://127.0.0.1:9",
            "issuer_url": pylon.unwrap_or("http://127.0.0.1:9"), "client_id": "c",
            "redirect_uri": "r", "pylon_url": pylon,
            "oidc_token": token, "oidc_refresh_token": "r1"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&stored).await.unwrap();
        let body = json!({ "project_id": "prj", "app_id": app }).to_string();
        let (status, _, body) = crate::try_handle_direct_oidc_route_parts(
            &state,
            "POST",
            "/forts/default/api/apps/launch",
            None,
            Some(body.as_bytes()),
        )
        .await
        .unwrap();
        (status, serde_json::from_str(&body).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn keeps_the_launch_url_and_refreshes_a_refused_token() {
        let pylon = stub().await;
        for token in ["good", "stale"] {
            let (status, body) = play(Some(&pylon), token, "app").await;
            assert_eq!(status, 200, "{token}");
            assert_eq!(body["launch_url"], URL);
        }
    }

    #[tokio::test]
    async fn passes_refusals_through() {
        let (status, body) = play(Some(&stub().await), "good", "gone").await;
        assert_eq!(status, 409);
        assert_eq!(body["code"], "build_not_available");
    }

    #[tokio::test]
    async fn answers_without_a_reachable_pylon() {
        assert_eq!(play(None, "good", "app").await.0, 404);
        assert_eq!(play(Some("http://127.0.0.1:9"), "good", "app").await.0, 502);
    }
}
