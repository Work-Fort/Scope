// SPDX-License-Identifier: Apache-2.0
//! Folders that a job uses as a whole, such as a checkout.
//!
//! Only root may be able to change anything in them. One hash over everything
//! shows whether root did between the preview and the approved run.

use std::collections::BTreeMap;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::files::{hash_file, hex, trusted_path};

/// Fails when anyone but root can change something in one of the folders.
pub fn check(folders: &[PathBuf], trusted_uid: u32) -> Result<(), String> {
    walk_all(folders, trusted_uid, false).map(drop)
}

/// The same, and returns the SHA-256 of each folder: of the paths, types, modes,
/// link targets and contents in it. This reads every file, so hold no lock.
pub fn hash(folders: &[PathBuf], trusted_uid: u32) -> Result<BTreeMap<PathBuf, String>, String> {
    walk_all(folders, trusted_uid, true)
}

/// The folder itself, with its symlinks resolved.
pub fn resolve(folder: &Path, trusted_uid: u32) -> Result<PathBuf, String> {
    let real = trusted_path(folder, trusted_uid).map_err(only_root)?;
    if !real.is_dir() {
        return Err(format!("{} is not a folder", folder.display()));
    }
    Ok(real)
}

fn only_root(e: String) -> String {
    format!("only root may be able to change what a job uses, but {e}")
}

fn walk_all(
    folders: &[PathBuf],
    trusted_uid: u32,
    contents: bool,
) -> Result<BTreeMap<PathBuf, String>, String> {
    let real: Vec<PathBuf> = folders
        .iter()
        .map(|f| resolve(f, trusted_uid))
        .collect::<Result<_, _>>()?;
    folders
        .iter()
        .zip(&real)
        .map(|(named, folder)| {
            let sha = walk(folder, &real, trusted_uid, contents)?;
            Ok((named.clone(), sha))
        })
        .collect()
}

fn walk(
    folder: &Path,
    all: &[PathBuf],
    trusted_uid: u32,
    contents: bool,
) -> Result<String, String> {
    let mut hash = Sha256::new();
    // With its length, so that nothing can pass for the start of the next part.
    let mut add = |part: &[u8]| {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    };
    let mut left = vec![folder.to_owned()];
    while let Some(path) = left.pop() {
        let at = |e: std::io::Error| format!("{}: {e}", path.display());
        let meta = path.symlink_metadata().map_err(at)?;
        let kind = meta.file_type();
        if meta.uid() != 0 && meta.uid() != trusted_uid {
            return Err(only_root(format!(
                "{} doesn't belong to root",
                path.display()
            )));
        }
        // A symlink's own mode means nothing.
        if !kind.is_symlink() && meta.mode() & 0o022 != 0 {
            return Err(only_root(format!(
                "{} is writable by others",
                path.display()
            )));
        }
        let name = path.strip_prefix(folder).unwrap_or(&path);
        add(name.as_os_str().as_bytes());
        // The type is a part of the mode.
        add(&meta.mode().to_le_bytes());
        if kind.is_dir() {
            let entries = std::fs::read_dir(&path).map_err(at)?;
            let mut inside = entries
                .map(|entry| entry.map(|e| e.path()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(at)?;
            inside.sort_by(|a, b| b.cmp(a));
            left.extend(inside);
        } else if kind.is_file() {
            if contents {
                add(hash_file(&path)?.as_bytes());
            }
        } else if kind.is_symlink() {
            let target = path.read_link().map_err(at)?;
            let real = trusted_path(&path, trusted_uid).map_err(only_root)?;
            add(target.as_os_str().as_bytes());
            add(real.as_os_str().as_bytes());
            // What is in one of the folders is looked at there.
            if !all.iter().any(|f| real.starts_with(f)) {
                if !real.is_file() {
                    return Err(format!(
                        "{} leads to {}, which is not a file: list that folder in folders too",
                        path.display(),
                        real.display()
                    ));
                }
                if contents {
                    add(hash_file(&real)?.as_bytes());
                }
            }
        } else {
            return Err(format!(
                "{} is neither a file, a folder nor a symlink",
                path.display()
            ));
        }
    }
    Ok(hex(&hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn me() -> u32 {
        nix::unistd::getuid().as_raw()
    }

    fn mode(path: &Path, mode: u32) {
        fs::set_permissions(path, PermissionsExt::from_mode(mode)).unwrap();
    }

    fn checkout() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("repo");
        fs::create_dir_all(root.join("src/deep")).unwrap();
        for (name, text) in [("a", "1"), ("src/b", "2"), ("src/deep/c", "3")] {
            fs::write(root.join(name), text).unwrap();
            mode(&root.join(name), 0o644);
        }
        for name in ["", "src", "src/deep"] {
            mode(&root.join(name), 0o755);
        }
        symlink("src/b", root.join("link")).unwrap();
        (dir, root)
    }

    fn sha(root: &Path) -> String {
        let folders = [root.to_owned()];
        check(&folders, me()).unwrap();
        hash(&folders, me()).unwrap().remove(root).unwrap()
    }

    fn refused(root: &Path) -> String {
        let folders = [root.to_owned()];
        let why = hash(&folders, me()).unwrap_err();
        assert_eq!(check(&folders, me()).unwrap_err(), why);
        why
    }

    #[test]
    fn every_change_shows_and_undoing_it_too() {
        let (_dir, root) = checkout();
        let first = sha(&root);
        assert_eq!(sha(&root), first);
        type Step = fn(&Path);
        let steps: [(&str, Step, Step); 7] = [
            (
                "content",
                |r| fs::write(r.join("src/deep/c"), "4").unwrap(),
                |r| fs::write(r.join("src/deep/c"), "3").unwrap(),
            ),
            (
                "added",
                |r| fs::write(r.join("src/new"), "").unwrap(),
                |r| fs::remove_file(r.join("src/new")).unwrap(),
            ),
            (
                "empty folder",
                |r| fs::create_dir(r.join("src/new")).unwrap(),
                |r| fs::remove_dir(r.join("src/new")).unwrap(),
            ),
            (
                "removed",
                |r| fs::remove_file(r.join("a")).unwrap(),
                |r| fs::write(r.join("a"), "1").unwrap(),
            ),
            (
                "moved",
                |r| fs::rename(r.join("a"), r.join("src/a")).unwrap(),
                |r| fs::rename(r.join("src/a"), r.join("a")).unwrap(),
            ),
            (
                "mode",
                |r| mode(&r.join("a"), 0o755),
                |r| mode(&r.join("a"), 0o644),
            ),
            (
                "link",
                |r| {
                    fs::remove_file(r.join("link")).unwrap();
                    symlink("a", r.join("link")).unwrap();
                },
                |r| {
                    fs::remove_file(r.join("link")).unwrap();
                    symlink("src/b", r.join("link")).unwrap();
                },
            ),
        ];
        for (what, change, undo) in steps {
            change(&root);
            mode_of_new(&root);
            assert_ne!(sha(&root), first, "{what}");
            undo(&root);
            mode_of_new(&root);
            assert_eq!(sha(&root), first, "{what}");
        }
    }

    /// Whatever the umask of these tests is.
    fn mode_of_new(root: &Path) {
        for (name, usual) in [("src/new", 0o755), ("a", 0o644)] {
            let path = root.join(name);
            if path.metadata().is_ok_and(|m| m.mode() & 0o022 != 0) {
                mode(&path, usual);
            }
        }
    }

    #[test]
    fn one_entry_that_others_can_change_is_enough() {
        let (_dir, root) = checkout();
        for (name, usual) in [("src/deep/c", 0o644), ("src/deep", 0o755), ("", 0o755)] {
            for open in [0o020, 0o002] {
                mode(&root.join(name), usual | open);
                assert!(refused(&root).contains("writable by others"), "{name}");
            }
            // Others could add files here, sticky or not.
            if usual == 0o755 {
                mode(&root.join(name), 0o1777);
                assert!(refused(&root).contains("writable by others"), "{name}");
            }
            mode(&root.join(name), usual);
        }
        sha(&root);
        let someone_else = hash(std::slice::from_ref(&root), me() + 1);
        assert!(someone_else.unwrap_err().contains("belong to root"));
        nix::unistd::mkfifo(&root.join("fifo"), nix::sys::stat::Mode::S_IRWXU).unwrap();
        assert!(refused(&root).contains("neither a file"));
    }

    #[test]
    fn symlinks_lead_only_to_what_is_checked_too() {
        let (dir, root) = checkout();
        let outside = dir.path().canonicalize().unwrap().join("outside");
        fs::create_dir(&outside).unwrap();
        mode(&outside, 0o755);
        fs::write(outside.join("file"), "1").unwrap();
        mode(&outside.join("file"), 0o644);
        symlink(outside.join("file"), root.join("out")).unwrap();
        let before = sha(&root);
        fs::write(outside.join("file"), "2").unwrap();
        assert_ne!(sha(&root), before);
        mode(&outside.join("file"), 0o666);
        assert!(refused(&root).contains("writable by others"));
        mode(&outside.join("file"), 0o644);

        fs::remove_file(root.join("out")).unwrap();
        symlink(&outside, root.join("out")).unwrap();
        assert!(refused(&root).contains("list that folder"));
        let both = [root.clone(), outside.clone()];
        let before = hash(&both, me()).unwrap();
        fs::write(outside.join("file"), "3").unwrap();
        assert_ne!(hash(&both, me()).unwrap(), before);

        fs::remove_file(root.join("out")).unwrap();
        symlink(outside.join("missing"), root.join("out")).unwrap();
        refused(&root);
        fs::remove_file(root.join("out")).unwrap();
        // The folder may be named by a symlink, but it must be a folder.
        symlink(&root, outside.join("repo")).unwrap();
        sha(&outside.join("repo"));
        assert!(refused(&root.join("a")).contains("not a folder"));
    }
}
