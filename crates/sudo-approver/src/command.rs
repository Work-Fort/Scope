// SPDX-License-Identifier: Apache-2.0
//! Works out what a request would run, what to warn about, and, once it is
//! approved, whether that is still the same.

use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::files::{find_program, hash_file, only_changeable_by, others_can};
use crate::job_file::Definition;
use crate::protocol::{Submit, MAX_ARGV, MAX_SCRIPT, SCRIPT_TOO_LONG};

/// The program and folder of a request, pinned to what they are now.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Target {
    /// The path that is run. It may be a symlink, because programs such as
    /// `modprobe` and `reboot` go by the name they are called with.
    pub run_path: PathBuf,
    /// The program file itself.
    pub executable: PathBuf,
    pub executable_sha256: String,
    pub cwd: PathBuf,
    pub cwd_dev: u64,
    pub cwd_ino: u64,
}

#[derive(Debug)]
pub struct Prepared {
    pub target: Target,
    /// Arguments between the program and a script's path (from its `#!` line).
    pub interpreter_arg: Option<String>,
    /// Everything after the program, or after the script's path.
    pub args: Vec<String>,
    pub warnings: Vec<String>,
    /// Whether the notification may offer Approve, the limit on length aside.
    pub plain: bool,
    /// The account that would prepare the job that this installs.
    pub preparation_account: Option<String>,
}

impl Target {
    pub fn new(run_path: &Path, cwd: &Path, trusted_uid: u32) -> Result<Self, String> {
        let (run_path, executable) = resolve(run_path, trusted_uid)?;
        let meta = cwd
            .metadata()
            .map_err(|e| format!("{}: {e}", cwd.display()))?;
        if !meta.is_dir() {
            return Err(format!("{} is not a directory", cwd.display()));
        }
        Ok(Self {
            executable_sha256: hash_file(&executable)?,
            run_path,
            executable,
            cwd: cwd.to_owned(),
            cwd_dev: meta.dev(),
            cwd_ino: meta.ino(),
        })
    }

    /// Fails when the program or the folder is no longer what was asked for.
    pub fn check_unchanged(&self, trusted_uid: u32) -> Result<(), String> {
        let now = Self::new(&self.run_path, &self.cwd, trusted_uid)?;
        if now.executable != self.executable || now.executable_sha256 != self.executable_sha256 {
            return Err(format!(
                "the program {} changed after the request was made",
                self.run_path.display()
            ));
        }
        let real_cwd = self.cwd.canonicalize().map_err(|e| e.to_string())?;
        if now != *self || real_cwd != self.cwd {
            return Err(format!(
                "the folder {} changed after the request was made",
                self.cwd.display()
            ));
        }
        Ok(())
    }
}

/// The path to run and the file it leads to. Refuses a program that anyone but
/// root can change: it could be swapped after the check and before it runs.
fn resolve(path: &Path, trusted_uid: u32) -> Result<(PathBuf, PathBuf), String> {
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    let executable = path.canonicalize().map_err(at)?;
    only_changeable_by(&executable, trusted_uid).map_err(|e| {
        format!("only root may be able to change the program, but {e}. For a script of your own, use --script")
    })?;
    let meta = executable.metadata().map_err(at)?;
    if !meta.is_file() || meta.mode() & 0o111 == 0 {
        return Err(format!("{} is not a program", executable.display()));
    }
    utf8(&executable)?;
    let run_path = trusted_alias(path, trusted_uid).unwrap_or_else(|| executable.clone());
    utf8(&run_path)?;
    Ok((run_path, executable))
}

/// `path` with its folder resolved, when only root can change each symlink on
/// the way to the program.
fn trusted_alias(path: &Path, trusted_uid: u32) -> Option<PathBuf> {
    let mut next = path.to_owned();
    let mut alias = None;
    for _ in 0..40 {
        let dir = next.parent()?.canonicalize().ok()?;
        only_changeable_by(&dir, trusted_uid).ok()?;
        let here = dir.join(next.file_name()?);
        alias.get_or_insert_with(|| here.clone());
        match here.read_link() {
            Ok(target) => next = dir.join(target),
            Err(_) => return alias,
        }
    }
    None
}

fn utf8(path: &Path) -> Result<&str, String> {
    path.to_str()
        .ok_or_else(|| format!("{} is not valid UTF-8", path.display()))
}

/// Whether this can be the ID of an agent to wake. Flow knows whether it is one.
pub fn check_agent_id(id: &str) -> Result<(), String> {
    let ok = |c: char| c.is_ascii_alphanumeric() || "_-.:".contains(c);
    if id.is_empty() || id.len() > 128 || !id.chars().all(ok) {
        return Err("the agent ID to notify is not valid".into());
    }
    Ok(())
}

/// Checks a submission. Runs as root on what an agent sent, so it reads only
/// programs (which must be root's own regular files) and file metadata.
pub fn prepare(submit: &Submit, trusted_uid: u32) -> Result<Prepared, String> {
    if submit.argv.iter().map(|a| a.len() + 1).sum::<usize>() > MAX_ARGV {
        return Err(format!("the command is longer than {MAX_ARGV} bytes"));
    }
    if submit.argv.iter().any(|a| a.contains('\0')) || submit.cwd.contains('\0') {
        return Err("the command contains a NUL character".into());
    }
    if let Some(id) = &submit.notify_agent_id {
        check_agent_id(id)?;
    }
    if !submit.cwd.starts_with('/') {
        return Err("the folder must be an absolute path".into());
    }
    let cwd = Path::new(&submit.cwd)
        .canonicalize()
        .map_err(|e| format!("{}: {e}", submit.cwd))?;
    utf8(&cwd)?;

    let mut warnings = Vec::new();
    let (program, interpreter_arg, args) = match &submit.script {
        Some(script) => {
            let (program, arg) = interpreter(script)?;
            if script.chars().any(|c| hidden(c) && !"\n\t".contains(c)) {
                warnings.push("The script contains control or invisible characters".to_owned());
            }
            (program, arg, submit.argv.clone())
        }
        None => {
            let (name, args) = submit.argv.split_first().ok_or("the command is empty")?;
            (find_program(name, &cwd)?, None, args.to_vec())
        }
    };
    let target = Target::new(&program, &cwd, trusted_uid)?;
    let mut preparation_account = None;
    match &submit.script {
        Some(script) if is_approver(&target) => {
            let action = interpreter_arg.as_deref();
            let (job, about) = job_warnings(script, action, &args, trusted_uid)?;
            warnings.extend(about);
            preparation_account = job.preparation.map(|p| p.account);
        }
        Some(_) => {}
        None => {
            warnings.extend(program_warning(&target));
            // With a warning it takes a look in Review: a job is never switched
            // on from a notification.
            if is_approver(&target) && args.iter().any(|a| a == "job-on") {
                warnings.push("This switches a fixed job back on, so that the accounts in its file can start it again".into());
            }
        }
    }
    if args.iter().any(|a| a.chars().any(hidden)) || submit.cwd.chars().any(hidden) {
        warnings.push("The command contains control or invisible characters".to_owned());
    }
    if others_can(&cwd, trusted_uid).is_some() {
        warnings.push(format!(
            "The folder {:?} can be changed by others until the command runs, and programs may read settings from it",
            utf8(&cwd)?
        ));
    }
    for arg in &args {
        warnings.extend(changeable_file(arg, &cwd, trusted_uid));
    }
    let printable = |s: &str| s.chars().all(|c| c == ' ' || c.is_ascii_graphic());
    let plain = submit.script.is_none()
        && warnings.is_empty()
        && args.iter().all(|a| printable(a))
        && printable(utf8(&target.run_path)?)
        && printable(utf8(&target.executable)?)
        && printable(utf8(&cwd)?);
    Ok(Prepared {
        target,
        interpreter_arg,
        args,
        warnings,
        plain,
        preparation_account,
    })
}

/// The program and argument of a script's `#!` line, as the kernel reads it.
pub fn interpreter(script: &str) -> Result<(PathBuf, Option<String>), String> {
    if script.len() > MAX_SCRIPT {
        return Err(format!("the script is {SCRIPT_TOO_LONG}"));
    }
    if script.contains('\0') {
        return Err("the script contains a NUL character".into());
    }
    let line = script
        .strip_prefix("#!")
        .and_then(|s| s.split('\n').next())
        .ok_or("the script must start with a #! line, such as #!/bin/bash")?;
    if line.len() > 250 || line.chars().any(|c| hidden(c) && c != '\t') {
        return Err("the script's #! line is too long or has a control character".into());
    }
    let line = line.trim_matches([' ', '\t']);
    let (program, arg) = match line.split_once([' ', '\t']) {
        Some((p, a)) => (p, Some(a.trim_start_matches([' ', '\t']).to_owned())),
        None => (line, None),
    };
    if !program.starts_with('/') {
        return Err("the script's #! line must name an absolute path".into());
    }
    // `env` would only be a detour, and hide which program runs.
    if Path::new(program).file_name().is_some_and(|n| n == "env") {
        let name = arg.unwrap_or_default();
        if name.is_empty() || name.starts_with('-') || name.contains(['=', ' ', '\t', '/']) {
            return Err("after #!/usr/bin/env, only the name of a program is supported".into());
        }
        return Ok((find_program(&name, Path::new("/"))?, None));
    }
    Ok((program.into(), arg))
}

/// Characters that don't show, or change how the text around them shows.
pub fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
            | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}'
            | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
}

const SHELLS: &[&str] = &[
    "sh",
    "bash",
    "dash",
    "zsh",
    "fish",
    "ksh",
    "mksh",
    "ash",
    "csh",
    "tcsh",
    "nu",
    "pwsh",
    "busybox",
    "toybox",
    "python",
    "perl",
    "ruby",
    "node",
    "nodejs",
    "deno",
    "bun",
    "lua",
    "luajit",
    "php",
    "tclsh",
    "expect",
    "awk",
    "gawk",
    "mawk",
    "nawk",
    "guile",
    "osascript",
];
const EDITORS: &[&str] = &[
    "vi",
    "vim",
    "nvim",
    "view",
    "vimdiff",
    "ex",
    "ed",
    "red",
    "nano",
    "rnano",
    "pico",
    "emacs",
    "emacsclient",
    "micro",
    "hx",
    "helix",
    "kak",
    "joe",
    "mcedit",
    "visudo",
    "vipw",
    "vigr",
    "sudoedit",
    "less",
    "more",
    "most",
    "man",
];
const LAUNCHERS: &[&str] = &[
    "env",
    "xargs",
    "find",
    "fd",
    "parallel",
    "sudo",
    "su",
    "doas",
    "pkexec",
    "run0",
    "runuser",
    "setpriv",
    "nohup",
    "setsid",
    "timeout",
    "nice",
    "ionice",
    "chrt",
    "taskset",
    "stdbuf",
    "time",
    "flock",
    "watch",
    "script",
    "systemd-run",
    "chroot",
    "unshare",
    "nsenter",
    "ssh",
    "gdb",
    "strace",
    "ltrace",
    "make",
    "git",
    "tar",
    "docker",
    "podman",
    "crontab",
    "at",
    "batch",
];

const APPROVER: &str = "workfort-sudo-approver";

/// Whether this is the program that installs jobs, by either of its names.
fn is_approver(target: &Target) -> bool {
    [&target.run_path, &target.executable]
        .iter()
        .any(|p| p.file_name().is_some_and(|n| n == APPROVER))
}

/// What an admin must know before approving a script that installs itself as a
/// job. Fails when it couldn't be installed, so that nobody approves it in vain.
fn job_warnings(
    script: &str,
    action: Option<&str>,
    args: &[String],
    trusted_uid: u32,
) -> Result<(Definition, Vec<String>), String> {
    if action != Some("install-job") || !args.is_empty() {
        return Err(format!(
            "a script for {APPROVER} must be a job file with install-job in its #! line, and takes no arguments"
        ));
    }
    let (job, target) = Definition::check(script, trusted_uid)
        .map_err(|e| format!("the job file can't be installed: {e}"))?;
    let accounts = job.accounts.join(", ");
    let mut warnings = vec![if job.ask_every_time {
        format!(
            "This installs the job {}. {accounts} can then ask to run it as root, and an admin approves each run",
            job.name
        )
    } else {
        format!(
            "This installs the job {}. {accounts} can then run it as root at any time, without asking",
            job.name
        )
    }];
    if let Some(preparation) = &job.preparation {
        warnings.push(format!(
            "The job's preparation runs as {} at any time, without asking, and says what the admin sees",
            preparation.account
        ));
    }
    warnings.extend(program_warning(&target).map(|w| format!("The job's program {w}")));
    Ok((job, warnings))
}

/// Warns about a program that can do anything, whatever the command looks like.
fn program_warning(target: &Target) -> Option<String> {
    [&target.run_path, &target.executable].iter().find_map(|p| {
        let name = p.file_name()?.to_str()?;
        // python3.13 -> python
        let base = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-');
        let is = |list: &[&str]| list.contains(&name) || list.contains(&base);
        if name == APPROVER {
            Some(format!(
                "{name} can change which jobs run as root without asking"
            ))
        } else if is(SHELLS) {
            Some(format!(
                "{name} is a shell or interpreter: it can run anything"
            ))
        } else if is(EDITORS) {
            Some(format!(
                "{name} is an editor or viewer: it can start other programs"
            ))
        } else if is(LAUNCHERS) {
            Some(format!("{name} can start other programs"))
        } else {
            None
        }
    })
}

/// Warns about an argument naming a file that others can still change or create
/// after an admin has read the command.
pub fn changeable_file(arg: &str, cwd: &Path, trusted_uid: u32) -> Option<String> {
    let mut seen = HashSet::new();
    paths_in(arg).into_iter().find_map(|name| {
        if name.is_empty() || !seen.insert(name) {
            return None;
        }
        let how = others_can(&cwd.join(name), trusted_uid)?;
        // A plain word is rarely a file: it counts only if there is one.
        if how == "created" && !name.contains('/') {
            return None;
        }
        Some(format!(
            "{name:?} can be {how} by others until the command runs"
        ))
    })
}

/// Everything in an argument that a program could take for a path, such as in
/// `--file=x`, `-f/x`, `@/x`, `file:///x` and `/x:/y`.
fn paths_in(arg: &str) -> Vec<&str> {
    let separators = |c: char| c.is_whitespace() || "=:,;@'\"".contains(c);
    let mut found = Vec::new();
    for part in std::iter::once(arg).chain(arg.split(separators)) {
        found.push(part);
        found.extend(part.find('/').map(|at| &part[at..]));
        // -fNAME
        let mut chars = part.chars();
        if chars.next() == Some('-') && chars.next().is_some_and(|c| c != '-') {
            found.push(chars.as_str());
        }
    }
    found
}

/// The command as one line, quoted for a shell. Only to measure and show it.
pub fn one_line(argv: &[String]) -> String {
    let quote = |a: &String| {
        let safe = |c: char| c.is_ascii_alphanumeric() || "_-./:=@%+,".contains(c);
        if !a.is_empty() && a.chars().all(safe) {
            a.clone()
        } else {
            format!("'{}'", a.replace('\'', "'\\''"))
        }
    };
    argv.iter().map(quote).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn me() -> u32 {
        nix::unistd::getuid().as_raw()
    }

    fn cmd(argv: &[&str]) -> Submit {
        Submit {
            argv: argv.iter().map(|s| s.to_string()).collect(),
            cwd: "/".into(),
            ..Submit::default()
        }
    }

    fn script(text: &str) -> Submit {
        Submit {
            script: Some(text.into()),
            ..cmd(&[])
        }
    }

    #[test]
    fn plain_commands_may_be_approved_inline() {
        let p = prepare(&cmd(&["true", "a b"]), me()).unwrap();
        assert!(p.plain, "{p:?}");
        assert!(p.target.run_path.is_absolute());
        for argv in [
            vec!["bash", "-c", "true"],
            vec!["env", "true"],
            vec!["true", "a\nb"],
            vec!["true", "a\u{202e}b"],
            vec!["true", "п"],
        ] {
            assert!(!prepare(&cmd(&argv), me()).unwrap().plain, "{argv:?}");
        }
    }

    #[test]
    fn warnings_name_the_reason() {
        let warn = |argv: &[&str]| prepare(&cmd(argv), me()).unwrap().warnings.join("; ");
        assert!(warn(&["sh", "-c", "x"]).contains("shell"));
        assert!(warn(&["find", "/", "-delete"]).contains("other programs"));
        assert!(warn(&["true", "a\u{200b}"]).contains("invisible"));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("f");
        std::fs::write(&file, "").unwrap();
        std::fs::set_permissions(&file, PermissionsExt::from_mode(0o666)).unwrap();
        let name = file.to_str().unwrap();
        assert!(warn(&["true", name]).contains("can be changed"));
        assert!(warn(&["true", &format!("--from={name}")]).contains("can be changed"));
    }

    /// A folder that anyone can write to, and its path.
    fn open_folder() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), PermissionsExt::from_mode(0o777)).unwrap();
        let path = dir.path().canonicalize().unwrap();
        (dir, path.to_str().unwrap().to_owned())
    }

    fn file_warning(arg: &str) -> String {
        let p = prepare(&cmd(&["true", arg]), me()).unwrap();
        assert_eq!(p.plain, p.warnings.is_empty(), "{arg}: {p:?}");
        p.warnings.join("; ")
    }

    #[test]
    fn a_file_that_does_not_exist_yet_is_warned_about() {
        let (_dir, open) = open_folder();
        for name in ["x.conf", "no/such/folder/x.conf", "no/../../x.conf"] {
            let text = file_warning(&format!("{open}/{name}"));
            assert!(text.contains("can be created"), "{name}: {text}");
        }
        // Anyone can create files in a sticky folder too.
        assert!(file_warning("/tmp/no-such-file-here").contains("can be created"));
        for safe in ["/etc/no-such-file", "no/such", "s/a/b/", "restart"] {
            assert_eq!(file_warning(safe), "", "{safe}");
        }
    }

    #[test]
    fn a_path_inside_an_argument_is_warned_about() {
        let (_dir, open) = open_folder();
        std::fs::write(format!("{open}/there"), "").unwrap();
        for file in ["there", "missing"] {
            let path = format!("{open}/{file}");
            let relative = &path[1..];
            for arg in [
                format!("-f{path}"),
                format!("-f{relative}"),
                format!("@{path}"),
                format!("@{relative}"),
                format!("file://{path}"),
                format!("--from={path}"),
                format!("--from=@{relative}"),
                format!("/etc/hosts:{path}"),
                format!("ssh -i {path}"),
            ] {
                assert!(file_warning(&arg).contains("by others"), "{arg}");
            }
        }
        assert_eq!(file_warning("-f/etc/hosts"), "");
    }

    #[test]
    fn a_symlink_others_can_repoint_is_warned_about() {
        let (_dir, open) = open_folder();
        let link = format!("{open}/link");
        std::os::unix::fs::symlink("/etc/passwd", &link).unwrap();
        assert!(file_warning(&link).contains("can be changed"));
        // The folder before `..` could become a link.
        std::fs::create_dir(format!("{open}/dir")).unwrap();
        assert!(file_warning(&format!("{open}/dir/../../../etc/hosts")).contains("can be changed"));
        // A safe link to a file that others can create.
        let safe = tempfile::tempdir().unwrap();
        let link = safe.path().canonicalize().unwrap().join("link");
        std::os::unix::fs::symlink(format!("{open}/missing"), &link).unwrap();
        assert!(file_warning(link.to_str().unwrap()).contains("can be created"));
        let link = safe.path().canonicalize().unwrap().join("fine");
        std::os::unix::fs::symlink("/etc/passwd", &link).unwrap();
        assert_eq!(file_warning(link.to_str().unwrap()), "");
    }

    #[test]
    fn a_folder_others_can_change_is_warned_about() {
        let (_dir, open) = open_folder();
        for submit in [cmd(&["true"]), script("#!/bin/sh\ntrue\n")] {
            let p = prepare(
                &Submit {
                    cwd: open.clone(),
                    ..submit
                },
                me(),
            )
            .unwrap();
            assert!(p.warnings.join("; ").contains("The folder"), "{p:?}");
            assert!(!p.plain);
        }
        assert!(prepare(&cmd(&["true"]), me()).unwrap().plain);
    }

    #[test]
    fn a_program_others_can_change_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tool");
        std::fs::write(&file, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&file, PermissionsExt::from_mode(0o777)).unwrap();
        let name = file.to_str().unwrap();
        assert!(prepare(&cmd(&[name]), me())
            .unwrap_err()
            .contains("--script"));
        std::fs::set_permissions(&file, PermissionsExt::from_mode(0o755)).unwrap();
        assert!(prepare(&cmd(&[name]), me()).is_ok());
    }

    #[test]
    fn a_symlink_keeps_the_name_it_is_called_by() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().canonicalize().unwrap();
        let link = dir.join("applet");
        std::os::unix::fs::symlink("/usr/bin/true", &link).unwrap();
        let t = prepare(&cmd(&[link.to_str().unwrap()]), me())
            .unwrap()
            .target;
        assert_eq!(t.run_path, link);
        assert_eq!(
            t.executable,
            Path::new("/usr/bin/true").canonicalize().unwrap()
        );
        // Others could point this one elsewhere, so the program itself is run.
        std::fs::set_permissions(&dir, PermissionsExt::from_mode(0o777)).unwrap();
        let t = prepare(&cmd(&[link.to_str().unwrap()]), me())
            .unwrap()
            .target;
        assert_eq!(t.run_path, t.executable);
    }

    #[test]
    fn scripts_need_a_clear_interpreter() {
        let p = prepare(&script("#!/usr/bin/env bash\ntrue\n"), me()).unwrap();
        assert!(p.target.run_path.ends_with("bash"));
        assert!(!p.plain);
        let p = prepare(&script("#! /bin/sh  -e u\ntrue"), me()).unwrap();
        assert_eq!(p.interpreter_arg.as_deref(), Some("-e u"));
        for bad in [
            "",
            "true",
            "#!bash\n",
            "#!/bin/sh\r\n",
            "#!/usr/bin/env -S sh -e\n",
            "#!/bin/sh\n\0",
        ] {
            assert!(prepare(&script(bad), me()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_script_over_the_limit_is_refused() {
        let start = "#!/bin/sh\n";
        let fits = format!("{start}{}", "#".repeat(1024 * 1024 - start.len()));
        assert!(prepare(&script(&fits), me()).is_ok());
        let error = prepare(&script(&format!("{fits}#")), me()).unwrap_err();
        assert!(
            error.contains("1 MiB") && error.contains("split"),
            "{error}"
        );
    }

    #[test]
    fn refuses_malformed_submissions() {
        assert!(prepare(&cmd(&[]), me()).is_err());
        assert!(prepare(&cmd(&[""]), me()).is_err());
        assert!(prepare(&cmd(&["true", "a\0b"]), me()).is_err());
        assert!(prepare(&cmd(&["no-such-program-here"]), me()).is_err());
        let long = "x".repeat(MAX_ARGV);
        assert!(prepare(&cmd(&["true", &long]), me()).is_err());
        for (cwd, agent) in [
            ("relative", "a"),
            ("/no/such", "a"),
            ("/", "a b"),
            ("/", ""),
        ] {
            let s = Submit {
                cwd: cwd.into(),
                notify_agent_id: Some(agent.into()),
                ..cmd(&["true"])
            };
            assert!(prepare(&s, me()).is_err(), "{cwd} {agent}");
        }
    }
}
