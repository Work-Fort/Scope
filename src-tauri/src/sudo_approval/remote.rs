// SPDX-License-Identifier: Apache-2.0
//! Requests of other machines, which wait at a gate in Flow.
//!
//! Flow only carries them. What the user sees is read from the request's own
//! bytes, after checking that their SHA-256 is the one that the gate is for, and
//! exactly those bytes go to the root service of this computer to be signed for.
//! The machine that asked checks the signature. Nothing else that Flow says
//! about an item is shown, except why an earlier answer didn't count, and that
//! is marked as Flow's.

use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use scope_core::infra::wire::flowv1::{
    ApprovalSignature, ApproveWorkItemRequest, NotificationKeepalive, RejectWorkItemRequest,
    SearchWorkItemsResponse, WorkItem, WorkItemAttachment, WorkItemRow,
};
use scope_core::infra::wire::pbjson_types::{value::Kind, Timestamp, Value};
use scope_core::infra::wire::{decode_str, to_wire_json};
use serde::de::DeserializeOwned;
use serde::Serialize;
use sudo_approver::files::sha256;
use sudo_approver::protocol::{
    from_wire_json, RemoteApprovalRequest, RemoteApprovalStatement, SudoApprovalRequestFrame,
    SudoApprovalSignedFrame, MAX_LINE,
};
use sudo_approver::sync::{REFUSAL_FIELD, SUBJECT_KIND};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

use super::client::Hub;
use crate::desktop_notify::{needs_token_refresh, service_subscribe_url};
use crate::device_bridge::tunnel::FORT;
use crate::proxy::{direct_bearer, proxy_with_refresh, refresh_direct_bearer, AppState};

const FLOW: &str = "/forts/default/api/flow";
/// The version of the request that this WorkFort knows. A newer one may have
/// something in it that the user must see.
const VERSION: i32 = 1;
const PURPOSE: &str = "workfort-remote-approval";
/// The largest request: in Base64 it still fits a line to the root service.
const MAX_REQUEST: usize = (MAX_LINE as usize - 1024) / 4 * 3;
/// Items in one page of the list, and pages that are read.
const PAGE: usize = 200;
const MAX_PAGES: usize = 5;
/// Characters of Flow's reason that are shown.
const MAX_REFUSAL: usize = 300;

/// How often to look without a hint from the notifications.
const INTERVAL: Duration = Duration::from_secs(60);
/// After a failed look, or one that couldn't read all of the requests.
const RETRY: Duration = Duration::from_secs(10);
/// How long Flow's own notification waits to learn what its item is.
const SHOWS_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Flow pings every minute.
const SILENCE: Duration = Duration::from_secs(150);
const MAX_RECONNECT: Duration = Duration::from_secs(60);

/// A request of another machine, as checked and shown.
#[derive(Debug, Clone, PartialEq)]
pub struct Remote {
    /// The work item.
    pub item: String,
    /// What the gate asks to approve; Flow refuses an answer with another one.
    pub digest: String,
    /// When the item last changed: it may have been at the gate before.
    pub updated_at: Option<Timestamp>,
    /// Exactly what was hashed, is shown and gets signed.
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub request: RemoteApprovalRequest,
    /// Why the last answer didn't count, as Flow tells it.
    pub refusal: Option<String>,
}

/// A request that isn't shown, because it can't be read or isn't the one that
/// the gate is for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Broken {
    /// The work item.
    pub id: String,
    pub why: String,
}

impl Remote {
    /// Its ID in the list. It names the exact bytes: should the item get another
    /// request while the user looks at this one, a click on Approve is not for
    /// that. And no request can pass as one of this machine or of another item.
    pub fn key(&self) -> String {
        format!("flow:{}:{}", self.item, self.sha256)
    }

    /// Whether nothing has happened to the item since `old`.
    pub fn same_visit(&self, old: &Remote) -> bool {
        self.item == old.item
            && self.digest == old.digest
            && self.sha256 == old.sha256
            && self.updated_at == old.updated_at
    }

    /// As a request of this machine, to be shown in the same way.
    pub fn frame(&self) -> SudoApprovalRequestFrame {
        let r = self.request.clone();
        SudoApprovalRequestFrame {
            r#type: "request".into(),
            id: self.key(),
            host: r.host,
            requester: r.requester,
            cwd: r.cwd,
            executable: r.executable,
            argv: r.argv,
            script: r.script,
            warnings: r.warnings,
            inline_approve: r.inline_approve,
            expires_at: r.expires_at,
            created_at: r.created_at,
            notify_agent_id: r.notify_agent_id,
            details: r.details,
        }
    }
}

/// Reads a request, if these are the bytes that the gate is for.
pub fn read_request(bytes: &[u8], expected: &str) -> Result<RemoteApprovalRequest, String> {
    if sha256(bytes) != expected {
        return Err("the attached request isn't the one to be approved".into());
    }
    let request = std::str::from_utf8(bytes)
        .ok()
        .and_then(|text| from_wire_json::<RemoteApprovalRequest>(text).ok())
        .ok_or("the request can't be read")?;
    if request.version != VERSION {
        return Err("it needs a newer version of WorkFort".into());
    }
    if request.id.is_empty() || request.machine_id.is_empty() {
        return Err("the request doesn't say which machine it is for".into());
    }
    Ok(request)
}

// ---- Calls to Flow -------------------------------------------------------

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    /// Trying again may help.
    Later(String),
    /// Flow's answer, other than success.
    Status(u16),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Later(why) => write!(f, "{why}"),
            Failure::Status(status) => write!(f, "Flow answered {status}"),
        }
    }
}

pub(super) async fn call(
    state: &AppState,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<String>,
) -> Result<Vec<u8>, Failure> {
    // Without this the call would go to a local development server.
    if state.resolve_service_base_url(FORT, "flow").is_none() {
        return Err(Failure::Later("not signed in to a fort with Flow".into()));
    }
    let headers = [("Content-Type".to_owned(), "application/json".to_owned())];
    let headers = if body.is_some() { &headers[..] } else { &[] };
    let path = format!("{FLOW}{path}");
    let body = body.map(String::into_bytes);
    let answer = proxy_with_refresh(state, method, &path, query, body, headers)
        .await
        .map_err(Failure::Later)?;
    match answer.status {
        200..=299 => Ok(answer.body),
        status => Err(Failure::Status(status)),
    }
}

pub(super) fn read<T: DeserializeOwned>(body: &[u8]) -> Result<T, Failure> {
    std::str::from_utf8(body)
        .map_err(|e| e.to_string())
        .and_then(|text| decode_str(text).map_err(|e| e.to_string()))
        .map_err(|e| Failure::Later(format!("unreadable answer of Flow: {e}")))
}

/// The items at a gate for such a request that the user may still answer.
async fn waiting(state: &AppState) -> Result<Vec<WorkItemRow>, Failure> {
    let mut rows: Vec<WorkItemRow> = Vec::new();
    for page in 0..MAX_PAGES {
        let query = format!(
            "action_kind=approval&subject_kind={SUBJECT_KIND}&include=subject&sort=created_desc&limit={PAGE}&offset={}",
            page * PAGE
        );
        let body = call(state, "GET", "/v1/items", Some(&query), None).await?;
        let found = read::<SearchWorkItemsResponse>(&body)?.items;
        let last = found.len() < PAGE;
        for row in found {
            // One that moved between two pages.
            if !rows.iter().any(|r| r.id == row.id) {
                rows.push(row);
            }
        }
        if last {
            break;
        }
    }
    Ok(rows)
}

/// The IDs in Flow's paths come from Flow, but still mustn't lead elsewhere.
pub(super) fn plain(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c))
}

/// Gets one request. `Ok(Err)`: it can't be shown, and trying again won't help.
async fn load(state: &AppState, row: &WorkItemRow) -> Result<Result<Remote, String>, Failure> {
    let subject = row.subject.clone().unwrap_or_default();
    let hash = &subject.r#ref;
    let is_hash = hash.len() == 64 && hash.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
    if subject.kind != SUBJECT_KIND || !is_hash || !plain(&row.id) {
        return Ok(Err("its gate doesn't name a request".into()));
    }
    let path = format!("/v1/items/{}/attachments", row.id);
    let body = call(state, "GET", &path, None, None).await?;
    // The name only says which one to try; the hash decides.
    let name = format!("{hash}.json");
    let Some(file) = attachments(&body)?.into_iter().find(|a| a.filename == name) else {
        return Ok(Err("the request isn't attached".into()));
    };
    if usize::try_from(file.size_bytes).map_or(true, |size| size > MAX_REQUEST) {
        return Ok(Err("the request is too large".into()));
    }
    let Some((path, query)) = file
        .url
        .split_once('?')
        .filter(|(p, _)| p.starts_with("/media/"))
    else {
        return Err(Failure::Later(
            "Flow gave no address for the request".into(),
        ));
    };
    let bytes = call(state, "GET", path, Some(query), None).await?;
    let request = match read_request(&bytes, hash) {
        Ok(request) => request,
        Err(why) => return Ok(Err(why)),
    };
    let body = call(state, "GET", &format!("/v1/items/{}", row.id), None, None).await?;
    let item: WorkItem = read(&body)?;
    Ok(Ok(Remote {
        item: row.id.clone(),
        digest: subject.digest,
        updated_at: row.updated_at,
        sha256: hash.clone(),
        bytes,
        request,
        refusal: refusal(&item),
    }))
}

/// A bare array, or in its wrapper.
fn attachments(body: &[u8]) -> Result<Vec<WorkItemAttachment>, Failure> {
    let unreadable = |e: String| Failure::Later(format!("unreadable answer of Flow: {e}"));
    let value: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| unreadable(e.to_string()))?;
    let list = match value {
        serde_json::Value::Object(mut wrapper) => wrapper.remove("attachments"),
        list => Some(list),
    };
    let Some(serde_json::Value::Array(list)) = list else {
        return Ok(Vec::new());
    };
    list.into_iter()
        .map(|a| scope_core::infra::wire::decode(a).map_err(|e| unreadable(e.to_string())))
        .collect()
}

fn refusal(item: &WorkItem) -> Option<String> {
    match item.fields.as_ref()?.fields.get(REFUSAL_FIELD) {
        Some(Value {
            kind: Some(Kind::StringValue(why)),
        }) if !why.is_empty() => Some(why.chars().take(MAX_REFUSAL).collect()),
        _ => None,
    }
}

// ---- Following the gate --------------------------------------------------

/// Reads what waits in Flow and shows it. Returns whether all of it was read.
/// `known` has what the last look found, hidden copies of local ones included.
pub async fn sync(hub: &Hub, state: &AppState) -> bool {
    let mut known = hub.flow.lock().await;
    let rows = match waiting(state).await {
        Ok(rows) => rows,
        Err(e) => {
            log::info!("sudo approvals: no requests from Flow: {e}");
            return false;
        }
    };
    let (mut found, mut broken, mut complete) = (Vec::new(), Vec::new(), true);
    // Oldest first, as in the list.
    for row in rows.iter().rev() {
        let digest = row.subject.as_ref().map_or("", |s| &s.digest);
        let unchanged = known
            .iter()
            .find(|r| r.item == row.id && r.digest == digest && r.updated_at == row.updated_at);
        if let Some(remote) = unchanged {
            found.push(remote.clone());
            continue;
        }
        match load(state, row).await {
            Ok(Ok(remote)) => found.push(Arc::new(remote)),
            Ok(Err(why)) => {
                log::warn!("sudo approvals: {} can't be shown: {why}", row.id);
                broken.push(Broken {
                    id: row.id.clone(),
                    why,
                });
            }
            // Gone since it was listed.
            Err(Failure::Status(404)) => {}
            Err(e) => {
                log::info!("sudo approvals: {} can't be read yet: {e}", row.id);
                complete = false;
            }
        }
    }
    hub.sync_remote(found.clone(), broken);
    *known = found;
    complete
}

/// Keeps the requests in step with Flow, while this computer can sign.
pub async fn follow(hub: Arc<Hub>, state: AppState) {
    loop {
        let wait = match hub.can_sign() {
            true if sync(&hub, &state).await => INTERVAL,
            true => RETRY,
            false => INTERVAL,
        };
        let _ = tokio::time::timeout(wait, hub.flow_changed.notified()).await;
    }
}

/// Whether an item is a request that is shown here.
pub async fn shows(hub: &Hub, state: &AppState, item: &str) -> bool {
    if !hub.can_sign() {
        return false;
    }
    let _ = tokio::time::timeout(SHOWS_TIMEOUT, sync(hub, state)).await;
    let known = hub.flow.lock().await;
    known.iter().any(|r| r.item == item)
}

/// Follows the user's notifications in Flow. A stream of its own: the one that
/// fills the bell depends on settings that mustn't hold back a request. What a
/// notification says doesn't matter, the gate is looked at again.
pub async fn listen(hub: Arc<Hub>, state: AppState) {
    let (mut wait, mut failed) = (Duration::from_secs(1), false);
    loop {
        if hub.can_sign() {
            let started = tokio::time::Instant::now();
            let result = connection(&hub, &state, failed).await;
            failed = result.is_err();
            if let Err(e) = result {
                log::info!("sudo approvals: notifications of Flow: {e}");
            }
            if started.elapsed() > MAX_RECONNECT {
                wait = Duration::from_secs(1);
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(if hub.can_sign() {
            MAX_RECONNECT
        } else {
            Duration::from_secs(5)
        });
    }
}

/// One connection, until it ends.
async fn connection(hub: &Hub, state: &AppState, renew: bool) -> Result<(), String> {
    let target = crate::proxy::resolve_direct_target(state, FORT, "flow")
        .await
        .ok_or("not signed in to a fort with Flow")?;
    let cached = direct_bearer(state, FORT, &target);
    let token = if needs_token_refresh(cached.as_deref(), renew) {
        refresh_direct_bearer(state, FORT, &target).await.or(cached)
    } else {
        cached
    };
    let url = service_subscribe_url(&target.base_url, "/v1/notifications/subscribe")
        .ok_or("Flow has no usable address")?;
    let mut request = format!("{url}?dismiss=true")
        .into_client_request()
        .map_err(|e| e.to_string())?;
    let bearer = format!("Bearer {}", token.ok_or("not signed in")?);
    let bearer = bearer.parse().map_err(|_| "unusable token")?;
    request.headers_mut().insert("Authorization", bearer);
    let tls = scope_core::infra::tls::build_ws_connector(&[]).map_err(|e| e.to_string())?;
    let connecting =
        tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(tls));
    let (mut socket, _) = tokio::time::timeout(CONNECT_TIMEOUT, connecting)
        .await
        .map_err(|_| "no connection in time")?
        .map_err(|e| e.to_string())?;
    // Whatever happened while there was no connection.
    hub.flow_changed.notify_one();
    let pong = to_wire_json(&NotificationKeepalive {
        r#type: "pong".into(),
    })
    .map_err(|e| e.to_string())?;
    while hub.can_sign() {
        let message = tokio::time::timeout(SILENCE, socket.next())
            .await
            .map_err(|_| "the connection went silent")?;
        match message {
            Some(Ok(Message::Text(text))) => {
                let keepalive = decode_str::<NotificationKeepalive>(&text);
                if keepalive.is_ok_and(|k| k.r#type == "ping") {
                    let sent = socket.send(Message::text(pong.clone())).await;
                    sent.map_err(|e| e.to_string())?;
                } else {
                    hub.flow_changed.notify_one();
                }
            }
            Some(Ok(Message::Close(_))) | None => return Ok(()),
            Some(Ok(_)) => {}
            Some(Err(e)) => return Err(e.to_string()),
        }
    }
    Ok(())
}

// ---- Answering -----------------------------------------------------------

/// Signs the user's decision and passes it to Flow.
pub async fn answer(hub: &Hub, state: &AppState, remote: &Remote, approve: bool) {
    let mut known = hub.flow.lock().await;
    let result = async {
        let decision = if approve { "approve" } else { "deny" };
        let signed = hub
            .sign(&remote.request.id, &remote.bytes, decision)
            .await?;
        if !states(&signed, remote, decision) {
            return Err("This computer signed something else, so it wasn't sent.".into());
        }
        submit(state, remote, approve, signed).await
    }
    .await;
    match result {
        Ok(()) => {
            known.retain(|r| r.item != remote.item);
            hub.remote_answered(&remote.key());
        }
        Err(why) => {
            log::warn!("sudo approvals: no answer to {}: {why}", remote.item);
            hub.remote_failed(&remote.key(), why);
        }
    }
    drop(known);
    hub.flow_changed.notify_one();
}

/// Whether what was signed is this decision on this request.
fn states(signed: &SudoApprovalSignedFrame, remote: &Remote, decision: &str) -> bool {
    std::str::from_utf8(&signed.statement)
        .ok()
        .and_then(|text| from_wire_json::<RemoteApprovalStatement>(text).ok())
        .is_some_and(|s| {
            s.version == VERSION
                && s.purpose == PURPOSE
                && s.machine_id == remote.request.machine_id
                && s.request_id == remote.request.id
                && s.request_sha256 == remote.sha256
                && s.decision == decision
        })
}

async fn submit(
    state: &AppState,
    remote: &Remote,
    approve: bool,
    signed: SudoApprovalSignedFrame,
) -> Result<(), String> {
    let signature = Some(ApprovalSignature {
        key_id: signed.key_id,
        algorithm: signed.algorithm,
        statement: signed.statement,
        signature: signed.signature,
    });
    let (verb, body) = if approve {
        let body = to_wire_json(&ApproveWorkItemRequest {
            subject_digest: remote.digest.clone(),
            signature,
            ..Default::default()
        });
        ("approve", body)
    } else {
        let body = to_wire_json(&RejectWorkItemRequest {
            signature,
            ..Default::default()
        });
        ("reject", body)
    };
    let body = body.map_err(|e| e.to_string())?;
    let path = format!("/v1/items/{}/{verb}", remote.item);
    match call(state, "POST", &path, None, Some(body)).await {
        Ok(_) => Ok(()),
        Err(e) => Err(explain(&e)),
    }
}

fn explain(failure: &Failure) -> String {
    match failure {
        Failure::Later(_) => {
            "Flow can't be reached. If the request stays in the list, answer it again.".into()
        }
        Failure::Status(401) => "You are signed out. Sign in to WorkFort and answer again.".into(),
        Failure::Status(403) => "You may not answer this request in Flow.".into(),
        Failure::Status(404 | 409 | 422) => {
            "Flow didn't take the answer: the request has changed or isn't open any more.".into()
        }
        Failure::Status(status) => format!("Flow didn't take the answer (error {status})."),
    }
}
