// SPDX-License-Identifier: Apache-2.0
//! Requests on disk, in root-owned files, so that they survive a restart.
//!
//! `<state_dir>/requests/<id>/` holds `request.json`, for a script the copy
//! that is shown and run (`script`), and what the command printed (`stdout`
//! and `stderr`).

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

    /// Whether an admin approved it, also when it didn't run after all.
    pub fn was_approved(self) -> bool {
        use Phase::*;
        matches!(self, Approved | Started | Completed | NotRun)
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
}

pub struct Store {
    requests: PathBuf,
}

impl Store {
    /// Opens the store and reads every request in it. One that can't be read is
    /// left out, which means that it never runs.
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

    pub fn output_path(&self, id: &str, stream: Stream) -> PathBuf {
        self.dir(id).join(match stream {
            Stream::Stdout => "stdout",
            Stream::Stderr => "stderr",
        })
    }

    /// Stores a new request; `request.json` comes last, so half a request is
    /// none.
    pub fn create(&self, record: &Record, script: Option<&str>) -> std::io::Result<()> {
        let dir = self.dir(&record.id);
        DirBuilder::new().mode(0o700).create(&dir)?;
        let written = script
            .map_or(Ok(()), |s| {
                write_atomic(&self.script_path(&record.id), s.as_bytes(), 0o400)
            })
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

    /// The service's copy of the script, if it is still what was submitted.
    pub fn script(&self, record: &Record) -> Result<Option<String>, String> {
        let Some(expected) = &record.script_sha256 else {
            return Ok(None);
        };
        let text = std::fs::read(self.script_path(&record.id))
            .map_err(|e| format!("the copy of the script can't be read: {e}"))?;
        if sha256(&text) != *expected {
            return Err("the copy of the script changed after the request was made".into());
        }
        String::from_utf8(text)
            .map(Some)
            .map_err(|_| "the copy of the script is not valid UTF-8".into())
    }
}
