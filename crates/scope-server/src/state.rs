use std::collections::HashMap;
use std::sync::Arc;

use scope_core::domain::session::FortTokens;
use scope_core::domain::{Notification, NotificationsRead, Store, TrackedService};
use scope_core::infra::discovery::ServiceDiscovery;
use scope_core::infra::proxy::ProxyHandler;
use tokio::sync::{broadcast, Mutex};

pub struct AppState {
    pub store: Arc<dyn Store>,
    pub discovery: Arc<ServiceDiscovery>,
    pub notify_tx: broadcast::Sender<Notification>,
    /// Notifications marked read outside the bell panel (upstream dismiss, click).
    pub read_tx: broadcast::Sender<NotificationsRead>,
    pub services_tx: broadcast::Sender<Vec<TrackedService>>,
    pub proxy: ProxyHandler,
    pub tokens: Mutex<HashMap<String, FortTokens>>,
    /// Passport URL per fort, set when Pylon returns a passport_url redirect.
    pub passport_urls: Mutex<HashMap<String, String>>,
}
