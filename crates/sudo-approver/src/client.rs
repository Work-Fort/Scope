// SPDX-License-Identifier: Apache-2.0
//! The wrapper that agent accounts run.
//!
//! It needs no rights of its own: the service sees who runs it. Started through
//! `sudo`, it first becomes the account that called `sudo` again.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use base64::Engine;
use nix::unistd::{initgroups, setresgid, setresuid, Uid, User};

use crate::command::hidden;
use crate::config::{Config, DEFAULT_CONFIG};
use crate::job_file::Arg;
use crate::protocol::{
    read_line, JobInfo, JobRun, Stage, Status, Stream, Submit, WrapperReply, WrapperRequest,
    MAX_SCRIPT, SCRIPT_TOO_LONG,
};

pub const USAGE: &str = "\
Asks an admin of this machine to approve one command that runs as root.

Usage:
  workfort-sudo-approve [options] COMMAND [ARGUMENT...]
  workfort-sudo-approve [options] --script FILE [ARGUMENT...]
      Make a request, print its ID and return at once. The command runs once
      an admin approves it, without a terminal and with a clean environment.
      With --script the service runs its own copy of FILE, of at most 1 MiB.
      The command runs in the current folder. If that doesn't matter, run this
      from /: in a folder that others can change, such as your home, the admin
      gets a warning and can't approve on the notification.
      Never put a password, token or key in a command or script, nor anything
      that prints one: requests are logged, and may be stored in Flow.
  workfort-sudo-approve --wait ID     wait for the end, print the output
  workfort-sudo-approve --output ID   print the output so far
  workfort-sudo-approve --status ID   print where the request stands, as JSON
  workfort-sudo-approve --cancel ID   withdraw the request
  workfort-sudo-approve --jobs        list the approved jobs you may start
  workfort-sudo-approve --start-job NAME [INPUT=VALUE...]
      Start an approved job at once, without asking, and print the ID of the
      run. --wait, --output and --status take that ID too. A job that asks
      every time first prepares a preview and then waits for an admin; --cancel
      withdraws it.
  workfort-sudo-approve --job-runs    list your latest runs of jobs

Options:
  --notify-agent ID   the Hive agent that WorkFort wakes at the end. With
                      --start-job, put it first; the job must ask every time
  --socket PATH       the service's socket, instead of the configured one

--wait and --output exit with the command's exit code; with 125 if the command
didn't run or its exit code is unknown; with 124 if a job ran out of time;
--output with 75 if it hasn't ended.";

/// Exit code: the command didn't run, or how it ended is unknown.
const NOT_RUN: i32 = 125;
/// Exit code: a job was stopped because its time was up, as with `timeout`.
const TIMED_OUT: i32 = 124;
/// Exit code: not ended yet.
const NOT_YET: i32 = 75;

#[derive(Debug, PartialEq)]
enum Action {
    Help,
    Submit {
        script: Option<PathBuf>,
        argv: Vec<String>,
        notify: Option<String>,
    },
    Wait(String),
    Output(String),
    Status(String),
    Cancel(String),
    Jobs,
    StartJob {
        job: String,
        inputs: BTreeMap<String, String>,
        notify: Option<String>,
    },
    JobRuns,
}

fn parse_inputs(args: impl Iterator<Item = String>) -> Result<BTreeMap<String, String>, String> {
    let mut inputs = BTreeMap::new();
    for arg in args {
        let (name, value) = arg
            .split_once('=')
            .ok_or_else(|| format!("{arg:?} is not INPUT=VALUE; options go before --start-job"))?;
        if inputs.insert(name.to_owned(), value.to_owned()).is_some() {
            return Err(format!("the input {name} is given twice"));
        }
    }
    Ok(inputs)
}

fn parse(args: Vec<OsString>) -> Result<(Action, Option<PathBuf>), String> {
    // Never passed on in a changed form: refused.
    let mut args = args
        .into_iter()
        .map(|a| {
            a.into_string()
                .map_err(|a| format!("{a:?} is not valid UTF-8"))
        })
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .peekable();
    let (mut socket, mut notify, mut script) = (None, None, None);
    let mut lookup = None;
    let mut inputs = None;
    while let Some(option) = args.next_if(|a| a.starts_with('-')) {
        if option == "--" {
            break;
        }
        if option == "--help" || option == "-h" {
            return Ok((Action::Help, None));
        }
        if let Some(list) = match option.as_str() {
            "--jobs" => Some(Action::Jobs),
            "--job-runs" => Some(Action::JobRuns),
            _ => None,
        } {
            if lookup.replace(list).is_some() {
                return Err(format!("{option} can't be combined"));
            }
            continue;
        }
        let make: fn(String) -> Action = match option.as_str() {
            "--wait" => Action::Wait,
            "--output" => Action::Output,
            "--status" => Action::Status,
            "--cancel" => Action::Cancel,
            "--script" | "--notify-agent" | "--socket" | "--start-job" => |_| Action::Help,
            _ => return Err(format!("unknown option {option}")),
        };
        let value = args.next().ok_or(format!("{option} needs a value"))?;
        match option.as_str() {
            "--script" => {
                script = Some(PathBuf::from(value));
                // What follows belongs to the script.
                break;
            }
            "--start-job" => {
                inputs = Some((value, parse_inputs(args.by_ref())?));
                break;
            }
            "--notify-agent" => notify = Some(value),
            "--socket" => socket = Some(PathBuf::from(value)),
            _ if lookup.is_some() => return Err(format!("{option} can't be combined")),
            _ => lookup = Some(make(value)),
        }
    }
    let argv: Vec<String> = args.collect();
    if let Some((job, inputs)) = inputs {
        if lookup.is_some() {
            return Err("--start-job can't be combined with this option".into());
        }
        let start = Action::StartJob {
            job,
            inputs,
            notify,
        };
        return Ok((start, socket));
    }
    let action = match lookup {
        Some(action) if argv.is_empty() && script.is_none() && notify.is_none() => action,
        Some(_) => return Err("this option can't be combined with a command".into()),
        None if argv.is_empty() && script.is_none() => return Err("no command given".into()),
        None => Action::Submit {
            script,
            argv,
            notify,
        },
    };
    Ok((action, socket))
}

/// Gives up root when started through `sudo`, before anything else is touched.
fn become_caller() -> Result<(), String> {
    if !Uid::effective().is_root() {
        return Ok(());
    }
    let Some(uid) = std::env::var("SUDO_UID").ok().and_then(|v| v.parse().ok()) else {
        // Really root. The service refuses that with an explanation.
        return Ok(());
    };
    let fail = |e: nix::Error| format!("can't become the calling account: {e}");
    let user = User::from_uid(Uid::from_raw(uid))
        .map_err(fail)?
        .ok_or("the calling account doesn't exist")?;
    let name = std::ffi::CString::new(user.name).map_err(|e| e.to_string())?;
    initgroups(&name, user.gid).map_err(fail)?;
    setresgid(user.gid, user.gid, user.gid).map_err(fail)?;
    setresuid(user.uid, user.uid, user.uid).map_err(fail)
}

struct Connection(BufReader<UnixStream>);

impl Connection {
    fn open(socket: Option<PathBuf>) -> Result<Self, String> {
        let path = match socket {
            Some(path) => path,
            None => Config::load(DEFAULT_CONFIG.as_ref(), 0)?.socket_path,
        };
        UnixStream::connect(&path)
            .map(|s| Self(BufReader::new(s)))
            .map_err(|e| {
                format!(
                    "the approval service can't be reached at {}: {e}",
                    path.display()
                )
            })
    }

    fn ask(&mut self, request: &WrapperRequest) -> Result<WrapperReply, String> {
        let mut json = serde_json::to_vec(request).map_err(|e| e.to_string())?;
        json.push(b'\n');
        let lost =
            |e: std::io::Error| format!("the connection to the approval service failed: {e}");
        self.0.get_mut().write_all(&json).map_err(lost)?;
        while let Some(line) = read_line(&mut self.0).map_err(lost)? {
            match serde_json::from_slice(&line) {
                Ok(WrapperReply::Error { code, message, .. }) => {
                    return Err(format!("{message} ({code})"))
                }
                Ok(reply) => return Ok(reply),
                // An admin's connection also gets messages meant for WorkFort.
                Err(_) => continue,
            }
        }
        Err("the approval service closed the connection".into())
    }

    fn jobs(&mut self) -> Result<Vec<JobInfo>, String> {
        match self.ask(&WrapperRequest::JobList)? {
            WrapperReply::JobList { jobs } => Ok(jobs),
            other => Err(format!("unexpected reply: {other:?}")),
        }
    }

    fn job_runs(&mut self, job: Option<String>) -> Result<Vec<JobRun>, String> {
        match self.ask(&WrapperRequest::JobRuns { job })? {
            WrapperReply::JobRuns { runs } => Ok(runs),
            other => Err(format!("unexpected reply: {other:?}")),
        }
    }

    fn status(&mut self, request: &WrapperRequest) -> Result<Status, String> {
        match self.ask(request)? {
            WrapperReply::Status(status) => Ok(status),
            other => Err(format!("unexpected reply: {other:?}")),
        }
    }

    fn copy_output(&mut self, id: &str, stream: Stream, to: &mut dyn Write) -> Result<(), String> {
        let mut offset = 0;
        loop {
            let request = WrapperRequest::Output {
                id: id.to_owned(),
                stream,
                offset,
            };
            let WrapperReply::Output { data } = self.ask(&request)? else {
                return Err("unexpected reply".into());
            };
            let data = base64::engine::general_purpose::STANDARD
                .decode(data)
                .map_err(|e| e.to_string())?;
            if data.is_empty() {
                return to.flush().map_err(|e| e.to_string());
            }
            to.write_all(&data).map_err(|e| e.to_string())?;
            offset += data.len() as u64;
        }
    }
}

fn read_script(path: &PathBuf) -> Result<String, String> {
    let at = |e: String| format!("{}: {e}", path.display());
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(MAX_SCRIPT as u64 + 1).read_to_end(&mut data))
        .map_err(|e| at(e.to_string()))?;
    if data.len() > MAX_SCRIPT {
        return Err(at(SCRIPT_TOO_LONG.into()));
    }
    String::from_utf8(data).map_err(|_| at("not valid UTF-8".into()))
}

/// Prints the output and what became of the request, and returns the exit code.
fn report(connection: &mut Connection, status: &Status) -> Result<i32, String> {
    connection.copy_output(&status.id, Stream::Stdout, &mut std::io::stdout().lock())?;
    connection.copy_output(&status.id, Stream::Stderr, &mut std::io::stderr().lock())?;
    if let (true, Some(code)) = (status.ended(), status.exit_code) {
        return Ok(code);
    }
    let mut text = format!("workfort-sudo-approve: the request is {}", status.state);
    if status.state == "denied" {
        if let Some(name) = &status.answered_by {
            text += &format!(" by {name}");
        }
    }
    if let Some(reason) = &status.reason {
        text += &format!(": {reason}");
    }
    eprintln!("{text}");
    Ok(match status.state.as_str() {
        "timed_out" => TIMED_OUT,
        _ if status.ended() => NOT_RUN,
        _ => NOT_YET,
    })
}

/// Text for a terminal: characters that don't show, or that change how the text
/// around them shows, are written out.
fn visible(text: &str) -> String {
    let show = |c: char| match c {
        c if hidden(c) => c.escape_unicode().to_string(),
        c => c.to_string(),
    };
    text.chars().map(show).collect()
}

fn stage(stage: Stage) -> &'static str {
    match stage {
        Stage::Preparing => "being prepared",
        Stage::Open => "waiting for an admin",
        Stage::Running => "running",
    }
}

fn describe_job(info: &JobInfo) -> String {
    let state = match (&info.error, &info.state, &info.running) {
        (Some(_), _, _) => "broken",
        (_, Some(state), None) if !state.enabled => "off",
        (_, Some(state), Some(_)) if !state.enabled => match info.stage {
            Some(Stage::Preparing | Stage::Open) => "off",
            _ => "off, still running",
        },
        (_, _, Some(_)) => stage(info.stage.unwrap_or_default()),
        _ => "on",
    };
    let mut lines = vec![format!("{} ({state})", info.name)];
    lines.extend(info.error.as_ref().map(|e| format!("  {e}")));
    if let Some(job) = &info.definition {
        lines.push(format!("  {}", job.description));
        lines.push(format!("  runs: {}", template(&job.executable, &job.args)));
        if job.ask_every_time {
            lines.push("  an admin approves each run".to_owned());
        }
        if let Some(p) = &job.preparation {
            let command = template(&p.executable, &p.args);
            lines.push(format!("  prepared by: {} as {}", command, p.account));
        }
        lines.push(format!("  started by: {}", job.accounts.join(", ")));
        for (name, input) in &job.inputs {
            let allowed = match (&input.choices, &input.pattern) {
                (Some(choices), _) => format!("one of {}", choices.join(", ")),
                (_, Some(pattern)) => format!("matches {pattern}"),
                _ => String::new(),
            };
            let text = input.description.as_deref().unwrap_or_default();
            lines.push(format!("  {name}: {allowed}  {text}").trim_end().to_owned());
        }
    }
    let lines: Vec<String> = lines.iter().map(|l| visible(l)).collect();
    lines.join("\n")
}

fn template(executable: &Path, args: &[Arg]) -> String {
    let mut text = executable.display().to_string();
    for arg in args {
        text += &match arg {
            Arg::Fixed(fixed) => format!(" {fixed:?}"),
            Arg::Input(arg) => format!(" <{}>", arg.input),
            Arg::SavedPlan(_) => " <the saved plan>".to_owned(),
        };
    }
    text
}

fn describe_run(run: &JobRun) -> String {
    let result = match (run.result, run.exit_code) {
        (None, _) => stage(run.stage).to_owned(),
        (Some(_), Some(code)) => format!("exit code {code}"),
        (Some(result), None) => result.as_str().replace('_', " "),
    };
    let mut text = format!(
        "{}  {}  {}  {}  {result}",
        run.started_at.format("%Y-%m-%dT%H:%M:%SZ"),
        run.id,
        run.job,
        run.account
    );
    for (name, value) in &run.inputs {
        text += &format!("  {name}={value:?}");
    }
    visible(&text)
}

fn print_lines(lines: impl Iterator<Item = String>, none: &str) {
    let mut any = false;
    for line in lines {
        println!("{line}");
        any = true;
    }
    if !any {
        eprintln!("{none}");
    }
}

/// Lists all jobs, for the command of the service itself.
pub fn print_jobs(socket: PathBuf) -> Result<(), String> {
    let jobs = Connection::open(Some(socket))?.jobs()?;
    print_lines(jobs.iter().map(describe_job), "There are no jobs");
    Ok(())
}

pub fn print_runs(socket: PathBuf, job: Option<String>) -> Result<(), String> {
    let runs = Connection::open(Some(socket))?.job_runs(job)?;
    print_lines(runs.iter().map(describe_run), "There are no runs");
    Ok(())
}

pub fn switch_job(socket: PathBuf, job: String, enabled: bool) -> Result<(), String> {
    match Connection::open(Some(socket))?.ask(&WrapperRequest::JobSwitch { job, enabled })? {
        WrapperReply::JobSwitched => Ok(()),
        other => Err(format!("unexpected reply: {other:?}")),
    }
}

/// Runs the wrapper and returns its exit code.
pub fn run(args: Vec<OsString>) -> Result<i32, String> {
    become_caller()?;
    let (action, socket) = parse(args)?;
    if action == Action::Help {
        println!("{USAGE}");
        return Ok(0);
    }
    let mut connection = Connection::open(socket)?;
    let status = |id, wait| WrapperRequest::Status { id, wait };
    match action {
        Action::Help => unreachable!("handled above"),
        Action::Submit {
            script,
            argv,
            notify,
        } => {
            let cwd = std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?;
            let submit = Submit {
                argv,
                cwd: cwd
                    .into_os_string()
                    .into_string()
                    .map_err(|c| format!("{c:?} is not valid UTF-8"))?,
                script: script.as_ref().map(read_script).transpose()?,
                notify_agent_id: notify,
            };
            match connection.ask(&WrapperRequest::Submit(submit))? {
                WrapperReply::Submitted { id, existing } => {
                    println!("{id}");
                    let what = if existing {
                        "was already waiting"
                    } else {
                        "waits"
                    };
                    eprintln!(
                        "The request {what} for an admin. Get its result with: workfort-sudo-approve --wait {id}"
                    );
                    Ok(0)
                }
                other => Err(format!("unexpected reply: {other:?}")),
            }
        }
        Action::Wait(id) => loop {
            let now = connection.status(&status(id.clone(), true))?;
            if now.ended() {
                return report(&mut connection, &now);
            }
        },
        Action::Output(id) => {
            let now = connection.status(&status(id, false))?;
            report(&mut connection, &now)
        }
        Action::Status(id) => {
            let now = connection.status(&status(id, false))?;
            println!(
                "{}",
                serde_json::to_string(&now).map_err(|e| e.to_string())?
            );
            Ok(0)
        }
        Action::Jobs => {
            let jobs = connection.jobs()?;
            print_lines(jobs.iter().map(describe_job), "There is no job for you");
            Ok(0)
        }
        Action::JobRuns => {
            let runs = connection.job_runs(None)?;
            print_lines(runs.iter().map(describe_run), "There are no runs");
            Ok(0)
        }
        Action::StartJob {
            job,
            inputs,
            notify,
        } => {
            let start = WrapperRequest::JobStart {
                job,
                inputs,
                notify_agent_id: notify,
            };
            match connection.ask(&start)? {
                WrapperReply::JobStarted { id, asks } => {
                    println!("{id}");
                    let what = if asks {
                        "is being prepared and then waits for an admin"
                    } else {
                        "has started"
                    };
                    eprintln!(
                        "The job {what}. Get its result with: workfort-sudo-approve --wait {id}"
                    );
                    Ok(0)
                }
                other => Err(format!("unexpected reply: {other:?}")),
            }
        }
        Action::Cancel(id) => {
            connection.status(&WrapperRequest::Cancel { id })?;
            Ok(0)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::ffi::OsStringExt;

    fn p(args: &[&str]) -> Result<Action, String> {
        parse(args.iter().map(|a| a.into()).collect()).map(|(action, _)| action)
    }

    fn submit(script: Option<&str>, argv: &[&str], notify: Option<&str>) -> Action {
        Action::Submit {
            script: script.map(Into::into),
            argv: argv.iter().map(|a| a.to_string()).collect(),
            notify: notify.map(Into::into),
        }
    }

    #[test]
    fn options_end_at_the_command() {
        assert_eq!(
            p(&["ls", "--wait", "x"]),
            Ok(submit(None, &["ls", "--wait", "x"], None))
        );
        assert_eq!(p(&["--", "ls"]), Ok(submit(None, &["ls"], None)));
        assert_eq!(
            p(&["--notify-agent", "a1", "--script", "f.sh", "--", "-x"]),
            Ok(submit(Some("f.sh"), &["--", "-x"], Some("a1")))
        );
        assert_eq!(p(&["--wait", "x"]), Ok(Action::Wait("x".into())));
        let inputs = BTreeMap::from([("a".into(), "b=c".into()), ("d".into(), String::new())]);
        let start = |notify: Option<&str>| Action::StartJob {
            job: "x".into(),
            inputs: inputs.clone(),
            notify: notify.map(Into::into),
        };
        assert_eq!(p(&["--start-job", "x", "a=b=c", "d="]), Ok(start(None)));
        assert_eq!(
            p(&["--notify-agent", "a1", "--start-job", "x", "a=b=c", "d="]),
            Ok(start(Some("a1")))
        );
        assert_eq!(p(&["--jobs"]), Ok(Action::Jobs));
        for bad in [
            &["--wait"][..],
            &["--wait", "x", "ls"],
            &["--nope", "ls"],
            &[],
            &["--wait", "x", "--cancel", "x"],
            &["--jobs", "ls"],
            &["--jobs", "--job-runs"],
            &["--jobs", "--start-job", "x"],
            &["--start-job"],
            &["--start-job", "x", "y"],
            &["--start-job", "x", "a=1", "a=2"],
            &["--start-job", "x", "--notify-agent", "a1"],
            &["--notify-agent", "a1", "--wait", "x"],
        ] {
            assert!(p(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn arguments_that_are_not_utf8_are_refused() {
        let args = vec!["echo".into(), OsString::from_vec(vec![0xff])];
        assert!(parse(args).unwrap_err().contains("UTF-8"));
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"#!/bin/sh\n\xff").unwrap();
        assert!(read_script(&file.path().into())
            .unwrap_err()
            .contains("UTF-8"));
    }
}
