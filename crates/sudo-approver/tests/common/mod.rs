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

pub const ANN: u32 = 1001;
pub const BEN: u32 = 1002;
pub const BOT: u32 = 2001;
pub const BOT2: u32 = 2002;
pub const GUEST: u32 = 3001;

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
}

/// One machine: its accounts and files stay when the service restarts.
pub struct Machine {
    pub dir: tempfile::TempDir,
    pub accounts: Table,
    pub extra: &'static str,
    pub repeat: Duration,
    pub service: Arc<Service>,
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
        let service = start(dir.path(), &accounts, extra, repeat);
        Self {
            dir,
            accounts,
            extra,
            repeat,
            service,
        }
    }

    pub fn restart(&mut self) {
        self.service = start(self.dir.path(), &self.accounts, self.extra, self.repeat);
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.path().canonicalize().unwrap().join(name)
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

pub fn start(dir: &Path, accounts: &Table, extra: &str, repeat: Duration) -> Arc<Service> {
    let dir = dir.canonicalize().unwrap();
    let config = Config::parse(&format!(
        "admin_group = \"wheel\"\nagent_accounts = [\"bot\", \"bot2\"]\nstate_dir = {:?}\njobs_dir = {:?}\nplans_dir = {:?}\nsudo_path = {:?}\n{extra}",
        dir.join("state"),
        dir.join("jobs"),
        dir.join("plans"),
        dir.join("sudo"),
    ))
    .unwrap();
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
