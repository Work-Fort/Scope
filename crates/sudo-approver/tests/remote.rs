// SPDX-License-Identifier: Apache-2.0
//! Answers signed by approvers' devices, through a made-up Flow that follows
//! the workflow of `flow-template` and, like the real one, checks no signature.
#![cfg(target_os = "linux")]

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use common::*;
use serde_json::{json, Value};
use sudo_approver::devices::Devices;
use sudo_approver::files::sha256;
use sudo_approver::flow::{
    Error, Flow, Item, JobItem, NewItem, JOB_NAME, JOB_OFF, JOB_OFF_REFUSED, JOB_OFF_SEEN,
    JOB_REMOVED, JOB_RUNS, JOB_STATE, JOB_STEP, OPEN_STEPS,
};
use sudo_approver::job_sync::{reconcile_jobs, Told};
use sudo_approver::keys::{verify, SigningKey, ALGORITHM};
use sudo_approver::remote::Answer;
use sudo_approver::sync::{flow_template, pass, pause, reconcile, REFUSAL_FIELD};
use workfort_proto::workfort::flow::v1::ApprovalSignature;

const REMOTE: &str = r#"
[remote]
machine_id = "web-1"
flow_url = "https://flow.example"
flow_instance = "ins_1"
token_file = "/etc/token"
"#;
const REMOTE_ONLY: &str = r#"local_approval = false
[remote]
machine_id = "web-1"
flow_url = "https://flow.example"
flow_instance = "ins_1"
token_file = "/etc/token"
"#;
const REMOTE_BUSY: &str = r#"max_requests_per_window = 100
[remote]
machine_id = "web-1"
flow_url = "https://flow.example"
flow_instance = "ins_1"
token_file = "/etc/token"
"#;
const REMOTE_EXPIRING: &str = r#"expires_after_seconds = 1
[remote]
machine_id = "web-1"
flow_url = "https://flow.example"
flow_instance = "ins_1"
token_file = "/etc/token"
"#;

#[derive(Default, Clone)]
struct FakeItem {
    step: String,
    fields: HashMap<String, String>,
    files: Vec<(String, Vec<u8>)>,
    answers: Vec<Answer>,
}

#[derive(Default)]
struct State {
    /// A call that fails each time.
    broken: Option<&'static str>,
    items: Vec<FakeItem>,
    down: bool,
    /// Leaves every item out of the list of open ones.
    unlisted: bool,
    /// Breaks the connection at the next call of this name: before Flow does
    /// it, or only before it answers.
    fail: Option<(&'static str, bool)>,
    /// Agents woken by the rule, with the step.
    wakes: Vec<(String, String)>,
    transitions: Vec<Value>,
    /// Calls that wrote a job's fields.
    writes: usize,
}

struct FakeFlow(Mutex<State>);

fn broken() -> Error {
    Error::Unavailable("connection reset".into())
}

fn index(id: &str) -> usize {
    id.strip_prefix("wi_").unwrap().parse().unwrap()
}

impl State {
    fn enter(&mut self, n: usize, step: &str, waking: &[&str]) {
        let item = &mut self.items[n];
        item.step = step.into();
        let agent = item.fields.get("notify_agent_id").cloned();
        if let Some(agent) = agent.filter(|_| waking.contains(&step)) {
            self.wakes.push((agent, step.into()));
        }
    }
}

impl FakeFlow {
    fn new(m: &Machine) -> Self {
        let made = flow_template(m.service.remote_config().unwrap(), "role-1");
        let transitions = made["template"]["transitions"].as_array().unwrap().clone();
        // The rule of the template, which this can't evaluate.
        assert!(made["rules"][0]["when"]
            .as_str()
            .unwrap()
            .starts_with(r#"to_step in ["completed","denied","expired","not_run"] &&"#));
        Self(Mutex::new(State {
            transitions,
            ..State::default()
        }))
    }

    /// One call to Flow, which may be away or break off.
    fn on<T>(
        &self,
        name: &str,
        f: impl FnOnce(&mut State) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let mut state = self.0.lock().unwrap();
        if state.down || state.broken == Some(name) {
            return Err(broken());
        }
        let fail = state.fail.filter(|(n, _)| *n == name);
        if fail.is_some() {
            state.fail = None;
        }
        if fail.is_some_and(|(_, done)| !done) {
            return Err(broken());
        }
        let result = f(&mut state);
        if fail.is_some() {
            return Err(broken());
        }
        result
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap()
    }

    fn steps(&self) -> Vec<String> {
        self.state().items.iter().map(|i| i.step.clone()).collect()
    }

    fn wakes(&self) -> Vec<(String, String)> {
        self.state().wakes.clone()
    }

    /// The request that an approver sees at the gate.
    fn shown(&self, n: usize) -> Vec<u8> {
        let item = self.state().items[n].clone();
        assert_eq!(item.step, "waiting");
        assert_eq!(item.files.len(), 1, "attached once");
        let bytes = item.files[0].1.clone();
        assert_eq!(item.fields["request_sha256"], sha256(&bytes));
        bytes
    }

    /// Whatever an approver sends, Flow moves the item out of the gate.
    fn decide(&self, n: usize, decision: &str, signature: Option<ApprovalSignature>) {
        let mut state = self.state();
        let id = format!("apr_{}", state.items[n].answers.len());
        let item = &mut state.items[n];
        assert_eq!(item.step, "waiting");
        item.answers.push(Answer {
            id,
            decision: decision.into(),
            signature,
        });
        let step = if decision == "approved" {
            "approved"
        } else {
            "refused"
        };
        state.enter(n, step, &[]);
    }
}

impl Flow for FakeFlow {
    fn open_items(&self) -> Result<Vec<Item>, Error> {
        self.on("open_items", |s| {
            let open =
                |i: &&(usize, &FakeItem)| !s.unlisted && OPEN_STEPS.contains(&i.1.step.as_str());
            let all: Vec<_> = s.items.iter().enumerate().collect();
            Ok(all.iter().filter(open).map(|(n, i)| view(*n, i)).collect())
        })
    }
    fn item(&self, id: &str) -> Result<Option<Item>, Error> {
        self.on("item", |s| {
            Ok(s.items.get(index(id)).map(|i| view(index(id), i)))
        })
    }
    fn create(&self, item: &NewItem) -> Result<String, Error> {
        self.on("create", |s| {
            s.items.push(FakeItem {
                step: "draft".into(),
                fields: item
                    .fields
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.clone()))
                    .collect(),
                ..FakeItem::default()
            });
            Ok(format!("wi_{}", s.items.len() - 1))
        })
    }
    fn attachments(&self, item: &str) -> Result<Vec<(String, u64)>, Error> {
        self.on("attachments", |s| {
            let files = s.items[index(item)].files.iter();
            Ok(files.map(|(n, b)| (n.clone(), b.len() as u64)).collect())
        })
    }
    fn attach(&self, item: &str, name: &str, bytes: &[u8]) -> Result<(), Error> {
        self.on("attach", |s| {
            let files = &mut s.items[index(item)].files;
            files.push((name.into(), bytes.into()));
            Ok(())
        })
    }
    fn set_field(&self, item: &str, name: &str, value: &str) -> Result<(), Error> {
        self.on("set_field", |s| {
            let fields = &mut s.items[index(item)].fields;
            fields.insert(name.into(), value.into());
            Ok(())
        })
    }
    fn set_fields(&self, item: &str, fields: &[(&str, String)]) -> Result<(), Error> {
        self.on("set_fields", |s| {
            s.writes += 1;
            let all = &mut s.items[index(item)].fields;
            all.extend(fields.iter().map(|(k, v)| (k.to_string(), v.clone())));
            Ok(())
        })
    }
    fn job_items(&self) -> Result<Vec<JobItem>, Error> {
        self.on("job_items", |s| {
            let all = s.items.iter().enumerate();
            Ok(all
                .filter(|(_, i)| ["draft", JOB_STEP].contains(&i.step.as_str()))
                .filter(|(_, i)| i.fields.contains_key(JOB_NAME))
                .map(|(n, i)| {
                    let field = |name: &str| i.fields.get(name).cloned().unwrap_or_default();
                    JobItem {
                        id: format!("wi_{n}"),
                        step: i.step.clone(),
                        machine_id: field("machine_id"),
                        job_name: field(JOB_NAME),
                        state: field(JOB_STATE),
                        runs: field(JOB_RUNS),
                        off: field(JOB_OFF),
                        off_seen: field(JOB_OFF_SEEN),
                        off_refused: field(JOB_OFF_REFUSED),
                    }
                })
                .collect())
        })
    }
    fn transition(&self, item: &str, key: &str, reason: &str) -> Result<(), Error> {
        self.on("transition", |s| {
            let n = index(item);
            let from = s.items[n].step.clone();
            let found = s.transitions.iter().find(|t| t["key"] == key).cloned();
            let to = found
                .filter(|_| key.starts_with(&format!("{from}_")))
                .map(|t| t["to_step_id"].as_str().unwrap().to_owned())
                .ok_or_else(|| Error::Refused(422, format!("no {key} from {from}")))?;
            let to = to.strip_prefix("stp_sudo_web-1_").unwrap().to_owned();
            // Leaving a gate takes an approval, or a reason to close.
            let decided = ["approved", "refused"].contains(&to.as_str());
            if from == "waiting" && (decided || reason.is_empty()) {
                return Err(Error::Refused(422, "the gate needs an approval".into()));
            }
            s.enter(n, &to, &["completed", "denied", "expired", "not_run"]);
            Ok(())
        })
    }
    fn last_answer(&self, item: &str) -> Result<Option<Answer>, Error> {
        self.on("last_answer", |s| {
            Ok(s.items[index(item)].answers.last().cloned())
        })
    }
}

fn view(n: usize, item: &FakeItem) -> Item {
    let field = |name: &str| item.fields.get(name).cloned().unwrap_or_default();
    Item {
        id: format!("wi_{n}"),
        step: item.step.clone(),
        machine_id: field("machine_id"),
        request_id: field("request_id"),
        request_sha256: field("request_sha256"),
        last_refusal: field(REFUSAL_FIELD),
        job_name: field(JOB_NAME),
    }
}

fn key() -> SigningKey {
    SigningKey::from_pkcs8(&SigningKey::generate().unwrap()).unwrap()
}

/// What a device signs: for this request, unless `change` makes it another one.
fn signed(
    key: &SigningKey,
    request: &[u8],
    decision: &str,
    change: impl FnOnce(&mut Value),
) -> Option<ApprovalSignature> {
    let r: Value = serde_json::from_slice(request).unwrap();
    let mut statement = json!({
        "version": 1, "purpose": "workfort-remote-approval", "machine_id": r["machine_id"],
        "request_id": r["id"], "request_sha256": sha256(request), "decision": decision,
    });
    change(&mut statement);
    let statement = statement.to_string().into_bytes();
    Some(ApprovalSignature {
        key_id: key.key_id.clone(),
        algorithm: ALGORITHM.into(),
        signature: key.sign(&statement).unwrap(),
        statement,
    })
}

/// A server with one enrolled device, of ann.
struct Setup {
    m: Machine,
    flow: FakeFlow,
    devices: Devices,
    phone: SigningKey,
    program: String,
    count: std::path::PathBuf,
}

impl Setup {
    fn new(extra: &'static str) -> Self {
        let m = Machine::with(extra, Duration::from_secs(60));
        let flow = FakeFlow::new(&m);
        let devices = Devices::new(&m.path("state"), me());
        let phone = key();
        devices.add("ann", &phone.public_key, "ann").unwrap();
        let count = m.path("count");
        let program = m.program("tool", &format!("echo x >> {}", count.display()));
        Self {
            m,
            flow,
            devices,
            phone,
            program,
            count,
        }
    }

    fn submit(&self) -> String {
        let submit = json!({ "argv": [self.program], "notify_agent_id": "agent-1" });
        self.m.connect(BOT).submit_with(submit)
    }

    fn sync(&self) {
        // Until nothing is left to do; what a running command changes comes later.
        for _ in 0..4 {
            reconcile(&self.m.service, &self.flow).unwrap();
        }
    }

    fn approve(&self, n: usize, key: &SigningKey) {
        let signature = signed(key, &self.flow.shown(n), "approve", |_| {});
        self.flow.decide(n, "approved", signature);
        self.sync();
    }

    fn state(&self, id: &str) -> String {
        self.m.connect(BOT).state(id)
    }

    fn runs(&self) -> usize {
        std::fs::read_to_string(&self.count).map_or(0, |t| t.lines().count())
    }

    fn ends(&self, id: &str) -> Value {
        let status = self.m.connect(BOT).wait(id);
        self.sync();
        status
    }

    /// The answer didn't count: nothing ran, and approvers can answer again.
    fn asked_again(&self, id: &str, why: &str) {
        assert_eq!(self.state(id), "open", "{why}");
        assert_eq!(self.runs(), 0, "{why}");
        assert_eq!(self.flow.steps(), ["waiting"], "{why}");
        let said = self.flow.state().items[0].fields[REFUSAL_FIELD].clone();
        assert!(said.contains(why), "{said:?} should have {why:?}");
    }
}

#[test]
fn a_signed_approval_runs_the_command_once() {
    let s = Setup::new(REMOTE_ONLY);
    let id = s.submit();
    s.sync();
    let request: Value = serde_json::from_slice(&s.flow.shown(0)).unwrap();
    assert_eq!(
        (&request["version"], &request["machine_id"], &request["id"]),
        (&json!(1), &json!("web-1"), &json!(id))
    );
    assert_eq!(request["argv"], json!([s.program]));
    assert_eq!(
        (&request["host"], &request["requester"]),
        (&json!("pc"), &json!("bot"))
    );
    s.approve(0, &s.phone);
    let status = s.ends(&id);
    assert_eq!(
        (
            &status["state"],
            &status["answered_by"],
            &status["exit_code"]
        ),
        (&json!("completed"), &json!("ann"), &json!(0))
    );
    assert_eq!(s.runs(), 1);
    assert_eq!(s.flow.steps(), ["completed"]);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "completed".into())]);
}

#[test]
fn a_signed_denial_runs_nothing() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    let signature = signed(&s.phone, &s.flow.shown(0), "deny", |_| {});
    s.flow.decide(0, "rejected", signature);
    s.sync();
    assert_eq!(s.ends(&id)["state"], "denied");
    assert_eq!((s.runs(), s.flow.steps()), (0, vec!["denied".into()]));
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "denied".into())]);
}

/// Sends one answer that must not count, for either decision, and then a valid
/// one, which must.
fn refused(why: &str, bad: impl Fn(&Setup, &[u8], &str) -> Option<ApprovalSignature>) {
    for (signed_as, sent_as) in [("approve", "approved"), ("deny", "rejected")] {
        let s = Setup::new(REMOTE);
        let id = s.submit();
        s.sync();
        let signature = bad(&s, &s.flow.shown(0), signed_as);
        s.flow.decide(0, sent_as, signature);
        s.sync();
        s.asked_again(&id, why);
        s.approve(0, &s.phone);
        assert_eq!(s.ends(&id)["state"], "completed");
        assert_eq!((s.runs(), s.flow.steps()), (1, vec!["completed".into()]));
    }
}

#[test]
fn forged_signatures_do_not_count() {
    // Another key's signature under the enrolled key's name.
    refused("the signature is not valid", |s, request, decision| {
        let mut forged = signed(&key(), request, decision, |_| {})?;
        forged.key_id = s.phone.key_id.clone();
        Some(forged)
    });
    // A real signature, over other bytes.
    refused("the signature is not valid", |s, request, decision| {
        let mut forged = signed(&s.phone, request, decision, |_| {})?;
        forged.statement.push(b' ');
        Some(forged)
    });
    refused("the signature is not valid", |s, request, decision| {
        let mut forged = signed(&s.phone, request, decision, |_| {})?;
        forged.algorithm = "none".into();
        Some(forged)
    });
    refused("no signature", |_, _, _| None);
}

#[test]
fn an_unknown_device_does_not_count_and_a_valid_answer_after_it_does() {
    refused("not on this machine's list", |_, request, decision| {
        signed(&key(), request, decision, |_| {})
    });
}

#[test]
fn an_answer_to_something_else_does_not_count() {
    type Change = fn(&mut Value);
    let changes: [(&str, Change); 7] = [
        ("another machine", |s| s["machine_id"] = json!("web-2")),
        ("another request", |s| s["request_id"] = json!("other")),
        ("differs", |s| s["request_sha256"] = json!(sha256(b"other"))),
        ("not an answer", |s| {
            s["purpose"] = json!("workfort-remote-job")
        }),
        ("not an answer", |s| s["version"] = json!(2)),
        ("neither", |s| s["decision"] = json!("Approve")),
        ("neither", |s| s["decision"] = json!("")),
    ];
    for (why, change) in changes {
        refused(why, move |s, request, decision| {
            signed(&s.phone, request, decision, change)
        });
    }
    // Signed the other way round than Flow took it.
    refused(
        "differs from the one given in Flow",
        |s, request, decision| {
            let other = if decision == "deny" {
                "approve"
            } else {
                "deny"
            };
            signed(&s.phone, request, other, |_| {})
        },
    );
}

#[test]
fn a_replayed_answer_does_not_count() {
    let s = Setup::new(REMOTE);
    let first = s.submit();
    s.sync();
    let old = signed(&s.phone, &s.flow.shown(0), "approve", |_| {});
    s.flow.decide(0, "approved", old.clone());
    s.sync();
    s.ends(&first);
    assert_eq!(s.runs(), 1);
    // The same command again: another request.
    let second = s.submit();
    assert_ne!(first, second);
    s.sync();
    s.flow.decide(1, "approved", old);
    s.sync();
    assert_eq!((s.state(&second).as_str(), s.runs()), ("open", 1));
    assert_eq!(s.flow.steps(), ["completed", "waiting"]);
}

#[test]
fn a_request_changed_in_flow_does_not_count() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    // Flow shows the approver something harmless, and a hash that fits it.
    let mut request: Value = serde_json::from_slice(&s.flow.shown(0)).unwrap();
    request["argv"] = json!(["/usr/bin/true"]);
    let changed = request.to_string().into_bytes();
    s.flow
        .decide(0, "approved", signed(&s.phone, &changed, "approve", |_| {}));
    s.sync();
    s.asked_again(&id, "differs from the one made here");
}

#[test]
fn a_removed_device_does_not_count() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.devices.remove(&s.phone.key_id, "ann").unwrap();
    s.approve(0, &s.phone);
    s.asked_again(&id, "not on this machine's list");
}

#[test]
fn a_device_of_a_former_admin_does_not_count() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.m.groups(ANN, vec!["ann"]);
    s.approve(0, &s.phone);
    s.asked_again(&id, "not an admin");
    // Nor does one whose account is gone.
    s.m.accounts.lock().unwrap().remove(&ANN);
    s.approve(0, &s.phone);
    s.asked_again(&id, "not an admin");
}

#[test]
fn three_invalid_answers_end_the_request() {
    let mut s = Setup::new(REMOTE);
    let mut ann = s.m.connect(ANN);
    let id = s.submit();
    ann.expect("request");
    s.sync();
    for n in 1..=3 {
        s.flow.decide(
            0,
            "approved",
            signed(&key(), &s.flow.shown(0), "approve", |_| {}),
        );
        if n == 2 {
            // Stopped between judging the answer and asking again: counted once.
            s.flow.state().fail = Some(("transition", false));
            assert!(reconcile(&s.m.service, &s.flow).is_err());
            s.m.restart();
            ann = s.m.connect(ANN);
            ann.expect("request");
        }
        s.sync();
    }
    let status = s.ends(&id);
    assert_eq!(status["state"], "not_run");
    assert!(status["reason"].as_str().unwrap().contains("not valid"));
    assert_eq!((s.runs(), s.flow.steps()), (0, vec!["not_run".into()]));
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "not_run".into())]);
    // It can't be answered here either any more, and Flow has told the agent.
    assert_eq!(ann.expect("resolved")["outcome"], "not_run");
    ann.answer(&id, "approve");
    assert_eq!(ann.expect("error")["code"], "not_open");
    ann.silent();
}

/// A job that asks every time, waiting in Flow.
fn asked_in_flow(extra: &'static str) -> (Setup, String) {
    let s = Setup::new(extra);
    s.m.ask_job(PREVIEW, &s.m.apply());
    let mut bot = s.m.connect(BOT);
    let id = bot.asked_for("agent-1");
    let began = Instant::now();
    while bot.state(&id) == "preparing" {
        assert!(began.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(10));
    }
    s.sync();
    assert!(s.m.plan(&id).exists());
    let request: Value = serde_json::from_slice(&s.flow.shown(0)).unwrap();
    assert_eq!(request["id"], json!(id));
    assert_ne!(request["inline_approve"], true);
    let (sha, preview) = parts(&request);
    assert_eq!(preview, "preview would change ca\n");
    assert_eq!(sha, sha256(&std::fs::read(s.m.plan(&id)).unwrap()));
    (s, id)
}

#[test]
fn a_signed_approval_runs_a_job_with_its_plan() {
    let (s, id) = asked_in_flow(REMOTE_ONLY);
    s.approve(0, &s.phone);
    let end = s.ends(&id);
    assert_eq!(
        (&end["state"], &end["answered_by"], &end["exit_code"]),
        (&json!("completed"), &json!("ann"), &json!(0))
    );
    let applied = std::fs::read_to_string(s.m.path("applied")).unwrap();
    assert_eq!(applied, "root ca preview would change ca\n");
    assert!(!s.m.plan(&id).exists());
    // The request still knows its item, which ended with the run.
    assert_eq!(s.flow.steps(), ["completed"]);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "completed".into())]);
    let record = std::fs::read(s.m.record(&id)).unwrap();
    let record: Value = serde_json::from_slice(&record).unwrap();
    assert_eq!(
        (&record["remote"]["item"], &record["remote"]["closed"]),
        (&json!("wi_0"), &json!(true))
    );
}

#[test]
fn a_signed_denial_ends_a_job_and_removes_its_plan() {
    let (s, id) = asked_in_flow(REMOTE_ONLY);
    let signature = signed(&s.phone, &s.flow.shown(0), "deny", |_| {});
    s.flow.decide(0, "rejected", signature);
    s.sync();
    assert_eq!(s.ends(&id)["state"], "denied");
    s.m.nothing_left(&id);
    assert_eq!(s.flow.steps(), ["denied"]);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "denied".into())]);
    // The job is free again.
    s.m.connect(BOT).asked();
}

#[test]
fn three_invalid_answers_end_a_job_and_remove_its_plan() {
    let (s, id) = asked_in_flow(REMOTE_ONLY);
    for n in 1..=3 {
        assert!(s.m.plan(&id).exists(), "{n}");
        let forged = signed(&key(), &s.flow.shown(0), "approve", |_| {});
        s.flow.decide(0, "approved", forged);
        s.sync();
    }
    let end = s.ends(&id);
    assert_eq!(end["state"], "not_run");
    assert!(
        end["reason"].as_str().unwrap().contains("not valid"),
        "{end}"
    );
    s.m.nothing_left(&id);
    assert_eq!(s.flow.steps(), ["not_run"]);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "not_run".into())]);
    s.m.connect(BOT).asked();
}

#[test]
fn flow_tells_of_an_expired_job() {
    let (mut s, id) = asked_in_flow(REMOTE_ONLY);
    s.m.set(&id, "expires_at", json!("2026-01-01T00:00:00Z"));
    s.m.restart();
    s.m.service.tick();
    assert_eq!(s.ends(&id)["state"], "expired");
    assert_eq!(s.flow.steps(), ["expired"]);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "expired".into())]);
    s.m.nothing_left(&id);
}

#[test]
fn flow_tells_of_a_failed_preparation_even_if_it_was_away() {
    for away in [false, true] {
        let s = Setup::new(REMOTE);
        s.m.ask_job("echo out; exit 4", &s.m.apply());
        let (mut ann, mut bot) = (s.m.connect(ANN), s.m.connect(BOT));
        s.flow.state().down = away;
        let id = bot.asked_for("agent-1");
        assert_eq!(bot.wait(&id)["state"], "not_run");
        s.m.service.tick();
        assert_eq!(reconcile(&s.m.service, &s.flow).is_err(), away);
        s.flow.state().down = false;
        s.sync();
        // Never shown to an approver, and nothing of it is in Flow.
        assert_eq!(s.flow.steps(), ["not_run"]);
        let item = s.flow.state().items[0].clone();
        assert!(item.files.is_empty());
        assert_eq!(item.fields["request_id"], id);
        assert_eq!(s.flow.wakes(), [("agent-1".into(), "not_run".into())]);
        // Without an agent there is nobody to tell.
        bot.unprepared("exit code 4");
        s.m.service.tick();
        s.sync();
        assert_eq!(s.flow.steps().len(), 1);
        ann.silent();
    }
}

#[test]
fn requests_wait_while_flow_is_away_for_days() {
    let mut s = Setup::new(REMOTE_ONLY);
    let filed = s.submit();
    s.sync();
    s.flow.state().down = true;
    let unfiled =
        s.m.connect(BOT)
            .submit_with(json!({ "argv": [s.program, "2"] }));
    assert!(reconcile(&s.m.service, &s.flow).is_err());
    let days_ago = (chrono::Utc::now() - chrono::TimeDelta::days(3)).to_rfc3339();
    for id in [&filed, &unfiled] {
        s.m.set(id, "created_at", json!(days_ago));
    }
    s.m.restart();
    assert!(reconcile(&s.m.service, &s.flow).is_err());
    assert_eq!(
        (s.state(&filed), s.state(&unfiled)),
        ("open".into(), "open".into())
    );
    // Answered just before Flow went away: found on the way back.
    let signature = signed(&s.phone, &s.flow.shown(0), "approve", |_| {});
    s.flow.decide(0, "approved", signature);
    s.flow.state().down = false;
    s.sync();
    assert_eq!(s.ends(&filed)["state"], "completed");
    assert_eq!(s.flow.steps(), ["completed", "waiting"]);
    s.approve(1, &s.phone);
    assert_eq!(s.ends(&unfiled)["state"], "completed");
    assert_eq!(s.runs(), 2);
}

#[test]
fn half_made_items_are_finished_or_closed_after_a_restart() {
    for call in ["create", "attachments", "attach", "transition"] {
        for done in [false, true] {
            for withdraw in [false, true] {
                let what = format!("{call}, done: {done}, withdrawn: {withdraw}");
                let mut s = Setup::new(REMOTE);
                let id = s.submit();
                s.flow.state().fail = Some((call, done));
                assert!(reconcile(&s.m.service, &s.flow).is_err(), "{what}");
                s.m.restart();
                if withdraw {
                    s.m.connect(BOT).ask(json!({ "type": "cancel", "id": id }));
                    s.sync();
                    let steps = s.flow.steps();
                    assert!(steps.iter().all(|s| s == "withdrawn"), "{what}: {steps:?}");
                    assert_eq!(s.flow.wakes(), [], "{what}");
                } else {
                    s.sync();
                    assert_eq!(s.flow.steps(), ["waiting"], "{what}");
                    s.approve(0, &s.phone);
                    assert_eq!(s.ends(&id)["state"], "completed", "{what}");
                }
            }
        }
    }
}

#[test]
fn a_close_that_got_no_answer_is_not_repeated() {
    let mut s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.m.connect(BOT).ask(json!({ "type": "cancel", "id": id }));
    s.flow.state().fail = Some(("transition", true));
    assert!(reconcile(&s.m.service, &s.flow).is_err());
    s.m.restart();
    s.sync();
    assert_eq!(s.flow.steps(), ["withdrawn"]);
}

#[test]
fn leftovers_and_copies_are_closed_and_other_machines_left_alone() {
    let s = Setup::new(REMOTE);
    let item = |machine: &str| NewItem {
        title: "x".into(),
        description: String::new(),
        fields: vec![
            ("machine_id", machine.into()),
            ("request_id", "gone".into()),
        ],
    };
    s.flow.create(&item("web-1")).unwrap();
    s.flow.create(&item("web-2")).unwrap();
    s.sync();
    assert_eq!(s.flow.steps(), ["withdrawn", "draft"]);
}

/// Whether the next pass waits for a hint or for its time.
fn rests(s: &Setup) -> bool {
    let (since, limit) = (Instant::now(), Duration::from_millis(100));
    s.m.service.wait_remote_change(limit);
    since.elapsed() >= limit
}

#[test]
fn an_item_whose_fields_were_changed_in_flow_is_still_the_requests() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    for name in ["machine_id", "request_id", "request_sha256"] {
        let fields = &mut s.flow.state().items[0].fields;
        fields.insert(name.into(), "other".into());
    }
    s.m.service.wait_remote_change(Duration::ZERO);
    s.sync();
    assert!(rests(&s), "no pass right after the other");
    assert_eq!(
        s.flow.steps(),
        ["waiting"],
        "neither closed nor filed again"
    );
    let request = s.flow.state().items[0].files[0].1.clone();
    // An answer that doesn't count is still sent back, and a valid one counts.
    s.flow
        .decide(0, "approved", signed(&key(), &request, "approve", |_| {}));
    s.sync();
    s.asked_again(&id, "not on this machine's list");
    s.flow
        .decide(0, "approved", signed(&s.phone, &request, "approve", |_| {}));
    s.sync();
    assert_eq!(s.ends(&id)["state"], "completed");
    assert_eq!((s.runs(), s.flow.steps()), (1, vec!["completed".into()]));
}

#[test]
fn an_open_item_missing_from_the_list_is_looked_for_after_a_pause() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.m.service.wait_remote_change(Duration::ZERO);
    s.flow.state().unlisted = true;
    for _ in 0..4 {
        let result = reconcile(&s.m.service, &s.flow);
        assert!(matches!(result, Err(Error::Refused(..))), "{result:?}");
    }
    assert!(rests(&s), "no pass right after the other");
    assert_eq!((s.state(&id).as_str(), s.flow.steps().len()), ("open", 1));
    s.flow.state().unlisted = false;
    s.approve(0, &s.phone);
    assert_eq!(s.ends(&id)["state"], "completed");
}

#[test]
fn a_hint_ends_the_pause_after_a_refused_call_but_not_at_once() {
    let s = Setup::new(REMOTE);
    let refused = Error::Refused(422, "no".into());
    s.m.service.remote_changed();
    let since = Instant::now();
    pause(&s.m.service, &refused, Duration::from_secs(20));
    let took = since.elapsed();
    assert!(took >= Duration::from_secs(1) && took < Duration::from_secs(10));
}

#[test]
fn a_reason_is_noted_once_while_flow_refuses_to_ask_again() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.flow.decide(0, "approved", None);
    let transitions = std::mem::take(&mut s.flow.state().transitions);
    assert!(reconcile(&s.m.service, &s.flow).is_err());
    // A second change of the field would break the connection.
    s.flow.state().fail = Some(("set_field", false));
    let result = reconcile(&s.m.service, &s.flow);
    assert!(matches!(result, Err(Error::Refused(422, _))), "{result:?}");
    s.flow.state().fail = None;
    s.flow.state().transitions = transitions;
    s.sync();
    s.asked_again(&id, "no signature");
}

#[test]
fn an_item_closed_by_someone_else_answers_nothing() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    for n in 0..3 {
        s.sync();
        assert_eq!(s.state(&id), "open");
        assert_eq!(s.flow.steps()[n], "waiting");
        s.flow.state().items[n].step = "completed".into();
    }
    s.sync();
    assert_eq!((s.state(&id).as_str(), s.runs()), ("not_run", 0));
}

#[test]
fn local_and_remote_answers_at_once_run_it_once() {
    let s = Setup::new(REMOTE_BUSY);
    let mut winners = HashMap::new();
    for round in 0..20 {
        let mut ann = s.m.connect(ANN);
        let submit = json!({ "argv": [s.program, round.to_string()], "notify_agent_id": "a" });
        let id = s.m.connect(BOT).submit_with(submit);
        ann.expect("request");
        s.sync();
        let signature = signed(&s.phone, &s.flow.shown(round), "approve", |_| {});
        s.flow.decide(round, "approved", signature);
        let barrier = Barrier::new(2);
        // Either side comes first now and then, and often they collide.
        let late = 40 * (round as u64 / 2);
        let (local, remote) = if round % 2 == 0 { (late, 0) } else { (0, late) };
        std::thread::scope(|scope| {
            scope.spawn(|| {
                barrier.wait();
                std::thread::sleep(Duration::from_micros(remote));
                reconcile(&s.m.service, &s.flow).unwrap();
            });
            barrier.wait();
            std::thread::sleep(Duration::from_micros(local));
            ann.answer(&id, "approve");
        });
        assert_eq!(ann.expect("resolved")["outcome"], "approved");
        assert_eq!(s.ends(&id)["state"], "completed");
        assert_eq!(s.runs(), round + 1, "once each");
        let step = s.flow.steps()[round].clone();
        // Exactly one side wakes the agent.
        let from_flow = s.flow.wakes().len();
        s.flow.state().wakes.clear();
        match step.as_str() {
            "answered_locally" => {
                assert_eq!(from_flow, 0);
                ann.expect("finished");
                ann.send(json!({ "type": "finished_ack", "id": id }));
                // Answered after the message before it.
                ann.send(json!({ "type": "?" }));
                ann.expect("error");
            }
            "completed" => {
                assert_eq!(from_flow, 1);
                assert_eq!(ann.expect("error")["code"], "not_open");
                ann.silent();
            }
            other => panic!("{other}"),
        }
        *winners.entry(step).or_insert(0) += 1;
    }
    println!("who came first: {winners:?}");
}

#[test]
fn exactly_one_side_wakes_the_agent() {
    // Answered at the machine: closed at once, while the command still runs.
    let s = Setup::new(REMOTE);
    let mut ann = s.m.connect(ANN);
    let slow = s.m.program("slow", "sleep 0.5");
    let submit = json!({ "argv": [slow], "notify_agent_id": "agent-1" });
    let id = s.m.connect(BOT).submit_with(submit);
    ann.expect("request");
    s.sync();
    ann.answer(&id, "approve");
    ann.expect("resolved");
    s.sync();
    assert_eq!(
        (s.state(&id).as_str(), s.flow.steps()),
        ("running", vec!["answered_locally".into()])
    );
    assert_eq!(ann.expect("finished")["result"], "completed");
    let denied = s.submit();
    ann.expect("request");
    s.sync();
    ann.answer(&denied, "deny");
    ann.expect("resolved");
    assert_eq!(ann.expect("finished")["result"], "denied");
    s.sync();
    assert_eq!(s.flow.steps(), ["answered_locally", "answered_locally"]);
    // Withdrawn: nobody.
    let id = s.submit();
    ann.expect("request");
    s.sync();
    s.m.connect(BOT).ask(json!({ "type": "cancel", "id": id }));
    assert_eq!(ann.expect("resolved")["outcome"], "cancelled");
    s.sync();
    assert_eq!(s.flow.steps()[2], "withdrawn");
    assert_eq!(s.flow.wakes(), []);
    // Answered by a device: Flow, and the popup here closes.
    let id = s.submit();
    ann.expect("request");
    s.sync();
    s.approve(3, &s.phone);
    assert_eq!(ann.expect("resolved")["outcome"], "approved");
    s.ends(&id);
    assert_eq!(s.flow.wakes(), [("agent-1".into(), "completed".into())]);
    ann.silent();
}

#[test]
fn flow_tells_of_an_expired_request_even_if_it_was_away() {
    for away in [false, true] {
        let s = Setup::new(REMOTE_EXPIRING);
        let mut ann = s.m.connect(ANN);
        s.flow.state().down = away;
        let id = s.submit();
        ann.expect("request");
        assert_eq!(reconcile(&s.m.service, &s.flow).is_err(), away);
        std::thread::sleep(Duration::from_millis(1100));
        assert_eq!(s.state(&id), "expired");
        s.flow.state().down = false;
        s.sync();
        assert_eq!(s.flow.steps(), ["expired"]);
        assert_eq!(s.flow.wakes(), [("agent-1".into(), "expired".into())]);
        assert_eq!(ann.expect("resolved")["outcome"], "expired");
        ann.silent();
    }
}

#[test]
fn what_changed_since_the_request_still_stops_it() {
    let s = Setup::new(REMOTE);
    let id = s.submit();
    s.sync();
    s.m.program("tool", "echo other");
    s.approve(0, &s.phone);
    let status = s.ends(&id);
    assert_eq!(status["state"], "not_run");
    assert_eq!((s.runs(), s.flow.steps()), (0, vec!["not_run".into()]));
}

#[test]
fn a_server_without_local_approval_takes_no_click() {
    let s = Setup::new(REMOTE_ONLY);
    let mut ann = s.m.connect(ANN);
    let id = s.submit();
    ann.silent();
    ann.answer(&id, "approve");
    assert_eq!(ann.expect("error")["code"], "local_approval_off");
    s.m.connect(ANN).silent();
    assert_eq!((s.state(&id).as_str(), s.runs()), ("open", 0));
}

#[test]
fn turning_remote_approval_on_or_off_keeps_open_requests() {
    let mut m = Machine::new();
    let id = m.connect(BOT).submit(&["true"]);
    m.extra = REMOTE;
    m.restart();
    let flow = FakeFlow::new(&m);
    reconcile(&m.service, &flow).unwrap();
    flow.shown(0);
    m.extra = "";
    m.restart();
    let mut ann = m.connect(ANN);
    assert_eq!(ann.expect("request")["id"], id);
    ann.answer(&id, "approve");
    assert_eq!(m.connect(BOT).wait(&id)["state"], "completed");
}

// ---- Signing at the desktop ----------------------------------------------

/// Reads a message with bytes: `device_key` or `signed`.
fn raw(client: &mut Client) -> Value {
    use std::io::BufRead;
    let mut line = String::new();
    client.0.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

fn bytes(message: &Value, field: &str) -> Vec<u8> {
    STANDARD.decode(message[field].as_str().unwrap()).unwrap()
}

fn sign(client: &mut Client, request: &[u8], decision: &str) -> Value {
    let request = STANDARD.encode(request);
    client.ask(json!({ "type": "sign", "request": request, "decision": decision }))
}

const REQUEST: &[u8] =
    br#"{ "version":1, "machine_id":"web-1","id":"r1","argv":["true"], "new_field": 1 }"#;

#[test]
fn each_admin_signs_with_a_key_of_their_own() {
    let mut m = Machine::new();
    let (mut ann, mut ben) = (m.connect(ANN), m.connect(BEN));
    let (ann_key, ben_key) = (raw(&mut ann), raw(&mut ben));
    for key in [&ann_key, &ben_key] {
        assert_eq!(key["type"], "device_key");
        assert_eq!(key["algorithm"], ALGORITHM);
        assert_eq!(key["key_id"], sha256(&bytes(key, "public_key")));
    }
    assert_ne!(ann_key["key_id"], ben_key["key_id"]);

    for (client, own, other) in [
        (&mut ann, &ann_key, &ben_key),
        (&mut ben, &ben_key, &ann_key),
    ] {
        for decision in ["approve", "deny"] {
            let signed = sign(client, REQUEST, decision);
            assert_eq!(
                (&signed["type"], &signed["id"]),
                (&json!("signed"), &json!("r1"))
            );
            assert_eq!(signed["key_id"], own["key_id"]);
            assert_eq!(signed["algorithm"], ALGORITHM);
            let statement = bytes(&signed, "statement");
            let signature = bytes(&signed, "signature");
            let by =
                |key: &Value| verify(ALGORITHM, &bytes(key, "public_key"), &statement, &signature);
            assert!(by(own) && !by(other));
            let statement: Value = serde_json::from_slice(&statement).unwrap();
            assert_eq!(
                statement,
                json!({
                    "version": 1, "purpose": "workfort-remote-approval", "machine_id": "web-1",
                    "request_id": "r1", "request_sha256": sha256(REQUEST), "decision": decision,
                })
            );
        }
    }

    // The keys stay, and only root can read them.
    use std::os::unix::fs::PermissionsExt;
    for path in [
        "state/device-keys",
        &format!("state/device-keys/{ANN}.json"),
    ] {
        let mode = m.path(path).metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "{path}");
    }
    m.restart();
    assert_eq!(raw(&mut m.connect(ANN)), ann_key);
    // Another account that gets the user ID later doesn't get the key.
    m.accounts.lock().unwrap().get_mut(&ANN).unwrap().0 = "eve";
    assert_ne!(raw(&mut m.connect(ANN))["key_id"], ann_key["key_id"]);
}

#[test]
fn only_a_decision_on_a_request_is_signed() {
    let m = Machine::new();
    let mut ann = m.connect(ANN);
    raw(&mut ann);
    for (request, decision, code, id) in [
        (&b"no request"[..], "approve", "invalid", Value::Null),
        (b"\xff\xfe", "approve", "invalid", Value::Null),
        (b"", "approve", "invalid", Value::Null),
        (b"{}", "approve", "invalid", Value::Null),
        (br#"["version", 1]"#, "approve", "invalid", Value::Null),
        (
            br#"{"version":1,"id":"r1"}"#,
            "approve",
            "invalid",
            json!("r1"),
        ),
        (
            br#"{"version":2,"id":"r1","machine_id":"m"}"#,
            "approve",
            "unsupported_version",
            json!("r1"),
        ),
        (REQUEST, "Approve", "invalid_decision", json!("r1")),
        (REQUEST, "", "invalid_decision", json!("r1")),
    ] {
        let error = sign(&mut ann, request, decision);
        assert_eq!(
            (&error["type"], &error["code"], &error["id"]),
            (&json!("error"), &json!(code), &id),
            "{error}"
        );
    }
    let error = ann.ask(json!({ "type": "sign", "request": "%%", "decision": "approve" }));
    assert_eq!(
        (&error["code"], &error["id"]),
        (&json!("invalid"), &Value::Null)
    );
    assert_eq!(sign(&mut ann, REQUEST, "deny")["type"], "signed");

    // Looked up again for each signature.
    m.groups(ANN, vec!["ann"]);
    let error = sign(&mut ann, REQUEST, "approve");
    assert_eq!(
        (&error["code"], &error["id"]),
        (&json!("not_admin"), &json!("r1"))
    );
    assert_eq!(ann.read(), Value::Null);
    // Nobody else gets a key or a signature.
    let mut bot = m.connect(BOT);
    assert_eq!(sign(&mut bot, REQUEST, "approve")["type"], "error");
    assert!(!m.path(&format!("state/device-keys/{BOT}.json")).exists());
}

/// Both ends together: a desktop signs what a server asks, and the server runs
/// it once the desktop's key is on its list.
#[test]
fn a_desktop_answers_for_a_server() {
    let desktop = Machine::new();
    let s = Setup::new(REMOTE_ONLY);
    let mut ben = desktop.connect(BEN);
    let device = raw(&mut ben);
    s.devices
        .add("ben", &bytes(&device, "public_key"), "ben")
        .unwrap();
    // The largest script, with every byte written as six.
    let script = format!("#!/bin/sh\necho x >> {}\nexit\n", s.count.display());
    let script = format!("{script}{}", "\u{1}".repeat(1024 * 1024 - script.len()));
    let id =
        s.m.connect(BOT)
            .submit_with(json!({ "argv": [], "script": script }));
    s.sync();
    let signed = sign(&mut ben, &s.flow.shown(0), "approve");
    assert_eq!(
        (&signed["type"], &signed["id"]),
        (&json!("signed"), &json!(id))
    );
    let signature = ApprovalSignature {
        key_id: signed["key_id"].as_str().unwrap().into(),
        algorithm: signed["algorithm"].as_str().unwrap().into(),
        statement: bytes(&signed, "statement"),
        signature: bytes(&signed, "signature"),
    };
    s.flow.decide(0, "approved", Some(signature));
    s.sync();
    let status = s.ends(&id);
    assert_eq!((&status["answered_by"], s.runs()), (&json!("ben"), 1));
}

#[test]
fn a_change_wakes_the_exchange() {
    let s = Setup::new(REMOTE);
    let long = Duration::from_secs(20);
    // Whatever the setup did.
    s.m.service.wait_remote_change(Duration::ZERO);
    let service = Arc::clone(&s.m.service);
    let waiting = std::thread::spawn(move || {
        let since = Instant::now();
        service.wait_remote_change(long);
        since.elapsed()
    });
    std::thread::sleep(Duration::from_millis(50));
    s.submit();
    assert!(waiting.join().unwrap() < long / 2);
}

// ---- Fixed jobs ----------------------------------------------------------

/// A server with the job `deploy`, which bot may start.
struct JobSetup {
    s: Setup,
    told: Told,
}

impl JobSetup {
    fn new(body: &str) -> Self {
        let s = Setup::new(REMOTE_ONLY);
        let program = s.m.program("deploy", body);
        std::fs::create_dir_all(s.m.path("jobs")).unwrap();
        let text = format!(
            "name = \"deploy\"\ndescription = \"Deploys a service\"\nexecutable = {program:?}\n\
             args = [{{ input = \"service\" }}]\naccounts = [\"bot\"]\ntimeout_seconds = 30\n\
             [inputs.service]\nchoices = [\"web\", \"chat\"]\n"
        );
        let file = s.m.path("jobs/deploy.toml");
        std::fs::write(&file, text).unwrap();
        mode(&file, 0o644);
        let mut j = Self {
            s,
            told: Told::default(),
        };
        j.sync();
        j
    }

    fn sync(&mut self) {
        // As `sync::run` does, the requests first.
        self.s.sync();
        for _ in 0..3 {
            reconcile_jobs(&self.s.m.service, &self.s.flow, &mut self.told).unwrap();
        }
    }

    fn field(&self, name: &str) -> String {
        let state = self.s.flow.state();
        state.items[0].fields.get(name).cloned().unwrap_or_default()
    }

    fn state(&self) -> Value {
        serde_json::from_str(&self.field(JOB_STATE)).unwrap()
    }

    fn runs(&self) -> Vec<Value> {
        serde_json::from_str(&self.field(JOB_RUNS)).unwrap()
    }

    fn start(&self) -> Value {
        self.s.m.connect(BOT).ask(json!({
            "type": "job_start", "job": "deploy", "inputs": { "service": "web" },
        }))
    }

    /// A signed Off for the job as it is now, unless `change` makes it another.
    fn off(&self, key: &SigningKey, change: impl FnOnce(&mut Value)) -> ApprovalSignature {
        let mut statement = json!({
            "version": 1, "purpose": "workfort-remote-job-disable", "machine_id": "web-1",
            "job_name": "deploy", "nonce": self.state()["nonce"],
        });
        change(&mut statement);
        let statement = statement.to_string().into_bytes();
        ApprovalSignature {
            key_id: key.key_id.clone(),
            algorithm: ALGORITHM.into(),
            signature: key.sign(&statement).unwrap(),
            statement,
        }
    }

    fn put(&mut self, signed: &ApprovalSignature) {
        let text = sudo_approver::protocol::to_wire_json(signed).unwrap();
        self.put_text(text);
    }

    fn put_text(&mut self, text: String) {
        let item = |s: &mut State| s.items[0].fields.insert(JOB_OFF.into(), text);
        item(&mut self.s.flow.state());
        self.sync();
    }

    /// The Off didn't count: the job is on, with the same nonce, and starts.
    fn refused(&mut self, signed: &ApprovalSignature, why: &str) {
        let before = self.state();
        self.put(signed);
        assert_eq!(self.state(), before, "{why}");
        assert_eq!(before["enabled"], true, "{why}");
        let said = self.field(JOB_OFF_REFUSED);
        assert!(said.contains(why), "{said:?} should have {why:?}");
        assert_eq!(
            self.field(JOB_OFF_SEEN),
            sha256(self.field(JOB_OFF).as_bytes())
        );
        let started = self.start();
        assert_eq!(started["type"], "job_started", "{why}: {started}");
        let id = started["id"].as_str().unwrap();
        self.s.m.connect(BOT).wait(id);
    }
}

#[test]
fn a_job_and_its_runs_are_shown_without_output() {
    let mut j = JobSetup::new("echo a-secret-in-the-output; exit 3");
    assert_eq!(j.s.flow.steps(), [JOB_STEP]);
    let state = j.state();
    assert_eq!(
        (&state["machine_id"], &state["job_name"], &state["enabled"]),
        (&json!("web-1"), &json!("deploy"), &json!(true))
    );
    assert_eq!(state["description"], "Deploys a service");
    assert!(j.runs().is_empty());

    let id = j.start()["id"].as_str().unwrap().to_owned();
    j.s.m.connect(BOT).wait(&id);
    j.sync();
    let runs = j.runs();
    assert_eq!(runs.len(), 1);
    let run = &runs[0];
    assert_eq!(
        (&run["id"], &run["requester"], &run["result"]),
        (&json!(id), &json!("bot"), &json!("completed"))
    );
    assert_eq!(run["exit_code"], 3);
    assert_eq!(
        run["inputs"],
        json!([{ "name": "service", "value": "web" }])
    );
    assert!(run["started_at"].is_string() && run["finished_at"].is_string());
    let all = format!("{:?}", j.s.flow.state().items[0].fields);
    assert!(!all.contains("a-secret-in-the-output"));

    // Nothing changed, so nothing is written.
    let writes = j.s.flow.state().writes;
    j.sync();
    assert_eq!(j.s.flow.state().writes, writes);
}

#[test]
fn a_signed_off_stops_new_starts_and_lets_the_run_finish() {
    let mut j = JobSetup::new(
        "d=$(dirname \"$0\"); touch $d/began; while [ ! -e $d/go ]; do sleep 0.02; done",
    );
    let id = j.start()["id"].as_str().unwrap().to_owned();
    let began = Instant::now();
    while !j.s.m.path("began").exists() {
        assert!(began.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(10));
    }
    j.sync();
    assert!(j.runs()[0].get("result").is_none(), "still running");

    let nonce = j.state()["nonce"].clone();
    let off = j.off(&j.s.phone, |_| {});
    j.put(&off);
    let state = j.state();
    // ProtoJSON leaves out false.
    assert!(state.get("enabled").is_none(), "{state}");
    assert_ne!(state["nonce"], nonce);
    assert_eq!(j.field(JOB_OFF_REFUSED), "");
    assert_eq!(j.start()["code"], "job_off");
    assert_eq!(j.s.m.connect(BOT).state(&id), "running");
    std::fs::write(j.s.m.path("go"), "").unwrap();
    let end = j.s.m.connect(BOT).wait(&id);
    assert_eq!(
        (&end["state"], &end["exit_code"]),
        (&json!("completed"), &json!(0))
    );
    j.sync();
    assert_eq!(j.runs()[0]["result"], "completed");
}

#[test]
fn an_old_off_never_counts_again() {
    let mut j = JobSetup::new("true");
    let off = j.off(&j.s.phone, |_| {});
    j.put(&off);
    assert_eq!(j.start()["code"], "job_off");
    // Root switches it on, as with an approved request.
    let on = json!({ "type": "job_switch", "job": "deploy", "enabled": true });
    assert_eq!(j.s.m.connect(0).ask(on)["type"], "job_switched");
    j.sync();
    assert_eq!(j.state()["enabled"], true, "it is still in Flow");

    // Neither for the same service, nor for one that starts again and is told
    // that nobody has dealt with it.
    j.s.m.restart();
    j.told = Told::default();
    j.s.flow.state().items[0].fields.remove(JOB_OFF_SEEN);
    j.refused(&off, "switched or changed since");
}

#[test]
fn only_an_off_signed_by_an_enrolled_admin_for_this_job_counts() {
    type Change = fn(&mut Value);
    let changes: [(&str, Change); 7] = [
        ("doesn't switch a job off", |s| {
            s["purpose"] = json!("workfort-remote-approval")
        }),
        ("doesn't switch a job off", |s| s["purpose"] = json!("")),
        ("doesn't switch a job off", |s| s["version"] = json!(2)),
        ("another machine", |s| s["machine_id"] = json!("web-2")),
        ("another job", |s| s["job_name"] = json!("other")),
        ("switched or changed since", |s| s["nonce"] = json!("")),
        ("switched or changed since", |s| s["nonce"] = json!("0123")),
    ];
    let mut j = JobSetup::new("true");
    for (why, change) in changes {
        let off = j.off(&j.s.phone, change);
        j.refused(&off, why);
    }
    // A real approval of a command.
    let request = json!({ "machine_id": "web-1", "id": "r1" }).to_string();
    let approval = signed(&j.s.phone, request.as_bytes(), "approve", |_| {}).unwrap();
    j.refused(&approval, "doesn't switch a job off");

    let unknown = j.off(&key(), |_| {});
    j.refused(&unknown, "not on this machine's list");
    let mut forged = j.off(&key(), |_| {});
    forged.key_id = j.s.phone.key_id.clone();
    j.refused(&forged, "the signature is not valid");
    let mut unsigned = j.off(&j.s.phone, |_| {});
    unsigned.signature.clear();
    j.refused(&unsigned, "the signature is not valid");
    j.s.m.groups(ANN, vec!["ann"]);
    let former = j.off(&j.s.phone, |_| {});
    j.refused(&former, "not an admin");

    j.put_text("not even JSON".into());
    assert!(j.field(JOB_OFF_REFUSED).contains("no readable signature"));
    assert_eq!(j.state()["enabled"], true);

    // And after all of those, a valid one does.
    j.s.m.groups(ANN, vec!["ann", "wheel"]);
    let off = j.off(&j.s.phone, |s| s["extra"] = json!(1));
    j.put(&off);
    assert!(j.state().get("enabled").is_none());
}

#[test]
fn a_statement_that_switches_a_job_off_approves_no_command() {
    refused("not an answer", |s, request, _| {
        let r: Value = serde_json::from_slice(request).unwrap();
        signed(&s.phone, request, "approve", |v| {
            *v = json!({
                "version": 1, "purpose": "workfort-remote-job-disable",
                "machine_id": r["machine_id"], "job_name": "deploy", "nonce": r["id"],
            })
        })
    });
}

#[test]
fn nothing_in_flow_switches_a_job_on() {
    let mut j = JobSetup::new("true");
    let off = j.off(&j.s.phone, |_| {});
    j.put(&off);
    let real = j.field(JOB_STATE);
    let mut state = j.state();
    state["enabled"] = json!(true);
    j.s.flow.state().items[0]
        .fields
        .insert(JOB_STATE.into(), state.to_string());
    j.sync();
    assert_eq!(j.field(JOB_STATE), real, "written again");
    assert_eq!(j.start()["code"], "job_off");
    let on = j.off(&j.s.phone, |s| s["enabled"] = json!(true));
    j.put(&on);
    assert_eq!(j.start()["code"], "job_off");
}

#[test]
fn job_items_are_finished_after_a_break_and_end_with_the_job() {
    // Flow breaks off at each call that makes an item.
    for call in ["create", "set_fields", "transition"] {
        for done in [false, true] {
            let mut j = JobSetup::new("true");
            j.s.flow.state().items.clear();
            j.s.flow.state().fail = Some((call, done));
            assert!(reconcile_jobs(&j.s.m.service, &j.s.flow, &mut j.told).is_err());
            // The service starts again.
            j.told = Told::default();
            j.sync();
            assert_eq!(j.s.flow.steps(), [JOB_STEP], "{call} {done}");
            assert_eq!(j.state()["enabled"], true);
        }
    }
    let mut j = JobSetup::new("true");
    std::fs::remove_file(j.s.m.path("jobs/deploy.toml")).unwrap();
    j.sync();
    assert_eq!(j.s.flow.steps(), [JOB_REMOVED]);
}

#[test]
fn trouble_in_flow_with_something_else_never_keeps_a_job_on() {
    // Writing another job's item, and everything about requests.
    for call in ["set_fields", "create", "open_items"] {
        let mut j = JobSetup::new("true");
        let file = j.s.m.path("jobs/deploy.toml");
        let text = std::fs::read_to_string(&file).unwrap();
        // Comes before `deploy`.
        let other = j.s.m.path("jobs/able.toml");
        std::fs::write(&other, text.replace("\"deploy\"", "\"able\"")).unwrap();
        mode(&other, 0o644);
        let off = j.off(&j.s.phone, |_| {});
        let off = sudo_approver::protocol::to_wire_json(&off).unwrap();
        {
            let mut state = j.s.flow.state();
            state.items[0].fields.insert(JOB_OFF.into(), off);
            state.broken = Some(call);
        }
        assert!(pass(&j.s.m.service, &j.s.flow, &mut j.told).is_err());
        assert_eq!(j.start()["code"], "job_off", "{call}");
        j.s.flow.state().broken = None;
        j.sync();
        assert!(j.state().get("enabled").is_none(), "{call}");
        assert_eq!(j.field(JOB_OFF_REFUSED), "", "{call}");
    }
}

/// Fails instead of hanging when `f` never returns.
fn in_time<T: Send + 'static>(what: &str, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, result) = std::sync::mpsc::channel();
    std::thread::spawn(move || done.send(f()));
    let result = result.recv_timeout(Duration::from_secs(10));
    result.unwrap_or_else(|_| panic!("{what} hangs"))
}

#[test]
fn a_job_that_ends_unapproved_tells_the_exchange_and_blocks_nothing() {
    for how in ["denied", "cancelled", "expired"] {
        let extra = if how == "expired" {
            REMOTE_EXPIRING
        } else {
            REMOTE
        };
        let m = Machine::with(extra, Duration::from_secs(60));
        // As `sync::run` does.
        m.service.follow_jobs();
        m.ask_job(PREVIEW, &m.apply());
        let (mut admin, mut bot) = (m.connect(ANN), m.connect(BOT));
        let id = bot.asked();
        assert_eq!(admin.expect("request")["id"], json!(id));
        m.service.wait_remote_change(Duration::ZERO);
        match how {
            "denied" => admin.answer(&id, "deny"),
            "cancelled" => bot.send(json!({ "type": "cancel", "id": id })),
            _ => std::thread::sleep(Duration::from_millis(1100)),
        }
        let service = Arc::clone(&m.service);
        in_time(how, move || {
            service.tick();
            let since = Instant::now();
            service.wait_remote_change(Duration::from_secs(9));
            assert!(since.elapsed() < Duration::from_secs(5), "not told");
        });
        assert_eq!(m.connect(BOT).state(&id), how);
        m.nothing_left(&id);
        // The service still answers, and the job is free again.
        m.connect(BOT).asked();
    }
}

#[test]
fn a_job_that_asks_every_time_shows_only_the_runs_that_started() {
    let s = Setup::new(REMOTE_BUSY);
    let mut told = Told::default();
    let go = s.m.path("go");
    let slow = format!("while [ ! -e {go:?} ]; do sleep 0.02; done; {PREVIEW}");
    s.m.ask_job(&slow, &s.m.apply());
    let (mut admin, mut bot) = (s.m.connect(ANN), s.m.connect(BOT));
    let mut shown = || -> Vec<Value> {
        reconcile_jobs(&s.m.service, &s.flow, &mut told).unwrap();
        let state = s.flow.state();
        let item = state.items.iter().find(|i| i.fields.contains_key(JOB_NAME));
        serde_json::from_str(&item.unwrap().fields[JOB_RUNS]).unwrap()
    };
    let id = bot.asked();
    assert_eq!(bot.state(&id), "preparing");
    assert_eq!(shown(), [] as [Value; 0], "being prepared");
    std::fs::write(&go, "").unwrap();
    admin.expect("request");
    assert_eq!(shown(), [] as [Value; 0], "waits for an answer");
    // So that the two times differ.
    std::thread::sleep(Duration::from_millis(20));
    admin.answer(&id, "approve");
    admin.expect("resolved");
    assert_eq!(bot.wait(&id)["state"], "completed");

    // More than are shown, so they would push it out.
    for n in 0..12 {
        let id = bot.asked();
        admin.expect("request");
        if n % 2 == 0 {
            admin.answer(&id, "deny");
        } else {
            bot.ask(json!({ "type": "cancel", "id": id }));
        }
        admin.expect("resolved");
    }
    let runs = shown();
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        (&runs[0]["id"], &runs[0]["result"], &runs[0]["exit_code"]),
        (&json!(id), &json!("completed"), &json!(0))
    );
    let record = std::fs::read(s.m.path(&format!("state/job-runs/{id}/run.json"))).unwrap();
    let record: Value = serde_json::from_slice(&record).unwrap();
    let time = |v: &Value| v.as_str().unwrap().parse::<DateTime<Utc>>().unwrap();
    assert_eq!(time(&runs[0]["started_at"]), time(&record["began_at"]));
    assert!(time(&record["began_at"]) > time(&record["started_at"]));
}

#[test]
fn a_desktop_signs_an_off_for_a_server() {
    let mut j = JobSetup::new("true");
    let desktop = Machine::new();
    let mut ann = desktop.connect(ANN);
    let device = raw(&mut ann);
    let public = bytes(&device, "public_key");
    j.s.devices.add("ann", &public, "ann").unwrap();
    let nonce = j.state()["nonce"].clone();
    let ask = |job: &str, nonce: &Value| json!({ "type": "sign_job_off", "machine_id": "web-1", "job_name": job, "nonce": nonce });
    let answer = ann.ask(ask("deploy", &nonce));
    assert_eq!((&answer["type"], &answer["id"]), (&json!("signed"), &nonce));
    let signed = ApprovalSignature {
        key_id: answer["key_id"].as_str().unwrap().into(),
        algorithm: ALGORITHM.into(),
        statement: bytes(&answer, "statement"),
        signature: bytes(&answer, "signature"),
    };
    j.put(&signed);
    assert!(j.state().get("enabled").is_none());

    let refused = ann.ask(ask("", &nonce));
    assert_eq!(
        (&refused["code"], &refused["id"]),
        (&json!("invalid"), &nonce)
    );
    // No longer an admin, though still connected.
    desktop.groups(ANN, vec!["ann"]);
    assert_eq!(ann.ask(ask("deploy", &nonce))["code"], "not_admin");
}
