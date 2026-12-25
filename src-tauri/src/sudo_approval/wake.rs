// SPDX-License-Identifier: Apache-2.0
//! Has Flow wake an agent once its request has ended.
//!
//! Which agent to wake is only a claim by whoever made the request, so the text
//! is fixed: the request's ID, the machine and the result, nothing an agent
//! wrote. The woken agent reads the output on the machine with its own account.

use scope_core::infra::wire::flowv1::CreateWakeRequest;
use scope_core::infra::wire::to_wire_json;
use sudo_approver::protocol::SudoApprovalFinishedFrame;

use super::client::Hub;
use super::state::{NextWake, Notice};
use crate::device_bridge::tunnel::FORT;
use crate::proxy::{proxy_with_refresh, AppState};

const PATH: &str = "/forts/default/api/flow/v1/wakes";

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Accepted,
    /// Trying again won't help.
    Refused(String),
    Later(String),
}

/// Wakes the agent and confirms to the service, in that order. When the wake
/// can't get through now, the service repeats the message and this runs again.
pub async fn pass_on(hub: &Hub, state: &AppState, frame: &SudoApprovalFinishedFrame) {
    match hub.next_wake(&frame.id) {
        NextWake::Wait => return,
        NextWake::Confirm => return hub.confirm(&frame.id),
        NextWake::Send => {}
    }
    match send(state, &wake(frame, &host())).await {
        Outcome::Accepted => hub.wake_done(&frame.id, None),
        Outcome::Refused(why) => {
            log::warn!(
                "sudo approvals: the agent of {} isn't woken: {why}",
                frame.id
            );
            let notice = Notice {
                id: frame.id.clone(),
                result: result(frame).into(),
                why,
            };
            hub.wake_done(&frame.id, Some(notice));
        }
        Outcome::Later(why) => {
            log::info!("sudo approvals: no wake for {} yet: {why}", frame.id);
            hub.wake_failed(&frame.id);
        }
    }
}

/// This machine: the service runs on it too.
fn host() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .unwrap_or_default()
        .trim()
        .to_owned()
}

fn result(frame: &SudoApprovalFinishedFrame) -> &'static str {
    match frame.result.as_str() {
        "completed" => "completed",
        "denied" => "denied",
        "expired" => "expired",
        "not_run" => "not_run",
        _ => "unknown",
    }
}

pub fn wake(frame: &SudoApprovalFinishedFrame, host: &str) -> CreateWakeRequest {
    let plain = |s: &str| -> String {
        s.chars()
            .filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c))
            .take(128)
            .collect()
    };
    CreateWakeRequest {
        agent_id: frame.notify_agent_id.clone(),
        name: "Sudo request ended".into(),
        reason: "sudo_request".into(),
        prompt: format!(
            "Your sudo request has ended.\nRequest: {}\nMachine: {}\nResult: {}",
            plain(&frame.id),
            plain(host),
            result(frame)
        ),
        ..Default::default()
    }
}

async fn send(state: &AppState, wake: &CreateWakeRequest) -> Outcome {
    // Without this the call would go to a local development server.
    if state.resolve_service_base_url(FORT, "flow").is_none() {
        return Outcome::Later("not signed in to a fort with Flow".into());
    }
    let body = match to_wire_json(wake) {
        Ok(body) => body.into_bytes(),
        Err(e) => return Outcome::Refused(e.to_string()),
    };
    let headers = [("Content-Type".to_owned(), "application/json".to_owned())];
    match proxy_with_refresh(state, "POST", PATH, None, Some(body), &headers).await {
        Ok(answer) => outcome(answer.status),
        Err(e) => Outcome::Later(e),
    }
}

pub fn outcome(status: u16) -> Outcome {
    match status {
        200..=299 => Outcome::Accepted,
        // Signed out, slow or busy: that passes.
        401 | 408 | 425 | 429 => Outcome::Later(format!("Flow answered {status}")),
        403 => Outcome::Refused("you may not wake this agent".into()),
        404 => Outcome::Refused("Flow doesn't know this agent".into()),
        400..=499 => Outcome::Refused(format!("Flow refused it (error {status})")),
        _ => Outcome::Later(format!("Flow answered {status}")),
    }
}
