// SPDX-License-Identifier: Apache-2.0
//! A machine with made-up accounts and a stand-in for `sudo`, and a client for
//! the service's socket protocol.
#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use sudo_approver::accounts::{Account, Accounts};
use sudo_approver::config::Config;
use sudo_approver::server::connection;
use sudo_approver::service::Service;

// Far from the user IDs that real accounts get: some tests give the account that
// runs them (1001 on GitHub's runners) a made-up name next to these.
pub const ANN: u32 = 4_000_001;
pub const BEN: u32 = 4_000_002;
pub const BOT: u32 = 4_000_003;
pub const BOT2: u32 = 4_000_004;
pub const GUEST: u32 = 4_000_005;

pub type Table = Arc<Mutex<HashMap<u32, (&'static str, Vec<&'static str>)>>>;

pub struct FakeAccounts(Table);

impl Accounts for FakeAccounts {
    fn by_uid(&self, uid: u32) -> Result<Option<Account>, String> {
        let table = self.0.lock().unwrap();
        Ok(table.get(&uid).map(|(name, _)| Account {
            uid,
            name: name.to_string(),
        }))
    }
    fn by_name(&self, name: &str) -> Result<Option<Account>, String> {
        let table = self.0.lock().unwrap();
        Ok(table
            .iter()
            .find(|(_, a)| a.0 == name)
            .map(|(uid, _)| Account {
                uid: *uid,
                name: name.to_owned(),
            }))
    }
    fn groups(&self, account: &Account) -> Result<Vec<String>, String> {
        let table = self.0.lock().unwrap();
        let (_, groups) = table.get(&account.uid).ok_or("no such account")?;
        Ok(groups.iter().map(|g| g.to_string()).collect())
    }
    fn group_exists(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    /// Someone with the made-up group `has-key` has a login key.
    fn direct_use(&self, account: &Account) -> Vec<String> {
        let groups = self.groups(account).unwrap_or_default();
        let found = groups.contains(&"has-key".to_owned());
        found
            .then(|| "it has SSH keys".to_owned())
            .into_iter()
            .collect()
    }
}

/// One machine: its accounts and files stay when the service restarts.
pub struct Machine {
    pub dir: tempfile::TempDir,
    pub accounts: Table,
    pub extra: &'static str,
    pub repeat: Duration,
    pub service: Arc<Service>,
    /// The name of the folder with the service's state.
    state: &'static str,
}

pub fn me() -> u32 {
    nix::unistd::getuid().as_raw()
}

pub fn mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

impl Machine {
    pub fn new() -> Self {
        Self::with("", Duration::from_secs(60))
    }

    pub fn with(extra: &'static str, repeat: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let sudo = dir.path().join("sudo");
        std::fs::write(
            &sudo,
            "#!/bin/sh\nwhile [ \"$1\" != -- ]; do [ \"$1\" != -u ] || export RUN_AS=\"$2\"; shift; done\nshift\nexec \"$@\"\n",
        )
        .unwrap();
        mode(&sudo, 0o755);
        let accounts: Table = Arc::new(Mutex::new(HashMap::from([
            (0, ("root", vec!["root"])),
            (ANN, ("ann", vec!["ann", "wheel"])),
            (BEN, ("ben", vec!["ben", "wheel"])),
            (BOT, ("bot", vec!["bot"])),
            (BOT2, ("bot2", vec!["bot2"])),
            (GUEST, ("guest", vec!["guest"])),
        ])));
        let service = start(dir.path(), "state", &accounts, extra, repeat);
        Self {
            dir,
            accounts,
            extra,
            repeat,
            service,
            state: "state",
        }
    }

    pub fn restart(&mut self) {
        self.service = start(
            self.dir.path(),
            self.state,
            &self.accounts,
            self.extra,
            self.repeat,
        );
    }

    /// Restarts the service while it prepares a job. A real service is gone by
    /// then, but here its thread still waits for the preparation, and notes its
    /// end once the new service stops it. So the new one gets a copy of the
    /// state, which the old one can't change. Works once for each machine.
    pub fn restart_while_preparing(&mut self) {
        assert_eq!(self.state, "state");
        let copied = std::process::Command::new("cp")
            .arg("-a")
            .args([self.path("state"), self.path("state-copy")])
            .status()
            .unwrap();
        assert!(copied.success());
        self.state = "state-copy";
        self.restart();
    }

    /// A path in the machine's folder. `state` is what the service uses now.
    pub fn path(&self, name: &str) -> PathBuf {
        let dir = self.dir.path().canonicalize().unwrap();
        match Path::new(name).strip_prefix("state") {
            Ok(rest) if rest.as_os_str().is_empty() => dir.join(self.state),
            Ok(rest) => dir.join(self.state).join(rest),
            Err(_) => dir.join(name),
        }
    }

    pub fn connect(&self, uid: u32) -> Client {
        let (ours, theirs) = UnixStream::pair().unwrap();
        ours.set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let service = Arc::clone(&self.service);
        std::thread::spawn(move || connection(&service, uid, theirs));
        Client(BufReader::new(ours))
    }

    pub fn groups(&self, uid: u32, groups: Vec<&'static str>) {
        self.accounts.lock().unwrap().get_mut(&uid).unwrap().1 = groups;
    }

    /// A program that only the "root" of these tests can change.
    pub fn program(&self, name: &str, body: &str) -> String {
        let path = self.path(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        mode(&path, 0o755);
        path.to_str().unwrap().to_owned()
    }

    pub fn record(&self, id: &str) -> PathBuf {
        self.path(&format!("state/requests/{id}/request.json"))
    }

    pub fn set(&self, id: &str, field: &str, value: Value) {
        let mut r: Value =
            serde_json::from_slice(&std::fs::read(self.record(id)).unwrap()).unwrap();
        r[field] = value;
        std::fs::write(self.record(id), r.to_string()).unwrap();
    }

    pub fn set_phase(&self, id: &str, phase: &str) {
        self.set(id, "phase", json!(phase));
    }

    /// Makes the request look as if it was made long ago.
    pub fn age(&self, id: &str) {
        self.set(id, "created_at", json!("2026-01-01T00:00:00Z"));
    }
}

pub fn start(
    dir: &Path,
    state: &str,
    accounts: &Table,
    extra: &str,
    repeat: Duration,
) -> Arc<Service> {
    let dir = dir.canonicalize().unwrap();
    let file = dir.join("conf/my.toml");
    std::fs::create_dir_all(dir.join("conf")).unwrap();
    let text = format!(
        "admin_group = \"wheel\"\nagent_accounts = [\"bot\", \"bot2\"]\nstate_dir = {:?}\njobs_dir = {:?}\nplans_dir = {:?}\nsudo_path = {:?}\n{extra}",
        dir.join(state),
        dir.join("jobs"),
        dir.join("plans"),
        dir.join("sudo"),
    );
    std::fs::write(&file, text).unwrap();
    mode(&dir.join("conf"), 0o755);
    mode(&file, 0o644);
    let config = Config::load(&file, me()).unwrap();
    let accounts = Arc::new(FakeAccounts(Arc::clone(accounts)));
    let mut service = Service::new(config, "pc".into(), accounts, me()).unwrap();
    Arc::get_mut(&mut service).unwrap().repeat_finished = repeat;
    service
}

pub struct Client(pub BufReader<UnixStream>);

impl Client {
    pub fn send(&mut self, message: Value) {
        self.send_raw(format!("{message}\n").as_bytes());
    }
    pub fn send_raw(&mut self, line: &[u8]) {
        self.0.get_mut().write_all(line).unwrap();
    }
    /// The next message, or null once the connection is closed. The key that
    /// every admin gets first is left out; tests/remote.rs covers it.
    pub fn read(&mut self) -> Value {
        loop {
            let mut line = String::new();
            self.0.read_line(&mut line).expect("a message in time");
            let message = serde_json::from_str(&line).unwrap_or(Value::Null);
            if message["type"] != "device_key" {
                return message;
            }
        }
    }
    pub fn expect(&mut self, kind: &str) -> Value {
        let message = self.read();
        assert_eq!(message["type"], kind, "{message}");
        message
    }
    pub fn silent(&mut self) {
        let stream = self.0.get_ref();
        stream
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        let mut line = String::new();
        let mut read = self.0.read_line(&mut line);
        if line.contains("device_key") {
            line.clear();
            read = self.0.read_line(&mut line);
        }
        assert!(read.is_err(), "unexpected message: {line:?}");
        let stream = self.0.get_ref();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
    }
    pub fn ask(&mut self, message: Value) -> Value {
        self.send(message);
        self.read()
    }
    pub fn submit(&mut self, argv: &[&str]) -> String {
        self.submit_with(json!({ "argv": argv }))
    }
    pub fn submit_with(&mut self, mut fields: Value) -> String {
        fields["type"] = json!("submit");
        if fields["cwd"].is_null() {
            fields["cwd"] = json!("/");
        }
        let reply = self.ask(fields);
        assert_eq!(reply["type"], "submitted", "{reply}");
        reply["id"].as_str().unwrap().to_owned()
    }
    pub fn answer(&mut self, id: &str, decision: &str) {
        self.send(json!({ "type": "answer", "id": id, "decision": decision }));
    }
    pub fn wait(&mut self, id: &str) -> Value {
        self.ask(json!({ "type": "status", "id": id, "wait": true }))
    }
    pub fn state(&mut self, id: &str) -> String {
        let reply = self.ask(json!({ "type": "status", "id": id }));
        reply["state"].as_str().unwrap_or("none").to_owned()
    }
    pub fn output(&mut self, id: &str) -> Value {
        self.ask(json!({ "type": "output", "id": id, "stream": "stdout", "offset": 0 }))
    }
}

pub fn text(output: &Value) -> String {
    use base64::Engine;
    let data = output["data"]
        .as_str()
        .unwrap_or_else(|| panic!("{output}"));
    let data = base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap();
    String::from_utf8(data).unwrap()
}

// ---- A job that asks every time

/// Prints a preview and saves it as the plan.
pub const PREVIEW: &str = "echo \"$RUN_AS would change $1\" | tee \"$2\"";

impl Machine {
    /// Installs the job `up`: `prepare` gets the stack and where to save the
    /// plan, `apply` the stack and the plan.
    pub fn ask_job(&self, prepare: &str, apply: &str) {
        let account = ("preview", vec!["preview"]);
        assert_ne!(me(), 0, "these tests don't run as root");
        let before = self.accounts.lock().unwrap().insert(me(), account);
        assert!(
            before.is_none_or(|a| a.0 == "preview"),
            "a made-up account has the user ID of these tests"
        );
        let prepare = self.program("prepare", prepare);
        let apply = self.program("apply", apply);
        std::fs::write(self.path("Pulumi.yaml"), "x").unwrap();
        mode(&self.path("Pulumi.yaml"), 0o644);
        std::fs::create_dir_all(self.path("repo/src")).unwrap();
        for name in ["repo", "repo/src"] {
            mode(&self.path(name), 0o755);
        }
        for name in ["repo/index.ts", "repo/src/dns.ts"] {
            std::fs::write(self.path(name), "x").unwrap();
            mode(&self.path(name), 0o644);
        }
        self.install(&format!(
            r#"
name = "up"
description = "Deploys a stack"
executable = {apply:?}
args = [{{ input = "stack" }}, {{ saved_plan = true }}]
accounts = ["bot", "bot2"]
files = [{:?}]
folders = [{:?}]
timeout_seconds = 30
ask_every_time = true
[preparation]
account = "preview"
executable = {prepare:?}
args = [{{ input = "stack" }}, {{ saved_plan = true }}]
timeout_seconds = 30
[inputs.stack]
choices = ["dns", "ca"]
"#,
            self.path("Pulumi.yaml"),
            self.path("repo")
        ));
    }

    pub fn install(&self, text: &str) {
        std::fs::create_dir_all(self.path("jobs")).unwrap();
        let file = self.path("jobs/up.toml");
        let _ = std::fs::remove_file(&file);
        std::fs::write(&file, text).unwrap();
        mode(&file, 0o644);
    }

    pub fn edit_job(&self, from: &str, to: &str) {
        let text = std::fs::read_to_string(self.path("jobs/up.toml")).unwrap();
        assert!(text.contains(from), "{from}");
        self.install(&text.replacen(from, to, 1));
    }

    pub fn plan(&self, id: &str) -> std::path::PathBuf {
        self.path(&format!("state/job-runs/{id}/plan"))
    }

    /// Nothing of the plan is left, and the job never ran.
    pub fn nothing_left(&self, id: &str) {
        assert!(!self.plan(id).exists());
        let folders = std::fs::read_dir(self.path("plans"));
        assert_eq!(folders.map_or(0, |f| f.count()), 0);
        assert!(!self.path("applied").exists());
    }

    /// An `apply` that leaves what it got in the file `applied`.
    pub fn apply(&self) -> String {
        format!(
            "echo \"$RUN_AS $1 $(cat \"$2\")\" >> {}; echo done",
            self.path("applied").display()
        )
    }
}

impl Client {
    pub fn up(&mut self) -> Value {
        self.ask(json!({ "type": "job_start", "job": "up", "inputs": { "stack": "ca" } }))
    }
    pub fn asked(&mut self) -> String {
        let reply = self.up();
        assert_eq!(
            (&reply["type"], &reply["asks"]),
            (&json!("job_started"), &json!(true))
        );
        reply["id"].as_str().unwrap().to_owned()
    }
    /// Starts the job for an agent that is to be woken at its end.
    pub fn asked_for(&mut self, agent: &str) -> String {
        let reply = self.ask(json!({
            "type": "job_start", "job": "up", "inputs": { "stack": "ca" }, "notify_agent_id": agent,
        }));
        assert_eq!(reply["type"], "job_started", "{reply}");
        reply["id"].as_str().unwrap().to_owned()
    }
    /// Starts the job, and expects that it ends before anyone is asked.
    pub fn unprepared(&mut self, why: &str) -> String {
        let id = self.asked();
        let end = self.wait(&id);
        assert!(end["reason"].as_str().unwrap_or("").contains(why), "{end}");
        assert!(
            end["state"] == "not_run" || end["state"] == "timed_out",
            "{end}"
        );
        id
    }
}

/// The start of what an admin reads about the job `up` of `ask_job`.
pub const ABOUT: &str = "Job: up\nDescription: Deploys a stack\nInput stack: ca\nPreview made by the account: preview\nSHA-256 of the saved plan: ";
/// What separates it from the preview.
pub const PRINTED: &str = "\n\nWhat follows was printed by preview:\n\n";

/// The SHA-256 of the plan and the preview, as an admin reads them.
pub fn parts(request: &Value) -> (String, String) {
    let details = request["details"].as_str().unwrap();
    let rest = details.strip_prefix(ABOUT).expect(details);
    let (sha, preview) = rest.split_once(PRINTED).expect(details);
    (sha.to_owned(), preview.to_owned())
}
