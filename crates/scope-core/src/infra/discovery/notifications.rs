use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite;
use url::Url;

use crate::domain::{
    Notification, NotificationLevel, NotificationsRead, SourceChannel, Store, Urgency,
};
use crate::infra::wire;

/// Options for subscribing to a Sharkfin / WorkFort notification WebSocket.
#[derive(Debug, Clone)]
pub struct SubscribeOptions {
    /// Replay notifications after this monotonic Sharkfin message ID (`?since=<id>` + `Last-Event-ID`).
    pub since: Option<i64>,
    /// Keepalive ping interval in seconds (default: 60s for mobile Doze + slow links).
    pub ping_interval_secs: u64,
    /// Maximum wait without any incoming frame/pong before considering the socket dead (default: 150s).
    pub pong_timeout_secs: u64,
    /// Ask the service to hold back notifications this long, in case they are
    /// read elsewhere (`?delay=<n>s`). `critical` ones skip the delay, so they
    /// do not move the replay cursor right away (see [`ReplayCursor`]).
    pub delay_secs: Option<u64>,
    /// Optional extra CA PEM files for `wss://`.
    pub extra_ca_paths: Vec<PathBuf>,
}

impl Default for SubscribeOptions {
    fn default() -> Self {
        Self {
            since: None,
            ping_interval_secs: 60,
            pong_timeout_secs: 150,
            delay_secs: None,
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
    /// The replay cursor to save after this delivery. Lower than `external_id`
    /// while a critical notification is held back. `None` when there is no
    /// cursor yet, and from [`NotificationSubscriber::apply_frame`].
    pub cursor: Option<i64>,
    pub notification: Notification,
}

/// Notifications marked read because the upstream service reported the source
/// message(s) as seen (Sharkfin `{"type":"dismiss"}` frame).
#[derive(Debug, Clone)]
pub struct DismissedNotifications {
    pub service: String,
    pub channel: Option<String>,
    pub channel_uuid: Option<String>,
    pub up_to_id: i64,
    pub read: NotificationsRead,
}

/// Events emitted by [`NotificationSubscriber::subscribe_events`].
#[derive(Debug, Clone)]
pub enum SubscriberEvent {
    Notification(Box<ReceivedNotification>),
    Dismissed(DismissedNotifications),
    /// The service's current open-action count (`{"type":"badge","count":N}`),
    /// sent on connect and whenever it changes. Not a notification: it is never
    /// persisted and never advances the replay cursor.
    Badge {
        service: String,
        count: u64,
    },
}

/// Time on top of the subscribe delay for the service to send what is due.
const HOLD_SLACK: Duration = Duration::from_secs(5);

/// A critical notification that has not moved the cursor yet.
#[derive(Debug)]
struct HeldCritical {
    id: i64,
    release_at: Instant,
    /// The first ping sent after `release_at`, counted from 1.
    ping: Option<u64>,
}

/// The replay cursor (`?since=`) of one connection.
///
/// With a subscribe delay, a `critical` notification overtakes earlier ones
/// the service still holds back. Moving the cursor to it at once would lose
/// those if the connection drops, so it waits until they must have arrived:
/// until a ping sent after the delay is answered, since frames arrive in
/// order. A later non-critical notification proves the same. If the connection
/// ends first, the critical one is replayed and dropped by its `source_id`.
#[derive(Debug)]
struct ReplayCursor {
    last: Option<i64>,
    hold: Option<Duration>,
    held: Vec<HeldCritical>,
    pings: u64,
    pongs: u64,
}

impl ReplayCursor {
    fn new(since: Option<i64>, delay_secs: Option<u64>) -> Self {
        Self {
            last: since,
            hold: delay_secs
                .filter(|secs| *secs > 0)
                .map(|secs| Duration::from_secs(secs) + HOLD_SLACK),
            held: Vec::new(),
            pings: 0,
            pongs: 0,
        }
    }

    fn received(&mut self, id: i64, critical: bool, now: Instant) {
        match self.hold {
            Some(hold) if critical => self.held.push(HeldCritical {
                id,
                release_at: now + hold,
                ping: None,
            }),
            _ => self.advance(id),
        }
    }

    fn ping_sent(&mut self, now: Instant) {
        self.pings += 1;
        for held in &mut self.held {
            if held.ping.is_none() && held.release_at <= now {
                held.ping = Some(self.pings);
            }
        }
    }

    fn pong_received(&mut self) {
        // One that answers no ping of ours proves nothing.
        self.pongs = (self.pongs + 1).min(self.pings);
        let released = self
            .held
            .iter()
            .filter(|h| h.ping.is_some_and(|ping| ping <= self.pongs))
            .map(|h| h.id)
            .max();
        if let Some(id) = released {
            self.advance(id);
        }
    }

    fn advance(&mut self, id: i64) {
        let last = self.last.map_or(id, |prev| prev.max(id));
        self.last = Some(last);
        self.held.retain(|h| h.id > last);
    }
}

pub struct NotificationSubscriber {
    store: Arc<dyn Store>,
}

/// A frame arriving on `/notifications/subscribe`: a keepalive (`ping` /
/// `pong`), a `workfort.common.v1.NotificationDismissed` (`type: "dismiss"`),
/// a `workfort.flow.v1.NotificationBadge` (`type: "badge"`) or a `workfort.common.v1.Notification`.
#[derive(Debug, Default)]
struct IncomingNotification {
    msg_type: Option<String>,
    id: Option<i64>,
    channel: Option<String>,
    channel_uuid: Option<String>,
    channel_type: Option<String>,
    up_to_id: Option<i64>,
    from: Option<String>,
    from_type: Option<String>,
    title: Option<String>,
    body: Option<String>,
    urgency: Option<Urgency>,
    route: Option<String>,
    /// Sanitized sound key (`workfort.common.v1.Notification.sound`).
    sound: Option<String>,
    /// The sender's `sent_at`, as sent, when it is a valid timestamp.
    sent_at: Option<String>,
    sent_at_utc: Option<chrono::DateTime<Utc>>,
    /// `count` of a `badge` frame; `None` when missing, negative or not an integer.
    badge_count: Option<u64>,
}

impl IncomingNotification {
    fn parse(text: &str) -> Result<Self, String> {
        use serde_json::Value;

        let raw: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        if !raw.is_object() {
            return Err("frame is not a JSON object".into());
        }
        // Keys a ProtoJSON decoder cannot tell apart from "empty": keep the
        // sender's presence so `""` and omitted stay distinct for Scope.
        let present = |key: &str| raw.get(key).is_some_and(|v| !v.is_null());
        let keep = |key: &str, v: String| present(key).then_some(v);
        let msg_type = raw.get("type").and_then(Value::as_str).map(str::to_string);

        match msg_type.as_deref() {
            Some("ping" | "pong") => Ok(Self {
                msg_type,
                ..Self::default()
            }),
            Some("badge") => Ok(Self {
                msg_type,
                badge_count: wire::decode_badge_count(raw),
                ..Self::default()
            }),
            Some("dismiss") => {
                let d =
                    wire::decode_notification_dismissed(raw.clone()).map_err(|e| e.to_string())?;
                Ok(Self {
                    msg_type,
                    up_to_id: parse_id(&d.up_to_id),
                    channel: keep("channel", d.channel),
                    channel_uuid: keep("channel_uuid", d.channel_uuid),
                    ..Self::default()
                })
            }
            _ => {
                let n = wire::decode_notification(raw.clone()).map_err(|e| e.to_string())?;
                let urgency = Urgency::from_wire(&n.urgency);
                // ProtoJSON omits an empty title. Notifications carry no `type`, so
                // an untitled frame without one is titled by its source, as on Android.
                let title = keep("title", n.title).or_else(|| {
                    if msg_type.is_some() {
                        None
                    } else if !n.channel.is_empty() {
                        Some(format!("#{}", n.channel))
                    } else {
                        Some(n.from.clone()).filter(|f| !f.is_empty())
                    }
                });
                let sent_at_utc = n.sent_at.as_ref().and_then(wire::timestamp_to_utc);
                Ok(Self {
                    sent_at: sent_at_utc.and(
                        raw.get("sent_at")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    ),
                    sent_at_utc,
                    msg_type,
                    id: parse_id(&n.id),
                    channel: keep("channel", n.channel),
                    channel_uuid: keep("channel_uuid", n.channel_uuid),
                    channel_type: keep("channel_type", n.channel_type),
                    from: keep("from", n.from),
                    from_type: keep("from_type", n.from_type),
                    title,
                    body: keep("body", n.body),
                    urgency: Some(urgency),
                    route: keep("route", n.route),
                    sound: crate::domain::sounds::sanitize_sound_key(n.sound),
                    up_to_id: None,
                    badge_count: None,
                })
            }
        }
    }

    /// The upstream ID of a notification; `None` for every other frame.
    fn notification_id(&self) -> Option<i64> {
        self.title.as_ref().and(self.id)
    }
}

/// A `workfort.flow.v1.NotificationKeepalive` frame; `kind` is `ping` or `pong`.
fn keepalive_frame(kind: &str) -> String {
    let frame = wire::flowv1::NotificationKeepalive {
        r#type: kind.into(),
    };
    wire::to_wire_json(&frame).unwrap_or_default()
}

/// Sharkfin message IDs are integers carried in the contract's string fields.
fn parse_id(id: &str) -> Option<i64> {
    id.trim().parse().ok()
}

/// Services whose notifications address the chat (Sharkfin) micro-UI.
fn is_chat_service(service: &str) -> bool {
    matches!(
        service.trim().to_ascii_lowercase().as_str(),
        "sharkfin" | "chat"
    )
}

/// Source fields of a notification frame used to build a chat deep link.
#[derive(Debug, Clone, Copy, Default)]
pub struct RouteSource<'a> {
    /// Channel name from the frame.
    pub channel: Option<&'a str>,
    /// Immutable channel UUID from the frame; preferred over the name.
    pub channel_uuid: Option<&'a str>,
    /// Upstream message ID.
    pub message_id: Option<i64>,
}

/// Normalizes a notification's deep-link route so the shell can open the
/// referenced message.
///
/// Only applies to the chat service (`sharkfin`/`chat`); other services'
/// routes pass through unchanged. Sharkfin emits its own web routes
/// (`/channels/<name>`, `/?channel=<name>`) or none at all; the shell mounts
/// chat at `/chat`. When the frame names a channel (or the route does), the
/// result is `/chat?channel=<uuid-or-name>&message_id=<id>`. `message_id` is
/// not added when the route already addresses a message (`message_id`/`seq`):
/// Sharkfin's seq-addressed routes (`/chat?channel=<uuid>&seq=<n>`) pass
/// through without gaining a `message_id`. Sharkfin's permalink paths
/// (`/c/<channel>[/<seq>]`, also under `/chat`) become the same query form.
pub fn resolve_notification_route(
    service: &str,
    route: Option<&str>,
    source: RouteSource<'_>,
) -> Option<String> {
    let raw = route.map(str::trim).filter(|r| !r.is_empty());
    if !is_chat_service(service) {
        return raw.map(str::to_string);
    }

    let channel = nonempty(source.channel_uuid).or_else(|| nonempty(source.channel));
    let message_id = source.message_id;

    let Some(raw) = raw else {
        return channel.map(|c| build_chat_route(Some(c), Vec::new(), message_id));
    };
    let normalized = if raw.starts_with('/') {
        raw.to_string()
    } else {
        format!("/{raw}")
    };

    let Ok(parsed) = Url::parse(&format!("http://route.invalid{normalized}")) else {
        return Some(normalized);
    };
    let path = parsed.path().trim_end_matches('/');
    let query = parsed.query().filter(|q| !q.is_empty());

    if let Some((link_channel, seq)) = parse_permalink_path(path) {
        let mut pairs = parse_query(query);
        if let Some(seq) = seq {
            if !pairs.iter().any(|(k, _)| k == "seq") {
                pairs.push(("seq".to_string(), seq));
            }
        }
        return Some(build_chat_route(Some(&link_channel), pairs, message_id));
    }

    let slug_channel = ["/chat/", "/channels/"]
        .iter()
        .find_map(|prefix| path.strip_prefix(prefix))
        .map(|slug| slug.trim_matches('/'))
        .filter(|slug| !slug.is_empty())
        .map(decode_segment);

    let is_chat = path == "/chat" || path == "/channels" || slug_channel.is_some();
    let is_root_with_channel =
        path.is_empty() && (channel.is_some() || parsed.query_pairs().any(|(k, _)| k == "channel"));
    if !is_chat && !is_root_with_channel {
        return Some(normalized);
    }

    let resolved_channel = slug_channel.as_deref().or(channel);
    Some(build_chat_route(
        resolved_channel,
        parse_query(query),
        message_id,
    ))
}

/// Splits a Sharkfin permalink path (`/c/<channel>[/<seq>]` or
/// `/chat/c/<channel>[/<seq>]`) into its decoded channel and sequence.
fn parse_permalink_path(path: &str) -> Option<(String, Option<String>)> {
    let rest = path.strip_prefix("/chat").unwrap_or(path);
    let mut segments = rest.strip_prefix("/c/")?.split('/');
    let channel = segments.next().filter(|s| !s.is_empty())?;
    let seq = segments.next();
    if segments.next().is_some() || seq == Some("") {
        return None;
    }
    Some((decode_segment(channel), seq.map(decode_segment)))
}

fn decode_segment(segment: &str) -> String {
    url::form_urlencoded::parse(format!("c={segment}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| segment.to_string())
}

fn parse_query(query: Option<&str>) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn build_chat_route(
    channel: Option<&str>,
    mut pairs: Vec<(String, String)>,
    message_id: Option<i64>,
) -> String {
    // Normalize the camelCase variant some producers emit.
    for (k, _) in pairs.iter_mut() {
        if k == "messageId" {
            *k = "message_id".to_string();
        }
    }
    if let Some(c) = channel {
        if !pairs.iter().any(|(k, _)| k == "channel") {
            pairs.push(("channel".to_string(), c.to_string()));
        }
    }
    // A `seq` already addresses the message; the global id would be a second,
    // conflicting target.
    let has_seq = pairs.iter().any(|(k, _)| k == "seq");
    if let Some(id) = message_id.filter(|id| *id > 0 && !has_seq) {
        if !pairs.iter().any(|(k, _)| k == "message_id") {
            pairs.push(("message_id".to_string(), id.to_string()));
        }
    }
    if pairs.is_empty() {
        return "/chat".to_string();
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .finish();
    format!("/chat?{query}")
}

fn nonempty(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|c| !c.is_empty())
}

fn build_subscribe_url(ws_url: &str, opts: &SubscribeOptions) -> Result<String, crate::Error> {
    let mut url =
        Url::parse(ws_url).map_err(|e| crate::Error::Other(format!("invalid ws url: {e}")))?;

    {
        let mut pairs = url.query_pairs_mut();
        if let Some(since) = opts.since {
            pairs.append_pair("since", &since.to_string());
        }
        pairs.append_pair("ping_interval", &format!("{}s", opts.ping_interval_secs));
        pairs.append_pair("pong_timeout", &format!("{}s", opts.pong_timeout_secs));
        if let Some(delay) = opts.delay_secs.filter(|secs| *secs > 0) {
            pairs.append_pair("delay", &format!("{delay}s"));
        }
        // Ask Sharkfin to tell us when the user has seen notified messages.
        pairs.append_pair("dismiss", "true");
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
    /// keepalives, and custom CA support. Returns the replay cursor: the highest seen
    /// external message ID, less any critical one still held back.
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
        self.subscribe_events(service_name, ws_url, token, opts, move |event| {
            if let SubscriberEvent::Notification(n) = event {
                on_notification(*n);
            }
        })
        .await
    }

    /// Like [`Self::subscribe_with_options`], but also reports notifications
    /// marked read by upstream `dismiss` frames.
    pub async fn subscribe_events<F>(
        &self,
        service_name: &str,
        ws_url: &str,
        token: Option<&str>,
        opts: SubscribeOptions,
        on_event: F,
    ) -> Result<Option<i64>, crate::Error>
    where
        F: Fn(SubscriberEvent) + Send + Sync + 'static,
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
                .map_err(|e| match &e {
                    tungstenite::Error::Http(resp) if resp.status().as_u16() == 401 => {
                        crate::Error::Unauthorized(format!("ws connect error: {e}"))
                    }
                    _ => crate::Error::Other(format!("ws connect error: {e}")),
                })?;

        let (mut write, mut read) = ws_stream.split();

        let ping_period = Duration::from_secs(opts.ping_interval_secs.max(5));
        let pong_timeout = Duration::from_secs(opts.pong_timeout_secs.max(10));
        let mut ping_interval = tokio::time::interval(ping_period);
        ping_interval.tick().await; // skip immediate first tick
        let mut watchdog_interval = tokio::time::interval(Duration::from_secs(5));
        watchdog_interval.tick().await;

        let mut last_rx = Instant::now();
        let mut cursor = ReplayCursor::new(opts.since, opts.delay_secs);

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
                            let incoming = match IncomingNotification::parse(&text) {
                                Ok(n) => n,
                                Err(e) => {
                                    log::warn!("bad notification JSON from {service_name}: {e}");
                                    continue;
                                }
                            };

                            if let Some(kind) = incoming.msg_type.as_deref() {
                                if kind == "pong" {
                                    cursor.pong_received();
                                    continue;
                                }
                                if kind == "ping" {
                                    let _ = write
                                        .send(tungstenite::Message::Text(keepalive_frame("pong").into()))
                                        .await;
                                    continue;
                                }
                            }

                            // Unstorable and duplicate deliveries move the cursor too.
                            if let Some(ext_id) = incoming.notification_id() {
                                let critical = incoming.urgency == Some(Urgency::Critical);
                                cursor.received(ext_id, critical, last_rx);
                            }
                            if let Some(mut event) = self.apply(service_name, incoming).await {
                                if let SubscriberEvent::Notification(delivery) = &mut event {
                                    delivery.cursor = cursor.last;
                                }
                                on_event(event);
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
                    cursor.ping_sent(Instant::now());
                    if write
                        .send(tungstenite::Message::Text(keepalive_frame("ping").into()))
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

        Ok(cursor.last)
    }

    /// Applies one frame received outside [`Self::subscribe_events`] (Android's
    /// foreground service owns its sockets) to the store, exactly as that loop
    /// does. Returns the change to show, or `None` when there is none:
    /// keepalives, unknown or unreadable frames, replays and muted services.
    pub async fn apply_frame(&self, service_name: &str, text: &str) -> Option<SubscriberEvent> {
        match IncomingNotification::parse(text) {
            Ok(incoming) => self.apply(service_name, incoming).await,
            Err(e) => {
                log::warn!("bad notification JSON from {service_name}: {e}");
                None
            }
        }
    }

    async fn apply(
        &self,
        service_name: &str,
        incoming: IncomingNotification,
    ) -> Option<SubscriberEvent> {
        match incoming.msg_type.as_deref() {
            Some("ping" | "pong") => return None,
            Some("dismiss") => {
                return self
                    .apply_dismiss(service_name, &incoming)
                    .await
                    .map(SubscriberEvent::Dismissed);
            }
            Some("badge") => {
                if incoming.badge_count.is_none() {
                    log::debug!("ignoring malformed badge frame from {service_name}");
                }
                return incoming.badge_count.map(|count| SubscriberEvent::Badge {
                    service: service_name.to_string(),
                    count,
                });
            }
            _ => {}
        }

        let Some(title) = incoming.title else {
            log::debug!("skipping non-notification JSON frame from {service_name}");
            return None;
        };

        let mut notification = Notification {
            id: None,
            service: service_name.to_string(),
            title,
            body: incoming.body,
            urgency: incoming.urgency.unwrap_or(Urgency::Passive),
            route: resolve_notification_route(
                service_name,
                incoming.route.as_deref(),
                RouteSource {
                    channel: incoming.channel.as_deref(),
                    channel_uuid: incoming.channel_uuid.as_deref(),
                    message_id: incoming.id,
                },
            ),
            read: false,
            created_at: incoming.sent_at_utc.unwrap_or_else(Utc::now),
            source_id: incoming.id,
            source_channel: incoming.channel.clone(),
            source_channel_uuid: incoming.channel_uuid,
            sound: incoming.sound,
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

        match self.store.insert_notification_if_new(&notification).await {
            Ok(Some(id)) => notification.id = Some(id),
            Ok(None) => {
                log::debug!("skipping replayed notification from {service_name}");
                return None;
            }
            Err(e) => log::warn!("failed to store notification from {service_name}: {e}"),
        }

        should_notify.then(|| {
            SubscriberEvent::Notification(Box::new(ReceivedNotification {
                external_id: incoming.id,
                channel: incoming.channel,
                channel_type: incoming.channel_type,
                from: incoming.from,
                from_type: incoming.from_type,
                sent_at: incoming.sent_at,
                cursor: None,
                notification,
            }))
        })
    }

    /// Mark stored notifications matched by a `dismiss` frame as read. Returns
    /// `None` when the frame is malformed or nothing changed.
    async fn apply_dismiss(
        &self,
        service_name: &str,
        frame: &IncomingNotification,
    ) -> Option<DismissedNotifications> {
        let up_to_id = frame.up_to_id.filter(|id| *id > 0)?;
        let name = frame.channel.as_deref().map(str::trim).unwrap_or("");
        let uuid = frame
            .channel_uuid
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty());
        if name.is_empty() && uuid.is_none() {
            log::debug!("ignoring dismiss frame without channel from {service_name}");
            return None;
        }

        let read_ids = match self
            .store
            .mark_read_by_source(service_name, SourceChannel { name, uuid }, up_to_id)
            .await
        {
            Ok(ids) => ids,
            Err(e) => {
                log::warn!("failed to apply dismiss from {service_name}: {e}");
                return None;
            }
        };
        if read_ids.is_empty() {
            return None;
        }
        Some(DismissedNotifications {
            service: service_name.to_string(),
            channel: (!name.is_empty()).then(|| name.to_string()),
            channel_uuid: uuid.map(str::to_string),
            up_to_id,
            read: NotificationsRead { read_ids },
        })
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

    /// `samples/common/v1/notification_critical.json` of the pinned Proto release.
    const CRITICAL_SAMPLE: &str = include_str!(
        "../../../../../src-tauri/gen/android/app/src/test/resources/samples/common/v1/notification_critical.json"
    );

    #[test]
    fn incoming_frames_parse_through_the_shared_contract() {
        let f = IncomingNotification::parse(
            r#"{"id":12,"channel":"general","channel_uuid":"u-1","title":"Hi","body":"","urgency":"active","sent_at":"2026-12-17T10:00:00Z"}"#,
        )
        .unwrap();
        assert_eq!(f.id, Some(12));
        assert_eq!(f.channel.as_deref(), Some("general"));
        assert_eq!(f.title.as_deref(), Some("Hi"));
        // An explicitly empty body stays Some(""), an omitted route stays None.
        assert_eq!(f.body.as_deref(), Some(""));
        assert_eq!(f.route, None);
        assert_eq!(f.urgency, Some(Urgency::Active));
        assert_eq!(f.sent_at.as_deref(), Some("2026-12-17T10:00:00Z"));
        assert_eq!(
            f.sent_at_utc.unwrap().to_rfc3339(),
            "2026-12-17T10:00:00+00:00"
        );

        // String IDs (the contract's type) work too; urgency defaults to passive.
        let f = IncomingNotification::parse(r#"{"id":"13","title":"t","sent_at":"nope"}"#).unwrap();
        assert_eq!(f.id, Some(13));
        assert_eq!(f.urgency, Some(Urgency::Passive));
        assert_eq!(f.sent_at, None);
        assert_eq!(f.sent_at_utc, None);
        assert_eq!(f.sound, None);

        // A tier this version does not know is shown as active, not dropped.
        let f = IncomingNotification::parse(r#"{"title":"t","urgency":"nuclear"}"#).unwrap();
        assert_eq!(f.urgency, Some(Urgency::Active));
        for bad in [r#"{"title":"t","urgency":3}"#, r#"{"title":"t""#, "[]"] {
            assert!(IncomingNotification::parse(bad).is_err(), "{bad}");
        }

        // Proto's own `critical` sample.
        let f = IncomingNotification::parse(CRITICAL_SAMPLE).unwrap();
        assert_eq!(f.urgency, Some(Urgency::Critical));
        assert_eq!(f.id, Some(98767));
        // It has no title: its channel stands in, so it is not dropped.
        assert_eq!(f.title.as_deref(), Some("#general"));
        assert_eq!(f.sound.as_deref(), Some("critical"));

        // `sound` passes through when it is a valid key, and is dropped otherwise.
        let f = IncomingNotification::parse(r#"{"title":"t","sound":"mention"}"#).unwrap();
        assert_eq!(f.sound.as_deref(), Some("mention"));
        let f = IncomingNotification::parse(r#"{"title":"t","sound":"../x"}"#).unwrap();
        assert_eq!(f.sound, None);

        let f =
            IncomingNotification::parse(r#"{"type":"dismiss","channel":"general","up_to_id":40}"#)
                .unwrap();
        assert_eq!(f.msg_type.as_deref(), Some("dismiss"));
        assert_eq!(f.up_to_id, Some(40));
        assert_eq!(f.channel_uuid, None);

        let f = IncomingNotification::parse(r#"{"type":"badge","count":5}"#).unwrap();
        assert_eq!(f.msg_type.as_deref(), Some("badge"));
        assert_eq!(f.badge_count, Some(5));
        assert!(f.title.is_none());
        let f = IncomingNotification::parse(r#"{"type":"badge","count":0}"#).unwrap();
        assert_eq!(f.badge_count, Some(0));
        for bad in [
            r#"{"type":"badge"}"#,
            r#"{"type":"badge","count":-1}"#,
            r#"{"type":"badge","count":1.5}"#,
            r#"{"type":"badge","count":"many"}"#,
        ] {
            let f = IncomingNotification::parse(bad).unwrap();
            assert_eq!(f.msg_type.as_deref(), Some("badge"));
            assert_eq!(f.badge_count, None, "{bad}");
        }

        // Proto's own samples, both ways.
        let badge = include_str!("../../../../../testdata/proto/flow/v1/notification_badge.json");
        let f = IncomingNotification::parse(badge).unwrap();
        assert_eq!(f.badge_count, Some(3));
        let zero =
            include_str!("../../../../../testdata/proto/flow/v1/notification_badge_zero.json");
        let f = IncomingNotification::parse(zero).unwrap();
        assert_eq!(f.badge_count, Some(0));
        let ping =
            include_str!("../../../../../testdata/proto/flow/v1/notification_keepalive_ping.json");
        assert_eq!(keepalive_frame("ping"), ping.trim());
        let pong =
            include_str!("../../../../../testdata/proto/flow/v1/notification_keepalive_pong.json");
        assert_eq!(keepalive_frame("pong"), pong.trim());

        let f = IncomingNotification::parse(ping).unwrap();
        assert_eq!(f.msg_type.as_deref(), Some("ping"));

        // Keepalive-free frames without a title are not notifications.
        assert!(IncomingNotification::parse(r#"{"type":"hello"}"#)
            .unwrap()
            .title
            .is_none());
        assert!(IncomingNotification::parse("[1]").is_err());
        assert!(IncomingNotification::parse("not json").is_err());
    }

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
            crate::infra::sqlite::SqliteStore::open(":memory:")
                .await
                .unwrap(),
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

        let captured = received.lock().unwrap().clone();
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
            get(
                move |Query(q): Query<HashMap<String, String>>,
                      headers: HeaderMap,
                      ws: WebSocketUpgrade| {
                    let s = seen_clone.clone();
                    *s.since_query.lock().unwrap() = q.get("since").cloned();
                    *s.last_event_id.lock().unwrap() = headers
                        .get("last-event-id")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string);
                    async move {
                        ws.on_upgrade(move |mut socket: WebSocket| async move {
                            let _ = socket
                                .send(AxumMessage::Text(r#"{"type":"pong"}"#.into()))
                                .await;
                            let _ = socket
                                .send(AxumMessage::Text(r#"{"type":"ping"}"#.into()))
                                .await;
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
                            let _ = socket
                                .send(AxumMessage::Text(payload.to_string().into()))
                                .await;
                            let _ = socket.send(AxumMessage::Close(None)).await;
                        })
                    }
                },
            ),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let store: Arc<dyn Store> = Arc::new(
            crate::infra::sqlite::SqliteStore::open(":memory:")
                .await
                .unwrap(),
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
                    delay_secs: None,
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

        let captured = deliveries.lock().unwrap().clone();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].external_id, Some(99));
        assert_eq!(captured[0].channel.as_deref(), Some("ops"));
        assert_eq!(captured[0].from.as_deref(), Some("alice"));
        assert_eq!(captured[0].notification.urgency, Urgency::Passive);
        assert_eq!(
            captured[0].notification.route.as_deref(),
            Some("/chat?channel=ops&message_id=99")
        );

        let stored = store.list_notifications(10, None).await.unwrap();
        assert_eq!(
            stored[0].route.as_deref(),
            Some("/chat?channel=ops&message_id=99")
        );
    }

    fn route(route: Option<&str>, channel: Option<&str>, id: Option<i64>) -> Option<String> {
        resolve_notification_route(
            "sharkfin",
            route,
            RouteSource {
                channel,
                channel_uuid: None,
                message_id: id,
            },
        )
    }

    #[test]
    fn resolve_route_builds_chat_link_from_channel_when_route_missing() {
        assert_eq!(
            route(None, Some("general"), Some(7)).as_deref(),
            Some("/chat?channel=general&message_id=7")
        );
        assert_eq!(
            route(Some("  "), Some("dm alice"), None).as_deref(),
            Some("/chat?channel=dm+alice")
        );
        assert_eq!(route(None, None, Some(7)), None);
    }

    #[test]
    fn resolve_route_maps_sharkfin_native_routes() {
        assert_eq!(
            route(Some("/channels/ops"), None, Some(12)).as_deref(),
            Some("/chat?channel=ops&message_id=12")
        );
        assert_eq!(
            route(Some("/?channel=ops&message_id=5"), None, Some(99)).as_deref(),
            Some("/chat?channel=ops&message_id=5")
        );
        assert_eq!(
            route(Some("/"), Some("ops"), Some(3)).as_deref(),
            Some("/chat?channel=ops&message_id=3")
        );
        assert_eq!(
            route(Some("chat/my%20room"), Some("ignored"), Some(4)).as_deref(),
            Some("/chat?channel=my+room&message_id=4")
        );
        assert_eq!(
            route(Some("/chat?messageId=8"), Some("ops"), Some(9)).as_deref(),
            Some("/chat?message_id=8&channel=ops")
        );
    }

    #[test]
    fn resolve_route_passes_seq_routes_through_without_message_id() {
        let uuid = "3f1c0e9a-1b2c-4d5e-8f90-123456789abc";
        let r = format!("/chat?channel={uuid}&seq=42");
        assert_eq!(
            route(Some(&r), Some("ops"), Some(9001)).as_deref(),
            Some(r.as_str())
        );
        assert_eq!(route(Some(&r), None, None).as_deref(), Some(r.as_str()));
        // Sharkfin web-root form maps to /chat, still without message_id.
        assert_eq!(
            route(Some(&format!("/?channel={uuid}&seq=7")), None, Some(5)).as_deref(),
            Some(format!("/chat?channel={uuid}&seq=7").as_str())
        );
        // A seq route that omits the channel takes it from the frame.
        assert_eq!(
            route(Some("/chat?seq=3"), Some(uuid), Some(5)).as_deref(),
            Some(format!("/chat?seq=3&channel={uuid}").as_str())
        );
    }

    #[test]
    fn resolve_route_maps_permalink_paths_to_channel_and_seq() {
        for r in ["/c/ops/42", "/chat/c/ops/42", "chat/c/ops/42/"] {
            assert_eq!(
                route(Some(r), Some("ignored"), Some(900)).as_deref(),
                Some("/chat?seq=42&channel=ops"),
                "{r}"
            );
        }
        // Without a seq the frame's message id still addresses the message.
        assert_eq!(
            route(Some("/chat/c/my%20room"), None, Some(5)).as_deref(),
            Some("/chat?channel=my+room&message_id=5")
        );
        // A channel that is itself called `c` keeps working.
        assert_eq!(
            route(Some("/chat/c"), None, Some(5)).as_deref(),
            Some("/chat?channel=c&message_id=5")
        );
    }

    #[test]
    fn resolve_route_passes_through_other_services() {
        assert_eq!(
            route(Some("/nexus#/jobs"), None, None).as_deref(),
            Some("/nexus#/jobs")
        );
        assert_eq!(route(Some("/"), None, None).as_deref(), Some("/"));
        assert_eq!(route(Some("/chat"), None, None).as_deref(), Some("/chat"));
    }

    #[test]
    fn resolve_route_prefers_channel_uuid_in_fallback() {
        let src = RouteSource {
            channel: Some("ops"),
            channel_uuid: Some("4f0c-uuid"),
            message_id: Some(7),
        };
        assert_eq!(
            resolve_notification_route("sharkfin", None, src).as_deref(),
            Some("/chat?channel=4f0c-uuid&message_id=7")
        );
        // A route that already names the channel (by uuid) wins over a
        // differing frame name, and its message_id is kept.
        let src = RouteSource {
            channel: Some("ops-renamed"),
            channel_uuid: None,
            message_id: Some(99),
        };
        assert_eq!(
            resolve_notification_route(
                "sharkfin",
                Some("/chat?channel=4f0c-uuid&message_id=7"),
                src
            )
            .as_deref(),
            Some("/chat?channel=4f0c-uuid&message_id=7")
        );
    }

    #[test]
    fn resolve_route_keeps_seq_without_adding_message_id() {
        assert_eq!(
            route(Some("/chat?channel=ops&seq=42"), Some("ops"), Some(900)).as_deref(),
            Some("/chat?channel=ops&seq=42")
        );
    }

    #[test]
    fn resolve_route_only_rewrites_chat_service() {
        let src = RouteSource {
            channel: Some("ops"),
            channel_uuid: None,
            message_id: Some(5),
        };
        assert_eq!(resolve_notification_route("nexus", None, src), None);
        assert_eq!(
            resolve_notification_route("nexus", Some(" /channels/ops "), src).as_deref(),
            Some("/channels/ops")
        );
        assert_eq!(
            resolve_notification_route("Chat", Some("/channels/ops"), src).as_deref(),
            Some("/chat?channel=ops&message_id=5")
        );
    }

    #[test]
    fn subscribe_url_requests_dismiss_frames() {
        let url = build_subscribe_url(
            "wss://chat.example.com/notifications/subscribe",
            &SubscribeOptions {
                since: Some(7),
                ..SubscribeOptions::default()
            },
        )
        .unwrap();
        let parsed = Url::parse(&url).unwrap();
        let pairs: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("dismiss").map(String::as_str), Some("true"));
        assert_eq!(pairs.get("since").map(String::as_str), Some("7"));
    }

    #[tokio::test]
    async fn dismiss_frames_mark_matching_notifications_read() {
        let app = Router::new().route(
            "/notifications/subscribe",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket: WebSocket| async move {
                    let frames = [
                        serde_json::json!({"id": 10, "channel": "ops", "channel_uuid": "u-ops", "title": "a"}),
                        serde_json::json!({"id": 20, "channel": "ops", "channel_uuid": "u-ops", "title": "b"}),
                        serde_json::json!({"id": 30, "channel": "ops", "channel_uuid": "u-ops", "title": "c"}),
                        serde_json::json!({"id": 15, "channel": "general", "title": "d"}),
                        // Other channel: nothing matches -> no event.
                        serde_json::json!({"type": "dismiss", "channel": "random", "up_to_id": 100}),
                        // Malformed: no up_to_id -> ignored.
                        serde_json::json!({"type": "dismiss", "channel": "ops"}),
                        // UUID match, renamed channel name.
                        serde_json::json!({"type": "dismiss", "channel": "ops-renamed", "channel_uuid": "u-ops", "up_to_id": 20}),
                        // Name match (no uuid on either side).
                        serde_json::json!({"type": "dismiss", "channel": "general", "up_to_id": 15}),
                    ];
                    for f in frames {
                        let _ = socket.send(AxumMessage::Text(f.to_string().into())).await;
                    }
                    let _ = socket.send(AxumMessage::Close(None)).await;
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let store: Arc<dyn Store> = Arc::new(
            crate::infra::sqlite::SqliteStore::open(":memory:")
                .await
                .unwrap(),
        );
        let subscriber = NotificationSubscriber::new(store.clone());
        let events: Arc<Mutex<Vec<SubscriberEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);

        subscriber
            .subscribe_events(
                "sharkfin",
                &format!("ws://{addr}/notifications/subscribe"),
                None,
                SubscribeOptions::default(),
                move |e| events_clone.lock().unwrap().push(e),
            )
            .await
            .unwrap();

        let events = events.lock().unwrap().clone();
        let local_ids: Vec<i64> = events
            .iter()
            .filter_map(|e| match e {
                SubscriberEvent::Notification(n) => n.notification.id,
                _ => None,
            })
            .collect();
        assert_eq!(
            local_ids.len(),
            4,
            "delivered notifications carry stored ids"
        );

        let dismissed: Vec<&DismissedNotifications> = events
            .iter()
            .filter_map(|e| match e {
                SubscriberEvent::Dismissed(d) => Some(d),
                _ => None,
            })
            .collect();
        assert_eq!(dismissed.len(), 2);
        assert_eq!(dismissed[0].read.read_ids, vec![local_ids[0], local_ids[1]]);
        assert_eq!(dismissed[0].channel_uuid.as_deref(), Some("u-ops"));
        assert_eq!(dismissed[1].read.read_ids, vec![local_ids[3]]);

        let stored = store.list_notifications(10, None).await.unwrap();
        let unread: Vec<Option<i64>> = stored
            .iter()
            .filter(|n| !n.read)
            .map(|n| n.source_id)
            .collect();
        assert_eq!(unread, vec![Some(30)]);
    }

    #[test]
    fn critical_moves_the_cursor_only_after_an_answered_ping() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut cursor = ReplayCursor::new(Some(3), Some(45));

        cursor.received(10, true, at(0));
        assert_eq!(cursor.last, Some(3));
        // Sent inside the delay: its answer proves nothing, however late.
        cursor.ping_sent(at(40));
        cursor.ping_sent(at(60));
        cursor.pong_received();
        assert_eq!(cursor.last, Some(3));
        // An overtaken notification still counts while the critical one waits.
        cursor.received(8, false, at(61));
        assert_eq!(cursor.last, Some(8));
        cursor.pong_received();
        assert_eq!(cursor.last, Some(10));
        assert!(cursor.held.is_empty());
    }

    #[test]
    fn unsolicited_pongs_do_not_release_a_critical() {
        let start = Instant::now();
        let mut cursor = ReplayCursor::new(None, Some(45));
        cursor.pong_received();
        cursor.received(10, true, start);
        cursor.ping_sent(start + Duration::from_secs(40));
        cursor.ping_sent(start + Duration::from_secs(60));
        cursor.pong_received();
        assert_eq!(cursor.last, None);
        cursor.pong_received();
        assert_eq!(cursor.last, Some(10));
    }

    #[test]
    fn later_notifications_release_only_the_criticals_before_them() {
        let now = Instant::now();
        let mut cursor = ReplayCursor::new(None, Some(45));
        cursor.received(10, true, now);
        cursor.received(12, true, now);
        cursor.received(11, false, now);
        assert_eq!(cursor.last, Some(11));
        assert_eq!(cursor.held.len(), 1);
        cursor.received(13, false, now);
        assert_eq!(cursor.last, Some(13));
        assert!(cursor.held.is_empty());
    }

    #[test]
    fn critical_moves_the_cursor_at_once_without_a_delay() {
        for delay in [None, Some(0)] {
            let mut cursor = ReplayCursor::new(Some(3), delay);
            cursor.received(10, true, Instant::now());
            assert_eq!(cursor.last, Some(10));
        }
    }

    #[test]
    fn subscribe_url_asks_for_the_delay() {
        let url = |delay_secs| {
            let opts = SubscribeOptions {
                delay_secs,
                ..SubscribeOptions::default()
            };
            build_subscribe_url("wss://chat.example/n?full_body=true", &opts).unwrap()
        };
        assert!(url(Some(45)).contains("&delay=45s"));
        assert!(!url(None).contains("delay"));
        assert!(!url(Some(0)).contains("delay"));
    }

    #[tokio::test]
    async fn badge_frames_emit_events_without_persisting_or_advancing_cursor() {
        let app = Router::new().route(
            "/notifications/subscribe",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket: WebSocket| async move {
                    let frames = [
                        serde_json::json!({"type": "badge", "count": 0}),
                        serde_json::json!({"id": 7, "title": "work item ready"}),
                        serde_json::json!({"type": "badge", "count": 5}),
                        // Malformed / negative: ignored.
                        serde_json::json!({"type": "badge", "count": -2}),
                        serde_json::json!({"type": "badge", "count": "many"}),
                        serde_json::json!({"type": "badge"}),
                        // A badge frame never counts as a notification, even
                        // with notification-looking fields.
                        serde_json::json!({"type": "badge", "count": 3, "id": 500, "title": "x"}),
                        // Meant for the user's own stream in the shell.
                        serde_json::json!({
                            "type": "ceremony_status", "request_id": "cer_1",
                            "state": "CEREMONY_STATE_READY"
                        }),
                    ];
                    for f in frames {
                        let _ = socket.send(AxumMessage::Text(f.to_string().into())).await;
                    }
                    let _ = socket.send(AxumMessage::Close(None)).await;
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let store: Arc<dyn Store> = Arc::new(
            crate::infra::sqlite::SqliteStore::open(":memory:")
                .await
                .unwrap(),
        );
        let subscriber = NotificationSubscriber::new(store.clone());
        let events: Arc<Mutex<Vec<SubscriberEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);

        let max_id = subscriber
            .subscribe_events(
                "flow",
                &format!("ws://{addr}/notifications/subscribe"),
                None,
                SubscribeOptions {
                    since: Some(3),
                    ..SubscribeOptions::default()
                },
                move |e| events_clone.lock().unwrap().push(e),
            )
            .await
            .unwrap();

        assert_eq!(max_id, Some(7), "badge frames never advance the cursor");

        let events = events.lock().unwrap().clone();
        let badges: Vec<(String, u64)> = events
            .iter()
            .filter_map(|e| match e {
                SubscriberEvent::Badge { service, count } => Some((service.clone(), *count)),
                _ => None,
            })
            .collect();
        assert_eq!(
            badges,
            vec![
                ("flow".to_string(), 0),
                ("flow".to_string(), 5),
                ("flow".to_string(), 3)
            ]
        );
        let notifications = events
            .iter()
            .filter(|e| matches!(e, SubscriberEvent::Notification(_)))
            .count();
        assert_eq!(notifications, 1);

        let stored = store.list_notifications(10, None).await.unwrap();
        assert_eq!(stored.len(), 1, "badge frames are not persisted");
        assert_eq!(stored[0].source_id, Some(7));
    }
}
