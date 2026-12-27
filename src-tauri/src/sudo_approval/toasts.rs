// SPDX-License-Identifier: Apache-2.0
//! Notifications with buttons, through the desktop's notification server.
//!
//! One task owns them all, so that showing, closing and clicks never overtake
//! each other. `notify-rust` can't close a notification it waits on.

use std::collections::HashMap;
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use zbus::proxy::{CacheProperties, SignalStream};
use zbus::zvariant::Value;
use zbus::{Connection, Proxy};

const SERVER: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
/// A server that hangs counts as none.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Key {
    Request(String),
    Summary,
    Message(u64),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Toast {
    pub key: Key,
    pub title: String,
    pub body: String,
    /// `(key, label)`; `default` is a click on the notification.
    pub actions: Vec<(&'static str, &'static str)>,
    /// Stays until it is answered.
    pub critical: bool,
    /// The notification server makes no sound for it.
    pub silent: bool,
}

#[derive(Debug)]
pub enum Command {
    /// Replaces the one with the same key.
    Show(Toast),
    Close(Key),
}

#[derive(Debug, PartialEq)]
pub enum What {
    Action(String),
    /// It is shown without buttons, or not at all.
    NoActions,
}

#[derive(Debug, PartialEq)]
pub struct Event {
    pub key: Key,
    pub what: What,
}

/// A notification as its server knows it. A restarted server counts from the
/// start again, so the ID alone could be somebody else's.
type Id = (String, u32);

struct Server {
    proxy: Proxy<'static>,
    signals: SignalStream<'static>,
    shown: HashMap<Key, Id>,
}

pub async fn run(mut commands: UnboundedReceiver<Command>, events: UnboundedSender<Event>) {
    let mut server: Option<Server> = None;
    loop {
        let signal = async {
            match &mut server {
                Some(s) => s.signals.next().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            command = commands.recv() => match command {
                None => return,
                Some(Command::Show(toast)) => {
                    let key = toast.key.clone();
                    match show(&mut server, toast).await {
                        Ok(true) => {}
                        Ok(false) => drop(events.send(Event { key, what: What::NoActions })),
                        Err(e) => {
                            log::warn!("sudo approvals: no notification: {e}");
                            drop(events.send(Event { key, what: What::NoActions }));
                        }
                    }
                }
                Some(Command::Close(key)) => {
                    if let Some(s) = &mut server {
                        if let Some((_, id)) = s.shown.remove(&key) {
                            s.close(id).await;
                        }
                    }
                }
            },
            signal = signal => match (signal, &mut server) {
                (Some(message), Some(s)) => {
                    if let Some(event) = s.on_signal(&message).await {
                        let _ = events.send(event);
                    }
                }
                // The session bus is gone.
                _ => server = None,
            },
        }
    }
}

/// Shows a toast. Returns whether it has its buttons.
async fn show(server: &mut Option<Server>, toast: Toast) -> zbus::Result<bool> {
    if server.is_none() {
        *server = Some(limited(Server::connect()).await?);
    }
    let shown = match server {
        Some(s) => limited(s.show(toast)).await,
        None => return Ok(false),
    };
    if matches!(shown, Err(zbus::Error::InputOutput(_))) {
        *server = None;
    }
    shown
}

async fn limited<T>(call: impl std::future::Future<Output = zbus::Result<T>>) -> zbus::Result<T> {
    tokio::time::timeout(CALL_TIMEOUT, call)
        .await
        .unwrap_or_else(|_| Err(zbus::Error::Failure("the server doesn't answer".into())))
}

impl Server {
    async fn connect() -> zbus::Result<Self> {
        let connection = Connection::session().await?;
        let proxy: Proxy<'static> = zbus::proxy::Builder::new(&connection)
            .destination(SERVER)?
            .path(PATH)?
            .interface(SERVER)?
            .cache_properties(CacheProperties::No)
            .build()
            .await?;
        Ok(Self {
            signals: proxy.receive_all_signals().await?,
            proxy,
            shown: HashMap::new(),
        })
    }

    async fn show(&mut self, toast: Toast) -> zbus::Result<bool> {
        let able: Vec<String> = self.proxy.call("GetCapabilities", &()).await?;
        let can = |what: &str| able.iter().any(|c| c == what);
        let body = if can("body-markup") {
            escape(&toast.body)
        } else {
            toast.body
        };
        let actions: Vec<&str> = if can("actions") {
            toast.actions.iter().flat_map(|(k, l)| [*k, *l]).collect()
        } else {
            Vec::new()
        };
        let replaces = self.shown.get(&toast.key).map_or(0, |(_, id)| *id);
        let timeout: i32 = if toast.critical { 0 } else { -1 };
        let args = (
            "WorkFort",
            replaces,
            "workfort",
            toast.title.as_str(),
            body.as_str(),
            &actions,
            hints(toast.critical, toast.silent),
            timeout,
        );
        let reply = self.proxy.call_method("Notify", &args).await?;
        let id: u32 = reply.body().deserialize()?;
        self.shown.insert(toast.key, (sender(&reply), id));
        Ok(!actions.is_empty())
    }

    async fn close(&self, id: u32) {
        let closed = limited(self.proxy.call::<_, _, ()>("CloseNotification", &(id,))).await;
        if let Err(e) = closed {
            log::debug!("sudo approvals: closing a notification: {e}");
        }
    }

    async fn on_signal(&mut self, message: &zbus::Message) -> Option<Event> {
        let header = message.header();
        let body = message.body();
        let (id, action) = match header.member()?.as_str() {
            "ActionInvoked" => {
                let (id, action): (u32, String) = body.deserialize().ok()?;
                (id, Some(action))
            }
            "NotificationClosed" => (body.deserialize::<(u32, u32)>().ok()?.0, None),
            _ => return None,
        };
        let from = (sender(message), id);
        let key = self
            .shown
            .iter()
            .find_map(|(key, shown)| (*shown == from).then(|| key.clone()))?;
        self.shown.remove(&key);
        // Closing it only puts the request off: it stays in the list.
        let what = What::Action(action?);
        // Not every server takes it down after a click.
        self.close(id).await;
        Some(Event { key, what })
    }
}

pub fn hints(critical: bool, silent: bool) -> HashMap<&'static str, Value<'static>> {
    let mut hints = HashMap::from([
        ("urgency", Value::U8(if critical { 2 } else { 1 })),
        ("desktop-entry", Value::from("workfort")),
    ]);
    if silent {
        hints.insert("suppress-sound", Value::Bool(true));
    } else if critical {
        hints.insert("sound-name", Value::from("dialog-warning"));
    }
    hints
}

fn sender(message: &zbus::Message) -> String {
    let header = message.header();
    header.sender().map(|s| s.to_string()).unwrap_or_default()
}

pub fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
