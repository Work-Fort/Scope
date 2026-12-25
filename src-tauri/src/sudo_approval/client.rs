// SPDX-License-Identifier: Apache-2.0
//! The connection to the root service: one JSON object per line on a Unix
//! socket (`workfort.scope.v1`).

use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::de::DeserializeOwned;
use sudo_approver::config::{Config, DEFAULT_CONFIG};
use sudo_approver::protocol::{
    from_wire_value, to_wire_json, SudoApprovalAnswerFrame, SudoApprovalFinishedAckFrame, MAX_LINE,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::mpsc::{channel, unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::time::Instant;

use super::state::{Approvals, Effect, NextWake, Notice, Snapshot, Summary, View};

/// The service first sends what is already open. There is no mark at the end of
/// that, so this much silence ends it…
const SETTLE: Duration = Duration::from_millis(400);
/// …or this much time, when requests keep coming.
const SETTLE_AT_MOST: Duration = Duration::from_secs(3);
/// Between two tries. Most machines have no service, and a look is cheap.
const MIN_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(30);

/// The requests, the way to the service, and what is to be done.
pub struct Hub {
    approvals: Mutex<Approvals>,
    /// Lines for the service, while connected.
    out: Mutex<Option<UnboundedSender<String>>>,
    effects: UnboundedSender<Effect>,
}

impl Hub {
    pub fn new() -> (Arc<Self>, UnboundedReceiver<Effect>) {
        let (effects, receiver) = unbounded_channel();
        let hub = Self {
            approvals: Mutex::default(),
            out: Mutex::new(None),
            effects,
        };
        (Arc::new(hub), receiver)
    }

    fn lock(&self) -> MutexGuard<'_, Approvals> {
        self.approvals.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Changes the state; the effects go out in the order of the changes.
    fn change(&self, f: impl FnOnce(&mut Approvals) -> Vec<Effect>) {
        let mut approvals = self.lock();
        for effect in f(&mut approvals) {
            let _ = self.effects.send(effect);
        }
    }

    fn send(&self, line: Result<String, impl std::fmt::Display>) -> bool {
        let line = match line {
            Ok(line) => line,
            Err(e) => {
                log::warn!("sudo approvals: can't encode a message: {e}");
                return false;
            }
        };
        let out = self.out.lock().unwrap_or_else(|e| e.into_inner());
        out.as_ref().is_some_and(|out| out.send(line).is_ok())
    }

    pub fn summary(&self) -> Summary {
        self.lock().summary()
    }

    pub fn snapshot(&self) -> Snapshot {
        self.lock().snapshot()
    }

    pub fn detail(&self, id: &str) -> Option<super::state::Detail> {
        self.lock().detail(id)
    }

    /// Passes the user's answer on.
    pub fn try_answer(&self, id: &str, approve: bool, on_toast: bool) -> Result<(), String> {
        self.lock().answer(id, approve, on_toast)?;
        let sent = self.send(to_wire_json(&SudoApprovalAnswerFrame {
            r#type: "answer".into(),
            id: id.to_owned(),
            decision: if approve { "approve" } else { "deny" }.into(),
        }));
        if !sent {
            self.lock().not_sent(id);
            return Err("The approval service can't be reached.".into());
        }
        self.change(|a| vec![a.answered()]);
        Ok(())
    }

    /// The same for a toast, which is gone by now: a failure gets its own.
    pub fn answer(&self, id: &str, approve: bool, on_toast: bool) {
        if let Err(body) = self.try_answer(id, approve, on_toast) {
            let title = "Your answer didn't count".to_owned();
            self.change(|_| vec![Effect::Tell { title, body }]);
        }
    }

    pub fn open(&self, view: View, focus: bool) {
        self.change(|a| a.open(view, focus));
    }

    pub fn show(&self, id: Option<String>) {
        self.change(|a| a.show(id));
    }

    pub fn window_closed(&self) {
        self.lock().window_closed();
    }

    pub fn dismiss_notice(&self, id: &str) {
        self.change(|a| a.dismiss_notice(id));
    }

    pub fn next_wake(&self, id: &str) -> NextWake {
        self.lock().next_wake(id)
    }

    pub fn wake_failed(&self, id: &str) {
        self.lock().wake_failed(id);
    }

    /// Flow took the wake, or refused it for good (`notice`).
    pub fn wake_done(&self, id: &str, notice: Option<Notice>) {
        self.change(|a| {
            a.wake_done(id);
            notice.map(|n| a.add_notice(n)).unwrap_or_default()
        });
        self.confirm(id);
    }

    /// Stops the service from repeating a `finished`.
    pub fn confirm(&self, id: &str) {
        // Not sent: the service repeats it on the next connection.
        self.send(to_wire_json(&SudoApprovalFinishedAckFrame {
            r#type: "finished_ack".into(),
            id: id.to_owned(),
        }));
    }

    /// Reads one message. Unknown types are for newer versions.
    fn receive(&self, line: &[u8]) {
        let value = match serde_json::from_slice::<serde_json::Value>(line) {
            Ok(value) => value,
            Err(e) => return log::warn!("sudo approvals: unreadable message: {e}"),
        };
        let kind = value["type"].as_str().unwrap_or_default().to_owned();
        use sudo_approver::protocol as p;
        match kind.as_str() {
            "request" => self.read(value, |a, f: p::SudoApprovalRequestFrame| a.request(f)),
            "resolved" => self.read(value, |a, f: p::SudoApprovalResolvedFrame| {
                a.resolved(&f.id)
            }),
            "finished" => self.read(value, |_, f| vec![Effect::Finished(f)]),
            "error" => self.read(value, |a, f: p::SudoApprovalErrorFrame| {
                log::warn!("sudo approvals: refused ({}): {}", f.code, f.message);
                a.refused(&f)
            }),
            _ => log::debug!("sudo approvals: ignoring a message of type {kind:?}"),
        }
    }

    fn read<T: DeserializeOwned>(
        &self,
        value: serde_json::Value,
        f: impl FnOnce(&mut Approvals, T) -> Vec<Effect>,
    ) {
        match from_wire_value(value) {
            Ok(frame) => self.change(|a| f(a, frame)),
            Err(e) => log::warn!("sudo approvals: unreadable message: {e}"),
        }
    }
}

/// Where the service listens: the config says so, if there is one.
fn socket_path() -> PathBuf {
    match Config::load(DEFAULT_CONFIG.as_ref(), 0) {
        Ok(config) => config.socket_path,
        Err(_) => sudo_approver::config::default_socket(),
    }
}

/// Stays connected while WorkFort runs.
pub async fn run(hub: Arc<Hub>) {
    let mut wait = MIN_RETRY;
    loop {
        let path = socket_path();
        match UnixStream::connect(&path).await {
            // Only root's service gets to put requests on the screen.
            Ok(stream) if stream.peer_cred().is_ok_and(|peer| peer.uid() == 0) => {
                let since = Instant::now();
                log::info!("sudo approvals: connected to {}", path.display());
                match serve(&hub, stream).await {
                    Ok(()) => log::info!("sudo approvals: the service closed the connection"),
                    Err(e) => log::warn!("sudo approvals: connection lost: {e}"),
                }
                if since.elapsed() > MAX_RETRY {
                    wait = MIN_RETRY;
                }
            }
            Ok(_) => log::warn!("sudo approvals: {} isn't root's", path.display()),
            Err(e) => log::debug!("sudo approvals: {}: {e}", path.display()),
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(MAX_RETRY);
    }
}

/// Serves one connection until it ends.
pub async fn serve(hub: &Hub, stream: UnixStream) -> io::Result<()> {
    let (reading, mut writing) = stream.into_split();
    let (out, mut to_send) = unbounded_channel::<String>();
    let (lines, mut received) = channel(16);
    // On its own, so that no half-read line is lost to a timeout below.
    let reader = tokio::spawn(async move {
        let mut reader = BufReader::with_capacity(64 * 1024, reading);
        loop {
            let line = read_line(&mut reader).await;
            let more = matches!(line, Ok(Some(_)));
            if lines.send(line).await.is_err() || !more {
                return;
            }
        }
    });
    *hub.out.lock().unwrap_or_else(|e| e.into_inner()) = Some(out);
    hub.change(|a| a.connected());

    let latest = Instant::now() + SETTLE_AT_MOST;
    let mut settle_at = Some(Instant::now() + SETTLE);
    let result = loop {
        let settle = async {
            match settle_at {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            line = received.recv() => match line {
                Some(Ok(Some(line))) => {
                    hub.receive(&line);
                    settle_at = settle_at.map(|_| (Instant::now() + SETTLE).min(latest));
                }
                Some(Err(e)) => break Err(e),
                Some(Ok(None)) | None => break Ok(()),
            },
            line = to_send.recv() => {
                let Some(line) = line else { break Ok(()) };
                if let Err(e) = writing.write_all(format!("{line}\n").as_bytes()).await {
                    break Err(e);
                }
            }
            () = settle => {
                settle_at = None;
                hub.change(|a| a.settle());
            }
        }
    };
    reader.abort();
    *hub.out.lock().unwrap_or_else(|e| e.into_inner()) = None;
    hub.change(|a| a.disconnected());
    result
}

/// `protocol::read_line`, without blocking.
async fn read_line(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    reader.take(MAX_LINE).read_until(b'\n', &mut line).await?;
    if line.pop_if(|b| *b == b'\n').is_some() {
        return Ok(Some(line));
    }
    if line.is_empty() {
        return Ok(None);
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "incomplete or too long line",
    ))
}
