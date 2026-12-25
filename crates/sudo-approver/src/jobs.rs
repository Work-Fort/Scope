// SPDX-License-Identifier: Apache-2.0
//! Starts approved jobs, one run of each at a time, and remembers the runs.
//!
//! `<state_dir>/job-state/<name>.json` says whether a job is on, and
//! `<state_dir>/job-runs/<id>/` holds `run.json`, what the run printed
//! (`stdout` and `stderr`) and which process it was (`process`).
//!
//! A run of a job that asks every time begins with its preparation, and then
//! waits as a request of the same ID, which the service keeps. It counts as in
//! progress all that time, so nothing else changes what it was prepared for.
//! Until it ends, its folder has the saved plan (`plan`).

use std::collections::{BTreeMap, HashMap};
use std::fs::DirBuilder;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::accounts::{Account, Accounts};
use crate::command::{check_agent_id, hidden, Target};
use crate::config::Config;
use crate::files::{hash_file, only_changeable_by, random_id, sha256, write_atomic};
use crate::folders;
use crate::job_file::{self, valid_name, Definition, Loaded, Preparation};
use crate::preparation::{capture, End, PlanFolder};
use crate::process::{boot_id, Process};
use crate::protocol::{
    FixedJobInput, FixedJobRun, FixedJobState, JobInfo, JobRun, JobState, RunResult, Stage, Status,
    Stream, MAX_ARGV,
};
use crate::runner;
use crate::service::{audit_line, read_output, refuse, timestamp, Refusal};
use crate::setup::{preparation_account, unused_preparation_account};

/// Ended runs kept for each job, with their output.
const KEPT_PER_JOB: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    #[serde(flatten)]
    run: JobRun,
    uid: u32,
    /// The program and all arguments.
    argv: Vec<String>,
    /// Of the job file.
    job_sha256: String,
    timeout_seconds: u64,
    boot_id: String,
    /// When the job itself started, if that wasn't at once.
    #[serde(default)]
    began_at: Option<DateTime<Utc>>,
    /// Only for a job that asks every time.
    #[serde(default)]
    asked: Option<Asked>,
}

/// What an admin approves, to compare it before the job runs.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Asked {
    target: Target,
    /// The SHA-256 of the files that the job names.
    pins: BTreeMap<PathBuf, String>,
    /// The hash of each folder that the job names, from before the preparation.
    #[serde(default)]
    folders: BTreeMap<PathBuf, String>,
    plan_sha256: Option<String>,
    answered_by: Option<String>,
    /// The agent to wake at the end. Absent once the request that the service
    /// keeps has it.
    #[serde(default)]
    notify_agent_id: Option<String>,
    /// The preparation is to stop.
    #[serde(skip)]
    cancel: bool,
}

pub struct Started {
    pub id: String,
    /// It has yet to be prepared and approved.
    pub asks: bool,
}

/// A run that an admin can be asked about.
pub struct Ready {
    pub uid: u32,
    pub account: String,
    pub job: String,
    pub inputs: BTreeMap<String, String>,
    pub target: Target,
    pub argv: Vec<String>,
    /// What the job is, and what the preparation printed.
    pub details: String,
    pub warnings: Vec<String>,
    pub notify_agent_id: Option<String>,
}

/// A run that ended before it became a request, though an agent waits for it.
pub struct Untold {
    pub id: String,
    pub result: RunResult,
    pub reason: Option<String>,
    /// What the request would have been. There is no preview.
    pub ready: Ready,
}

/// Why nobody is asked.
struct Unprepared {
    result: RunResult,
    why: String,
    /// For the account that started the job.
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

impl From<String> for Unprepared {
    fn from(why: String) -> Self {
        Self {
            result: RunResult::NotRun,
            why,
            stdout: Vec::new(),
            stderr: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredState {
    #[serde(flatten)]
    state: JobState,
    /// The installed file that `nonce` was made for.
    version: String,
}

pub struct Jobs {
    config: Config,
    grace: Duration,
    accounts: Arc<dyn Accounts>,
    trusted_uid: u32,
    states: PathBuf,
    runs: PathBuf,
    /// Also held while a job's state on disk is read or changed.
    records: Mutex<HashMap<String, Record>>,
    changed: Condvar,
    /// Told after a run started or ended and after a job was switched.
    listener: OnceLock<Box<dyn Fn() + Send + Sync>>,
}

/// What approvers elsewhere are told about a job.
pub struct Report {
    pub state: FixedJobState,
    /// Newest first.
    pub runs: Vec<FixedJobRun>,
}

fn internal<T>(e: impl std::fmt::Display) -> Result<T, Refusal> {
    refuse("internal", e.to_string())
}

fn folder(state_dir: &Path, name: &str, trusted_uid: u32) -> Result<PathBuf, String> {
    let path = state_dir.join(name);
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)
        .map_err(at)?;
    let path = path.canonicalize().map_err(at)?;
    only_changeable_by(&path, trusted_uid)?;
    Ok(path)
}

impl Jobs {
    /// Reads the earlier runs. One that is still going on keeps its job busy.
    pub fn new(
        config: &Config,
        accounts: Arc<dyn Accounts>,
        trusted_uid: u32,
    ) -> Result<Arc<Self>, String> {
        let jobs = Arc::new(Self {
            config: config.clone(),
            grace: Duration::from_secs(config.job_stop_seconds),
            accounts,
            trusted_uid,
            states: folder(&config.state_dir, "job-state", trusted_uid)?,
            runs: folder(&config.state_dir, "job-runs", trusted_uid)?,
            records: Mutex::default(),
            changed: Condvar::new(),
            listener: OnceLock::new(),
        });
        jobs.remove_old_plan_folders();
        let boot = boot_id().map_err(|e| format!("the boot ID: {e}"))?;
        for entry in std::fs::read_dir(&jobs.runs).map_err(|e| e.to_string())? {
            let id = entry.map_err(|e| e.to_string())?.file_name();
            let id = id.to_string_lossy();
            match jobs.read(&id) {
                Ok(record) => jobs.recover(record, &boot)?,
                Err(e) => eprintln!("skipping job run {id:?}: {e}"),
            }
        }
        Ok(jobs)
    }

    fn read(&self, id: &str) -> Result<Record, String> {
        let text = std::fs::read(self.runs.join(id).join("run.json")).map_err(|e| e.to_string())?;
        let record: Record = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
        if record.run.id != id {
            return Err("it has another run's ID".into());
        }
        Ok(record)
    }

    /// What preparations of an earlier service left.
    fn remove_old_plan_folders(&self) {
        let Ok(entries) = std::fs::read_dir(&self.config.plans_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let ours = |n: &str| n.len() == 32 && n.chars().all(|c| c.is_ascii_hexdigit());
            if name.to_str().is_some_and(ours) {
                if let Err(e) = std::fs::remove_dir_all(entry.path()) {
                    eprintln!("can't remove {}: {e}", entry.path().display());
                }
            }
        }
    }

    /// Takes over a run of an earlier service. It is never started again.
    fn recover(self: &Arc<Self>, record: Record, boot: &str) -> Result<(), String> {
        let id = record.run.id.clone();
        let unfinished = record.run.result.is_none();
        let same_boot = record.boot_id == boot;
        let began_at = record.began_at.unwrap_or(record.run.started_at);
        let ends_at = began_at + Duration::from_secs(record.timeout_seconds);
        let stage = record.run.stage;
        self.lock().insert(id.clone(), record);
        if !unfinished {
            self.remove_plan(&id);
            return Ok(());
        }
        match stage {
            // The service knows whether the request is still open.
            Stage::Open => return Ok(()),
            Stage::Preparing => {
                let left = self
                    .process(&self.preparing_path(&id))
                    .filter(|_| same_boot);
                let jobs = Arc::clone(self);
                return std::thread::Builder::new()
                    .name("job".into())
                    .spawn(move || {
                        if let Some(process) = left.filter(|p| p.is_running()) {
                            process.stop(jobs.grace);
                        }
                        let why = "the service stopped before the job was prepared";
                        jobs.end(&id, RunResult::NotRun, None, Some(why.into()));
                    })
                    .map(drop)
                    .map_err(|e| format!("a preparation can't be stopped: {e}"));
            }
            Stage::Running => {}
        }
        // The process writes this itself before the program starts, so without
        // it nothing ran, unless the machine stopped before it was on disk.
        let process = self.process(&self.process_path(&id));
        let process = match process {
            Some(process) if same_boot && process.is_running() => process,
            None if same_boot => {
                let why = "the service stopped before the job started";
                self.end(&id, RunResult::NotRun, None, Some(why.into()));
                return Ok(());
            }
            _ => {
                self.end(&id, RunResult::Unknown, None, Some(UNKNOWN.into()));
                return Ok(());
            }
        };
        let left = (ends_at - Utc::now()).to_std().unwrap_or_default();
        let jobs = Arc::clone(self);
        std::thread::Builder::new()
            .name("job".into())
            .spawn(move || jobs.watch(&id, process, None, Instant::now() + left))
            .map(drop)
            .map_err(|e| format!("a running job can't be watched: {e}"))
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Record>> {
        self.records.lock().expect("jobs lock")
    }

    fn process_path(&self, id: &str) -> PathBuf {
        self.runs.join(id).join("process")
    }

    /// The process of the preparation.
    fn preparing_path(&self, id: &str) -> PathBuf {
        self.runs.join(id).join("prepare-process")
    }

    fn process(&self, path: &Path) -> Option<Process> {
        let stat = std::fs::read_to_string(path).ok()?;
        Process::from_stat(&stat)
    }

    fn plan_path(&self, id: &str) -> PathBuf {
        self.runs.join(id).join("plan")
    }

    /// A plan is used once at most, and may have secrets.
    fn remove_plan(&self, id: &str) {
        match std::fs::remove_file(self.plan_path(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                eprintln!("can't remove the plan of job run {id}: {e}");
            }
            _ => {}
        }
    }

    fn output_path(&self, id: &str, stream: Stream) -> PathBuf {
        self.runs.join(id).join(stream.file_name())
    }

    // ---- Who may do what -------------------------------------------------

    fn account(&self, uid: u32) -> Result<Account, Refusal> {
        match self.accounts.by_uid(uid) {
            Ok(Some(account)) => Ok(account),
            Ok(None) => refuse("not_allowed", "your account doesn't exist"),
            Err(e) => refuse("not_allowed", format!("your account can't be checked: {e}")),
        }
    }

    /// Whether the account sees every job and run: root and admins.
    fn sees_all(&self, account: &Account) -> bool {
        account.uid == 0
            || self
                .accounts
                .groups(account)
                .is_ok_and(|groups| groups.contains(&self.config.admin_group))
    }

    // ---- Starting --------------------------------------------------------

    /// Starts a job right away. One that asks every time is only accepted here
    /// if `may_ask`, and then has to be prepared (`prepare`).
    pub fn start(
        self: &Arc<Self>,
        uid: u32,
        name: &str,
        inputs: BTreeMap<String, String>,
        notify_agent_id: Option<String>,
        may_ask: Result<(), Refusal>,
    ) -> Result<Started, Refusal> {
        let result = self.try_start(uid, name, inputs, notify_agent_id, may_ask);
        if let Err(e) = &result {
            // The name comes from the caller and may be anything.
            let job = valid_name(name).then_some(name);
            audit_line(json!({
                "event": "job_refused", "uid": uid, "job": job, "code": e.code, "why": e.message,
            }));
        }
        result
    }

    fn try_start(
        self: &Arc<Self>,
        uid: u32,
        name: &str,
        inputs: BTreeMap<String, String>,
        notify_agent_id: Option<String>,
        may_ask: Result<(), Refusal>,
    ) -> Result<Started, Refusal> {
        let account = self.account(uid)?;
        if !valid_name(name) || !job_file::path_of(&self.config.jobs_dir, name).exists() {
            return refuse("not_found", "there is no such job");
        }
        // Held from before the file is read, so that the version that is checked
        // and started is also the one whose state is looked up.
        let mut records = self.lock();
        let loaded = job_file::load(&self.config.jobs_dir, name, self.trusted_uid)
            .or_else(|e| refuse("broken_job", format!("the job file can't be used: {e}")))?;
        let job = &loaded.job;
        if !job.accounts.contains(&account.name) {
            return refuse(
                "not_allowed",
                format!("{} may not start the job {name}", account.name),
            );
        }
        job.check_inputs(&inputs)
            .or_else(|e| refuse("invalid_input", e))?;
        if let Some(agent) = &notify_agent_id {
            check_agent_id(agent).or_else(|e| refuse("invalid", e))?;
            if !job.ask_every_time {
                return refuse(
                    "invalid",
                    format!("the job {name} starts without asking, so no agent can be woken at its end: use --wait"),
                );
            }
        }
        let args = job.fill(&inputs, None);
        // Only root can change these files, so agents can't between now and the
        // moment the program reads them.
        let target = job
            .check_files(&args, self.trusted_uid)
            .or_else(|e| refuse("unsafe_files", e))?;
        let asked = if job.ask_every_time {
            may_ask?;
            if let Some(preparation) = &job.preparation {
                self.preparation_account(preparation, uid)
                    .or_else(|e| refuse("broken_job", e))?;
                preparation
                    .check_files(&preparation.fill(&inputs, None), self.trusted_uid)
                    .or_else(|e| refuse("unsafe_files", e))?;
            }
            Some(Asked {
                target: target.clone(),
                pins: job.pins(&args).or_else(|e| refuse("unsafe_files", e))?,
                folders: BTreeMap::new(),
                plan_sha256: None,
                answered_by: None,
                notify_agent_id,
                cancel: false,
            })
        } else {
            None
        };

        if !self.state(name, &loaded.version)?.enabled {
            return refuse("job_off", format!("an admin switched the job {name} off"));
        }
        if let Some(running) = running(&records, name) {
            return refuse(
                "already_running",
                match running.stage {
                    Stage::Running => {
                        format!("the job {name} is running already, as {}", running.id)
                    }
                    Stage::Preparing => {
                        format!("the job {name} is being prepared already, as {}", running.id)
                    }
                    Stage::Open => format!(
                        "the job {name} already waits for an admin, as {}: wait, or withdraw it with --cancel",
                        running.id
                    ),
                },
            );
        }
        let id = random_id().or_else(internal)?;
        let mut argv = vec![target.run_path.to_string_lossy().into_owned()];
        let plan = self.plan_path(&id);
        argv.extend(job.fill(&inputs, Some(&plan.to_string_lossy())));
        // Together with the preview it must fit in one message.
        if asked.is_some() && argv.iter().map(|a| a.len() + 1).sum::<usize>() > MAX_ARGV {
            return refuse(
                "broken_job",
                format!("the job's command is longer than {MAX_ARGV} bytes"),
            );
        }
        let asks = asked.is_some();
        let record = Record {
            run: JobRun {
                id: id.clone(),
                job: name.to_owned(),
                account: account.name,
                inputs,
                started_at: Utc::now(),
                stage: if asks {
                    Stage::Preparing
                } else {
                    Stage::Running
                },
                ended_at: None,
                result: None,
                exit_code: None,
                reason: None,
            },
            uid,
            argv,
            job_sha256: loaded.sha256,
            timeout_seconds: job.timeout_seconds,
            boot_id: boot_id().or_else(internal)?,
            began_at: None,
            asked,
        };
        let dir = self.runs.join(&id);
        let stored = DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .and_then(|()| self.save(&record))
            .and_then(|()| std::fs::File::open(&self.runs)?.sync_all());
        if let Err(e) = stored {
            let _ = std::fs::remove_dir_all(&dir);
            return internal(format!("the run can't be stored: {e}"));
        }
        audit_line(json!({
            "event": if asks { "job_requested" } else { "job_started" },
            "id": id, "job": name, "uid": uid,
            "account": record.run.account, "inputs": record.run.inputs,
            "argv": record.argv, "job_sha256": record.job_sha256,
        }));
        records.insert(id.clone(), record.clone());
        self.prune(&mut records, name);
        drop(records);
        if asks {
            return Ok(Started { id, asks });
        }
        self.tell();

        let jobs = Arc::clone(self);
        let run_id = id.clone();
        let folders = loaded.job.folders;
        let spawned = std::thread::Builder::new()
            .name("job".into())
            .spawn(move || {
                // Here, because it may take a while and nothing else should wait.
                match folders::check(&folders, jobs.trusted_uid) {
                    Ok(()) => jobs.run(&record, &target),
                    Err(why) => jobs.end(&record.run.id, RunResult::NotRun, None, Some(why)),
                }
            });
        if let Err(e) = spawned {
            let why = format!("the job can't be started: {e}");
            self.end(&run_id, RunResult::NotRun, None, Some(why));
        }
        Ok(Started { id, asks })
    }

    // ---- Asking every time -----------------------------------------------

    fn preparation_account(&self, p: &Preparation, starter: u32) -> Result<Account, String> {
        let account = preparation_account(&self.config, &*self.accounts, &p.account)?;
        if account.uid == starter {
            return Err(format!(
                "{} starts the job, so it can't prepare it",
                account.name
            ));
        }
        Ok(account)
    }

    /// Runs the preparation, if the job has one. `None`: the run has ended, and
    /// nobody is to be asked. Otherwise `open` or `end` has to follow.
    pub fn prepare(&self, id: &str) -> Option<Ready> {
        let mut record = self.lock().get(id).cloned()?;
        let failed = match self.try_prepare(&mut record) {
            Ok(ready) => return Some(ready),
            Err(failed) => failed,
        };
        for (stream, data) in [
            (Stream::Stdout, &failed.stdout),
            (Stream::Stderr, &failed.stderr),
        ] {
            if let Err(e) = write_atomic(&self.output_path(id, stream), data, 0o600) {
                eprintln!("can't store the output of job run {id}: {e}");
            }
        }
        self.audit("job_preparation_failed", &record, json!(failed.why));
        self.end(id, failed.result, None, Some(failed.why));
        None
    }

    fn audit(&self, event: &str, record: &Record, detail: serde_json::Value) {
        audit_line(json!({
            "event": event, "id": record.run.id, "job": record.run.job, "uid": record.uid,
            "account": record.run.account, "inputs": record.run.inputs, "detail": detail,
        }));
    }

    fn try_prepare(&self, record: &mut Record) -> Result<Ready, Unprepared> {
        let (loaded, target) = self.recheck(record)?;
        let job = &loaded.job;
        // Before the preparation reads them, so that a change meanwhile shows.
        let folders = folders::hash(&job.folders, self.trusted_uid)?;
        self.note(record, |asked| asked.folders = folders);
        let mut printed = None;
        let mut warnings = Vec::new();
        if let Some(preparation) = &job.preparation {
            let (text, plan) = self.run_preparation(record, preparation, job.saves_plan())?;
            self.note(record, |asked| asked.plan_sha256 = plan);
            if text.chars().any(|c| hidden(c) && !"\n\t".contains(c)) {
                warnings.push("The preview contains control or invisible characters".to_owned());
            }
            printed = Some(text);
            // The job's files may have been replaced meanwhile.
            self.recheck(record)?;
            self.recheck_folders(job, record)?;
        }
        let inputs = &record.run.inputs;
        for name in job.unseen_inputs() {
            warnings.push(format!(
                "Only the preparation got this input, so the command doesn't show it: {name}={:?}",
                inputs[name]
            ));
        }
        let asked = record
            .asked
            .as_ref()
            .ok_or("the job doesn't ask".to_owned())?;
        self.audit(
            "job_prepared",
            record,
            json!({
                "warnings": warnings,
                "plan_sha256": asked.plan_sha256,
                "folders": asked.folders,
            }),
        );
        Ok(Ready {
            target,
            details: about(job, record) + &printed.unwrap_or_default(),
            warnings,
            ..ready(record, asked)
        })
    }

    /// The runs that ended before they became a request, though an agent waits
    /// for them. `told` has to follow for each.
    pub fn untold(&self) -> Vec<Untold> {
        let records = self.lock();
        let untold = records.values().filter_map(|r| {
            let asked = r.asked.as_ref().filter(|a| a.notify_agent_id.is_some())?;
            Some(Untold {
                id: r.run.id.clone(),
                result: r.run.result?,
                reason: r.run.reason.clone(),
                ready: ready(r, asked),
            })
        });
        untold.collect()
    }

    /// The request of this run tells the agent from now on, or nobody has to.
    pub fn told(&self, id: &str) {
        let mut records = self.lock();
        let Some(record) = records.get_mut(id) else {
            return;
        };
        let asked = record.asked.as_mut();
        if asked.and_then(|a| a.notify_agent_id.take()).is_none() {
            return;
        }
        if let Err(e) = self.save(record) {
            eprintln!("can't store job run {id}: {e}");
        }
    }

    /// Notes something about a run, here and in the caller's copy.
    fn note(&self, record: &mut Record, change: impl FnOnce(&mut Asked)) {
        let mut records = self.lock();
        let current = records.get_mut(&record.run.id);
        if let Some(asked) = current.and_then(|r| r.asked.as_mut()) {
            change(asked);
            record.asked = Some(asked.clone());
        }
    }

    /// Runs the preparation as its account and returns what it printed. Its plan
    /// is then stored where only root can change it, and its SHA-256 returned.
    fn run_preparation(
        &self,
        record: &Record,
        preparation: &Preparation,
        saves_plan: bool,
    ) -> Result<(String, Option<String>), Unprepared> {
        let id = &record.run.id;
        let inputs = &record.run.inputs;
        let account = self.preparation_account(preparation, record.uid)?;
        unused_preparation_account(&self.config, &*self.accounts, &account.name)?;
        let target = preparation.check_files(&preparation.fill(inputs, None), self.trusted_uid)?;
        let folder = saves_plan
            .then(|| {
                let parent = &self.config.plans_dir;
                PlanFolder::new(parent, id, account.uid, self.trusted_uid)
            })
            .transpose()?;
        let plan = folder.as_ref().map(PlanFolder::plan);
        let plan = plan.as_ref().map(|p| p.to_string_lossy());
        let args = preparation.fill(inputs, plan.as_deref());
        let command = runner::command(&runner::Launch {
            sudo: &self.config.sudo_path,
            user: &account.name,
            target: &target,
            args: &args,
            output: None,
            process: Some(self.preparing_path(id)),
        })?;
        self.audit(
            "job_preparation_started",
            record,
            json!({ "as": account.name, "program": target.run_path, "args": args }),
        );
        let cancelled = || {
            let records = self.lock();
            let asked = records.get(id).and_then(|r| r.asked.as_ref());
            asked.is_none_or(|a| a.cancel)
        };
        let timeout = Duration::from_secs(preparation.timeout_seconds);
        let captured = capture(command, timeout, self.grace, &cancelled)
            .map_err(|e| format!("the preparation failed: {e}"))?;
        let mut failed = Unprepared {
            result: RunResult::NotRun,
            why: String::new(),
            stdout: Vec::new(),
            stderr: captured.stderr,
        };
        failed.why = match captured.end {
            End::Exited(0) => match String::from_utf8(captured.stdout) {
                Ok(text) if text.trim().is_empty() => {
                    "the preparation printed nothing, so there is nothing to review".into()
                }
                Ok(text) => {
                    let plan = folder.map(|f| self.keep_plan(id, &f)).transpose()?;
                    return Ok((text, plan));
                }
                Err(_) => "the preparation printed something that is not valid UTF-8 text".into(),
            },
            End::Exited(code) => {
                failed.stdout = captured.stdout;
                format!("the preparation failed with exit code {code}")
            }
            End::PrintedTooMuch => {
                "the preparation printed more than 1 MiB: split the change into several smaller ones and request each one".into()
            }
            End::TimedOut => {
                failed.result = RunResult::TimedOut;
                "the preparation ran longer than its timeout_seconds and was stopped".into()
            }
            End::Cancelled => {
                failed.result = RunResult::Cancelled;
                "withdrawn during the preparation".into()
            }
        };
        Err(failed)
    }

    /// Copies the plan to where the preparation's account can't reach it, and
    /// returns its SHA-256.
    fn keep_plan(&self, id: &str, folder: &PlanFolder) -> Result<String, String> {
        let data = folder
            .read()
            .map_err(|e| format!("the preparation failed: {e}"))?;
        write_atomic(&self.plan_path(id), &data, 0o400)
            .map_err(|e| format!("the plan can't be stored: {e}"))?;
        Ok(sha256(&data))
    }

    /// Whether the job's folders are as they were before the preparation. This
    /// reads all of them, so don't hold the lock.
    fn recheck_folders(&self, job: &Definition, record: &Record) -> Result<(), String> {
        let asked = record.asked.as_ref().ok_or("the job doesn't ask")?;
        let now = folders::hash(&job.folders, self.trusted_uid)?;
        match now
            .iter()
            .find(|(f, sha)| asked.folders.get(*f) != Some(sha))
        {
            Some((folder, _)) => Err(format!(
                "something in {} changed after the request was made",
                folder.display()
            )),
            None => Ok(()),
        }
    }

    /// Whether everything but the folders is still as it was when the run was
    /// requested. Returns the job, and its program as it is now.
    fn recheck(&self, record: &Record) -> Result<(Loaded, Target), String> {
        let name = &record.run.job;
        let asked = record.asked.as_ref().ok_or("the job doesn't ask")?;
        let loaded = {
            // As in `try_start`.
            let _records = self.lock();
            let loaded = job_file::load(&self.config.jobs_dir, name, self.trusted_uid)
                .map_err(|e| format!("the job file can't be used: {e}"))?;
            if loaded.sha256 != record.job_sha256 {
                return Err("the job file changed after the request was made".into());
            }
            let state = self.state(name, &loaded.version).map_err(|e| e.message)?;
            if !state.enabled {
                return Err(format!("an admin switched the job {name} off"));
            }
            loaded
        };
        let job = &loaded.job;
        let account = self.account(record.uid).map_err(|e| e.message)?;
        if account.name != record.run.account || !job.accounts.contains(&account.name) {
            return Err("your account changed after the request was made".into());
        }
        job.check_inputs(&record.run.inputs)?;
        let args = job.fill(&record.run.inputs, None);
        let target = job.check_files(&args, self.trusted_uid)?;
        if target != asked.target {
            return Err("the job's program or folder changed after the request was made".into());
        }
        let pins = job.pins(&args)?;
        if pins != asked.pins {
            let changed = pins.iter().find(|(p, sha)| asked.pins.get(*p) != Some(sha));
            let which =
                changed.map_or("a file of the job".into(), |(p, _)| p.display().to_string());
            return Err(format!("{which} changed after the request was made"));
        }
        Ok((loaded, target))
    }

    /// Marks a prepared run as one that waits for an answer. `false`: it was
    /// withdrawn or can't be stored, and has ended.
    pub fn open(&self, id: &str) -> bool {
        let changed = self.change(id, |record| match &record.asked {
            Some(asked) if !asked.cancel => {
                record.run.stage = Stage::Open;
                Ok(())
            }
            _ => Err((RunResult::Cancelled, "withdrawn".into())),
        });
        match changed {
            Ok(_) => true,
            Err((result, why)) => {
                self.end(id, result, None, Some(why));
                false
            }
        }
    }

    /// Changes a run that hasn't ended, on disk first.
    fn change(
        &self,
        id: &str,
        f: impl FnOnce(&mut Record) -> Result<(), (RunResult, String)>,
    ) -> Result<Record, (RunResult, String)> {
        let mut records = self.lock();
        let stale = || (RunResult::NotRun, "the run has ended already".to_owned());
        let record = records.get(id).filter(|r| r.run.result.is_none());
        let mut next = record.ok_or_else(stale)?.clone();
        f(&mut next)?;
        self.save(&next).map_err(|e| {
            (
                RunResult::NotRun,
                format!("the change can't be stored: {e}"),
            )
        })?;
        records.insert(id.to_owned(), next.clone());
        self.changed.notify_all();
        Ok(next)
    }

    /// Checks an approved run once more and marks it as started. After this,
    /// `run` has to follow, and it never can a second time.
    pub fn begin(&self, id: &str, answered_by: Option<String>) -> Result<(Record, Target), String> {
        let record = self.lock().get(id).cloned();
        let record = record
            .filter(|r| r.run.result.is_none() && r.run.stage == Stage::Open)
            .ok_or("the run doesn't wait for an answer any more")?;
        // First, because it takes the longest.
        let (loaded, _) = self.recheck(&record)?;
        self.recheck_folders(&loaded.job, &record)?;
        let (loaded, target) = self.recheck(&record)?;
        let plan_sha256 = record.asked.as_ref().and_then(|a| a.plan_sha256.as_ref());
        if loaded.job.saves_plan() {
            let plan = self.plan_path(id);
            only_changeable_by(&plan, self.trusted_uid)?;
            if Some(&hash_file(&plan)?) != plan_sha256 {
                return Err("the saved plan changed after the request was made".into());
            }
        }
        let boot = boot_id().map_err(|e| e.to_string())?;
        let record = self
            .change(id, |record| {
                if record.run.stage != Stage::Open {
                    return Err((RunResult::NotRun, "it has started already".into()));
                }
                record.run.stage = Stage::Running;
                record.began_at = Some(Utc::now());
                record.boot_id = boot;
                if let Some(asked) = &mut record.asked {
                    asked.answered_by = answered_by;
                }
                Ok(())
            })
            .map_err(|(_, why)| why)?;
        audit_line(json!({
            "event": "job_started", "id": id, "job": record.run.job, "uid": record.uid,
            "account": record.run.account, "inputs": record.run.inputs,
            "argv": record.argv, "job_sha256": record.job_sha256,
            "plan_sha256": record.asked.as_ref().and_then(|a| a.plan_sha256.as_ref()),
            "approved_by": record.asked.as_ref().and_then(|a| a.answered_by.as_ref()),
        }));
        Ok((record, target))
    }

    /// Ends a run that waits for an answer and won't be run.
    pub fn close(&self, id: &str, result: RunResult, why: Option<String>, by: Option<String>) {
        {
            let mut records = self.lock();
            let Some(record) = records
                .get_mut(id)
                .filter(|r| r.run.result.is_none() && r.run.stage == Stage::Open)
            else {
                return;
            };
            if let Some(asked) = &mut record.asked {
                asked.answered_by = by;
            }
        }
        self.end(id, result, None, why);
    }

    /// Stops the preparation of the account's own run. `None` if there is none.
    pub fn cancel(&self, uid: u32, id: &str) -> Option<Result<Status, Refusal>> {
        let mut records = self.lock();
        let run = &records.get(id)?.run;
        if run.result.is_some() || run.stage != Stage::Preparing {
            return None;
        }
        if let Err(e) = self.own(&records, uid, id) {
            return Some(Err(e));
        }
        let record = records.get_mut(id)?;
        record.asked.as_mut()?.cancel = true;
        Some(Ok(status_of(record)))
    }

    /// The runs that wait for an answer.
    pub fn open_runs(&self) -> Vec<String> {
        let records = self.lock();
        let open = |r: &&Record| r.run.result.is_none() && r.run.stage == Stage::Open;
        let ids = records.values().filter(open).map(|r| r.run.id.clone());
        ids.collect()
    }

    /// Starts the program of a run and stays until it has ended.
    pub fn run(&self, record: &Record, target: &Target) {
        let id = &record.run.id;
        let started = runner::command(&runner::Launch {
            sudo: &self.config.sudo_path,
            user: "root",
            target,
            args: &record.argv[1..],
            output: Some(&|stream| self.output_path(id, stream)),
            process: Some(self.process_path(id)),
        })
        .and_then(|mut command| {
            command
                .spawn()
                .map_err(|e| format!("{} can't be started: {e}", self.config.sudo_path.display()))
        });
        let mut child = match started {
            Ok(child) => child,
            Err(why) => return self.end(id, RunResult::NotRun, None, Some(why)),
        };
        let deadline = Instant::now() + Duration::from_secs(record.timeout_seconds);
        match Process::find(child.id()) {
            Some(process) => self.watch(id, process, Some(child), deadline),
            // It hasn't been waited for, so it is in /proc unless that is broken.
            None => {
                let code = child.wait().map(runner::exit_code);
                let why = "the job ran without a time limit: /proc can't be read";
                self.end(id, RunResult::Completed, code.ok(), Some(why.into()));
            }
        }
    }

    /// Waits for the end of a run, or ends it when its time is up. Without
    /// `child` it was started by an earlier service, which can't be asked how
    /// it went any more.
    fn watch(&self, id: &str, process: Process, mut child: Option<Child>, deadline: Instant) {
        let mut pause = Duration::from_millis(5);
        loop {
            match child.as_mut().map(Child::try_wait) {
                Some(Ok(Some(status))) => {
                    let code = runner::exit_code(status);
                    return self.end(id, RunResult::Completed, Some(code), None);
                }
                Some(Err(e)) => eprintln!("can't wait for job run {id}: {e}"),
                None if !process.is_running() => {
                    return self.end(id, RunResult::Unknown, None, Some(UNKNOWN.into()));
                }
                _ => {}
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            std::thread::sleep(pause.min(left));
            pause = (pause * 2).min(Duration::from_millis(250));
        }
        process.stop(self.grace);
        if let Some(mut child) = child {
            let _ = child.wait();
        }
        let why = "it ran longer than its timeout_seconds and was stopped";
        self.end(id, RunResult::TimedOut, None, Some(why.into()));
    }

    /// This happened, so it counts even if it can't be stored.
    pub fn end(&self, id: &str, result: RunResult, code: Option<i32>, reason: Option<String>) {
        let mut records = self.lock();
        let Some(record) = records.get_mut(id) else {
            return;
        };
        let run = &mut record.run;
        if run.result.is_some() {
            return;
        }
        run.result = Some(result);
        run.exit_code = code;
        run.reason = reason;
        run.ended_at = Some(Utc::now());
        audit_line(json!({
            "event": "job_ended", "id": id, "job": run.job, "uid": record.uid,
            "account": run.account, "inputs": run.inputs, "result": run.result,
            "exit_code": run.exit_code, "reason": run.reason,
        }));
        if let Err(e) = self.save(record) {
            eprintln!("can't store job run {id}: {e}");
        }
        self.remove_plan(id);
        self.changed.notify_all();
        drop(records);
        self.tell();
    }

    fn save(&self, record: &Record) -> std::io::Result<()> {
        let json = serde_json::to_vec_pretty(record)?;
        write_atomic(
            &self.runs.join(&record.run.id).join("run.json"),
            &json,
            0o600,
        )
    }

    fn prune(&self, records: &mut HashMap<String, Record>, job: &str) {
        let mut ended: Vec<(DateTime<Utc>, String)> = records
            .values()
            .filter(|r| r.run.job == job && r.run.result.is_some())
            .map(|r| (r.run.started_at, r.run.id.clone()))
            .collect();
        ended.sort();
        let excess = ended.len().saturating_sub(KEPT_PER_JOB);
        for (_, id) in ended.into_iter().take(excess) {
            match std::fs::remove_dir_all(self.runs.join(&id)) {
                Ok(()) => drop(records.remove(&id)),
                Err(e) => eprintln!("can't remove job run {id}: {e}"),
            }
        }
    }

    // ---- Off and on ------------------------------------------------------

    /// The job's state for the file that is installed now. A new or changed
    /// file gets a new nonce, and a job that was off stays off.
    ///
    /// Call this with the lock held. State that can't be read is an error, so
    /// that a job that may be off doesn't start.
    fn state(&self, name: &str, version: &str) -> Result<JobState, Refusal> {
        let stored = match std::fs::read(self.states.join(format!("{name}.json"))) {
            Ok(text) => match serde_json::from_slice::<StoredState>(&text) {
                Ok(stored) => Some(stored),
                Err(e) => return internal(format!("whether the job is on can't be read: {e}")),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return internal(format!("whether the job is on can't be read: {e}")),
        };
        match stored {
            Some(stored) if stored.version == version => Ok(stored.state),
            stored => self.set_state(name, version, stored.is_none_or(|s| s.state.enabled)),
        }
    }

    fn set_state(&self, name: &str, version: &str, enabled: bool) -> Result<JobState, Refusal> {
        let stored = StoredState {
            state: JobState {
                enabled,
                nonce: random_id().or_else(internal)?,
                updated_at: Utc::now(),
            },
            version: version.to_owned(),
        };
        let path = self.states.join(format!("{name}.json"));
        serde_json::to_vec_pretty(&stored)
            .map_err(std::io::Error::from)
            .and_then(|json| write_atomic(&path, &json, 0o600))
            .or_else(|e| internal(format!("the job's state can't be stored: {e}")))?;
        audit_line(json!({ "event": "job_state", "job": name, "enabled": enabled }));
        Ok(stored.state)
    }

    /// Switches a job off or on. Only root can: an admin with `sudo`, or an
    /// agent's request that an admin approved. A run in progress goes on.
    pub fn switch(&self, uid: u32, name: &str, enabled: bool) -> Result<(), Refusal> {
        if uid != 0 {
            return refuse("not_allowed", "only root can switch a job off or on");
        }
        if !valid_name(name) || !job_file::path_of(&self.config.jobs_dir, name).exists() {
            return refuse("not_found", "there is no such job");
        }
        let records = self.lock();
        // Off works for a broken file too.
        let version = job_file::load(&self.config.jobs_dir, name, self.trusted_uid)
            .map(|loaded| loaded.version)
            .unwrap_or_default();
        self.set_state(name, &version, enabled)?;
        drop(records);
        self.tell();
        Ok(())
    }

    /// Switches a job off for an admin elsewhere, whose signature was checked, if
    /// `nonce` is still the job's. The inner error says why it isn't switched. A
    /// run in progress goes on. There is no such way to switch a job on.
    pub(crate) fn switch_off(
        &self,
        name: &str,
        nonce: &str,
    ) -> Result<Result<(), &'static str>, String> {
        if !valid_name(name) || !job_file::path_of(&self.config.jobs_dir, name).exists() {
            return Ok(Err("this machine has no such job"));
        }
        // From the comparison to the new nonce, so that each is used once.
        let _records = self.lock();
        let version = job_file::load(&self.config.jobs_dir, name, self.trusted_uid)
            .map(|loaded| loaded.version)
            .unwrap_or_default();
        let current = self.state(name, &version).map_err(|e| e.message)?;
        if nonce.is_empty() || nonce != current.nonce {
            return Ok(Err("the job was switched or changed since"));
        }
        self.set_state(name, &version, false)
            .map_err(|e| e.message)?;
        Ok(Ok(()))
    }

    // ---- For approvers elsewhere (`job_sync.rs`) -------------------------

    /// Has `f` called after each change. Only the first call counts. The service
    /// may hold its state lock then, so `f` must not take it.
    pub(crate) fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        let _ = self.listener.set(Box::new(f));
    }

    /// Call this without the lock.
    fn tell(&self) {
        if let Some(listener) = self.listener.get() {
            listener();
        }
    }

    pub(crate) fn names(&self) -> Result<Vec<String>, String> {
        job_file::names(&self.config.jobs_dir)
    }

    /// The state of a job and its latest runs, never with their output.
    pub(crate) fn report(
        &self,
        machine_id: &str,
        name: &str,
        limit: usize,
    ) -> Result<Report, String> {
        let records = self.lock();
        // A job with a broken file doesn't start, but it can be switched off.
        let (version, description) = job_file::load(&self.config.jobs_dir, name, self.trusted_uid)
            .map(|loaded| (loaded.version, loaded.job.description))
            .unwrap_or_default();
        let state = self.state(name, &version).map_err(|e| e.message)?;
        let mut runs: Vec<FixedJobRun> = records
            .values()
            .filter(|r| r.run.job == name)
            .filter_map(|r| published(machine_id, r))
            .collect();
        let started = |r: &FixedJobRun| r.started_at.as_ref().map(|t| (t.seconds, t.nanos));
        runs.sort_by(|a, b| (started(b), &b.id).cmp(&(started(a), &a.id)));
        runs.truncate(limit);
        Ok(Report {
            state: FixedJobState {
                machine_id: machine_id.to_owned(),
                job_name: name.to_owned(),
                enabled: state.enabled,
                nonce: state.nonce,
                updated_at: Some(timestamp(state.updated_at)),
                description,
            },
            runs,
        })
    }

    // ---- Looking ---------------------------------------------------------

    /// The jobs the account may start; all of them for root and admins.
    pub fn list(&self, uid: u32) -> Result<Vec<JobInfo>, Refusal> {
        let account = self.account(uid)?;
        let all = self.sees_all(&account);
        let names = job_file::names(&self.config.jobs_dir).or_else(internal)?;
        let records = self.lock();
        let mut found = Vec::new();
        for name in names {
            let busy = running(&records, &name);
            let mut info = JobInfo {
                running: busy.map(|r| r.id.clone()),
                stage: busy.map(|r| r.stage),
                name,
                state: None,
                definition: None,
                error: None,
            };
            match job_file::load(&self.config.jobs_dir, &info.name, self.trusted_uid) {
                Ok(l) if all || l.job.accounts.contains(&account.name) => {
                    match self.state(&info.name, &l.version) {
                        Ok(state) => info.state = Some(state),
                        Err(e) => info.error = Some(e.message),
                    }
                    info.definition = Some(l.job);
                }
                Err(e) if all => info.error = Some(e),
                _ => continue,
            }
            found.push(info);
        }
        Ok(found)
    }

    /// The latest runs, newest first: the account's own, or all of them for
    /// root and admins.
    pub fn recent(&self, uid: u32, job: Option<&str>) -> Result<Vec<JobRun>, Refusal> {
        let account = self.account(uid)?;
        let all = self.sees_all(&account);
        let records = self.lock();
        let mut runs: Vec<JobRun> = records
            .values()
            .filter(|r| all || is_own(r, &account))
            .filter(|r| job.is_none_or(|job| r.run.job == job))
            .map(|r| r.run.clone())
            .collect();
        runs.sort_by(|a, b| (b.started_at, &b.id).cmp(&(a.started_at, &a.id)));
        runs.truncate(KEPT_PER_JOB);
        Ok(runs)
    }

    /// Whether `id` is a job's run and not a request.
    pub fn has_run(&self, id: &str) -> bool {
        self.lock().contains_key(id)
    }

    /// The account's own run; any for root. Others' look like none at all.
    fn own<'a>(
        &self,
        records: &'a HashMap<String, Record>,
        uid: u32,
        id: &str,
    ) -> Result<&'a Record, Refusal> {
        let account = self.account(uid)?;
        records
            .get(id)
            .filter(|r| uid == 0 || is_own(r, &account))
            .map_or_else(|| refuse("not_found", "you have no such request"), Ok)
    }

    /// The status of a run, once it has ended or after `limit`.
    pub fn wait(&self, uid: u32, id: &str, limit: Duration) -> Result<Status, Refusal> {
        let deadline = Instant::now() + limit;
        let mut records = self.lock();
        loop {
            let status = status_of(self.own(&records, uid, id)?);
            let left = deadline.saturating_duration_since(Instant::now());
            if status.ended() || left.is_zero() {
                return Ok(status);
            }
            records = self
                .changed
                .wait_timeout(records, left)
                .expect("jobs lock")
                .0;
        }
    }

    pub fn output(
        &self,
        uid: u32,
        id: &str,
        stream: Stream,
        offset: u64,
    ) -> Result<String, Refusal> {
        self.own(&self.lock(), uid, id)?;
        read_output(&self.output_path(id, stream), offset)
    }
}

/// What is known of a run without its preview.
fn ready(record: &Record, asked: &Asked) -> Ready {
    Ready {
        uid: record.uid,
        account: record.run.account.clone(),
        job: record.run.job.clone(),
        inputs: record.run.inputs.clone(),
        target: asked.target.clone(),
        argv: record.argv.clone(),
        details: String::new(),
        warnings: Vec::new(),
        notify_agent_id: asked.notify_agent_id.clone(),
    }
}

/// What an admin reads above the preview. It comes first, so nothing that the
/// preparation prints can pass for it.
fn about(job: &Definition, record: &Record) -> String {
    let mut text = format!("Job: {}\nDescription: {}\n", job.name, job.description);
    for (name, value) in &record.run.inputs {
        text += &format!("Input {name}: {value}\n");
    }
    if let Some(preparation) = &job.preparation {
        let account = &preparation.account;
        text += &format!("Preview made by the account: {account}\n");
        let plan = record.asked.as_ref().and_then(|a| a.plan_sha256.as_ref());
        if let Some(sha256) = plan {
            text += &format!("SHA-256 of the saved plan: {sha256}\n");
        }
        text += &format!("\nWhat follows was printed by {account}:\n\n");
    }
    text
}

const UNKNOWN: &str = "the service stopped while the job ran: how it ended is unknown";

fn running<'a>(records: &'a HashMap<String, Record>, job: &str) -> Option<&'a JobRun> {
    records
        .values()
        .map(|r| &r.run)
        .find(|r| r.job == job && r.result.is_none())
}

/// A run as approvers elsewhere see it. `None` for a job that asks every time and
/// wasn't started, whether it is still being prepared, waits or was refused: it
/// is no run, and without a result it would look like one that is going on.
fn published(machine_id: &str, record: &Record) -> Option<FixedJobRun> {
    let run = &record.run;
    let started_at = match &record.asked {
        Some(_) => record.began_at?,
        None => run.started_at,
    };
    let result = run.result.map(|r| match r {
        RunResult::Completed => "completed",
        RunResult::TimedOut => "timed_out",
        // The contract has no word for "never started", and this one never
        // passes for a success. The last three end before the start.
        RunResult::NotRun
        | RunResult::Unknown
        | RunResult::Denied
        | RunResult::Expired
        | RunResult::Cancelled => "unknown",
    });
    Some(FixedJobRun {
        id: run.id.clone(),
        machine_id: machine_id.to_owned(),
        job_name: run.job.clone(),
        requester: run.account.clone(),
        inputs: run
            .inputs
            .iter()
            .map(|(name, value)| FixedJobInput {
                name: name.clone(),
                value: value.clone(),
            })
            .collect(),
        started_at: Some(timestamp(started_at)),
        finished_at: run.ended_at.map(timestamp),
        result: result.unwrap_or_default().to_owned(),
        exit_code: run.exit_code,
    })
}

fn is_own(record: &Record, account: &Account) -> bool {
    record.uid == account.uid && record.run.account == account.name
}

fn status_of(record: &Record) -> Status {
    let run = &record.run;
    Status {
        id: run.id.clone(),
        state: run
            .result
            .map_or(run.stage.as_str(), RunResult::as_str)
            .into(),
        exit_code: run.exit_code,
        reason: run.reason.clone(),
        answered_by: record.asked.as_ref().and_then(|a| a.answered_by.clone()),
    }
}
