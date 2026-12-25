// SPDX-License-Identifier: Apache-2.0
//! Job files: commands that were approved once, with the few values that may
//! differ from run to run.
//!
//! A job file is as trusted as the config: only root can change it, and an
//! agent gets one installed only through a request that an admin approves.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::command::{changeable_file, hidden, interpreter, Target};
use crate::files::{sha256, trusted_path, write_atomic, SECURE_PATH};
use crate::protocol::MAX_SCRIPT;

/// The longest value of an input, in bytes.
const MAX_INPUT: usize = 1024;
const MAX_INPUTS: usize = 16;
const MAX_TIMEOUT: u64 = 86_400;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub name: String,
    pub description: String,
    /// The program, as an absolute path.
    pub executable: PathBuf,
    /// Its arguments.
    #[serde(default)]
    pub args: Vec<Arg>,
    /// The Linux accounts that may start it.
    pub accounts: Vec<String>,
    /// A run that takes longer is stopped.
    pub timeout_seconds: u64,
    /// The folder it runs in.
    #[serde(default = "default_cwd")]
    pub cwd: PathBuf,
    /// Every other file that the program reads or runs: scripts, configs. They
    /// are checked before each run.
    #[serde(default)]
    pub files: Vec<PathBuf>,
    #[serde(default)]
    pub inputs: BTreeMap<String, Input>,
}

/// One whole argument. An input can't be a part of one, by design.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Arg {
    Fixed(String),
    Input(InputArg),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InputArg {
    pub input: String,
}

/// Has either `choices` or a `pattern`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    /// A regular expression for the whole value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
}

fn default_cwd() -> PathBuf {
    "/".into()
}

/// Also what makes a job's name safe as a file name.
pub fn valid_name(name: &str) -> bool {
    let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
    !name.is_empty() && name.len() <= 64 && !name.starts_with('-') && name.chars().all(ok)
}

/// What holds for every value, whatever the job file says.
fn check_value(value: &str) -> Result<(), &'static str> {
    if value.is_empty() {
        return Err("it is empty");
    }
    if value.len() > MAX_INPUT {
        return Err("it is longer than 1024 bytes");
    }
    // The program would take it for an option.
    if value.starts_with('-') {
        return Err("it starts with -");
    }
    if !value.chars().all(|c| c == ' ' || c.is_ascii_graphic()) {
        return Err("it has a character that is not printable ASCII");
    }
    Ok(())
}

/// The pattern, for the whole value only.
fn whole(pattern: &str) -> Result<Regex, String> {
    // On its own first: `a)|(b` would get out of the group around it.
    Regex::new(pattern).map_err(|e| e.to_string())?;
    Regex::new(&format!(r"\A(?:{pattern})\z")).map_err(|e| e.to_string())
}

impl Input {
    fn validate(&self) -> Result<(), String> {
        match (&self.choices, &self.pattern) {
            (Some(choices), None) => {
                if choices.is_empty() {
                    return Err("choices is empty".into());
                }
                for choice in choices {
                    check_value(choice).map_err(|e| format!("the choice {choice:?}: {e}"))?;
                }
                Ok(())
            }
            (None, Some(pattern)) => whole(pattern).map(drop),
            _ => Err("it needs either choices or a pattern".into()),
        }
    }

    fn check(&self, value: &str) -> Result<(), String> {
        check_value(value)?;
        if let Some(choices) = &self.choices {
            return if choices.iter().any(|c| c == value) {
                Ok(())
            } else {
                Err(format!("{value:?} is not one of {}", choices.join(", ")))
            };
        }
        let pattern = self.pattern.as_deref().ok_or("it has no pattern")?;
        if whole(pattern)?.is_match(value) {
            Ok(())
        } else {
            Err(format!("{value:?} doesn't match {pattern} as a whole"))
        }
    }
}

impl Definition {
    pub fn parse(text: &str) -> Result<Self, String> {
        let job: Self = toml::from_str(text).map_err(|e| e.to_string())?;
        job.validate()?;
        Ok(job)
    }

    /// Parses a job file and checks everything but the values of its inputs.
    /// Returns the job and its program.
    pub fn check(text: &str, trusted_uid: u32) -> Result<(Self, Target), String> {
        let job = Self::parse(text)?;
        let fixed: Vec<String> = job
            .args
            .iter()
            .filter_map(|arg| match arg {
                Arg::Fixed(text) => Some(text.clone()),
                Arg::Input(_) => None,
            })
            .collect();
        let target = job.check_files(&fixed, trusted_uid)?;
        Ok((job, target))
    }

    fn validate(&self) -> Result<(), String> {
        if !valid_name(&self.name) {
            return Err(
                "name must be 1 to 64 lowercase letters, digits and -, and not start with -".into(),
            );
        }
        if self.description.trim().is_empty() || self.description.chars().any(hidden) {
            return Err("description must be one line of visible text".into());
        }
        // An admin reads these names in a warning, so they can't be sentences.
        let odd = |a: &String| a.is_empty() || a.chars().any(|c| c.is_whitespace() || hidden(c));
        if self.accounts.is_empty() || self.accounts.iter().any(odd) {
            return Err("accounts must list at least one account, by names without spaces".into());
        }
        if self.timeout_seconds == 0 || self.timeout_seconds > MAX_TIMEOUT {
            return Err(format!(
                "timeout_seconds must be between 1 and {MAX_TIMEOUT}"
            ));
        }
        for path in [&self.executable, &self.cwd].into_iter().chain(&self.files) {
            if !path.is_absolute() {
                return Err(format!("{} must be an absolute path", path.display()));
            }
        }
        if self.inputs.len() > MAX_INPUTS {
            return Err(format!("a job can have {MAX_INPUTS} inputs at most"));
        }
        for (name, input) in &self.inputs {
            let ok = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
            if name.is_empty() || name.len() > 64 || !name.chars().all(ok) {
                return Err(format!("the input name {name:?} is not valid"));
            }
            input.validate().map_err(|e| format!("input {name}: {e}"))?;
        }
        let mut used = HashSet::new();
        for arg in &self.args {
            match arg {
                Arg::Fixed(text) if text.contains('\0') => {
                    return Err("an argument contains a NUL character".into())
                }
                Arg::Fixed(_) => {}
                Arg::Input(arg) if self.inputs.contains_key(&arg.input) => {
                    used.insert(&arg.input);
                }
                Arg::Input(arg) => return Err(format!("there is no input {:?}", arg.input)),
            }
        }
        match self.inputs.keys().find(|name| !used.contains(name)) {
            Some(name) => Err(format!("the input {name} is not used in args")),
            None => Ok(()),
        }
    }

    /// The arguments with these inputs, each of them checked.
    pub fn fill(&self, inputs: &BTreeMap<String, String>) -> Result<Vec<String>, String> {
        if inputs.keys().any(|name| !self.inputs.contains_key(name)) {
            let names: Vec<&str> = self.inputs.keys().map(String::as_str).collect();
            return Err(match names.as_slice() {
                [] => "this job has no inputs".into(),
                names => format!("this job's inputs are {} and no others", names.join(", ")),
            });
        }
        for (name, input) in &self.inputs {
            let value = inputs
                .get(name)
                .ok_or_else(|| format!("the input {name} is missing"))?;
            input
                .check(value)
                .map_err(|e| format!("input {name}: {e}"))?;
        }
        Ok(self
            .args
            .iter()
            .map(|arg| match arg {
                Arg::Fixed(text) => text.clone(),
                Arg::Input(arg) => inputs[&arg.input].clone(),
            })
            .collect())
    }

    /// Checks that only root can change what a run uses: the program, what its
    /// `#!` line starts, the folder, the listed files, each file or folder that
    /// an argument names, and the folders programs are looked up in.
    pub fn check_files(&self, args: &[String], trusted_uid: u32) -> Result<Target, String> {
        let trusted = |path: &Path| {
            trusted_path(path, trusted_uid)
                .map_err(|e| format!("only root may be able to change what a job uses, but {e}"))
        };
        for dir in SECURE_PATH.split(':').map(Path::new) {
            if dir.exists() {
                trusted(dir)?;
            }
        }
        let cwd = trusted(&self.cwd)?;
        for file in &self.files {
            // A folder would say nothing about the files in it.
            if !trusted(file)?.is_file() {
                return Err(format!("{} is not a regular file", file.display()));
            }
        }
        let mut program = trusted(&self.executable)?;
        // The kernel follows a few of these too.
        for _ in 0..5 {
            let Some(line) = first_line(&program)? else {
                break;
            };
            let at = |e: String| format!("{}: {e}", program.display());
            // `env` itself, and then what it finds.
            let named = line.trim_start_matches("#!").split_whitespace().next();
            trusted(Path::new(named.unwrap_or_default()))?;
            let (next, _) = interpreter(&line).map_err(at)?;
            program = trusted(&next)?;
        }
        for arg in args {
            if let Some(why) = changeable_file(arg, &cwd, trusted_uid) {
                return Err(format!(
                    "only root may be able to change what a job uses, but {why}"
                ));
            }
        }
        Target::new(&self.executable, &cwd, trusted_uid)
    }
}

/// The `#!` line of a script, with its end. `None` for other programs.
fn first_line(program: &Path) -> Result<Option<String>, String> {
    let at = |e: String| format!("{}: {e}", program.display());
    // An agent may have named it, and merely opening a device such as
    // /dev/watchdog does something, while a FIFO would block.
    let meta = program.metadata().map_err(|e| at(e.to_string()))?;
    if !meta.is_file() {
        return Err(at("not a regular file".into()));
    }
    let mut head = Vec::new();
    std::fs::File::open(program)
        .and_then(|f| f.take(512).read_to_end(&mut head))
        .map_err(|e| at(e.to_string()))?;
    if !head.starts_with(b"#!") {
        return Ok(None);
    }
    let line = head.split(|b| *b == b'\n').next().unwrap_or_default();
    String::from_utf8(line.to_vec())
        .map(Some)
        .map_err(|_| at("its #! line is not valid UTF-8".into()))
}

/// A job file as it is on disk now.
pub struct Loaded {
    pub job: Definition,
    pub sha256: String,
    /// Differs after each installation, even of the same text.
    pub version: String,
}

pub fn path_of(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.toml"))
}

/// Reads the file of the job `name`, which only root may be able to change.
pub fn load(dir: &Path, name: &str, trusted_uid: u32) -> Result<Loaded, String> {
    let path = trusted_path(&path_of(dir, name), trusted_uid)?;
    let (text, meta) = read(&path)?;
    let job = Definition::parse(&text)?;
    if job.name != name {
        return Err(format!("the file {name}.toml has the job {}", job.name));
    }
    let sha256 = sha256(text.as_bytes());
    // Without the device number: on Btrfs it can change when the machine starts.
    let version = format!(
        "{sha256}:{}:{}.{}",
        meta.ino(),
        meta.ctime(),
        meta.ctime_nsec()
    );
    Ok(Loaded {
        job,
        sha256,
        version,
    })
}

fn read(path: &Path) -> Result<(String, std::fs::Metadata), String> {
    let at = |e: String| format!("{}: {e}", path.display());
    let file = std::fs::File::open(path).map_err(|e| at(e.to_string()))?;
    let meta = file.metadata().map_err(|e| at(e.to_string()))?;
    if !meta.is_file() {
        return Err(at("not a regular file".into()));
    }
    let mut data = Vec::new();
    file.take(MAX_SCRIPT as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| at(e.to_string()))?;
    if data.len() > MAX_SCRIPT {
        return Err(at("larger than 1 MiB".into()));
    }
    String::from_utf8(data)
        .map(|text| (text, meta))
        .map_err(|_| at("not valid UTF-8".into()))
}

/// The names of all job files. No folder means no jobs.
pub fn names(dir: &Path) -> Result<Vec<String>, String> {
    let at = |e: std::io::Error| format!("{}: {e}", dir.display());
    let entries = match std::fs::read_dir(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        entries => entries.map_err(at)?,
    };
    let mut names = Vec::new();
    for entry in entries {
        let name = entry.map_err(at)?.file_name();
        let name = name.to_str().and_then(|n| n.strip_suffix(".toml"));
        names.extend(name.filter(|n| valid_name(n)).map(str::to_owned));
    }
    names.sort();
    Ok(names)
}

/// Reads a job file from anywhere and checks everything but its inputs.
pub fn check(file: &Path, trusted_uid: u32) -> Result<(Definition, String), String> {
    let (text, _) = read(file)?;
    let (job, _) = Definition::check(&text, trusted_uid)?;
    Ok((job, text))
}

/// Adds the job in `file`, or replaces the one of the same name.
pub fn install(file: &Path, dir: &Path, trusted_uid: u32) -> Result<Definition, String> {
    let (job, text) = check(file, trusted_uid)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    trusted_path(dir, trusted_uid)?;
    let path = path_of(dir, &job.name);
    write_atomic(&path, text.as_bytes(), 0o644).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(job)
}

pub fn remove(name: &str, dir: &Path) -> Result<(), String> {
    if !valid_name(name) {
        return Err("that is not a job's name".into());
    }
    let path = path_of(dir, name);
    std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn me() -> u32 {
        nix::unistd::getuid().as_raw()
    }

    fn mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, PermissionsExt::from_mode(mode)).unwrap();
    }

    const JOB: &str = r#"
name = "deploy"
description = "Deploys a service"
executable = "/usr/bin/true"
args = ["--to", { input = "service" }, { input = "digest" }]
accounts = ["bot"]
timeout_seconds = 60

[inputs.service]
choices = ["web", "chat"]

[inputs.digest]
pattern = "sha256:[0-9a-f]{64}|latest"
"#;

    fn fill(job: &Definition, service: &str, digest: &str) -> Result<Vec<String>, String> {
        job.fill(&BTreeMap::from([
            ("service".to_owned(), service.to_owned()),
            ("digest".to_owned(), digest.to_owned()),
        ]))
    }

    #[test]
    fn each_input_fills_one_argument() {
        let job = Definition::parse(JOB).unwrap();
        let digest = format!("sha256:{}", "a1".repeat(32));
        assert_eq!(
            fill(&job, "web", &digest).unwrap(),
            ["--to", "web", &digest]
        );
        assert_eq!(fill(&job, "chat", "latest").unwrap()[2], "latest");
    }

    #[test]
    fn anything_else_is_refused() {
        let job = Definition::parse(JOB).unwrap();
        let digest = format!("sha256:{}", "a".repeat(64));
        for service in [
            "", "Web", "web ", "web chat", "web;id", "$(id)", "`id`", "web\n", "-web", "we",
        ] {
            assert!(fill(&job, service, &digest).is_err(), "{service:?}");
        }
        for bad in [
            &digest[1..],
            &digest[..70],
            &format!("{digest}a"),
            &format!("x{digest}"),
            &format!("{digest}\n"),
            &format!("{digest};id"),
            &format!("x\n{digest}\nx"),
            "latest2",
            "-latest",
        ] {
            assert!(fill(&job, "web", bad).is_err(), "{bad:?}");
        }
        assert!(job.fill(&BTreeMap::new()).unwrap_err().contains("missing"));
        let more = ["service", "digest", "x"].map(|n| (n.to_owned(), "latest".to_owned()));
        assert!(job.fill(&more.into()).unwrap_err().contains("no others"));
    }

    #[test]
    fn a_loose_pattern_still_refuses_options_and_odd_characters() {
        let job = Definition::parse(&JOB.replace("sha256:[0-9a-f]{64}|latest", "(?s).*")).unwrap();
        for bad in ["", "-x", "--x", "a\nb", "a\0", "a\u{202e}b", "٣"] {
            assert!(fill(&job, "web", bad).is_err(), "{bad:?}");
        }
        assert!(fill(&job, "web", &"x".repeat(MAX_INPUT)).is_ok());
        assert!(fill(&job, "web", &"x".repeat(MAX_INPUT + 1)).is_err());
        // Line by line is still the whole value.
        let job = Definition::parse(&JOB.replace("sha256:[0-9a-f]{64}|latest", "(?m)^a$")).unwrap();
        assert!(fill(&job, "web", "a").is_ok());
        assert!(fill(&job, "web", "a\nb").is_err());
    }

    #[test]
    fn malformed_job_files_are_refused() {
        for (from, to) in [
            ("\"deploy\"", "\"../deploy\""),
            ("\"deploy\"", "\"Deploy\""),
            ("\"deploy\"", "\"\""),
            ("Deploys a service", ""),
            ("Deploys a service", "a\\nb"),
            ("/usr/bin/true", "true"),
            ("[\"bot\"]", "[]"),
            ("[\"bot\"]", "[\"\"]"),
            ("[\"bot\"]", "[\"no one\"]"),
            ("[\"bot\"]", "[\"b\\u202Eot\"]"),
            ("= 60", "= 0"),
            ("= 60", "= 86401"),
            ("timeout_seconds = 60", ""),
            ("timeout_seconds", "cwd = \"x\"\ntimeout_seconds"),
            ("timeout_seconds", "files = [\"x\"]\ntimeout_seconds"),
            ("timeout_seconds", "ask_every_time = true\ntimeout_seconds"),
            ("{ input = \"digest\" }", "{ input = \"other\" }"),
            ("{ input = \"digest\" }", "\"x\""),
            ("{ input = \"digest\" }", "{ input = \"digest\", x = 1 }"),
            ("\"--to\"", "\"a\\u0000\""),
            ("[\"web\", \"chat\"]", "[]"),
            ("[\"web\", \"chat\"]", "[\"--web\"]"),
            ("[\"web\", \"chat\"]", "[\"web\"]\npattern = \"a\""),
            ("choices = [\"web\", \"chat\"]", ""),
            ("|latest", "("),
            // Would get out of the group that anchors it.
            ("|latest", ")|(?:latest"),
        ] {
            let text = JOB.replacen(from, to, 1);
            assert_ne!(text, JOB);
            assert!(Definition::parse(&text).is_err(), "{from} -> {to}");
        }
    }

    /// A job whose program is a script with a config, in folders of ours.
    fn on_disk() -> (tempfile::TempDir, PathBuf, Definition) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("bin/deep")).unwrap();
        std::fs::write(root.join("bin/deep/tool"), "#!/usr/bin/env sh\n").unwrap();
        mode(&root.join("bin/deep/tool"), 0o755);
        std::fs::write(root.join("conf"), "").unwrap();
        let job = Definition {
            executable: root.join("bin/deep/tool"),
            files: vec![root.join("conf")],
            ..Definition::parse(JOB).unwrap()
        };
        (dir, root, job)
    }

    fn refused(job: &Definition, args: &[&str]) -> String {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        job.check_files(&args, me()).unwrap_err()
    }

    #[test]
    fn files_and_folders_others_can_change_are_refused() {
        let (_dir, root, job) = on_disk();
        job.check_files(&[], me()).unwrap();
        for (path, usual) in [
            ("bin/deep/tool", 0o755),
            ("bin/deep", 0o755),
            ("bin", 0o755),
            ("conf", 0o644),
        ] {
            for open in [0o020, 0o002] {
                mode(&root.join(path), usual | open);
                assert!(refused(&job, &[]).contains("writable by others"), "{path}");
            }
            mode(&root.join(path), usual);
            job.check_files(&[], me()).unwrap();
        }
        // Someone else's.
        assert!(job.check_files(&[], me() + 1).is_err());
        std::fs::remove_file(root.join("conf")).unwrap();
        assert!(refused(&job, &[]).contains("conf"));
        std::fs::create_dir(root.join("conf")).unwrap();
        assert!(refused(&job, &[]).contains("regular file"));
    }

    #[test]
    fn symlinks_are_resolved_first() {
        let (_dir, root, mut job) = on_disk();
        std::fs::create_dir(root.join("open")).unwrap();
        std::fs::write(root.join("open/conf"), "").unwrap();
        symlink(root.join("open/conf"), root.join("link")).unwrap();
        job.files = vec![root.join("link")];
        job.check_files(&[], me()).unwrap();
        mode(&root.join("open"), 0o777);
        assert!(refused(&job, &[]).contains("writable by others"));
        // A good file behind a link that others can point elsewhere.
        symlink(root.join("conf"), root.join("open/good")).unwrap();
        job.files = vec![root.join("open/good")];
        assert!(refused(&job, &[]).contains("symlink"));
    }

    #[test]
    fn the_interpreter_the_folder_and_arguments_are_checked() {
        let (_dir, root, mut job) = on_disk();
        std::fs::create_dir(root.join("open")).unwrap();
        mode(&root.join("open"), 0o777);
        let open = root.join("open");
        for arg in [
            format!("--file={}/new", open.display()),
            open.display().to_string(),
        ] {
            assert!(refused(&job, &[&arg]).contains("by others"), "{arg}");
        }
        // Opening this one would block.
        let fifo = root.join("fifo");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();
        let usual = std::mem::replace(&mut job.executable, fifo);
        assert!(refused(&job, &[]).contains("not a regular file"));
        job.executable = usual;
        job.cwd = open.clone();
        assert!(refused(&job, &[]).contains("writable by others"));
        job.cwd = "/".into();
        std::fs::copy("/usr/bin/true", open.join("sh")).unwrap();
        let line = format!("#!{}/sh\n", open.display());
        std::fs::write(root.join("bin/deep/tool"), line).unwrap();
        assert!(refused(&job, &[]).contains("writable by others"));
    }

    #[test]
    fn installing_checks_and_replaces() {
        let (_dir, root, _) = on_disk();
        let (file, jobs) = (root.join("new.toml"), root.join("jobs"));
        assert_eq!(names(&jobs).unwrap(), [""; 0]);
        // The first line makes the file a script that installs itself.
        let text = format!("#!/usr/bin/workfort-sudo-approver install-job{JOB}");
        std::fs::write(&file, &text).unwrap();
        install(&file, &jobs, me()).unwrap();
        assert_eq!(names(&jobs).unwrap(), ["deploy"]);
        let first = load(&jobs, "deploy", me()).unwrap();
        install(&file, &jobs, me()).unwrap();
        let second = load(&jobs, "deploy", me()).unwrap();
        assert_eq!(first.sha256, second.sha256);
        assert_ne!(first.version, second.version);
        // Only what stays the same across a restart of the machine: the device
        // number (`st_dev`) may not on Btrfs.
        let meta = jobs.join("deploy.toml").metadata().unwrap();
        let (ino, s, ns) = (meta.ino(), meta.ctime(), meta.ctime_nsec());
        assert_eq!(second.version, format!("{}:{ino}:{s}.{ns}", second.sha256));

        std::fs::write(&file, text.replace("/usr/bin/true", "/no/such")).unwrap();
        assert!(install(&file, &jobs, me()).is_err());
        assert_eq!(load(&jobs, "deploy", me()).unwrap().sha256, first.sha256);

        std::fs::rename(jobs.join("deploy.toml"), jobs.join("other.toml")).unwrap();
        assert!(load(&jobs, "other", me()).is_err());
        mode(&jobs.join("other.toml"), 0o666);
        assert!(load(&jobs, "other", me()).is_err());
        assert!(remove("../new", &jobs).is_err());
        remove("other", &jobs).unwrap();
        assert_eq!(names(&jobs).unwrap(), [""; 0]);
    }

    #[test]
    fn the_example_in_the_docs_is_a_job_file() {
        let docs = include_str!("../../../docs/sudo-approver.md");
        let start = docs.find("#!/usr/bin/workfort-sudo-approver").unwrap();
        let text = docs[start..].split("```").next().unwrap();
        let job = Definition::parse(text).unwrap();
        assert_eq!(job.name, "deploy");
    }
}
