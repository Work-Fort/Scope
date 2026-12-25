// SPDX-License-Identifier: Apache-2.0
//! The wrapper that agent accounts run.
//!
//! It needs no rights of its own: the service sees who runs it. Started through
//! `sudo`, it first becomes the account that called `sudo` again.

use std::ffi::OsString;
use std::io::{BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

use base64::Engine;
use nix::unistd::{initgroups, setresgid, setresuid, Uid, User};

use crate::config::{Config, DEFAULT_CONFIG};
use crate::protocol::{
    read_line, Status, Stream, Submit, WrapperReply, WrapperRequest, MAX_SCRIPT, SCRIPT_TOO_LONG,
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
  workfort-sudo-approve --wait ID     wait for the end, print the output
  workfort-sudo-approve --output ID   print the output so far
  workfort-sudo-approve --status ID   print where the request stands, as JSON
  workfort-sudo-approve --cancel ID   withdraw the request

Options:
  --notify-agent ID   the Hive agent that WorkFort wakes at the end
  --socket PATH       the service's socket, instead of the configured one

--wait and --output exit with the command's exit code; with 125 if the command
didn't run or its exit code is unknown; --output with 75 if it hasn't ended.";

/// Exit code: the command didn't run, or how it ended is unknown.
const NOT_RUN: i32 = 125;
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
    while let Some(option) = args.next_if(|a| a.starts_with('-')) {
        if option == "--" {
            break;
        }
        if option == "--help" || option == "-h" {
            return Ok((Action::Help, None));
        }
        let make: fn(String) -> Action = match option.as_str() {
            "--wait" => Action::Wait,
            "--output" => Action::Output,
            "--status" => Action::Status,
            "--cancel" => Action::Cancel,
            "--script" | "--notify-agent" | "--socket" => |_| Action::Help,
            _ => return Err(format!("unknown option {option}")),
        };
        let value = args.next().ok_or(format!("{option} needs a value"))?;
        match option.as_str() {
            "--script" => {
                script = Some(PathBuf::from(value));
                // What follows belongs to the script.
                break;
            }
            "--notify-agent" => notify = Some(value),
            "--socket" => socket = Some(PathBuf::from(value)),
            _ if lookup.is_some() => return Err(format!("{option} can't be combined")),
            _ => lookup = Some(make(value)),
        }
    }
    let argv: Vec<String> = args.collect();
    let action = match lookup {
        Some(action) if argv.is_empty() && script.is_none() && notify.is_none() => action,
        Some(_) => return Err("an ID can't be combined with a command".into()),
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
    Ok(if status.ended() { NOT_RUN } else { NOT_YET })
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
        for bad in [
            &["--wait"][..],
            &["--wait", "x", "ls"],
            &["--nope", "ls"],
            &[],
            &["--wait", "x", "--cancel", "x"],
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
