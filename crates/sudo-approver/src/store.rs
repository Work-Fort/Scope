// SPDX-License-Identifier: Apache-2.0
//! Requests on disk, in root-owned files, so that they survive a restart.
//!
//! `<state_dir>/requests/<id>/` holds `request.json`, for a script the copy
//! that is shown and run (`script`), for a job what its preparation printed
//! (`details`), the request as approvers elsewhere get it (`request-remote`),
//! and what the command printed (`stdout` and `stderr`).

use std::collections::BTreeMap;
use std::fs::DirBuilder;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::command::Target;
use crate::files::{only_changeable_by, sha256, write_atomic};
use crate::protocol::Stream;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Waiting for an answer.
    Open,
    /// Used: approved, being checked. The command hasn't started.
    Approved,
    /// The command may have started.
    Started,
    Completed,
    Denied,
    Expired,
    Cancelled,
    NotRun,
}

impl Phase {
    pub fn ended(self) -> bool {
        !matches!(self, Phase::Open | Phase::Approved | Phase::Started)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    pub id: String,
    pub uid: u32,
    pub requester: String,
    pub target: Target,
    pub argv: Vec<String>,
    pub script_sha256: Option<String>,
    pub notify_agent_id: Option<String>,
    pub warnings: Vec<String>,
    pub inline_approve: bool,
    /// The run of a job that asks every time. It has the request's ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job: Option<JobRequest>,
    /// Of what the job's preparation printed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details_sha256: Option<String>,
    /// Equal for identical requests.
    pub fingerprint: String,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub phase: Phase,
    pub answered_by: Option<String>,
    pub answered_uid: Option<u32>,
    pub ended_at: Option<DateTime<Utc>>,
    pub exit_code: Option<i32>,
    pub reason: Option<String>,
    /// WorkFort hasn't confirmed yet that it passed the end on to the agent.
    pub finished_unacked: bool,
    /// Where it stands in Flow. Absent when this machine doesn't use Flow, or
    /// didn't when the request was made.
    #[serde(default)]
    pub remote: Option<Remote>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Remote {
    /// Of the exact bytes that approvers see and sign for (`request-remote`).
    pub request_sha256: String,
    /// The Flow item.
    pub item: Option<String>,
    /// How many answers didn't count.
    pub invalid_answers: u32,
    /// The last one of these: its ID in Flow, and why.
    pub last_invalid: Option<(String, String)>,
    /// The device whose signed answer counted. Absent when nobody answered, or
    /// an admin did at this machine.
    pub answered_with: Option<String>,
    /// The Flow item has ended too, or none is needed.
    pub closed: bool,
}

impl Record {
    /// Whether an admin approved it, also when it didn't run after all.
    pub fn was_approved(&self) -> bool {
        use Phase::*;
        self.answered_uid.is_some() && matches!(self.phase, Approved | Started | Completed | NotRun)
    }

    pub fn answered_remotely(&self) -> bool {
        (self.remote.as_ref()).is_some_and(|r| r.answered_with.is_some())
    }

    /// Whether `finished` tells the agent. Exactly one side wakes it: Flow does
    /// for a request that is filed there, unless an admin answered it here.
    pub fn woken_from_here(&self) -> bool {
        let answered_here = self.answered_uid.is_some() && !self.answered_remotely();
        self.notify_agent_id.is_some() && (self.remote.is_none() || answered_here)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobRequest {
    pub name: String,
    pub inputs: BTreeMap<String, String>,
}

pub struct Store {
    requests: PathBuf,
}

impl Store {
    /// Opens the store and reads every request in it. One that can't be read is
    /// left out, which means that it never runs. Half a request is removed, so
    /// that its ID is free again.
    pub fn open(state_dir: &Path, trusted_uid: u32) -> Result<(Self, Vec<Record>), String> {
        let at = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
        let requests = state_dir.join("requests");
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&requests)
            .map_err(|e| at(&requests, e))?;
        // Scripts run from here, by this path.
        let requests = requests.canonicalize().map_err(|e| at(&requests, e))?;
        only_changeable_by(&requests, trusted_uid)?;
        if requests.to_str().is_none() {
            return Err("state_dir is not valid UTF-8".into());
        }
        let store = Self { requests };
        let mut records = Vec::new();
        for entry in std::fs::read_dir(&store.requests).map_err(|e| at(&store.requests, e))? {
            let entry = entry.map_err(|e| at(&store.requests, e))?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if is_half_a_request(&entry) {
                match std::fs::remove_dir_all(entry.path()) {
                    Ok(()) => eprintln!("removed request {id:?}, which was never fully stored"),
                    Err(e) => eprintln!("can't remove half of request {id:?}: {e}"),
                }
                continue;
            }
            match store.read(&id) {
                Ok(record) => records.push(record),
                Err(e) => eprintln!("skipping request {id:?}: {e}"),
            }
        }
        Ok((store, records))
    }

    fn read(&self, id: &str) -> Result<Record, String> {
        let text = std::fs::read(self.dir(id).join("request.json")).map_err(|e| e.to_string())?;
        let record: Record = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
        if record.id != id {
            return Err("it has another request's ID".into());
        }
        Ok(record)
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.requests.join(id)
    }

    pub fn script_path(&self, id: &str) -> PathBuf {
        self.dir(id).join("script")
    }

    fn details_path(&self, id: &str) -> PathBuf {
        self.dir(id).join("details")
    }

    pub fn output_path(&self, id: &str, stream: Stream) -> PathBuf {
        self.dir(id).join(stream.file_name())
    }

    /// Stores a new request; `request.json` comes last, so half a request is
    /// none.
    pub fn create(
        &self,
        record: &Record,
        script: Option<&str>,
        details: Option<&str>,
        remote: Option<&[u8]>,
    ) -> std::io::Result<()> {
        let dir = self.dir(&record.id);
        DirBuilder::new().mode(0o700).create(&dir)?;
        let write = |path: PathBuf, text: Option<&str>| {
            text.map_or(Ok(()), |t| write_atomic(&path, t.as_bytes(), 0o400))
        };
        let written = write(self.script_path(&record.id), script)
            .and_then(|()| write(self.details_path(&record.id), details))
            .and_then(|()| remote.map_or(Ok(()), |bytes| self.save_remote(&record.id, bytes)))
            .and_then(|()| self.save(record))
            .and_then(|()| std::fs::File::open(&self.requests)?.sync_all());
        if written.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        written
    }

    pub fn save(&self, record: &Record) -> std::io::Result<()> {
        let json = serde_json::to_vec_pretty(record)?;
        write_atomic(&self.dir(&record.id).join("request.json"), &json, 0o600)
    }

    pub fn remove(&self, id: &str) -> std::io::Result<()> {
        std::fs::remove_dir_all(self.dir(id))
    }

    /// Stores the bytes that approvers elsewhere see and sign for.
    pub fn save_remote(&self, id: &str, request: &[u8]) -> std::io::Result<()> {
        write_atomic(&self.dir(id).join("request-remote"), request, 0o400)
    }

    /// Those bytes, if they are still what was stored.
    pub fn remote(&self, record: &Record) -> Result<Vec<u8>, String> {
        let bytes = std::fs::read(self.dir(&record.id).join("request-remote"))
            .map_err(|e| format!("the request for Flow can't be read: {e}"))?;
        let expected = record.remote.as_ref().map(|r| &r.request_sha256);
        if Some(&sha256(&bytes)) != expected {
            return Err("the request for Flow changed after it was made".into());
        }
        Ok(bytes)
    }

    /// The service's copy of the script, if it is still what was submitted.
    pub fn script(&self, record: &Record) -> Result<Option<String>, String> {
        let path = self.script_path(&record.id);
        unchanged(&path, "the copy of the script", &record.script_sha256)
    }

    /// What the preparation printed, if it is still that.
    pub fn details(&self, record: &Record) -> Result<Option<String>, String> {
        let path = self.details_path(&record.id);
        unchanged(&path, "the preview", &record.details_sha256)
    }
}

/// Whether this is a folder without a `request.json`: the service stopped while
/// it stored or removed the request. Any doubt means no.
fn is_half_a_request(entry: &std::fs::DirEntry) -> bool {
    let file = std::fs::symlink_metadata(entry.path().join("request.json"));
    entry.file_type().is_ok_and(|t| t.is_dir())
        && file.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

/// The text of a file that was stored with this SHA-256; `None` without one.
fn unchanged(path: &Path, what: &str, sha: &Option<String>) -> Result<Option<String>, String> {
    let Some(expected) = sha else {
        return Ok(None);
    };
    let text = std::fs::read(path).map_err(|e| format!("{what} can't be read: {e}"))?;
    if sha256(&text) != *expected {
        return Err(format!("{what} changed after the request was made"));
    }
    String::from_utf8(text)
        .map(Some)
        .map_err(|_| format!("{what} is not valid UTF-8"))
}
