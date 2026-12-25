// SPDX-License-Identifier: Apache-2.0
//! Starts commands through `sudo`, without a terminal: approved ones and jobs as
//! root, and the preparation of a job as its own account.

use std::fs::{File, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};

use nix::errno::Errno;
use nix::fcntl::OFlag;
use nix::sys::stat::Mode;

use crate::command::Target;
use crate::files::SECURE_PATH;
use crate::protocol::Stream;

pub struct Launch<'a> {
    pub sudo: &'a Path,
    /// The account it runs as.
    pub user: &'a str,
    pub target: &'a Target,
    pub args: &'a [String],
    /// The files for what it prints. `None`: pipes.
    pub output: Option<&'a dyn Fn(Stream) -> PathBuf>,
    /// Where the process leaves a copy of its `/proc/self/stat` before the
    /// program starts.
    pub process: Option<PathBuf>,
}

/// Everything that can still fail before the command starts.
pub fn command(launch: &Launch) -> Result<Command, String> {
    let target = launch.target;
    // Opened once, so that the folder that is checked is the one that is used.
    let cwd = OpenOptions::new()
        .read(true)
        .custom_flags((OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW).bits())
        .open(&target.cwd)
        .map_err(|e| format!("{}: {e}", target.cwd.display()))?;
    let meta = cwd.metadata().map_err(|e| e.to_string())?;
    if (meta.dev(), meta.ino()) != (target.cwd_dev, target.cwd_ino) {
        return Err(format!(
            "the folder {} changed after the request was made",
            target.cwd.display()
        ));
    }
    let create = |path: PathBuf| -> Result<File, String> {
        OpenOptions::new()
            .append(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("the output can't be stored: {e}"))
    };
    let process = launch.process.clone().map(create).transpose()?;
    let output = |stream: Stream| match launch.output {
        Some(path) => create(path(stream)).map(Stdio::from),
        None => Ok(Stdio::piped()),
    };
    let mut command = Command::new(launch.sudo);
    command
        // The command, not sudo, gets what follows `--`, and it is an absolute
        // path, so nothing in it is read as an option or a variable.
        .args(["-n", "-H", "-u", launch.user, "--"])
        .arg(&target.run_path)
        .args(launch.args)
        .env_clear()
        .env("PATH", SECURE_PATH)
        .env("USER", launch.user)
        .env("LOGNAME", launch.user)
        .env("SHELL", "/bin/sh")
        .env("LANG", "C.UTF-8")
        .stdin(Stdio::null())
        .stdout(output(Stream::Stdout)?)
        .stderr(output(Stream::Stderr)?);
    // `sudo -H` sets the account's own.
    if launch.user == "root" {
        command.env("HOME", "/root");
    }
    // SAFETY: only async-signal-safe calls between fork and exec; `cwd` and
    // `process` are moved into the closure and stay open until then.
    unsafe {
        command.pre_exec(move || {
            // A session of its own: no terminal, and no signals meant for us.
            nix::unistd::setsid()?;
            nix::unistd::fchdir(&cwd)?;
            nix::sys::stat::umask(Mode::from_bits_truncate(0o022));
            if let Some(file) = &process {
                let flags = OFlag::O_RDONLY | OFlag::O_CLOEXEC;
                let stat = nix::fcntl::open(c"/proc/self/stat", flags, Mode::empty())?;
                let mut text = [0; 2048];
                let n = nix::unistd::read(&stat, &mut text)?;
                if nix::unistd::write(file, &text[..n])? != n {
                    return Err(Errno::EIO.into());
                }
            }
            Ok(())
        });
    }
    Ok(command)
}

pub fn wait(mut child: Child) -> std::io::Result<i32> {
    child.wait().map(exit_code)
}

/// The exit code as a shell reports it.
pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or_default())
}
