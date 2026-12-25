// SPDX-License-Identifier: Apache-2.0
//! Checks on files and directories.

use std::ffi::OsString;
use std::fs::{File, Metadata, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use nix::fcntl::OFlag;
use sha2::{Digest, Sha256};

/// Where commands without a slash are looked up, and the PATH they run with.
pub const SECURE_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// Fails when anyone but root (or `trusted_uid`) could change what `path`, a
/// path without symlinks, refers to: every part of it must belong to them and
/// not be writable by others. A sticky directory such as `/tmp` may be, because
/// others can't rename or remove what isn't theirs in it.
pub fn only_changeable_by(path: &Path, trusted_uid: u32) -> Result<(), String> {
    for part in path.ancestors() {
        let meta = part
            .symlink_metadata()
            .map_err(|e| format!("{}: {e}", part.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!("{} is a symlink", part.display()));
        }
        if meta.uid() != 0 && meta.uid() != trusted_uid {
            return Err(format!("{} doesn't belong to root", part.display()));
        }
        let sticky_dir = meta.is_dir() && meta.mode() & 0o1000 != 0 && part != path;
        if meta.mode() & 0o022 != 0 && !sticky_dir {
            return Err(format!("{} is writable by others", part.display()));
        }
    }
    Ok(())
}

/// Resolves the symlinks of `path` and fails when anyone but root could change
/// the result, or make `path` lead elsewhere.
pub fn trusted_path(path: &Path, trusted_uid: u32) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("{} is not an absolute path", path.display()));
    }
    let real = path
        .canonicalize()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    only_changeable_by(&real, trusted_uid)?;
    if others_can(path, trusted_uid).is_some() {
        return Err(format!(
            "others can point a symlink on the way to {} elsewhere",
            path.display()
        ));
    }
    Ok(real)
}

/// The names in `path`, the last one first.
fn parts(path: &Path) -> Vec<OsString> {
    let names = path.components().rev().filter_map(|c| match c {
        Component::Normal(name) => Some(name.to_owned()),
        Component::ParentDir => Some("..".into()),
        _ => None,
    });
    names.collect()
}

/// Follows `path`, an absolute path, and shows `visit` every place on the way,
/// symlinks included. What doesn't exist is taken as written. Returns where it
/// ends, or `None` when that can't be known: a link such as `/proc/self/cwd`
/// leads elsewhere for each process.
pub fn follow(path: &Path, mut visit: impl FnMut(&Path)) -> Option<PathBuf> {
    // Has no symlinks.
    let mut here = PathBuf::from("/");
    let mut rest = parts(path);
    let mut links = 0;
    while let Some(name) = rest.pop() {
        if name == ".." {
            here.pop();
            continue;
        }
        let next = here.join(&name);
        visit(&next);
        if !next.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
            here = next;
            continue;
        }
        links += 1;
        if links > 40 || of_a_process(&here) {
            return None;
        }
        let target = next.read_link().ok()?;
        if target.is_absolute() {
            here = PathBuf::from("/");
        }
        rest.extend(parts(&target));
    }
    Some(here)
}

/// Whether a folder is `/proc/<pid>` or in it.
fn of_a_process(dir: &Path) -> bool {
    dir.strip_prefix("/proc")
        .ok()
        .and_then(|p| p.iter().next()?.to_str())
        .is_some_and(|pid| pid.bytes().all(|b| b.is_ascii_digit()))
}

/// How others could still change what `path`, an absolute path, refers to:
/// "changed", or "created" when it doesn't exist yet. Every symlink on the way
/// counts too, because others may be able to point it elsewhere.
pub fn others_can(path: &Path, trusted_uid: u32) -> Option<&'static str> {
    let unsafe_dir = |dir: &Path| only_changeable_by(dir, trusted_uid).is_err();
    // Has no symlinks and exists.
    let mut here = PathBuf::from("/");
    let mut rest = parts(path);
    let mut links = 0;
    while let Some(name) = rest.pop() {
        if name == ".." {
            // Others could replace this folder with a symlink.
            if unsafe_dir(&here) {
                return Some("changed");
            }
            here.pop();
            continue;
        }
        let next = here.join(&name);
        let Ok(meta) = next.symlink_metadata() else {
            // `..` after a missing folder: where it leads isn't known yet.
            let unknown = rest.iter().any(|n| n == "..");
            return (unknown || unsafe_dir(&here)).then_some("created");
        };
        if !meta.is_symlink() {
            here = next;
            continue;
        }
        links += 1;
        let foreign = |m: &Metadata| m.uid() != 0 && m.uid() != trusted_uid;
        // In a sticky folder only its owner can replace a link of ours.
        let sticky = here
            .metadata()
            .is_ok_and(|m| m.mode() & 0o1000 != 0 && !foreign(&m));
        let folder = if sticky { here.parent() } else { Some(&*here) };
        if foreign(&meta) || links > 40 || folder.is_some_and(unsafe_dir) {
            return Some("changed");
        }
        let Ok(target) = next.read_link() else {
            return Some("changed");
        };
        if target.is_absolute() {
            here = PathBuf::from("/");
        }
        rest.extend(parts(&target));
    }
    unsafe_dir(&here).then_some("changed")
}

pub fn sha256(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 128 random bits as hex, from the kernel.
pub fn random_id() -> std::io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(hex(&bytes))
}

/// The SHA-256 of a regular file.
pub fn hash_file(path: &Path) -> Result<String, String> {
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    // Nonblocking, so that a FIFO can't hold the service up.
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags((OFlag::O_NONBLOCK | OFlag::O_NOFOLLOW).bits())
        .open(path)
        .map_err(at)?;
    if !file.metadata().map_err(at)?.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(at)?;
    Ok(hex(&hash.finalize()))
}

/// Finds the program `name` as a shell with `SECURE_PATH` in `cwd` would. The
/// result still contains symlinks.
pub fn find_program(name: &str, cwd: &Path) -> Result<PathBuf, String> {
    if name.is_empty() {
        return Err("the command is empty".into());
    }
    if name.contains('/') {
        return Ok(cwd.join(name));
    }
    SECURE_PATH
        .split(':')
        .map(|dir| Path::new(dir).join(name))
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
        })
        .ok_or_else(|| format!("{name}: command not found in {SECURE_PATH}"))
}

/// Writes a file so that after a crash there is either the old or the new one.
pub fn write_atomic(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("/"));
    let tmp = path.with_extension("tmp");
    match std::fs::remove_file(&tmp) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp)?;
    file.write_all(data)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)?;
    File::open(dir)?.sync_all()
}
