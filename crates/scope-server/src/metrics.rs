//! `GET /v1/health` and the optional Prometheus `/metrics` listener.
//!
//! `/v1/health` lives on the main router, unauthenticated, and reports only
//! scope-server's own liveness (the local store): upstream Pylon or fort
//! outages never turn it unhealthy. `/metrics` is served on a separate
//! plain-HTTP listener, off unless `SCOPE_METRICS_LISTEN_ADDR` or
//! `--metrics-listen-addr` is set, so it can be scraped over loopback or VPN
//! without passing through public reverse proxies.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};

use crate::state::AppState;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Environment variable naming the `/metrics` listen address.
pub const METRICS_ENV: &str = "SCOPE_METRICS_LISTEN_ADDR";
/// Command-line flag naming the `/metrics` listen address (wins over the env).
pub const METRICS_FLAG: &str = "--metrics-listen-addr";

const PROMETHEUS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// `status_class` label values of `scope_server_proxy_requests_total`.
const STATUS_CLASSES: [&str; 5] = ["2xx", "3xx", "4xx", "5xx", "error"];

/// Process-wide operational counters and gauges.
#[derive(Default)]
pub struct Metrics {
    store_up: AtomicI64,
    shell_ws_connections: AtomicI64,
    /// Indexed like [`STATUS_CLASSES`].
    proxy_requests: [AtomicU64; 5],
}

/// Marks a proxied response the proxy produced itself because the backend
/// could not be reached or resolved (counted as `status_class="error"`).
#[derive(Clone, Copy, Debug)]
pub struct ProxyFailure;

impl Metrics {
    pub fn set_store_up(&self, up: bool) {
        self.store_up.store(i64::from(up), Ordering::Relaxed);
    }

    /// Counts one open `/ws/shell` connection until the guard is dropped.
    pub fn shell_ws_connection(self: &Arc<Self>) -> ShellWsGuard {
        self.shell_ws_connections.fetch_add(1, Ordering::Relaxed);
        ShellWsGuard(Arc::clone(self))
    }

    /// Records one `/forts/{fort}/api/*` proxy request by its outcome.
    pub fn record_proxy(&self, status: StatusCode, failed: bool) {
        let idx = if failed {
            4
        } else {
            match status.as_u16() {
                // 101 Switching Protocols: a successful WS upgrade.
                100..=299 => 0,
                300..=399 => 1,
                400..=499 => 2,
                _ => 3,
            }
        };
        self.proxy_requests[idx].fetch_add(1, Ordering::Relaxed);
    }

    /// Prometheus text exposition (format 0.0.4).
    pub fn render(&self, discovery_errors: u64) -> String {
        let mut out = String::new();
        family(
            &mut out,
            "scope_server_build_info",
            "gauge",
            "scope-server build information.",
        );
        let _ = writeln!(out, "scope_server_build_info{{version=\"{VERSION}\"}} 1");

        family(
            &mut out,
            "scope_server_store_up",
            "gauge",
            "Whether the local store answered its last liveness check (1) or not (0).",
        );
        let _ = writeln!(
            out,
            "scope_server_store_up {}",
            self.store_up.load(Ordering::Relaxed)
        );

        family(
            &mut out,
            "scope_server_shell_ws_connections",
            "gauge",
            "Open /ws/shell connections.",
        );
        let _ = writeln!(
            out,
            "scope_server_shell_ws_connections {}",
            self.shell_ws_connections.load(Ordering::Relaxed)
        );

        family(
            &mut out,
            "scope_server_proxy_requests_total",
            "counter",
            "Requests proxied under /forts/{fort}/api/, by response status class.",
        );
        for (class, count) in STATUS_CLASSES.iter().zip(&self.proxy_requests) {
            let _ = writeln!(
                out,
                "scope_server_proxy_requests_total{{status_class=\"{class}\"}} {}",
                count.load(Ordering::Relaxed)
            );
        }

        family(
            &mut out,
            "scope_server_discovery_errors_total",
            "counter",
            "Failed Pylon service discovery refreshes.",
        );
        let _ = writeln!(
            out,
            "scope_server_discovery_errors_total {discovery_errors}"
        );
        out
    }
}

fn family(out: &mut String, name: &str, kind: &str, help: &str) {
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} {kind}");
}

/// Decrements the shell WS gauge on drop.
pub struct ShellWsGuard(Arc<Metrics>);

impl Drop for ShellWsGuard {
    fn drop(&mut self) {
        self.0.shell_ws_connections.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Pings the store and updates `scope_server_store_up`.
async fn check_store(state: &AppState) -> Result<(), String> {
    let result = state.store.ping().await.map_err(|e| e.to_string());
    state.metrics.set_store_up(result.is_ok());
    result
}

/// GET /v1/health — unauthenticated liveness of scope-server itself.
pub async fn health(State(state): State<Arc<AppState>>) -> Response {
    let (status, code, store) = match check_store(&state).await {
        Ok(()) => ("ok", StatusCode::OK, serde_json::json!({ "status": "ok" })),
        Err(e) => {
            log::warn!("health: store check failed: {e}");
            (
                "unhealthy",
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::json!({ "status": "unhealthy", "error": e }),
            )
        }
    };
    (
        code,
        Json(serde_json::json!({
            "status": status,
            "version": VERSION,
            "checks": { "store": store },
        })),
    )
        .into_response()
}

/// GET /metrics — Prometheus text exposition.
pub async fn metrics(State(state): State<Arc<AppState>>) -> Response {
    let _ = check_store(&state).await;
    let body = state.metrics.render(state.discovery.errors_total());
    ([(header::CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)], body).into_response()
}

/// Router of the separate metrics listener.
pub fn metrics_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/metrics", get(metrics))
        .with_state(state)
}

/// Middleware counting proxied fort API requests by outcome.
pub async fn track_proxy(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let resp = next.run(req).await;
    let failed = resp.extensions().get::<ProxyFailure>().is_some();
    state.metrics.record_proxy(resp.status(), failed);
    resp
}

/// The metrics listen address from `--metrics-listen-addr <addr>` /
/// `--metrics-listen-addr=<addr>` or, failing that, `SCOPE_METRICS_LISTEN_ADDR`.
/// `None` (listener disabled) when neither is set or the value is blank.
pub fn metrics_listen_addr<I>(args: I, env: Option<String>) -> Option<String>
where
    I: IntoIterator<Item = String>,
{
    let mut args = args.into_iter();
    let mut flag = None;
    while let Some(arg) = args.next() {
        if arg == METRICS_FLAG {
            flag = args.next();
        } else if let Some(v) = arg
            .strip_prefix(METRICS_FLAG)
            .and_then(|r| r.strip_prefix('='))
        {
            flag = Some(v.to_string());
        }
    }
    flag.or(env)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests;
