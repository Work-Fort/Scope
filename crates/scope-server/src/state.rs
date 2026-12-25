use std::collections::HashMap;
use std::sync::Arc;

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
    /// Current per-service app badge counts (`{"type":"badge"}` frames).
    pub badges: Badges,
    /// Badge count changes, pushed to shell WS clients as `service_badge`.
    pub badge_tx: broadcast::Sender<ServiceBadge>,
    pub proxy: ProxyHandler,
    /// Passport JWTs, per session and per fort for background work.
    pub tokens: Mutex<crate::tokens::TokenCache>,
    /// The sign-in service (Passport) URL per fort: the configured one, else the
    /// `passport_url` Pylon names. The only source for it: a service that calls
    /// itself `auth` is not the sign-in service.
    pub passport_urls: Mutex<HashMap<String, String>>,
    /// Prometheus counters and gauges (`/metrics`).
    pub metrics: Arc<crate::metrics::Metrics>,
}

/// Per-service open-action counts; a sync mutex so the (sync) subscriber
/// callback can update it.
pub type Badges = Arc<std::sync::Mutex<HashMap<String, u64>>>;

/// One service's app badge count.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ServiceBadge {
    pub service: String,
    pub count: u64,
}

/// What a notification subscriber's events are forwarded to.
#[derive(Clone)]
pub struct SubscriberSinks {
    pub notify_tx: broadcast::Sender<Notification>,
    pub read_tx: broadcast::Sender<NotificationsRead>,
    pub badges: Badges,
    pub badge_tx: broadcast::Sender<ServiceBadge>,
}

impl AppState {
    pub fn subscriber_sinks(&self) -> SubscriberSinks {
        SubscriberSinks {
            notify_tx: self.notify_tx.clone(),
            read_tx: self.read_tx.clone(),
            badges: Arc::clone(&self.badges),
            badge_tx: self.badge_tx.clone(),
        }
    }

    /// A snapshot of the non-zero badge counts.
    pub fn badge_snapshot(&self) -> HashMap<String, u64> {
        self.badges
            .lock()
            .map(|b| {
                b.iter()
                    .filter(|(_, c)| **c > 0)
                    .map(|(k, v)| (k.clone(), *v))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Clears a service's badge (service gone or offline), pushing `count: 0`
    /// when it had one.
    pub fn clear_badge(&self, service: &str) {
        set_badge(&self.badges, &self.badge_tx, service, 0);
    }
}

/// Stores a service's badge count and broadcasts it when it changed.
pub fn set_badge(
    badges: &Badges,
    badge_tx: &broadcast::Sender<ServiceBadge>,
    service: &str,
    count: u64,
) {
    let changed = {
        let Ok(mut map) = badges.lock() else {
            return;
        };
        let prev = if count == 0 {
            map.remove(service).unwrap_or(0)
        } else {
            map.insert(service.to_string(), count).unwrap_or(0)
        };
        prev != count
    };
    if changed {
        let _ = badge_tx.send(ServiceBadge {
            service: service.to_string(),
            count,
        });
    }
}
