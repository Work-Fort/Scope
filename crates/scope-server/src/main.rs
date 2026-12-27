use std::sync::Arc;

use axum::{
    middleware::from_fn_with_state,
    routing::{any, get, post},
    Router,
};
use tokio::sync::{broadcast, Mutex};
use tower_http::services::{ServeDir, ServeFile};

mod metrics;
mod notifications;
mod routes;
mod state;
mod tokens;

use state::AppState;

#[tokio::main]
async fn main() {
    env_logger::init();

    // Load config
    let config = scope_core::config::Config::load().unwrap_or_else(|e| {
        log::error!("Failed to load config: {e}");
        std::process::exit(1);
    });

    let listen_addr = config.listen.clone();

    // Open store
    let store = scope_core::open_store(&config.database)
        .await
        .unwrap_or_else(|e| {
            log::error!("Failed to open database: {e}");
            std::process::exit(1);
        });

    // Sign-in services set in the config; Pylon never overrides these.
    let configured_passports = config.passport_urls();

    // Seed forts from config into store
    for fort in config.into_forts() {
        if let Err(e) = store.upsert_fort(&fort).await {
            log::warn!("Failed to seed fort {}: {e}", fort.name);
        }
    }

    // Create discovery and notification broadcast
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    let (notify_tx, _) = broadcast::channel(256);
    let (read_tx, _) = broadcast::channel(256);
    let (services_tx, _) = broadcast::channel::<Vec<scope_core::domain::TrackedService>>(16);

    let proxy = scope_core::infra::proxy::ProxyHandler::new();

    let state = Arc::new(AppState {
        store,
        discovery,
        notify_tx,
        read_tx,
        services_tx,
        badges: Default::default(),
        badge_tx: tokio::sync::broadcast::channel(64).0,
        proxy,
        tokens: Default::default(),
        passport_urls: Mutex::new(configured_passports.clone()),
        metrics: Default::default(),
    });
    state.metrics.set_store_up(state.store.ping().await.is_ok());

    let app = build_app(Arc::clone(&state), "web/shell/dist");

    // Optional Prometheus listener, off unless configured.
    let metrics_addr = metrics::metrics_listen_addr(
        std::env::args().skip(1),
        std::env::var(metrics::METRICS_ENV).ok(),
    );
    if let Some(addr) = metrics_addr {
        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .unwrap_or_else(|e| {
                log::error!("Failed to bind metrics listener {addr}: {e}");
                std::process::exit(1);
            });
        log::info!("scope-server metrics listening on {addr}");
        let router = metrics::metrics_router(Arc::clone(&state));
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router).await {
                log::error!("metrics listener failed: {e}");
            }
        });
    }

    // Start discovery polling
    {
        let forts = state.store.list_forts().await.unwrap_or_default();
        if forts.len() > 1 {
            log::warn!(
                "scope-server supports one fort, but {} are configured. Using '{}'.",
                forts.len(),
                forts[0].name
            );
        }
        let fort = match forts.into_iter().next() {
            Some(f) => f,
            None => {
                log::error!("no forts configured");
                std::process::exit(1);
            }
        };

        // Notification streams for every service advertising a
        // `notification_path`, reconciled as discovery changes.
        notifications::start(Arc::clone(&state), fort.name.clone());

        let state_clone = Arc::clone(&state);
        let fort_clone = fort.clone();
        let passport_configured = configured_passports.contains_key(&fort.name);

        if fort.local {
            tokio::spawn(async move {
                loop {
                    let prev = state_clone.discovery.services().await;
                    if fort_clone.pylon.is_some() {
                        let token = state_clone.tokens.lock().await.background(&fort_clone.name);
                        let result = state_clone
                            .discovery
                            .probe_and_merge_pylon(&fort_clone, token.as_deref())
                            .await;
                        if let Some(url) = result {
                            if url == "__expired__" {
                                state_clone
                                    .tokens
                                    .lock()
                                    .await
                                    .reject_background(&fort_clone.name);
                                log::info!("cleared expired pylon token for '{}'", fort_clone.name);
                            } else if !passport_configured {
                                state_clone.passport_urls.lock().await.insert(
                                    fort_clone.name.clone(),
                                    url.trim_end_matches('/').to_string(),
                                );
                            }
                        }
                    } else {
                        state_clone.discovery.probe_all(&fort_clone).await;
                    }
                    if state_clone.discovery.has_changed_since(&prev).await {
                        let _ = state_clone
                            .services_tx
                            .send(state_clone.discovery.services().await);
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                }
            });
        } else {
            tokio::spawn(async move {
                loop {
                    let prev = state_clone.discovery.services().await;
                    let token = state_clone.tokens.lock().await.background(&fort_clone.name);
                    let result = state_clone
                        .discovery
                        .fetch_from_pylon(&fort_clone, token.as_deref())
                        .await;
                    if let Some(url) = result {
                        if url == "__expired__" {
                            state_clone
                                .tokens
                                .lock()
                                .await
                                .reject_background(&fort_clone.name);
                            log::info!("cleared expired pylon token for '{}'", fort_clone.name);
                        } else if !passport_configured {
                            state_clone.passport_urls.lock().await.insert(
                                fort_clone.name.clone(),
                                url.trim_end_matches('/').to_string(),
                            );
                            log::info!(
                                "pylon requires auth via {url} for fort '{}'",
                                fort_clone.name
                            );
                        }
                    }
                    if state_clone.discovery.has_changed_since(&prev).await {
                        let _ = state_clone
                            .services_tx
                            .send(state_clone.discovery.services().await);
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(120)).await;
                }
            });
        }
    }

    // Start server
    log::info!("scope-server listening on {listen_addr}");
    let listener = tokio::net::TcpListener::bind(&listen_addr)
        .await
        .unwrap_or_else(|e| {
            log::error!("Failed to bind {listen_addr}: {e}");
            std::process::exit(1);
        });
    axum::serve(listener, app).await.unwrap();
}

/// The main HTTP router. `/v1/health` and the API routes are mounted before
/// the SPA fallback (static files from `spa_dir`, `index.html` otherwise).
fn build_app(state: Arc<AppState>, spa_dir: &str) -> Router {
    let spa =
        ServeDir::new(spa_dir).not_found_service(ServeFile::new(format!("{spa_dir}/index.html")));
    let track = || from_fn_with_state(Arc::clone(&state), metrics::track_proxy);

    Router::new()
        .route("/v1/health", get(metrics::health))
        .route("/ws/shell", get(routes::shell_ws::shell_ws_handler))
        .route("/api/forts", get(routes::api::list_forts))
        .route("/api/session", get(routes::api::session))
        .route("/api/services", get(routes::api::list_services))
        .route("/api/notifications", get(routes::api::list_notifications))
        .route("/api/notifications/read", post(routes::api::mark_read))
        .route(
            "/api/notifications/{id}/read",
            post(routes::api::mark_one_read),
        )
        .route(
            "/api/preferences/{service}",
            get(routes::api::get_preference).put(routes::api::set_preference),
        )
        // Fort-scoped scope-server endpoints (must be before proxy catch-all)
        .route(
            "/forts/{fort}/api/services",
            get(routes::api::fort_services),
        )
        .route("/forts/{fort}/api/session", get(routes::api::fort_session))
        .route(
            "/forts/{fort}/api/theme",
            get(routes::proxy::fort_theme).layer(track()),
        )
        .route(
            "/forts/{fort}/api/ceremony-origins",
            get(routes::proxy::ceremony_origins).layer(track()),
        )
        .route(
            "/forts/{fort}/api/apps/launch",
            post(routes::proxy::launch_app).layer(track()),
        )
        .route(
            "/forts/{fort}/api/admin/services",
            any(routes::proxy::admin_services).layer(track()),
        )
        .route(
            "/forts/{fort}/api/admin/services/{*rest}",
            any(routes::proxy::admin_services).layer(track()),
        )
        .route(
            "/forts/{fort}/ws/{*rest}",
            any(routes::proxy::ws_proxy_handler),
        )
        // HTTP proxy (catch-all for everything else under /forts)
        // WS upgrades are detected inside the handler
        .route(
            "/forts/{fort}/api/{*rest}",
            any(routes::proxy::proxy_handler).layer(track()),
        )
        // SPA fallback (must be last)
        .fallback_service(spa)
        .with_state(state)
}

#[cfg(test)]
mod app_tests;
