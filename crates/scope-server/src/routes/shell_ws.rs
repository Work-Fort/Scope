use axum::{
    extract::{
        ws::{rejection::WebSocketUpgradeRejection, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use scope_core::domain::{NotificationsRead, TrackedService};
use scope_core::infra::discovery::notifications::SubscriberEvent;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use crate::session::{foreign_origin, is_own_origin, Caller};
use crate::state::AppState;
use crate::users::{Connection, ServiceBadge, User, UserEvent};

/// Passes an event of one of the user's notification streams on to their shell
/// connections.
pub(crate) fn forward_subscriber_event(user: &User, event: SubscriberEvent) {
    match event {
        SubscriberEvent::Notification(n) => user.send(UserEvent::Notification(n.notification)),
        SubscriberEvent::Dismissed(d) => user.send(UserEvent::Read(d.read)),
        SubscriberEvent::Badge { service, count } => user.set_badge(&service, count),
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

/// GET /ws/shell: 401 without a session, 403 from another origin, both before the
/// upgrade.
pub async fn shell_ws_handler(
    caller: Caller,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    if !is_own_origin(&headers, state.public_origin.as_deref()) {
        return foreign_origin();
    }
    let ws = match ws {
        Ok(ws) => ws,
        Err(e) => return e.into_response(),
    };
    let connection = Connection::open(&state, &caller);
    ws.on_upgrade(move |socket| handle_shell_ws(socket, state, connection))
}

async fn handle_shell_ws(mut socket: WebSocket, state: Arc<AppState>, mut connection: Connection) {
    let _metric = state.metrics.shell_ws_connection();
    serve_shell_ws(&mut socket, &state, &mut connection).await;
    // Free the user's streams before waiting for the client.
    drop(connection);
    let close = socket.send(Message::Close(None));
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, close).await;
}

/// How long a client that reads nothing may hold up the close.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

async fn push(socket: &mut WebSocket, frame: serde_json::Value) -> Option<()> {
    let sent = socket.send(Message::Text(frame.to_string().into())).await;
    sent.ok()
}

/// Serves one connection until the client leaves or the session ends.
async fn serve_shell_ws(
    socket: &mut WebSocket,
    state: &AppState,
    connection: &mut Connection,
) -> Option<()> {
    let mut events = connection.user.subscribe();
    let mut services_rx = state.services_tx.subscribe();
    // The session may have ended after the request was checked and before the
    // connection was registered, when a sign-out couldn't find it yet.
    let mut role = connection.check_session().await?;

    // Send initial service list. `fort_wide`: discovery holds no hosted services,
    // which are per caller, so the shell keeps those it got from the services API.
    let services =
        scope_core::domain::filter_services_for_role(state.discovery.services().await, Some(&role));
    let mut visible = visible_names(&services);
    let initial = serde_json::json!({
        "type": "services_changed",
        "data": services,
        "fort_wide": true,
    });
    push(socket, initial).await?;
    push(
        socket,
        service_badges_event(connection.user.badges(), &visible),
    )
    .await?;

    loop {
        tokio::select! {
            // In order: nothing is sent once the session is known to have ended.
            biased;
            still_open = connection.check_due() => {
                if !still_open {
                    return None;
                }
                role = connection.check_session().await?;
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Ping(data))) => socket.send(Message::Pong(data)).await.ok()?,
                    Some(Ok(Message::Close(_))) | None => return None,
                    _ => {}
                }
            }
            Ok(event) = events.recv() => {
                let frame = match event {
                    UserEvent::Notification(n) => serde_json::json!({
                        "type": "notification",
                        "data": n,
                    }),
                    UserEvent::Read(read) => notifications_read_event(&read),
                    // Clears always go out; counts only for services the caller sees.
                    UserEvent::Badge(b) if b.count > 0 && !visible.contains(&b.service) => continue,
                    UserEvent::Badge(b) => service_badge_event(&b),
                };
                push(socket, frame).await?;
            }
            Ok(services) = services_rx.recv() => {
                let filtered =
                    scope_core::domain::filter_services_for_role(services, Some(&role));
                visible = visible_names(&filtered);
                let frame = serde_json::json!({
                    "type": "services_changed",
                    "data": filtered,
                    "fort_wide": true,
                });
                push(socket, frame).await?;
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
    fn badge_events_update_the_map_and_tell_only_changes() {
        let user = User::new(scope_core::domain::Owner::user("u1", "default").unwrap());
        let mut events = user.subscribe();
        let badge = |count| SubscriberEvent::Badge {
            service: "flow".into(),
            count,
        };
        // An initial 0 for an unknown service is not a change.
        for count in [0, 3, 3, 0] {
            forward_subscriber_event(&user, badge(count));
        }
        let mut got = Vec::new();
        while let Ok(UserEvent::Badge(b)) = events.try_recv() {
            got.push(b.count);
        }
        assert_eq!(got, vec![3, 0]);
        assert!(user.badges().is_empty());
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
}
