use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use scope_core::domain::{NotificationsRead, TrackedService};
use scope_core::infra::discovery::notifications::SubscriberEvent;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::state::{set_badge, AppState, ServiceBadge, SubscriberSinks};

/// Route a notification-subscriber event to the shell WS broadcasts: new
/// notifications to `notify_tx`, upstream dismissals to `read_tx`, app badge
/// counts to the badge map and `badge_tx`.
pub(crate) fn forward_subscriber_event(sinks: &SubscriberSinks, event: SubscriberEvent) {
    match event {
        SubscriberEvent::Notification(n) => {
            let _ = sinks.notify_tx.send(n.notification);
        }
        SubscriberEvent::Dismissed(d) => {
            let _ = sinks.read_tx.send(d.read);
        }
        SubscriberEvent::Badge { service, count } => {
            set_badge(&sinks.badges, &sinks.badge_tx, &service, count);
        }
    }
}

fn visible_names(services: &[TrackedService]) -> HashSet<String> {
    services.iter().map(|s| s.name.clone()).collect()
}

/// Initial shell WS frame with the badge counts of the services the caller
/// can see.
pub(crate) fn service_badges_event(
    badges: HashMap<String, u64>,
    visible: &HashSet<String>,
) -> serde_json::Value {
    let data: serde_json::Map<String, serde_json::Value> = badges
        .into_iter()
        .filter(|(name, count)| *count > 0 && visible.contains(name))
        .map(|(name, count)| (name, count.into()))
        .collect();
    serde_json::json!({ "type": "service_badges", "data": data })
}

/// Live shell WS frame for one service's badge change.
pub(crate) fn service_badge_event(badge: &ServiceBadge) -> serde_json::Value {
    serde_json::json!({ "type": "service_badge", "data": badge })
}

pub async fn shell_ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_shell_ws(socket, state, headers))
}

async fn handle_shell_ws(mut socket: WebSocket, state: Arc<AppState>, headers: HeaderMap) {
    let _connection = state.metrics.shell_ws_connection();
    let mut notify_rx = state.notify_tx.subscribe();
    let mut read_rx = state.read_tx.subscribe();
    let mut services_rx = state.services_tx.subscribe();
    let mut badge_rx = state.badge_tx.subscribe();
    let role = super::api::session_role(&state, None, &headers).await;

    // Send initial service list. `fort_wide`: discovery holds no hosted services,
    // which are per caller, so the shell keeps those it got from the services API.
    let services = scope_core::domain::filter_services_for_role(
        state.discovery.services().await,
        role.as_deref(),
    );
    let initial = serde_json::json!({
        "type": "services_changed",
        "data": services,
        "fort_wide": true,
    });
    if socket
        .send(Message::Text(initial.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    let mut visible = visible_names(&services);
    let badges = service_badges_event(state.badge_snapshot(), &visible);
    if socket
        .send(Message::Text(badges.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            Ok(notification) = notify_rx.recv() => {
                let event = serde_json::json!({
                    "type": "notification",
                    "data": notification,
                });
                if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                    break;
                }
            }
            Ok(read) = read_rx.recv() => {
                let event = notifications_read_event(&read);
                if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                    break;
                }
            }
            Ok(badge) = badge_rx.recv() => {
                // Clears always go out; counts only for services the caller sees.
                if badge.count > 0 && !visible.contains(&badge.service) {
                    continue;
                }
                let event = service_badge_event(&badge);
                if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                    break;
                }
            }
            Ok(services) = services_rx.recv() => {
                let filtered =
                    scope_core::domain::filter_services_for_role(services, role.as_deref());
                visible = visible_names(&filtered);
                let event = serde_json::json!({
                    "type": "services_changed",
                    "data": filtered,
                    "fort_wide": true,
                });
                if socket.send(Message::Text(event.to_string().into())).await.is_err() {
                    break;
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Ping(data))) => {
                        if socket.send(Message::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

/// Shell WS frame telling the bell which notifications became read. Carries
/// only the flipped IDs (no unread total) so it cannot race `notification`
/// frames: clients decrement once per ID they have not already applied.
pub(crate) fn notifications_read_event(read: &NotificationsRead) -> serde_json::Value {
    serde_json::json!({
        "type": "notifications_read",
        "data": read,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use futures_util::StreamExt;
    use scope_core::domain::Store;
    use scope_core::infra::discovery::notifications::{NotificationSubscriber, SubscribeOptions};
    use tokio::sync::{broadcast, Mutex};

    #[test]
    fn service_badges_event_filters_to_visible_non_zero_counts() {
        let badges = HashMap::from([
            ("flow".to_string(), 3),
            ("admin-only".to_string(), 2),
            ("hive".to_string(), 0),
        ]);
        let visible = HashSet::from(["flow".to_string(), "hive".to_string()]);
        assert_eq!(
            service_badges_event(badges, &visible),
            serde_json::json!({"type": "service_badges", "data": {"flow": 3}})
        );
        assert_eq!(
            service_badge_event(&ServiceBadge {
                service: "flow".into(),
                count: 4
            }),
            serde_json::json!({"type": "service_badge", "data": {"service": "flow", "count": 4}})
        );
    }

    #[test]
    fn badge_events_update_the_map_and_broadcast_only_changes() {
        let (notify_tx, _) = broadcast::channel(4);
        let (read_tx, _) = broadcast::channel(4);
        let (badge_tx, mut badge_rx) = broadcast::channel(16);
        let sinks = SubscriberSinks {
            notify_tx,
            read_tx,
            badges: Default::default(),
            badge_tx,
        };
        let badge = |count| SubscriberEvent::Badge {
            service: "flow".into(),
            count,
        };
        // An initial 0 for an unknown service is not a change.
        forward_subscriber_event(&sinks, badge(0));
        forward_subscriber_event(&sinks, badge(3));
        forward_subscriber_event(&sinks, badge(3));
        forward_subscriber_event(&sinks, badge(0));

        let mut got = Vec::new();
        while let Ok(b) = badge_rx.try_recv() {
            got.push(b.count);
        }
        assert_eq!(got, vec![3, 0]);
        assert!(sinks.badges.lock().unwrap().is_empty());
    }

    #[test]
    fn notifications_read_event_shape() {
        let ev = notifications_read_event(&NotificationsRead {
            read_ids: vec![3, 5],
        });
        assert_eq!(
            ev,
            serde_json::json!({
                "type": "notifications_read",
                "data": { "read_ids": [3, 5] }
            })
        );
    }

    async fn next_json<S>(ws: &mut S) -> serde_json::Value
    where
        S: futures_util::Stream<
                Item = Result<
                    tokio_tungstenite::tungstenite::Message,
                    tokio_tungstenite::tungstenite::Error,
                >,
            > + Unpin,
    {
        loop {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
                .await
                .expect("timed out waiting for shell WS frame")
                .expect("shell WS closed")
                .expect("shell WS error");
            if let tokio_tungstenite::tungstenite::Message::Text(t) = msg {
                return serde_json::from_str(&t).unwrap();
            }
        }
    }

    /// Sharkfin dismiss frame -> subscriber -> read_tx -> shell WS push.
    #[tokio::test]
    async fn dismiss_frame_is_pushed_to_shell_ws() {
        // Fake Sharkfin: two notifications in #ops, then a dismiss up to the first.
        let sharkfin = axum::Router::new().route(
            "/notifications/subscribe",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket: WebSocket| async move {
                    for f in [
                        serde_json::json!({"id": 10, "channel": "ops", "channel_uuid": "u-ops", "title": "a"}),
                        serde_json::json!({"id": 11, "channel": "ops", "channel_uuid": "u-ops", "title": "b"}),
                        serde_json::json!({"type": "dismiss", "channel": "ops", "channel_uuid": "u-ops", "up_to_id": 10}),
                    ] {
                        let _ = socket.send(Message::Text(f.to_string().into())).await;
                    }
                    let _ = socket.send(Message::Close(None)).await;
                })
            }),
        );
        let sf_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sf_addr = sf_listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(sf_listener, sharkfin).await.unwrap() });

        let store: Arc<dyn Store> = Arc::new(
            scope_core::infra::sqlite::SqliteStore::open(":memory:")
                .await
                .unwrap(),
        );
        let (notify_tx, _) = broadcast::channel(16);
        let (read_tx, _) = broadcast::channel(16);
        let (services_tx, _) = broadcast::channel(4);
        let state = Arc::new(AppState {
            store: Arc::clone(&store),
            discovery: Arc::new(scope_core::infra::discovery::ServiceDiscovery::new()),
            notify_tx,
            read_tx,
            services_tx,
            badges: Default::default(),
            badge_tx: tokio::sync::broadcast::channel(64).0,
            proxy: scope_core::infra::proxy::ProxyHandler::new(),
            tokens: Default::default(),
            passport_urls: Mutex::new(HashMap::new()),
            metrics: Default::default(),
        });
        let app = axum::Router::new()
            .route("/ws/shell", get(shell_ws_handler))
            .with_state(Arc::clone(&state));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let (mut shell, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/shell"))
            .await
            .unwrap();
        // The initial frame is sent after the broadcast receivers subscribe.
        assert_eq!(next_json(&mut shell).await["type"], "services_changed");

        assert_eq!(next_json(&mut shell).await["type"], "service_badges");

        let sinks = state.subscriber_sinks();
        NotificationSubscriber::new(store)
            .subscribe_events(
                "sharkfin",
                &format!("ws://{sf_addr}/notifications/subscribe"),
                None,
                SubscribeOptions::default(),
                move |e| forward_subscriber_event(&sinks, e),
            )
            .await
            .unwrap();

        let a = next_json(&mut shell).await;
        let b = next_json(&mut shell).await;
        assert_eq!(a["type"], "notification");
        assert_eq!(b["type"], "notification");
        let read = next_json(&mut shell).await;
        assert_eq!(
            read,
            serde_json::json!({
                "type": "notifications_read",
                "data": { "read_ids": [a["data"]["id"].clone()] }
            })
        );
    }
}
