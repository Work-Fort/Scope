use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use std::sync::Arc;

use crate::state::AppState;

/// GET /api/forts
pub async fn list_forts(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.store.list_forts().await {
        Ok(forts) => Json(forts).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// Validate session by forwarding the cookie to the sign-in service's
/// /v1/get-session endpoint: the one of `fort`, or of the server's own fort (the
/// first) for routes without one.
async fn check_auth_session(
    state: &AppState,
    fort: Option<&str>,
    headers: &HeaderMap,
) -> serde_json::Value {
    let fort = match fort {
        Some(f) => Some(f.to_string()),
        None => {
            let forts = state.store.list_forts().await.unwrap_or_default();
            forts.into_iter().next().map(|f| f.name)
        }
    };
    let auth_url = match fort {
        Some(f) => state.passport_urls.lock().await.get(&f).cloned(),
        None => None,
    };
    let Some(auth_url) = auth_url else {
        return serde_json::json!({ "authenticated": false });
    };

    // Extract cookie header from the incoming request
    let cookie = match headers.get("cookie").and_then(|v| v.to_str().ok()) {
        Some(c) => {
            log::debug!("session check: got cookie header ({} bytes)", c.len());
            c.to_string()
        }
        None => {
            log::debug!("session check: no cookie header in request");
            return serde_json::json!({ "authenticated": false });
        }
    };

    // Forward to Passport's /v1/session
    let Some(client) = super::proxy::sign_in_client() else {
        return serde_json::json!({ "authenticated": false });
    };
    let resp = client
        .get(format!("{auth_url}/v1/get-session"))
        .header("cookie", &cookie)
        .send()
        .await;

    let r = match resp {
        Ok(r) => r,
        Err(e) => {
            log::debug!("session check: passport request failed: {e}");
            return serde_json::json!({ "authenticated": false });
        }
    };

    let status = r.status();
    let body_text = r.text().await.unwrap_or_default();
    log::debug!(
        "session check: passport {} — {}",
        status,
        &body_text[..body_text.len().min(200)]
    );

    if !status.is_success() {
        return serde_json::json!({ "authenticated": false });
    }

    let body: serde_json::Value = match serde_json::from_str(&body_text) {
        Ok(v) => v,
        Err(_) => return serde_json::json!({ "authenticated": false }),
    };

    if body.get("session").is_some() && body.get("user").is_some() {
        let user = &body["user"];
        let role = user.get("role").and_then(|r| r.as_str()).unwrap_or("user");
        serde_json::json!({ "authenticated": true, "role": role })
    } else {
        serde_json::json!({ "authenticated": false })
    }
}

/// Resolve the authenticated caller's role (if any) from Passport.
pub(crate) async fn session_role(
    state: &AppState,
    fort: Option<&str>,
    headers: &HeaderMap,
) -> Option<String> {
    let info = check_auth_session(state, fort, headers).await;
    if info.get("authenticated") == Some(&serde_json::Value::Bool(true)) {
        info.get("role")
            .and_then(|r| r.as_str())
            .map(|r| r.to_string())
    } else {
        None
    }
}

/// GET /api/session
pub async fn session(State(state): State<Arc<AppState>>, headers: HeaderMap) -> impl IntoResponse {
    Json(check_auth_session(&state, None, &headers).await)
}

/// GET /api/services or GET /forts/{fort}/api/services
pub async fn list_services(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let role = session_role(&state, None, &headers).await;
    let services = scope_core::domain::filter_services_for_role(
        state.discovery.services().await,
        role.as_deref(),
    );
    Json(serde_json::json!({ "services": services }))
}

/// GET /forts/{fort}/api/services — fort-scoped wrapper. The fort-wide services
/// plus the hosted ones Pylon lists for the caller.
pub async fn fort_services(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let role = session_role(&state, Some(&fort), &headers).await;
    let mut services = state.discovery.services().await;
    for svc in super::proxy::hosted_services(&state, &fort, &headers).await {
        if !services.iter().any(|s| s.name == svc.name) {
            services.push(svc);
        }
    }
    let services = scope_core::domain::filter_services_for_role(services, role.as_deref());
    let passport_url = state.passport_urls.lock().await.get(&fort).cloned();
    let mut resp = serde_json::json!({
        "fort": fort,
        "services": services,
        "conflicts": [],
    });
    if let Some(url) = passport_url {
        resp["passport_url"] = serde_json::Value::String(url);
    }
    Json(resp)
}

/// GET /forts/{fort}/api/session — fort-scoped session check.
/// For Pylon forts, also exchanges the session cookie for a JWT so the
/// Pylon polling loop can fetch services.
pub async fn fort_session(
    State(state): State<Arc<AppState>>,
    Path(fort): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let result = check_auth_session(&state, Some(&fort), &headers).await;

    // If authenticated and we don't have a Pylon token yet, exchange the cookie for a JWT
    if result.get("authenticated") == Some(&serde_json::Value::Bool(true)) {
        let has_token = state.tokens.lock().await.background(&fort).is_some();
        if !has_token {
            if let Some(token) =
                super::proxy::exchange_cookie_for_token(&state, &fort, &headers).await
            {
                log::info!("exchanged session cookie for pylon JWT for fort '{fort}'");
                // Trigger an immediate Pylon fetch now that we have a token
                let discovery = state.discovery.clone();
                let forts = state.store.list_forts().await.unwrap_or_default();
                if let Some(f) = forts.iter().find(|f| f.name == fort) {
                    discovery.fetch_from_pylon(f, Some(&token)).await;
                    let _ = state.services_tx.send(discovery.services().await);
                }
            }
        }
    }

    Json(result)
}

/// GET /api/notifications?limit=20&before_id=123
#[derive(serde::Deserialize)]
pub struct NotificationQuery {
    #[serde(default = "default_limit")]
    limit: i64,
    before_id: Option<i64>,
}

/// Most unread critical notifications sent with a list.
const MAX_CRITICAL: i64 = 100;

fn default_limit() -> i64 {
    20
}

pub async fn list_notifications(
    State(state): State<Arc<AppState>>,
    Query(params): Query<NotificationQuery>,
) -> impl IntoResponse {
    match state
        .store
        .list_notifications(params.limit, params.before_id)
        .await
    {
        Ok(notifications) => Json(serde_json::json!({
            "notifications": notifications,
            "unread": state.store.unread_count().await.unwrap_or(0),
            "critical": state.store.list_unread_critical(MAX_CRITICAL).await.unwrap_or_default(),
        }))
        .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /api/notifications/read  { "up_to_id": 123 }
pub async fn mark_read(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let up_to_id = body.get("up_to_id").and_then(|v| v.as_i64()).unwrap_or(0);
    match state.store.mark_read(up_to_id).await {
        Ok(()) => StatusCode::OK.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /api/notifications/{id}/read — mark a single notification read (e.g. on click).
/// Responds with `{ "read_ids": [..] }` (empty if it was already read) and pushes
/// the same over the shell WS.
pub async fn mark_one_read(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> impl IntoResponse {
    match state.store.mark_one_read(id).await {
        Ok(changed) => {
            let read = scope_core::domain::NotificationsRead {
                read_ids: if changed { vec![id] } else { Vec::new() },
            };
            if changed {
                let _ = state.read_tx.send(read.clone());
            }
            Json(read).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET /api/preferences/:service
pub async fn get_preference(
    State(state): State<Arc<AppState>>,
    Path(service): Path<String>,
) -> impl IntoResponse {
    match state.store.get_preference(&service).await {
        Ok(level) => {
            Json(serde_json::json!({ "service": service, "level": level })).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// PUT /api/preferences/:service  { "level": "mute" }
pub async fn set_preference(
    State(state): State<Arc<AppState>>,
    Path(service): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let level_str = body
        .get("level")
        .and_then(|v| v.as_str())
        .unwrap_or("allow_urgent");
    let level = match level_str {
        "mute" => scope_core::domain::NotificationLevel::Mute,
        "passive_only" => scope_core::domain::NotificationLevel::PassiveOnly,
        _ => scope_core::domain::NotificationLevel::AllowUrgent,
    };
    match state.store.set_preference(&service, level).await {
        Ok(()) => StatusCode::OK.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}
