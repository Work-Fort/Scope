use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use std::sync::Arc;

use crate::state::AppState;

pub async fn shell_ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_shell_ws(socket, state, headers))
}

async fn handle_shell_ws(mut socket: WebSocket, state: Arc<AppState>, headers: HeaderMap) {
    let mut notify_rx = state.notify_tx.subscribe();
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
