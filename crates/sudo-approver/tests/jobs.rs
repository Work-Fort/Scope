// SPDX-License-Identifier: Apache-2.0
//! Approved jobs over the socket, with made-up accounts and a stand-in for
//! `sudo`, so that this runs without root.
#![cfg(target_os = "linux")]

mod common;

use common::*;
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};

const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

impl Machine {
    /// Installs the job `deploy`, which runs `body` with the inputs.
    fn job(&self, body: &str) {
        self.job_with(body, "timeout_seconds = 30");
    }

    fn job_with(&self, body: &str, more: &str) {
        let program = self.program("deploy", body);
        std::fs::write(self.path("compose.yaml"), "x").unwrap();
        mode(&self.path("compose.yaml"), 0o644);
        std::fs::create_dir_all(self.path("jobs")).unwrap();
        let text = format!(
            r#"
name = "deploy"
description = "Deploys a service"
executable = {program:?}
args = ["to", {{ input = "service" }}, {{ input = "digest" }}]
accounts = ["bot", "ann"]
files = [{:?}]
{more}
[inputs.service]
choices = ["web", "chat"]
[inputs.digest]
pattern = "sha256:[0-9a-f]{{64}}"
"#,
            self.path("compose.yaml")
        );
        let file = self.path("jobs/deploy.toml");
        let _ = std::fs::remove_file(&file);
        std::fs::write(&file, text).unwrap();
        mode(&file, 0o644);
    }

    /// Waits until a run has created this file.
    fn appears(&self, name: &str) {
        let began = Instant::now();
        while !self.path(name).exists() {
            assert!(began.elapsed() < Duration::from_secs(10), "{name}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Client {
    fn start(&mut self, service: &str, digest: &str) -> Value {
        self.ask(json!({
            "type": "job_start", "job": "deploy",
            "inputs": { "service": service, "digest": digest },
        }))
    }
    fn started(&mut self) -> String {
        let reply = self.start("web", DIGEST);
        assert_eq!(reply["type"], "job_started", "{reply}");
        reply["id"].as_str().unwrap().to_owned()
    }
    fn refused(&mut self, code: &str) {
        let reply = self.start("web", DIGEST);
        assert_eq!(reply["code"], code, "{reply}");
    }
    fn switch(&mut self, enabled: bool) -> Value {
        self.ask(json!({ "type": "job_switch", "job": "deploy", "enabled": enabled }))
    }
    fn jobs(&mut self) -> Vec<Value> {
        let reply = self.ask(json!({ "type": "job_list" }));
        reply["jobs"].as_array().expect("jobs").clone()
    }
    fn nonce(&mut self) -> String {
        self.jobs()[0]["state"]["nonce"].as_str().unwrap().into()
    }
    fn runs(&mut self) -> Vec<Value> {
        let reply = self.ask(json!({ "type": "job_runs" }));
        reply["runs"].as_array().expect("runs").clone()
    }
}

/// Holds the job until the test creates the file `go`.
fn until_go(m: &Machine) -> String {
    let dir = m.path("");
    let dir = dir.display();
    format!("touch {dir}/began\nwhile [ ! -e {dir}/go ]; do sleep 0.02; done\ntouch {dir}/done")
}

#[test]
fn a_job_runs_at_once_and_is_remembered() {
    let mut m = Machine::new();
    m.job("echo \"$#:$1:$2:$3:$(pwd):$HOME:${CARGO_MANIFEST_DIR-clean}\"; exit 3");
    let mut admin = m.connect(ANN);
    let mut bot = m.connect(BOT);
    let id = bot.started();
    let end = bot.wait(&id);
    assert_eq!(
        (&end["state"], &end["exit_code"]),
        (&json!("completed"), &json!(3))
    );
    let out = text(&bot.output(&id));
    assert_eq!(out, format!("3:to:web:{DIGEST}:/:/root:clean\n"));
    // No request, so no admin was asked.
    admin.silent();

    m.restart();
    let run = m.connect(BOT).runs().remove(0);
    assert_eq!(run["id"], id);
    assert_eq!(run["account"], "bot");
    assert_eq!(run["inputs"], json!({ "service": "web", "digest": DIGEST }));
    assert_eq!(
        (&run["result"], &run["exit_code"]),
        (&json!("completed"), &json!(3))
    );
    assert!(run["started_at"].is_string() && run["ended_at"].is_string());
}

#[test]
fn bad_inputs_start_nothing() {
    let m = Machine::new();
    m.job("true");
    let mut bot = m.connect(BOT);
    let long = format!("{DIGEST}0");
    for (service, digest) in [
        ("other", DIGEST),
        ("web; touch /tmp/x", DIGEST),
        ("$(id)", DIGEST),
        ("-web", DIGEST),
        ("web", "sha256:xyz"),
        ("web", &long),
        ("web", &DIGEST[1..]),
        ("web", ""),
    ] {
        let reply = bot.start(service, digest);
        assert_eq!(
            reply["code"], "invalid_input",
            "{service} {digest}: {reply}"
        );
    }
    let reply = bot.ask(json!({ "type": "job_start", "job": "deploy" }));
    assert_eq!(reply["code"], "invalid_input");
    for job in ["other", "../jobs/deploy", ""] {
        let reply = bot.ask(json!({ "type": "job_start", "job": job }));
        assert_eq!(reply["code"], "not_found", "{job}");
    }
    assert!(bot.runs().is_empty());
}

#[test]
fn files_others_can_change_stop_the_start() {
    let m = Machine::new();
    m.job("true");
    let mut bot = m.connect(BOT);
    for (name, usual) in [("deploy", 0o755), ("compose.yaml", 0o644)] {
        mode(&m.path(name), 0o777);
        bot.refused("unsafe_files");
        mode(&m.path(name), usual);
        let id = bot.started();
        bot.wait(&id);
    }
    mode(&m.path("jobs/deploy.toml"), 0o666);
    bot.refused("broken_job");
    mode(&m.path("jobs/deploy.toml"), 0o644);
    mode(&m.path("jobs"), 0o777);
    bot.refused("broken_job");
    mode(&m.path("jobs"), 0o755);
    assert_eq!(bot.runs().len(), 2);
}

#[test]
fn only_listed_accounts_start_and_see_a_job() {
    let m = Machine::new();
    m.job("echo secret");
    let id = m.connect(BOT).started();
    m.connect(BOT).wait(&id);
    for uid in [BOT2, GUEST] {
        let mut other = m.connect(uid);
        other.refused("not_allowed");
        assert!(other.jobs().is_empty() && other.runs().is_empty());
        assert_eq!(other.wait(&id)["code"], "not_found");
        assert_eq!(other.output(&id)["code"], "not_found");
    }
    // Root isn't listed, but sees everything.
    let mut root = m.connect(0);
    root.refused("not_allowed");
    assert_eq!((root.jobs().len(), root.runs().len()), (1, 1));
    assert_eq!(text(&root.output(&id)), "secret\n");
    // So do admins, on the connection that also brings them requests.
    let mut ann = m.connect(ANN);
    assert_eq!((ann.jobs().len(), ann.runs().len()), (1, 1));
    assert_eq!(ann.output(&id)["code"], "not_found");
    let own = ann.started();
    assert_eq!(ann.wait(&own)["state"], "completed");
    m.connect(BEN).refused("not_allowed");
}

#[test]
fn a_job_runs_once_at_a_time() {
    let m = Machine::new();
    m.job(&until_go(&m));
    let id = m.connect(BOT).started();
    let codes: Vec<Value> = std::thread::scope(|s| {
        let tries: Vec<_> = (0..8)
            .map(|_| s.spawn(|| m.connect(BOT).start("chat", DIGEST)["code"].clone()))
            .collect();
        tries.into_iter().map(|t| t.join().unwrap()).collect()
    });
    assert_eq!(codes, vec![json!("already_running"); 8]);
    let mut bot = m.connect(BOT);
    assert_eq!(bot.jobs()[0]["running"], id);
    assert!(bot.runs()[0].get("result").is_none());
    std::fs::write(m.path("go"), "").unwrap();
    bot.wait(&id);
    let next = bot.started();
    assert_eq!(bot.wait(&next)["state"], "completed");
}

#[test]
fn a_run_that_takes_too_long_is_stopped_with_all_it_started() {
    let m = Machine::with("job_stop_seconds = 1", Duration::from_secs(60));
    // The first ignores the polite request, the second left the session.
    let dir = m.path("");
    let body = format!(
        "trap '' TERM\n(while :; do sleep 0.1; date +%N > {0}/one; done) &\nsetsid sh -c 'while :; do sleep 0.1; date +%N > {0}/two; done' &\nwait",
        dir.display()
    );
    m.job_with(&body, "timeout_seconds = 1");
    let mut bot = m.connect(BOT);
    let began = Instant::now();
    let id = bot.started();
    let end = bot.wait(&id);
    assert_eq!(end["state"], "timed_out", "{end}");
    assert!(end["exit_code"].is_null());
    assert!(began.elapsed() >= Duration::from_secs(1));
    let read = |name: &str| std::fs::read(m.path(name)).unwrap();
    let before = (read("one"), read("two"));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!((read("one"), read("two")), before);
    assert_eq!(bot.runs()[0]["result"], "timed_out");
}

#[test]
fn off_stops_new_runs_and_not_the_one_in_progress() {
    let mut m = Machine::new();
    m.job(&until_go(&m));
    let mut bot = m.connect(BOT);
    let id = bot.started();
    m.appears("began");
    for uid in [BOT, ANN, GUEST] {
        assert_eq!(m.connect(uid).switch(false)["code"], "not_allowed");
    }
    assert_eq!(m.connect(0).switch(false)["type"], "job_switched");
    bot.refused("job_off");
    assert!(!m.path("done").exists());
    std::fs::write(m.path("go"), "").unwrap();
    let end = bot.wait(&id);
    assert_eq!(
        (&end["state"], &end["exit_code"]),
        (&json!("completed"), &json!(0))
    );
    assert!(m.path("done").exists());
    bot.refused("job_off");
    // Still off after a restart, and when the file is installed again.
    m.restart();
    let mut bot = m.connect(BOT);
    bot.refused("job_off");
    m.job("true");
    bot.refused("job_off");
    m.connect(0).switch(true);
    let id = bot.started();
    bot.wait(&id);
}

#[test]
fn the_nonce_changes_with_each_switch_and_installation() {
    let mut m = Machine::new();
    m.job("true");
    let mut root = m.connect(0);
    let mut seen = vec![root.nonce()];
    assert_eq!(root.nonce(), seen[0]);
    m.restart();
    let mut root = m.connect(0);
    assert_eq!(root.nonce(), seen[0]);
    for step in 0..4 {
        match step {
            0 => drop(root.switch(false)),
            1 => drop(root.switch(true)),
            // The same text once more.
            2 => m.job("true"),
            _ => m.job_with("true", "timeout_seconds = 31"),
        }
        let nonce = root.nonce();
        assert!(nonce.len() == 32 && !seen.contains(&nonce), "step {step}");
        seen.push(nonce);
    }
}

#[test]
fn a_job_whose_state_is_unreadable_does_not_start() {
    let m = Machine::new();
    m.job("true");
    let mut root = m.connect(0);
    root.switch(false);
    std::fs::write(m.path("state/job-state/deploy.json"), "{").unwrap();
    m.connect(BOT).refused("internal");
    assert!(root.jobs()[0]["error"].is_string());
    root.switch(true);
    let mut bot = m.connect(BOT);
    let id = bot.started();
    bot.wait(&id);
}

#[test]
fn a_run_goes_on_and_keeps_its_job_busy_across_a_restart() {
    let mut m = Machine::new();
    m.job(&until_go(&m));
    let id = m.connect(BOT).started();
    m.appears("began");
    m.restart();
    let mut bot = m.connect(BOT);
    bot.refused("already_running");
    assert_eq!(bot.state(&id), "running");
    std::fs::write(m.path("go"), "").unwrap();
    let end = bot.wait(&id);
    assert_eq!(end["state"], "unknown", "{end}");
    let next = bot.started();
    assert_eq!(bot.wait(&next)["state"], "completed");
}

#[test]
fn a_run_from_before_a_restart_still_has_its_time_limit() {
    let mut m = Machine::with("job_stop_seconds = 1", Duration::from_secs(60));
    m.job_with(&until_go(&m), "timeout_seconds = 3");
    let id = m.connect(BOT).started();
    m.appears("began");
    // Only the restarted service may stop it here.
    let file = m.path(&format!("state/job-runs/{id}/run.json"));
    let mut run: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    run["timeout_seconds"] = json!(0);
    std::fs::write(&file, run.to_string()).unwrap();
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "timed_out");
    assert!(!m.path("done").exists());
}

#[test]
fn a_run_that_never_began_is_not_started_later() {
    let mut m = Machine::new();
    m.job(&format!("echo x >> {}", m.path("count").display()));
    let id = m.connect(BOT).started();
    m.connect(BOT).wait(&id);
    let dir = m.path(&format!("state/job-runs/{id}"));
    let undo = |boot: Option<&str>| {
        let file = dir.join("run.json");
        let mut run: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        run.as_object_mut().unwrap().remove("result");
        if let Some(boot) = boot {
            run["boot_id"] = json!(boot);
        }
        std::fs::write(&file, run.to_string()).unwrap();
    };
    std::fs::remove_file(dir.join("process")).unwrap();
    undo(None);
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "not_run");
    // After a restart of the machine, nobody knows.
    undo(Some("earlier"));
    m.restart();
    assert_eq!(m.connect(BOT).wait(&id)["state"], "unknown");
    assert_eq!(lines(&m.path("count")), 1);
}

#[test]
fn the_last_hundred_runs_are_kept() {
    let m = Machine::new();
    m.job("true");
    let mut bot = m.connect(BOT);
    let first = bot.started();
    bot.wait(&first);
    for _ in 0..101 {
        let id = bot.started();
        bot.wait(&id);
    }
    assert_eq!(bot.wait(&first)["code"], "not_found");
    assert!(!m.path(&format!("state/job-runs/{first}")).exists());
    assert_eq!(bot.runs().len(), 100);
}

#[test]
fn the_wrapper_starts_and_lists_jobs() {
    let m = Machine::with("job_stop_seconds = 0", Duration::from_secs(60));
    m.job_with(
        "echo \"out $2\"; [ \"$2\" = web ] || sleep 60; exit 7",
        "timeout_seconds = 1",
    );
    let account = ("ann", vec!["ann", "wheel"]);
    m.accounts.lock().unwrap().remove(&ANN);
    m.accounts.lock().unwrap().insert(me(), account);
    let socket = m.path("socket");
    let listener = sudo_approver::server::bind(&socket).unwrap();
    let service = std::sync::Arc::clone(&m.service);
    std::thread::spawn(move || sudo_approver::server::serve(service, listener));
    let run = |args: &[&str]| {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_workfort-sudo-approve"))
            .arg("--socket")
            .arg(&socket)
            .args(args)
            .env_remove("SUDO_UID")
            .output()
            .unwrap();
        let out = String::from_utf8(output.stdout).unwrap();
        let err = String::from_utf8(output.stderr).unwrap();
        (output.status.code().unwrap(), out, err)
    };
    let digest = format!("digest={DIGEST}");
    let start = |service: &str| {
        let (code, id, err) = run(&["--start-job", "deploy", service, &digest]);
        assert_eq!(code, 0, "{err}");
        id.trim().to_owned()
    };
    let id = start("service=web");
    let (code, out, _) = run(&["--wait", &id]);
    assert_eq!((code, out.as_str()), (7, "out web\n"));
    let slow = start("service=chat");
    let (code, out, err) = run(&["--wait", &slow]);
    assert_eq!((code, out.as_str()), (124, "out chat\n"), "{err}");
    let (_, out, _) = run(&["--job-runs"]);
    let shown: Vec<&str> = out.lines().collect();
    assert!(shown[0].contains(&slow) && shown[0].contains("timed out"));
    assert!(shown[1].contains(&id) && shown[1].contains("exit code 7"));
    assert!(shown[1].contains("service=\"web\""));
    let (_, out, _) = run(&["--jobs"]);
    assert!(out.starts_with("deploy (on)\n"), "{out}");
    assert!(out.contains("<service> <digest>") && out.contains("one of web, chat"));
    let (code, _, err) = run(&["--start-job", "deploy", "service=x", &digest]);
    assert!(code == 2 && err.contains("invalid_input"), "{err}");
}

#[test]
fn a_job_file_is_shown_in_full_when_an_agent_asks_to_install_it() {
    let m = Machine::new();
    // The real program insists on root, so a stand-in takes its place.
    let installer = m.program("workfort-sudo-approver", "cat \"$2\"");
    let file = job_script(&installer, "/usr/bin/true");
    let mut bot = m.connect(BOT);
    let id = bot.submit_with(json!({ "argv": [], "script": file }));
    let mut admin = m.connect(ANN);
    let request = admin.expect("request");
    assert_eq!(request["script"], file);
    assert_ne!(request["inline_approve"], true);
    assert_eq!(request["argv"][1], "install-job");
    let warnings = json!([
        "This installs the job deploy. deployer, bot can then run it as root at any time, without asking"
    ]);
    assert_eq!(request["warnings"], warnings);
    admin.answer(&id, "approve");
    assert_eq!(bot.wait(&id)["exit_code"], 0);
    assert_eq!(text(&bot.output(&id)), file);
    // One that asks every time says so, and who prepares it.
    admin.expect("resolved");
    let more = "= 30\nask_every_time = true\n[preparation]\naccount = \"guest\"\nexecutable = \"/usr/bin/true\"\ntimeout_seconds = 9";
    let asks = file.replace("= 30", more);
    bot.submit_with(json!({ "argv": [], "script": asks }));
    let warnings = admin.expect("request")["warnings"].to_string();
    assert!(
        warnings.contains("an admin approves each run"),
        "{warnings}"
    );
    assert!(warnings.contains("preparation runs as guest"), "{warnings}");
    let agent = asks.replace("guest", "bot2");
    let reply = bot.ask(json!({ "type": "submit", "cwd": "/", "argv": [], "script": agent }));
    assert_eq!(reply["code"], "invalid", "{reply}");
    // Switching a job on needs the Review window too.
    bot.submit(&[&installer, "job-on", "deploy"]);
    let request = admin.expect("request");
    assert_ne!(request["inline_approve"], true);
    assert!(request["warnings"][0].as_str().unwrap().contains("jobs"));
}

#[test]
fn a_command_on_the_approvers_own_files_needs_the_review_window() {
    let m = Machine::with(
        "inline_approve_max_length = 200\nmax_requests_per_window = 100",
        Duration::from_secs(60),
    );
    m.job("true");
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    std::fs::create_dir(m.path("other")).unwrap();
    std::os::unix::fs::symlink(m.path("state/job-state"), m.path("other/link")).unwrap();
    let at = |name: &str| m.path(name).to_str().unwrap().to_owned();
    let mut ask = |argv: &[&str], cwd: &str| {
        let id = bot.submit_with(json!({ "argv": argv, "cwd": cwd }));
        let request = admin.expect("request");
        admin.answer(&id, "deny");
        admin.expect("resolved");
        let warnings = request["warnings"].to_string();
        let warned = warnings.contains("the sudo approver");
        // Only the warning may make the difference.
        assert_eq!(request["inline_approve"] == true, !warned, "{request}");
        warned
    };
    for path in [
        at("state/job-state/deploy.json"),
        at("jobs/deploy.toml"),
        at("plans/x"),
        at("other/link/deploy.json"),
        format!("--file={}", at("state/job-state/deploy.json")),
        format!("-f{}", at("jobs/deploy.toml")),
        at("state/job-state"),
        at("conf/my.toml"),
        at("conf"),
        at("other/.."),
        "/".to_owned(),
        "-C/".to_owned(),
        "--root=/".to_owned(),
    ] {
        assert!(ask(&["rm", &path], "/"), "{path}");
    }
    assert!(ask(&["cp", "/etc/hosts", &at("jobs")], "/"));
    assert!(ask(&["tar", "-C", "/"], "/"));
    assert!(ask(&["rm", "."], &at("")));
    assert!(ask(&["rm", ".."], &at("other")));
    assert!(ask(&["rm", "deploy.json"], &at("state/job-state")));
    for fine in ["/etc/hosts", "web/", "https://example.com/", "nginx"] {
        assert!(!ask(&["rm", fine], "/"), "{fine}");
    }
    assert!(!ask(&["rm", &at("other/job-state/deploy.json")], "/"));
    assert!(!ask(&["rm", &at("other")], "/"));
}

/// A job file that installs itself.
fn job_script(installer: &str, executable: &str) -> String {
    format!(
        r#"#!{installer} install-job
name = "deploy"
description = "Deploys a service"
executable = {executable:?}
args = ["now"]
accounts = ["deployer", "bot"]
timeout_seconds = 30
"#
    )
}

#[test]
fn a_job_that_can_run_anything_is_pointed_out() {
    let m = Machine::new();
    let installer = m.program("workfort-sudo-approver", "true");
    let docker = m.program("docker", "true");
    let shutdown = m.program("shutdown", "true");
    let mut admin = m.connect(ANN);
    for (program, start, why) in [
        ("/bin/sh", "The job's program ", "is a shell or interpreter"),
        (&shutdown, "In the job: ", "powers off the machine"),
        (
            &docker,
            "The job's program ",
            "docker can start other programs",
        ),
        (
            &installer,
            "The job's program ",
            "can change which jobs run as root",
        ),
    ] {
        let script = job_script(&installer, program);
        m.connect(BOT)
            .submit_with(json!({ "argv": [], "script": script }));
        let request = admin.expect("request");
        let warnings = request["warnings"].as_array().unwrap();
        assert!(warnings[0].as_str().unwrap().contains("without asking"));
        let second = warnings[1].as_str().unwrap();
        assert!(
            second.starts_with(start) && second.contains(why),
            "{second}"
        );
    }
}

#[test]
fn a_job_file_that_could_not_be_installed_is_refused_at_once() {
    let m = Machine::new();
    let installer = m.program("workfort-sudo-approver", "true");
    let open = m.program("open", "true");
    mode(&m.path("open"), 0o777);
    let good = job_script(&installer, "/usr/bin/true");
    let mut admin = m.connect(ANN);
    let mut bot = m.connect(BOT);
    for (script, args, why) in [
        (good.replace("= 30", "= 0"), json!([]), "timeout_seconds"),
        (good.replace("name =", "nam ="), json!([]), "nam"),
        (
            good.replace("\"now\"", "{ input = \"x\" }"),
            json!([]),
            "no input",
        ),
        (job_script(&installer, "/no/such"), json!([]), "/no/such"),
        // Opening a device can do something, so it must not come to that.
        (job_script(&installer, "/dev/null"), json!([]), "/dev/null"),
        (
            job_script(&installer, &open),
            json!([]),
            "writable by others",
        ),
        // The script must be the job file and nothing else.
        (good.clone(), json!(["x"]), "no arguments"),
        (
            good.replace("install-job", "--config"),
            json!([]),
            "install-job in",
        ),
        (
            good.replace(" install-job", ""),
            json!([]),
            "install-job in",
        ),
    ] {
        let reply =
            bot.ask(json!({ "type": "submit", "cwd": "/", "argv": args, "script": script }));
        assert_eq!(reply["code"], "invalid", "{why}: {reply}");
        assert!(reply["message"].as_str().unwrap().contains(why), "{reply}");
    }
    admin.silent();
    bot.submit_with(json!({ "argv": [], "script": good }));
    admin.expect("request");
}

fn lines(path: &Path) -> usize {
    std::fs::read_to_string(path).unwrap().lines().count()
}

#[test]
fn everything_in_the_jobs_folders_is_checked_at_every_start() {
    let m = Machine::new();
    std::fs::create_dir_all(m.path("repo/deep")).unwrap();
    std::fs::write(m.path("repo/deep/file"), "x").unwrap();
    for (name, usual) in [
        ("repo", 0o755),
        ("repo/deep", 0o755),
        ("repo/deep/file", 0o644),
    ] {
        mode(&m.path(name), usual);
    }
    let more = format!("timeout_seconds = 30\nfolders = [{:?}]", m.path("repo"));
    m.job_with(&format!("echo x >> {}", m.path("ran").display()), &more);
    let mut bot = m.connect(BOT);
    let id = bot.started();
    assert_eq!(bot.wait(&id)["state"], "completed");
    mode(&m.path("repo/deep/file"), 0o666);
    let id = bot.started();
    let end = bot.wait(&id);
    assert_eq!(end["state"], "not_run", "{end}");
    let why = end["reason"].as_str().unwrap();
    assert!(why.contains("deep/file is writable by others"), "{why}");
    let ran = std::fs::read_to_string(m.path("ran")).unwrap();
    assert_eq!(ran.lines().count(), 1);
}
