// SPDX-License-Identifier: Apache-2.0
//! What travels over the socket, one JSON object per line.
//!
//! Between the service and WorkFort these are the `workfort.scope.v1` types
//! from Work-Fort/Proto. The messages between the service and its own wrapper
//! are defined here: both ship in one package and nothing else speaks them.

use std::collections::BTreeMap;
use std::io::{BufRead, Read};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::job_file::Definition;

pub use workfort_proto::pbjson_types::Timestamp;
pub use workfort_proto::wire::{from_wire_json, from_wire_value, to_wire_json};
pub use workfort_proto::workfort::scope::v1::{
    FixedJobInput, FixedJobRun, FixedJobState, RemoteApprovalRequest, RemoteApprovalStatement,
    RemoteJobDisableStatement, SudoApprovalAnswerFrame, SudoApprovalDeviceKeyFrame,
    SudoApprovalErrorFrame, SudoApprovalFinishedAckFrame, SudoApprovalFinishedFrame,
    SudoApprovalRequestFrame, SudoApprovalResolvedFrame, SudoApprovalSignFrame,
    SudoApprovalSignJobOffFrame, SudoApprovalSignedFrame,
};

/// The longest line either side reads. Room for the largest script and command
/// when JSON writes every byte as six, such as `\u0001`, and for such a request
/// in Base64 (`sign`).
pub const MAX_LINE: u64 = 12 * 1024 * 1024;
/// The largest script. A longer one is refused, never cut off.
pub const MAX_SCRIPT: usize = 1024 * 1024;
pub const SCRIPT_TOO_LONG: &str =
    "larger than 1 MiB: split the change into several smaller scripts and request each one";
/// The most that a preparation may print. More is refused, never cut off.
pub const MAX_DETAILS: usize = 1024 * 1024;
/// The largest command, all arguments together.
pub const MAX_ARGV: usize = 64 * 1024;

/// What the wrapper asks. It sends one of these at a time and reads one reply.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WrapperRequest {
    Submit(Submit),
    /// Answers at once, or with `wait` once the request has ended, but after
    /// some seconds at the latest: the wrapper then asks again.
    Status {
        id: String,
        #[serde(default)]
        wait: bool,
    },
    Output {
        id: String,
        stream: Stream,
        offset: u64,
    },
    Cancel {
        id: String,
    },
    /// Starts an approved job, or its preparation. `Status` and `Output` take the run's ID too.
    JobStart {
        job: String,
        #[serde(default)]
        inputs: BTreeMap<String, String>,
        /// Only for a job that asks every time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notify_agent_id: Option<String>,
    },
    JobList,
    /// The latest runs, of one job or of all.
    JobRuns {
        #[serde(default)]
        job: Option<String>,
    },
    /// Only for root.
    JobSwitch {
        job: String,
        enabled: bool,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Submit {
    /// The command, or with `script` the script's arguments.
    pub argv: Vec<String>,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_agent_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stream {
    Stdout,
    Stderr,
}

impl Stream {
    pub fn file_name(self) -> &'static str {
        match self {
            Stream::Stdout => "stdout",
            Stream::Stderr => "stderr",
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WrapperReply {
    Submitted {
        id: String,
        /// An identical request was already open; this is its ID.
        existing: bool,
    },
    Status(Status),
    Output {
        /// Base64: commands may print anything.
        data: String,
    },
    JobStarted {
        /// The ID of the run.
        id: String,
        /// An admin has to approve it first.
        #[serde(default)]
        asks: bool,
    },
    JobList {
        jobs: Vec<JobInfo>,
    },
    JobRuns {
        /// Newest first.
        runs: Vec<JobRun>,
    },
    JobSwitched,
    Error {
        #[serde(default)]
        id: String,
        code: String,
        message: String,
    },
}

/// Where a request stands, for the account that made it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub id: String,
    /// `open`, `running`, `completed`, `denied`, `expired`, `cancelled` or
    /// `not_run`; for a job's run a `Stage` or a `RunResult`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// Why the command didn't run, or why there is no exit code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_by: Option<String>,
}

impl Status {
    pub fn ended(&self) -> bool {
        !matches!(self.state.as_str(), "preparing" | "open" | "running")
    }
}

/// Whether a job is on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobState {
    pub enabled: bool,
    /// Random, and new each time the job is switched, installed or changed.
    pub nonce: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct JobInfo {
    pub name: String,
    /// The ID of the run in progress, also of one that waits for an admin.
    pub running: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<Stage>,
    pub state: Option<JobState>,
    pub definition: Option<Definition>,
    /// Why the job can't be started.
    pub error: Option<String>,
}

/// Where a run that hasn't ended stands.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Preparing,
    /// Waiting for an admin's answer.
    Open,
    #[default]
    Running,
}

impl Stage {
    pub fn as_str(self) -> &'static str {
        match self {
            Stage::Preparing => "preparing",
            Stage::Open => "open",
            Stage::Running => "running",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunResult {
    /// It ended by itself; the exit code says how.
    Completed,
    TimedOut,
    NotRun,
    Unknown,
    /// The rest are for jobs that ask every time.
    Denied,
    Expired,
    Cancelled,
}

impl RunResult {
    pub fn as_str(self) -> &'static str {
        match self {
            RunResult::Completed => "completed",
            RunResult::TimedOut => "timed_out",
            RunResult::NotRun => "not_run",
            RunResult::Unknown => "unknown",
            RunResult::Denied => "denied",
            RunResult::Expired => "expired",
            RunResult::Cancelled => "cancelled",
        }
    }
}

/// One run of a job. Its inputs are never secrets.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobRun {
    pub id: String,
    pub job: String,
    /// Who started it.
    pub account: String,
    pub inputs: BTreeMap<String, String>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub stage: Stage,
    /// Absent until it has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<RunResult>,
    pub exit_code: Option<i32>,
    pub reason: Option<String>,
}

/// Reads one line. `None` at the end; an error for a line that is too long.
pub fn read_line(reader: &mut impl BufRead) -> std::io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    reader.take(MAX_LINE).read_until(b'\n', &mut line)?;
    if line.last() == Some(&b'\n') {
        line.pop();
        return Ok(Some(line));
    }
    if line.is_empty() {
        return Ok(None);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "incomplete or too long line",
    ))
}
