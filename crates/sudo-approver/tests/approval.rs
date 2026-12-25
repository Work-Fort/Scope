// SPDX-License-Identifier: Apache-2.0
//! The service over its socket protocol, with made-up accounts and a stand-in
//! for `sudo`, so that this runs without root.
#![cfg(target_os = "linux")]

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

const ANN: u32 = 1001;
const BEN: u32 = 1002;
const BOT: u32 = 2001;
const BOT2: u32 = 2002;
const GUEST: u32 = 3001;

type Table = Arc<Mutex<HashMap<u32, (&'static str, Vec<&'static str>)>>>;

struct FakeAccounts(Table);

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
}

/// One machine: its accounts and files stay when the service restarts.
struct Machine {
    dir: tempfile::TempDir,
    accounts: Table,
    extra: &'static str,
    repeat: Duration,
    service: Arc<Service>,
}

fn me() -> u32 {
    nix::unistd::getuid().as_raw()
}

fn mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

impl Machine {
    fn new() -> Self {
        Self::with("", Duration::from_secs(60))
    }

    fn with(extra: &'static str, repeat: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let sudo = dir.path().join("sudo");
        std::fs::write(
            &sudo,
            "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$@\"\n",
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
        let service = start(dir.path(), &accounts, extra, repeat);
        Self {
            dir,
            accounts,
            extra,
            repeat,
            service,
        }
    }

    fn restart(&mut self) {
        self.service = start(self.dir.path(), &self.accounts, self.extra, self.repeat);
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().canonicalize().unwrap().join(name)
    }

    fn connect(&self, uid: u32) -> Client {
        let (ours, theirs) = UnixStream::pair().unwrap();
        ours.set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let service = Arc::clone(&self.service);
        std::thread::spawn(move || connection(&service, uid, theirs));
        Client(BufReader::new(ours))
    }

    fn groups(&self, uid: u32, groups: Vec<&'static str>) {
        self.accounts.lock().unwrap().get_mut(&uid).unwrap().1 = groups;
    }

    /// A program that only the "root" of these tests can change.
    fn program(&self, name: &str, body: &str) -> String {
        let path = self.path(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        mode(&path, 0o755);
        path.to_str().unwrap().to_owned()
    }

    fn record(&self, id: &str) -> PathBuf {
        self.path(&format!("state/requests/{id}/request.json"))
    }

    fn set(&self, id: &str, field: &str, value: Value) {
        let mut r: Value =
            serde_json::from_slice(&std::fs::read(self.record(id)).unwrap()).unwrap();
        r[field] = value;
        std::fs::write(self.record(id), r.to_string()).unwrap();
    }

    fn set_phase(&self, id: &str, phase: &str) {
        self.set(id, "phase", json!(phase));
    }

    /// Makes the request look as if it was made long ago.
    fn age(&self, id: &str) {
        self.set(id, "created_at", json!("2026-01-01T00:00:00Z"));
    }
}

fn start(dir: &Path, accounts: &Table, extra: &str, repeat: Duration) -> Arc<Service> {
    let dir = dir.canonicalize().unwrap();
    let config = Config::parse(&format!(
        "admin_group = \"wheel\"\nagent_accounts = [\"bot\", \"bot2\"]\nstate_dir = {:?}\nsudo_path = {:?}\n{extra}",
        dir.join("state"),
        dir.join("sudo"),
    ))
    .unwrap();
    let accounts = Box::new(FakeAccounts(Arc::clone(accounts)));
    let mut service = Service::new(config, "pc".into(), accounts, me()).unwrap();
    Arc::get_mut(&mut service).unwrap().repeat_finished = repeat;
    service
}

struct Client(BufReader<UnixStream>);

impl Client {
    fn send(&mut self, message: Value) {
        self.send_raw(format!("{message}\n").as_bytes());
    }
    fn send_raw(&mut self, line: &[u8]) {
        self.0.get_mut().write_all(line).unwrap();
    }
    /// The next message, or null once the connection is closed.
    fn read(&mut self) -> Value {
        let mut line = String::new();
        self.0.read_line(&mut line).expect("a message in time");
        serde_json::from_str(&line).unwrap_or(Value::Null)
    }
    fn expect(&mut self, kind: &str) -> Value {
        let message = self.read();
        assert_eq!(message["type"], kind, "{message}");
        message
    }
    fn silent(&mut self) {
        let stream = self.0.get_ref();
        stream
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        let mut line = String::new();
        let read = self.0.read_line(&mut line);
        assert!(read.is_err(), "unexpected message: {line:?}");
        let stream = self.0.get_ref();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
    }
    fn ask(&mut self, message: Value) -> Value {
        self.send(message);
        self.read()
    }
    fn submit(&mut self, argv: &[&str]) -> String {
        self.submit_with(json!({ "argv": argv }))
    }
    fn submit_with(&mut self, mut fields: Value) -> String {
        fields["type"] = json!("submit");
        if fields["cwd"].is_null() {
            fields["cwd"] = json!("/");
        }
        let reply = self.ask(fields);
        assert_eq!(reply["type"], "submitted", "{reply}");
        reply["id"].as_str().unwrap().to_owned()
    }
    fn answer(&mut self, id: &str, decision: &str) {
        self.send(json!({ "type": "answer", "id": id, "decision": decision }));
    }
    fn wait(&mut self, id: &str) -> Value {
        self.ask(json!({ "type": "status", "id": id, "wait": true }))
    }
    fn state(&mut self, id: &str) -> String {
        let reply = self.ask(json!({ "type": "status", "id": id }));
        reply["state"].as_str().unwrap_or("none").to_owned()
    }
    fn output(&mut self, id: &str) -> Value {
        self.ask(json!({ "type": "output", "id": id, "stream": "stdout", "offset": 0 }))
    }
}

fn text(output: &Value) -> String {
    use base64::Engine;
    let data = output["data"]
        .as_str()
        .unwrap_or_else(|| panic!("{output}"));
    let data = base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap();
    String::from_utf8(data).unwrap()
}

#[test]
fn approve_runs_the_command_and_keeps_its_output() {
    let m = Machine::new();
    let program = m.program(
        "tool",
        "pwd; echo \"$1\"; echo \"${EVIL-clean}\"; test -t 0 || echo no tty; exit 7",
    );
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit(&[&program, "a b"]);
    let request = ann.expect("request");
    assert_eq!(request["id"], id);
    assert_eq!(request["host"], "pc");
    assert_eq!(request["requester"], "bot");
    assert_eq!(request["executable"], program);
    assert_eq!(request["argv"], json!([program, "a b"]));
    assert_eq!(request["cwd"], "/");
    assert!(request["created_at"].is_string());
    assert!(request["expires_at"].is_null() && request["script"].is_null());
    ann.answer(&id, "approve");
    let resolved = ann.expect("resolved");
    assert_eq!(
        (&resolved["outcome"], &resolved["resolved_by"]),
        (&json!("approved"), &json!("ann"))
    );
    let status = bot.wait(&id);
    assert_eq!(
        (&status["state"], &status["exit_code"]),
        (&json!("completed"), &json!(7))
    );
    assert_eq!(text(&bot.output(&id)), "/\na b\nclean\nno tty\n");
    // Without an agent to notify, there is no `finished`.
    ann.silent();
}

#[test]
fn deny_and_late_answers_run_nothing() {
    let m = Machine::new();
    let marker = m.path("ran");
    let program = m.program("tool", &format!("touch {}", marker.display()));
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit(&[&program]);
    ann.expect("request");
    ann.answer(&id, "deny");
    assert_eq!(ann.expect("resolved")["outcome"], "denied");
    ann.answer(&id, "approve");
    let error = ann.expect("error");
    assert_eq!(
        (&error["code"], &error["id"]),
        (&json!("not_open"), &json!(id))
    );
    let status = bot.wait(&id);
    assert_eq!(
        (&status["state"], &status["answered_by"]),
        (&json!("denied"), &json!("ann"))
    );
    assert!(!marker.exists());
}

#[test]
fn two_admins_at_once_run_it_once() {
    let m = Machine::new();
    let count = m.path("count");
    let program = m.program("tool", &format!("echo x >> {}", count.display()));
    let mut bot = m.connect(BOT);
    for round in 1..=10 {
        let (mut ann, mut ben) = (m.connect(ANN), m.connect(BEN));
        let id = bot.submit(&[&program, &round.to_string()]);
        ann.expect("request");
        ben.expect("request");
        ann.answer(&id, "approve");
        ben.answer(&id, "approve");
        // Both hear of the result; only the loser gets an error too.
        let winner = {
            let first = ann.read();
            let second = ben.read();
            assert_eq!(first["type"], "resolved", "{first}");
            assert_eq!(second["type"], "resolved", "{second}");
            assert_eq!(first["resolved_by"], second["resolved_by"]);
            first["resolved_by"].as_str().unwrap().to_owned()
        };
        let loser = if winner == "ann" { &mut ben } else { &mut ann };
        assert_eq!(loser.expect("error")["code"], "not_open");
        assert_eq!(bot.wait(&id)["state"], "completed");
        assert_eq!(
            std::fs::read_to_string(&count).unwrap().lines().count(),
            round
        );
    }
}

#[test]
fn only_exactly_approve_approves() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit(&["true"]);
    ann.expect("request");
    for decision in ["", "Approve", "approve ", "approved", "yes"] {
        ann.answer(&id, decision);
        assert_eq!(ann.expect("error")["code"], "invalid_decision");
    }
    for raw in [
        "nonsense\n".to_owned(),
        format!("{{\"type\":\"answer\",\"id\":\"{id}\",\"decision\":true}}\n"),
        format!("{{\"type\":\"answer\",\"id\":\"{id}\",\"decision\":\"approve\"\n"),
    ] {
        ann.send_raw(raw.as_bytes());
        assert_eq!(ann.expect("error")["code"], "invalid");
    }
    ann.send(json!({ "type": "approve", "id": id }));
    assert_eq!(ann.expect("error")["code"], "unknown_type");
    ann.answer("0000", "approve");
    assert_eq!(ann.expect("error")["code"], "not_found");
    assert_eq!(bot.state(&id), "open");
}

#[test]
fn people_who_are_not_admins_see_and_do_nothing() {
    let m = Machine::new();
    let (mut guest, mut bot, mut bot2) = (m.connect(GUEST), m.connect(BOT), m.connect(BOT2));
    let id = bot.submit(&["echo", "secret"]);
    guest.silent();
    guest.answer(&id, "approve");
    assert_eq!(guest.expect("error")["code"], "invalid");
    let refused = guest.ask(json!({ "type": "submit", "argv": ["true"], "cwd": "/" }));
    assert_eq!(refused["code"], "not_allowed");
    // The requester can't approve either.
    bot.answer(&id, "approve");
    assert_eq!(bot.expect("error")["code"], "invalid");
    m.connect(ANN).answer(&id, "approve");
    assert_eq!(bot.wait(&id)["state"], "completed");
    assert_eq!(text(&bot.output(&id)), "secret\n");
    for other in [&mut guest, &mut bot2] {
        assert_eq!(other.output(&id)["code"], "not_found");
        assert_eq!(other.wait(&id)["code"], "not_found");
        assert_eq!(
            other.ask(json!({ "type": "cancel", "id": id }))["code"],
            "not_found"
        );
    }
}

#[test]
fn an_admin_removed_while_connected_cannot_answer() {
    let m = Machine::new();
    let (mut ann, mut ben, mut bot) = (m.connect(ANN), m.connect(BEN), m.connect(BOT));
    let id = bot.submit(&["true"]);
    ann.expect("request");
    ben.expect("request");
    m.groups(ANN, vec!["ann"]);
    ann.answer(&id, "approve");
    assert_eq!(ann.expect("error")["code"], "not_admin");
    assert_eq!(ann.read(), Value::Null, "the connection is closed");
    assert_eq!(bot.state(&id), "open");
    // Removed without answering: hears nothing more.
    m.groups(BEN, vec!["ben"]);
    bot.submit(&["true", "2"]);
    assert_eq!(ben.read(), Value::Null);
}

#[test]
fn requests_from_admins_and_root_are_refused() {
    let m = Machine::new();
    let submit = json!({ "type": "submit", "argv": ["true"], "cwd": "/" });
    assert_eq!(
        m.connect(ANN).ask(submit.clone())["code"],
        "requester_is_admin"
    );
    assert_eq!(
        m.connect(0).ask(submit.clone())["code"],
        "requester_is_admin"
    );
    m.groups(BOT, vec!["bot", "docker"]);
    let refused = m.connect(BOT).ask(submit);
    assert_eq!(refused["code"], "not_allowed");
    assert!(refused["message"].as_str().unwrap().contains("docker"));
}

#[test]
fn a_requester_who_became_an_admin_is_not_run() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit(&["true"]);
    ann.expect("request");
    m.groups(BOT, vec!["bot", "wheel"]);
    ann.answer(&id, "approve");
    let status = bot.wait(&id);
    assert_eq!(status["state"], "not_run", "{status}");
    assert!(status["reason"].as_str().unwrap().contains("admin"));
}

#[test]
fn a_request_waits_for_an_admin_across_restarts() {
    let mut m = Machine::new();
    let id = m.connect(BOT).submit(&["echo", "later"]);
    let answered = m.connect(BOT).submit(&["true"]);
    m.connect(BOT)
        .ask(json!({ "type": "cancel", "id": answered }));
    // The wrapper is gone, the service restarts, and nobody was connected.
    m.restart();
    m.service.tick();
    let mut ann = m.connect(ANN);
    assert_eq!(ann.expect("request")["id"], id);
    ann.silent();
    ann.answer(&id, "approve");
    ann.expect("resolved");
    let mut bot = m.connect(BOT);
    assert_eq!(bot.wait(&id)["state"], "completed");
    m.restart();
    let mut bot = m.connect(BOT);
    assert_eq!(bot.state(&id), "completed");
    assert_eq!(text(&bot.output(&id)), "later\n");
    m.connect(ANN).silent();
}

#[test]
fn a_crash_during_approval_never_runs_it_again() {
    for (phase, state) in [("approved", "not_run"), ("started", "completed")] {
        let mut m = Machine::new();
        let marker = m.path("ran");
        let program = m.program("tool", &format!("touch {}", marker.display()));
        let id = m
            .connect(BOT)
            .submit_with(json!({ "argv": [program], "notify_agent_id": "a1" }));
        // What a crash at this point leaves on disk.
        m.set_phase(&id, phase);
        m.restart();
        let status = m.connect(BOT).wait(&id);
        assert_eq!(status["state"], state);
        assert!(status["exit_code"].is_null() && status["reason"].is_string());
        let mut ann = m.connect(ANN);
        let finished = ann.expect("finished");
        assert_eq!(finished["result"], state);
        assert!(finished["exit_code"].is_null());
        ann.answer(&id, "approve");
        assert_eq!(ann.expect("error")["code"], "not_open");
        assert!(!marker.exists());
    }
}

#[test]
fn it_is_stored_as_used_before_it_runs() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    // The command reads its own request file.
    let program = m.program("tool", "grep -h '\"phase\"' \"$1\"/*/request.json");
    let requests = m.path("state/requests");
    let id = bot.submit(&[&program, requests.to_str().unwrap()]);
    ann.expect("request");
    ann.answer(&id, "approve");
    bot.wait(&id);
    assert!(text(&bot.output(&id)).contains("started"));
}

#[test]
fn an_approval_that_cannot_be_stored_runs_nothing() {
    let m = Machine::new();
    let marker = m.path("ran");
    let program = m.program("tool", &format!("touch {}", marker.display()));
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit(&[&program]);
    ann.expect("request");
    let dir = m.record(&id).parent().unwrap().to_owned();
    mode(&dir, 0o500);
    ann.answer(&id, "approve");
    let error = ann.expect("error");
    mode(&dir, 0o700);
    assert_eq!(error["code"], "internal");
    assert_eq!(bot.state(&id), "open");
    assert!(!marker.exists());
}

#[test]
fn a_changed_program_is_not_run() {
    let m = Machine::new();
    let program = m.program("tool", "true");
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit_with(json!({ "argv": [program], "notify_agent_id": "a1" }));
    ann.expect("request");
    m.program("tool", "echo changed");
    ann.answer(&id, "approve");
    assert_eq!(ann.expect("resolved")["outcome"], "approved");
    let finished = ann.expect("finished");
    assert_eq!(finished["result"], "not_run");
    assert!(finished["exit_code"].is_null());
    let status = bot.wait(&id);
    assert_eq!(status["state"], "not_run");
    assert!(status["reason"].as_str().unwrap().contains("program"));
    assert_eq!(text(&bot.output(&id)), "");
}

#[test]
fn a_changed_folder_is_not_run() {
    let m = Machine::new();
    let cwd = m.path("work");
    std::fs::create_dir(&cwd).unwrap();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit_with(json!({ "argv": ["true"], "cwd": cwd }));
    ann.expect("request");
    std::fs::rename(&cwd, m.path("old")).unwrap();
    std::fs::create_dir(&cwd).unwrap();
    ann.answer(&id, "approve");
    let status = bot.wait(&id);
    assert_eq!(status["state"], "not_run");
    assert!(
        status["reason"].as_str().unwrap().contains("folder"),
        "{status}"
    );
}

#[test]
fn a_script_runs_from_the_copy_that_was_shown() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let script = "#!/usr/bin/env sh\necho \"ran $1\"\n";
    let id = bot.submit_with(json!({ "argv": ["x"], "script": script }));
    let request = ann.expect("request");
    assert_eq!(request["script"], script);
    // proto3: false is left out.
    assert_ne!(request["inline_approve"], true);
    let copy = request["argv"][1].as_str().unwrap().to_owned();
    assert!(copy.starts_with(m.path("state").to_str().unwrap()));
    assert_eq!(
        std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
        0o400
    );
    ann.answer(&id, "approve");
    assert_eq!(bot.wait(&id)["exit_code"], 0);
    assert_eq!(text(&bot.output(&id)), "ran x\n");

    // A copy that changed after all is not run.
    let id = bot.submit_with(json!({ "argv": ["y"], "script": script }));
    ann.expect("resolved");
    let copy = ann.expect("request")["argv"][1]
        .as_str()
        .unwrap()
        .to_owned();
    mode(Path::new(&copy), 0o600);
    std::fs::write(&copy, "#!/bin/sh\necho other\n").unwrap();
    ann.answer(&id, "approve");
    assert_eq!(bot.wait(&id)["state"], "not_run");
    assert_eq!(text(&bot.output(&id)), "");
}

#[test]
fn text_that_is_not_utf8_is_refused() {
    let m = Machine::new();
    let mut bot = m.connect(BOT);
    for raw in [
        &b"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[\"true\",\"\xff\"]}\n"[..],
        b"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[],\"script\":\"#!/bin/sh\\n\xff\"}\n",
        b"{\"type\":\"submit\",\"cwd\":\"/\",\"argv\":[\"true\",\"\\ud800\"]}\n",
    ] {
        bot.send_raw(raw);
        assert_eq!(bot.expect("error")["code"], "invalid");
    }
    m.connect(ANN).silent();
}

#[test]
fn requests_expire_only_when_configured() {
    let mut m = Machine::with("expires_after_seconds = 1", Duration::from_secs(60));
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit_with(json!({ "argv": ["true"], "notify_agent_id": "a1" }));
    assert!(ann.expect("request")["expires_at"].is_string());
    std::thread::sleep(Duration::from_millis(1100));
    ann.answer(&id, "approve");
    let resolved = ann.expect("resolved");
    assert_eq!(resolved["outcome"], "expired");
    assert!(resolved["resolved_by"].is_null());
    assert_eq!(ann.expect("finished")["result"], "expired");
    assert_eq!(ann.expect("error")["code"], "not_open");
    assert_eq!(bot.state(&id), "expired");
    // One that expires while the service is off isn't shown again.
    let id = bot.submit(&["true"]);
    std::thread::sleep(Duration::from_millis(1100));
    m.restart();
    m.connect(BEN).expect("finished");
    assert_eq!(m.connect(BOT).state(&id), "expired");
}

#[test]
fn a_withdrawn_request_closes_everywhere_without_finished() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit_with(json!({ "argv": ["true"], "notify_agent_id": "a1" }));
    ann.expect("request");
    let cancel = json!({ "type": "cancel", "id": id });
    assert_eq!(bot.ask(cancel.clone())["state"], "cancelled");
    let resolved = ann.expect("resolved");
    assert_eq!(resolved["outcome"], "cancelled");
    ann.answer(&id, "approve");
    assert_eq!(ann.expect("error")["code"], "not_open");
    assert_eq!(bot.ask(cancel)["code"], "not_open");
    ann.silent();
}

#[test]
fn open_requests_are_limited_and_identical_ones_shared() {
    let m = Machine::with("max_open_requests = 2", Duration::from_secs(60));
    let mut bot = m.connect(BOT);
    let one = bot.submit(&["true", "1"]);
    let two = bot.submit(&["true", "2"]);
    let again = bot.ask(json!({ "type": "submit", "argv": ["true", "1"], "cwd": "/" }));
    assert_eq!(
        (&again["id"], &again["existing"]),
        (&json!(one), &json!(true))
    );
    let third = json!({ "type": "submit", "argv": ["true", "3"], "cwd": "/" });
    assert_eq!(bot.ask(third.clone())["code"], "too_many_open");
    // Another account has its own limit, and its own requests.
    assert_ne!(m.connect(BOT2).submit(&["true", "1"]), one);
    bot.ask(json!({ "type": "cancel", "id": two }));
    assert_eq!(bot.ask(third)["type"], "submitted");
    // Only an open request is shared.
    bot.ask(json!({ "type": "cancel", "id": one }));
    assert_ne!(bot.submit(&["true", "1"]), one);
}

#[test]
fn new_requests_are_limited_over_time() {
    let mut m = Machine::with(
        "max_requests_per_window = 3\nrequest_window_seconds = 3",
        Duration::from_secs(60),
    );
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let submit = |n: &str| json!({ "type": "submit", "argv": ["true", n], "cwd": "/" });
    // A withdrawn, a denied and an open one.
    let id = bot.submit(&["true", "1"]);
    bot.ask(json!({ "type": "cancel", "id": id }));
    let id = bot.submit(&["true", "2"]);
    ann.answer(&id, "deny");
    assert_eq!(bot.wait(&id)["state"], "denied");
    let open = bot.submit(&["true", "3"]);
    let refused = bot.ask(submit("4"));
    assert_eq!(refused["code"], "too_many_requests", "{refused}");
    // An identical one is no new request, and others have their own limit.
    assert_eq!(bot.ask(submit("3"))["id"], open);
    m.connect(BOT2).submit(&["true", "4"]);
    // A restart doesn't reset it, time does.
    m.restart();
    let mut bot = m.connect(BOT);
    assert_eq!(bot.ask(submit("4"))["code"], "too_many_requests");
    std::thread::sleep(Duration::from_millis(3100));
    bot.submit(&["true", "4"]);
}

#[test]
fn withdrawn_requests_do_not_push_out_what_ran() {
    let mut m = Machine::with("max_requests_per_window = 1000", Duration::from_secs(60));
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let ran = bot.submit_with(json!({ "argv": [], "script": "#!/bin/sh\necho ran\n" }));
    ann.expect("request");
    ann.answer(&ran, "approve");
    assert_eq!(bot.wait(&ran)["state"], "completed");
    drop(ann);
    let mut withdrawn = Vec::new();
    for n in 0..102 {
        let id = bot.submit(&["true", &n.to_string()]);
        bot.ask(json!({ "type": "cancel", "id": id }));
        withdrawn.push(id);
    }
    // Requests within the window stay, because they count for the limit.
    assert_eq!(bot.state(&withdrawn[0]), "cancelled");
    for id in withdrawn.iter().chain([&ran]) {
        m.age(id);
    }
    m.restart();
    let mut bot = m.connect(BOT);
    bot.submit(&["true", "last"]);
    assert_eq!(bot.state(&withdrawn[0]), "none");
    assert_eq!(bot.state(&withdrawn[1]), "none");
    assert_eq!(bot.state(&withdrawn[2]), "cancelled");
    assert_eq!(text(&bot.output(&ran)), "ran\n");
    let script = m.record(&ran).with_file_name("script");
    assert!(std::fs::read_to_string(script)
        .unwrap()
        .contains("echo ran"));
}

#[test]
fn the_largest_script_is_shown_in_full() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    // JSON writes each of these characters as six.
    let start = "#!/bin/sh\nexit 0\n";
    let script = format!("{start}{}", "\u{1}".repeat(1024 * 1024 - start.len()));
    let reader = std::thread::spawn(move || ann.expect("request"));
    let id = bot.submit_with(json!({ "argv": [], "script": script }));
    let request = reader.join().unwrap();
    assert_eq!(request["id"], id);
    assert!(request["script"] == script, "the script is cut or changed");
    let more = json!({ "type": "submit", "argv": [], "cwd": "/", "script": script + "#" });
    let refused = bot.ask(more);
    assert_eq!(refused["code"], "invalid");
    assert!(refused["message"].as_str().unwrap().contains("split"));
}

#[test]
fn inline_approval_is_for_short_plain_commands() {
    let m = Machine::with("inline_approve_max_length = 40", Duration::from_secs(60));
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    for (argv, inline) in [
        (vec!["true", "short"], true),
        (
            vec!["true", "0123456789012345678901234567890123456789"],
            false,
        ),
        (vec!["true", "a\nb"], false),
        (vec!["sh", "-c", "true"], false),
    ] {
        let id = bot.submit(&argv);
        let request = ann.expect("request");
        assert_eq!(request["inline_approve"] == true, inline, "{request}");
        ann.answer(&id, "deny");
        ann.expect("resolved");
    }
}

#[test]
fn finished_is_repeated_until_confirmed() {
    let mut m = Machine::with("", Duration::from_millis(50));
    let (mut ann, mut ben, mut bot) = (m.connect(ANN), m.connect(BEN), m.connect(BOT));
    let program = m.program("tool", "sleep 0.3; exit 3");
    let id = bot.submit_with(json!({ "argv": [program], "notify_agent_id": "a1" }));
    assert_eq!(ann.expect("request")["notify_agent_id"], "a1");
    ben.expect("request");
    ben.answer(&id, "approve");
    ann.expect("resolved");
    ben.expect("resolved");
    // Not at the click, but once the command has ended.
    ben.silent();
    let finished = ben.expect("finished");
    assert_eq!(finished["notify_agent_id"], "a1");
    assert_eq!(
        (&finished["result"], &finished["exit_code"]),
        (&json!("completed"), &json!(3))
    );
    ann.silent();
    std::thread::sleep(Duration::from_millis(60));
    m.service.tick();
    assert_eq!(ben.expect("finished"), finished);

    // The one who answered is gone, and the service restarted: anyone gets it.
    drop(ben);
    drop(ann);
    m.restart();
    let mut ann = m.connect(ANN);
    assert_eq!(ann.expect("finished"), finished);
    ann.send(json!({ "type": "finished_ack", "id": id }));
    ann.silent();
    std::thread::sleep(Duration::from_millis(60));
    m.service.tick();
    ann.silent();
    m.restart();
    m.connect(ANN).silent();
}

#[test]
fn a_denied_request_is_finished_too() {
    let m = Machine::new();
    let (mut ann, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.submit_with(json!({ "argv": ["true"], "notify_agent_id": "a1" }));
    ann.expect("request");
    ann.send(json!({ "type": "finished_ack", "id": id }));
    assert_eq!(ann.expect("error")["code"], "not_finished");
    ann.answer(&id, "deny");
    ann.expect("resolved");
    assert_eq!(ann.expect("finished")["result"], "denied");
}

#[test]
fn a_damaged_request_is_left_out() {
    let mut m = Machine::new();
    let good = m.connect(BOT).submit(&["true", "1"]);
    let bad = m.connect(BOT).submit(&["true", "2"]);
    std::fs::write(m.record(&bad), "{").unwrap();
    m.restart();
    let mut ann = m.connect(ANN);
    assert_eq!(ann.expect("request")["id"], good);
    ann.answer(&bad, "approve");
    assert_eq!(ann.expect("error")["code"], "not_found");
}
