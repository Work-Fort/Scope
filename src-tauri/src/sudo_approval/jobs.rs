// SPDX-License-Identifier: Apache-2.0
//! The fixed jobs of other machines: their latest runs, and Off.
//!
//! Each machine keeps an item for each of its jobs in Flow
//! (`crates/sudo-approver/src/job_sync.rs`). What such an item says is unsigned:
//! the page shows it as the machine's last report, and nothing is decided by it.
//! Off is signed by the root service of this computer and checked by the
//! machine; the job is shown as off only once the machine reports that. There is
//! no way to switch a job on from here.

use std::collections::BTreeMap;

use scope_core::infra::wire::flowv1::{
    ApprovalSignature, SearchWorkItemsResponse, UpdateWorkItemRequest, WorkItem, WorkItemRow,
};
use scope_core::infra::wire::pbjson_types::{value::Kind, Struct, Timestamp, Value};
use scope_core::infra::wire::to_wire_json;
use serde::{Deserialize, Serialize};
use sudo_approver::flow::{
    JOB_NAME, JOB_OFF, JOB_OFF_REFUSED, JOB_OFF_SEEN, JOB_RUNS, JOB_STATE, JOB_STEP,
};
use sudo_approver::protocol::{from_wire_json, RemoteJobDisableStatement, SudoApprovalSignedFrame};

use super::client::Hub;
use super::remote::{call, plain, read, Failure};
use crate::proxy::AppState;

const PAGE: usize = 200;
const MAX_PAGES: usize = 5;
/// The fields that the page gets. It reads them itself (`web/shell/src/sudo/jobs.ts`).
const FIELDS: [&str; 7] = [
    "machine_id",
    JOB_NAME,
    JOB_STATE,
    JOB_RUNS,
    JOB_OFF,
    JOB_OFF_SEEN,
    JOB_OFF_REFUSED,
];

/// A job as its item in Flow has it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JobItem {
    /// The work item.
    pub item: String,
    pub fields: BTreeMap<String, String>,
    #[serde(skip)]
    updated_at: Option<Timestamp>,
}

/// What the page gets.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Jobs {
    /// Read at least once.
    pub loaded: bool,
    pub items: Vec<JobItem>,
    /// Why the last look at Flow failed or was incomplete.
    pub failed: Option<String>,
    /// Work items for which an Off is on its way to Flow.
    pub sending: Vec<String>,
    /// Why an Off given here didn't get to Flow, by work item.
    pub not_sent: BTreeMap<String, String>,
}

/// The job to switch off, as the page showed it.
#[derive(Debug, Clone, Deserialize)]
pub struct JobOff {
    pub item: String,
    pub machine_id: String,
    pub job_name: String,
    pub nonce: String,
}

async fn rows(state: &AppState) -> Result<Vec<WorkItemRow>, Failure> {
    let mut rows: Vec<WorkItemRow> = Vec::new();
    for page in 0..MAX_PAGES {
        let query = format!(
            "step_id={JOB_STEP}&state=open&sort=created_desc&limit={PAGE}&offset={}",
            page * PAGE
        );
        let body = call(state, "GET", "/v1/items", Some(&query), None).await?;
        let found = read::<SearchWorkItemsResponse>(&body)?.items;
        let last = found.len() < PAGE;
        for row in found {
            if plain(&row.id) && !rows.iter().any(|r| r.id == row.id) {
                rows.push(row);
            }
        }
        if last {
            break;
        }
    }
    Ok(rows)
}

fn fields(item: &WorkItem) -> BTreeMap<String, String> {
    let all = item.fields.as_ref().map(|f| &f.fields);
    FIELDS
        .iter()
        .filter_map(|name| match all?.get(*name)?.kind.as_ref()? {
            Kind::StringValue(s) => Some(((*name).to_owned(), s.clone())),
            _ => None,
        })
        .collect()
}

/// Reads the jobs from Flow.
pub async fn load(hub: &Hub, state: &AppState) {
    let mut known = hub.jobs.lock().await;
    let result = async {
        let (mut found, mut failed) = (Vec::new(), None);
        for row in rows(state).await? {
            let same = |j: &&JobItem| j.item == row.id && j.updated_at == row.updated_at;
            if let Some(job) = known.iter().find(same) {
                found.push(job.clone());
                continue;
            }
            let path = format!("/v1/items/{}", row.id);
            let item = call(state, "GET", &path, None, None).await;
            match item.and_then(|body| read::<WorkItem>(&body)) {
                Ok(item) => found.push(JobItem {
                    item: row.id,
                    fields: fields(&item),
                    updated_at: row.updated_at,
                }),
                // Gone since it was listed.
                Err(Failure::Status(404)) => {}
                Err(e) => failed = Some(e),
            }
        }
        Ok((found, failed))
    }
    .await;
    let failed = match result {
        Ok((found, failed)) => {
            *known = found;
            failed
        }
        Err(e) => Some(e),
    };
    if let Some(e) = &failed {
        log::info!("sudo approvals: the fixed jobs can't be read: {e}");
    }
    hub.change_jobs(|jobs| {
        jobs.loaded |= failed.is_none();
        jobs.items.clone_from(&known);
        jobs.failed = failed.map(|e| explain(&e));
    });
}

/// Signs that the job is switched off, and leaves that in its item for the
/// machine.
pub async fn switch_off(hub: &Hub, state: &AppState, job: &JobOff) {
    if !plain(&job.item) {
        return;
    }
    let mut started = false;
    hub.change_jobs(|jobs| {
        started = !jobs.sending.contains(&job.item);
        if started {
            jobs.sending.push(job.item.clone());
            jobs.not_sent.remove(&job.item);
        }
    });
    if !started {
        return;
    }
    let result = async {
        let signed = {
            // One signature at a time.
            let _signing = hub.flow.lock().await;
            hub.sign_job_off(&job.machine_id, &job.job_name, &job.nonce)
                .await?
        };
        if !states(&signed, job) {
            return Err("This computer signed something else, so it wasn't sent.".into());
        }
        submit(state, job, signed).await
    }
    .await;
    if let Err(why) = &result {
        log::warn!("sudo approvals: {} isn't switched off: {why}", job.item);
    }
    // Before the button comes back, so that the page knows that the machine has
    // yet to answer.
    if result.is_ok() {
        load(hub, state).await;
    }
    hub.change_jobs(|jobs| {
        jobs.sending.retain(|i| *i != job.item);
        if let Err(why) = result {
            jobs.not_sent.insert(job.item.clone(), why);
        }
    });
}

fn states(signed: &SudoApprovalSignedFrame, job: &JobOff) -> bool {
    std::str::from_utf8(&signed.statement)
        .ok()
        .and_then(|text| from_wire_json::<RemoteJobDisableStatement>(text).ok())
        .is_some_and(|s| {
            s.version == 1
                && s.purpose == "workfort-remote-job-disable"
                && s.machine_id == job.machine_id
                && s.job_name == job.job_name
                && s.nonce == job.nonce
        })
}

async fn submit(
    state: &AppState,
    job: &JobOff,
    signed: SudoApprovalSignedFrame,
) -> Result<(), String> {
    let signature = to_wire_json(&ApprovalSignature {
        key_id: signed.key_id,
        algorithm: signed.algorithm,
        statement: signed.statement,
        signature: signed.signature,
    })
    .map_err(|e| e.to_string())?;
    let value = Value {
        kind: Some(Kind::StringValue(signature)),
    };
    let body = to_wire_json(&UpdateWorkItemRequest {
        fields_patch: Some(Struct {
            fields: [(JOB_OFF.to_owned(), value)].into(),
        }),
        ..Default::default()
    })
    .map_err(|e| e.to_string())?;
    let path = format!("/v1/items/{}", job.item);
    match call(state, "PATCH", &path, None, Some(body)).await {
        Ok(_) => Ok(()),
        Err(e) => Err(explain(&e)),
    }
}

fn explain(failure: &Failure) -> String {
    match failure {
        Failure::Later(_) => "Flow can't be reached.".into(),
        Failure::Status(401) => "You are signed out. Sign in to WorkFort and try again.".into(),
        Failure::Status(403) => "You may not do this in Flow.".into(),
        Failure::Status(404) => "The machine doesn't have this job any more.".into(),
        Failure::Status(status) => format!("Flow refused it (error {status})."),
    }
}
