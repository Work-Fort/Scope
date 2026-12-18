//! Desktop notification feed (Linux / macOS / Windows).
//!
//! While Scope Desktop runs, keep one Sharkfin `/notifications/subscribe`
//! WebSocket open for the default fort's stored OIDC session. Each delivery is
//! persisted by `NotificationSubscriber` and forwarded to the webview as a
//! Tauri event, as are the rows a Sharkfin `dismiss` frame marked read. Both
//! events identify notifications by store row id, like the bell's HTTP
//! endpoints ([`crate::bell_routes`]). The frontend owns display policy (mute, quiet hours, window
//! focus) and asks Rust to raise the native toast via [`show`].
//!
//! On Linux the toast is raised with `notify-rust` and a freedesktop `default`
//! action, so clicking it focuses the main window and emits
//! [`OPEN_ROUTE_EVENT`] with the notification's route (the shell turns that
//! into a `workfort:open-route` window event, as Android's `MainActivity` does).
//! Elsewhere it falls back to `tauri-plugin-notification`.
//!
//! Android keeps its own foreground service (`SharkfinNotificationService`),
//! so this module is only started on desktop.

use std::sync::Arc;
use std::time::Duration;

use scope_core::domain::{NotificationsRead, Store, StoredOidcSession};
use scope_core::infra::discovery::notifications::{
    NotificationSubscriber, SubscribeOptions, SubscriberEvent,
};
use serde::Serialize;
use tauri::Emitter;
#[cfg(any(target_os = "linux", test))]
use tauri::Manager;

use crate::proxy::AppState;

/// Tauri event carrying one notification to the frontend.
pub const NOTIFICATION_EVENT: &str = "workfort://notification";

/// Tauri event carrying the store row ids that were marked read because the
/// messages were read in Sharkfin.
pub const NOTIFICATIONS_READ_EVENT: &str = "workfort://notifications-read";

/// Tauri event carrying the route of a clicked desktop toast to the frontend.
#[cfg(any(target_os = "linux", test))]
pub const OPEN_ROUTE_EVENT: &str = "workfort://open-route";

/// Freedesktop action key servers invoke when the toast body is clicked.
#[cfg(any(target_os = "linux", test))]
pub const DEFAULT_ACTION: &str = "default";

/// Only Linux toasts report clicks (see [`show`]); elsewhere the click
/// wiring below is compiled for unit tests only.
#[cfg(any(target_os = "linux", test))]
const MAIN_WINDOW: &str = "main";

const FORT: &str = "default";
const NO_SESSION_RECHECK: Duration = Duration::from_secs(10);
const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A connection that lived this long resets the backoff.
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize)]
pub struct DesktopNotification {
    /// Store row id (not the Sharkfin message id); `None` if storing it failed.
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

/// A change the bell must show.
#[derive(Debug, Clone)]
pub enum BellEvent {
    Notification(Box<DesktopNotification>),
    Read(NotificationsRead),
}

/// What a clicked toast acts on; abstracted so the action wiring is testable
/// without a running Tauri app.
#[cfg(any(target_os = "linux", test))]
pub trait ClickTarget {
    /// Unminimizes, shows and focuses the main window.
    fn focus_main(&self);
    /// Hands the route to the frontend.
    fn open_route(&self, route: &str);
}

#[cfg(any(target_os = "linux", test))]
impl<R: tauri::Runtime> ClickTarget for tauri::AppHandle<R> {
    fn focus_main(&self) {
        if let Some(window) = self.get_webview_window(MAIN_WINDOW) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }

    fn open_route(&self, route: &str) {
        if let Err(e) = self.emit(OPEN_ROUTE_EVENT, route.to_string()) {
            log::warn!("failed to emit notification route: {e}");
        }
    }
}

/// Handles the action a toast reported. Only a click (`default`) acts:
/// dismissals and timeouts (`__closed`) do nothing. Returns whether it acted.
#[cfg(any(target_os = "linux", test))]
pub fn handle_action(target: &impl ClickTarget, action: &str, route: Option<&str>) -> bool {
    if action != DEFAULT_ACTION {
        return false;
    }
    target.focus_main();
    if let Some(route) = route.map(str::trim).filter(|r| r.starts_with('/')) {
        target.open_route(route);
    }
    true
}

/// Raises a native toast whose click focuses Scope and opens `route`.
pub fn show<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: String,
    body: Option<String>,
    route: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut toast = notify_rust::Notification::new();
        toast
            .summary(&title)
            .auto_icon()
            .action(DEFAULT_ACTION, "Open");
        if let Some(body) = body.as_deref().filter(|b| !b.is_empty()) {
            toast.body(body);
        }
        let app = app.clone();
        // `wait_for_action` blocks until the toast is clicked or closed.
        std::thread::Builder::new()
            .name("desktop-notify".into())
            .spawn(move || match toast.show() {
                Ok(handle) => handle.wait_for_action(|action| {
                    handle_action(&app, action, route.as_deref());
                }),
                Err(e) => log::warn!("failed to show desktop notification: {e}"),
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    // macOS/Windows: the plugin shows the toast but reports no click, so the
    // route is dropped and a click only brings the app forward (macOS) or does
    // nothing (Windows). Click routing needs native hooks
    // (UNUserNotificationCenter delegate / WinRT ToastNotification.Activated
    // with an AUMID): see docs/desktop-macos-windows.md, "Native toasts".
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = route;
        let mut builder = app.notification().builder().title(title);
        if let Some(body) = body.filter(|b| !b.is_empty()) {
            builder = builder.body(body);
        }
        builder.show().map_err(|e| e.to_string())
    }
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

fn emit_bell_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, event: BellEvent) {
    let result = match event {
        BellEvent::Notification(n) => app.emit(NOTIFICATION_EVENT, n),
        BellEvent::Read(read) => app.emit(NOTIFICATIONS_READ_EVENT, read),
    };
    if let Err(e) = result {
        log::warn!("failed to emit desktop notification event: {e}");
    }
}

/// Runs one Sharkfin connection until it ends, passing every bell change to
/// `sink` after it is in the store, and saving the replay cursor.
async fn run_connection(
    store: &Arc<dyn Store>,
    session: &StoredOidcSession,
    token: &str,
    sink: impl Fn(BellEvent) + Send + Sync + 'static,
) {
    let since = (session.last_notification_id > 0).then_some(session.last_notification_id);
    let opts = SubscribeOptions {
        since,
        ..SubscribeOptions::default()
    };
    let url = subscribe_url(&session.server_url);
    let cursor_store = store.clone();

    let result = NotificationSubscriber::new(store.clone())
        .subscribe_events("sharkfin", &url, Some(token), opts, move |event| {
            let delivery = match event {
                SubscriberEvent::Notification(delivery) => *delivery,
                SubscriberEvent::Dismissed(dismissed) => {
                    sink(BellEvent::Read(dismissed.read));
                    return;
                }
            };
            // Persist the replay cursor per delivery so a quit mid-stream
            // does not re-announce old messages on the next launch.
            if let Some(id) = delivery.external_id {
                let store = cursor_store.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = store.update_last_notification_id(FORT, id).await;
                });
            }
            let n = delivery.notification;
            sink(BellEvent::Notification(Box::new(DesktopNotification {
                id: n.id,
                service: n.service,
                title: n.title,
                body: n.body,
                urgency: n.urgency,
                route: n.route,
                channel: delivery.channel,
                from: delivery.from,
                created_at: n.created_at.to_rfc3339(),
            })));
        })
        .await;

    match result {
        Ok(max_id) => {
            if let Some(max_id) = max_id.filter(|id| Some(*id) != since) {
                let _ = store.update_last_notification_id(FORT, max_id).await;
            }
        }
        Err(e) => log::warn!("desktop notification stream error: {e}"),
    }
}

/// Spawns the supervisor loop. It ends with the process (no tray / daemon).
pub fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: AppState) {
    tauri::async_runtime::spawn(async move {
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

            let started = std::time::Instant::now();
            let emitter = app.clone();
            run_connection(&state.store, &session, &token, move |event| {
                emit_bell_event(&emitter, event)
            })
            .await;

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

    #[derive(Default)]
    struct FakeTarget {
        calls: std::cell::RefCell<Vec<String>>,
    }

    impl ClickTarget for FakeTarget {
        fn focus_main(&self) {
            self.calls.borrow_mut().push("focus".into());
        }
        fn open_route(&self, route: &str) {
            self.calls.borrow_mut().push(format!("open {route}"));
        }
    }

    #[test]
    fn click_focuses_then_opens_route() {
        let t = FakeTarget::default();
        let route = "/chat?channel=3f1c0e9a-1b2c-4d5e-8f90-123456789abc&seq=42";
        assert!(handle_action(&t, DEFAULT_ACTION, Some(route)));
        assert_eq!(
            *t.calls.borrow(),
            vec!["focus".to_string(), format!("open {route}")]
        );
    }

    #[test]
    fn click_without_route_only_focuses() {
        let t = FakeTarget::default();
        assert!(handle_action(&t, DEFAULT_ACTION, None));
        assert!(handle_action(&t, DEFAULT_ACTION, Some("  ")));
        assert_eq!(*t.calls.borrow(), vec!["focus", "focus"]);
    }

    #[test]
    fn dismissal_does_nothing() {
        let t = FakeTarget::default();
        assert!(!handle_action(&t, "__closed", Some("/chat?channel=ops")));
        assert!(t.calls.borrow().is_empty());
    }

    #[test]
    fn backoff_is_capped() {
        let mut b = MIN_BACKOFF;
        for _ in 0..10 {
            b = next_backoff(b);
        }
        assert_eq!(b, MAX_BACKOFF);
    }

    /// Fake Sharkfin: each connection sends the next script of frames, then closes.
    async fn fake_sharkfin(scripts: Vec<Vec<serde_json::Value>>) -> String {
        use futures_util::SinkExt;
        use tokio_tungstenite::tungstenite::Message;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for frames in scripts {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                for frame in frames {
                    ws.send(Message::text(frame.to_string())).await.unwrap();
                }
                let _ = ws.close(None).await;
            }
        });
        format!("http://{addr}")
    }

    fn session(server_url: &str) -> StoredOidcSession {
        StoredOidcSession {
            fort_name: FORT.into(),
            server_url: server_url.into(),
            issuer_url: String::new(),
            client_id: String::new(),
            redirect_uri: String::new(),
            session_token: Some("test".into()),
            expires_at: None,
            identity_json: None,
            last_notification_id: 0,
            pylon_url: None,
            oidc_token: None,
            oidc_refresh_token: None,
        }
    }

    /// Runs one connection; returns `("new", [row id])` / `("read", row ids)`
    /// as the webview receives them.
    async fn connect(store: &Arc<dyn Store>, url: &str) -> Vec<(&'static str, Vec<i64>)> {
        let (tx, rx) = std::sync::mpsc::channel();
        run_connection(store, &session(url), "test", move |event| {
            tx.send(match event {
                BellEvent::Notification(n) => {
                    let n = serde_json::to_value(n).unwrap();
                    ("new", vec![n["id"].as_i64().unwrap()])
                }
                BellEvent::Read(r) => ("read", r.read_ids),
            })
            .unwrap();
        })
        .await;
        rx.into_iter().collect()
    }

    fn message(id: i64, channel: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "channel": channel, "channel_uuid": format!("u-{channel}"),
            "title": format!("#{channel}: alice"), "sent_at": "2026-12-15T10:00:00Z",
        })
    }

    fn dismiss(channel: &str, up_to_id: i64) -> serde_json::Value {
        serde_json::json!({
            "type": "dismiss", "channel": channel,
            "channel_uuid": format!("u-{channel}"), "up_to_id": up_to_id,
        })
    }

    #[tokio::test]
    async fn dismiss_reports_the_row_ids_it_marked_read() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let url = fake_sharkfin(vec![vec![
            message(700, "ops"),
            message(701, "general"),
            message(702, "ops"),
            message(703, "ops"),
            dismiss("ops", 702),
            // Nothing left to mark: no event.
            dismiss("ops", 702),
        ]])
        .await;

        // Only #ops up to 702, by store row id.
        assert_eq!(
            connect(&store, &url).await,
            vec![
                ("new", vec![1]),
                ("new", vec![2]),
                ("new", vec![3]),
                ("new", vec![4]),
                ("read", vec![1, 3]),
            ]
        );
        assert_eq!(store.unread_count().await.unwrap(), 2);
    }

    #[tokio::test]
    async fn reconnect_does_not_announce_or_store_replays_again() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let url = fake_sharkfin(vec![
            vec![message(700, "ops"), message(701, "general")],
            // Replays both, catches up on #ops, then sends a new message.
            vec![
                message(700, "ops"),
                message(701, "general"),
                dismiss("ops", 700),
                message(702, "ops"),
            ],
        ])
        .await;

        assert_eq!(connect(&store, &url).await.len(), 2);
        assert_eq!(
            connect(&store, &url).await,
            vec![("read", vec![1]), ("new", vec![3])]
        );
        assert_eq!(store.unread_count().await.unwrap(), 2);
    }
}
