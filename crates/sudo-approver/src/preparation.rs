// SPDX-License-Identifier: Apache-2.0
//! Runs the preparation of a job and takes over what it leaves behind: what it
//! prints, for the admin to read, and the plan that the approved run uses.
//!
//! The preparation isn't root, so nothing of it is trusted: neither to end, nor
//! to leave its files alone afterwards.

use std::fs::{DirBuilder, OpenOptions};
use std::io::{ErrorKind, Read};
use std::os::fd::AsFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use nix::fcntl::{fcntl, FcntlArg, OFlag};
use nix::poll::{poll, PollFd, PollFlags, PollTimeout};

use crate::files::only_changeable_by;
use crate::process::Process;
use crate::protocol::MAX_DETAILS;
use crate::runner;

/// The largest saved plan.
const MAX_PLAN: u64 = 64 * 1024 * 1024;
/// How much of the error output is kept.
const MAX_ERRORS: usize = 64 * 1024;
const PAUSE: u16 = 50;

#[derive(Debug, PartialEq)]
pub enum End {
    Exited(i32),
    PrintedTooMuch,
    TimedOut,
    Cancelled,
}

pub struct Captured {
    pub end: End,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// A pipe that is read without ever waiting for it: a process that got away
/// could keep it open for good.
struct Pipe<R> {
    from: Option<R>,
    data: Vec<u8>,
    /// Bytes to keep.
    limit: usize,
    over: bool,
}

impl<R: Read + AsFd> Pipe<R> {
    fn new(from: Option<R>, limit: usize) -> std::io::Result<Self> {
        if let Some(from) = &from {
            fcntl(from, FcntlArg::F_SETFL(OFlag::O_NONBLOCK))?;
        }
        Ok(Self {
            from,
            data: Vec::new(),
            limit,
            over: false,
        })
    }

    /// Reads what is there now, or at least enough to know that it is too much.
    fn read(&mut self, stop_when_over: bool) -> std::io::Result<()> {
        let mut part = [0; 16 * 1024];
        // Bounded: whoever writes may be as fast as this.
        for _ in 0..1024 {
            let Some(from) = &mut self.from else { break };
            match from.read(&mut part) {
                Ok(0) => self.from = None,
                Ok(n) => {
                    let room = self.limit - self.data.len();
                    self.data.extend_from_slice(&part[..n.min(room)]);
                    self.over |= n > room;
                    if self.over && stop_when_over {
                        break;
                    }
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

/// Runs the command to its end or to one of its limits, and then ends
/// everything that it started. The command's output must be piped.
pub fn capture(
    mut command: Command,
    timeout: Duration,
    grace: Duration,
    cancelled: &dyn Fn() -> bool,
) -> Result<Captured, String> {
    let mut child = command
        .spawn()
        .map_err(|e| format!("it can't be started: {e}"))?;
    let deadline = Instant::now() + timeout;
    let Some(process) = Process::find(child.id()) else {
        // It couldn't be stopped with what it started.
        let _ = child.kill();
        let _ = child.wait();
        return Err("/proc can't be read".into());
    };
    let mut watch = || -> std::io::Result<(End, Vec<u8>, Vec<u8>)> {
        let mut out = Pipe::new(child.stdout.take(), MAX_DETAILS)?;
        let mut err = Pipe::new(child.stderr.take(), MAX_ERRORS)?;
        let stopped = loop {
            out.read(true)?;
            err.read(false)?;
            if out.over {
                break Some(End::PrintedTooMuch);
            }
            // Not waited for yet, so that its number isn't used again before
            // the rest is stopped too.
            if !process.is_running() {
                break None;
            }
            if cancelled() {
                break Some(End::Cancelled);
            }
            if Instant::now() >= deadline {
                break Some(End::TimedOut);
            }
            let mut fds: Vec<PollFd> = Vec::new();
            fds.extend((out.from.as_ref()).map(|f| PollFd::new(f.as_fd(), PollFlags::POLLIN)));
            fds.extend((err.from.as_ref()).map(|f| PollFd::new(f.as_fd(), PollFlags::POLLIN)));
            match poll(&mut fds, PollTimeout::from(PAUSE)) {
                Err(e) if e != nix::errno::Errno::EINTR => return Err(e.into()),
                _ => {}
            }
        };
        process.stop(grace);
        let status = child.wait()?;
        let end = match stopped {
            Some(end) => end,
            None => {
                out.read(true)?;
                err.read(false)?;
                match out.over {
                    true => End::PrintedTooMuch,
                    false => End::Exited(runner::exit_code(status)),
                }
            }
        };
        Ok((end, out.data, err.data))
    };
    match watch() {
        Ok((end, stdout, stderr)) => Ok(Captured {
            end,
            stdout,
            stderr,
        }),
        Err(e) => {
            process.stop(grace);
            let _ = child.wait();
            Err(format!("its output can't be read: {e}"))
        }
    }
}

/// A folder that belongs to the preparation's account, for its plan. Removed
/// with everything in it when this is dropped.
pub struct PlanFolder {
    path: PathBuf,
    uid: u32,
}

impl PlanFolder {
    /// Makes the folder `id` in `parent`, which only root may be able to change.
    pub fn new(parent: &Path, id: &str, uid: u32, trusted_uid: u32) -> Result<Self, String> {
        let at = |p: &Path, e: String| format!("{}: {e}", p.display());
        // Others may pass through, but not look around.
        DirBuilder::new()
            .recursive(true)
            .mode(0o711)
            .create(parent)
            .map_err(|e| at(parent, e.to_string()))?;
        let parent = parent
            .canonicalize()
            .map_err(|e| at(parent, e.to_string()))?;
        only_changeable_by(&parent, trusted_uid)?;
        let path = parent.join(id);
        DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|e| at(&path, e.to_string()))?;
        let folder = Self { path, uid };
        nix::unistd::chown(&folder.path, Some(uid.into()), None)
            .map_err(|e| at(&folder.path, e.to_string()))?;
        Ok(folder)
    }

    pub fn plan(&self) -> PathBuf {
        self.path.join("plan")
    }

    /// Reads the plan once. What happens to the file later doesn't matter.
    pub fn read(&self) -> Result<Vec<u8>, String> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags((OFlag::O_NOFOLLOW | OFlag::O_NONBLOCK).bits())
            .open(self.plan())
            .map_err(|e| match e.kind() {
                ErrorKind::NotFound => "it wrote no plan".to_owned(),
                _ => format!("its plan can't be opened: {e}"),
            })?;
        let meta = file
            .metadata()
            .map_err(|e| format!("its plan can't be read: {e}"))?;
        // Not a link to a file that this service can read and the account can't.
        if !meta.is_file() || meta.uid() != self.uid || meta.nlink() != 1 {
            return Err("its plan is not a regular file of its own".into());
        }
        let mut data = Vec::new();
        file.take(MAX_PLAN + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("its plan can't be read: {e}"))?;
        if data.is_empty() {
            return Err("its plan is empty".into());
        }
        if data.len() as u64 > MAX_PLAN {
            return Err("its plan is larger than 64 MiB: split the change".into());
        }
        Ok(data)
    }
}

impl Drop for PlanFolder {
    fn drop(&mut self) {
        // Doesn't follow symlinks, also not ones that appear meanwhile.
        if let Err(e) = std::fs::remove_dir_all(&self.path) {
            eprintln!("can't remove {}: {e}", self.path.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    const SHORT: Duration = Duration::from_millis(300);
    const LONG: Duration = Duration::from_secs(20);

    fn run(script: &str, timeout: Duration, cancelled: bool) -> Captured {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", script])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // SAFETY: only setsid, as in the runner.
        unsafe { command.pre_exec(|| nix::unistd::setsid().map(drop).map_err(Into::into)) };
        capture(command, timeout, SHORT, &|| cancelled).unwrap()
    }

    #[test]
    fn output_and_exit_code_are_captured() {
        let c = run("echo out; echo err >&2; exit 3", LONG, false);
        assert_eq!(c.end, End::Exited(3));
        assert_eq!(
            (&c.stdout[..], &c.stderr[..]),
            (&b"out\n"[..], &b"err\n"[..])
        );
    }

    #[test]
    fn the_limits_hold() {
        let print = |n: usize| run(&format!("head -c {n} /dev/zero"), LONG, false);
        let fits = print(MAX_DETAILS);
        assert_eq!((fits.end, fits.stdout.len()), (End::Exited(0), MAX_DETAILS));
        assert_eq!(print(MAX_DETAILS + 1).end, End::PrintedTooMuch);
        let began = Instant::now();
        assert_eq!(run("cat /dev/zero", LONG, false).end, End::PrintedTooMuch);
        let much = run("head -c 9000000 /dev/zero >&2; echo x", LONG, false);
        assert_eq!((much.end, much.stderr.len()), (End::Exited(0), MAX_ERRORS));
        assert_eq!(run("sleep 60", SHORT, false).end, End::TimedOut);
        assert_eq!(run("sleep 60", LONG, true).end, End::Cancelled);
        assert!(began.elapsed() < LONG);
    }

    #[test]
    fn a_process_that_keeps_the_output_open_holds_nothing_up() {
        let began = Instant::now();
        // The second one gets away: another session, and its parent is gone.
        let c = run("echo x; sleep 60 & setsid sleep 3 & sleep 0.2", LONG, false);
        assert_eq!((c.end, &c.stdout[..]), (End::Exited(0), &b"x\n"[..]));
        assert!(began.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn only_a_file_of_its_own_is_a_plan() {
        let dir = tempfile::tempdir().unwrap();
        let me = nix::unistd::getuid().as_raw();
        let parent = dir.path().join("p");
        let folder = PlanFolder::new(&parent, "a", me, me).unwrap();
        let plan = folder.plan();
        assert!(folder.read().unwrap_err().contains("no plan"));
        std::os::unix::fs::symlink("/etc/passwd", &plan).unwrap();
        assert!(folder.read().is_err());
        std::fs::remove_file(&plan).unwrap();
        nix::unistd::mkfifo(&plan, nix::sys::stat::Mode::S_IRWXU).unwrap();
        assert!(folder.read().unwrap_err().contains("regular file"));
        std::fs::remove_file(&plan).unwrap();
        std::fs::write(&plan, "").unwrap();
        assert!(folder.read().unwrap_err().contains("empty"));
        std::fs::write(&plan, "p").unwrap();
        assert_eq!(folder.read().unwrap(), b"p");
        std::fs::hard_link(&plan, dir.path().join("other")).unwrap();
        assert!(folder.read().unwrap_err().contains("regular file"));
        std::fs::remove_file(dir.path().join("other")).unwrap();
        let file = std::fs::File::create(&plan).unwrap();
        file.set_len(MAX_PLAN + 1).unwrap();
        assert!(folder.read().unwrap_err().contains("64 MiB"));
        let someone = PlanFolder {
            path: folder.path.clone(),
            uid: me + 1,
        };
        assert!(someone.read().unwrap_err().contains("regular file"));
        std::mem::forget(someone);
        drop(folder);
        assert!(!parent.join("a").exists());
    }
}
