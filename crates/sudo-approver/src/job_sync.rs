// SPDX-License-Identifier: Apache-2.0
//! Shows this machine's fixed jobs to approvers elsewhere, and lets them switch
//! one off.
//!
//! Each job has one item in the machine's instance in Flow, which stays in the
//! step `fixed_job` for as long as the machine has the job. The machine writes
//! the job's state and latest runs into its fields. An approver's device adds a
//! signed `RemoteJobDisableStatement`; the machine checks it like any answer and
//! says what became of it. Nothing in an item can switch a job on.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use workfort_proto::workfort::flow::v1::ApprovalSignature;

use crate::files::sha256;
use crate::flow::{
    Error, Flow, JobItem, NewItem, JOB_NAME, JOB_OFF_REFUSED, JOB_OFF_SEEN, JOB_REMOVED, JOB_RUNS,
    JOB_STATE, JOB_STEP,
};
use crate::jobs::Report;
use crate::protocol::{from_wire_json, to_wire_json};
use crate::service::Service;

/// Runs of each job that approvers elsewhere see.
const RUNS: usize = 10;
/// The most text for those runs. Older ones are left out beyond it.
const MAX_RUNS_TEXT: usize = 128 * 1024;
/// The same fields aren't written again before this, whatever becomes of them
/// in Flow: each write is a hint, and with it the next pass.
const REPEAT: Duration = Duration::from_secs(60);

/// What this process did already, by item.
#[derive(Default)]
pub struct Told {
    written: HashMap<String, (String, Instant)>,
    /// The last statement that was dealt with, by hash, and why it didn't count.
    seen: HashMap<String, (String, String)>,
}

/// Compares the jobs with their items and does what is missing. One job with a
/// problem doesn't hold up the others; the first error is returned.
///
/// Every Off is dealt with before anything is written, so that trouble with
/// writing one job's item never keeps another job on.
pub fn reconcile_jobs(
    service: &Arc<Service>,
    flow: &dyn Flow,
    told: &mut Told,
) -> Result<(), Error> {
    let Some(config) = service.remote_config() else {
        return Ok(());
    };
    let here = |e: String| Error::Refused(0, format!("the fixed jobs: {e}"));
    let names = service.jobs.names().map_err(here)?;
    let mut items = match flow.job_items() {
        // A workflow from before there were such items.
        Err(Error::Refused(..)) if names.is_empty() => return Ok(()),
        items => items?,
    };
    items.retain(|i| i.machine_id == config.machine_id);
    told.written
        .retain(|id, _| items.iter().any(|i| i.id == *id));
    told.seen.retain(|id, _| items.iter().any(|i| i.id == *id));

    let mut failed = None;
    let mut keep = |result: Result<(), Error>| match result {
        Err(e @ Error::Unavailable(_)) => Err(e),
        Err(e) => {
            failed.get_or_insert(e);
            Ok(())
        }
        Ok(()) => Ok(()),
    };
    let mut jobs = Vec::new();
    for name in names {
        let of_job = |i: &JobItem| i.job_name == name;
        let item = items
            .iter()
            .position(|i| of_job(i) && i.step == JOB_STEP)
            .or_else(|| items.iter().position(of_job))
            .map(|n| items.remove(n));
        if let Some(item) = &item {
            keep(take_off(service, told, &name, item))?;
        }
        jobs.push((name, item));
    }
    for (name, item) in jobs {
        keep(publish(
            service,
            flow,
            told,
            &config.machine_id,
            &name,
            item,
        ))?;
    }
    // Of jobs that were removed, and copies.
    for item in items {
        let end = if item.step == JOB_STEP {
            JOB_REMOVED
        } else {
            "withdrawn"
        };
        let key = format!("{}_{end}", item.step);
        keep(flow.transition(&item.id, &key, "The machine has no such job"))?;
    }
    failed.map_or(Ok(()), Err)
}

/// Deals with the signed statement in a job's item, once.
fn take_off(
    service: &Arc<Service>,
    told: &mut Told,
    name: &str,
    item: &JobItem,
) -> Result<(), Error> {
    if item.off.is_empty() {
        return Ok(());
    }
    let hash = sha256(item.off.as_bytes());
    if item.off_seen == hash || told.seen.get(&item.id).is_some_and(|(h, _)| *h == hash) {
        return Ok(());
    }
    let signed = from_wire_json::<ApprovalSignature>(&item.off).ok();
    let result = service
        .remote_job_off(name, signed.as_ref())
        .map_err(|e| Error::Refused(0, format!("the job {name}: {e}")))?;
    let refused = result.err().unwrap_or_default().to_owned();
    told.seen.insert(item.id.clone(), (hash, refused));
    Ok(())
}

/// Writes a job's state and runs, and what became of the last statement.
fn publish(
    service: &Arc<Service>,
    flow: &dyn Flow,
    told: &mut Told,
    machine_id: &str,
    name: &str,
    item: Option<JobItem>,
) -> Result<(), Error> {
    let here = |e: String| Error::Refused(0, format!("the job {name}: {e}"));
    let item = match item {
        Some(item) => item,
        None => JobItem {
            id: flow.create(&NewItem {
                title: format!("Fixed job {name} on {machine_id}"),
                description: "The machine keeps this item up to date. See the job's runs and \
                              switch it off in WorkFort, under Sudo requests > Fixed Jobs."
                    .into(),
                fields: vec![
                    ("machine_id", machine_id.to_owned()),
                    (JOB_NAME, name.to_owned()),
                ],
            })?,
            step: "draft".into(),
            ..JobItem::default()
        },
    };

    let seen = match told.seen.get(&item.id) {
        Some(known) if known.0 == sha256(item.off.as_bytes()) => known.clone(),
        _ => (item.off_seen.clone(), item.off_refused.clone()),
    };

    let report = service.jobs.report(machine_id, name, RUNS).map_err(here)?;
    let state = to_wire_json(&report.state).map_err(|e| here(e.to_string()))?;
    let runs = runs_text(&report).map_err(here)?;
    let mut changes = vec![
        (JOB_STATE, &item.state, state),
        (JOB_RUNS, &item.runs, runs),
        (JOB_OFF_SEEN, &item.off_seen, seen.0),
        (JOB_OFF_REFUSED, &item.off_refused, seen.1),
    ];
    changes.retain(|(_, old, new)| *old != new);
    let changes: Vec<(&str, String)> = changes.into_iter().map(|(k, _, v)| (k, v)).collect();
    if !changes.is_empty() {
        let hash = sha256(format!("{changes:?}").as_bytes());
        let again = |(last, at): &(String, Instant)| *last == hash && at.elapsed() < REPEAT;
        if !told.written.get(&item.id).is_some_and(again) {
            flow.set_fields(&item.id, &changes)?;
            told.written.insert(item.id.clone(), (hash, Instant::now()));
        }
    }
    if item.step == JOB_STEP {
        return Ok(());
    }
    // Only now, so that approvers never see an item without a state.
    let key = format!("{}_{JOB_STEP}", item.step);
    flow.transition(&item.id, &key, "").map_err(|e| match e {
        Error::Refused(status, e) => Error::Refused(
            status,
            format!("{e} (does the workflow have the steps that flow-template prints now?)"),
        ),
        e => e,
    })
}

fn runs_text(report: &Report) -> Result<String, String> {
    let mut text = String::from("[");
    for run in &report.runs {
        let run = to_wire_json(run).map_err(|e| e.to_string())?;
        if text.len() + run.len() + 2 > MAX_RUNS_TEXT {
            break;
        }
        if text.len() > 1 {
            text.push(',');
        }
        text.push_str(&run);
    }
    text.push(']');
    Ok(text)
}
