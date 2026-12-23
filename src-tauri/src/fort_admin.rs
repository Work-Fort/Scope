//! `/forts/{fort}/api/admin/services...` for a fort reached directly (OIDC
//! session): Pylon's service-admin API (Pylon `v0.13.0`).
//!
//! `scope-server` serves these routes on the web path
//! (`routes::proxy::admin_services`); without it, the app calls the fort's
//! Pylon itself with the fort's OIDC token, refreshed once on a 401. Status,
//! JSON body and query (`?wait=true`) pass through unchanged, so a
//! non-operator's 403 reaches the shell as-is. A fort without Pylon answers 404.

use std::time::Duration;

use scope_core::domain::StoredOidcSession;

use crate::fort_theme::pylon_base;
use crate::proxy::AppState;

/// How long the fort's Pylon may take to answer (`?wait=true` waits for the
/// new service's first health check).
const ADMIN_TIMEOUT: Duration = Duration::from_secs(60);

/// Answers an admin services request (`rest` is the path after `/api/admin`):
/// `(status, content type, body)`. `None` when the route is not one of
/// Pylon's admin service routes, so the caller falls through to the proxy.
#[allow(clippy::too_many_arguments)]
pub async fn handle(
    state: &AppState,
    fort: &str,
    stored: &StoredOidcSession,
    method: &str,
    rest: &str,
    query: Option<&str>,
    body: Option<&[u8]>,
) -> Option<(u16, String, String)> {
    if !rest.starts_with("/services") {
        return None;
    }
    let Some(pylon_path) = scope_core::infra::proxy::pylon_admin_services_path(method, rest) else {
        let name = rest
            .trim_end_matches('/')
            .strip_prefix("/services/")
            .unwrap_or_default();
        if !name.is_empty() && name != "probe" && !scope_core::infra::proxy::is_service_ref(name) {
            return Some(text(400, "invalid service id"));
        }
        return Some(text(405, "method not allowed"));
    };
    let Some(base) = pylon_base(stored) else {
        return Some(text(404, "fort has no pylon"));
    };
    let token = stored
        .oidc_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let body = body.filter(|b| !b.is_empty());

    let call = |token: Option<String>| {
        let url = match query.filter(|q| !q.is_empty()) {
            Some(q) => format!("{base}{pylon_path}?{q}"),
            None => format!("{base}{pylon_path}"),
        };
        send(
            state,
            method,
            url,
            token,
            body.map(<[u8]>::to_vec),
            ADMIN_TIMEOUT,
        )
    };
    let mut result = call(token).await;
    if matches!(result, Ok((401, _, _))) {
        if let Some(fresh) = crate::auth::refresh_oidc_token(state, fort).await {
            result = call(Some(fresh)).await;
        }
    }
    if let Ok((status, _, _)) = &result {
        if (200..300).contains(status) && invalidates_discovery(method, &pylon_path) {
            // The shell refreshes its service list right after a change; drop
            // the throttle so that refresh asks Pylon instead of the cache.
            state.services_last_refreshed.lock().unwrap().remove(fort);
        }
    }
    Some(match result {
        Ok(r) => r,
        Err(e) => {
            log::warn!("admin services call to Pylon failed for {fort}: {e}");
            text(502, "pylon unreachable")
        }
    })
}

/// Sends one JSON request to Pylon: `(status, content type, body)`.
pub async fn send(
    state: &AppState,
    method: &str,
    url: String,
    token: Option<String>,
    body: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<(u16, String, String), reqwest::Error> {
    let method = reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut req = state
        .client
        .request(method, url)
        .header("accept", "application/json")
        .timeout(timeout);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    if let Some(b) = body {
        req = req.header("content-type", "application/json").body(b);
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

/// Whether a successful call changed the fort's services: any mutation but a
/// probe.
fn invalidates_discovery(method: &str, pylon_path: &str) -> bool {
    !method.eq_ignore_ascii_case("GET")
        && !method.eq_ignore_ascii_case("HEAD")
        && !pylon_path.ends_with("/probe")
}

fn text(status: u16, msg: &str) -> (u16, String, String) {
    (status, "text/plain".to_string(), msg.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::{Path, RawQuery};
    use axum::http::{HeaderMap, Method, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::{any, get, post};
    use axum::{Json, Router};
    use serde_json::{json, Value};

    /// What Pylon saw, echoed back. 401 to `stale`, 403 to `member`.
    async fn echo(
        method: Method,
        path: String,
        query: Option<String>,
        headers: HeaderMap,
        body: Bytes,
    ) -> axum::response::Response {
        match headers.get("authorization").and_then(|v| v.to_str().ok()) {
            Some("Bearer good") => {}
            Some("Bearer member") => {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({"error": "operator role required"})),
                )
                    .into_response()
            }
            _ => return StatusCode::UNAUTHORIZED.into_response(),
        }
        let status = match method {
            Method::POST if path == "/api/admin/services" => StatusCode::CREATED,
            Method::DELETE => return StatusCode::NO_CONTENT.into_response(),
            _ => StatusCode::OK,
        };
        let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        (
            status,
            Json(json!({
                "method": method.as_str(), "path": path, "query": query, "body": body,
            })),
        )
            .into_response()
    }

    /// Pylon and the sign-in server in one.
    async fn stub() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let issuer = url.clone();
        let app = Router::new()
            .route(
                "/api/admin/services",
                get(|m, RawQuery(q), h, b| echo(m, "/api/admin/services".into(), q, h, b))
                    .post(|m, RawQuery(q), h, b| echo(m, "/api/admin/services".into(), q, h, b)),
            )
            .route(
                "/api/admin/services/probe",
                post(|m, RawQuery(q), h, b| echo(m, "/api/admin/services/probe".into(), q, h, b)),
            )
            .route(
                "/api/admin/services/{name}",
                any(|Path(n): Path<String>, m, RawQuery(q), h, b| async move {
                    echo(m, format!("/api/admin/services/{n}"), q, h, b).await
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

    fn json_of(r: &(u16, String, String)) -> Value {
        serde_json::from_str(&r.2).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn forwards_list_register_probe_update_delete() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&format!("{pylon}/")), "good").await;
        let h = |m: &'static str,
                 rest: &'static str,
                 q: Option<&'static str>,
                 b: Option<&'static [u8]>| {
            let (state, stored) = (&state, &stored);
            async move {
                handle(state, "default", stored, m, rest, q, b)
                    .await
                    .unwrap()
            }
        };

        let r = h("GET", "/services", None, None).await;
        assert_eq!(r.0, 200);
        assert_eq!(json_of(&r)["path"], "/api/admin/services");

        let r = h(
            "POST",
            "/services",
            Some("wait=true"),
            Some(br#"{"name":"my-app"}"#),
        )
        .await;
        assert_eq!(r.0, 201);
        let j = json_of(&r);
        assert_eq!(j["query"], "wait=true");
        assert_eq!(j["body"]["name"], "my-app");

        let r = h(
            "POST",
            "/services/probe",
            None,
            Some(br#"{"url":"http://x"}"#),
        )
        .await;
        assert_eq!(r.0, 200);
        assert_eq!(json_of(&r)["path"], "/api/admin/services/probe");

        let r = h("PUT", "/services/svc_0a1b", Some("wait=true"), Some(b"{}")).await;
        assert_eq!(r.0, 200);
        assert_eq!(json_of(&r)["method"], "PUT");
        assert_eq!(json_of(&r)["query"], "wait=true");

        assert_eq!(h("DELETE", "/services/svc_0a1b", None, None).await.0, 204);
    }

    #[tokio::test]
    async fn successful_mutations_invalidate_the_discovery_cache() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&pylon), "good").await;
        let mark = || {
            state
                .services_last_refreshed
                .lock()
                .unwrap()
                .insert("default".into(), std::time::Instant::now());
        };
        let cached = || {
            state
                .services_last_refreshed
                .lock()
                .unwrap()
                .contains_key("default")
        };
        let call = |m: &'static str, rest: &'static str, b: Option<&'static [u8]>| {
            handle(&state, "default", &stored, m, rest, None, b)
        };

        mark();
        assert_eq!(call("GET", "/services", None).await.unwrap().0, 200);
        assert!(cached(), "GET keeps the cache");
        assert_eq!(
            call("GET", "/services/svc_0a1b", None).await.unwrap().0,
            200
        );
        assert!(cached(), "GET one keeps the cache");
        let probe = call("POST", "/services/probe", Some(b"{}")).await.unwrap();
        assert_eq!(probe.0, 200);
        assert!(cached(), "probe keeps the cache");

        assert_eq!(call("POST", "/services", Some(b"{}")).await.unwrap().0, 201);
        assert!(!cached(), "POST invalidates");
        mark();
        assert_eq!(
            call("PUT", "/services/svc_0a1b", Some(b"{}"))
                .await
                .unwrap()
                .0,
            200
        );
        assert!(!cached(), "PUT invalidates");
        mark();
        assert_eq!(
            call("DELETE", "/services/svc_0a1b", None).await.unwrap().0,
            204
        );
        assert!(!cached(), "DELETE invalidates");
    }

    #[tokio::test]
    async fn refused_mutations_keep_the_discovery_cache() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&pylon), "member").await;
        state
            .services_last_refreshed
            .lock()
            .unwrap()
            .insert("default".into(), std::time::Instant::now());
        let r = handle(
            &state,
            "default",
            &stored,
            "POST",
            "/services",
            None,
            Some(b"{}"),
        )
        .await
        .unwrap();
        assert_eq!(r.0, 403);
        assert!(state
            .services_last_refreshed
            .lock()
            .unwrap()
            .contains_key("default"));
    }

    #[tokio::test]
    async fn refreshes_a_refused_token_once() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&pylon), "stale").await;
        let r = handle(&state, "default", &stored, "GET", "/services", None, None)
            .await
            .unwrap();
        assert_eq!(r.0, 200);
    }

    #[tokio::test]
    async fn passes_forbidden_through() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&pylon), "member").await;
        let r = handle(&state, "default", &stored, "GET", "/services", None, None)
            .await
            .unwrap();
        assert_eq!(r.0, 403);
        assert_eq!(json_of(&r)["error"], "operator role required");
    }

    #[tokio::test]
    async fn refuses_bad_names_methods_and_missing_pylon() {
        let pylon = stub().await;
        let (state, stored, _dir) = harness(Some(&pylon), "good").await;
        let h = |m, rest| handle(&state, "default", &stored, m, rest, None, None);
        assert_eq!(h("GET", "/services/..%2Ftheme").await.unwrap().0, 400);
        assert_eq!(h("GET", "/services/a/b").await.unwrap().0, 400);
        assert_eq!(h("GET", "/services/a.b").await.unwrap().0, 400);
        assert_eq!(h("DELETE", "/services").await.unwrap().0, 405);
        assert_eq!(h("GET", "/services/probe").await.unwrap().0, 405);
        assert!(h("GET", "/users").await.is_none());

        let (state, stored, _dir) = harness(None, "good").await;
        let r = handle(&state, "default", &stored, "GET", "/services", None, None).await;
        assert_eq!(r.unwrap().0, 404);
    }

    #[tokio::test]
    async fn an_unreachable_pylon_is_a_bad_gateway() {
        let (state, stored, _dir) = harness(Some("http://127.0.0.1:9"), "good").await;
        let r = handle(&state, "default", &stored, "GET", "/services", None, None).await;
        assert_eq!(r.unwrap().0, 502);
    }
}
