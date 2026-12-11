mod auth;
mod proxy;

use proxy::{proxy_with_refresh, should_proxy, AppState};
use scope_core::config;
use scope_core::domain::session::FortTokens;
use scope_core::domain::NotificationLevel;
use std::time::{Duration, Instant};
use tauri::http::{Request, Response};
use tauri::{Manager, State, UriSchemeResponder};

/// API base URL — read from WORKFORT_API_URL env var, defaulting to localhost.
fn api_base_url() -> String {
    std::env::var("WORKFORT_API_URL").unwrap_or_else(|_| "http://localhost:16100".to_string())
}

/// How often the background task checks token expiry.
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);

/// Refresh tokens this long before they expire.
const REFRESH_BUFFER: Duration = Duration::from_secs(5 * 60);

// ── Notification commands ───────────────────────────────────────────

#[tauri::command]
async fn get_notifications(
    limit: Option<i64>,
    before_id: Option<i64>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let notifications = state
        .store
        .list_notifications(limit.unwrap_or(20), before_id)
        .await
        .map_err(|e| e.to_string())?;
    let unread = state.store.unread_count().await.map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "notifications": notifications, "unread": unread }))
}

#[tauri::command]
async fn mark_notifications_read(
    up_to_id: i64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .store
        .mark_read(up_to_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_preference(
    service: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let level = state
        .store
        .get_preference(&service)
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "service": service, "level": level }))
}

#[tauri::command]
async fn set_preference(
    service: String,
    level: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let level = match level.as_str() {
        "mute" => NotificationLevel::Mute,
        "passive_only" => NotificationLevel::PassiveOnly,
        _ => NotificationLevel::AllowUrgent,
    };
    state
        .store
        .set_preference(&service, level)
        .await
        .map_err(|e| e.to_string())
}

// ── App entry point ─────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            auth::login,
            auth::logout,
            auth::get_user,
            auth::get_oidc_session,
            auth::get_mobile_service_credentials,
            auth::save_oidc_config,
            auth::start_oidc_login,
            auth::complete_oidc_callback,
            auth::check_oidc_session,
            auth::oidc_logout,
            auth::update_notification_cursor,
            get_notifications,
            mark_notifications_read,
            get_preference,
            set_preference,
        ])
        .register_asynchronous_uri_scheme_protocol("https", move |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let Some(state) = app.try_state::<AppState>() else {
                    let resp = Response::builder()
                        .status(503)
                        .body(Vec::new())
                        .unwrap();
                    responder.respond(resp);
                    return;
                };
                handle_request(state.inner().clone(), request, responder).await;
            });
        })
        .setup(move |app| {
            // Resolve data dir inside setup() so Android's Context-backed app_data_dir works cleanly.
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| config::data_dir());
            std::fs::create_dir_all(&data_dir).ok();

            let db_path = data_dir.join("scope.db");
            let db_url = format!("sqlite:{}", db_path.display());

            let store = tauri::async_runtime::block_on(async {
                scope_core::open_store(&db_url)
                    .await
                    .expect("Failed to open SQLite store")
            });

            let state = AppState::new(&api_base_url(), store);

            // Hydrate any persisted OIDC Sharkfin session for the default fort.
            if let Ok(Some(stored)) = tauri::async_runtime::block_on(state.store.get_oidc_session("default")) {
                if let Some(token) = stored.session_token.filter(|t| !t.is_empty()) {
                    state.tokens.set(
                        &stored.fort_name,
                        FortTokens {
                            jwt: token,
                            refresh_token: String::new(),
                            expiry: Instant::now() + Duration::from_secs(30 * 24 * 3600),
                            auth_url: stored.server_url,
                        },
                    );
                }
            }

            let refresh_state = state.clone();
            app.manage(state);

            tauri::async_runtime::spawn(async move {
                background_refresh(refresh_state).await;
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Background task: checks all fort tokens every REFRESH_INTERVAL.
/// Refreshes any token within REFRESH_BUFFER of expiry.
async fn background_refresh(state: AppState) {
    loop {
        tokio::time::sleep(REFRESH_INTERVAL).await;

        let fort_tokens = state.tokens.all();
        for (fort_name, tokens) in fort_tokens {
            if tokens.refresh_token.is_empty() {
                continue;
            }
            let remaining = tokens.expiry.saturating_duration_since(Instant::now());
            if remaining < REFRESH_BUFFER {
                log::info!(
                    "Refreshing token for fort '{}' (expires in {:?})",
                    fort_name,
                    remaining
                );
                if proxy::try_refresh(&state, &fort_name).await {
                    log::info!("Token refreshed for fort '{}'", fort_name);
                } else {
                    log::warn!("Token refresh failed for fort '{}'", fort_name);
                    if remaining.is_zero() {
                        log::warn!("Token expired for fort '{}', removing", fort_name);
                        state.tokens.remove(&fort_name);
                    }
                }
            }
        }
    }
}

fn json_response(status: u16, value: serde_json::Value) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json")
        .header("Access-Control-Allow-Origin", "*")
        .body(value.to_string().into_bytes())
        .unwrap()
}

async fn try_handle_direct_oidc_route(state: &AppState, path: &str) -> Option<Response<Vec<u8>>> {
    if path == "/api/forts" {
        if let Ok(Some(stored)) = state.store.get_oidc_session("default").await {
            return Some(json_response(
                200,
                serde_json::json!([{
                    "name": stored.fort_name,
                    "local": true,
                }]),
            ));
        }
        return None;
    }

    if let Some((fort, service, _rest)) = proxy::extract_fort_service_path(path) {
        let Ok(Some(stored)) = state.store.get_oidc_session(fort).await else {
            return None;
        };

        match service {
            "services" => {
                return Some(json_response(
                    200,
                    serde_json::json!({
                        "fort": stored.fort_name,
                        "services": [{
                            "name": "sharkfin",
                            "label": "Sharkfin",
                            "route": "/chat",
                            "base_url": stored.server_url,
                            "ui": true,
                            "connected": true,
                            "display": "nav",
                            "ws_paths": ["/ws"]
                        }],
                        "conflicts": []
                    }),
                ));
            }
            "session" => {
                let authenticated = stored
                    .session_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty());
                return Some(json_response(
                    200,
                    serde_json::json!({ "authenticated": authenticated }),
                ));
            }
            "notifications" => {
                let notifications = state.store.list_notifications(50, None).await.unwrap_or_default();
                let unread = state.store.unread_count().await.unwrap_or(0);
                return Some(json_response(
                    200,
                    serde_json::json!({
                        "notifications": notifications,
                        "unread": unread
                    }),
                ));
            }
            _ => {}
        }
    }

    None
}

async fn handle_request(
    state: AppState,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let uri = request.uri().clone();
    let path = uri.path();

    if !should_proxy(path) {
        let resp = Response::builder()
            .status(404)
            .body(Vec::new())
            .unwrap();
        responder.respond(resp);
        return;
    }

    if let Some(resp) = try_handle_direct_oidc_route(&state, path).await {
        responder.respond(resp);
        return;
    }

    let method = request.method().as_str();
    let query = uri.query();
    let content_type = request
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok());
    let body = if request.body().is_empty() {
        None
    } else {
        Some(request.body().clone())
    };

    match proxy_with_refresh(&state, method, path, query, body, content_type).await {
        Ok((bytes, status, ct)) => {
            let resp = Response::builder()
                .status(status)
                .header("Content-Type", ct)
                .header("Access-Control-Allow-Origin", "*")
                .body(bytes)
                .unwrap();
            responder.respond(resp);
        }
        Err(e) => {
            // If no local scope-server is running (e.g. Android first launch), return empty forts list cleanly.
            if path == "/api/forts" {
                responder.respond(json_response(200, serde_json::json!([])));
                return;
            }
            let resp = Response::builder()
                .status(502)
                .header("Content-Type", "application/json")
                .body(format!(r#"{{"error":"{}"}}"#, e).into_bytes())
                .unwrap();
            responder.respond(resp);
        }
    }
}
