// SPDX-License-Identifier: Apache-2.0
//! Jobs that ask every time, with made-up accounts and a stand-in for `sudo`.
//!
//! The account that prepares them, `preview`, has the user ID of whoever runs
//! the tests, because only root could give files to another. So these can't run
//! as root; `root.sh` has the same with real accounts.
#![cfg(target_os = "linux")]

mod common;

use common::*;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// Prints a preview and saves it as the plan.
const PREVIEW: &str = "echo \"$RUN_AS would change $1\" | tee \"$2\"";

impl Machine {
    /// Installs the job `up`: `prepare` gets the stack and where to save the
    /// plan, `apply` the stack and the plan.
    fn ask_job(&self, prepare: &str, apply: &str) {
        let account = ("preview", vec!["preview"]);
        assert_ne!(me(), 0, "these tests don't run as root");
        self.accounts.lock().unwrap().insert(me(), account);
        let prepare = self.program("prepare", prepare);
        let apply = self.program("apply", apply);
        std::fs::write(self.path("Pulumi.yaml"), "x").unwrap();
        mode(&self.path("Pulumi.yaml"), 0o644);
        self.install(&format!(
            r#"
name = "up"
description = "Deploys a stack"
executable = {apply:?}
args = [{{ input = "stack" }}, {{ saved_plan = true }}]
accounts = ["bot", "bot2"]
files = [{:?}]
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
            self.path("Pulumi.yaml")
        ));
    }

    fn install(&self, text: &str) {
        std::fs::create_dir_all(self.path("jobs")).unwrap();
        let file = self.path("jobs/up.toml");
        let _ = std::fs::remove_file(&file);
        std::fs::write(&file, text).unwrap();
        mode(&file, 0o644);
    }

    fn edit_job(&self, from: &str, to: &str) {
        let text = std::fs::read_to_string(self.path("jobs/up.toml")).unwrap();
        assert!(text.contains(from), "{from}");
        self.install(&text.replacen(from, to, 1));
    }

    fn plan(&self, id: &str) -> std::path::PathBuf {
        self.path(&format!("state/job-runs/{id}/plan"))
    }

    /// Nothing of the plan is left, and the job never ran.
    fn nothing_left(&self, id: &str) {
        assert!(!self.plan(id).exists());
        let folders = std::fs::read_dir(self.path("plans"));
        assert_eq!(folders.map_or(0, |f| f.count()), 0);
        assert!(!self.path("applied").exists());
    }

    /// An `apply` that leaves what it got in the file `applied`.
    fn apply(&self) -> String {
        format!(
            "echo \"$RUN_AS $1 $(cat \"$2\")\" >> {}; echo done",
            self.path("applied").display()
        )
    }
}

impl Client {
    fn up(&mut self) -> Value {
        self.ask(json!({ "type": "job_start", "job": "up", "inputs": { "stack": "ca" } }))
    }
    fn asked(&mut self) -> String {
        let reply = self.up();
        assert_eq!(
            (&reply["type"], &reply["asks"]),
            (&json!("job_started"), &json!(true))
        );
        reply["id"].as_str().unwrap().to_owned()
    }
    /// Starts the job, and expects that it ends before anyone is asked.
    fn unprepared(&mut self, why: &str) -> String {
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

#[test]
fn an_admin_reviews_the_preview_and_the_job_runs_with_its_plan() {
    let m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.asked();
    let request = admin.expect("request");
    assert_eq!(request["id"], id);
    assert_eq!(request["requester"], "bot");
    assert_eq!(request["details"], "preview would change ca\n");
    assert_ne!(request["inline_approve"], true);
    let plan = m.plan(&id);
    assert_eq!(request["argv"], json!([m.path("apply"), "ca", plan]));
    assert!(request["warnings"].as_array().is_none_or(Vec::is_empty));

    // Root's copy, and nothing left where the other account could write.
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(plan.metadata().unwrap().permissions().mode() & 0o777, 0o400);
    assert_eq!(std::fs::read_dir(m.path("plans")).unwrap().count(), 0);
    assert_eq!(bot.state(&id), "open");
    assert!(!m.path("applied").exists());
    let reply = m.connect(BOT2).up();
    assert_eq!(reply["code"], "already_running");
    assert!(reply["message"]
        .as_str()
        .unwrap()
        .contains("waits for an admin"));

    // Only an admin's approval counts.
    bot.answer(&id, "approve");
    assert_eq!(bot.read()["type"], "error");
    admin.answer(&id, "yes");
    assert_eq!(admin.expect("error")["code"], "invalid_decision");
    assert!(!m.path("applied").exists());
    admin.answer(&id, "approve");
    assert_eq!(admin.expect("resolved")["outcome"], "approved");
    let end = bot.wait(&id);
    assert_eq!(
        (&end["state"], &end["exit_code"]),
        (&json!("completed"), &json!(0))
    );
    assert_eq!(end["answered_by"], "ann");
    assert_eq!(text(&bot.output(&id)), "done\n");
    let applied = || std::fs::read_to_string(m.path("applied")).unwrap();
    assert_eq!(applied(), "root ca preview would change ca\n");
    assert!(!plan.exists());

    // Used up.
    admin.answer(&id, "approve");
    assert_eq!(admin.expect("error")["code"], "not_open");
    assert_eq!(applied().lines().count(), 1);
}

#[test]
fn a_job_without_a_preparation_asks_too() {
    let m = Machine::new();
    let program = m.program("apply", "echo hi");
    m.install(&format!(
        "name = \"up\"\ndescription = \"x\"\nexecutable = {program:?}\naccounts = [\"bot\"]\ntimeout_seconds = 9\nask_every_time = true\n"
    ));
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let reply = bot.ask(json!({ "type": "job_start", "job": "up" }));
    let id = reply["id"].as_str().unwrap().to_owned();
    let request = admin.expect("request");
    assert!(request["details"].is_null());
    assert_ne!(request["inline_approve"], true);
    admin.answer(&id, "approve");
    bot.wait(&id);
    assert_eq!(text(&bot.output(&id)), "hi\n");
}

#[test]
fn a_preview_that_can_not_be_reviewed_asks_nobody() {
    let m = Machine::new();
    let mut admin = m.connect(ANN);
    let mut bot = m.connect(BOT);
    let limit = 1024 * 1024;
    for (prepare, why) in [
        (
            format!("echo x > $2; head -c {} /dev/zero", limit + 1),
            "split the change",
        ),
        ("echo x > $2; printf 'a\\377b'".into(), "UTF-8"),
        ("echo x > $2; echo".into(), "nothing to review"),
        (
            "echo x > $2; echo out; echo err >&2; exit 4".into(),
            "exit code 4",
        ),
        ("echo x".into(), "no plan"),
        (
            "echo x; ln -s /etc/passwd $2".into(),
            "plan can't be opened",
        ),
    ] {
        m.ask_job(&prepare, &m.apply());
        let id = bot.unprepared(why);
        m.nothing_left(&id);
        if why == "exit code 4" {
            assert_eq!(text(&bot.output(&id)), "out\n");
        }
    }
    admin.silent();
    // Exactly the limit is fine, and none of it is cut off.
    m.ask_job(
        &format!("echo x > $2; head -c {limit} /dev/zero | tr '\\0' x"),
        &m.apply(),
    );
    bot.asked();
    let request = admin.expect("request");
    assert_eq!(request["details"].as_str().unwrap().len(), limit);
}

#[test]
fn a_preparation_has_a_time_limit_and_can_be_withdrawn() {
    let m = Machine::with("job_stop_seconds = 1", Duration::from_secs(60));
    m.ask_job(
        &format!("touch {}; sleep 60", m.path("began").display()),
        "true",
    );
    m.edit_job(
        "true }]\ntimeout_seconds = 30",
        "true }]\ntimeout_seconds = 1",
    );
    let mut admin = m.connect(ANN);
    let mut bot = m.connect(BOT);
    let id = bot.unprepared("timeout_seconds");
    m.nothing_left(&id);
    m.edit_job(
        "true }]\ntimeout_seconds = 1",
        "true }]\ntimeout_seconds = 30",
    );
    let began = Instant::now();
    let id = bot.asked();
    assert_eq!(bot.state(&id), "preparing");
    let cancel = json!({ "type": "cancel", "id": id });
    assert_eq!(m.connect(BOT2).ask(cancel.clone())["code"], "not_found");
    bot.ask(cancel);
    assert_eq!(bot.wait(&id)["state"], "cancelled");
    assert!(began.elapsed() < Duration::from_secs(20));
    m.nothing_left(&id);
    admin.silent();
}

#[test]
fn without_approval_the_plan_is_removed_and_nothing_runs() {
    let mut m = Machine::with("expires_after_seconds = 100", Duration::from_secs(60));
    m.ask_job(PREVIEW, &m.apply());
    for how in ["denied", "cancelled", "expired"] {
        let mut admin = m.connect(ANN);
        let mut bot = m.connect(BOT);
        let id = bot.asked();
        admin.expect("request");
        assert!(m.plan(&id).exists());
        match how {
            "denied" => admin.answer(&id, "deny"),
            "cancelled" => drop(bot.ask(json!({ "type": "cancel", "id": id }))),
            _ => {
                m.set(&id, "expires_at", json!("2026-01-01T00:00:00Z"));
                m.restart();
                m.service.tick();
                bot = m.connect(BOT);
            }
        }
        assert_eq!(bot.wait(&id)["state"], how);
        m.nothing_left(&id);
        // An approval that comes too late.
        let mut late = m.connect(BEN);
        late.answer(&id, "approve");
        assert_eq!(late.expect("error")["code"], "not_open");
        m.nothing_left(&id);
        assert_eq!(
            bot.ask(json!({ "type": "job_runs" }))["runs"][0]["result"],
            how
        );
    }
}

#[test]
fn a_change_after_the_preview_stops_the_run() {
    let m = Machine::new();
    let mut bot = m.connect(BOT);
    for (what, why) in [
        ("plan", "saved plan changed"),
        ("plan mode", "writable by others"),
        ("Pulumi.yaml", "Pulumi.yaml changed"),
        ("apply", "program or folder changed"),
        ("folder", "writable by others"),
        ("job", "job file changed"),
        ("off", "switched the job up off"),
        ("account", "your account changed"),
    ] {
        m.ask_job(PREVIEW, &m.apply());
        let mut admin = m.connect(ANN);
        let id = bot.asked();
        admin.expect("request");
        match what {
            "plan" => {
                std::fs::remove_file(m.plan(&id)).unwrap();
                std::fs::write(m.plan(&id), "another").unwrap();
            }
            "plan mode" => mode(&m.plan(&id), 0o666),
            "Pulumi.yaml" => std::fs::write(m.path(what), "y").unwrap(),
            "apply" => drop(m.program("apply", "touch applied")),
            "folder" => mode(&m.path(""), 0o777),
            "job" => m.edit_job("Deploys", "Deployed"),
            "off" => {
                let off = json!({ "type": "job_switch", "job": "up", "enabled": false });
                m.connect(0).ask(off);
            }
            _ => m.accounts.lock().unwrap().get_mut(&BOT).unwrap().0 = "other",
        }
        admin.answer(&id, "approve");
        admin.expect("resolved");
        let mut root = m.connect(0);
        let end = root.wait(&id);
        assert_eq!(end["state"], "not_run", "{what}: {end}");
        assert!(
            end["reason"].as_str().unwrap().contains(why),
            "{what}: {end}"
        );
        mode(&m.path(""), 0o755);
        m.nothing_left(&id);
        m.accounts.lock().unwrap().get_mut(&BOT).unwrap().0 = "bot";
        root.ask(json!({ "type": "job_switch", "job": "up", "enabled": true }));
    }
}

#[test]
fn the_preparation_needs_an_account_that_no_agent_controls() {
    let m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let mut bot = m.connect(BOT);
    let mut admin = m.connect(ANN);
    m.groups(me(), vec!["preview", "docker"]);
    let reply = bot.up();
    assert_eq!(reply["code"], "broken_job", "{reply}");
    m.groups(me(), vec!["preview"]);
    m.edit_job("[\"bot\", \"bot2\"]", "[\"bot\"]");
    for (account, why) in [
        ("bot2", "agent account"),
        ("ann", "group wheel"),
        ("nobody-here", "no such account"),
    ] {
        m.edit_job("\"preview\"", &format!("{account:?}"));
        let reply = bot.up();
        assert_eq!(reply["code"], "broken_job", "{reply}");
        assert!(reply["message"].as_str().unwrap().contains(why), "{reply}");
        m.edit_job(&format!("account = {account:?}"), "account = \"preview\"");
    }
    // The preparation's own files count as well.
    mode(&m.path("prepare"), 0o777);
    assert_eq!(bot.up()["code"], "unsafe_files");
    let reply = bot.ask(json!({ "type": "job_start", "job": "up", "inputs": { "stack": "-x" } }));
    assert_eq!(reply["code"], "invalid_input");
    admin.silent();
}

#[test]
fn an_open_request_survives_a_restart_and_a_preparation_does_not() {
    let mut m = Machine::with("job_stop_seconds = 0", Duration::from_secs(60));
    m.ask_job(PREVIEW, &m.apply());
    let id = m.connect(BOT).asked();
    m.connect(ANN).expect("request");
    m.restart();
    let mut admin = m.connect(ANN);
    assert_eq!(
        admin.expect("request")["details"],
        "preview would change ca\n"
    );
    admin.answer(&id, "approve");
    assert_eq!(m.connect(BOT).wait(&id)["exit_code"], 0);
    let applied = m.path("applied");
    assert_eq!(
        std::fs::read_to_string(&applied).unwrap().lines().count(),
        1
    );
    std::fs::remove_file(applied).unwrap();

    // Approved, but the service stopped before it started.
    let id = m.connect(BOT).asked();
    m.connect(ANN).expect("request");
    m.set_phase(&id, "approved");
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "not_run");
    m.nothing_left(&id);

    // The request was never stored.
    let id = m.connect(BOT).asked();
    m.connect(ANN).expect("request");
    std::fs::remove_dir_all(m.path(&format!("state/requests/{id}"))).unwrap();
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "not_run");
    m.nothing_left(&id);

    let began = m.path("began");
    m.ask_job(
        &format!(
            "echo $$ > {0}.new; mv {0}.new {0}; exec sleep 60",
            began.display()
        ),
        &m.apply(),
    );
    let id = m.connect(BOT).asked();
    let since = Instant::now();
    while !began.exists() {
        assert!(since.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(10));
    }
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "not_run");
    let pid = std::fs::read_to_string(&began).unwrap();
    let stat = std::fs::read_to_string(format!("/proc/{}/stat", pid.trim()));
    assert!(stat.is_err() || stat.unwrap().contains(") Z "));
    m.connect(ANN).silent();
}

#[test]
fn a_preview_that_changed_on_disk_is_not_shown() {
    let mut m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let id = m.connect(BOT).asked();
    m.connect(ANN).expect("request");
    let file = m.path(&format!("state/requests/{id}/details"));
    std::fs::remove_file(&file).unwrap();
    std::fs::write(&file, "harmless").unwrap();
    m.restart();
    m.connect(ANN).silent();
}

#[test]
fn what_the_command_does_not_show_is_pointed_out() {
    let m = Machine::new();
    m.ask_job("printf 'a\\033[1mb'; echo x > $2", &m.apply());
    m.edit_job("args = [{ input = \"stack\" }, ", "args = [");
    let mut admin = m.connect(ANN);
    m.connect(BOT).asked();
    let warnings = admin.expect("request")["warnings"].to_string();
    assert!(warnings.contains("invisible characters"), "{warnings}");
    assert!(warnings.contains("stack=\\\"ca\\\""), "{warnings}");
}

#[test]
fn requests_of_jobs_count_towards_the_limits() {
    let m = Machine::with("max_requests_per_window = 1", Duration::from_secs(60));
    m.ask_job(PREVIEW, &m.apply());
    let mut bot = m.connect(BOT);
    let id = bot.asked();
    m.connect(ANN).expect("request");
    bot.ask(json!({ "type": "cancel", "id": id }));
    assert_eq!(bot.up()["code"], "too_many_requests");
}
