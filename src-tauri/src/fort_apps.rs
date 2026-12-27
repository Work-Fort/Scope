//! `POST /forts/{fort}/api/apps/launch` for a fort reached directly (OIDC
//! session): asks the fort's Pylon to open an app (`workfort.pylon.v1`
//! `CreateAppLaunchRequest`).
//!
//! `scope-server` serves this route on the web path
//! (`routes::proxy::launch_app`); without it, the app calls Pylon itself with
//! the fort's OIDC token, refreshed once on a 401. Status and JSON body pass
//! through unchanged. The answer carries a single-use ticket: never log it.
//!
//! `/forts/{fort}/api/browser-checks` is Pylon's `/v1/browser-checks`
//! (`CreateBrowserCheckRequest`, `GetBrowserCheckRequest`), which only Local
//! WorkFort's Pylon has. `scope-server` doesn't serve it.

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
    call_pylon(state, fort, stored, "POST", "/api/apps/launch", body).await
}

/// `GET /forts/{fort}/api/ceremony-origins`: the origins registered for
/// hardware-key ceremonies, read from Pylon's `GET /api/services` at every call,
/// like `scope-server` does (`routes::proxy::ceremony_origins`).
pub async fn ceremony_origins(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
) -> (u16, String, String) {
    let (status, content_type, body) =
        call_pylon(state, fort, stored, "GET", "/api/services", None).await;
    if !(200..300).contains(&status) {
        return (status, content_type, body);
    }
    match scope_core::infra::wire::ceremony_origins_json(&body) {
        Ok(json) => (200, "application/json".to_string(), json),
        Err(_) => text(502, "unreadable service list"),
    }
}

/// `GET` and `POST /forts/local/api/routes`, `PATCH /forts/local/api/routes/{id}`:
/// lists, creates and changes routes on Local WorkFort's Pylon
/// (`workfort.pylon.v1` `route.proto`). Deleting them isn't offered.
pub async fn routes(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
    method: &str,
    rest: &str,
    query: Option<&str>,
    body: Option<&[u8]>,
) -> Option<(u16, String, String)> {
    let id = rest.strip_prefix('/')?;
    let (method, path) = match method.to_ascii_uppercase().as_str() {
        "PATCH" if is_id(id) => ("PATCH", format!("/v1/routes/{id}")),
        _ if !id.is_empty() => return None,
        "GET" => match query.filter(|q| !q.is_empty()) {
            Some(q) => ("GET", format!("/v1/routes?{q}")),
            None => ("GET", "/v1/routes".to_string()),
        },
        "POST" => ("POST", "/v1/routes".to_string()),
        _ => return None,
    };
    Some(call_pylon(state, fort, stored, method, &path, body).await)
}

/// Starts a check of a browser (`POST /`) or reads one (`GET /{id}`). `None`
/// for anything else.
pub async fn browser_checks(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
    method: &str,
    rest: &str,
    body: Option<&[u8]>,
) -> Option<(u16, String, String)> {
    let id = rest.strip_prefix('/')?;
    let path = match method.to_ascii_uppercase().as_str() {
        "POST" if id.is_empty() => "/v1/browser-checks".to_string(),
        "GET" if is_id(id) => format!("/v1/browser-checks/{id}"),
        _ => return None,
    };
    let method = if id.is_empty() { "POST" } else { "GET" };
    Some(call_pylon(state, fort, stored, method, &path, body).await)
}

/// IDs are opaque, but can't change the path.
fn is_id(id: &str) -> bool {
    (1..=256).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

async fn call_pylon(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
    method: &str,
    path: &str,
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
            method,
            format!("{base}{path}"),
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
        log::warn!("call to Pylon ({path}) failed for {fort}: {e}");
        text(502, "pylon unreachable")
    })
}

fn text(status: u16, msg: &str) -> (u16, String, String) {
    (status, "text/plain".to_string(), msg.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Path, RawQuery};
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
                "/api/services",
                get(|headers: HeaderMap| async move {
                    if headers.get("authorization").unwrap() != "Bearer good" {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    Json(json!({
                        "services": [{ "name": "flow", "base_url": "http://flow.internal" }],
                        "ceremony_origins": [{
                            "id": "keys", "origin": "https://keys.fort.example",
                            "rp_id": "keys.fort.example", "revision": "7"
                        }]
                    }))
                    .into_response()
                }),
            )
            .route(
                "/v1/browser-checks",
                post(|headers: HeaderMap, Json(_): Json<Value>| async move {
                    if headers.get("authorization").unwrap() != "Bearer good" {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    let check = json!({ "id": "chk_1", "state": "BROWSER_CHECK_STATE_PENDING" });
                    (StatusCode::CREATED, Json(json!({ "check": check }))).into_response()
                }),
            )
            .route(
                "/v1/routes",
                get(|RawQuery(q): RawQuery| async move { Json(json!({ "next_page_token": q })) })
                    .post(|Json(body): Json<Value>| async move {
                        (StatusCode::CREATED, Json(body)).into_response()
                    }),
            )
            .route(
                "/v1/routes/{id}",
                axum::routing::patch(
                    |Path(id): Path<String>, Json(body): Json<Value>| async move {
                        Json(json!({ "id": id, "sent": body }))
                    },
                ),
            )
            .route(
                "/v1/browser-checks/{id}",
                get(|Path(id): Path<String>| async move {
                    Json(json!({ "check": { "id": id, "state": "BROWSER_CHECK_STATE_PASSED" } }))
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
        let body = json!({ "project_id": "prj", "app_id": app }).to_string();
        ask(pylon, token, "POST", "apps/launch", Some(&body))
            .await
            .unwrap()
    }

    async fn ask(
        pylon: Option<&str>,
        token: &str,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> Option<(u16, Value)> {
        ask_fort("default", pylon, token, (method, path), body).await
    }

    async fn ask_fort(
        fort: &str,
        pylon: Option<&str>,
        token: &str,
        (method, path): (&str, &str),
        body: Option<&str>,
    ) -> Option<(u16, Value)> {
        let (path, query) = match path.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (path, None),
        };
        let dir = tempfile::tempdir().unwrap();
        let store = scope_core::open_store(":memory:").await.unwrap();
        let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        let stored: StoredOidcSession = serde_json::from_value(json!({
            "fort_name": fort, "server_url": "http://127.0.0.1:9",
            "issuer_url": pylon.unwrap_or("http://127.0.0.1:9"), "client_id": "c",
            "redirect_uri": "r", "pylon_url": pylon,
            "oidc_token": token, "oidc_refresh_token": "r1"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&stored).await.unwrap();
        let (status, _, body) = crate::try_handle_direct_oidc_route_parts(
            &state,
            method,
            &format!("/forts/{fort}/api/{path}"),
            query,
            body.map(str::as_bytes),
        )
        .await?;
        Some((status, serde_json::from_str(&body).unwrap_or(Value::Null)))
    }

    #[tokio::test]
    async fn lists_creates_and_changes_routes_on_local_workfort_only() {
        let pylon = stub().await;
        let route = json!({ "route": { "project_id": "prj" } }).to_string();
        let ask =
            |fort, method, path, body| ask_fort(fort, Some(&pylon), "good", (method, path), body);
        let (status, body) = ask("local", "GET", "routes?project_id=prj&limit=100", None)
            .await
            .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["next_page_token"], "project_id=prj&limit=100");
        let (status, body) = ask("local", "POST", "routes", Some(&route)).await.unwrap();
        assert_eq!((status, &body["route"]["project_id"]), (201, &json!("prj")));
        let (status, body) = ask("local", "PATCH", "routes/rte_1", Some(&route))
            .await
            .unwrap();
        assert_eq!((status, &body["id"]), (200, &json!("rte_1")));
        assert_eq!(body["sent"]["route"]["project_id"], "prj");
        for (fort, method, path) in [
            ("default", "GET", "routes"),
            ("default", "POST", "routes"),
            ("local", "DELETE", "routes/rte_1"),
            ("local", "PATCH", "routes"),
            ("local", "GET", "routes/rte_1"),
            ("default", "PATCH", "routes/rte_1"),
        ] {
            let answer = ask(fort, method, path, Some(&route)).await;
            assert!(
                !matches!(answer, Some((200..=299, _))),
                "{fort} {method} {path}"
            );
        }
    }

    #[tokio::test]
    async fn reads_the_ceremony_origins_from_pylon() {
        let pylon = stub().await;
        for token in ["good", "stale"] {
            let (status, body) = ask(Some(&pylon), token, "GET", "ceremony-origins", None)
                .await
                .unwrap();
            assert_eq!(status, 200, "{token}");
            assert_eq!(body["ceremony_origins"][0]["revision"], "7");
            assert_eq!(body["services"], Value::Null);
        }
        let answer = ask(None, "good", "GET", "ceremony-origins", None).await;
        assert_eq!(answer.unwrap().0, 404);
    }

    #[tokio::test]
    async fn starts_and_reads_browser_checks() {
        let pylon = stub().await;
        for token in ["good", "stale"] {
            let (status, body) = ask(Some(&pylon), token, "POST", "browser-checks", Some("{}"))
                .await
                .unwrap();
            assert_eq!((status, &body["check"]["id"]), (201, &json!("chk_1")));
        }
        let (status, body) = ask(Some(&pylon), "good", "GET", "browser-checks/chk_1", None)
            .await
            .unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["check"]["state"], "BROWSER_CHECK_STATE_PASSED");
    }

    #[test]
    fn a_check_id_cannot_change_the_path() {
        assert!(is_id("chk_3f9a-B"));
        for id in ["", "..", "a/b", "a%2Fb", "a?b", "a#b"] {
            assert!(!is_id(id), "{id}");
        }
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
