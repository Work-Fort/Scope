// SPDX-License-Identifier: Apache-2.0
//! The open requests, and what follows from each message of the service. No
//! sockets, windows or toasts here.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use sudo_approver::command::one_line;
use sudo_approver::protocol::{
    SudoApprovalDeviceKeyFrame, SudoApprovalErrorFrame, SudoApprovalFinishedFrame,
    SudoApprovalRequestFrame, Timestamp,
};

use super::jobs::Jobs;
use super::remote::{Broken, Remote};

/// Agents that couldn't be told, kept for the list. More drop the oldest.
const MAX_NOTICES: usize = 50;
/// Requests of this machine that are remembered, so that their copies in Flow
/// aren't shown as well.
const MAX_SEEN: usize = 1000;

/// What the main window and the tray may know.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Summary {
    pub open: usize,
    pub notices: usize,
}

/// What the approval window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum View {
    List,
    Review {
        id: String,
        /// Opened from the list, which comes back afterwards.
        from_list: bool,
    },
    /// The key with which this computer signs.
    Device,
    /// The fixed jobs of other machines.
    Jobs,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// The next toast is about something new: it comes with a sound.
    Chime,
    ShowRequest(Box<SudoApprovalRequestFrame>),
    /// A request of another machine.
    ShowRemote(Arc<Remote>),
    /// Sign the user's decision on it, and pass that to Flow.
    AnswerRemote {
        remote: Arc<Remote>,
        approve: bool,
    },
    ShowSummary(usize),
    CloseRequest(String),
    CloseSummary,
    Tell {
        title: String,
        body: String,
    },
    OpenWindow {
        focus: bool,
    },
    CloseWindow,
    Changed(Summary),
    Finished(SudoApprovalFinishedFrame),
}

/// An agent that could not be woken.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Notice {
    pub id: String,
    pub result: String,
    pub why: String,
}

/// A request in the list.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Item {
    pub id: String,
    pub requester: String,
    pub host: String,
    pub command: String,
    pub is_script: bool,
    pub warnings: usize,
    /// Milliseconds since 1970.
    pub created_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub answering: bool,
    /// Why the user's last answer here didn't get through.
    pub failed: Option<String>,
    /// Set for a request of another machine.
    pub remote: Option<Elsewhere>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Elsewhere {
    /// From the signed request, like everything else that is shown.
    pub machine_id: String,
    /// Why an earlier answer didn't count. The only text that comes from Flow
    /// and not from the request: always shown as such.
    pub flow_refusal: Option<String>,
}

/// The public half of the key with which this computer signs for its admin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Device {
    /// Lowercase hex SHA-256 of the public key.
    pub key_id: String,
    pub algorithm: String,
    /// SPKI in DER, Base64: what `workfort-sudo-approver device add` takes.
    pub public_key: String,
}

/// All of a request, for Review.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Detail {
    #[serde(flatten)]
    pub item: Item,
    pub cwd: String,
    pub executable: String,
    pub argv: Vec<String>,
    pub script: Option<String>,
    pub details: Option<String>,
    pub warning_texts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Snapshot {
    pub connected: bool,
    pub view: Option<View>,
    pub requests: Vec<Item>,
    pub notices: Vec<Notice>,
    /// Requests in Flow that can't be shown, so can't be answered here.
    pub broken: Vec<Broken>,
    pub device: Option<Device>,
    /// Only while the window shows them: they can be long.
    pub jobs: Option<Jobs>,
}

/// How far the wake for an ended request is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wake {
    Sending,
    /// Flow took or refused it: only the confirmation may still be missing.
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NextWake {
    Send,
    Confirm,
    Wait,
}

#[derive(Default)]
pub struct Approvals {
    connected: bool,
    /// The requests that were waiting before this connection have all come.
    settled: bool,
    /// Oldest first. Those of other machines have the ID [`Remote::key`].
    open: Vec<SudoApprovalRequestFrame>,
    /// What else there is to know about those, by that ID.
    remotes: HashMap<String, Arc<Remote>>,
    broken: Vec<Broken>,
    /// This machine's own requests, the latest last.
    seen: VecDeque<String>,
    /// The requests that had their sound, the latest last. Kept without a
    /// connection: the next one brings the same requests again.
    heard: VecDeque<String>,
    device: Option<Device>,
    jobs: Jobs,
    failed: HashMap<String, String>,
    /// Answered here; the service hasn't confirmed it yet.
    answering: HashSet<String>,
    /// The summary toast is up.
    summary: bool,
    /// `None` while the window is closed.
    view: Option<View>,
    notices: Vec<Notice>,
    wakes: HashMap<String, Wake>,
}

fn millis(t: &Timestamp) -> i64 {
    t.seconds
        .saturating_mul(1000)
        .saturating_add(i64::from(t.nanos) / 1_000_000)
}

impl Approvals {
    pub fn summary(&self) -> Summary {
        Summary {
            open: self.open.len(),
            notices: self.notices.len(),
        }
    }

    fn changed(&self) -> Effect {
        Effect::Changed(self.summary())
    }

    fn find(&self, id: &str) -> Option<&SudoApprovalRequestFrame> {
        self.open.iter().find(|r| r.id == id)
    }

    fn item(&self, r: &SudoApprovalRequestFrame) -> Item {
        Item {
            id: r.id.clone(),
            requester: r.requester.clone(),
            host: r.host.clone(),
            command: one_line(&r.argv),
            is_script: r.script.is_some(),
            warnings: r.warnings.len(),
            created_at: r.created_at.as_ref().map(millis),
            expires_at: r.expires_at.as_ref().map(millis),
            answering: self.answering.contains(&r.id),
            failed: self.failed.get(&r.id).cloned(),
            remote: self.remotes.get(&r.id).map(|remote| Elsewhere {
                machine_id: remote.request.machine_id.clone(),
                flow_refusal: remote.refusal.clone(),
            }),
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            connected: self.connected,
            view: self.view.clone(),
            requests: self.open.iter().map(|r| self.item(r)).collect(),
            notices: self.notices.clone(),
            broken: self.broken.clone(),
            device: self.device.clone(),
            jobs: (self.view == Some(View::Jobs)).then(|| self.jobs.clone()),
        }
    }

    pub fn detail(&self, id: &str) -> Option<Detail> {
        self.find(id).map(|r| Detail {
            item: self.item(r),
            cwd: r.cwd.clone(),
            executable: r.executable.clone(),
            argv: r.argv.clone(),
            script: r.script.clone(),
            details: r.details.clone(),
            warning_texts: r.warnings.clone(),
        })
    }

    // ---- The connection --------------------------------------------------

    pub fn connected(&mut self) -> Vec<Effect> {
        self.connected = true;
        self.settled = false;
        vec![self.changed()]
    }

    /// Forgets the requests: some may be answered before the next connection,
    /// which brings those that are still open.
    pub fn disconnected(&mut self) -> Vec<Effect> {
        self.connected = false;
        self.settled = false;
        self.answering.clear();
        self.failed.clear();
        // Without the service nothing can be signed.
        self.device = None;
        self.jobs = Jobs::default();
        self.remotes.clear();
        self.broken.clear();
        let mut effects: Vec<Effect> = std::mem::take(&mut self.open)
            .into_iter()
            .map(|r| Effect::CloseRequest(r.id))
            .collect();
        if std::mem::take(&mut self.summary) {
            effects.push(Effect::CloseSummary);
        }
        effects.push(self.changed());
        effects
    }

    /// What was waiting before has come: one toast for all of it.
    pub fn settle(&mut self) -> Vec<Effect> {
        if std::mem::replace(&mut self.settled, true) {
            return Vec::new();
        }
        let mut effects = Vec::from_iter(self.chime());
        match self.open.as_slice() {
            [] => {}
            [one] => effects.push(self.toast(one)),
            many => {
                self.summary = true;
                effects.push(Effect::ShowSummary(many.len()));
            }
        }
        // Answered while there was no connection.
        effects.extend(self.leave_review());
        effects
    }

    /// A sound, if there is a request that hasn't had one. One that is back
    /// because its answer didn't count gets another.
    fn chime(&mut self) -> Option<Effect> {
        let mut new = false;
        for r in &self.open {
            let remote = self.remotes.get(&r.id);
            let refusal = remote.and_then(|r| r.refusal.as_deref());
            let mark = format!("{}{}", r.id, refusal.unwrap_or_default());
            if self.heard.contains(&mark) {
                continue;
            }
            new = true;
            self.heard.push_back(mark);
            // It may turn out to be one of this machine.
            self.heard.extend(remote.map(|r| r.request.id.clone()));
        }
        let excess = self.heard.len().saturating_sub(MAX_SEEN);
        self.heard.drain(..excess);
        new.then_some(Effect::Chime)
    }

    fn toast(&self, r: &SudoApprovalRequestFrame) -> Effect {
        match self.remotes.get(&r.id) {
            Some(remote) => Effect::ShowRemote(remote.clone()),
            None => Effect::ShowRequest(Box::new(r.clone())),
        }
    }

    // ---- Messages of the service -----------------------------------------

    pub fn request(&mut self, frame: SudoApprovalRequestFrame) -> Vec<Effect> {
        if frame.id.is_empty() || self.find(&frame.id).is_some() {
            return Vec::new();
        }
        self.seen.push_back(frame.id.clone());
        if self.seen.len() > MAX_SEEN {
            self.seen.pop_front();
        }
        // It can be answered right here, without Flow.
        let copy = self.remotes.values().find(|r| r.request.id == frame.id);
        let mut effects = match copy.map(|r| r.key()) {
            Some(key) => self.resolved(&key),
            None => Vec::new(),
        };
        self.open.push(frame.clone());
        if self.settled {
            effects.extend(self.chime());
            effects.push(Effect::ShowRequest(Box::new(frame)));
        }
        effects.push(self.changed());
        effects
    }

    /// The request isn't open any more, whatever the outcome.
    pub fn resolved(&mut self, id: &str) -> Vec<Effect> {
        let before = self.open.len();
        self.open.retain(|r| r.id != id);
        self.answering.remove(id);
        self.failed.remove(id);
        self.remotes.remove(id);
        if self.open.len() == before {
            return Vec::new();
        }
        let mut effects = vec![Effect::CloseRequest(id.to_owned())];
        if self.summary {
            if self.open.is_empty() {
                self.summary = false;
                effects.push(Effect::CloseSummary);
            } else {
                effects.push(Effect::ShowSummary(self.open.len()));
            }
        }
        effects.extend(self.leave_review());
        effects.push(self.changed());
        effects
    }

    /// The service refused a message of ours, such as a late answer.
    pub fn refused(&mut self, error: &SudoApprovalErrorFrame) -> Vec<Effect> {
        if !self.answering.remove(&error.id) {
            return Vec::new();
        }
        let mut effects = vec![Effect::Tell {
            title: "Your answer didn't count".into(),
            body: error.message.clone(),
        }];
        if matches!(error.code.as_str(), "not_open" | "not_found") {
            effects.extend(self.resolved(&error.id));
        } else {
            effects.push(self.changed());
        }
        effects
    }

    pub fn device_key(&mut self, frame: SudoApprovalDeviceKeyFrame) -> Vec<Effect> {
        self.device = Some(Device {
            key_id: frame.key_id,
            algorithm: frame.algorithm,
            public_key: STANDARD.encode(frame.public_key),
        });
        vec![self.changed()]
    }

    pub fn device(&self) -> Option<&Device> {
        self.device.as_ref()
    }

    // ---- Requests of other machines --------------------------------------

    pub fn remote(&self, key: &str) -> Option<Arc<Remote>> {
        self.remotes.get(key).cloned()
    }

    /// Takes what waits in Flow now, in place of what waited there before.
    pub fn sync_remote(&mut self, waiting: Vec<Arc<Remote>>, broken: Vec<Broken>) -> Vec<Effect> {
        if self.device.is_none() {
            return Vec::new();
        }
        let waiting: Vec<_> = waiting
            .into_iter()
            .filter(|r| !self.seen.contains(&r.request.id))
            .collect();
        let gone: Vec<String> = self
            .remotes
            .iter()
            // One that came back after an answer that didn't count is new.
            .filter(|(_, old)| !waiting.iter().any(|r| r.same_visit(old)))
            .map(|(key, _)| key.clone())
            .collect();
        let mut effects: Vec<Effect> = gone.iter().flat_map(|key| self.resolved(key)).collect();
        let mut added = Vec::new();
        for remote in waiting {
            let key = remote.key();
            if self.remotes.contains_key(&key) {
                continue;
            }
            self.open.push(remote.frame());
            self.remotes.insert(key, remote.clone());
            added.push(remote);
        }
        if self.settled {
            effects.extend(self.chime());
            match added.as_slice() {
                [] => {}
                [one] => effects.push(Effect::ShowRemote(one.clone())),
                _ => {
                    self.summary = true;
                    effects.push(Effect::ShowSummary(self.open.len()));
                }
            }
        }
        if !added.is_empty() || self.broken != broken {
            self.broken = broken;
            effects.push(self.changed());
        }
        effects
    }

    /// The answer to a request of another machine didn't get through.
    pub fn remote_failed(&mut self, key: &str, why: String) -> Vec<Effect> {
        if !self.answering.remove(key) {
            return Vec::new();
        }
        self.failed.insert(key.to_owned(), why.clone());
        let mut effects = Vec::new();
        // Review shows it itself.
        if !matches!(&self.view, Some(View::Review { id, .. }) if id == key) {
            effects.push(Effect::Tell {
                title: "Your answer didn't get through".into(),
                body: why,
            });
        }
        effects.push(self.changed());
        effects
    }

    /// Leaves Review once its request is gone: back to the list it was opened
    /// from, or closes the window.
    fn leave_review(&mut self) -> Option<Effect> {
        let Some(View::Review { id, from_list }) = &self.view else {
            return None;
        };
        if self.find(id).is_some() {
            return None;
        }
        if *from_list && !self.open.is_empty() {
            self.view = Some(View::List);
            return Some(self.changed());
        }
        self.view = None;
        Some(Effect::CloseWindow)
    }

    // ---- The user --------------------------------------------------------

    /// Checks an answer, and marks the request as answered.
    pub fn answer(&mut self, id: &str, approve: bool, on_toast: bool) -> Result<(), String> {
        if !self.connected {
            return Err("The approval service can't be reached.".into());
        }
        let Some(request) = self.find(id) else {
            return Err("This request isn't open any more.".into());
        };
        let machine = self.remotes.get(id).map(|r| r.request.machine_id.as_str());
        if approve && on_toast && !super::text::can_approve(request, machine) {
            return Err("This request needs a look in the Review window first.".into());
        }
        if !self.answering.insert(id.to_owned()) {
            return Err("This request is being answered already.".into());
        }
        self.failed.remove(id);
        Ok(())
    }

    /// The answer never left: it can be given again.
    pub fn not_sent(&mut self, id: &str) {
        self.answering.remove(id);
    }

    pub fn answered(&self) -> Effect {
        self.changed()
    }

    /// Shows `view`. A window that opens by itself (`!focus`) doesn't change
    /// what an open one shows: somebody may be about to click there.
    pub fn open(&mut self, view: View, focus: bool) -> Vec<Effect> {
        if let View::Review { id, .. } = &view {
            if self.find(id).is_none() {
                return Vec::new();
            }
        }
        if !focus && self.view.is_some() {
            return Vec::new();
        }
        self.view = Some(view);
        vec![Effect::OpenWindow { focus }, self.changed()]
    }

    pub fn show_device(&mut self) -> Vec<Effect> {
        self.view = Some(View::Device);
        vec![self.changed()]
    }

    pub fn show_jobs(&mut self) -> Vec<Effect> {
        self.view = Some(View::Jobs);
        vec![self.changed()]
    }

    pub fn change_jobs(&mut self, f: impl FnOnce(&mut Jobs)) -> Vec<Effect> {
        f(&mut self.jobs);
        vec![self.changed()]
    }

    /// The user moved between the list and a request.
    pub fn show(&mut self, id: Option<String>) -> Vec<Effect> {
        self.view = Some(match id.filter(|id| self.find(id).is_some()) {
            Some(id) => View::Review {
                id,
                from_list: true,
            },
            None => View::List,
        });
        vec![self.changed()]
    }

    pub fn window_closed(&mut self) {
        self.view = None;
    }

    // ---- Waking agents ---------------------------------------------------

    /// What to do about a `finished`, which the service repeats.
    pub fn next_wake(&mut self, id: &str) -> NextWake {
        match self.wakes.get(id) {
            None => {
                self.wakes.insert(id.to_owned(), Wake::Sending);
                NextWake::Send
            }
            Some(Wake::Sending) => NextWake::Wait,
            Some(Wake::Done) => NextWake::Confirm,
        }
    }

    pub fn wake_done(&mut self, id: &str) {
        self.wakes.insert(id.to_owned(), Wake::Done);
    }

    /// Didn't get through: the next `finished` tries again.
    pub fn wake_failed(&mut self, id: &str) {
        self.wakes.remove(id);
    }

    pub fn add_notice(&mut self, notice: Notice) -> Vec<Effect> {
        let tell = Effect::Tell {
            title: "An agent could not be told".into(),
            body: format!(
                "Its sudo request has ended, but it wasn't woken: {}. The result stays on this computer.",
                notice.why
            ),
        };
        self.notices.push(notice);
        if self.notices.len() > MAX_NOTICES {
            self.notices.remove(0);
        }
        vec![tell, self.changed()]
    }

    pub fn dismiss_notice(&mut self, id: &str) -> Vec<Effect> {
        self.notices.retain(|n| n.id != id);
        vec![self.changed()]
    }
}
