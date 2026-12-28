//! Keeps one notification WebSocket open per connected user and discovered
//! service that advertises a `notification_path`.
//!
//! Each user's supervisor reconciles their running streams against discovery (on
//! every `services_tx` update and on a timer): services that come online get a
//! stream, services that go away (or move) have theirs stopped. Each stream
//! reconnects with its own exponential backoff, authenticates with the token of
//! the user's own session or doesn't connect at all, and resumes from the user's
//! replay cursor for that service, saved to the store with every notification:
//! what arrives while the user is away is replayed when they come back.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use scope_core::domain::TrackedService;
use scope_core::infra::discovery::notifications::{
    NotificationSubscriber, SubscribeOptions, SubscriberEvent,
};
use tokio::sync::watch;

use crate::routes;
use crate::state::AppState;
use crate::users::{Task, User};

const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A connection that lived this long resets the backoff.
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);
/// How often discovery is re-read when no `services_tx` update arrives.
const RECONCILE_INTERVAL: Duration = Duration::from_secs(30);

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

/// The streams to keep open, `service -> subscribe URL`: only of services that
/// may get the user's token. What another one sends isn't meant for this user.
pub fn wanted_streams(services: &[TrackedService]) -> HashMap<String, String> {
    services
        .iter()
        .filter(|s| s.connected && s.may_get_user_token())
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

/// The token for `service`'s stream: of one of the user's own open sessions, if
/// discovery still has the service at `url` and it may get the user's token.
async fn stream_token(
    state: &AppState,
    user: &User,
    service: &str,
    url: &str,
) -> Option<(String, String)> {
    let wanted = wanted_streams(&state.discovery.services().await);
    if wanted.get(service).map(String::as_str) != Some(url) {
        return None;
    }
    for cookie in user.cookies() {
        let token = routes::proxy::session_token(state, user.owner.fort(), &cookie).await;
        if let Some(token) = token.filter(|t| !t.is_empty()) {
            return Some((token, cookie));
        }
    }
    // No session gives a token any more: they may have ended.
    user.check_sessions();
    None
}

/// Runs the user's streams until dropped.
pub async fn run(state: Arc<AppState>, user: Arc<User>) {
    let mut services_rx = state.services_tx.subscribe();
    let mut running: HashMap<String, (String, Task)> = HashMap::new();
    loop {
        let next = wanted_streams(&state.discovery.services().await);
        let spawn = reconcile(&mut running, &next, drop);
        // A service that went away (or offline) has no open actions to show.
        for name in user.badges().into_keys() {
            if !next.contains_key(&name) {
                user.set_badge(&name, 0);
            }
        }
        for (name, url) in spawn {
            log::info!("subscribing a user to notifications from {name} at {url}");
            let stream = keep_stream(
                Arc::clone(&state),
                Arc::clone(&user),
                name.clone(),
                url.clone(),
            );
            running.insert(name, (url, Task::spawn(stream)));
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
}

async fn keep_stream(state: Arc<AppState>, user: Arc<User>, service: String, url: String) {
    let mut backoff = MIN_BACKOFF;
    loop {
        let started = Instant::now();
        run_stream(&state, &user, &service, &url).await;
        if started.elapsed() >= HEALTHY_CONNECTION {
            backoff = MIN_BACKOFF;
        }
        tokio::time::sleep(backoff).await;
        backoff = next_backoff(backoff);
    }
}

/// Runs one connection until it ends, advancing the user's cursor for the service.
async fn run_stream(state: &AppState, user: &Arc<User>, service: &str, url: &str) {
    let Some((token, cookie)) = stream_token(state, user, service, url).await else {
        log::debug!("no user token for notifications from {service}");
        return;
    };
    let fort = user.owner.fort();
    let store = state.store.for_owner(user.owner.clone());
    let since = store
        .get_notification_cursor(fort, service)
        .await
        .unwrap_or(0);
    let opts = SubscribeOptions {
        since: (since > 0).then_some(since),
        ..SubscribeOptions::default()
    };
    let save = |cursor: i64| {
        let store = &store;
        async move {
            let saved = store.update_notification_cursor(fort, service, cursor);
            if let Err(e) = saved.await {
                log::warn!("failed to save the {service} notification cursor: {e}");
            }
        }
    };
    let (seen_tx, mut seen) = watch::channel(since);
    let subscriber = NotificationSubscriber::new(Arc::clone(&store));
    let events = {
        let user = Arc::clone(user);
        subscriber.subscribe_events(service, url, Some(&token), opts, move |event| {
            if let SubscriberEvent::Notification(n) = &event {
                if let Some(cursor) = n.cursor {
                    seen_tx.send_replace(cursor);
                }
            }
            routes::shell_ws::forward_subscriber_event(&user, event)
        })
    };
    // The stream is cut when the user leaves, so save as it goes.
    let saving = async {
        while seen.changed().await.is_ok() {
            let cursor = *seen.borrow_and_update();
            save(cursor).await;
        }
        std::future::pending::<()>().await
    };
    let result = tokio::select! {
        result = events => result,
        _ = saving => return,
    };
    match result {
        Ok(Some(cursor)) if cursor > since => save(cursor).await,
        Ok(_) => {}
        Err(e) => {
            log::warn!("notification subscriber for {service} failed: {e}");
            if matches!(e, scope_core::Error::Unauthorized(_)) {
                state.tokens.lock().await.forget(&cookie);
                user.check_sessions();
            }
        }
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
    fn wants_no_service_that_may_not_get_the_users_token() {
        let mut probed = tracked("probed", "http://probed", Some("/n"));
        probed.from_pylon = false;
        let mut hosted = tracked("rt_1", "http://rt", Some("/n"));
        hosted.project_id = Some("prj_1".into());
        assert!(wanted_streams(&[probed, hosted]).is_empty());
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
}
