// SPDX-License-Identifier: Apache-2.0
//! Jobs that ask every time, with made-up accounts and a stand-in for `sudo`.
//!
//! The account that prepares them, `preview`, has the user ID of whoever runs
//! the tests, because only root could give files to another. So these can't run
//! as root; `root.sh` has the same with real accounts.
#![cfg(target_os = "linux")]

mod common;

use common::*;
use serde_json::json;
use std::time::{Duration, Instant};
use sudo_approver::files::sha256;

#[test]
fn an_admin_reviews_the_preview_and_the_job_runs_with_its_plan() {
    let m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.asked();
    let request = admin.expect("request");
    assert_eq!(request["id"], id);
    assert_eq!(request["requester"], "bot");
    let (sha, preview) = parts(&request);
    assert_eq!(preview, "preview would change ca\n");
    assert_eq!(sha, sha256(preview.as_bytes()));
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
    assert_eq!(request["details"], "Job: up\nDescription: x\n");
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
    // Exactly the limit is fine, and none of it is cut off: neither for what the
    // service writes above it, nor when JSON writes each character as six.
    m.ask_job(
        &format!("echo x > $2; head -c {limit} /dev/zero | tr '\\0' '\\1'"),
        &m.apply(),
    );
    bot.asked();
    let request = admin.expect("request");
    assert!(parts(&request).1 == "\u{1}".repeat(limit), "cut off");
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
    let m = Machine::with("max_requests_per_window = 100", Duration::from_secs(60));
    let mut bot = m.connect(BOT);
    for (what, why) in [
        ("plan", "saved plan changed"),
        ("plan mode", "writable by others"),
        ("Pulumi.yaml", "Pulumi.yaml changed"),
        ("repo/src/dns.ts", "repo changed"),
        ("added", "repo changed"),
        ("removed", "repo changed"),
        ("someone's file", "dns.ts is writable by others"),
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
            "Pulumi.yaml" | "repo/src/dns.ts" => std::fs::write(m.path(what), "y").unwrap(),
            "added" => {
                std::fs::write(m.path("repo/src/new.ts"), "").unwrap();
                mode(&m.path("repo/src/new.ts"), 0o644);
            }
            "removed" => {
                // The one that was added is still there from the last time.
                std::fs::remove_file(m.path("repo/src/new.ts")).unwrap();
            }
            "someone's file" => mode(&m.path("repo/src/dns.ts"), 0o666),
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
    m.groups(me(), vec!["preview", "bot"]);
    let reply = bot.up();
    let why = reply["message"].as_str().unwrap();
    assert!(
        why.contains("in the group bot, like the agent account bot"),
        "{reply}"
    );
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
    let request = admin.expect("request");
    assert_eq!(parts(&request).1, "preview would change ca\n");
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
    m.restart_while_preparing();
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

#[test]
fn a_key_for_the_preparations_account_stops_the_next_preparation() {
    let m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    m.groups(me(), vec!["preview", "has-key"]);
    let id = bot.unprepared("preview can't prepare a job: it has SSH keys");
    m.nothing_left(&id);
    admin.silent();
    m.groups(me(), vec!["preview"]);
    bot.asked();
    admin.expect("request");
}

#[test]
fn a_folder_that_changes_during_the_preparation_asks_nobody() {
    let m = Machine::new();
    let file = m.path("repo/src/dns.ts");
    let change = format!("{PREVIEW}; echo y > {}", file.display());
    m.ask_job(&change, &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.unprepared("repo changed after the request was made");
    m.nothing_left(&id);
    // Before anything runs: one file that others can change.
    m.ask_job(&format!("touch {}", m.path("began").display()), "true");
    mode(&file, 0o666);
    let id = bot.unprepared("dns.ts is writable by others");
    m.nothing_left(&id);
    assert!(!m.path("began").exists());
    admin.silent();
}

#[test]
fn the_agent_is_told_how_a_job_ended() {
    let mut m = Machine::with(
        "expires_after_seconds = 100\nmax_requests_per_window = 100",
        Duration::from_secs(60),
    );
    m.ask_job(PREVIEW, &m.apply());
    for how in ["completed", "denied", "expired", "not_run"] {
        let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
        let id = bot.asked_for("agt_1");
        let request = admin.expect("request");
        assert_eq!(request["notify_agent_id"], "agt_1");
        match how {
            "completed" => admin.answer(&id, "approve"),
            "denied" => admin.answer(&id, "deny"),
            "expired" => {
                m.set(&id, "expires_at", json!("2026-01-01T00:00:00Z"));
                m.restart();
                admin = m.connect(ANN);
            }
            _ => {
                std::fs::write(m.path("Pulumi.yaml"), "y").unwrap();
                admin.answer(&id, "approve");
            }
        }
        if how != "expired" {
            admin.expect("resolved");
        }
        let finished = admin.expect("finished");
        assert_eq!(
            (&finished["id"], &finished["notify_agent_id"]),
            (&json!(id), &json!("agt_1"))
        );
        assert_eq!(finished["result"], how);
        assert_eq!(m.connect(BOT).wait(&id)["state"], how);
        admin.send(json!({ "type": "finished_ack", "id": id }));
        admin.silent();
    }
    // Withdrawn: the agent knows.
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.asked_for("agt_1");
    admin.expect("request");
    bot.ask(json!({ "type": "cancel", "id": id }));
    assert_eq!(admin.expect("resolved")["outcome"], "cancelled");
    m.service.tick();
    admin.silent();
}

#[test]
fn the_agent_is_told_of_a_preparation_that_failed() {
    let mut m = Machine::with("job_stop_seconds = 0", Duration::from_secs(60));
    m.ask_job("echo secret; echo x > $2; exit 4", &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let id = bot.asked_for("agt_1");
    let finished = admin.expect("finished");
    assert_eq!(
        finished,
        json!({ "type": "finished", "id": id, "notify_agent_id": "agt_1", "result": "not_run" })
    );
    let end = bot.wait(&id);
    assert!(end["reason"].as_str().unwrap().contains("exit code 4"));
    assert_eq!(text(&bot.output(&id)), "secret\n");
    m.nothing_left(&id);
    // Nobody can answer it.
    admin.answer(&id, "approve");
    assert_eq!(admin.expect("error")["code"], "not_open");
    // Told until WorkFort confirms it, also after a restart, and then never again.
    m.restart();
    let mut admin = m.connect(ANN);
    assert_eq!(admin.expect("finished"), finished);
    admin.send(json!({ "type": "finished_ack", "id": id }));
    m.service.tick();
    admin.silent();
    m.restart();
    m.service.tick();
    let mut admin = m.connect(ANN);
    admin.silent();

    // Out of time.
    m.ask_job("sleep 60", &m.apply());
    m.edit_job(
        "true }]\ntimeout_seconds = 30",
        "true }]\ntimeout_seconds = 1",
    );
    let id = m.connect(BOT).asked_for("agt_1");
    let finished = admin.expect("finished");
    assert_eq!(
        (&finished["id"], &finished["result"]),
        (&json!(id), &json!("not_run"))
    );
    admin.send(json!({ "type": "finished_ack", "id": id }));

    // Withdrawn, and without an agent: nobody.
    m.ask_job("sleep 60", &m.apply());
    let mut bot = m.connect(BOT);
    let id = bot.asked_for("agt_1");
    bot.ask(json!({ "type": "cancel", "id": id }));
    assert_eq!(bot.wait(&id)["state"], "cancelled");
    m.ask_job("exit 4", &m.apply());
    bot.unprepared("exit code 4");
    m.service.tick();
    admin.silent();
}

#[test]
fn the_agent_is_told_when_the_service_stopped_before_anyone_was_asked() {
    let mut m = Machine::with("job_stop_seconds = 0", Duration::from_secs(60));
    // During the preparation.
    let began = m.path("began");
    m.ask_job(
        &format!("touch {}; exec sleep 60", began.display()),
        &m.apply(),
    );
    let preparing = m.connect(BOT).asked_for("agt_1");
    let since = Instant::now();
    while !began.exists() {
        assert!(since.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(10));
    }
    m.restart_while_preparing();
    assert_eq!(m.connect(BOT).wait(&preparing)["state"], "not_run");
    m.service.tick();
    let mut admin = m.connect(ANN);
    let finished = admin.expect("finished");
    assert_eq!(
        (&finished["id"], &finished["result"]),
        (&json!(preparing), &json!("not_run"))
    );
    admin.send(json!({ "type": "finished_ack", "id": preparing }));
    admin.silent();
}

/// The agent is told once that nobody was asked, also after another restart.
fn told_once(m: &mut Machine, id: &str) {
    let mut admin = m.connect(ANN);
    m.service.tick();
    let finished = admin.expect("finished");
    assert_eq!(
        finished,
        json!({ "type": "finished", "id": id, "notify_agent_id": "agt_1", "result": "not_run" })
    );
    admin.send(json!({ "type": "finished_ack", "id": id }));
    m.service.tick();
    admin.silent();
    m.restart();
    m.service.tick();
    m.connect(ANN).silent();
}

#[test]
fn the_agent_is_told_when_the_service_stopped_while_it_stored_the_request() {
    let mut m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let id = m.connect(BOT).asked_for("agt_1");
    m.connect(ANN).expect("request");
    // Waits until the request is stored and the run knows it.
    m.service.tick();
    // Back to where the run is open and the request only has its folder.
    let run = m.path(&format!("state/job-runs/{id}/run.json"));
    let mut stored: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&run).unwrap()).unwrap();
    assert_eq!(stored["stage"], "open", "{stored}");
    assert_eq!(stored["asked"]["notify_agent_id"], json!(null));
    stored["asked"]["notify_agent_id"] = json!("agt_1");
    std::fs::write(&run, stored.to_string()).unwrap();
    let request = m.path(&format!("state/requests/{id}"));
    std::fs::remove_dir_all(&request).unwrap();
    std::fs::create_dir(&request).unwrap();
    // One that is there but can't be read is kept.
    let unreadable = m.record("unreadable");
    std::fs::create_dir(unreadable.parent().unwrap()).unwrap();
    std::fs::write(&unreadable, "{").unwrap();

    m.restart();
    assert!(!request.exists());
    assert_eq!(m.connect(BOT).wait(&id)["state"], "not_run");
    told_once(&mut m, &id);
    assert_eq!(std::fs::read_to_string(&unreadable).unwrap(), "{");
    m.nothing_left(&id);
}

#[test]
fn the_agent_is_told_once_the_request_can_be_stored() {
    // The preparation fails, or only storing the request for the admins does.
    for (prepare, why) in [("exit 4", "exit code 4"), (PREVIEW, "can't be stored")] {
        let mut m = Machine::new();
        m.ask_job(prepare, &m.apply());
        let mut admin = m.connect(ANN);
        let requests = m.path("state/requests");
        mode(&requests, 0o500);
        let mut bot = m.connect(BOT);
        let id = bot.asked_for("agt_1");
        let end = bot.wait(&id);
        assert_eq!(end["state"], "not_run", "{end}");
        assert!(end["reason"].as_str().unwrap().contains(why), "{end}");
        for _ in 0..2 {
            m.service.tick();
        }
        assert!(!m.record(&id).exists());
        admin.silent();
        drop(admin);
        mode(&requests, 0o700);
        told_once(&mut m, &id);
        m.nothing_left(&id);
    }
}

#[test]
fn only_a_job_that_asks_can_wake_an_agent() {
    let m = Machine::new();
    m.ask_job(PREVIEW, &m.apply());
    let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
    let start = |agent: &str| json!({ "type": "job_start", "job": "up", "inputs": { "stack": "ca" }, "notify_agent_id": agent });
    for bad in ["", "a b", "a\nb"] {
        assert_eq!(bot.ask(start(bad))["code"], "invalid", "{bad:?}");
    }
    let program = m.program("apply", "touch \"$0.ran\"");
    m.install(&format!(
        "name = \"up\"\ndescription = \"x\"\nexecutable = {program:?}\naccounts = [\"bot\"]\ntimeout_seconds = 9\n"
    ));
    let reply = bot.ask(json!({ "type": "job_start", "job": "up", "notify_agent_id": "agt_1" }));
    assert_eq!(reply["code"], "invalid", "{reply}");
    assert!(reply["message"].as_str().unwrap().contains("--wait"));
    let runs = bot.ask(json!({ "type": "job_runs" }));
    assert_eq!(runs["runs"], json!([]));
    assert!(!m.path("apply.ran").exists());
    admin.silent();
}

#[test]
fn the_wrapper_names_the_agent_to_wake() {
    let m = Machine::new();
    let program = m.program("apply", "echo hi");
    m.install(&format!(
        "name = \"up\"\ndescription = \"x\"\nexecutable = {program:?}\naccounts = [\"bot\"]\ntimeout_seconds = 9\nask_every_time = true\n"
    ));
    {
        let mut accounts = m.accounts.lock().unwrap();
        let bot = accounts.remove(&BOT).unwrap();
        accounts.insert(me(), bot);
    }
    let socket = m.path("socket");
    let listener = sudo_approver::server::bind(&socket).unwrap();
    let service = std::sync::Arc::clone(&m.service);
    std::thread::spawn(move || sudo_approver::server::serve(service, listener));
    let mut admin = m.connect(ANN);
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_workfort-sudo-approve"))
        .arg("--socket")
        .arg(&socket)
        .args(["--notify-agent", "agt_1", "--start-job", "up"])
        .env_remove("SUDO_UID")
        .output()
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{error}");
    let id = String::from_utf8(output.stdout).unwrap().trim().to_owned();
    let request = admin.expect("request");
    assert_eq!(
        (&request["id"], &request["notify_agent_id"]),
        (&json!(id), &json!("agt_1"))
    );
    admin.answer(&id, "approve");
    admin.expect("resolved");
    let finished = admin.expect("finished");
    assert_eq!(
        (&finished["result"], &finished["exit_code"]),
        (&json!("completed"), &json!(0))
    );
}
