// SPDX-License-Identifier: Apache-2.0
//! Answers signed by an approver's device: signing them for the admins of this
//! desktop, and checking those that come to this machine through Flow.
//!
//! Flow is not trusted. It can hold an answer back or make the approver answer
//! again, but nothing it says approves or denies anything: only a signature by a
//! device on this machine's list does, over a statement that names this machine
//! and exactly this request.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use workfort_proto::workfort::flow::v1::ApprovalSignature;

use crate::accounts::Account;
use crate::files::sha256;
use crate::keys::{verify, ALGORITHM};
use crate::protocol::{
    from_wire_json, to_wire_json, RemoteApprovalRequest, RemoteApprovalStatement,
    RemoteJobDisableStatement, SudoApprovalDeviceKeyFrame, SudoApprovalRequestFrame,
    SudoApprovalSignJobOffFrame, SudoApprovalSignedFrame,
};
use crate::service::{audit, frame_line, refuse, Refusal, Service, State};
use crate::store::{Phase, Record, Remote};

/// The version of the request and the statement.
const VERSION: i32 = 1;
/// Keeps a signature that was made for something else from approving anything.
const PURPOSE: &str = "workfort-remote-approval";
/// The same for switching a job off. There is none for switching one on.
const JOB_OFF_PURPOSE: &str = "workfort-remote-job-disable";
/// After this many answers that don't count, the request ends.
pub const MAX_INVALID: u32 = 3;

/// An answer as Flow passes it on.
#[derive(Debug, Clone, Default)]
pub struct Answer {
    /// Flow's ID for it.
    pub id: String,
    /// What Flow took it for: "approved" or "rejected".
    pub decision: String,
    pub signature: Option<ApprovalSignature>,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// The request is decided.
    Counted,
    /// Logged and ignored, with the reason for the approver.
    Invalid(String),
    /// Something else ended the request first.
    NotOpen,
}

/// The bytes that approvers elsewhere see and sign for. Written once.
pub fn request_bytes(machine_id: &str, r: SudoApprovalRequestFrame) -> Result<Vec<u8>, String> {
    to_wire_json(&RemoteApprovalRequest {
        version: VERSION,
        machine_id: machine_id.to_owned(),
        id: r.id,
        host: r.host,
        requester: r.requester,
        cwd: r.cwd,
        executable: r.executable,
        argv: r.argv,
        script: r.script,
        warnings: r.warnings,
        inline_approve: r.inline_approve,
        expires_at: r.expires_at,
        created_at: r.created_at,
        notify_agent_id: r.notify_agent_id,
        details: r.details,
    })
    .map(String::into_bytes)
    .map_err(|e| e.to_string())
}

fn is_decision(decision: &str) -> bool {
    matches!(decision, "approve" | "deny")
}

/// Why a statement with a valid signature is not an answer to this request.
/// `None`: it is one.
fn mismatch(
    s: &RemoteApprovalStatement,
    machine_id: &str,
    record: &Record,
    remote: &Remote,
) -> Option<&'static str> {
    if s.version != VERSION || s.purpose != PURPOSE {
        Some("what was signed is not an answer to a request")
    } else if s.machine_id != machine_id {
        Some("the answer is for another machine")
    } else if s.request_id != record.id {
        Some("the answer is for another request")
    } else if s.request_sha256 != remote.request_sha256 {
        Some("the request that was signed differs from the one made here")
    } else if !is_decision(&s.decision) {
        Some("the answer is neither approve nor deny")
    } else {
        None
    }
}

impl Service {
    // ---- Signing for the admins of this desktop --------------------------

    /// The `device_key` message for a connected admin: their own key only.
    pub(crate) fn device_key_line(&self, admin: &Account) -> Option<String> {
        let key = self
            .keys
            .of(admin)
            .map_err(|e| eprintln!("no signing key for {}: {e}", admin.name))
            .ok()?;
        frame_line(&SudoApprovalDeviceKeyFrame {
            r#type: "device_key".into(),
            key_id: key.key_id,
            algorithm: ALGORITHM.into(),
            public_key: key.public_key,
        })
    }

    /// Signs an admin's decision on another machine's request, with that
    /// admin's key. The statement is made here from the request, so nothing
    /// else can be signed. A refusal comes with the request's ID, if it has one.
    pub fn sign(
        &self,
        uid: u32,
        request: &[u8],
        decision: &str,
    ) -> Result<SudoApprovalSignedFrame, (String, Refusal)> {
        let refusal = |id: &str, code, message: &str| {
            audit(
                "sign_refused",
                None,
                json!({ "uid": uid, "id": id, "decision": decision, "code": code }),
            );
            let message = message.to_owned();
            (id.to_owned(), Refusal { code, message })
        };
        let parsed = std::str::from_utf8(request)
            .ok()
            .and_then(|text| from_wire_json::<RemoteApprovalRequest>(text).ok())
            .filter(|r| !r.id.is_empty());
        let id = parsed.as_ref().map_or("", |r| &r.id);
        // Looked up now, not when the client connected.
        let Some(admin) = self.admin(uid) else {
            let group = &self.config.admin_group;
            let message = format!("you are not in the group {group}");
            return Err(refusal(id, "not_admin", &message));
        };
        let Some(r) = &parsed else {
            return Err(refusal("", "invalid", "the request can't be read"));
        };
        if r.version != VERSION {
            let message = "the request has a version that this machine doesn't know";
            return Err(refusal(id, "unsupported_version", message));
        }
        if r.machine_id.is_empty() {
            return Err(refusal(id, "invalid", "the request names no machine"));
        }
        if !is_decision(decision) {
            let message = "the decision must be approve or deny";
            return Err(refusal(id, "invalid_decision", message));
        }
        let internal = |e: String| refusal(id, "internal", &e);
        let statement = to_wire_json(&RemoteApprovalStatement {
            version: VERSION,
            purpose: PURPOSE.into(),
            machine_id: r.machine_id.clone(),
            request_id: r.id.clone(),
            request_sha256: sha256(request),
            decision: decision.to_owned(),
        })
        .map_err(|e| internal(e.to_string()))?
        .into_bytes();
        let key = self.keys.of(&admin).map_err(internal)?;
        let signature = key.sign(&statement).map_err(internal)?;
        audit(
            "signed",
            None,
            json!({
                "by": admin.name, "uid": uid, "key_id": key.key_id, "machine_id": r.machine_id,
                "request_id": r.id, "request_sha256": sha256(request), "decision": decision,
            }),
        );
        Ok(SudoApprovalSignedFrame {
            r#type: "signed".into(),
            id: r.id.clone(),
            statement,
            signature,
            key_id: key.key_id,
            algorithm: ALGORITHM.into(),
        })
    }

    /// Signs that an admin switches off a job of another machine, with that
    /// admin's key. The answer to it has the job's nonce as its ID.
    pub fn sign_job_off(
        &self,
        uid: u32,
        job: &SudoApprovalSignJobOffFrame,
    ) -> Result<SudoApprovalSignedFrame, Refusal> {
        let refusal = |code, message: &str| {
            audit(
                "sign_job_off_refused",
                None,
                json!({
                    "uid": uid, "machine_id": job.machine_id, "job": job.job_name, "code": code,
                }),
            );
            let message = message.to_owned();
            Refusal { code, message }
        };
        // Looked up now, not when the client connected.
        let Some(admin) = self.admin(uid) else {
            let group = &self.config.admin_group;
            let message = format!("you are not in the group {group}");
            return Err(refusal("not_admin", &message));
        };
        if [&job.machine_id, &job.job_name, &job.nonce]
            .iter()
            .any(|s| s.is_empty())
        {
            let message = "the machine, the job or its current value is missing";
            return Err(refusal("invalid", message));
        }
        let internal = |e: String| refusal("internal", &e);
        let statement = to_wire_json(&RemoteJobDisableStatement {
            version: VERSION,
            purpose: JOB_OFF_PURPOSE.into(),
            machine_id: job.machine_id.clone(),
            job_name: job.job_name.clone(),
            nonce: job.nonce.clone(),
        })
        .map_err(|e| internal(e.to_string()))?
        .into_bytes();
        let key = self.keys.of(&admin).map_err(internal)?;
        let signature = key.sign(&statement).map_err(internal)?;
        audit(
            "signed_job_off",
            None,
            json!({
                "by": admin.name, "uid": uid, "key_id": key.key_id,
                "machine_id": job.machine_id, "job": job.job_name,
            }),
        );
        Ok(SudoApprovalSignedFrame {
            r#type: "signed".into(),
            id: job.nonce.clone(),
            statement,
            signature,
            key_id: key.key_id,
            algorithm: ALGORITHM.into(),
        })
    }

    // ---- Answers through Flow --------------------------------------------

    /// Takes an answer from Flow. An error means that it can't be checked at the
    /// moment; it then counts neither as valid nor as invalid.
    pub fn remote_answer(self: &Arc<Self>, id: &str, answer: &Answer) -> Result<Verdict, String> {
        let mut state = self.lock();
        self.expire(&mut state);
        let Some(record) = state.records.get(id).filter(|r| r.phase == Phase::Open) else {
            return Ok(Verdict::NotOpen);
        };
        let Some(remote) = &record.remote else {
            return Ok(Verdict::NotOpen);
        };
        // Judged before the service stopped: not counted twice.
        let judged = |l: &&(String, String)| l.0 == answer.id && !answer.id.is_empty();
        if let Some((_, why)) = remote.last_invalid.as_ref().filter(judged) {
            return Ok(Verdict::Invalid(why.clone()));
        }
        match self.check_answer(record, remote, answer)? {
            Ok((admin, key_id, approve)) => {
                self.decide(state, id, &admin, approve, Some(key_id))
                    .map_err(|e| e.message)?;
                Ok(Verdict::Counted)
            }
            Err(why) => {
                self.invalid_answer(&mut state, id, answer, &why)?;
                Ok(Verdict::Invalid(why))
            }
        }
    }

    /// Who answered what with which device, or why the answer doesn't count.
    /// The outer error means that this can't be told now.
    #[allow(clippy::type_complexity)]
    fn check_answer(
        &self,
        record: &Record,
        remote: &Remote,
        answer: &Answer,
    ) -> Result<Result<(Account, String, bool), String>, String> {
        let invalid = |why: &str| Ok(Err(why.to_owned()));
        let Some(machine) = self.config.remote.as_ref().map(|r| &r.machine_id) else {
            return Err("remote approval is off".into());
        };
        let Some(signed) = &answer.signature else {
            return invalid("the answer has no signature");
        };
        // 1. and 2. Signed by a device on the list, of an admin.
        let (admin, key_id) = match self.signer(signed)? {
            Ok(signer) => signer,
            Err(why) => return invalid(why),
        };
        // 3. It is about this request.
        let Some(statement) = std::str::from_utf8(&signed.statement)
            .ok()
            .and_then(|text| from_wire_json::<RemoteApprovalStatement>(text).ok())
        else {
            return invalid("what was signed can't be read");
        };
        if let Some(why) = mismatch(&statement, machine, record, remote) {
            return invalid(why);
        }
        let approve = statement.decision == "approve";
        if answer.decision != if approve { "approved" } else { "rejected" } {
            return invalid("the signed decision differs from the one given in Flow");
        }
        // 4. The checks of a local approval follow: used once, on disk, before
        // anything runs, and everything is still as it was (`Service::run`).
        Ok(Ok((admin, key_id, approve)))
    }

    /// Whose device made a valid signature, and its key ID, or why it doesn't
    /// count. What was signed still has to be checked. The outer error means that
    /// this can't be told now.
    #[allow(clippy::type_complexity)]
    fn signer(
        &self,
        signed: &ApprovalSignature,
    ) -> Result<Result<(Account, String), &'static str>, String> {
        let no = |why| Ok(Err(why));
        // 1. The device is on the list, for someone who is an admin right now.
        let Some(device) = self.devices.find(&signed.key_id)? else {
            return no("the device is not on this machine's list");
        };
        let key = device.key()?;
        let groups = match self.accounts.by_name(&device.user)? {
            Some(account) => Some((self.accounts.groups(&account)?, account)),
            None => None,
        };
        let Some((_, admin)) = groups.filter(|(g, _)| g.contains(&self.config.admin_group)) else {
            return no("the device's owner is not an admin of this machine");
        };
        // 2. The signature is valid for the algorithm stored with the key.
        if signed.algorithm != device.algorithm
            || !verify(
                &device.algorithm,
                &key,
                &signed.statement,
                &signed.signature,
            )
        {
            return no("the signature is not valid");
        }
        Ok(Ok((admin, device.key_id)))
    }

    /// Switches the job `name` off, if `signed` says so for this machine and the
    /// job's current nonce. The inner error is why it doesn't count; the outer one
    /// means that this can't be told now.
    pub(crate) fn remote_job_off(
        &self,
        name: &str,
        signed: Option<&ApprovalSignature>,
    ) -> Result<Result<(), &'static str>, String> {
        let result = self.check_job_off(name, signed)?;
        let key_id = signed.map(|s| &s.key_id);
        match &result {
            Ok(by) => audit(
                "remote_job_off",
                None,
                json!({ "job": name, "by": by, "key_id": key_id }),
            ),
            Err(why) => audit(
                "remote_job_off_refused",
                None,
                json!({ "job": name, "why": why, "key_id": key_id }),
            ),
        }
        Ok(result.map(drop))
    }

    fn check_job_off(
        &self,
        name: &str,
        signed: Option<&ApprovalSignature>,
    ) -> Result<Result<String, &'static str>, String> {
        let Some(machine) = self.config.remote.as_ref().map(|r| &r.machine_id) else {
            return Err("remote approval is off".into());
        };
        let Some(signed) = signed else {
            return Ok(Err("it has no readable signature"));
        };
        let admin = match self.signer(signed)? {
            Ok((admin, _)) => admin,
            Err(why) => return Ok(Err(why)),
        };
        let Some(s) = std::str::from_utf8(&signed.statement)
            .ok()
            .and_then(|text| from_wire_json::<RemoteJobDisableStatement>(text).ok())
        else {
            return Ok(Err("what was signed can't be read"));
        };
        if s.version != VERSION || s.purpose != JOB_OFF_PURPOSE {
            return Ok(Err("what was signed doesn't switch a job off"));
        }
        if &s.machine_id != machine {
            return Ok(Err("it is for another machine"));
        }
        if s.job_name != name {
            return Ok(Err("it is for another job"));
        }
        // Compares the nonce and replaces it in one step.
        let switched = self.jobs.switch_off(name, &s.nonce)?;
        Ok(switched.map(|()| admin.name))
    }

    /// Logs and counts an answer that doesn't count. The request stays open
    /// until there were `MAX_INVALID` of them.
    fn invalid_answer(
        &self,
        state: &mut State,
        id: &str,
        answer: &Answer,
        why: &str,
    ) -> Result<(), String> {
        let Some(mut next) = state.records.get(id).cloned() else {
            return Ok(());
        };
        let Some(remote) = &mut next.remote else {
            return Ok(());
        };
        remote.invalid_answers += 1;
        remote.last_invalid = Some((answer.id.clone(), why.to_owned()));
        let times = remote.invalid_answers;
        self.commit(state, next).map_err(|e| e.message)?;
        audit(
            "remote_answer_refused",
            state.records.get(id),
            json!({
                "why": why, "times": times, "answer": answer.id, "decision": answer.decision,
                "key_id": answer.signature.as_ref().map(|s| &s.key_id),
            }),
        );
        if times >= MAX_INVALID {
            self.end(state, id, Phase::NotRun, |r| {
                r.reason = Some(format!(
                    "{times} answers were not valid; the last one: {why}"
                ));
            });
            self.tell_resolved(state, id, "not_run");
        }
        Ok(())
    }

    // ---- What the exchange with Flow needs (`sync.rs`) -------------------

    /// Gives a request what approvers elsewhere sign for.
    pub(crate) fn remote_part(
        &self,
        request: SudoApprovalRequestFrame,
    ) -> Result<Option<(Vec<u8>, Remote)>, String> {
        let Some(config) = &self.config.remote else {
            return Ok(None);
        };
        let bytes = request_bytes(&config.machine_id, request)?;
        let remote = Remote {
            request_sha256: sha256(&bytes),
            ..Remote::default()
        };
        Ok(Some((bytes, remote)))
    }

    /// The requests that Flow must still hear about.
    pub(crate) fn remote_records(&self) -> Vec<Record> {
        let state = self.lock();
        let unfinished = |r: &&Record| r.remote.as_ref().is_some_and(|r| !r.closed);
        let mut records: Vec<Record> = state.records.values().filter(unfinished).cloned().collect();
        records.sort_by_key(|r| r.created_at);
        records
    }

    pub(crate) fn remote_bytes(&self, record: &Record) -> Result<Vec<u8>, String> {
        self.store.remote(record)
    }

    /// Notes where a request stands in Flow.
    pub(crate) fn update_remote(
        &self,
        id: &str,
        change: impl FnOnce(&mut Remote),
    ) -> Result<(), String> {
        let mut state = self.lock();
        let Some(mut next) = state.records.get(id).cloned() else {
            return Ok(());
        };
        if let Some(remote) = &mut next.remote {
            change(remote);
        }
        self.store.save(&next).map_err(|e| e.to_string())?;
        state.records.insert(id.to_owned(), next);
        Ok(())
    }

    /// Someone else ended the item of an open request in Flow. That answers
    /// nothing, so the request is filed again, but not without end.
    pub(crate) fn item_lost(&self, id: &str, item: &str) -> Result<(), String> {
        self.update_remote(id, |r| r.item = None)?;
        let mut state = self.lock();
        if state
            .records
            .get(id)
            .is_some_and(|r| r.phase == Phase::Open)
        {
            let answer = Answer {
                id: format!("item {item}"),
                ..Answer::default()
            };
            self.invalid_answer(&mut state, id, &answer, "its item was closed in Flow")?;
        }
        Ok(())
    }

    /// Something changed for Flow, or may have changed in it. Can be called with
    /// any lock held.
    pub fn remote_changed(&self) {
        let (flag, told) = &self.remote_changed;
        *flag.lock().expect("remote change lock") = true;
        told.notify_all();
    }

    /// Has the jobs tell of their changes too.
    pub fn follow_jobs(self: &Arc<Self>) {
        let service = Arc::clone(self);
        self.jobs.on_change(move || service.remote_changed());
    }

    /// Waits until something changed for Flow or in it, for `limit` at most.
    pub fn wait_remote_change(&self, limit: Duration) {
        let (flag, told) = &self.remote_changed;
        let flag = flag.lock().expect("remote change lock");
        let mut flag = told
            .wait_timeout_while(flag, limit, |changed| !*changed)
            .expect("remote change lock")
            .0;
        *flag = false;
    }
}

/// Local approval is off: for an admin who tries anyway.
pub(crate) fn local_off<T>() -> Result<T, Refusal> {
    refuse(
        "local_approval_off",
        "this machine takes only answers signed by an approver's device",
    )
}
