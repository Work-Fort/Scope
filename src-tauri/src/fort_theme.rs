//! `GET /forts/{fort}/api/theme` for a fort reached directly (OIDC session).
//!
//! `scope-server` serves this route on the web path (`routes::proxy::fort_theme`);
//! without it, the app asks the fort's Pylon (`GET /api/theme`) itself, with the
//! fort's OIDC token, refreshed once on a 401. Pylon's 200 (the stored theme)
//! and 204 (none set) pass through; a fort without Pylon, or a Pylon too old to
//! serve a theme, answers 404. The shell reads anything but 200 as no theme.

use std::time::Duration;

use scope_core::domain::StoredOidcSession;

use crate::proxy::AppState;

/// How long the fort's Pylon may take to answer.
const THEME_TIMEOUT: Duration = Duration::from_secs(10);

/// The fort's Pylon base URL, when it has one.
pub fn pylon_base(stored: &StoredOidcSession) -> Option<String> {
    stored
        .pylon_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(|u| u.trim_end_matches('/').to_string())
}

/// Answers `GET /forts/{fort}/api/theme` from the fort's Pylon:
/// `(status, content type, body)`.
pub async fn fetch(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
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

    let mut result = get_theme(state, &base, token.as_deref()).await;
    if matches!(result, Ok((401, _, _))) {
        if let Some(fresh) = crate::auth::refresh_oidc_token(state, fort).await {
            result = get_theme(state, &base, Some(&fresh)).await;
        }
    }
    match result {
        Ok((200, ct, body)) => (200, ct, body),
        Ok((204, _, _)) => (204, "application/json".to_string(), String::new()),
        Ok((status, _, _)) => text(status, "pylon refused the theme request"),
        Err(e) => {
            log::warn!("fort theme from Pylon failed for {fort}: {e}");
            text(502, "pylon unreachable")
        }
    }
}

async fn get_theme(
    state: &AppState,
    base: &str,
    token: Option<&str>,
) -> Result<(u16, String, String), reqwest::Error> {
    let mut req = state
        .client
        .get(format!("{base}/api/theme"))
        .header("accept", "application/json")
        .timeout(THEME_TIMEOUT);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let resp = req.send().await?;
    let status = resp.status().as_u16();
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    let body = resp.text().await?;
    Ok((status, ct, body))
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
    use serde_json::json;

    const THEME: &str = r#"{"preset":"ember"}"#;

    /// Pylon and the sign-in server in one: `/api/theme` answers `theme` to the
    /// token `good` and 401 to any other.
    async fn stub(theme: StatusCode) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let issuer = url.clone();
        let app = Router::new()
            .route(
                "/api/theme",
                get(move |headers: HeaderMap| async move {
                    if headers
                        .get("authorization")
                        .is_none_or(|v| v != "Bearer good")
                    {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if theme == StatusCode::OK {
                        ([("content-type", "application/json")], THEME).into_response()
                    } else {
                        theme.into_response()
                    }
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

    async fn harness(
        pylon: Option<&str>,
        token: &str,
    ) -> (AppState, StoredOidcSession, tempfile::TempDir) {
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
        (state, stored, dir)
    }

    #[tokio::test]
    async fn passes_the_stored_theme_through() {
        let pylon = stub(StatusCode::OK).await;
        let (state, stored, _dir) = harness(Some(&format!("{pylon}/")), "good").await;
        let (status, ct, body) = fetch(&state, "default", &stored).await;
        assert_eq!(status, 200);
        assert!(ct.starts_with("application/json"), "{ct}");
        assert_eq!(body, THEME);
    }

    #[tokio::test]
    async fn refreshes_a_refused_token_once() {
        let pylon = stub(StatusCode::OK).await;
        let (state, stored, _dir) = harness(Some(&pylon), "stale").await;
        let (status, _, body) = fetch(&state, "default", &stored).await;
        assert_eq!(status, 200);
        assert_eq!(body, THEME);
    }

    #[tokio::test]
    async fn no_theme_and_old_pylon_mean_no_theme() {
        for theme in [StatusCode::NO_CONTENT, StatusCode::NOT_FOUND] {
            let pylon = stub(theme).await;
            let (state, stored, _dir) = harness(Some(&pylon), "good").await;
            let (status, _, _) = fetch(&state, "default", &stored).await;
            assert_eq!(status, theme.as_u16());
        }
    }

    #[tokio::test]
    async fn a_fort_without_pylon_has_no_theme() {
        let (state, stored, _dir) = harness(None, "good").await;
        assert_eq!(fetch(&state, "default", &stored).await.0, 404);
        let (state, stored, _dir) = harness(Some("  "), "good").await;
        assert_eq!(fetch(&state, "default", &stored).await.0, 404);
    }

    #[tokio::test]
    async fn an_unreachable_pylon_is_a_bad_gateway() {
        let (state, stored, _dir) = harness(Some("http://127.0.0.1:9"), "good").await;
        assert_eq!(fetch(&state, "default", &stored).await.0, 502);
    }
}
