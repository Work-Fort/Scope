//! Desktop notification feed (Linux / macOS / Windows).
//!
//! While Scope Desktop runs, keep one Sharkfin `/notifications/subscribe`
//! WebSocket open for the default fort's stored OIDC session. Each delivery is
//! persisted by `NotificationSubscriber` and forwarded to the webview as a
//! Tauri event; the frontend owns display policy (mute, quiet hours, window
//! focus) and raises the native notification through `tauri-plugin-notification`.
//!
//! Android keeps its own foreground service (`SharkfinNotificationService`),
//! so this module is only started on desktop.

use std::time::Duration;

use scope_core::infra::discovery::notifications::{NotificationSubscriber, SubscribeOptions};
use serde::Serialize;
use tauri::Emitter;

use crate::proxy::AppState;

/// Tauri event carrying one notification to the frontend.
pub const NOTIFICATION_EVENT: &str = "workfort://notification";

const FORT: &str = "default";
const NO_SESSION_RECHECK: Duration = Duration::from_secs(10);
const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A connection that lived this long resets the backoff.
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize)]
pub struct DesktopNotification {
    pub id: Option<i64>,
    pub service: String,
    pub title: String,
    pub body: Option<String>,
    pub urgency: scope_core::domain::Urgency,
    pub route: Option<String>,
    pub channel: Option<String>,
    pub from: Option<String>,
    pub created_at: String,
}

/// Builds the subscribe URL base, matching the Android service's query
/// (`full_body=true`, `delay=45s` so messages read elsewhere are not re-announced).
pub fn subscribe_url(server_url: &str) -> String {
    let clean = server_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = clean.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = clean.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if clean.starts_with("wss://") || clean.starts_with("ws://") {
        clean.to_string()
    } else {
        format!("wss://{clean}")
    };
    format!("{ws_base}/notifications/subscribe?full_body=true&delay=45s")
}

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// Spawns the supervisor loop. It ends with the process (no tray / daemon).
pub fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: AppState) {
    tauri::async_runtime::spawn(async move {
        let subscriber = NotificationSubscriber::new(state.store.clone());
        let mut backoff = MIN_BACKOFF;
        loop {
            let session = state.store.get_oidc_session(FORT).await.ok().flatten();
            let Some(session) = session else {
                tokio::time::sleep(NO_SESSION_RECHECK).await;
                continue;
            };
            let Some(token) = session.session_token.clone().filter(|t| !t.is_empty()) else {
                tokio::time::sleep(NO_SESSION_RECHECK).await;
                continue;
            };

            let since = (session.last_notification_id > 0).then_some(session.last_notification_id);
            let opts = SubscribeOptions {
                since,
                ..SubscribeOptions::default()
            };
            let url = subscribe_url(&session.server_url);
            let emitter = app.clone();
            let cursor_store = state.store.clone();
            let started = std::time::Instant::now();

            let result = subscriber
                .subscribe_with_options("sharkfin", &url, Some(&token), opts, move |delivery| {
                    // Persist the replay cursor per delivery so a quit mid-stream
                    // does not re-announce old messages on the next launch.
                    if let Some(id) = delivery.external_id {
                        let store = cursor_store.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = store.update_last_notification_id(FORT, id).await;
                        });
                    }
                    let n = delivery.notification;
                    let payload = DesktopNotification {
                        id: delivery.external_id,
                        service: n.service,
                        title: n.title,
                        body: n.body,
                        urgency: n.urgency,
                        route: n.route,
                        channel: delivery.channel,
                        from: delivery.from,
                        created_at: n.created_at.to_rfc3339(),
                    };
                    if let Err(e) = emitter.emit(NOTIFICATION_EVENT, payload) {
                        log::warn!("failed to emit desktop notification: {e}");
                    }
                })
                .await;

            match result {
                Ok(max_id) => {
                    if let Some(max_id) = max_id.filter(|id| Some(*id) != since) {
                        let _ = state.store.update_last_notification_id(FORT, max_id).await;
                    }
                }
                Err(e) => log::warn!("desktop notification stream error: {e}"),
            }

            if started.elapsed() >= HEALTHY_CONNECTION {
                backoff = MIN_BACKOFF;
            }
            tokio::time::sleep(backoff).await;
            backoff = next_backoff(backoff);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_subscribe_urls() {
        assert_eq!(
            subscribe_url("https://chat.example.com/"),
            "wss://chat.example.com/notifications/subscribe?full_body=true&delay=45s"
        );
        assert_eq!(
            subscribe_url("http://localhost:16000"),
            "ws://localhost:16000/notifications/subscribe?full_body=true&delay=45s"
        );
        assert_eq!(
            subscribe_url("chat.example.com"),
            "wss://chat.example.com/notifications/subscribe?full_body=true&delay=45s"
        );
    }

    #[test]
    fn backoff_is_capped() {
        let mut b = MIN_BACKOFF;
        for _ in 0..10 {
            b = next_backoff(b);
        }
        assert_eq!(b, MAX_BACKOFF);
    }
}
