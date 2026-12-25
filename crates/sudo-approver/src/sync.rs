// SPDX-License-Identifier: Apache-2.0
//! Keeps this machine's requests and their items in Flow in step.
//!
//! One pass (`reconcile`) compares all of them and does whatever is missing, so
//! it doesn't matter what was interrupted, or for how long Flow was away. It
//! runs when something changed here, when Flow hints at a change, and once a
//! minute anyway.
//!
//! An item goes `draft` -> `waiting` (the gate) -> `approved` or `refused`, and
//! back to `waiting` after an answer that didn't count. It ends in the step
//! named by [`outcome`]. Transitions are called `<from>_<to>`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::config::RemoteConfig;
use crate::flow::{Client, Error, Flow, Item, NewItem, JOB_REMOVED, JOB_STEP, OPEN_STEPS};
use crate::job_sync::{reconcile_jobs, Told};
use crate::remote::{Verdict, MAX_INVALID};
use crate::service::Service;
use crate::store::{Phase, Record, Remote};

/// How often to look without a hint.
const INTERVAL: Duration = Duration::from_secs(60);
const MAX_RETRY: Duration = Duration::from_secs(60);
/// The least time between two passes when one failed, whatever Flow hints.
const MIN_PAUSE: Duration = Duration::from_secs(1);
/// The kind of the approval subject, by which WorkFort finds these gates.
pub const SUBJECT_KIND: &str = "workfort-remote-approval";
/// The field with the reason why the last answer didn't count.
pub const REFUSAL_FIELD: &str = "last_answer_refused";

/// How a request ended, as a step of the workflow, and a text for its history.
/// `None` while it isn't settled for approvers elsewhere.
fn outcome(record: &Record) -> Option<(&'static str, String)> {
    let by = record.answered_by.as_deref().unwrap_or("nobody");
    if record.answered_uid.is_some() && !record.answered_remotely() {
        // At once, so that the popups elsewhere close.
        return Some(("answered_locally", format!("{by} answered at the machine")));
    }
    Some(match record.phase {
        Phase::Open | Phase::Approved | Phase::Started => return None,
        Phase::Completed => (
            "completed",
            match record.exit_code {
                Some(code) => format!("The command ended with exit code {code}"),
                None => "The command ended; its exit code is unknown".into(),
            },
        ),
        Phase::Denied => ("denied", format!("Denied by {by}")),
        Phase::Expired => ("expired", "Nobody answered in time".into()),
        Phase::Cancelled => ("withdrawn", "The requester withdrew it".into()),
        Phase::NotRun => (
            "not_run",
            if record.answered_uid.is_some() {
                "Approved, but a check on the machine failed, so nothing ran".into()
            } else if (record.remote.as_ref()).is_some_and(|r| r.invalid_answers >= MAX_INVALID) {
                format!("{MAX_INVALID} answers were not valid, so nothing ran")
            } else {
                "It ended before anyone could answer, so nothing ran".into()
            },
        ),
    })
}

/// The steps in which Flow wakes the agent. The others are told from here, or
/// were the agent's own doing.
const WAKING: [&str; 4] = ["completed", "denied", "expired", "not_run"];

/// Compares everything and does what is missing. One request that Flow refuses
/// doesn't hold up the others; the first error is returned for another try.
pub fn reconcile(service: &Arc<Service>, flow: &dyn Flow) -> Result<(), Error> {
    let Some(config) = service.remote_config() else {
        return Ok(());
    };
    let mut items: Vec<Item> = flow.open_items()?;
    let mut failed = None;
    let mut keep = |result: Result<(), Error>| match result {
        Err(e @ Error::Unavailable(_)) => Err(e),
        Err(e) => {
            failed.get_or_insert(e);
            Ok(())
        }
        Ok(()) => Ok(()),
    };
    // Read after the items, so that no item is of a request unknown here.
    for record in service.remote_records() {
        let Some(remote) = record.remote.clone() else {
            continue;
        };
        let item = take_item(&mut items, config, &record, &remote);
        keep(settle(service, flow, config, &record, &remote, item))?;
    }
    // Copies, and what an earlier installation left. No approver should see them.
    // Half-made items of jobs are for `job_sync.rs`.
    items.retain(|i| i.machine_id == config.machine_id && i.job_name.is_empty());
    for item in items {
        let key = format!("{}_withdrawn", item.step);
        keep(flow.transition(&item.id, &key, "The machine has no such open request"))?;
    }
    failed.map_or(Ok(()), Err)
}

/// Finds the request's item: the one that was noted, whatever its fields say now,
/// or, if the service stopped before it could note it, one that names the request.
fn take_item(
    items: &mut Vec<Item>,
    config: &RemoteConfig,
    record: &Record,
    remote: &Remote,
) -> Option<Item> {
    let noted = items
        .iter()
        .position(|i| Some(&i.id) == remote.item.as_ref());
    let progress = |i: &Item| OPEN_STEPS.iter().position(|s| *s == i.step);
    let named = || {
        (0..items.len())
            .filter(|_| remote.item.is_none())
            .filter(|n| {
                items[*n].machine_id == config.machine_id
                    && items[*n].request_id == record.id
                    && items[*n].request_sha256 == remote.request_sha256
            })
            .max_by_key(|n| progress(&items[*n]))
    };
    noted.or_else(named).map(|n| items.remove(n))
}

/// Does the next thing for one request.
fn settle(
    service: &Arc<Service>,
    flow: &dyn Flow,
    config: &RemoteConfig,
    record: &Record,
    remote: &Remote,
    item: Option<Item>,
) -> Result<(), Error> {
    let note = |change: &dyn Fn(&mut Remote)| {
        service
            .update_remote(&record.id, change)
            .map_err(|e| Error::Unavailable(format!("where it stands can't be stored: {e}")))
    };
    let outcome = outcome(record);
    let mut item = match (item, &remote.item) {
        (Some(item), noted) => {
            if noted.as_ref() != Some(&item.id) {
                note(&|r| r.item = Some(item.id.clone()))?;
            }
            Some(item)
        }
        (None, Some(id)) => {
            // Not among the open ones. It may have moved while they were listed; but
            // Flow may also go on leaving it out, so this mustn't ask for a pass at once.
            if let Some(item) = flow.item(id)? {
                if OPEN_STEPS.contains(&item.step.as_str()) {
                    let why = format!("the open item {id} is missing from the list");
                    return Err(Error::Refused(0, why));
                }
            }
            if record.phase == Phase::Open {
                service
                    .item_lost(&record.id, id)
                    .map_err(Error::Unavailable)?;
            } else if outcome.is_some() {
                // Ended before the service could note it.
                note(&|r| r.closed = true)?;
            }
            return Ok(());
        }
        (None, None) => None,
    };
    if item.is_none() {
        // A request that ended before Flow heard of it is only filed if Flow has
        // to wake the agent.
        let wake = record.notify_agent_id.is_some()
            && (outcome.as_ref()).is_some_and(|(step, _)| WAKING.contains(step));
        if outcome.is_some() && !wake {
            return note(&|r| r.closed = true);
        }
        if outcome.is_none() && record.phase != Phase::Open {
            return Ok(());
        }
        let id = flow.create(&new_item(config, record, remote))?;
        note(&|r| r.item = Some(id.clone()))?;
        item = Some(Item {
            id,
            step: "draft".into(),
            ..Item::default()
        });
    }
    let Some(item) = item else { return Ok(()) };
    let step = item.step.as_str();
    if let Some((end, why)) = outcome {
        flow.transition(&item.id, &format!("{step}_{end}"), &why)?;
        return note(&|r| r.closed = true);
    }
    if record.phase != Phase::Open {
        // Approved with a device; the item ends with the command.
        return Ok(());
    }
    match step {
        "draft" => submit(service, flow, record, remote, &item),
        "approved" | "refused" => judge(service, flow, record, &item),
        _ => Ok(()),
    }
}

fn new_item(config: &RemoteConfig, record: &Record, remote: &Remote) -> NewItem {
    let mut fields = vec![
        ("machine_id", config.machine_id.clone()),
        ("request_id", record.id.clone()),
        ("request_sha256", remote.request_sha256.clone()),
    ];
    if let Some(agent) = &record.notify_agent_id {
        fields.push(("notify_agent_id", agent.clone()));
    }
    NewItem {
        title: format!("Approve a command as root on {}", config.machine_id),
        description: "The attached file is the request. Review and answer it in WorkFort: only \
                      an answer signed by an approver's device counts."
            .into(),
        fields,
    }
}

/// Attaches the request, unless that was done already, and shows it to the
/// approvers.
fn submit(
    service: &Arc<Service>,
    flow: &dyn Flow,
    record: &Record,
    remote: &Remote,
    item: &Item,
) -> Result<(), Error> {
    let bytes = service.remote_bytes(record).map_err(|e| {
        // Never shown to anyone then.
        Error::Refused(0, format!("request {}: {e}", record.id))
    })?;
    let file = (
        format!("{}.json", remote.request_sha256),
        bytes.len() as u64,
    );
    if !flow.attachments(&item.id)?.contains(&file) {
        flow.attach(&item.id, &file.0, &bytes)?;
    }
    flow.transition(&item.id, "draft_waiting", "")
}

/// Takes the answer that moved the item out of the gate. One that doesn't count
/// moves it back in, with the reason.
fn judge(
    service: &Arc<Service>,
    flow: &dyn Flow,
    record: &Record,
    item: &Item,
) -> Result<(), Error> {
    let answer = flow.last_answer(&item.id)?.unwrap_or_default();
    let verdict = service
        .remote_answer(&record.id, &answer)
        .map_err(|e| Error::Refused(0, format!("an answer can't be checked: {e}")))?;
    match verdict {
        Verdict::Invalid(why) if service.is_open(&record.id) => {
            // Not again if only the transition failed: each change is a hint, and
            // with it the next pass.
            if item.last_refusal != why {
                flow.set_field(&item.id, REFUSAL_FIELD, &why)?;
            }
            let reason = format!("The answer didn't count: {why}");
            flow.transition(&item.id, &format!("{}_waiting", item.step), &reason)
        }
        // Decided or ended: the next pass, which that has already asked for,
        // closes the item.
        _ => Ok(()),
    }
}

/// The requests, then the jobs. Trouble with a request, of whatever kind, doesn't
/// keep a job from being switched off.
pub fn pass(service: &Arc<Service>, flow: &dyn Flow, told: &mut Told) -> Result<(), Error> {
    let requests = reconcile(service, flow);
    let jobs = reconcile_jobs(service, flow, told);
    requests.and(jobs)
}

/// Exchanges with Flow until the process ends.
pub fn run(service: Arc<Service>) {
    let Some(config) = service.remote_config().cloned() else {
        return;
    };
    let hints = Arc::clone(&service);
    let followed = config.clone();
    std::thread::spawn(move || follow(&hints, &followed));
    service.follow_jobs();
    let mut told = Told::default();
    let mut retry = Retry::default();
    loop {
        let result = Client::new(&config, service.trusted_uid())
            .map_err(Error::Unavailable)
            .and_then(|flow| pass(&service, &flow, &mut told));
        match result {
            Ok(()) => {
                retry.worked("Flow has this machine's requests");
                service.wait_remote_change(INTERVAL);
            }
            Err(e) => pause(&service, &e, retry.failed(&e.to_string())),
        }
    }
}

/// Waits after a pass that failed. If only single calls were refused, a hint ends
/// it early: the other requests shouldn't wait for the one with the problem.
pub fn pause(service: &Service, failed: &Error, delay: Duration) {
    match failed {
        Error::Unavailable(_) => std::thread::sleep(delay),
        Error::Refused(..) => {
            std::thread::sleep(delay.min(MIN_PAUSE));
            service.wait_remote_change(delay.saturating_sub(MIN_PAUSE));
        }
    }
}

/// Listens for hints. Without them, the requests are still looked at once a
/// minute.
fn follow(service: &Service, config: &RemoteConfig) {
    let mut retry = Retry::default();
    loop {
        let since = Instant::now();
        let result = Client::new(config, service.trusted_uid())
            .and_then(|flow| flow.follow(|| service.remote_changed()));
        if since.elapsed() > MAX_RETRY {
            retry = Retry::default();
        }
        let why = result.err().unwrap_or_else(|| "the stream ended".into());
        std::thread::sleep(retry.failed(&format!("events from Flow: {why}")));
    }
}

/// Waits longer after each failure, and logs each new one once.
#[derive(Default)]
struct Retry {
    failures: u32,
    said: String,
}

impl Retry {
    fn failed(&mut self, why: &str) -> Duration {
        if self.said != why {
            eprintln!("{why}");
            why.clone_into(&mut self.said);
        }
        self.failures += 1;
        Duration::from_secs(1 << (self.failures - 1).min(6)).min(MAX_RETRY)
    }

    fn worked(&mut self, what: &str) {
        if self.failures > 0 || self.said.is_empty() {
            println!("{what}");
            what.clone_into(&mut self.said);
        }
        self.failures = 0;
    }
}

/// The workflow and the rule that this machine's instance in Flow needs, for
/// whoever sets it up: `template` is the body of `PATCH /v1/templates/{id}`, and
/// `rules` belong to the instance.
pub fn flow_template(config: &RemoteConfig, approver_role: &str) -> Value {
    let transition_id = |key: &str| format!("trn_sudo_{}_{key}", config.machine_id);
    let ends = [
        "completed",
        "denied",
        "expired",
        "not_run",
        "answered_locally",
        "withdrawn",
    ];
    let steps: Vec<Value> = OPEN_STEPS
        .iter()
        .chain(&ends)
        .chain(&[JOB_STEP, JOB_REMOVED])
        .enumerate()
        .map(|(position, key)| {
            let name = key.replace('_', " ");
            let mut step = json!({
                "id": config.step_id(key), "key": key, "name": name, "type": "task",
                "position": position,
            });
            if *key == "waiting" {
                step["type"] = json!("gate");
                step["approval"] = json!({
                    "mode": "any",
                    "required_approvers": 1,
                    "approver_role_id": approver_role,
                    "rejection_step_id": config.step_id("refused"),
                    "require_signature": true,
                    // Lets the machine, which is no approver, end what waits.
                    "allow_non_approver_close": true,
                    "subject": { "kind": SUBJECT_KIND, "ref": "{{field.request_sha256}}" },
                });
            }
            step
        })
        .collect();
    let mut moves = vec![
        ("draft", "waiting"),
        ("waiting", "approved"),
        ("waiting", "refused"),
        ("approved", "waiting"),
        ("refused", "waiting"),
        ("approved", "completed"),
        ("refused", "denied"),
    ];
    for from in OPEN_STEPS {
        // Never to a step that says that somebody approved or denied.
        for to in ["expired", "not_run", "answered_locally", "withdrawn"] {
            moves.push((from, to));
        }
    }
    moves.extend([("draft", JOB_STEP), (JOB_STEP, JOB_REMOVED)]);
    let transitions: Vec<Value> = moves
        .iter()
        .map(|(from, to)| {
            let key = format!("{from}_{to}");
            json!({
                "id": transition_id(&key), "key": key, "name": key.replace('_', " "),
                "from_step_id": config.step_id(from), "to_step_id": config.step_id(to),
            })
        })
        .collect();
    let hooks: Vec<Value> = moves
        .iter()
        .filter(|(from, to)| *from == "waiting" && !OPEN_STEPS.contains(to))
        .map(|(from, to)| {
            let key = format!("{from}_{to}");
            json!({
                "id": format!("hook_sudo_{}_{key}", config.machine_id),
                "transition_id": transition_id(&key), "event": "transition",
                "adapter_type": "flow", "action": "close_without_publishing",
            })
        })
        .collect();
    let when = format!(
        "to_step in {} && has(item.fields.notify_agent_id) && item.fields.notify_agent_id != \"\"",
        json!(WAKING)
    );
    json!({
        "template": { "steps": steps, "transitions": transitions, "integration_hooks": hooks },
        "rules": [{
            "key": "tell_requester",
            "on": "item.entered_step",
            "when": when,
            "do": [{ "wake": {
                "agent_id": "{{item.fields.notify_agent_id}}",
                "prompt": "A sudo request of yours has ended. Its ID is the field request_id of \
                           the work item of this wake (flow items get <work_item_id>). On the \
                           machine where you made it, read the result with: \
                           workfort-sudo-approve --output <request_id>",
            }}],
        }],
    })
}
