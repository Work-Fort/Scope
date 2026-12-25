// SPDX-License-Identifier: Apache-2.0
//! Starts approved jobs, one run of each at a time, and remembers the runs.
//!
//! `<state_dir>/job-state/<name>.json` says whether a job is on, and
//! `<state_dir>/job-runs/<id>/` holds `run.json`, what the run printed
//! (`stdout` and `stderr`) and which process it was (`process`).

use std::collections::{BTreeMap, HashMap};
use std::fs::DirBuilder;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::accounts::{Account, Accounts};
use crate::command::Target;
use crate::config::Config;
use crate::files::{only_changeable_by, random_id, write_atomic};
use crate::job_file::{self, valid_name};
use crate::process::{boot_id, Process};
use crate::protocol::{JobInfo, JobRun, JobState, RunResult, Status, Stream};
use crate::runner;
use crate::service::{audit_line, read_output, refuse, Refusal};

/// Ended runs kept for each job, with their output.
const KEPT_PER_JOB: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    #[serde(flatten)]
    run: JobRun,
    uid: u32,
    /// The program and all arguments.
    argv: Vec<String>,
    /// Of the job file.
    job_sha256: String,
    timeout_seconds: u64,
    boot_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredState {
    #[serde(flatten)]
    state: JobState,
    /// The installed file that `nonce` was made for.
    version: String,
}

pub struct Jobs {
    dir: PathBuf,
    sudo: PathBuf,
    admin_group: String,
    grace: Duration,
    accounts: Arc<dyn Accounts>,
    trusted_uid: u32,
    states: PathBuf,
    runs: PathBuf,
    /// Also held while a job's state on disk is read or changed.
    records: Mutex<HashMap<String, Record>>,
    changed: Condvar,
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
            dir: config.jobs_dir.clone(),
            sudo: config.sudo_path.clone(),
            admin_group: config.admin_group.clone(),
            grace: Duration::from_secs(config.job_stop_seconds),
            accounts,
            trusted_uid,
            states: folder(&config.state_dir, "job-state", trusted_uid)?,
            runs: folder(&config.state_dir, "job-runs", trusted_uid)?,
            records: Mutex::default(),
            changed: Condvar::new(),
        });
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

    /// Takes over a run of an earlier service. It is never started again.
    fn recover(self: &Arc<Self>, record: Record, boot: &str) -> Result<(), String> {
        let id = record.run.id.clone();
        let unfinished = record.run.result.is_none();
        let same_boot = record.boot_id == boot;
        let ends_at = record.run.started_at + Duration::from_secs(record.timeout_seconds);
        self.lock().insert(id.clone(), record);
        if !unfinished {
            return Ok(());
        }
        // The process writes this itself before the program starts, so without
        // it nothing ran, unless the machine stopped before it was on disk.
        let process = std::fs::read_to_string(self.process_path(&id))
            .ok()
            .and_then(|stat| Process::from_stat(&stat));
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
                .is_ok_and(|groups| groups.contains(&self.admin_group))
    }

    // ---- Starting --------------------------------------------------------

    /// Starts a job right away and returns the run's ID.
    pub fn start(
        self: &Arc<Self>,
        uid: u32,
        name: &str,
        inputs: BTreeMap<String, String>,
    ) -> Result<String, Refusal> {
        let result = self.try_start(uid, name, inputs);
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
    ) -> Result<String, Refusal> {
        let account = self.account(uid)?;
        if !valid_name(name) || !job_file::path_of(&self.dir, name).exists() {
            return refuse("not_found", "there is no such job");
        }
        // Held from before the file is read, so that the version that is checked
        // and started is also the one whose state is looked up.
        let mut records = self.lock();
        let loaded = job_file::load(&self.dir, name, self.trusted_uid)
            .or_else(|e| refuse("broken_job", format!("the job file can't be used: {e}")))?;
        let job = &loaded.job;
        if !job.accounts.contains(&account.name) {
            return refuse(
                "not_allowed",
                format!("{} may not start the job {name}", account.name),
            );
        }
        let args = job.fill(&inputs).or_else(|e| refuse("invalid_input", e))?;
        // Only root can change these files, so agents can't between now and the
        // moment the program reads them.
        let target = job
            .check_files(&args, self.trusted_uid)
            .or_else(|e| refuse("unsafe_files", e))?;

        if !self.state(name, &loaded.version)?.enabled {
            return refuse("job_off", format!("an admin switched the job {name} off"));
        }
        if let Some(running) = running(&records, name) {
            return refuse(
                "already_running",
                format!("the job {name} is running already, as {}", running.id),
            );
        }
        let id = random_id().or_else(internal)?;
        let mut argv = vec![target.run_path.to_string_lossy().into_owned()];
        argv.extend(args);
        let record = Record {
            run: JobRun {
                id: id.clone(),
                job: name.to_owned(),
                account: account.name,
                inputs,
                started_at: Utc::now(),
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
            "event": "job_started", "id": id, "job": name, "uid": uid,
            "account": record.run.account, "inputs": record.run.inputs,
            "argv": record.argv, "job_sha256": record.job_sha256,
        }));
        records.insert(id.clone(), record.clone());
        self.prune(&mut records, name);
        drop(records);

        let jobs = Arc::clone(self);
        let run_id = id.clone();
        let spawned = std::thread::Builder::new()
            .name("job".into())
            .spawn(move || jobs.run(&record, &target));
        if let Err(e) = spawned {
            let why = format!("the job can't be started: {e}");
            self.end(&run_id, RunResult::NotRun, None, Some(why));
        }
        Ok(id)
    }

    fn run(&self, record: &Record, target: &Target) {
        let id = &record.run.id;
        let started = runner::command(&runner::Launch {
            sudo: &self.sudo,
            target,
            args: &record.argv[1..],
            output: &|stream| self.output_path(id, stream),
            process: Some(self.process_path(id)),
        })
        .and_then(|mut command| {
            command
                .spawn()
                .map_err(|e| format!("{} can't be started: {e}", self.sudo.display()))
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
    fn end(&self, id: &str, result: RunResult, code: Option<i32>, reason: Option<String>) {
        let mut records = self.lock();
        let Some(record) = records.get_mut(id) else {
            return;
        };
        let run = &mut record.run;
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
        self.changed.notify_all();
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
        if !valid_name(name) || !job_file::path_of(&self.dir, name).exists() {
            return refuse("not_found", "there is no such job");
        }
        let _records = self.lock();
        // Off works for a broken file too.
        let version = job_file::load(&self.dir, name, self.trusted_uid)
            .map(|loaded| loaded.version)
            .unwrap_or_default();
        self.set_state(name, &version, enabled).map(drop)
    }

    // ---- Looking ---------------------------------------------------------

    /// The jobs the account may start; all of them for root and admins.
    pub fn list(&self, uid: u32) -> Result<Vec<JobInfo>, Refusal> {
        let account = self.account(uid)?;
        let all = self.sees_all(&account);
        let names = job_file::names(&self.dir).or_else(internal)?;
        let records = self.lock();
        let mut found = Vec::new();
        for name in names {
            let mut info = JobInfo {
                running: running(&records, &name).map(|r| r.id.clone()),
                name,
                state: None,
                definition: None,
                error: None,
            };
            match job_file::load(&self.dir, &info.name, self.trusted_uid) {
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
            let status = status_of(&self.own(&records, uid, id)?.run);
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

const UNKNOWN: &str = "the service stopped while the job ran: how it ended is unknown";

fn running<'a>(records: &'a HashMap<String, Record>, job: &str) -> Option<&'a JobRun> {
    records
        .values()
        .map(|r| &r.run)
        .find(|r| r.job == job && r.result.is_none())
}

fn is_own(record: &Record, account: &Account) -> bool {
    record.uid == account.uid && record.run.account == account.name
}

fn status_of(run: &JobRun) -> Status {
    Status {
        id: run.id.clone(),
        state: run.result.map_or("running", RunResult::as_str).into(),
        exit_code: run.exit_code,
        reason: run.reason.clone(),
        answered_by: None,
    }
}
