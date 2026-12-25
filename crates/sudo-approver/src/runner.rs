// SPDX-License-Identifier: Apache-2.0
//! Runs an approved command as root, through `sudo`, without a terminal.

use std::fs::{File, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};

use nix::fcntl::OFlag;

use crate::files::SECURE_PATH;
use crate::protocol::Stream;
use crate::store::{Record, Store};

/// Everything that can still fail before the command starts.
pub fn command(record: &Record, store: &Store, sudo: &Path) -> Result<Command, String> {
    let target = &record.target;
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
    let output = |stream| -> Result<File, String> {
        OpenOptions::new()
            .append(true)
            .create_new(true)
            .mode(0o600)
            .open(store.output_path(&record.id, stream))
            .map_err(|e| format!("the output can't be stored: {e}"))
    };
    let mut command = Command::new(sudo);
    command
        // The command, not sudo, gets what follows `--`, and it is an absolute
        // path, so nothing in it is read as an option or a variable.
        .args(["-n", "-H", "-u", "root", "--"])
        .arg(&target.run_path)
        .args(&record.argv[1..])
        .env_clear()
        .env("PATH", SECURE_PATH)
        .env("HOME", "/root")
        .env("USER", "root")
        .env("LOGNAME", "root")
        .env("SHELL", "/bin/sh")
        .env("LANG", "C.UTF-8")
        .stdin(Stdio::null())
        .stdout(output(Stream::Stdout)?)
        .stderr(output(Stream::Stderr)?);
    // SAFETY: only async-signal-safe calls between fork and exec; `cwd` is
    // moved into the closure and stays open until then.
    unsafe {
        command.pre_exec(move || {
            // A session of its own: no terminal, and no signals meant for us.
            nix::unistd::setsid()?;
            nix::unistd::fchdir(&cwd)?;
            nix::sys::stat::umask(nix::sys::stat::Mode::from_bits_truncate(0o022));
            Ok(())
        });
    }
    Ok(command)
}

/// The exit code as a shell reports it.
pub fn wait(mut child: Child) -> std::io::Result<i32> {
    let status: ExitStatus = child.wait()?;
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or_default()))
}
