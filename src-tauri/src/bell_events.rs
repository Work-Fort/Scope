//! Tauri events that keep the shell's bell in step with the local store.
//!
//! Sent by the desktop notification feed ([`crate::desktop_notify`]) and, on
//! Android, for the frames of the foreground service ([`crate::android_bell`]).
//! They identify notifications by store row id, like the bell's HTTP endpoints
//! ([`crate::bell_routes`]), and are emitted after the store has the change.

use scope_core::domain::NotificationsRead;
use scope_core::infra::discovery::notifications::SubscriberEvent;
use serde::Serialize;
use tauri::Emitter;

use crate::proxy::AppState;

/// Tauri event carrying one notification to the frontend.
pub const NOTIFICATION_EVENT: &str = "workfort://notification";

/// Tauri event carrying the store row ids that were marked read because the
/// messages were read in Sharkfin.
pub const NOTIFICATIONS_READ_EVENT: &str = "workfort://notifications-read";

#[derive(Debug, Clone, Serialize)]
pub struct BellNotification {
    /// Store row id (not the Sharkfin message id); `None` if storing it failed.
    pub id: Option<i64>,
    pub service: String,
    pub title: String,
    pub body: Option<String>,
    pub urgency: scope_core::domain::Urgency,
    pub route: Option<String>,
    /// Upstream message id, as in `/api/notifications`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<i64>,
    pub channel: Option<String>,
    pub from: Option<String>,
    pub created_at: String,
    /// Sound key the sender asked for (`workfort.common.v1.Notification.sound`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<String>,
    /// Only for the bell: something else already alerts the user about it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub quiet: bool,
}

/// A change the bell must show.
#[derive(Debug, Clone)]
pub enum BellEvent {
    Notification(Box<BellNotification>),
    Read(NotificationsRead),
    /// A service's app badge count (`{"type":"badge","count":N}`).
    Badge {
        service: String,
        count: u64,
    },
}

impl From<SubscriberEvent> for BellEvent {
    fn from(event: SubscriberEvent) -> Self {
        match event {
            SubscriberEvent::Notification(delivery) => {
                let n = delivery.notification;
                Self::Notification(Box::new(BellNotification {
                    id: n.id,
                    service: n.service,
                    title: n.title,
                    body: n.body,
                    urgency: n.urgency,
                    route: n.route,
                    source_id: n.source_id,
                    channel: delivery.channel,
                    from: delivery.from,
                    created_at: n.created_at.to_rfc3339(),
                    sound: n.sound,
                    quiet: false,
                }))
            }
            SubscriberEvent::Dismissed(dismissed) => Self::Read(dismissed.read),
            SubscriberEvent::Badge { service, count } => Self::Badge { service, count },
        }
    }
}

/// Hands a change to the webview.
pub fn emit<R: tauri::Runtime>(app: &tauri::AppHandle<R>, state: &AppState, event: BellEvent) {
    let result = match event {
        BellEvent::Notification(n) => app.emit(NOTIFICATION_EVENT, n),
        BellEvent::Read(read) => app.emit(NOTIFICATIONS_READ_EVENT, read),
        BellEvent::Badge { service, count } => {
            if state.set_service_badge(&service, count) {
                crate::proxy::emit_service_badge(app, &service, count);
            }
            return;
        }
    };
    if let Err(e) = result {
        log::warn!("failed to emit bell event: {e}");
    }
}
