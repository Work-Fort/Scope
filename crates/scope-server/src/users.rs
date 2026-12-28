//! The users connected to `/ws/shell`, each with their own events, badge counts
//! and upstream notification streams. Nothing here is shared between users.
//!
//! A user exists while at least one of their shell connections is open. When one
//! of their sessions ends (sign-out, revocation, expiry), or can't be checked, all
//! of it stops at once: every connection closes and the streams are torn down.
//! Another session that is still good just connects again.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use scope_core::domain::{Notification, NotificationsRead, Owner};
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use crate::session::{authenticate_cookie, Caller, Denied};
use crate::state::AppState;

/// How often an open connection's session is checked again.
const SESSION_CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// One service's app badge count.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ServiceBadge {
    pub service: String,
    pub count: u64,
}

/// What a user's shell connections are told.
#[derive(Debug, Clone)]
pub enum UserEvent {
    Notification(Notification),
    /// Notifications marked read outside the bell panel (upstream dismiss, click).
    Read(NotificationsRead),
    Badge(ServiceBadge),
}

/// Aborts its task when dropped.
pub struct Task(JoinHandle<()>);

impl Task {
    pub fn spawn(f: impl std::future::Future<Output = ()> + Send + 'static) -> Self {
        Self(tokio::spawn(f))
    }
}

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A connected user.
pub struct User {
    pub owner: Owner,
    events: broadcast::Sender<UserEvent>,
    /// Non-zero open-action counts per service.
    badges: Mutex<HashMap<String, u64>>,
    /// The cookie of each open connection.
    cookies: Mutex<HashMap<u64, String>>,
    ended: watch::Sender<bool>,
    recheck: watch::Sender<()>,
    streams: Mutex<Option<Task>>,
}

impl User {
    pub fn new(owner: Owner) -> Self {
        Self {
            owner,
            events: broadcast::channel(256).0,
            badges: Mutex::default(),
            cookies: Mutex::default(),
            ended: watch::channel(false).0,
            recheck: watch::channel(()).0,
            streams: Mutex::default(),
        }
    }

    pub fn send(&self, event: UserEvent) {
        let _ = self.events.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<UserEvent> {
        self.events.subscribe()
    }

    pub fn badges(&self) -> HashMap<String, u64> {
        lock(&self.badges).clone()
    }

    /// Stores a service's badge count and tells the connections if it changed.
    pub fn set_badge(&self, service: &str, count: u64) {
        let previous = {
            let mut badges = lock(&self.badges);
            if count == 0 {
                badges.remove(service)
            } else {
                badges.insert(service.to_string(), count)
            }
        };
        if previous.unwrap_or(0) != count {
            self.send(UserEvent::Badge(ServiceBadge {
                service: service.to_string(),
                count,
            }));
        }
    }

    /// The cookies of the open connections, without repeats.
    pub fn cookies(&self) -> Vec<String> {
        let mut all: Vec<_> = lock(&self.cookies).values().cloned().collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    /// Has every connection check its session now: something refused it.
    pub fn check_sessions(&self) {
        self.recheck.send_replace(());
    }

    fn end(&self) {
        self.ended.send_replace(true);
        lock(&self.streams).take();
    }
}

/// Every connected user.
pub struct Users {
    connected: Mutex<HashMap<Owner, Arc<User>>>,
    next_connection: AtomicU64,
    session_check: Duration,
}

impl Default for Users {
    fn default() -> Self {
        Self::checking_every(SESSION_CHECK_INTERVAL)
    }
}

impl Users {
    pub fn checking_every(session_check: Duration) -> Self {
        Self {
            connected: Mutex::default(),
            next_connection: AtomicU64::new(0),
            session_check,
        }
    }

    /// Tells the user's connections, if there are any.
    pub fn send(&self, owner: &Owner, event: UserEvent) {
        if let Some(user) = lock(&self.connected).get(owner) {
            user.send(event);
        }
    }

    /// Ends the connections and streams of `owner`, and of any user connected
    /// with `cookie`. Returns the cookies they used.
    pub fn end(&self, owner: Option<&Owner>, cookie: Option<&str>) -> Vec<String> {
        let mut cookies = Vec::new();
        lock(&self.connected).retain(|o, user| {
            let used = user.cookies();
            let ends = Some(o) == owner || cookie.is_some_and(|c| used.iter().any(|u| u == c));
            if ends {
                user.end();
                cookies.extend(used);
            }
            !ends
        });
        cookies
    }
}

/// One open shell connection. Dropping it closes the user's streams if it was
/// their last.
pub struct Connection {
    state: Arc<AppState>,
    pub user: Arc<User>,
    id: u64,
    cookie: String,
    ended: watch::Receiver<bool>,
    recheck: watch::Receiver<()>,
    timer: tokio::time::Interval,
}

impl Connection {
    /// Registers a connection of `caller`, starting their streams if it is the
    /// first.
    pub fn open(state: &Arc<AppState>, caller: &Caller) -> Self {
        let users = &state.users;
        let id = users.next_connection.fetch_add(1, Ordering::Relaxed);
        let mut connected = lock(&users.connected);
        let user = Arc::clone(connected.entry(caller.owner.clone()).or_insert_with(|| {
            let user = Arc::new(User::new(caller.owner.clone()));
            let streams = crate::notifications::run(Arc::clone(state), Arc::clone(&user));
            *lock(&user.streams) = Some(Task::spawn(streams));
            user
        }));
        lock(&user.cookies).insert(id, caller.cookie.clone());
        drop(connected);
        let mut timer = tokio::time::interval(users.session_check);
        timer.reset();
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self {
            state: Arc::clone(state),
            id,
            cookie: caller.cookie.clone(),
            ended: user.ended.subscribe(),
            recheck: user.recheck.subscribe(),
            timer,
            user,
        }
    }

    /// Waits until it is time for [`Self::check_session`]; `false` when the
    /// connection must close at once instead.
    pub async fn check_due(&mut self) -> bool {
        tokio::select! {
            biased;
            // The senders live in `self.user`.
            _ = self.ended.wait_for(|ended| *ended) => false,
            _ = self.recheck.changed() => true,
            _ = self.timer.tick() => true,
        }
    }

    /// Checks the session again and returns the user's current role. Unless it is
    /// certain that it is still this user's session, ends the user and returns
    /// `None`.
    pub async fn check_session(&mut self) -> Option<String> {
        let owner = &self.user.owner;
        let check = authenticate_cookie(&self.state, Some(owner.fort()), &self.cookie);
        let caller = tokio::select! {
            caller = check => caller,
            _ = self.ended.wait_for(|ended| *ended) => return None,
        };
        match caller {
            Ok(caller) if caller.owner == *owner => Some(caller.role),
            other => {
                log::info!(
                    "closing a user's shell connections: {:?}",
                    other.as_ref().err()
                );
                if matches!(other, Err(Denied::Unavailable)) {
                    // The session may still be good, and its tokens with it.
                    self.state.users.end(Some(owner), None);
                } else {
                    self.state.end_user(Some(owner), Some(&self.cookie)).await;
                }
                // Also when a newer connection already replaced this user.
                self.user.end();
                None
            }
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let mut connected = lock(&self.state.users.connected);
        let last = {
            let mut cookies = lock(&self.user.cookies);
            cookies.remove(&self.id);
            cookies.is_empty()
        };
        if last {
            self.user.end();
            let owner = &self.user.owner;
            if connected
                .get(owner)
                .is_some_and(|u| Arc::ptr_eq(u, &self.user))
            {
                connected.remove(owner);
            }
        }
    }
}
