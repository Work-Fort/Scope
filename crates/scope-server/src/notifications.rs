//! Keeps one notification WebSocket open per discovered service that
//! advertises a `notification_path`.
//!
//! A supervisor reconciles the running streams against discovery (on every
//! `services_tx` update and on a timer): services that come online get a
//! stream, services that go away (or move) have theirs stopped. Each stream
//! reconnects with its own exponential backoff, attaches the fort's cached
//! token when there is a valid one, and resumes from its own replay cursor
//! (per service, kept in memory across reconnects and restarts of the stream,
//! and saved to the store).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use scope_core::domain::TrackedService;
use scope_core::infra::discovery::notifications::{NotificationSubscriber, SubscribeOptions};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::routes;
use crate::state::AppState;

const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A connection that lived this long resets the backoff.
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);
/// How often discovery is re-read when no `services_tx` update arrives.
const RECONCILE_INTERVAL: Duration = Duration::from_secs(30);

/// Replay cursor per service name.
type Cursors = Arc<Mutex<HashMap<String, i64>>>;

/// Builds the subscribe URL of a service: its base URL as a WebSocket URL
/// plus the advertised `notification_path`, without duplicate slashes.
pub fn subscribe_url(base_url: &str, notification_path: &str) -> Option<String> {
    let path = notification_path.trim();
    if path.is_empty() {
        return None;
    }
    let clean = base_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = clean.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = clean.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if clean.starts_with("wss://") || clean.starts_with("ws://") {
        clean.to_string()
    } else {
        return None;
    };
    Some(format!("{ws_base}/{}", path.trim_start_matches('/')))
}

/// The streams to keep open, `service -> subscribe URL`.
pub fn wanted_streams(services: &[TrackedService]) -> HashMap<String, String> {
    services
        .iter()
        .filter(|s| s.connected && !s.is_hosted())
        .filter_map(|s| {
            let path = s.notification_path.as_deref()?;
            Some((s.name.clone(), subscribe_url(&s.base_url, path)?))
        })
        .collect()
}

/// Reconciles the running stream tasks (`service -> (url, handle)`) against
/// the wanted streams: aborts every task whose service is gone or whose URL
/// changed, and returns the services (with their URL) that need a new task.
pub fn reconcile<H>(
    running: &mut HashMap<String, (String, H)>,
    next: &HashMap<String, String>,
    mut abort: impl FnMut(H),
) -> Vec<(String, String)> {
    let stale: Vec<String> = running
        .iter()
        .filter(|(name, (url, _))| next.get(*name) != Some(url))
        .map(|(name, _)| name.clone())
        .collect();
    for name in stale {
        if let Some((_, handle)) = running.remove(&name) {
            abort(handle);
        }
    }
    let mut spawn: Vec<(String, String)> = next
        .iter()
        .filter(|(name, _)| !running.contains_key(*name))
        .map(|(name, url)| (name.clone(), url.clone()))
        .collect();
    spawn.sort();
    spawn
}

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// The fort's background token, unless it is (nearly) expired.
async fn fort_token(state: &AppState, fort: &str) -> Option<String> {
    let token = state.tokens.lock().await.fresh_background(fort);
    token.filter(|t| !t.is_empty())
}

/// The token for `service`'s stream: the fort's, if discovery still has the
/// service at `url` and it may get the user's token.
async fn stream_token(state: &AppState, fort: &str, service: &str, url: &str) -> Option<String> {
    let services = state.discovery.services().await;
    let allowed = services.into_iter().any(|s| {
        s.may_get_user_token() && wanted_streams(&[s]).get(service).map(String::as_str) == Some(url)
    });
    if allowed {
        fort_token(state, fort).await
    } else {
        None
    }
}

/// Spawns the supervisor; it runs for the life of the process.
pub fn start(state: Arc<AppState>, fort: String) {
    tokio::spawn(async move {
        let cursors: Cursors = Arc::default();
        let mut services_rx = state.services_tx.subscribe();
        let mut running: HashMap<String, (String, JoinHandle<()>)> = HashMap::new();
        loop {
            let services = state.discovery.services().await;
            let next = wanted_streams(&services);
            let mut stopped = Vec::new();
            let spawn = reconcile(&mut running, &next, |h| h.abort());
            for name in state.badge_snapshot().into_keys() {
                if !next.contains_key(&name) {
                    stopped.push(name);
                }
            }
            // A service that went away (or offline) has no open actions to show.
            for name in stopped {
                state.clear_badge(&name);
            }
            for (name, url) in spawn {
                log::info!("subscribing to notifications from {name} at {url}");
                let handle = spawn_stream(
                    Arc::clone(&state),
                    fort.clone(),
                    name.clone(),
                    url.clone(),
                    Arc::clone(&cursors),
                );
                running.insert(name, (url, handle));
            }
            tokio::select! {
                r = services_rx.recv() => {
                    if matches!(r, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                        tokio::time::sleep(RECONCILE_INTERVAL).await;
                    }
                }
                _ = tokio::time::sleep(RECONCILE_INTERVAL) => {}
            }
        }
    });
}

fn spawn_stream(
    state: Arc<AppState>,
    fort: String,
    service: String,
    url: String,
    cursors: Cursors,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut backoff = MIN_BACKOFF;
        loop {
            let started = Instant::now();
            run_stream(&state, &fort, &service, &url, &cursors).await;
            if started.elapsed() >= HEALTHY_CONNECTION {
                backoff = MIN_BACKOFF;
            }
            tokio::time::sleep(backoff).await;
            backoff = next_backoff(backoff);
        }
    })
}

/// Runs one connection until it ends, advancing the service's cursor.
async fn run_stream(state: &AppState, fort: &str, service: &str, url: &str, cursors: &Cursors) {
    let stored = state
        .store
        .get_notification_cursor(fort, service)
        .await
        .unwrap_or(0);
    let since = {
        let mut c = cursors.lock().await;
        let entry = c.entry(service.to_string()).or_insert(0);
        *entry = (*entry).max(stored);
        (*entry > 0).then_some(*entry)
    };
    let token = stream_token(state, fort, service, url).await;
    let opts = SubscribeOptions {
        since,
        ..SubscribeOptions::default()
    };
    let sinks = state.subscriber_sinks();
    let result = NotificationSubscriber::new(Arc::clone(&state.store))
        .subscribe_events(service, url, token.as_deref(), opts, move |event| {
            routes::shell_ws::forward_subscriber_event(&sinks, event)
        })
        .await;
    match result {
        Ok(Some(max_id)) if Some(max_id) != since => {
            {
                let mut c = cursors.lock().await;
                let entry = c.entry(service.to_string()).or_insert(0);
                *entry = (*entry).max(max_id);
            }
            let _ = state
                .store
                .update_notification_cursor(fort, service, max_id)
                .await;
        }
        Ok(_) => {}
        Err(e) => log::warn!("notification subscriber for {service} failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tracked(name: &str, base_url: &str, path: Option<&str>) -> TrackedService {
        TrackedService {
            name: name.into(),
            label: name.into(),
            route: format!("/{name}"),
            base_url: base_url.into(),
            ui: true,
            connected: true,
            setup_mode: false,
            admin_only: false,
            display: "nav".into(),
            ws_paths: vec![],
            notification_path: path.map(Into::into),
            version: None,
            ui_hash: None,
            commands_path: None,
            notification_sounds: Default::default(),
            capabilities: vec![],
            capability_base_paths: Default::default(),
            project_id: None,
            route_id: None,
            from_pylon: true,
        }
    }

    #[test]
    fn builds_subscribe_urls_without_duplicate_slashes() {
        assert_eq!(
            subscribe_url("https://flow.example/", "/notifications/subscribe").as_deref(),
            Some("wss://flow.example/notifications/subscribe")
        );
        assert_eq!(
            subscribe_url("http://127.0.0.1:9000", "n").as_deref(),
            Some("ws://127.0.0.1:9000/n")
        );
        assert_eq!(subscribe_url("ftp://a", "/n"), None);
        assert_eq!(subscribe_url("https://a", " "), None);
    }

    #[test]
    fn wants_every_connected_service_with_a_notification_path() {
        let mut offline = tracked("hive", "https://hive.example", Some("/n"));
        offline.connected = false;
        let services = vec![
            tracked(
                "sharkfin",
                "https://chat.example",
                Some("/notifications/subscribe"),
            ),
            tracked(
                "flow",
                "https://flow.example",
                Some("/notifications/subscribe"),
            ),
            tracked("nexus", "https://nexus.example", None),
            offline,
        ];
        let wanted = wanted_streams(&services);
        assert_eq!(wanted.len(), 2);
        assert_eq!(wanted["flow"], "wss://flow.example/notifications/subscribe");
        assert_eq!(
            wanted["sharkfin"],
            "wss://chat.example/notifications/subscribe"
        );
    }

    #[test]
    fn reconcile_spawns_new_and_stops_removed_services() {
        let map = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let mut running: HashMap<String, (String, u32)> = HashMap::new();
        let mut aborted = Vec::new();

        // Only Sharkfin at boot; Flow comes online later.
        let spawn = reconcile(&mut running, &map(&[("sharkfin", "wss://c")]), |h| {
            aborted.push(h)
        });
        assert_eq!(spawn, [("sharkfin".to_string(), "wss://c".to_string())]);
        running.insert("sharkfin".into(), ("wss://c".into(), 1));

        let both = map(&[("sharkfin", "wss://c"), ("flow", "wss://f")]);
        let spawn = reconcile(&mut running, &both, |h| aborted.push(h));
        assert_eq!(spawn, [("flow".to_string(), "wss://f".to_string())]);
        running.insert("flow".into(), ("wss://f".into(), 2));
        assert!(reconcile(&mut running, &both, |h| aborted.push(h)).is_empty());

        // Flow goes away: its stream is stopped.
        let spawn = reconcile(&mut running, &map(&[("sharkfin", "wss://c")]), |h| {
            aborted.push(h)
        });
        assert!(spawn.is_empty());
        assert_eq!(aborted, [2]);
        assert_eq!(running.len(), 1);
    }

    #[test]
    fn backoff_is_capped() {
        let mut b = MIN_BACKOFF;
        for _ in 0..10 {
            b = next_backoff(b);
        }
        assert_eq!(b, MAX_BACKOFF);
    }

    /// Fake service: each connection records its `since` query and sends the
    /// next script of frames, then closes.
    #[allow(clippy::result_large_err)] // tungstenite callback signature
    async fn fake_service(
        scripts: Vec<Vec<serde_json::Value>>,
    ) -> (String, Arc<std::sync::Mutex<Vec<Option<String>>>>) {
        use futures_util::SinkExt;
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        use tokio_tungstenite::tungstenite::Message;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen);
        tokio::spawn(async move {
            for frames in scripts {
                let (stream, _) = listener.accept().await.unwrap();
                let seen = Arc::clone(&seen_clone);
                let mut ws = tokio_tungstenite::accept_hdr_async(
                    stream,
                    move |req: &Request, resp: Response| {
                        let since = req.uri().query().and_then(|q| {
                            q.split('&')
                                .find_map(|kv| kv.strip_prefix("since=").map(str::to_string))
                        });
                        seen.lock().unwrap().push(since);
                        Ok(resp)
                    },
                )
                .await
                .unwrap();
                for frame in frames {
                    ws.send(Message::text(frame.to_string())).await.unwrap();
                }
                let _ = ws.close(None).await;
            }
        });
        (format!("http://{addr}"), seen)
    }

    fn state(store: Arc<dyn scope_core::domain::Store>) -> AppState {
        let (notify_tx, _) = tokio::sync::broadcast::channel(16);
        let (read_tx, _) = tokio::sync::broadcast::channel(16);
        let (services_tx, _) = tokio::sync::broadcast::channel(4);
        AppState {
            store,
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
        }
    }

    #[tokio::test]
    async fn only_fort_wide_services_from_pylon_stream_with_the_token() {
        let state = state(scope_core::open_store(":memory:").await.unwrap());
        let jwt = "background-token";
        state.tokens.lock().await.insert("default", "c=1", jwt);
        let flow = tracked("flow", "http://flow", Some("/n"));
        let mut probed = tracked("probed", "http://probed", Some("/n"));
        probed.from_pylon = false;
        let mut hosted = tracked("rt_1", "http://rt", Some("/n"));
        hosted.project_id = Some("prj_1".into());
        let services = vec![flow, probed, hosted];
        assert!(!wanted_streams(&services).contains_key("rt_1"));
        state.discovery.set_services(services).await;

        let token = |name: &'static str, url: &'static str| {
            let state = &state;
            async move { stream_token(state, "default", name, url).await }
        };
        assert_eq!(token("flow", "ws://flow/n").await.as_deref(), Some(jwt));
        // The service moved: the old address gets nothing.
        assert_eq!(token("flow", "ws://old/n").await, None);
        assert_eq!(token("probed", "ws://probed/n").await, None);
        assert_eq!(token("rt_1", "ws://rt/n").await, None);
    }

    #[tokio::test]
    async fn reconnects_resume_from_the_services_own_cursor() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let state = state(store.clone());
        let note = |id: i64| {
            serde_json::json!({
                "id": id, "title": format!("n{id}"), "sent_at": "2026-12-15T10:00:00Z",
            })
        };
        let (base, seen) = fake_service(vec![vec![note(10), note(11)], vec![note(12)]]).await;
        let url = subscribe_url(&base, "/notifications/subscribe").unwrap();
        let cursors: Cursors = Arc::default();

        run_stream(&state, "default", "flow", &url, &cursors).await;
        run_stream(&state, "default", "flow", &url, &cursors).await;

        assert_eq!(*seen.lock().unwrap(), vec![None, Some("11".to_string())]);
        assert_eq!(cursors.lock().await["flow"], 12);
        assert_eq!(
            store
                .get_notification_cursor("default", "flow")
                .await
                .unwrap(),
            12
        );
        assert_eq!(
            store
                .get_notification_cursor("default", "sharkfin")
                .await
                .unwrap(),
            0
        );
    }
}
