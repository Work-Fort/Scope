//! Desktop notification feed (Linux / macOS / Windows).
//!
//! While Scope Desktop runs, keep one Sharkfin `/notifications/subscribe`
//! WebSocket open for the default fort's stored OIDC session, plus one stream
//! per other discovered service that advertises a `notification_path`
//! (authenticated with the fort's OIDC access token, each resuming from its
//! own `(fort, service)` replay cursor). Each delivery is
//! persisted by `NotificationSubscriber` and forwarded to the webview as a
//! Tauri event, as are the rows a Sharkfin `dismiss` frame marked read
//! ([`crate::bell_events`]). The frontend owns display policy (mute, quiet hours, window
//! focus), plays the per-app notification sound and asks Rust to raise the
//! native toast via [`show`] (silent when Scope played its own sound).
//!
//! On Linux the toast is raised with `notify-rust` and a freedesktop `default`
//! action, so clicking it focuses the main window and emits
//! [`OPEN_ROUTE_EVENT`] with the notification's route (the shell turns that
//! into a `workfort:open-route` window event, as Android's `MainActivity` does).
//! Elsewhere it falls back to `tauri-plugin-notification`.
//!
//! Android keeps its own foreground service (`SharkfinNotificationService`),
//! which feeds the bell through `android_bell.rs`, so this module is only started on desktop.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use scope_core::domain::{Store, StoredOidcSession, TrackedService};
use scope_core::infra::discovery::notifications::{
    NotificationSubscriber, SubscribeOptions, SubscriberEvent,
};
#[cfg(any(target_os = "linux", test))]
use tauri::{Emitter, Manager};

use crate::bell_events::{self, BellEvent};
use crate::proxy::AppState;

/// Tauri event carrying the route of a clicked desktop toast to the frontend.
#[cfg(any(target_os = "linux", test))]
pub const OPEN_ROUTE_EVENT: &str = "workfort://open-route";

/// Freedesktop action key servers invoke when the toast body is clicked.
#[cfg(any(target_os = "linux", test))]
pub const DEFAULT_ACTION: &str = "default";

pub(crate) const MAIN_WINDOW: &str = "main";

const FORT: &str = "default";
const NO_SESSION_RECHECK: Duration = Duration::from_secs(10);
const MIN_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A connection that lived this long resets the backoff.
const HEALTHY_CONNECTION: Duration = Duration::from_secs(30);
/// How often the set of other notification services is re-read from discovery.
const SERVICE_RECONCILE: Duration = Duration::from_secs(30);
const SHARKFIN: &str = "sharkfin";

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
///
/// `silent` asks the notification server not to play its own sound, because
/// Scope already played the app's sound (or the app is muted in Scope).
pub fn show<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: String,
    body: Option<String>,
    route: Option<String>,
    silent: bool,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut toast = notify_rust::Notification::new();
        toast
            .summary(&title)
            .auto_icon()
            .action(DEFAULT_ACTION, "Open");
        if silent {
            toast.hint(notify_rust::Hint::SuppressSound(true));
        }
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
        if silent {
            builder = builder.silent();
        }
        if let Some(body) = body.filter(|b| !b.is_empty()) {
            builder = builder.body(body);
        }
        builder.show().map_err(|e| e.to_string())
    }
}

/// Sharkfin holds notifications back this long, as on Android, so messages read
/// elsewhere are not re-announced.
const SHARKFIN_DELAY_SECS: u64 = 45;

/// Builds the subscribe URL base; the subscriber adds the rest of the query.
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
    format!("{ws_base}/notifications/subscribe?full_body=true")
}

fn next_backoff(current: Duration) -> Duration {
    (current * 2).min(MAX_BACKOFF)
}

/// Builds the subscribe URL of a non-Sharkfin service: its base URL as a
/// WebSocket URL plus the advertised `notification_path`.
pub fn service_subscribe_url(base_url: &str, notification_path: &str) -> Option<String> {
    let path = notification_path.trim();
    if !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    let clean = base_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = clean.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = clean.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return None;
    };
    Some(format!("{ws_base}{path}"))
}

/// The non-Sharkfin services to keep a notification stream open to, by name,
/// with their subscribe URLs. Sharkfin (by name, or served from the OIDC
/// session's server URL) has its own stream with a replay cursor.
pub fn other_notification_streams(
    services: &[TrackedService],
    sharkfin_url: Option<&str>,
) -> HashMap<String, String> {
    let sharkfin_url = sharkfin_url.map(|u| u.trim().trim_end_matches('/'));
    services
        .iter()
        .filter(|s| s.connected && s.name != SHARKFIN)
        // One connection each, and projects can host hundreds.
        .filter(|s| s.project_id.is_none())
        .filter(|s| sharkfin_url != Some(s.base_url.trim().trim_end_matches('/')))
        .filter_map(|s| {
            let path = s.notification_path.as_deref()?;
            Some((s.name.clone(), service_subscribe_url(&s.base_url, path)?))
        })
        .collect()
}

/// One notification stream: which service it is for, where it connects, the
/// replay cursor it resumes from, and whether it saves that service's cursor
/// (per `(fort, service)`, see [`Store::update_notification_cursor`]).
struct Stream<'a> {
    service: &'a str,
    url: String,
    since: Option<i64>,
    delay_secs: Option<u64>,
    save_cursor: bool,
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
    let stream = Stream {
        service: SHARKFIN,
        url: subscribe_url(&session.server_url),
        since,
        delay_secs: Some(SHARKFIN_DELAY_SECS),
        save_cursor: true,
    };
    let _ = run_stream(store, stream, token, sink).await;
}

/// Runs one notification connection until it ends; see [`run_connection`].
/// Replays the store de-duplicates anyway; the cursor keeps them off the wire.
/// Returns `false` when the connection ended with an error (for example a
/// rejected, expired token), `true` when it ended cleanly.
async fn run_stream(
    store: &Arc<dyn Store>,
    stream: Stream<'_>,
    token: &str,
    sink: impl Fn(BellEvent) + Send + Sync + 'static,
) -> bool {
    let Stream {
        service,
        url,
        since,
        delay_secs,
        save_cursor,
    } = stream;
    let opts = SubscribeOptions {
        since,
        delay_secs,
        ..SubscribeOptions::default()
    };
    let cursor_store = save_cursor.then(|| store.clone());

    let result = NotificationSubscriber::new(store.clone())
        .subscribe_events(service, &url, Some(token), opts, move |event| {
            // Persist the replay cursor per delivery so a quit mid-stream
            // does not re-announce old messages on the next launch.
            if let (SubscriberEvent::Notification(delivery), Some(store)) =
                (&event, cursor_store.as_ref())
            {
                if let Some(id) = delivery.cursor {
                    let store = store.clone();
                    let service = delivery.notification.service.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = store.update_notification_cursor(FORT, &service, id).await;
                    });
                }
            }
            sink(event.into());
        })
        .await;

    match result {
        Ok(max_id) => {
            if let Some(max_id) = max_id.filter(|id| save_cursor && Some(*id) != since) {
                let _ = store
                    .update_notification_cursor(FORT, service, max_id)
                    .await;
            }
            true
        }
        Err(e) => {
            log::warn!("desktop notification stream error ({service}): {e}");
            false
        }
    }
}

/// Refresh the OIDC token when it expires within this margin.
const TOKEN_EXPIRY_MARGIN: Duration = Duration::from_secs(60);

/// Picks the bearer for the next connection attempt of a non-Sharkfin stream:
/// a missing or (nearly) expired OIDC token is refreshed, and so is one used
/// by a failed connection, since the service may have rejected it (reusing it
/// would retry forever).
pub(crate) fn needs_token_refresh(cached: Option<&str>, last_failed: bool) -> bool {
    last_failed
        || cached.is_none_or(|t| {
            t.is_empty() || scope_core::infra::oidc::jwt_expires_within(t, TOKEN_EXPIRY_MARGIN)
        })
}

/// Spawns the supervisor loops. They end with the process (no tray / daemon).
pub fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: AppState) {
    start_other_services(app.clone(), state.clone());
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
            let badge_state = state.clone();
            run_connection(&state.store, &session, &token, move |event| {
                bell_events::emit(&emitter, &badge_state, event)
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

/// Reconciles the running stream tasks (`service -> (url, handle)`) against
/// the wanted streams (`service -> url`): aborts and drops every task whose
/// service is gone or whose URL changed, and returns the services (with their
/// URL) that need a new task. Keeping at most one task per service means a
/// service that flaps `connected` never gets a duplicate stream.
fn reconcile_streams<H>(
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

/// Supervises one stream per non-Sharkfin service advertising a
/// `notification_path`: starts streams for newly discovered services, and
/// aborts a stream once its service is gone or its URL changed.
fn start_other_services<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: AppState) {
    tauri::async_runtime::spawn(async move {
        let mut running: HashMap<String, (String, tauri::async_runtime::JoinHandle<()>)> =
            HashMap::new();
        loop {
            let session = state.store.get_oidc_session(FORT).await.ok().flatten();
            let next = if session.is_some() {
                let services = state.get_discovered_services(FORT);
                other_notification_streams(
                    &services,
                    session.as_ref().map(|s| s.server_url.as_str()),
                )
            } else {
                HashMap::new()
            };
            let spawn = reconcile_streams(&mut running, &next, |handle| {
                handle.abort();
            });
            // Services that went away (or offline) lose their badge; Sharkfin's
            // own stream keeps its badge while the session lasts.
            let has_session = session.is_some();
            for name in state.retain_service_badges(|name| {
                next.contains_key(name) || (has_session && name == SHARKFIN)
            }) {
                crate::proxy::emit_service_badge(&app, &name, 0);
            }
            for (name, url) in spawn {
                log::info!("notification stream for {name} started");
                let handle =
                    spawn_service_stream(app.clone(), state.clone(), name.clone(), url.clone());
                running.insert(name, (url, handle));
            }
            tokio::time::sleep(SERVICE_RECONCILE).await;
        }
    });
}

/// Passes the changes of a service's stream to the bell, in order. Flow's
/// notification about a `sudo` request that this computer shows itself
/// (`sudo_approval`) goes to the bell without another popup.
fn service_sink<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppState,
    service: &str,
) -> impl Fn(BellEvent) + Send + Sync + 'static {
    let (events, mut received) = tokio::sync::mpsc::unbounded_channel::<BellEvent>();
    let (app, state, is_flow) = (app.clone(), state.clone(), service == "flow");
    tauri::async_runtime::spawn(async move {
        while let Some(mut event) = received.recv().await {
            if let (true, BellEvent::Notification(n)) = (is_flow, &mut event) {
                n.quiet = shown_as_sudo_request(&app, &state, n.channel.as_deref()).await;
            }
            bell_events::emit(&app, &state, event);
        }
    });
    move |event| drop(events.send(event))
}

/// `item`: Flow puts the work item's ID in the channel.
#[cfg(target_os = "linux")]
async fn shown_as_sudo_request<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppState,
    item: Option<&str>,
) -> bool {
    match item {
        Some(item) => crate::sudo_approval::shows(app, state, item).await,
        None => false,
    }
}

#[cfg(not(target_os = "linux"))]
async fn shown_as_sudo_request<R: tauri::Runtime>(
    _: &tauri::AppHandle<R>,
    _: &AppState,
    _: Option<&str>,
) -> bool {
    false
}

fn spawn_service_stream<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: AppState,
    service: String,
    url: String,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut backoff = MIN_BACKOFF;
        let mut last_failed = false;
        loop {
            let token = match crate::proxy::resolve_direct_target(&state, FORT, &service).await {
                Some(target) => {
                    let cached = crate::proxy::direct_bearer(&state, FORT, &target);
                    if needs_token_refresh(cached.as_deref(), last_failed) {
                        crate::proxy::refresh_direct_bearer(&state, FORT, &target)
                            .await
                            .or(cached)
                    } else {
                        cached
                    }
                }
                None => None,
            };
            let Some(token) = token.filter(|t| !t.is_empty()) else {
                tokio::time::sleep(NO_SESSION_RECHECK).await;
                continue;
            };

            let since = state
                .store
                .get_notification_cursor(FORT, &service)
                .await
                .ok()
                .filter(|id| *id > 0);
            let started = std::time::Instant::now();
            let sink = service_sink(&app, &state, &service);
            let stream = Stream {
                service: &service,
                url: url.clone(),
                since,
                delay_secs: None,
                save_cursor: true,
            };
            let ok = run_stream(&state.store, stream, &token, sink).await;
            last_failed = !ok;

            if started.elapsed() >= HEALTHY_CONNECTION {
                backoff = MIN_BACKOFF;
            }
            tokio::time::sleep(backoff).await;
            backoff = next_backoff(backoff);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconcile_streams_aborts_gone_and_changed_and_never_duplicates() {
        let map = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let mut running: HashMap<String, (String, u32)> = HashMap::new();
        let mut aborted = Vec::new();
        let mut handle = 0u32;
        let mut step = |running: &mut HashMap<String, (String, u32)>,
                        next: &HashMap<String, String>,
                        aborted: &mut Vec<u32>| {
            let spawn = reconcile_streams(running, next, |h| aborted.push(h));
            for (name, url) in spawn.iter().cloned() {
                handle += 1;
                running.insert(name, (url, handle));
            }
            spawn.into_iter().map(|(n, _)| n).collect::<Vec<_>>()
        };

        let both = map(&[("flow", "wss://f/1"), ("hive", "wss://h/1")]);
        assert_eq!(step(&mut running, &both, &mut aborted), ["flow", "hive"]);
        // Steady state: nothing new, nothing aborted.
        assert!(step(&mut running, &both, &mut aborted).is_empty());
        assert!(aborted.is_empty());
        // Flow flaps disconnected: its task is aborted...
        let hive_only = map(&[("hive", "wss://h/1")]);
        assert!(step(&mut running, &hive_only, &mut aborted).is_empty());
        assert_eq!(aborted, [1]);
        // ...and reconnecting spawns exactly one replacement.
        assert_eq!(step(&mut running, &both, &mut aborted), ["flow"]);
        assert_eq!(running.len(), 2);
        // A URL change restarts the stream.
        let moved = map(&[("flow", "wss://f/1"), ("hive", "wss://h/2")]);
        assert_eq!(step(&mut running, &moved, &mut aborted), ["hive"]);
        assert_eq!(aborted, [1, 2]);
        assert_eq!(running["hive"], ("wss://h/2".to_string(), 4));
    }

    #[test]
    fn builds_subscribe_urls() {
        assert_eq!(
            subscribe_url("https://chat.example.com/"),
            "wss://chat.example.com/notifications/subscribe?full_body=true"
        );
        assert_eq!(
            subscribe_url("http://localhost:16000"),
            "ws://localhost:16000/notifications/subscribe?full_body=true"
        );
        assert_eq!(
            subscribe_url("chat.example.com"),
            "wss://chat.example.com/notifications/subscribe?full_body=true"
        );
    }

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
    fn builds_service_subscribe_urls() {
        assert_eq!(
            service_subscribe_url("https://flow.example/", "/notifications/subscribe").as_deref(),
            Some("wss://flow.example/notifications/subscribe")
        );
        assert_eq!(
            service_subscribe_url("http://127.0.0.1:9000", "/n?x=1").as_deref(),
            Some("ws://127.0.0.1:9000/n?x=1")
        );
        assert_eq!(service_subscribe_url("https://a", "n"), None);
        assert_eq!(service_subscribe_url("https://a", "//evil/n"), None);
        assert_eq!(service_subscribe_url("ftp://a", "/n"), None);
    }

    #[test]
    fn other_streams_skip_sharkfin_and_services_without_a_path() {
        let mut offline = tracked("hive", "https://hive.example", Some("/n"));
        offline.connected = false;
        let mut hosted = tracked("rt_1", "https://admin.example", Some("/n"));
        hosted.project_id = Some("prj_1".into());
        let services = vec![
            hosted,
            tracked(
                "sharkfin",
                "https://chat.example",
                Some("/notifications/subscribe"),
            ),
            // Sharkfin under another name, matched by the session's server URL.
            tracked(
                "chat",
                "https://chat.example/",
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
        let streams = other_notification_streams(&services, Some("https://chat.example"));
        assert_eq!(streams.len(), 1);
        assert_eq!(
            streams["flow"],
            "wss://flow.example/notifications/subscribe"
        );
        // Without a session URL only the name identifies Sharkfin.
        assert_eq!(other_notification_streams(&services, None).len(), 2);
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
    fn token_is_refreshed_after_a_failed_connection_or_when_missing() {
        assert!(!needs_token_refresh(Some("jwt"), false));
        assert!(needs_token_refresh(Some("jwt"), true));
        assert!(needs_token_refresh(None, false));
        assert!(needs_token_refresh(Some(""), false));
    }

    fn jwt_with_exp(exp: u64) -> String {
        use base64::Engine;
        let claims = serde_json::json!({ "exp": exp }).to_string();
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims);
        format!("e30.{payload}.sig")
    }

    #[test]
    fn expired_or_expiring_token_is_refreshed() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(needs_token_refresh(Some(&jwt_with_exp(now - 10)), false));
        assert!(needs_token_refresh(Some(&jwt_with_exp(now + 30)), false));
        assert!(!needs_token_refresh(Some(&jwt_with_exp(now + 3600)), false));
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
                BellEvent::Badge { count, .. } => ("badge", vec![count as i64]),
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

    #[tokio::test]
    async fn drop_after_a_critical_replays_what_it_overtook() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let mut critical = message(710, "alerts");
        critical["urgency"] = "critical".into();
        let url = fake_sharkfin(vec![
            // 705 is still held back by Sharkfin when the connection drops.
            vec![message(700, "ops"), critical.clone()],
            vec![message(705, "ops"), critical],
        ])
        .await;
        store.upsert_oidc_session(&session(&url)).await.unwrap();
        let cursor = || async {
            let stored = store.get_oidc_session(FORT).await.unwrap().unwrap();
            stored.last_notification_id
        };

        assert_eq!(
            connect(&store, &url).await,
            vec![("new", vec![1]), ("new", vec![2])]
        );
        assert_eq!(cursor().await, 700);
        // The missed one is announced, the critical one is not repeated.
        assert_eq!(connect(&store, &url).await, vec![("new", vec![3])]);
        assert_eq!(cursor().await, 705);
    }

    #[tokio::test]
    async fn other_service_streams_carry_sound_and_keep_their_own_cursor() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let mut sf = session("https://chat.example");
        sf.last_notification_id = 500;
        store.upsert_oidc_session(&sf).await.unwrap();
        let base = fake_sharkfin(vec![vec![
            serde_json::json!({
                "id": 900, "title": "Deploy finished", "urgency": "active",
                "sound": "deploy", "route": "/flow/work-items/wi_1",
                "sent_at": "2026-12-15T10:00:00Z",
            }),
            serde_json::json!({
                "id": 901, "title": "Review requested",
                "sent_at": "2026-12-15T10:01:00Z",
            }),
        ]])
        .await;
        let url = service_subscribe_url(&base, "/notifications/subscribe").unwrap();
        // No Sharkfin-only query on other services.
        assert!(!url.contains("full_body") && !url.contains("delay"));

        let (tx, rx) = std::sync::mpsc::channel();
        let stream = Stream {
            service: "flow",
            url,
            since: None,
            delay_secs: None,
            save_cursor: true,
        };
        run_stream(&store, stream, "test", move |event| {
            if let BellEvent::Notification(n) = event {
                tx.send(*n).unwrap();
            }
        })
        .await;
        let got: Vec<bell_events::BellNotification> = rx.into_iter().collect();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].service, "flow");
        assert_eq!(got[0].sound.as_deref(), Some("deploy"));
        assert_eq!(got[0].route.as_deref(), Some("/flow/work-items/wi_1"));
        // Flow's cursor is its own; Sharkfin's is untouched.
        assert_eq!(
            store.get_notification_cursor(FORT, "flow").await.unwrap(),
            901
        );
        let stored = store.get_oidc_session(FORT).await.unwrap().unwrap();
        assert_eq!(stored.last_notification_id, 500);
    }

    #[tokio::test]
    async fn badge_frames_reach_the_sink_without_touching_the_bell() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let url = fake_sharkfin(vec![vec![
            serde_json::json!({"type": "badge", "count": 2}),
            message(900, "ops"),
            serde_json::json!({"type": "badge", "count": -1}),
            serde_json::json!({"type": "badge", "count": 0}),
        ]])
        .await;
        let events = connect(&store, &url).await;
        let kinds: Vec<&str> = events.iter().map(|(k, _)| *k).collect();
        assert_eq!(kinds, ["badge", "new", "badge"]);
        assert_eq!(events[0].1, vec![2]);
        assert_eq!(events[2].1, vec![0]);
        assert_eq!(store.list_notifications(10, None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn app_state_tracks_and_clears_service_badges() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        assert!(
            !state.set_service_badge("flow", 0),
            "0 for unknown is no change"
        );
        assert!(state.set_service_badge("flow", 3));
        assert!(!state.set_service_badge("flow", 3));
        assert!(state.set_service_badge("hive", 1));
        assert_eq!(
            state.service_badges(),
            HashMap::from([("flow".to_string(), 3), ("hive".to_string(), 1)])
        );
        assert_eq!(state.retain_service_badges(|n| n == "flow"), ["hive"]);
        assert!(state.set_service_badge("flow", 0));
        assert!(state.service_badges().is_empty());
    }
}
