// SPDX-License-Identifier: Apache-2.0
//! The requests, who may do what with them, and what each connected admin is
//! told. Callers are named by the user ID of their socket and nothing else.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine;
use chrono::{DateTime, TimeDelta, Utc};
use serde::Serialize;
use serde_json::json;

use crate::accounts::{Account, Accounts};
use crate::command::{one_line, prepare};
use crate::config::{Config, RemoteConfig};
use crate::devices::Devices;
use crate::files::{random_id, sha256};
use crate::jobs::{Jobs, Ready, Started};
use crate::keys::KeyStore;
use crate::protocol::{
    to_wire_json, RunResult, Status, Stream, Submit, SudoApprovalErrorFrame,
    SudoApprovalFinishedFrame, SudoApprovalRequestFrame, SudoApprovalResolvedFrame, Timestamp,
};
use crate::setup::preparation_account;
use crate::store::{JobRequest, Phase, Record, Store};
use crate::{remote, runner};

/// Ended requests kept for each account, with their output: this many approved
/// ones and as many others.
const KEPT_PER_ACCOUNT: usize = 100;
/// Lines waiting for one slow client before it is dropped.
const CLIENT_QUEUE: usize = 4096;
const OUTPUT_CHUNK: usize = 64 * 1024;

/// An error a client is told: a code for programs and a text for people.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

pub fn refuse<T>(code: &'static str, message: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal {
        code,
        message: message.into(),
    })
}

struct Session {
    uid: u32,
    lines: SyncSender<String>,
}

/// The last time a `finished` was sent, and to which session.
struct Sent {
    at: Instant,
    session: u64,
    times: usize,
}

#[derive(Default)]
pub(crate) struct State {
    pub(crate) records: HashMap<String, Record>,
    /// Connected admins.
    sessions: HashMap<u64, Session>,
    next_session: u64,
    sent: HashMap<String, Sent>,
    /// The job runs whose agents couldn't be told yet, which was logged.
    untold: HashSet<String>,
}

pub struct Service {
    pub(crate) config: Config,
    host: String,
    pub(crate) accounts: Arc<dyn Accounts>,
    /// Approved jobs, which start without asking.
    pub jobs: Arc<Jobs>,
    /// Root; the user running the tests in tests.
    trusted_uid: u32,
    pub(crate) store: Store,
    /// Signs for the admins of this desktop.
    pub(crate) keys: KeyStore,
    /// Whose signatures count here.
    pub(crate) devices: Devices,
    /// How long to wait for a `finished_ack` before sending `finished` again.
    pub repeat_finished: Duration,
    state: Mutex<State>,
    changed: Condvar,
    /// Something for the exchange with Flow to do (`sync.rs`). It has a lock of its
    /// own, because jobs also tell of a change while `state` is held.
    pub(crate) remote_changed: (Mutex<bool>, Condvar),
}

pub(crate) fn audit(event: &str, record: Option<&Record>, more: serde_json::Value) {
    let mut line = json!({ "event": event, "detail": more });
    if let Some(r) = record {
        line["id"] = json!(r.id);
        line["requester"] = json!(r.requester);
        line["uid"] = json!(r.uid);
        line["argv"] = json!(r.argv);
        line["cwd"] = json!(r.target.cwd);
        line["script_sha256"] = json!(r.script_sha256);
        if let Some(job) = &r.job {
            line["job"] = json!(job.name);
            line["inputs"] = json!(job.inputs);
            line["details_sha256"] = json!(r.details_sha256);
        }
    }
    audit_line(line);
}

/// One JSON object per line in the journal. JSON escapes what an agent sent, so
/// that it can't forge a line.
pub fn audit_line(line: serde_json::Value) {
    // A closed log must not stop the service, so no println.
    let _ = writeln!(std::io::stdout(), "audit {line}");
}

/// A part of a file with output, as Base64. Empty at the end.
pub fn read_output(path: &Path, offset: u64) -> Result<String, Refusal> {
    let mut data = vec![0; OUTPUT_CHUNK];
    let read = std::fs::File::open(path).and_then(|f| f.read_at(&mut data, offset));
    match read {
        Ok(n) => data.truncate(n),
        // Nothing ran, so nothing was printed.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => data.clear(),
        Err(e) => return refuse("internal", format!("the output can't be read: {e}")),
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(data))
}

pub(crate) fn frame_line<T: Serialize>(frame: &T) -> Option<String> {
    to_wire_json(frame)
        .map_err(|e| eprintln!("can't encode a message: {e}"))
        .ok()
}

impl Service {
    pub fn new(
        config: Config,
        host: String,
        accounts: Arc<dyn Accounts>,
        trusted_uid: u32,
    ) -> Result<Arc<Self>, String> {
        let jobs = Jobs::new(&config, Arc::clone(&accounts), trusted_uid)?;
        let (store, records) = Store::open(&config.state_dir, trusted_uid)?;
        let service = Arc::new(Self {
            keys: KeyStore::new(&config.state_dir, trusted_uid),
            devices: Devices::new(&config.state_dir, trusted_uid),
            config,
            host,
            accounts,
            jobs,
            trusted_uid,
            store,
            repeat_finished: Duration::from_secs(30),
            state: Mutex::default(),
            changed: Condvar::new(),
            remote_changed: Default::default(),
        });
        service.recover(records);
        Ok(service)
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, State> {
        // The service aborts on a panic (see the binary), so this isn't reached
        // with half a change in it.
        self.state.lock().expect("state lock")
    }

    /// Takes over what an earlier run left. A used request never runs again.
    fn recover(&self, records: Vec<Record>) {
        let mut state = self.lock();
        for mut record in records {
            self.recover_remote(&mut record);
            let phase = record.phase;
            let id = record.id.clone();
            state.records.insert(id.clone(), record);
            match phase {
                Phase::Approved => self.end(&mut state, &id, Phase::NotRun, |r| {
                    r.reason = Some("the service stopped before the command started".into());
                }),
                Phase::Started => self.end(&mut state, &id, Phase::Completed, |r| {
                    r.reason = Some(
                        "the service stopped while the command ran: how it ended is unknown, and it may still be running"
                            .into(),
                    );
                }),
                _ => {}
            }
        }
        // A request and its job's run are stored one after the other, so the
        // service may have stopped in between. Then neither goes on.
        let mut waiting = self.jobs.open_runs();
        let open = |r: &&Record| r.phase == Phase::Open && r.job.is_some();
        let requests: Vec<String> = (state.records.values().filter(open))
            .map(|r| r.id.clone())
            .collect();
        for id in &requests {
            if !waiting.contains(id) {
                self.end(&mut state, id, Phase::NotRun, |r| {
                    r.reason = Some("the job's run is gone".into());
                });
            }
        }
        waiting.retain(|id| !requests.contains(id));
        for id in waiting {
            let why = "the service stopped before the job started";
            self.jobs
                .close(&id, RunResult::NotRun, Some(why.into()), None);
        }
    }

    /// Remote approval may have been turned on or off since.
    fn recover_remote(&self, record: &mut Record) {
        let changed = match (&self.config.remote, &record.remote) {
            (Some(_), None) if record.phase == Phase::Open => {
                match self.request_frame(record).and_then(|f| self.remote_part(f)) {
                    Ok(Some((bytes, remote))) => {
                        record.remote = Some(remote);
                        self.store.save_remote(&record.id, &bytes)
                    }
                    Ok(None) => return,
                    Err(e) => Err(std::io::Error::other(e)),
                }
            }
            (None, Some(remote)) => {
                // Flow won't tell the agent any more.
                let told = remote.closed || record.phase == Phase::Cancelled;
                if record.phase.ended() && !told && !record.woken_from_here() {
                    record.finished_unacked = record.notify_agent_id.is_some();
                }
                record.remote = None;
                Ok(())
            }
            _ => return,
        };
        if let Err(e) = changed.and_then(|()| self.store.save(record)) {
            eprintln!("can't store request {}: {e}", record.id);
        }
    }

    pub fn remote_config(&self) -> Option<&RemoteConfig> {
        self.config.remote.as_ref()
    }

    pub fn trusted_uid(&self) -> u32 {
        self.trusted_uid
    }

    pub fn is_open(&self, id: &str) -> bool {
        let state = self.lock();
        (state.records.get(id)).is_some_and(|r| r.phase == Phase::Open)
    }

    // ---- Who may do what -------------------------------------------------

    /// Whether the account is in the admin group at this moment.
    pub fn is_admin(&self, uid: u32) -> bool {
        self.admin(uid).is_some()
    }

    pub(crate) fn admin(&self, uid: u32) -> Option<Account> {
        let looked_up = self.accounts.by_uid(uid).and_then(|account| {
            let Some(account) = account else {
                return Ok(None);
            };
            let groups = self.accounts.groups(&account)?;
            Ok(groups.contains(&self.config.admin_group).then_some(account))
        });
        looked_up.unwrap_or_else(|e| {
            eprintln!("treating user {uid} as no admin: {e}");
            None
        })
    }

    /// The account, if it may ask for commands at this moment.
    fn may_ask(&self, uid: u32) -> Result<Account, Refusal> {
        let failed = |e: String| Refusal {
            code: "not_allowed",
            message: format!("your account can't be checked: {e}"),
        };
        let account = self
            .accounts
            .by_uid(uid)
            .map_err(failed)?
            .ok_or_else(|| failed("it doesn't exist".into()))?;
        let groups = self.accounts.groups(&account).map_err(failed)?;
        if uid == 0 || groups.contains(&self.config.admin_group) {
            return refuse(
                "requester_is_admin",
                format!("{} is an admin of this machine: use sudo", account.name),
            );
        }
        if let Some(group) = self.config.root_group(&groups) {
            return refuse(
                "not_allowed",
                format!(
                    "{} is in the group {group}, which amounts to root",
                    account.name
                ),
            );
        }
        if !self.config.agent_accounts.contains(&account.name) {
            return refuse(
                "not_allowed",
                format!("{} is not in agent_accounts", account.name),
            );
        }
        Ok(account)
    }

    /// The account's own request. Another account's looks like none at all.
    fn own<'a>(&self, state: &'a State, uid: u32, id: &str) -> Result<&'a Record, Refusal> {
        let name = self.accounts.by_uid(uid).ok().flatten().map(|a| a.name);
        state
            .records
            .get(id)
            .filter(|r| r.uid == uid && Some(&r.requester) == name.as_ref())
            .map_or_else(|| refuse("not_found", "you have no such request"), Ok)
    }

    // ---- The wrapper's side ----------------------------------------------

    /// Stores a request. Returns its ID and whether it was open already.
    pub fn submit(&self, uid: u32, submit: Submit) -> Result<(String, bool), Refusal> {
        let result = self.try_submit(uid, submit);
        if let Err(e) = &result {
            audit(
                "refused",
                None,
                json!({ "uid": uid, "code": e.code, "why": e.message }),
            );
        }
        result
    }

    fn try_submit(&self, uid: u32, submit: Submit) -> Result<(String, bool), Refusal> {
        let account = self.may_ask(uid)?;
        let config = &self.config;
        let mut own_paths = vec![&*config.state_dir, &*config.jobs_dir, &*config.plans_dir];
        // It says where the others are.
        own_paths.extend(config.loaded_from.as_deref());
        let prepared =
            prepare(&submit, self.trusted_uid, &own_paths).or_else(|e| refuse("invalid", e))?;
        if let Some(name) = &prepared.preparation_account {
            preparation_account(&self.config, &*self.accounts, name)
                .or_else(|e| refuse("invalid", format!("the job file can't be installed: {e}")))?;
        }
        let internal = |e: String| Refusal {
            code: "internal",
            message: format!("the request can't be stored: {e}"),
        };
        let script_sha256 = submit.script.as_ref().map(|s| sha256(s.as_bytes()));
        let fingerprint = serde_json::to_vec(&(
            &prepared.target,
            &prepared.interpreter_arg,
            &prepared.args,
            &script_sha256,
            &submit.notify_agent_id,
        ))
        .map(|json| sha256(&json))
        .map_err(|e| internal(e.to_string()))?;

        let mut state = self.lock();
        self.expire(&mut state);
        let same = |r: &&Record| {
            r.phase == Phase::Open
                && r.uid == uid
                && r.requester == account.name
                && r.fingerprint == fingerprint
        };
        if let Some(r) = state.records.values().find(same) {
            return Ok((r.id.clone(), true));
        }
        self.check_limits(&state, uid)?;

        let id = random_id().map_err(|e| internal(e.to_string()))?;
        let mut argv = vec![prepared.target.run_path.to_string_lossy().into_owned()];
        argv.extend(prepared.interpreter_arg);
        if submit.script.is_some() {
            argv.push(self.store.script_path(&id).to_string_lossy().into_owned());
        }
        argv.extend(prepared.args);
        let limit = self.config.inline_approve_max_length;
        let created_at = Utc::now();
        let record = Record {
            id: id.clone(),
            uid,
            requester: account.name,
            inline_approve: prepared.plain
                && one_line(&argv).len() <= limit
                && prepared.target.executable.as_os_str().len() <= limit
                && prepared.target.cwd.as_os_str().len() <= limit,
            target: prepared.target,
            argv,
            script_sha256,
            job: None,
            details_sha256: None,
            notify_agent_id: submit.notify_agent_id,
            warnings: prepared.warnings,
            fingerprint,
            created_at,
            expires_at: self.expires_at(created_at),
            phase: Phase::Open,
            answered_by: None,
            answered_uid: None,
            ended_at: None,
            exit_code: None,
            reason: None,
            finished_unacked: false,
            remote: None,
        };
        self.announce(&mut state, record, submit.script.as_deref(), None)
            .map_err(internal)?;
        Ok((id, false))
    }

    fn expires_at(&self, created_at: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let after = self.config.expires_after_seconds?;
        Some(created_at + TimeDelta::seconds(after as i64))
    }

    /// Stores a new request and shows it to the admins, unless it has ended.
    fn announce(
        &self,
        state: &mut State,
        mut record: Record,
        script: Option<&str>,
        details: Option<&str>,
    ) -> Result<(), String> {
        let owned = |text: Option<&str>| text.map(str::to_owned);
        let frame = request_frame(&self.host, &record, owned(script), owned(details));
        let (bytes, remote) = self.remote_part(frame.clone())?.unzip();
        record.remote = remote;
        let open = record.phase == Phase::Open;
        record.finished_unacked = !open && record.woken_from_here();
        self.store
            .create(&record, script, details, bytes.as_deref())
            .map_err(|e| e.to_string())?;
        if open {
            audit(
                "requested",
                Some(&record),
                json!({ "warnings": record.warnings }),
            );
            if let Some(line) = frame_line(&frame).filter(|_| self.config.local_approval) {
                self.tell_admins(state, &line);
            }
        }
        let uid = record.uid;
        state.records.insert(record.id.clone(), record);
        self.remote_changed();
        self.changed.notify_all();
        self.prune(state, uid);
        if !open {
            self.send_finished(state);
        }
        Ok(())
    }

    /// Starts a job. One that asks every time is prepared first, and then waits
    /// as a request with the ID that this returns.
    pub fn start_job(
        self: &Arc<Self>,
        uid: u32,
        name: &str,
        inputs: BTreeMap<String, String>,
        notify_agent_id: Option<String>,
    ) -> Result<Started, Refusal> {
        let may_ask = {
            let mut state = self.lock();
            self.expire(&mut state);
            self.check_limits(&state, uid)
        };
        let started = self
            .jobs
            .start(uid, name, inputs, notify_agent_id, may_ask)?;
        if started.asks {
            let service = Arc::clone(self);
            let id = started.id.clone();
            let spawned = std::thread::Builder::new()
                .name("prepare".into())
                .spawn(move || {
                    if let Some(ready) = service.jobs.prepare(&id) {
                        service.ask_for_job(&id, ready);
                    }
                    service.tell_unprepared(&mut service.lock());
                });
            if let Err(e) = spawned {
                let why = format!("the job can't be prepared: {e}");
                self.jobs
                    .end(&started.id, RunResult::NotRun, None, Some(why));
                self.tell_unprepared(&mut self.lock());
            }
        }
        Ok(started)
    }

    fn ask_for_job(&self, id: &str, ready: Ready) {
        let mut state = self.lock();
        if !self.jobs.open(id) {
            return;
        }
        let details = ready.details.clone();
        let mut record = job_record(id, ready);
        record.details_sha256 = Some(sha256(details.as_bytes()));
        record.expires_at = self.expires_at(record.created_at);
        match self.announce(&mut state, record, None, Some(&details)) {
            Ok(()) => self.jobs.told(id),
            Err(e) => {
                let why = format!("the request can't be stored: {e}");
                self.jobs.close(id, RunResult::NotRun, Some(why), None);
            }
        }
    }

    /// Has the agents woken whose jobs ended before anyone was asked. Each gets
    /// a request that has ended already, which goes the way of all others. One
    /// that can't be stored is tried again on the next `tick`.
    fn tell_unprepared(&self, state: &mut State) {
        for run in self.jobs.untold() {
            // The service may have stopped right after it stored the request. And
            // what the agent withdrew itself, it knows.
            if !state.records.contains_key(&run.id) && run.result != RunResult::Cancelled {
                let mut record = job_record(&run.id, run.ready);
                record.phase = Phase::NotRun;
                record.ended_at = Some(record.created_at);
                record.reason = run.reason;
                if let Err(e) = self.announce(state, record, None, None) {
                    if state.untold.insert(run.id.clone()) {
                        eprintln!("the agent of job run {} isn't woken yet: {e}", run.id);
                    }
                    continue;
                }
            }
            state.untold.remove(&run.id);
            self.jobs.told(&run.id);
        }
    }

    /// Fails when the account may not make another request now.
    fn check_limits(&self, state: &State, uid: u32) -> Result<(), Refusal> {
        let is_open = |r: &&Record| r.phase == Phase::Open && r.uid == uid;
        let open = state.records.values().filter(is_open).count();
        if open >= self.config.max_open_requests {
            return refuse(
                "too_many_open",
                format!("{open} of your requests still wait for an answer; cancel one or wait"),
            );
        }
        self.check_rate(state, uid)
    }

    /// Fails when the account has made too many requests lately. Each one is a
    /// popup for the admins, also if it is withdrawn right away.
    fn check_rate(&self, state: &State, uid: u32) -> Result<(), Refusal> {
        let since = self.window_start();
        let made = state.records.values().filter(|r| r.uid == uid);
        let mut recent: Vec<_> = made.map(|r| r.created_at).filter(|t| *t > since).collect();
        let max = self.config.max_requests_per_window;
        if recent.len() < max {
            return Ok(());
        }
        recent.sort();
        // Once this one is out of the window, there is room again.
        let left = (recent[recent.len() - max] - since).num_seconds() + 1;
        refuse(
            "too_many_requests",
            format!(
                "you made {} requests in the last {} seconds, and {max} are allowed, withdrawn and denied ones included; try again in {left} seconds",
                recent.len(),
                self.config.request_window_seconds
            ),
        )
    }

    fn window_start(&self) -> DateTime<Utc> {
        Utc::now() - TimeDelta::seconds(self.config.request_window_seconds as i64)
    }

    pub fn status(&self, uid: u32, id: &str) -> Result<Status, Refusal> {
        let mut state = self.lock();
        self.expire(&mut state);
        self.own(&state, uid, id).map(status_of)
    }

    /// The status once the request has ended, or as it is after `limit`.
    pub fn wait(&self, uid: u32, id: &str, limit: Duration) -> Result<Status, Refusal> {
        let deadline = Instant::now() + limit;
        let mut state = self.lock();
        loop {
            self.expire(&mut state);
            let status = self.own(&state, uid, id).map(status_of)?;
            let left = deadline.saturating_duration_since(Instant::now());
            if status.ended() || left.is_zero() {
                return Ok(status);
            }
            state = self
                .changed
                .wait_timeout(state, left)
                .expect("state lock")
                .0;
        }
    }

    /// A part of what the command has printed, as Base64. Empty at the end.
    pub fn output(
        &self,
        uid: u32,
        id: &str,
        stream: Stream,
        offset: u64,
    ) -> Result<String, Refusal> {
        self.own(&self.lock(), uid, id)?;
        read_output(&self.store.output_path(id, stream), offset)
    }

    /// Withdraws a request that nobody has answered yet.
    pub fn cancel(&self, uid: u32, id: &str) -> Result<Status, Refusal> {
        if let Some(stopping) = self.jobs.cancel(uid, id) {
            return stopping;
        }
        let mut state = self.lock();
        self.expire(&mut state);
        let record = self.own(&state, uid, id)?;
        if record.phase != Phase::Open {
            return refuse("not_open", not_open(record));
        }
        let mut next = record.clone();
        next.phase = Phase::Cancelled;
        next.ended_at = Some(Utc::now());
        self.commit(&mut state, next)?;
        audit("cancelled", state.records.get(id), json!({}));
        self.close_job(&state, id);
        self.tell_resolved(&mut state, id, "cancelled");
        self.own(&state, uid, id).map(status_of)
    }

    // ---- WorkFort's side -------------------------------------------------

    /// Connects an admin, who gets the open requests first. `None` for anybody
    /// else: they are told nothing.
    pub fn connect(&self, uid: u32) -> Option<(u64, Receiver<String>)> {
        let mut state = self.lock();
        // Looked up under the lock, so that nothing is announced in between.
        let admin = self.admin(uid)?;
        self.expire(&mut state);
        let (lines, receiver) = sync_channel(CLIENT_QUEUE);
        let mut open: Vec<&Record> = state
            .records
            .values()
            .filter(|r| r.phase == Phase::Open && self.config.local_approval)
            .collect();
        open.sort_by_key(|r| r.created_at);
        if let Some(line) = self.device_key_line(&admin) {
            lines.try_send(line).ok()?;
        }
        for line in open.into_iter().filter_map(|r| self.request_line(r)) {
            lines.try_send(line).ok()?;
        }
        state.next_session += 1;
        let id = state.next_session;
        state.sessions.insert(id, Session { uid, lines });
        self.send_finished(&mut state);
        Some((id, receiver))
    }

    pub fn disconnect(&self, session: u64) {
        let mut state = self.lock();
        state.sessions.remove(&session);
        self.send_finished(&mut state);
    }

    /// Tells one client that its message was refused.
    pub fn send_error(&self, session: u64, id: &str, refusal: &Refusal) {
        self.send(session, &error_frame(id, refusal));
    }

    /// Answers one client.
    pub fn send<T: Serialize>(&self, session: u64, frame: &T) {
        if let Some(line) = frame_line(frame) {
            self.send_line(session, line);
        }
    }

    /// Sends a line to one client.
    pub fn send_line(&self, session: u64, line: String) {
        if let Some(s) = self.lock().sessions.get(&session) {
            // A client that doesn't read is dropped at the next announcement.
            let _ = s.lines.try_send(line);
        }
    }

    /// An admin's answer at this machine. Only exactly `approve` approves.
    pub fn answer(self: &Arc<Self>, uid: u32, id: &str, decision: &str) -> Result<(), Refusal> {
        let result = self.try_answer(uid, id, decision);
        if let Err(e) = &result {
            audit(
                "answer_refused",
                None,
                json!({ "uid": uid, "id": id, "decision": decision, "code": e.code }),
            );
        }
        result
    }

    fn try_answer(self: &Arc<Self>, uid: u32, id: &str, decision: &str) -> Result<(), Refusal> {
        let approve = match decision {
            "approve" => true,
            "deny" => false,
            _ => return refuse("invalid_decision", "the decision must be approve or deny"),
        };
        let mut state = self.lock();
        // Looked up now, not when the client connected.
        let Some(admin) = self.admin(uid) else {
            return refuse(
                "not_admin",
                format!("you are not in the group {}", self.config.admin_group),
            );
        };
        if !self.config.local_approval {
            return remote::local_off();
        }
        self.expire(&mut state);
        self.decide(state, id, &admin, approve, None)
    }

    /// Acts on an answer that counts, by `admin` here or with a signature by
    /// the device `key_id`. Still under the lock that it was checked under, so
    /// that the first one wins.
    pub(crate) fn decide(
        self: &Arc<Self>,
        mut state: MutexGuard<'_, State>,
        id: &str,
        admin: &Account,
        approve: bool,
        key_id: Option<String>,
    ) -> Result<(), Refusal> {
        let Some(record) = state.records.get(id) else {
            return refuse("not_found", "there is no such request");
        };
        if record.phase != Phase::Open {
            return refuse("not_open", not_open(record));
        }
        let mut next = record.clone();
        next.answered_by = Some(admin.name.clone());
        next.answered_uid = Some(admin.uid);
        if let Some(remote) = &mut next.remote {
            remote.answered_with = key_id.clone();
        }
        let detail = json!({ "by": admin.name, "device": key_id });
        if !approve {
            next.phase = Phase::Denied;
            next.ended_at = Some(Utc::now());
            next.finished_unacked = next.woken_from_here();
            self.commit(&mut state, next)?;
            audit("denied", state.records.get(id), detail);
            self.close_job(&state, id);
            self.tell_resolved(&mut state, id, "denied");
            self.send_finished(&mut state);
            return Ok(());
        }
        // Used from here on, on disk too, whatever happens next.
        next.phase = Phase::Approved;
        self.commit(&mut state, next)?;
        audit("approved", state.records.get(id), detail);
        self.tell_resolved(&mut state, id, "approved");
        drop(state);

        let service = Arc::clone(self);
        let run_id = id.to_owned();
        let spawned = std::thread::Builder::new()
            .name("command".into())
            .spawn(move || service.run(&run_id));
        if let Err(e) = spawned {
            self.not_run(id, format!("the command can't be started: {e}"));
        }
        Ok(())
    }

    /// WorkFort passed the end of a request on to its agent.
    pub fn acknowledge(&self, uid: u32, id: &str) -> Result<(), Refusal> {
        let mut state = self.lock();
        if !self.is_admin(uid) {
            return refuse("not_admin", "only an admin can confirm this");
        }
        let Some(record) = state.records.get(id) else {
            return refuse("not_found", "there is no such request");
        };
        if !record.phase.ended() {
            return refuse("not_finished", "the request has not finished yet");
        }
        if record.finished_unacked {
            let mut next = record.clone();
            next.finished_unacked = false;
            self.commit(&mut state, next)?;
            state.sent.remove(id);
        }
        Ok(())
    }

    // ---- Running ---------------------------------------------------------

    /// Checks an approved request again and runs it.
    fn run(&self, id: &str) {
        let Some(record) = self.lock().records.get(id).cloned() else {
            return;
        };
        if record.job.is_some() {
            return self.run_job(&record);
        }
        let mut command = match self.recheck(&record) {
            Ok(command) => command,
            Err(why) => return self.not_run(id, why),
        };
        {
            let mut state = self.lock();
            // As it is now: where it stands in Flow may have been noted since.
            let mut next = state.records.get(id).unwrap_or(&record).clone();
            next.phase = Phase::Started;
            if let Err(e) = self.commit(&mut state, next) {
                drop(state);
                return self.not_run(id, e.message);
            }
        }
        let child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                let sudo = self.config.sudo_path.display();
                return self.not_run(id, format!("{sudo} can't be started: {e}"));
            }
        };
        audit("started", Some(&record), json!({ "pid": child.id() }));
        let code = runner::wait(child);
        let mut state = self.lock();
        self.end(&mut state, id, Phase::Completed, |r| match code {
            Ok(code) => r.exit_code = Some(code),
            Err(e) => r.reason = Some(format!("how the command ended is unknown: {e}")),
        });
    }

    /// The same for the run of a job, which the jobs check and run.
    fn run_job(&self, record: &Record) {
        let id = &record.id;
        let (run, target) = match self.jobs.begin(id, record.answered_by.clone()) {
            Ok(begun) => begun,
            Err(why) => return self.not_run(id, why),
        };
        {
            let mut state = self.lock();
            // As it is now: where it stands in Flow may have been noted since.
            let mut next = state.records.get(id).unwrap_or(record).clone();
            next.phase = Phase::Started;
            if let Err(e) = self.commit(&mut state, next) {
                drop(state);
                let why = Some(e.message.clone());
                self.jobs.end(id, RunResult::NotRun, None, why);
                return self.not_run(id, e.message);
            }
        }
        self.jobs.run(&run, &target);
        let end = self.jobs.wait(record.uid, id, Duration::ZERO);
        let mut state = self.lock();
        let phase = match &end {
            Ok(s) if s.state == RunResult::NotRun.as_str() => Phase::NotRun,
            _ => Phase::Completed,
        };
        self.end(&mut state, id, phase, |r| match end {
            Ok(status) => (r.exit_code, r.reason) = (status.exit_code, status.reason),
            Err(e) => r.reason = Some(e.message),
        });
    }

    /// Ends the run of a job whose request has ended without it.
    fn close_job(&self, state: &State, id: &str) {
        let Some(record) = state.records.get(id).filter(|r| r.job.is_some()) else {
            return;
        };
        let result = match record.phase {
            Phase::Denied => RunResult::Denied,
            Phase::Expired => RunResult::Expired,
            Phase::Cancelled => RunResult::Cancelled,
            Phase::NotRun => RunResult::NotRun,
            _ => return,
        };
        let by = record.answered_by.clone();
        self.jobs.close(id, result, record.reason.clone(), by);
    }

    /// The command, if the account, the program, the folder and the script are
    /// still what the admin approved.
    fn recheck(&self, record: &Record) -> Result<std::process::Command, String> {
        let account = self.may_ask(record.uid).map_err(|e| e.message)?;
        if account.name != record.requester {
            return Err("your account changed after the request was made".into());
        }
        record.target.check_unchanged(self.trusted_uid)?;
        self.store.script(record)?;
        runner::command(&runner::Launch {
            sudo: &self.config.sudo_path,
            user: "root",
            target: &record.target,
            args: &record.argv[1..],
            output: Some(&|stream| self.store.output_path(&record.id, stream)),
            process: None,
        })
    }

    fn not_run(&self, id: &str, why: String) {
        let mut state = self.lock();
        self.end(&mut state, id, Phase::NotRun, |r| r.reason = Some(why));
    }

    // ---- Changes ---------------------------------------------------------

    /// Stores a change first and applies it only then.
    pub(crate) fn commit(&self, state: &mut State, record: Record) -> Result<(), Refusal> {
        if let Err(e) = self.store.save(&record) {
            eprintln!("can't store request {}: {e}", record.id);
            return refuse("internal", format!("the change can't be stored: {e}"));
        }
        state.records.insert(record.id.clone(), record);
        self.remote_changed();
        self.changed.notify_all();
        Ok(())
    }

    /// Ends a request. This happened, so it counts even if it can't be stored;
    /// after a restart the stored phase still keeps the command from running.
    pub(crate) fn end(
        &self,
        state: &mut State,
        id: &str,
        phase: Phase,
        change: impl FnOnce(&mut Record),
    ) {
        let Some(record) = state.records.get_mut(id) else {
            return;
        };
        change(record);
        record.phase = phase;
        record.ended_at = Some(Utc::now());
        record.finished_unacked = record.woken_from_here();
        if let Err(e) = self.store.save(record) {
            eprintln!("can't store request {id}: {e}");
        }
        audit(
            "ended",
            Some(record),
            json!({ "result": phase, "exit_code": record.exit_code, "reason": record.reason }),
        );
        self.remote_changed();
        self.close_job(state, id);
        self.changed.notify_all();
        if phase == Phase::Expired {
            self.tell_resolved(state, id, "expired");
        }
        self.send_finished(state);
    }

    pub(crate) fn expire(&self, state: &mut State) {
        let now = Utc::now();
        let due: Vec<String> = state
            .records
            .values()
            .filter(|r| r.phase == Phase::Open && r.expires_at.is_some_and(|t| t <= now))
            .map(|r| r.id.clone())
            .collect();
        for id in due {
            self.end(state, &id, Phase::Expired, |_| {});
        }
    }

    /// Work that is due with time. Call it about once a second.
    pub fn tick(&self) {
        let mut state = self.lock();
        self.expire(&mut state);
        self.tell_unprepared(&mut state);
        self.send_finished(&mut state);
    }

    /// Forgets the account's oldest ended requests. Approved ones are counted
    /// apart, so that withdrawn requests can't push out the record of what ran.
    /// Those that `check_rate` still counts stay.
    fn prune(&self, state: &mut State, uid: u32) {
        let since = self.window_start();
        for approved in [true, false] {
            let mut ended: Vec<_> = state
                .records
                .values()
                .filter(|r| r.uid == uid && r.phase.ended() && !r.finished_unacked)
                .filter(|r| r.remote.as_ref().is_none_or(|r| r.closed))
                .filter(|r| r.was_approved() == approved)
                .map(|r| (r.ended_at, r.created_at, r.id.clone()))
                .collect();
            ended.sort();
            let excess = ended.len().saturating_sub(KEPT_PER_ACCOUNT);
            for (_, created_at, id) in ended.into_iter().take(excess) {
                if created_at > since {
                    continue;
                }
                match self.store.remove(&id) {
                    Ok(()) => drop(state.records.remove(&id)),
                    Err(e) => eprintln!("can't remove request {id}: {e}"),
                }
            }
        }
    }

    // ---- Messages to WorkFort --------------------------------------------

    /// The request with the service's own copies of the script and the preview.
    fn request_frame(&self, record: &Record) -> Result<SudoApprovalRequestFrame, String> {
        let script = self.store.script(record)?;
        let details = self.store.details(record)?;
        Ok(request_frame(&self.host, record, script, details))
    }

    fn request_line(&self, record: &Record) -> Option<String> {
        let frame = self
            .request_frame(record)
            .map_err(|e| eprintln!("not showing request {}: {e}", record.id))
            .ok()?;
        frame_line(&frame)
    }

    pub(crate) fn tell_resolved(&self, state: &mut State, id: &str, outcome: &str) {
        let line = frame_line(&SudoApprovalResolvedFrame {
            r#type: "resolved".into(),
            id: id.to_owned(),
            outcome: outcome.to_owned(),
            resolved_by: state
                .records
                .get(id)
                .and_then(|r| r.answered_by.clone())
                .unwrap_or_default(),
        });
        if let Some(line) = line {
            self.tell_admins(state, &line);
        }
    }

    /// Sends a line to everyone connected who is still an admin, and drops
    /// those who aren't or who don't read.
    fn tell_admins(&self, state: &mut State, line: &str) {
        state
            .sessions
            .retain(|_, s| self.is_admin(s.uid) && s.lines.try_send(line.to_owned()).is_ok());
    }

    /// Sends each unconfirmed `finished` that is due to one admin: the one who
    /// answered, if connected. After three tries without an answer the others
    /// get their turn.
    fn send_finished(&self, state: &mut State) {
        let State {
            records,
            sessions,
            sent,
            ..
        } = state;
        for record in records.values().filter(|r| r.finished_unacked) {
            let last = sent.get(&record.id);
            if last.is_some_and(|l| {
                sessions.contains_key(&l.session) && l.at.elapsed() < self.repeat_finished
            }) {
                continue;
            }
            let times = last.map_or(0, |l| l.times);
            sessions.retain(|_, s| self.is_admin(s.uid));
            let mut to: Vec<u64> = sessions.keys().copied().collect();
            to.sort_by_key(|id| (Some(sessions[id].uid) != record.answered_uid, *id));
            if to.is_empty() {
                return;
            }
            let session = to[times.saturating_sub(2) % to.len()];
            let Some(line) = finished_line(record) else {
                continue;
            };
            if sessions[&session].lines.try_send(line).is_err() {
                sessions.remove(&session);
            }
            sent.insert(
                record.id.clone(),
                Sent {
                    at: Instant::now(),
                    session,
                    times: times + 1,
                },
            );
        }
    }
}

/// The request of a job's run, which has the same ID.
fn job_record(id: &str, ready: Ready) -> Record {
    Record {
        id: id.to_owned(),
        uid: ready.uid,
        requester: ready.account,
        target: ready.target,
        argv: ready.argv,
        script_sha256: None,
        job: Some(JobRequest {
            name: ready.job,
            inputs: ready.inputs,
        }),
        details_sha256: None,
        notify_agent_id: ready.notify_agent_id,
        warnings: ready.warnings,
        // Always Review: the command alone doesn't say what it will do.
        inline_approve: false,
        // The job itself is busy, so there is no identical one.
        fingerprint: id.to_owned(),
        created_at: Utc::now(),
        expires_at: None,
        phase: Phase::Open,
        answered_by: None,
        answered_uid: None,
        ended_at: None,
        exit_code: None,
        reason: None,
        finished_unacked: false,
        remote: None,
    }
}

fn request_frame(
    host: &str,
    record: &Record,
    script: Option<String>,
    details: Option<String>,
) -> SudoApprovalRequestFrame {
    SudoApprovalRequestFrame {
        r#type: "request".into(),
        id: record.id.clone(),
        host: host.to_owned(),
        requester: record.requester.clone(),
        cwd: record.target.cwd.to_string_lossy().into_owned(),
        executable: record.target.executable.to_string_lossy().into_owned(),
        argv: record.argv.clone(),
        script,
        warnings: record.warnings.clone(),
        inline_approve: record.inline_approve,
        expires_at: record.expires_at.map(timestamp),
        created_at: Some(timestamp(record.created_at)),
        notify_agent_id: record.notify_agent_id.clone(),
        details,
    }
}

fn finished_line(record: &Record) -> Option<String> {
    let result = match record.phase {
        Phase::Completed => "completed",
        Phase::Denied => "denied",
        Phase::Expired => "expired",
        Phase::NotRun => "not_run",
        _ => return None,
    };
    frame_line(&SudoApprovalFinishedFrame {
        r#type: "finished".into(),
        id: record.id.clone(),
        notify_agent_id: record.notify_agent_id.clone()?,
        result: result.into(),
        exit_code: record.exit_code,
    })
}

pub fn error_frame(id: &str, refusal: &Refusal) -> SudoApprovalErrorFrame {
    SudoApprovalErrorFrame {
        r#type: "error".into(),
        id: id.to_owned(),
        code: refusal.code.into(),
        message: refusal.message.clone(),
    }
}

pub(crate) fn timestamp(at: chrono::DateTime<Utc>) -> Timestamp {
    at.into()
}

fn not_open(record: &Record) -> String {
    let what = match record.phase {
        Phase::Denied => "denied",
        Phase::Expired => "expired",
        Phase::Cancelled => "withdrawn",
        Phase::NotRun if record.answered_by.is_none() => "closed without an answer that counts",
        _ => "approved",
    };
    match &record.answered_by {
        Some(name) => format!("the request was already {what} by {name}"),
        None => format!("the request was already {what}"),
    }
}

fn status_of(record: &Record) -> Status {
    let state = match record.phase {
        Phase::Open => "open",
        Phase::Approved | Phase::Started => "running",
        Phase::Completed => "completed",
        Phase::Denied => "denied",
        Phase::Expired => "expired",
        Phase::Cancelled => "cancelled",
        Phase::NotRun => "not_run",
    };
    Status {
        id: record.id.clone(),
        state: state.into(),
        exit_code: record.exit_code,
        reason: record.reason.clone(),
        answered_by: record.answered_by.clone(),
    }
}
