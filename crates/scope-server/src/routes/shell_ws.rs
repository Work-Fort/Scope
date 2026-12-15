use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use scope_core::domain::{Notification, NotificationsRead};
use scope_core::infra::discovery::notifications::SubscriberEvent;
use std::sync::Arc;
use tokio::sync::broadcast;

use crate::state::AppState;

/// Route a notification-subscriber event to the shell WS broadcasts: new
/// notifications to `notify_tx`, upstream dismissals to `read_tx`.
pub(crate) fn forward_subscriber_event(
    notify_tx: &broadcast::Sender<Notification>,
    read_tx: &broadcast::Sender<NotificationsRead>,
    event: SubscriberEvent,
) {
    match event {
        SubscriberEvent::Notification(n) => {
            let _ = notify_tx.send(n.notification);
        }
        SubscriberEvent::Dismissed(d) => {
            let _ = read_tx.send(d.read);
        }
    }
}

pub async fn shell_ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_shell_ws(socket, state, headers))
}

async fn handle_shell_ws(mut socket: WebSocket, state: Arc<AppState>, headers: HeaderMap) {
    let mut notify_rx = state.notify_tx.subscribe();
    let mut read_rx = state.read_tx.subscribe();
    let mut services_rx = state.services_tx.subscribe();
    let role = super::api::session_role(&state, &headers).await;

    // Send initial service list
    let services = scope_core::domain::filter_services_for_role(
        state.discovery.services().await,
        role.as_deref(),
    );
    let initial = serde_json::json!({
        "type": "services_changed",
        "data": services,
    });
    if socket
        .send(Message::Text(initial.to_string().into()))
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
            Ok(services) = services_rx.recv() => {
                let filtered =
                    scope_core::domain::filter_services_for_role(services, role.as_deref());
                let event = serde_json::json!({
                    "type": "services_changed",
                    "data": filtered,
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
    use std::collections::HashMap;
    use tokio::sync::Mutex;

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
            proxy: scope_core::infra::proxy::ProxyHandler::new(),
            tokens: Mutex::new(HashMap::new()),
            passport_urls: Mutex::new(HashMap::new()),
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

        let (tx, rtx) = (state.notify_tx.clone(), state.read_tx.clone());
        NotificationSubscriber::new(store)
            .subscribe_events(
                "sharkfin",
                &format!("ws://{sf_addr}/notifications/subscribe"),
                None,
                SubscribeOptions::default(),
                move |e| forward_subscriber_event(&tx, &rtx, e),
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
