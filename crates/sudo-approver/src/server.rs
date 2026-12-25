// SPDX-License-Identifier: Apache-2.0
//! The Unix socket: one thread per connection, and one more to write to it.

use std::collections::HashMap;
use std::fs::{File, OpenOptions, Permissions};
use std::io::{BufReader, Write};
use std::net::Shutdown;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nix::fcntl::{Flock, FlockArg};
use nix::sys::socket::{getsockopt, sockopt::PeerCredentials};

use crate::protocol::{
    from_wire_value, read_line, Submit, SudoApprovalAnswerFrame, SudoApprovalFinishedAckFrame,
    SudoApprovalSignFrame, SudoApprovalSignJobOffFrame, WrapperReply, WrapperRequest,
};
use crate::service::{Refusal, Service};

/// Connections one user may have at a time.
const MAX_CONNECTIONS: usize = 16;
/// A client that doesn't read for this long is dropped.
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a `wait` is held before the wrapper has to ask again.
const WAIT: Duration = Duration::from_secs(20);

/// Makes sure that only one service uses the state directory.
pub fn lock_state(state_dir: &Path) -> Result<Flock<File>, String> {
    let path = state_dir.join("lock");
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Flock::lock(file, FlockArg::LockExclusiveNonblock)
        .map_err(|(_, e)| format!("another approver uses {}: {e}", state_dir.display()))
}

/// Binds the socket, replacing the one an earlier run left. Everyone may
/// connect: what they can do depends on who they are.
pub fn bind(path: &Path) -> Result<UnixListener, String> {
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    match path.symlink_metadata() {
        Ok(meta) if meta.file_type().is_socket() => std::fs::remove_file(path).map_err(at)?,
        Ok(_) => return Err(format!("{} exists and is not a socket", path.display())),
        Err(_) => {}
    }
    let listener = UnixListener::bind(path).map_err(at)?;
    std::fs::set_permissions(path, Permissions::from_mode(0o666)).map_err(at)?;
    Ok(listener)
}

/// Serves connections until the process ends.
pub fn serve(service: Arc<Service>, listener: UnixListener) -> Result<(), String> {
    let ticking = Arc::clone(&service);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        ticking.tick();
    });
    let connections: Arc<Mutex<HashMap<u32, usize>>> = Arc::default();
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(stream) => stream,
            Err(e) => {
                eprintln!("can't accept a connection: {e}");
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        // Only the user ID: the groups in here are those of when the client
        // connected.
        let uid = match getsockopt(&stream, PeerCredentials) {
            Ok(peer) => peer.uid(),
            Err(e) => {
                eprintln!("can't tell who connected: {e}");
                continue;
            }
        };
        let count = |change: fn(&mut usize)| {
            let mut all = connections.lock().expect("connections lock");
            let n = all.entry(uid).or_default();
            change(n);
            *n
        };
        if count(|n| *n += 1) > MAX_CONNECTIONS {
            count(|n| *n -= 1);
            continue;
        }
        let service = Arc::clone(&service);
        let counted = Arc::clone(&connections);
        let started = std::thread::Builder::new().spawn(move || {
            connection(&service, uid, stream);
            let mut all = counted.lock().expect("connections lock");
            if let Some(n) = all.get_mut(&uid) {
                *n -= 1;
                if *n == 0 {
                    all.remove(&uid);
                }
            }
        });
        if let Err(e) = started {
            eprintln!("can't serve a connection: {e}");
            count(|n| *n -= 1);
        }
    }
    Err("the socket was closed".into())
}

/// Serves one connection of the user `uid`.
pub fn connection(service: &Arc<Service>, uid: u32, stream: UnixStream) {
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let Ok(writing) = stream.try_clone() else {
        return;
    };
    match service.connect(uid) {
        Some((session, lines)) => {
            let writer = std::thread::Builder::new().spawn(move || {
                let mut stream = writing;
                // Ends when the service drops the session or the client goes.
                for line in lines {
                    if stream.write_all(format!("{line}\n").as_bytes()).is_err() {
                        break;
                    }
                }
                let _ = stream.shutdown(Shutdown::Both);
            });
            if writer.is_ok() {
                admin(service, uid, session, &stream);
            }
            service.disconnect(session);
        }
        None => requester(service, uid, &stream, writing),
    }
}

fn refusal(code: &'static str, message: &str) -> Refusal {
    Refusal {
        code,
        message: message.into(),
    }
}

/// WorkFort on the desktop of an admin.
fn admin(service: &Arc<Service>, uid: u32, session: u64, stream: &UnixStream) {
    let mut reader = BufReader::new(stream);
    while let Ok(Some(line)) = read_line(&mut reader) {
        // An admin's own jobs, and `sudo` of an admin where root is one too.
        if let Ok(request) = serde_json::from_slice::<WrapperRequest>(&line) {
            if !matches!(request, WrapperRequest::Submit(_)) {
                let reply = requested(service, uid, request);
                if let Ok(line) = serde_json::to_string(&reply) {
                    service.send_line(session, line);
                }
                continue;
            }
        }
        let (id, result) = admin_message(service, uid, session, &line);
        if let Err(e) = result {
            service.send_error(session, &id, &e);
            if e.code == "not_admin" {
                // The writer sends what is queued, then closes the connection.
                return;
            }
        }
    }
}

fn admin_message(
    service: &Arc<Service>,
    uid: u32,
    session: u64,
    line: &[u8],
) -> (String, Result<(), Refusal>) {
    let invalid = || Err(refusal("invalid", "the message can't be read"));
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(line) else {
        return (String::new(), invalid());
    };
    match value["type"].as_str() {
        Some("answer") => match from_wire_value::<SudoApprovalAnswerFrame>(value) {
            Ok(a) => {
                let result = service.answer(uid, &a.id, &a.decision);
                (a.id, result)
            }
            Err(_) => (String::new(), invalid()),
        },
        Some("finished_ack") => match from_wire_value::<SudoApprovalFinishedAckFrame>(value) {
            Ok(a) => {
                let result = service.acknowledge(uid, &a.id);
                (a.id, result)
            }
            Err(_) => (String::new(), invalid()),
        },
        Some("sign") => match from_wire_value::<SudoApprovalSignFrame>(value) {
            Ok(s) => match service.sign(uid, &s.request, &s.decision) {
                Ok(signed) => {
                    service.send(session, &signed);
                    (signed.id, Ok(()))
                }
                Err((id, e)) => (id, Err(e)),
            },
            Err(_) => (String::new(), invalid()),
        },
        Some("sign_job_off") => match from_wire_value::<SudoApprovalSignJobOffFrame>(value) {
            Ok(job) => {
                let signed = service.sign_job_off(uid, &job);
                let result = signed.map(|signed| service.send(session, &signed));
                (job.nonce, result)
            }
            Err(_) => (String::new(), invalid()),
        },
        // The wrapper, run by an admin. This refuses it, and logs that.
        Some("submit") => (
            String::new(),
            service.submit(uid, Submit::default()).map(drop),
        ),
        _ => (
            String::new(),
            Err(refusal("unknown_type", "unknown message type")),
        ),
    }
}

/// The wrapper, or anyone else who isn't an admin.
fn requester(service: &Arc<Service>, uid: u32, stream: &UnixStream, mut writer: UnixStream) {
    let mut reader = BufReader::new(stream);
    while let Ok(Some(line)) = read_line(&mut reader) {
        let reply = requester_message(service, uid, &line);
        let Ok(mut json) = serde_json::to_vec(&reply) else {
            return;
        };
        json.push(b'\n');
        if writer.write_all(&json).is_err() {
            return;
        }
    }
}

fn requester_message(service: &Arc<Service>, uid: u32, line: &[u8]) -> WrapperReply {
    // Text that isn't valid UTF-8 fails here too.
    let request = match serde_json::from_slice(line) {
        Ok(request) => request,
        Err(e) => {
            return error(
                String::new(),
                refusal("invalid", &format!("the message can't be read: {e}")),
            )
        }
    };
    requested(service, uid, request)
}

fn requested(service: &Arc<Service>, uid: u32, request: WrapperRequest) -> WrapperReply {
    let jobs = &service.jobs;
    let (id, reply) = match request {
        WrapperRequest::Submit(submit) => (
            String::new(),
            service
                .submit(uid, submit)
                .map(|(id, existing)| WrapperReply::Submitted { id, existing }),
        ),
        WrapperRequest::Status { id, wait } => {
            let status = if jobs.has_run(&id) {
                jobs.wait(uid, &id, if wait { WAIT } else { Duration::ZERO })
            } else if wait {
                service.wait(uid, &id, WAIT)
            } else {
                service.status(uid, &id)
            };
            (id, status.map(WrapperReply::Status))
        }
        WrapperRequest::Output { id, stream, offset } => {
            let data = if jobs.has_run(&id) {
                jobs.output(uid, &id, stream, offset)
            } else {
                service.output(uid, &id, stream, offset)
            };
            (id, data.map(|data| WrapperReply::Output { data }))
        }
        WrapperRequest::Cancel { id } => {
            let status = service.cancel(uid, &id);
            (id, status.map(WrapperReply::Status))
        }
        WrapperRequest::JobStart {
            job,
            inputs,
            notify_agent_id,
        } => {
            let started = service.start_job(uid, &job, inputs, notify_agent_id);
            let reply = started.map(|s| WrapperReply::JobStarted {
                id: s.id,
                asks: s.asks,
            });
            (String::new(), reply)
        }
        WrapperRequest::JobList => {
            let jobs = jobs.list(uid);
            (
                String::new(),
                jobs.map(|jobs| WrapperReply::JobList { jobs }),
            )
        }
        WrapperRequest::JobRuns { job } => {
            let runs = jobs.recent(uid, job.as_deref());
            (
                String::new(),
                runs.map(|runs| WrapperReply::JobRuns { runs }),
            )
        }
        WrapperRequest::JobSwitch { job, enabled } => {
            let switched = jobs.switch(uid, &job, enabled);
            (String::new(), switched.map(|()| WrapperReply::JobSwitched))
        }
    };
    reply.unwrap_or_else(|e| error(id, e))
}

fn error(id: String, e: Refusal) -> WrapperReply {
    WrapperReply::Error {
        id,
        code: e.code.into(),
        message: e.message,
    }
}
