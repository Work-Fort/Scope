use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite;
use url::Url;

use crate::domain::{Notification, NotificationLevel, Store, Urgency};

/// Options for subscribing to a Sharkfin / WorkFort notification WebSocket.
#[derive(Debug, Clone)]
pub struct SubscribeOptions {
    /// Replay notifications after this monotonic Sharkfin message ID (`?since=<id>` + `Last-Event-ID`).
    pub since: Option<i64>,
    /// Keepalive ping interval in seconds (default: 60s for mobile Doze + slow links).
    pub ping_interval_secs: u64,
    /// Maximum wait without any incoming frame/pong before considering the socket dead (default: 150s).
    pub pong_timeout_secs: u64,
    /// Optional extra CA PEM files for `wss://`.
    pub extra_ca_paths: Vec<PathBuf>,
}

impl Default for SubscribeOptions {
    fn default() -> Self {
        Self {
            since: None,
            ping_interval_secs: 60,
            pong_timeout_secs: 150,
            extra_ca_paths: Vec::new(),
        }
    }
}

/// Full notification delivery including Sharkfin metadata and persisted `Notification`.
#[derive(Debug, Clone)]
pub struct ReceivedNotification {
    pub external_id: Option<i64>,
    pub channel: Option<String>,
    pub channel_type: Option<String>,
    pub from: Option<String>,
    pub from_type: Option<String>,
    pub sent_at: Option<String>,
    pub notification: Notification,
}

pub struct NotificationSubscriber {
    store: Arc<dyn Store>,
}

/// Wire format for notifications and keepalive frames arriving on `/notifications/subscribe`.
#[derive(serde::Deserialize)]
struct IncomingNotification {
    #[serde(rename = "type", default)]
    msg_type: Option<String>,
    #[serde(default)]
    id: Option<i64>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    channel_type: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    from_type: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default = "default_urgency")]
    urgency: Urgency,
    #[serde(default)]
    route: Option<String>,
    #[serde(default)]
    sent_at: Option<String>,
}

fn default_urgency() -> Urgency {
    Urgency::Passive
}

fn build_subscribe_url(ws_url: &str, opts: &SubscribeOptions) -> Result<String, crate::Error> {
    let mut url = Url::parse(ws_url)
        .map_err(|e| crate::Error::Other(format!("invalid ws url: {e}")))?;

    {
        let mut pairs = url.query_pairs_mut();
        if let Some(since) = opts.since {
            pairs.append_pair("since", &since.to_string());
        }
        pairs.append_pair("ping_interval", &format!("{}s", opts.ping_interval_secs));
        pairs.append_pair("pong_timeout", &format!("{}s", opts.pong_timeout_secs));
    }

    Ok(url.to_string())
}

impl NotificationSubscriber {
    pub fn new(store: Arc<dyn Store>) -> Self {
        Self { store }
    }

    /// Subscribe to a service's notification WebSocket with default options.
    pub async fn subscribe<F>(
        &self,
        service_name: &str,
        ws_url: &str,
        token: Option<&str>,
        on_notification: F,
    ) -> Result<(), crate::Error>
    where
        F: Fn(Notification) + Send + Sync + 'static,
    {
        self.subscribe_with_options(
            service_name,
            ws_url,
            token,
            SubscribeOptions::default(),
            move |delivery| on_notification(delivery.notification),
        )
        .await
        .map(|_| ())
    }

    /// Subscribe to a service's notification WebSocket with replay cursor, mobile
    /// keepalives, and custom CA support. Returns the highest seen external message ID.
    pub async fn subscribe_with_options<F>(
        &self,
        service_name: &str,
        ws_url: &str,
        token: Option<&str>,
        opts: SubscribeOptions,
        on_notification: F,
    ) -> Result<Option<i64>, crate::Error>
    where
        F: Fn(ReceivedNotification) + Send + Sync + 'static,
    {
        let full_url = build_subscribe_url(ws_url, &opts)?;
        let uri = full_url
            .parse::<tungstenite::http::Uri>()
            .map_err(|e| crate::Error::Other(format!("invalid ws uri: {e}")))?;

        let host_header = match (uri.host(), uri.port_u16()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_string(),
            _ => "localhost".to_string(),
        };

        let mut builder = tungstenite::http::Request::builder()
            .uri(&uri)
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header(
                "Sec-WebSocket-Key",
                tungstenite::handshake::client::generate_key(),
            )
            .header("Host", host_header);

        if let Some(tok) = token {
            builder = builder.header("Authorization", format!("Bearer {tok}"));
        }
        if let Some(since) = opts.since {
            builder = builder.header("Last-Event-ID", since.to_string());
        }

        let req = builder
            .body(())
            .map_err(|e| crate::Error::Other(format!("ws request build error: {e}")))?;

        let connector = crate::infra::tls::build_ws_connector(&opts.extra_ca_paths)?;
        let (ws_stream, _resp) =
            tokio_tungstenite::connect_async_tls_with_config(req, None, false, Some(connector))
                .await
                .map_err(|e| crate::Error::Other(format!("ws connect error: {e}")))?;

        let (mut write, mut read) = ws_stream.split();

        let ping_period = Duration::from_secs(opts.ping_interval_secs.max(5));
        let pong_timeout = Duration::from_secs(opts.pong_timeout_secs.max(10));
        let mut ping_interval = tokio::time::interval(ping_period);
        ping_interval.tick().await; // skip immediate first tick
        let mut watchdog_interval = tokio::time::interval(Duration::from_secs(5));
        watchdog_interval.tick().await;

        let mut last_rx = Instant::now();
        let mut max_id = opts.since;

        loop {
            tokio::select! {
                maybe_msg = read.next() => {
                    let msg = match maybe_msg {
                        Some(Ok(m)) => m,
                        Some(Err(e)) => {
                            log::warn!("ws read error from {service_name}: {e}");
                            break;
                        }
                        None => break,
                    };

                    last_rx = Instant::now();

                    match msg {
                        tungstenite::Message::Text(text) => {
                            let incoming: IncomingNotification = match serde_json::from_str(&text) {
                                Ok(n) => n,
                                Err(e) => {
                                    log::warn!("bad notification JSON from {service_name}: {e}");
                                    continue;
                                }
                            };

                            if let Some(kind) = incoming.msg_type.as_deref() {
                                if kind == "pong" {
                                    continue;
                                }
                                if kind == "ping" {
                                    let _ = write
                                        .send(tungstenite::Message::Text(r#"{"type":"pong"}"#.into()))
                                        .await;
                                    continue;
                                }
                            }

                            let Some(title) = incoming.title else {
                                log::debug!("skipping non-notification JSON frame from {service_name}");
                                continue;
                            };

                            if let Some(ext_id) = incoming.id {
                                max_id = Some(max_id.map_or(ext_id, |prev| prev.max(ext_id)));
                            }

                            let created_at = incoming
                                .sent_at
                                .as_deref()
                                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                                .map(|dt| dt.with_timezone(&Utc))
                                .unwrap_or_else(Utc::now);

                            let notification = Notification {
                                id: None,
                                service: service_name.to_string(),
                                title,
                                body: incoming.body,
                                urgency: incoming.urgency,
                                route: incoming.route,
                                read: false,
                                created_at,
                            };

                            let level = self
                                .store
                                .get_preference(service_name)
                                .await
                                .unwrap_or_default();

                            let should_notify = match level {
                                NotificationLevel::Mute => false,
                                NotificationLevel::PassiveOnly => true,
                                NotificationLevel::AllowUrgent => true,
                            };

                            if let Err(e) = self.store.insert_notification(&notification).await {
                                log::warn!("failed to store notification from {service_name}: {e}");
                            }

                            if should_notify {
                                on_notification(ReceivedNotification {
                                    external_id: incoming.id,
                                    channel: incoming.channel,
                                    channel_type: incoming.channel_type,
                                    from: incoming.from,
                                    from_type: incoming.from_type,
                                    sent_at: incoming.sent_at,
                                    notification,
                                });
                            }
                        }
                        tungstenite::Message::Ping(payload) => {
                            let _ = write.send(tungstenite::Message::Pong(payload)).await;
                        }
                        tungstenite::Message::Pong(_) => {}
                        tungstenite::Message::Close(_) => break,
                        _ => {}
                    }
                }
                _ = ping_interval.tick() => {
                    if write
                        .send(tungstenite::Message::Text(r#"{"type":"ping"}"#.into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                _ = watchdog_interval.tick() => {
                    if last_rx.elapsed() > pong_timeout {
                        return Err(crate::Error::Other(format!(
                            "notification websocket pong timeout after {}s",
                            pong_timeout.as_secs()
                        )));
                    }
                }
            }
        }

        Ok(max_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::{
            ws::{Message as AxumMessage, WebSocket, WebSocketUpgrade},
            Query,
        },
        http::HeaderMap,
        response::IntoResponse,
        routing::get,
        Router,
    };
    use std::collections::HashMap;
    use std::sync::Mutex;

    async fn ws_handler(ws: WebSocketUpgrade) -> impl IntoResponse {
        ws.on_upgrade(handle_socket)
    }

    async fn handle_socket(mut socket: WebSocket) {
        let payload = serde_json::json!({
            "title": "New message in #general",
            "body": "@admin mentioned you",
            "urgency": "active",
            "route": "/chat"
        });
        let _ = socket
            .send(AxumMessage::Text(payload.to_string().into()))
            .await;
        let _ = socket.send(AxumMessage::Close(None)).await;
    }

    #[tokio::test]
    async fn subscriber_receives_notification() {
        let app = Router::new().route("/notifications/subscribe", get(ws_handler));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let store: Arc<dyn Store> = Arc::new(
            crate::infra::sqlite::SqliteStore::open(":memory:").await.unwrap(),
        );

        let subscriber = NotificationSubscriber::new(store.clone());

        let received: Arc<Mutex<Vec<Notification>>> = Arc::new(Mutex::new(Vec::new()));
        let received_clone = Arc::clone(&received);

        let ws_url = format!("ws://{}/notifications/subscribe", addr);
        subscriber
            .subscribe("sharkfin", &ws_url, None, move |n| {
                received_clone.lock().unwrap().push(n);
            })
            .await
            .unwrap();

        let captured = received.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].title, "New message in #general");
        assert_eq!(captured[0].body.as_deref(), Some("@admin mentioned you"));
        assert_eq!(captured[0].urgency, Urgency::Active);
        assert_eq!(captured[0].route.as_deref(), Some("/chat"));
        assert_eq!(captured[0].service, "sharkfin");

        let stored = store.list_notifications(10, None).await.unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].title, "New message in #general");
    }

    #[tokio::test]
    async fn subscriber_handles_sharkfin_contract_since_and_ping_pong() {
        #[derive(Clone, Default)]
        struct Seen {
            since_query: Arc<Mutex<Option<String>>>,
            last_event_id: Arc<Mutex<Option<String>>>,
            sent_pong: Arc<Mutex<bool>>,
        }
        let seen = Seen::default();
        let seen_clone = seen.clone();

        let app = Router::new().route(
            "/notifications/subscribe",
            get(move |Query(q): Query<HashMap<String, String>>, headers: HeaderMap, ws: WebSocketUpgrade| {
                let s = seen_clone.clone();
                *s.since_query.lock().unwrap() = q.get("since").cloned();
                *s.last_event_id.lock().unwrap() = headers
                    .get("last-event-id")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                async move {
                    ws.on_upgrade(move |mut socket: WebSocket| async move {
                        let _ = socket.send(AxumMessage::Text(r#"{"type":"pong"}"#.into())).await;
                        let _ = socket.send(AxumMessage::Text(r#"{"type":"ping"}"#.into())).await;
                        if let Some(Ok(AxumMessage::Text(reply))) = socket.recv().await {
                            if reply.contains(r#""type":"pong""#) {
                                *s.sent_pong.lock().unwrap() = true;
                            }
                        }
                        let payload = serde_json::json!({
                            "id": 99,
                            "channel": "ops",
                            "channel_type": "channel",
                            "from": "alice",
                            "from_type": "user",
                            "title": "#ops: alice",
                            "body": "Server deploy ready",
                            "urgency": "passive",
                            "route": "/channels/ops",
                            "sent_at": "2026-12-11T04:00:00Z"
                        });
                        let _ = socket.send(AxumMessage::Text(payload.to_string().into())).await;
                        let _ = socket.send(AxumMessage::Close(None)).await;
                    })
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let store: Arc<dyn Store> = Arc::new(
            crate::infra::sqlite::SqliteStore::open(":memory:").await.unwrap(),
        );
        let subscriber = NotificationSubscriber::new(store.clone());

        let deliveries: Arc<Mutex<Vec<ReceivedNotification>>> = Arc::new(Mutex::new(Vec::new()));
        let deliveries_clone = Arc::clone(&deliveries);

        let ws_url = format!("ws://{}/notifications/subscribe", addr);
        let max_id = subscriber
            .subscribe_with_options(
                "sharkfin",
                &ws_url,
                Some("sf_sess_tok"),
                SubscribeOptions {
                    since: Some(42),
                    ping_interval_secs: 60,
                    pong_timeout_secs: 150,
                    extra_ca_paths: Vec::new(),
                },
                move |d| deliveries_clone.lock().unwrap().push(d),
            )
            .await
            .unwrap();

        assert_eq!(max_id, Some(99));
        assert_eq!(seen.since_query.lock().unwrap().as_deref(), Some("42"));
        assert_eq!(seen.last_event_id.lock().unwrap().as_deref(), Some("42"));
        assert!(*seen.sent_pong.lock().unwrap());

        let captured = deliveries.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].external_id, Some(99));
        assert_eq!(captured[0].channel.as_deref(), Some("ops"));
        assert_eq!(captured[0].from.as_deref(), Some("alice"));
        assert_eq!(captured[0].notification.urgency, Urgency::Passive);
    }
}
