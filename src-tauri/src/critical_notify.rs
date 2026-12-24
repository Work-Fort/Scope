//! Toasts of `critical` notifications: they stay on screen until the user
//! clicks or closes them, or the notification is read elsewhere.
//!
//! The frontend owns the policy (mute, sound, repeat interval), as for the
//! other toasts ([`crate::desktop_notify`]), and names a toast by the
//! notification's store row id.
//!
//! On Linux the toast has critical urgency and no timeout. It talks to the
//! notification server directly, because `notify-rust` neither closes a toast
//! it waits on nor says why one closed: a server that drops old toasts must
//! not mark a critical notification read. macOS and Windows show a normal
//! toast (the plugin has no persistent one); there the request for attention,
//! the in-app alert and the repeats keep the notification noticeable.

#[cfg(target_os = "linux")]
use tauri::Emitter;
use tauri::{Manager, UserAttentionType};

use crate::desktop_notify::MAIN_WINDOW;

/// Tauri event: the user clicked or closed a critical toast. Carries the row id.
#[cfg(target_os = "linux")]
pub const CRITICAL_HANDLED_EVENT: &str = "workfort://critical-handled";

/// Raises (or raises again) the toast of critical notification `id` and asks
/// for attention on the taskbar or dock while the window is not focused.
///
/// `silent`: Scope played the sound itself. A toast already on screen is then
/// left alone; otherwise it is raised anew so that the server plays its sound.
pub fn show<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    id: i64,
    title: String,
    body: Option<String>,
    route: Option<String>,
    silent: bool,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if !window.is_focused().unwrap_or(false) {
            let _ = window.request_user_attention(Some(UserAttentionType::Critical));
        }
    }
    #[cfg(target_os = "linux")]
    {
        let app = app.clone();
        linux::show(
            id,
            linux::Toast {
                title,
                body,
                silent,
            },
            move |end| {
                use crate::desktop_notify::{handle_action, DEFAULT_ACTION};
                if end == linux::End::Clicked {
                    handle_action(&app, DEFAULT_ACTION, route.as_deref());
                }
                if end != linux::End::Dropped {
                    if let Err(e) = app.emit(CRITICAL_HANDLED_EVENT, id) {
                        log::warn!("failed to emit a handled critical notification: {e}");
                    }
                }
            },
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = id;
        crate::desktop_notify::show(app, title, body, route, silent)
    }
}

/// Takes down the toasts of `ids`; `none_left` ends the request for attention.
pub fn close<R: tauri::Runtime>(app: &tauri::AppHandle<R>, ids: &[i64], none_left: bool) {
    #[cfg(target_os = "linux")]
    linux::close(ids);
    #[cfg(not(target_os = "linux"))]
    let _ = ids;
    if none_left {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
            let _ = window.request_user_attention(None);
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    use notify_rust::{Timeout, Urgency};
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::Value;

    use crate::desktop_notify::DEFAULT_ACTION;

    const SERVER: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";
    /// `NotificationClosed` reason: closed by the user.
    const DISMISSED: u32 = 2;

    pub struct Toast {
        pub title: String,
        pub body: Option<String>,
        pub silent: bool,
    }

    /// How a toast went away.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum End {
        Clicked,
        Dismissed,
        /// The server or Scope took it down: the user has not seen to it.
        Dropped,
    }

    /// Reads one signal of the notification server about toast `toast`.
    pub fn end_of(toast: u32, signal: &str, id: u32, action: &str, reason: u32) -> Option<End> {
        if id != toast {
            return None;
        }
        match signal {
            "ActionInvoked" if action == DEFAULT_ACTION => Some(End::Clicked),
            "NotificationClosed" if reason == DISMISSED => Some(End::Dismissed),
            "NotificationClosed" => Some(End::Dropped),
            _ => None,
        }
    }

    /// The toasts on screen: row id to the server's id and the connection that
    /// raised it (some servers report clicks only to that connection).
    pub struct Shown<C>(HashMap<i64, (u32, C)>);

    impl<C> Shown<C> {
        fn new() -> Self {
            Self(HashMap::new())
        }

        /// Whether `silent` can leave the toast of `row` as it is.
        pub fn keeps(&self, row: i64, silent: bool) -> bool {
            silent && self.0.contains_key(&row)
        }

        pub fn insert(&mut self, row: i64, toast: u32, conn: C) {
            self.0.insert(row, (toast, conn));
        }

        pub fn take(&mut self, row: i64) -> Option<(u32, C)> {
            self.0.remove(&row)
        }

        /// Forgets the toast of `row`, unless a newer one replaced `toast`.
        pub fn ended(&mut self, row: i64, toast: u32) -> bool {
            let current = self.0.get(&row).is_some_and(|(t, _)| *t == toast);
            if current {
                self.0.remove(&row);
            }
            current
        }
    }

    static SHOWN: LazyLock<Mutex<Shown<Connection>>> = LazyLock::new(|| Mutex::new(Shown::new()));

    fn server(conn: &Connection) -> zbus::Result<Proxy<'static>> {
        Proxy::new(conn, SERVER, PATH, SERVER)
    }

    fn hints(silent: bool) -> HashMap<&'static str, Value<'static>> {
        let mut hints = HashMap::from([("urgency", Value::U8(Urgency::Critical as u8))]);
        if silent {
            hints.insert("suppress-sound", Value::Bool(true));
        } else {
            hints.insert("sound-name", Value::from("dialog-warning"));
        }
        hints
    }

    pub fn show(
        row: i64,
        toast: Toast,
        on_end: impl FnOnce(End) + Send + 'static,
    ) -> Result<(), String> {
        if SHOWN.lock().unwrap().keeps(row, toast.silent) {
            return Ok(());
        }
        std::thread::Builder::new()
            .name("critical-notify".into())
            .spawn(move || {
                close(&[row]);
                match run(row, &toast) {
                    Ok(end) => on_end(end),
                    Err(e) => log::warn!("failed to show critical notification: {e}"),
                }
            })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Raises the toast and blocks until it is gone.
    fn run(row: i64, toast: &Toast) -> zbus::Result<End> {
        let conn = Connection::session()?;
        let proxy = server(&conn)?;
        // Subscribed first, so that an early click is not lost.
        let signals = proxy.receive_all_signals()?;
        let icon = std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_default();
        let id: u32 = proxy.call(
            "Notify",
            &(
                "WorkFort",
                0u32,
                icon,
                toast.title.as_str(),
                toast.body.as_deref().unwrap_or_default(),
                vec![DEFAULT_ACTION, "Open"],
                hints(toast.silent),
                i32::from(Timeout::Never),
            ),
        )?;
        SHOWN.lock().unwrap().insert(row, id, conn.clone());
        let end = signals
            .into_iter()
            .find_map(|msg| {
                let header = msg.header();
                let name = header.member()?.as_str().to_owned();
                let body = msg.body();
                if let Ok((sig_id, action)) = body.deserialize::<(u32, String)>() {
                    return end_of(id, &name, sig_id, &action, 0);
                }
                let (sig_id, reason) = body.deserialize::<(u32, u32)>().ok()?;
                end_of(id, &name, sig_id, "", reason)
            })
            .unwrap_or(End::Dropped);
        // Taken down by `close`, or replaced: not the user's doing.
        if !SHOWN.lock().unwrap().ended(row, id) {
            return Ok(End::Dropped);
        }
        if end == End::Clicked {
            let _ = proxy.call::<_, _, ()>("CloseNotification", &(id,));
        }
        Ok(end)
    }

    pub fn close(rows: &[i64]) {
        for row in rows {
            let Some((id, conn)) = SHOWN.lock().unwrap().take(*row) else {
                continue;
            };
            let closed =
                server(&conn).and_then(|proxy| proxy.call::<_, _, ()>("CloseNotification", &(id,)));
            if let Err(e) = closed {
                log::debug!("failed to close critical notification: {e}");
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_user_ends_a_critical_notification() {
            let end = |signal, id, action, reason| end_of(7, signal, id, action, reason);
            assert_eq!(end("ActionInvoked", 7, "default", 0), Some(End::Clicked));
            assert_eq!(end("NotificationClosed", 7, "", 2), Some(End::Dismissed));
            // Expired, closed by a call, undefined: still unread.
            for reason in [1, 3, 4] {
                assert_eq!(end("NotificationClosed", 7, "", reason), Some(End::Dropped));
            }
            // Another toast, another signal.
            assert_eq!(end("NotificationClosed", 8, "", 2), None);
            assert_eq!(end("ActivationToken", 7, "token", 0), None);
        }

        #[test]
        fn toasts_stay_pinned_with_critical_urgency() {
            assert_eq!(i32::from(Timeout::Never), 0);
            let loud = hints(false);
            assert_eq!(loud["urgency"], Value::U8(2));
            assert!(loud.contains_key("sound-name") && !loud.contains_key("suppress-sound"));
            let silent = hints(true);
            assert_eq!(silent["suppress-sound"], Value::Bool(true));
            assert!(!silent.contains_key("sound-name"));
        }

        #[test]
        fn a_repeat_replaces_the_toast_only_when_the_server_must_play_a_sound() {
            let mut shown = Shown::<()>::new();
            assert!(!shown.keeps(1, true));
            shown.insert(1, 40, ());
            assert!(shown.keeps(1, true));
            assert!(!shown.keeps(1, false));
            // The end of a replaced toast does not end the one that took its place.
            shown.insert(1, 41, ());
            assert!(!shown.ended(1, 40));
            assert!(shown.ended(1, 41));
            assert!(shown.take(1).is_none());
        }

        type Notified = (u32, i32, u8, String);

        /// A notification server that records what it is asked.
        struct FakeServer {
            notified: std::sync::mpsc::Sender<Notified>,
            closed: std::sync::mpsc::Sender<u32>,
            next: u32,
        }

        #[zbus::interface(name = "org.freedesktop.Notifications")]
        impl FakeServer {
            #[allow(clippy::too_many_arguments)]
            fn notify(
                &mut self,
                _app: String,
                _replaces: u32,
                _icon: String,
                summary: String,
                _body: String,
                _actions: Vec<String>,
                hints: HashMap<String, zbus::zvariant::OwnedValue>,
                timeout: i32,
            ) -> u32 {
                self.next += 1;
                let urgency = u8::try_from(&hints["urgency"]).unwrap();
                let _ = self.notified.send((self.next, timeout, urgency, summary));
                self.next
            }

            fn close_notification(&self, id: u32) {
                let _ = self.closed.send(id);
            }
        }

        /// Run with `dbus-run-session -- cargo test -p workfort critical -- --ignored`.
        #[test]
        #[ignore = "needs a session bus without a notification server"]
        fn a_toast_lives_until_the_user_or_scope_ends_it() {
            use std::sync::mpsc::channel;
            use std::time::Duration;
            const WAIT: Duration = Duration::from_secs(5);

            let (notified, on_notify) = channel();
            let (closed, on_close) = channel();
            let bus = zbus::blocking::connection::Builder::session()
                .unwrap()
                .name(SERVER)
                .unwrap()
                .serve_at(
                    PATH,
                    FakeServer {
                        notified,
                        closed,
                        next: 0,
                    },
                )
                .unwrap()
                .build()
                .unwrap();
            let signal = |name: &str, id: u32, reason: u32| {
                bus.emit_signal(None::<()>, PATH, SERVER, name, &(id, reason))
                    .unwrap();
            };
            let (ended, on_end) = channel();
            let raise = |row: i64, silent: bool| {
                let ended = ended.clone();
                let toast = Toast {
                    title: format!("row {row}"),
                    body: None,
                    silent,
                };
                show(row, toast, move |end| ended.send((row, end)).unwrap()).unwrap();
            };
            let settle = || std::thread::sleep(Duration::from_millis(200));

            raise(1, true);
            let first = on_notify.recv_timeout(WAIT).unwrap();
            assert_eq!(first, (1, 0, 2, "row 1".into()));
            settle();
            // A silent repeat leaves it; one that needs the server's sound replaces it.
            raise(1, true);
            settle();
            assert!(on_notify.try_recv().is_err());
            raise(1, false);
            assert_eq!(on_close.recv_timeout(WAIT).unwrap(), 1);
            assert_eq!(on_notify.recv_timeout(WAIT).unwrap().0, 2);
            settle();
            signal("NotificationClosed", 1, 3);
            assert_eq!(on_end.recv_timeout(WAIT).unwrap(), (1, End::Dropped));

            // The user closes it.
            signal("NotificationClosed", 2, 2);
            assert_eq!(on_end.recv_timeout(WAIT).unwrap(), (1, End::Dismissed));

            // The user clicks another one, which takes it down.
            raise(2, true);
            assert_eq!(on_notify.recv_timeout(WAIT).unwrap().0, 3);
            settle();
            bus.emit_signal(
                None::<()>,
                PATH,
                SERVER,
                "ActionInvoked",
                &(3u32, "default"),
            )
            .unwrap();
            assert_eq!(on_end.recv_timeout(WAIT).unwrap(), (2, End::Clicked));
            assert_eq!(on_close.recv_timeout(WAIT).unwrap(), 3);

            // Read elsewhere: Scope takes it down.
            raise(3, true);
            assert_eq!(on_notify.recv_timeout(WAIT).unwrap().0, 4);
            settle();
            close(&[3, 99]);
            assert_eq!(on_close.recv_timeout(WAIT).unwrap(), 4);
            signal("NotificationClosed", 4, 3);
            assert_eq!(on_end.recv_timeout(WAIT).unwrap(), (3, End::Dropped));
        }
    }
}
