use std::collections::HashMap;
use std::sync::Arc;

use scope_core::domain::{Owner, Store, TrackedService};
use scope_core::infra::discovery::ServiceDiscovery;
use scope_core::infra::proxy::ProxyHandler;
use tokio::sync::{broadcast, Mutex};

pub struct AppState {
    /// Notifications, preferences and replay cursors belong to a user: reach
    /// them through [`Caller::store`](crate::session::Caller::store) only.
    pub store: Arc<dyn Store>,
    pub discovery: Arc<ServiceDiscovery>,
    pub services_tx: broadcast::Sender<Vec<TrackedService>>,
    /// The users connected to `/ws/shell`, with their events and streams.
    pub users: crate::users::Users,
    pub proxy: ProxyHandler,
    /// Asks the sign-in service (see [`sign_in_client`](crate::routes::proxy::sign_in_client)).
    pub sign_in: reqwest::Client,
    /// Passport JWTs, per session and per fort for background work.
    pub tokens: Mutex<crate::tokens::TokenCache>,
    /// The sign-in service (Passport) URL per fort: the configured one, else the
    /// `passport_url` Pylon names. The only source for it: a service that calls
    /// itself `auth` is not the sign-in service.
    pub passport_urls: Mutex<HashMap<String, String>>,
    /// The origin browsers open Scope at (`public_origin`), if configured.
    pub public_origin: Option<String>,
    /// Prometheus counters and gauges (`/metrics`).
    pub metrics: Arc<crate::metrics::Metrics>,
}

impl AppState {
    /// Closes the shell connections and notification streams of `owner`, and of
    /// any user connected with `cookie`, and forgets the tokens of their sessions.
    pub async fn end_user(&self, owner: Option<&Owner>, cookie: Option<&str>) {
        let cookies = self.users.end(owner, cookie);
        let mut tokens = self.tokens.lock().await;
        for cookie in cookies.iter().map(String::as_str).chain(cookie) {
            tokens.forget(cookie);
        }
    }
}
