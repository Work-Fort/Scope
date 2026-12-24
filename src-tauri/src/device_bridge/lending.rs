//! Lending a shared phone to an agent's VM or a job (`wi_b6d316ac`): the lease
//! calls of Nexus (`/v1/remote-devices/{id}/lease`), used by Settings (as Tauri
//! commands) and by the tray menu.
//!
//! The owner of a phone may lend it, extend the loan and take it back without
//! any Nexus capability. The new state isn't returned here: Nexus sends it
//! over the tunnel (`lease_updated`), as for loans that change elsewhere.

use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use scope_core::infra::wire::nexusv1::{ExtendRemoteDeviceLeaseRequest, LeaseRemoteDeviceRequest};
use scope_core::infra::wire::to_wire_json;

use super::tunnel::FORT;
use super::{DeviceBridge, Lease};
use crate::proxy::{proxy_with_refresh, AppState};

/// Nexus's limit for a loan, from now.
pub const MAX_LOAN: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Kept free below the limit when an end time is sent, because Nexus measures
/// it with its own clock.
const CLOCK_SKEW: Duration = Duration::from_secs(60);

const UNREACHABLE: &str = "Could not reach the fort. Check the connection, then try again.";

/// The lease path of a device, refusing an ID that would change the path.
fn lease_path(device_id: &str) -> Result<String, String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    if device_id.is_empty() || !device_id.chars().all(plain) {
        return Err("This phone is not shared with the fort.".into());
    }
    Ok(format!(
        "/forts/{FORT}/api/nexus/v1/remote-devices/{device_id}/lease"
    ))
}

/// What went wrong, for the person who pressed the button.
fn refusal(status: u16, body: &[u8]) -> String {
    let detail = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("detail")?.as_str().map(str::to_string))
        .filter(|d| !d.is_empty());
    match status {
        401 => "Your WorkFort sign-in has ended. Sign in again, then retry.".into(),
        409 => "This phone's loan has changed in the meantime. Check who has it, then try again."
            .into(),
        502..=504 => UNREACHABLE.into(),
        _ => match detail {
            Some(detail) => format!("Nexus refused: {detail}"),
            None => format!("Nexus could not do this (error {status})."),
        },
    }
}

fn answer(result: Result<crate::proxy::ProxiedResponse, String>) -> Result<(), String> {
    match result {
        Ok(r) if (200..300).contains(&r.status) => Ok(()),
        Ok(r) => {
            let text = refusal(r.status, &r.body);
            log::warn!("device bridge: lease call failed ({}): {text}", r.status);
            Err(text)
        }
        Err(e) => {
            log::warn!("device bridge: Nexus is unreachable: {e}");
            Err(UNREACHABLE.into())
        }
    }
}

fn json_headers() -> [(String, String); 1] {
    [("Content-Type".into(), "application/json".into())]
}

/// The request that lends a device to one VM or one job.
fn lend_request(
    vm_id: Option<String>,
    job_id: Option<String>,
    seconds: u64,
) -> Result<LeaseRemoteDeviceRequest, String> {
    let vm_id = vm_id.unwrap_or_default();
    let job_id = job_id.unwrap_or_default();
    if vm_id.is_empty() == job_id.is_empty() {
        return Err("Choose one agent or one job to lend the phone to.".into());
    }
    if seconds == 0 || seconds > MAX_LOAN.as_secs() {
        return Err("A loan can run at most 7 days.".into());
    }
    Ok(LeaseRemoteDeviceRequest {
        vm_id,
        job_id,
        // A length, not an end time: this computer's clock may be off.
        ttl_sec: seconds as i32,
        ..Default::default()
    })
}

pub async fn lend(
    state: &AppState,
    device_id: &str,
    vm_id: Option<String>,
    job_id: Option<String>,
    seconds: u64,
) -> Result<(), String> {
    let path = lease_path(device_id)?;
    let request = lend_request(vm_id, job_id, seconds)?;
    let body = to_wire_json(&request)
        .map_err(|e| e.to_string())?
        .into_bytes();
    answer(proxy_with_refresh(state, "POST", &path, None, Some(body), &json_headers()).await)
}

/// The end of `lease` after adding `add`, at most 7 days from now.
pub fn extended_end(lease: &Lease, add: Duration, now: DateTime<Utc>) -> DateTime<Utc> {
    let end = lease.ends_at().filter(|end| *end > now).unwrap_or(now);
    (end + add).min(now + MAX_LOAN - CLOCK_SKEW)
}

pub async fn extend(
    state: &AppState,
    device_id: &str,
    lease: &Lease,
    add: Duration,
) -> Result<(), String> {
    let path = lease_path(device_id)?;
    let end = extended_end(lease, add, Utc::now());
    // Never shorten a loan that already runs to the limit.
    if lease.ends_at().is_some_and(|current| end <= current) {
        return Err("This loan already runs for the longest time, 7 days from now.".into());
    }
    let request = ExtendRemoteDeviceLeaseRequest {
        lease_id: lease.lease_id.clone(),
        expires_at: end.to_rfc3339_opts(SecondsFormat::Secs, true),
        ..Default::default()
    };
    let body = to_wire_json(&request)
        .map_err(|e| e.to_string())?
        .into_bytes();
    answer(proxy_with_refresh(state, "PATCH", &path, None, Some(body), &json_headers()).await)
}

pub async fn take_back(state: &AppState, device_id: &str) -> Result<(), String> {
    let path = lease_path(device_id)?;
    answer(proxy_with_refresh(state, "DELETE", &path, None, None, &[]).await)
}

// ── Settings commands ───────────────────────────────────────────────

/// Lends a shared phone to a VM or a job for `seconds`.
#[tauri::command]
pub async fn lend_device(
    device_id: String,
    vm_id: Option<String>,
    job_id: Option<String>,
    seconds: u64,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    lend(&state, &device_id, vm_id, job_id, seconds).await
}

/// Adds `seconds` to the loan `lease_id`, which must still be the current one.
#[tauri::command]
pub async fn extend_device_loan(
    device_id: String,
    lease_id: String,
    seconds: u64,
    state: tauri::State<'_, AppState>,
    bridge: tauri::State<'_, DeviceBridge>,
) -> Result<(), String> {
    let lease = bridge
        .lease_of(&device_id)
        .filter(|l| l.lease_id == lease_id)
        .ok_or_else(|| refusal(409, b""))?;
    let add = Duration::from_secs(seconds.min(MAX_LOAN.as_secs()));
    extend(&state, &device_id, &lease, add).await
}

/// Ends the loan of a shared phone at once.
#[tauri::command]
pub async fn take_back_device(
    device_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    take_back(&state, &device_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lease(expires_at: Option<&str>) -> Lease {
        Lease {
            lease_id: "rdl_1".into(),
            lessee: "scope-lead".into(),
            vm_id: Some("vm_1".into()),
            job_id: None,
            leased_at: None,
            expires_at: expires_at.map(str::to_string),
            lent_by: None,
        }
    }

    fn at(s: &str) -> DateTime<Utc> {
        s.parse().unwrap()
    }

    #[test]
    fn a_loan_goes_to_exactly_one_target_for_at_most_seven_days() {
        let r = lend_request(Some("vm_1".into()), None, 3600).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&to_wire_json(&r).unwrap()).unwrap(),
            serde_json::json!({"vm_id": "vm_1", "ttl_sec": 3600})
        );
        let r = lend_request(None, Some("job-1".into()), 7 * 86_400).unwrap();
        assert_eq!((r.job_id.as_str(), r.ttl_sec), ("job-1", 604_800));
        assert!(lend_request(None, None, 60).is_err());
        assert!(lend_request(Some("v".into()), Some("j".into()), 60).is_err());
        assert!(lend_request(Some("v".into()), None, 0).is_err());
        assert!(lend_request(Some("v".into()), None, 7 * 86_400 + 1).is_err());
    }

    #[test]
    fn extending_adds_to_the_current_end_up_to_the_limit() {
        let now = at("2026-12-24T08:00:00Z");
        let hour = Duration::from_secs(3600);
        assert_eq!(
            extended_end(&lease(Some("2026-12-24T08:30:00Z")), hour, now),
            at("2026-12-24T09:30:00Z")
        );
        // No known end, or one that has passed: from now.
        assert_eq!(
            extended_end(&lease(None), hour, now),
            at("2026-12-24T09:00:00Z")
        );
        assert_eq!(
            extended_end(&lease(Some("2026-12-24T07:00:00Z")), hour, now),
            at("2026-12-24T09:00:00Z")
        );
        assert_eq!(
            extended_end(&lease(Some("2026-12-31T07:30:00Z")), hour, now),
            at("2026-12-31T07:59:00Z")
        );
    }

    #[test]
    fn device_ids_cannot_change_the_path() {
        assert_eq!(
            lease_path("rdev_bc6").unwrap(),
            "/forts/default/api/nexus/v1/remote-devices/rdev_bc6/lease"
        );
        for bad in ["", "../vms", "a/b", "a?b", "a%2f"] {
            assert!(lease_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn refusals_say_what_to_do() {
        assert_eq!(
            refusal(404, br#"{"status":404,"detail":"no such VM"}"#),
            "Nexus refused: no such VM"
        );
        assert!(refusal(409, b"{}").contains("changed in the meantime"));
        assert_eq!(refusal(503, b"<html>"), UNREACHABLE);
        assert_eq!(
            refusal(500, b"oops"),
            "Nexus could not do this (error 500)."
        );
    }
}
