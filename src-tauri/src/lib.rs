#[cfg(any(target_os = "android", test))]
mod android_bell;
#[cfg(target_os = "android")]
mod android_bridge;
#[cfg(desktop)]
mod app_log;
#[cfg(desktop)]
mod app_update;
mod app_variant;
#[cfg(target_os = "linux")]
mod atk_guard;
mod auth;
#[cfg(any(desktop, target_os = "android"))]
mod bell_events;
#[cfg(any(desktop, target_os = "android"))]
mod bell_routes;
#[cfg(desktop)]
mod binary_update;
#[cfg(desktop)]
mod critical_notify;
#[cfg(desktop)]
mod desktop_notify;
#[cfg(desktop)]
mod device_bridge;
mod external_links;
mod fort_admin;
mod fort_apps;
mod fort_theme;
mod hardware_key;
mod hour_cycle;
mod last_location;
#[cfg(target_os = "linux")]
mod linux_video;
#[cfg(desktop)]
mod local;
mod loopback;
mod media_download;
mod media_proxy;
#[cfg(desktop)]
mod provider_signin;
mod proxy;
#[cfg(target_os = "linux")]
mod sudo_approval;
mod time_zone;
#[cfg(desktop)]
mod tray;
#[cfg(target_os = "linux")]
mod webkit_crash;
#[cfg(target_os = "linux")]
mod webkit_extension;
#[cfg(target_os = "linux")]
mod webkit_fullscreen;

use proxy::{proxy_with_refresh, should_proxy, AppState};
use scope_core::config;
use scope_core::domain::session::FortTokens;
use scope_core::domain::NotificationLevel;
use std::sync::atomic::Ordering;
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
    let unread = state
        .store
        .unread_count()
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "notifications": notifications, "unread": unread }))
}

/// The current per-service app badge counts, so the webview can hydrate the
/// launcher badges without waiting for (or missing) the on-connect frames.
#[tauri::command]
fn get_service_badges(state: State<'_, AppState>) -> std::collections::HashMap<String, u64> {
    state.service_badges()
}

#[tauri::command]
async fn mark_notifications_read(up_to_id: i64, state: State<'_, AppState>) -> Result<(), String> {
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

#[derive(serde::Serialize)]
struct ProxyHttpResponse {
    status: u16,
    content_type: String,
    body: String,
    /// End-to-end response headers (`ETag`, `Cache-Control`, ...), see
    /// `proxy::passthrough_response_headers`.
    headers: Vec<(String, String)>,
}

#[tauri::command]
fn get_ws_proxy_port(state: State<'_, AppState>) -> u16 {
    state.ws_proxy_port.load(Ordering::Relaxed)
}

/// Port and per-launch secret of the loopback media proxy (`media_proxy.rs`).
/// The secret authorizes attachment uploads and deletes; signed media GETs need
/// none. Fails if the proxy could not start.
#[tauri::command]
fn get_media_proxy(state: State<'_, AppState>) -> Result<media_proxy::MediaProxyInfo, String> {
    state
        .media_proxy
        .get()
        .cloned()
        .ok_or_else(|| "media proxy is not running".to_string())
}

#[tauri::command]
async fn proxy_http(
    state: State<'_, AppState>,
    method: String,
    path: String,
    query: Option<String>,
    body: Option<String>,
    content_type: Option<String>,
    headers: Option<Vec<(String, String)>>,
) -> Result<ProxyHttpResponse, String> {
    let local = try_handle_local_route_parts(
        &state,
        &method,
        &path,
        query.as_deref(),
        body.as_deref().map(str::as_bytes),
    )
    .await;
    if let Some((status, ct, body)) = local {
        return Ok(ProxyHttpResponse {
            status,
            content_type: ct,
            body,
            headers: Vec::new(),
        });
    }

    let headers = proxy::proxy_http_request_headers(content_type, headers);
    match proxy_with_refresh(
        &state,
        &method,
        &path,
        query.as_deref(),
        body.map(|b| b.into_bytes()),
        &headers,
    )
    .await
    {
        Ok(resp) => Ok(ProxyHttpResponse {
            status: resp.status,
            content_type: resp.content_type(),
            body: String::from_utf8_lossy(&resp.body).into_owned(),
            headers: proxy::passthrough_response_headers(&resp.headers),
        }),
        Err(e) => {
            if path == "/api/forts" {
                Ok(ProxyHttpResponse {
                    status: 200,
                    content_type: "application/json".to_string(),
                    body: "[]".to_string(),
                    headers: Vec::new(),
                })
            } else {
                Ok(ProxyHttpResponse {
                    status: 502,
                    content_type: "application/json".to_string(),
                    body: serde_json::json!({ "error": e }).to_string(),
                    headers: Vec::new(),
                })
            }
        }
    }
}

// ── Desktop shell commands ──────────────────────────────────────────

/// Raises a native desktop toast; clicking it focuses Scope and emits
/// `workfort://open-route` with `route`. The frontend applies mute/quiet-hours/focus
/// gating before calling this. `silent` suppresses the notification server's
/// own sound when Scope already played the app's notification sound.
/// `critical_id` (store row id) raises a critical toast instead: see
/// [`critical_notify`].
#[tauri::command]
fn show_desktop_notification(
    app: tauri::AppHandle,
    title: String,
    body: Option<String>,
    route: Option<String>,
    silent: Option<bool>,
    critical_id: Option<i64>,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let silent = silent.unwrap_or(false);
        match critical_id {
            Some(id) => critical_notify::show(&app, id, title, body, route, silent),
            None => desktop_notify::show(&app, title, body, route, silent),
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, title, body, route, silent, critical_id);
        Err("desktop notifications are not supported on this platform".into())
    }
}

/// Takes down the pinned toasts of critical notifications (store row ids) that
/// were opened, dismissed or read elsewhere. `none_left` also ends the
/// taskbar's request for attention.
#[tauri::command]
fn close_critical_notifications(app: tauri::AppHandle, ids: Vec<i64>, none_left: bool) {
    #[cfg(desktop)]
    critical_notify::close(&app, &ids, none_left);
    #[cfg(not(desktop))]
    let _ = (app, ids, none_left);
}

/// Opens an http(s) URL in the user's default browser (desktop sign-in; on
/// Android through an `ACTION_VIEW` intent).
#[tauri::command]
async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(url.trim()).map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("only http(s) URLs can be opened".into());
    }
    external_links::open_external_off_main(app, parsed).await
}

/// Stops a pending desktop OIDC loopback listener (sign-in cancelled).
#[tauri::command]
fn cancel_oidc_loopback() {
    loopback::cancel();
}

// ── Last shallow location ───────────────────────────────────────────

fn last_location_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| config::data_dir())
}

/// Returns the shell's last shallow location (`last-location.json`), if any.
#[tauri::command]
fn get_last_location(app: tauri::AppHandle) -> Option<serde_json::Value> {
    last_location::read(&last_location_dir(&app))
}

/// Atomically stores the shell's last shallow location (crash-safe).
#[tauri::command]
async fn set_last_location(
    app: tauri::AppHandle,
    location: serde_json::Value,
) -> Result<(), String> {
    let dir = last_location_dir(&app);
    tauri::async_runtime::spawn_blocking(move || last_location::write(&dir, &location))
        .await
        .map_err(|e| e.to_string())?
}

// ── App entry point ─────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First: the environment as WorkFort got it, for a restart after an update.
    #[cfg(desktop)]
    let launch = binary_update::Launch::record();
    // Before anything spawns threads or a webview (the web process inherits
    // the environment): no solid green <video> frames (#scope#1025).
    #[cfg(target_os = "linux")]
    linux_video::configure();
    #[cfg(target_os = "linux")]
    atk_guard::install();

    #[cfg_attr(mobile, allow(unused_mut))]
    let mut context = tauri::generate_context!();
    #[cfg(desktop)]
    for window in &mut context.config_mut().app.windows {
        window.create = false; // see `create_main_window`
    }

    let builder = tauri::Builder::default();
    // First: a second launch hands its arguments to this instance and exits.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        tray::on_second_instance(app, args);
    }));
    let builder = builder.plugin(tauri_plugin_notification::init());
    #[cfg(desktop)]
    let builder = builder
        .plugin(
            // Its click handler asks for a permission the page doesn't have,
            // and would keep clicks from `external_links.rs`.
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        // Native folder picker for App Store bind volumes (`local_pick_directory`).
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            #[cfg(target_os = "linux")]
            if window.label() == sudo_approval::window::WINDOW {
                if let tauri::WindowEvent::Destroyed = event {
                    sudo_approval::window::on_destroyed(window.app_handle());
                }
            }
            // Closing the main window quits, unless the user chose to keep
            // WorkFort running in the tray or it runs as a background service
            // (`--background`); see `tray.rs`.
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    tray::on_close_requested(window, api);
                }
                tauri::WindowEvent::Focused(true) => binary_update::check(window.app_handle()),
                _ => {}
            }
        });
    builder
        .invoke_handler(tauri::generate_handler![
            auth::login,
            auth::logout,
            auth::get_user,
            auth::get_oidc_session,
            auth::get_mobile_service_credentials,
            auth::save_oidc_config,
            auth::discover_fort,
            auth::start_fort_login,
            auth::start_oidc_login,
            auth::complete_oidc_callback,
            auth::check_oidc_session,
            auth::oidc_logout,
            auth::update_notification_cursor,
            hour_cycle::get_system_hour_cycle,
            time_zone::get_host_time_zone,
            get_ws_proxy_port,
            get_media_proxy,
            proxy_http,
            get_notifications,
            get_service_badges,
            mark_notifications_read,
            get_preference,
            set_preference,
            get_last_location,
            set_last_location,
            open_external_url,
            external_links::open_link,
            show_desktop_notification,
            close_critical_notifications,
            cancel_oidc_loopback,
            #[cfg(desktop)]
            provider_signin::start_provider_sign_in,
            #[cfg(desktop)]
            provider_signin::cancel_provider_sign_in,
            #[cfg(desktop)]
            local::commands::local_preflight,
            #[cfg(desktop)]
            local::commands::local_init,
            #[cfg(desktop)]
            local::commands::local_start,
            #[cfg(desktop)]
            local::commands::local_stop,
            #[cfg(desktop)]
            local::commands::local_status,
            #[cfg(desktop)]
            local::commands::local_logs,
            #[cfg(desktop)]
            local::commands::local_reset,
            #[cfg(desktop)]
            local::commands::local_games,
            #[cfg(desktop)]
            local::commands::local_open_game,
            #[cfg(desktop)]
            local::commands::get_local_stack_updates,
            #[cfg(desktop)]
            local::commands::apply_local_stack_updates,
            #[cfg(desktop)]
            local::commands::local_get_network_config,
            #[cfg(desktop)]
            local::commands::local_apply_network_config,
            #[cfg(desktop)]
            local::commands::local_download_tools,
            #[cfg(desktop)]
            local::commands::local_tools_status,
            #[cfg(desktop)]
            local::commands::local_bootstrap_onboarding_agent,
            #[cfg(desktop)]
            local::commands::local_scan_llm_servers,
            #[cfg(desktop)]
            local::commands::local_wizard_state_get,
            #[cfg(desktop)]
            local::commands::local_wizard_state_set,
            #[cfg(desktop)]
            local::commands::local_quit_policy_get,
            #[cfg(desktop)]
            local::commands::local_quit_policy_set,
            #[cfg(desktop)]
            local::commands::local_app_install,
            #[cfg(desktop)]
            local::commands::local_app_start,
            #[cfg(desktop)]
            local::commands::local_app_stop,
            #[cfg(desktop)]
            local::commands::local_app_list,
            #[cfg(desktop)]
            local::commands::local_app_status,
            #[cfg(desktop)]
            local::commands::local_app_logs,
            #[cfg(desktop)]
            local::commands::local_app_uninstall,
            #[cfg(desktop)]
            local::commands::local_app_oidc_context,
            #[cfg(desktop)]
            local::commands::local_pick_directory,
            #[cfg(desktop)]
            tray::desktop_prefs_get,
            #[cfg(desktop)]
            tray::desktop_prefs_set,
            #[cfg(desktop)]
            tray::set_default_loan_minutes,
            #[cfg(desktop)]
            device_bridge::get_device_bridge_status,
            #[cfg(desktop)]
            device_bridge::set_device_bridge_enabled,
            #[cfg(desktop)]
            device_bridge::lending::lend_device,
            #[cfg(desktop)]
            device_bridge::lending::extend_device_loan,
            #[cfg(desktop)]
            device_bridge::lending::take_back_device,
            #[cfg(desktop)]
            app_log::get_log_file,
            #[cfg(desktop)]
            app_update::get_app_update_state,
            #[cfg(desktop)]
            app_update::check_for_app_update,
            #[cfg(desktop)]
            app_update::dismiss_app_update,
            #[cfg(desktop)]
            binary_update::get_binary_updated,
            #[cfg(desktop)]
            binary_update::restart_workfort,
            #[cfg(not(target_os = "android"))]
            media_download::in_app::list_media_downloads,
            #[cfg(not(target_os = "android"))]
            media_download::in_app::cancel_media_download,
            #[cfg(not(target_os = "android"))]
            media_download::in_app::retry_media_download,
            #[cfg(not(target_os = "android"))]
            media_download::in_app::dismiss_media_download,
            #[cfg(desktop)]
            media_download::in_app::reveal_media_download,
            #[cfg(desktop)]
            hardware_key::commands::hardware_key_open,
            #[cfg(desktop)]
            hardware_key::commands::hardware_key_status,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_summary,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_open,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_can_sign,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_open_device,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_show_device,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_open_jobs,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_show_jobs,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_load_jobs,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_job_off,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_state,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_request,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_show,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_answer,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_dismiss_notice,
            #[cfg(target_os = "linux")]
            sudo_approval::window::sudo_approval_close,
            #[cfg(target_os = "linux")]
            sudo_approval::chime::sudo_approval_chimed,
        ])
        .register_asynchronous_uri_scheme_protocol("tauri", move |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let path = request.uri().path().to_string();
            let use_https = request.uri().scheme_str() == Some("https");
            if should_proxy(&path) {
                tauri::async_runtime::spawn(async move {
                    let Some(state) = app.try_state::<AppState>() else {
                        let resp = Response::builder().status(503).body(Vec::new()).unwrap();
                        responder.respond(resp);
                        return;
                    };
                    handle_request(state.inner().clone(), request, responder).await;
                });
            } else if let Some(asset) = app.asset_resolver().get_for_scheme(path, use_https) {
                let mut builder = Response::builder()
                    .status(200)
                    .header("Content-Type", asset.mime_type)
                    .header("Access-Control-Allow-Origin", "*");
                if let Some(csp) = asset.csp_header {
                    builder = builder.header("Content-Security-Policy", csp);
                }
                responder.respond(builder.body(asset.bytes).unwrap());
            } else {
                responder.respond(Response::builder().status(404).body(Vec::new()).unwrap());
            }
        })
        .setup(move |app| {
            // First, so that everything below can log.
            #[cfg(desktop)]
            app_log::install(app.handle());
            // Resolve data dir inside setup() so Android's Context-backed app_data_dir works cleanly.
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| config::data_dir());
            std::fs::create_dir_all(&data_dir).ok();

            let db_path = data_dir.join("scope.db");
            let db_url = db_path.to_string_lossy().to_string();

            let (state, stored_default) = tauri::async_runtime::block_on(async {
                // Android: the notification service may have opened it already.
                #[cfg(target_os = "android")]
                let store = android_bell::BELL.store(&db_url).await;
                #[cfg(not(target_os = "android"))]
                let store = scope_core::open_store(&db_url).await;
                let store = store.expect("Failed to open SQLite store");
                let state = AppState::new(&api_base_url(), store, data_dir.clone());
                state.hydrate_discovered_services("default");
                if let Err(e) = proxy::start_ws_proxy(state.clone()).await {
                    log::warn!("Failed to start WS proxy: {e}");
                }
                if let Err(e) = media_proxy::start(state.clone()).await {
                    log::warn!("Failed to start media proxy: {e}");
                }
                let stored_default = state.store.get_oidc_session("default").await.ok().flatten();
                (state, stored_default)
            });

            // Hydrate any persisted OIDC Sharkfin session for the default fort.
            if let Some(stored) = stored_default {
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

            // Local WorkFort: only paths here; nothing is probed until the
            // user runs a local_* command (#workfort-product#88).
            #[cfg(desktop)]
            {
                let config_dir = app
                    .path()
                    .app_config_dir()
                    .unwrap_or_else(|_| config::config_dir());
                local::set_config_dir(config_dir.clone());
                // Reads WORKFORT_LOCAL_KEEPERS (testing only) now, and logs it.
                let _ = local::manifest::embedded();
                app.manage(local::commands::LocalState::new(&config_dir));
                app.manage(app_update::AppUpdateManager::new(config_dir.clone()));
                app.manage(launch);
                app.manage(
                    tray::TrayState::new(
                        config_dir.clone(),
                        tray::launched_in_background(std::env::args()),
                    )
                    .with_window(std::env::args().any(|a| a == binary_update::SHOW_FLAG)),
                );
                // USB phone forwarding to cluster VMs / local containers.
                device_bridge::start(app.handle(), state.clone(), config_dir);
            }

            let refresh_state = state.clone();
            #[cfg(desktop)]
            desktop_notify::start(app.handle().clone(), state.clone());
            #[cfg(target_os = "android")]
            android_bell::BELL.attach(app.handle().clone(), state.clone());
            app.manage(state);
            #[cfg(not(target_os = "android"))]
            app.manage(media_download::in_app::Downloads::default());
            // No download runs yet: `.part` files are leftovers of a killed run.
            #[cfg(target_os = "android")]
            media_download::android::sweep(app.handle());
            #[cfg(desktop)]
            tray::install(app.handle());
            #[cfg(desktop)]
            app_update::install(app.handle());
            #[cfg(desktop)]
            binary_update::install(app.handle());
            // After the tray, which shows the open requests.
            #[cfg(target_os = "linux")]
            sudo_approval::start(app.handle());
            #[cfg(desktop)]
            create_main_window(app)?;

            tauri::async_runtime::spawn(async move {
                background_refresh(refresh_state).await;
            });
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(desktop)]
            if let tauri::RunEvent::Exit = _event {
                if binary_update::restarting(_app) {
                    // WorkFort is back in a moment: the quit policy doesn't apply.
                    binary_update::relaunch(_app);
                } else {
                    local::commands::on_exit(_app);
                }
            }
            // Dock icon clicked while the window is hidden in the menu bar.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                tray::show_main(_app);
            }
        });
}

/// Builds the main window from `tauri.conf.json` with the link rules of
/// `external_links.rs`. Those need `AppState` and can only be set on a window
/// that isn't built yet, so on desktop Tauri doesn't create it by itself.
///
/// Linux keeps the undecorated window of `tauri.conf.json` (the shell's top bar
/// is the drag region), and its webview refuses element fullscreen
/// (`webkit_fullscreen.rs`). macOS and Windows get native decorations, so the
/// traffic lights / caption buttons, Windows Snap and the native resize
/// borders work as users expect.
#[cfg(desktop)]
fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    for config in &app.config().app.windows {
        let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?;
        // `--background`: start hidden in the tray without taking focus.
        let builder = if app.state::<tray::TrayState>().start_hidden() {
            builder.visible(false).focused(false)
        } else {
            builder
        };
        #[cfg(not(target_os = "linux"))]
        let builder = builder.decorations(true);
        #[cfg(target_os = "linux")]
        let builder = webkit_extension::install(builder, app.handle());
        let _window = external_links::install(builder, app.handle()).build()?;
        #[cfg(target_os = "linux")]
        webkit_crash::install(&_window);
        #[cfg(target_os = "linux")]
        webkit_fullscreen::install(&_window);
    }
    Ok(())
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

fn extract_stored_role(identity_json: Option<&str>) -> Option<String> {
    let raw = identity_json?;
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()?
        .get("role")
        .and_then(|r| r.as_str())
        .map(|s| s.to_string())
}

/// The fort list entry for a direct OIDC session. `pylon` (when the fort has
/// one) turns on the fort theme; `direct` tells the shell that no `scope-server`
/// pushes service changes, so it keeps polling at the local interval.
fn direct_fort_info(stored: &scope_core::domain::StoredOidcSession) -> serde_json::Value {
    let mut info = serde_json::json!({
        "name": stored.fort_name,
        "local": true,
        "direct": true,
    });
    if let Some(pylon) = fort_theme::pylon_base(stored) {
        info["pylon"] = serde_json::Value::String(pylon);
    }
    info
}

/// The `/api/forts` list of the direct sessions: `default` and the Local
/// WorkFort session `local`, each only when it has a stored session. `None`
/// when there is neither, so the request goes on to the normal route.
fn direct_forts(
    default: Option<&scope_core::domain::StoredOidcSession>,
    local: Option<&scope_core::domain::StoredOidcSession>,
) -> Option<serde_json::Value> {
    let forts: Vec<serde_json::Value> = [default, local]
        .into_iter()
        .flatten()
        .map(direct_fort_info)
        .collect();
    if forts.is_empty() {
        None
    } else {
        Some(serde_json::Value::Array(forts))
    }
}

async fn try_handle_direct_oidc_route_parts(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<&[u8]>,
) -> Option<(u16, String, String)> {
    if path == "/api/forts" {
        let default = state.store.get_oidc_session("default").await.ok().flatten();
        let local = state.store.get_oidc_session("local").await.ok().flatten();
        let forts = direct_forts(default.as_ref(), local.as_ref())?;
        return Some((200, "application/json".to_string(), forts.to_string()));
    }

    if let Some((fort, service, rest)) = proxy::extract_fort_service_path(path) {
        let Ok(Some(stored)) = state.store.get_oidc_session(fort).await else {
            return None;
        };

        match service {
            "theme" if rest == "/" && method.eq_ignore_ascii_case("GET") => {
                return Some(fort_theme::fetch(state, fort, &stored).await);
            }
            "apps" if rest == "/launch" && method.eq_ignore_ascii_case("POST") => {
                return Some(fort_apps::launch(state, fort, &stored, body).await);
            }
            "ceremony-origins" if rest == "/" && method.eq_ignore_ascii_case("GET") => {
                return Some(fort_apps::ceremony_origins(state, fort, &stored).await);
            }
            // A game in Local WorkFort needs a route; its first Play makes it.
            "routes" if fort == "local" => {
                return fort_apps::routes(state, fort, &stored, method, &rest, query, body).await;
            }
            "browser-checks" => {
                return fort_apps::browser_checks(state, fort, &stored, method, &rest, body).await;
            }
            "admin" => {
                // The raw path: `..%2F` or `%2e%2e` fail the service-name check.
                return fort_admin::handle(state, fort, &stored, method, &rest, query, body).await;
            }
            "services" => {
                let role = extract_stored_role(stored.identity_json.as_deref());
                let cached = scope_core::domain::filter_services_for_role(
                    auth::refresh_fort_services(state, fort).await,
                    role.as_deref(),
                );
                let services_json = if cached.is_empty() {
                    serde_json::json!([{
                        "name": "sharkfin",
                        "label": "Sharkfin",
                        "route": "/chat",
                        "base_url": stored.server_url,
                        "ui": true,
                        "connected": true,
                        "display": "nav",
                        "ws_paths": ["/ws"]
                    }])
                } else {
                    serde_json::to_value(&cached).unwrap_or_else(|_| serde_json::json!([]))
                };
                return Some((
                    200,
                    "application/json".to_string(),
                    serde_json::json!({
                        "fort": stored.fort_name,
                        "services": services_json,
                        "conflicts": []
                    })
                    .to_string(),
                ));
            }
            "session" => {
                let authenticated = stored
                    .session_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty());
                let role = if authenticated {
                    extract_stored_role(stored.identity_json.as_deref())
                } else {
                    None
                };
                return Some((
                    200,
                    "application/json".to_string(),
                    serde_json::json!({
                        "authenticated": authenticated,
                        "role": role,
                    })
                    .to_string(),
                ));
            }
            "notifications" => {
                let notifications = state
                    .store
                    .list_notifications(50, None)
                    .await
                    .unwrap_or_default();
                let unread = state.store.unread_count().await.unwrap_or(0);
                return Some((
                    200,
                    "application/json".to_string(),
                    serde_json::json!({
                        "notifications": notifications,
                        "unread": unread
                    })
                    .to_string(),
                ));
            }
            _ => {}
        }
    }

    None
}

/// Answers a request from local state when possible: the bell endpoints on
/// desktop and Android, then the direct OIDC fort routes.
async fn try_handle_local_route_parts(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<&[u8]>,
) -> Option<(u16, String, String)> {
    #[cfg(any(desktop, target_os = "android"))]
    if let Some(resp) = bell_routes::handle(state.store.as_ref(), method, path, query, body).await {
        return Some(resp);
    }
    try_handle_direct_oidc_route_parts(state, method, path, query, body).await
}

async fn try_handle_local_route(
    state: &AppState,
    request: &Request<Vec<u8>>,
) -> Option<Response<Vec<u8>>> {
    let uri = request.uri();
    let (status, ct, body) = try_handle_local_route_parts(
        state,
        request.method().as_str(),
        uri.path(),
        uri.query(),
        Some(request.body()),
    )
    .await?;
    Some(
        Response::builder()
            .status(status)
            .header("Content-Type", ct)
            .header("Access-Control-Allow-Origin", "*")
            .body(body.into_bytes())
            .unwrap(),
    )
}

async fn handle_request(state: AppState, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let uri = request.uri().clone();
    let path = uri.path();

    if !should_proxy(path) {
        let resp = Response::builder().status(404).body(Vec::new()).unwrap();
        responder.respond(resp);
        return;
    }

    if let Some(resp) = try_handle_local_route(&state, &request).await {
        responder.respond(resp);
        return;
    }

    let method = request.method().as_str();
    let query = uri.query();
    let headers = proxy::forwardable_request_headers(
        request
            .headers()
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_bytes())),
    );
    let body = if request.body().is_empty() {
        None
    } else {
        Some(request.body().clone())
    };

    match proxy_with_refresh(&state, method, path, query, body, &headers).await {
        Ok(resp) => {
            let mut builder = Response::builder().status(resp.status);
            for (k, v) in proxy::passthrough_response_headers(&resp.headers) {
                builder = builder.header(k, v);
            }
            if !resp
                .headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            {
                builder = builder.header("Content-Type", "application/octet-stream");
            }
            let resp = builder
                .header("Access-Control-Allow-Origin", "*")
                .body(resp.body)
                .unwrap_or_else(|e| {
                    log::warn!("proxy response build failed: {e}");
                    Response::builder().status(502).body(Vec::new()).unwrap()
                });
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

#[cfg(test)]
mod tests {
    use super::*;

    fn session(pylon: Option<&str>) -> scope_core::domain::StoredOidcSession {
        serde_json::from_value(serde_json::json!({
            "fort_name": "home", "server_url": "https://chat.example.com",
            "issuer_url": "https://id.example.com", "client_id": "c",
            "redirect_uri": "r", "pylon_url": pylon,
        }))
        .unwrap()
    }

    fn named(name: &str) -> scope_core::domain::StoredOidcSession {
        let mut s = session(None);
        s.fort_name = name.to_string();
        s
    }

    #[test]
    fn direct_forts_lists_default_and_local_sessions() {
        let (d, l) = (named("home"), named("local"));
        assert_eq!(direct_forts(None, None), None);
        let names = |v: Option<serde_json::Value>| -> Vec<String> {
            v.unwrap()
                .as_array()
                .unwrap()
                .iter()
                .map(|f| f["name"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(names(direct_forts(Some(&d), None)), ["home"]);
        assert_eq!(names(direct_forts(None, Some(&l))), ["local"]);
        assert_eq!(names(direct_forts(Some(&d), Some(&l))), ["home", "local"]);
    }

    #[test]
    fn direct_fort_info_names_pylon_when_set() {
        assert_eq!(
            direct_fort_info(&session(Some("https://fort.example.com/"))),
            serde_json::json!({
                "name": "home", "local": true, "direct": true,
                "pylon": "https://fort.example.com",
            })
        );
        for pylon in [None, Some(""), Some("  ")] {
            assert_eq!(
                direct_fort_info(&session(pylon)),
                serde_json::json!({ "name": "home", "local": true, "direct": true })
            );
        }
    }
}
