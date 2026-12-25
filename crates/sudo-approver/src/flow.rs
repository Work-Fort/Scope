// SPDX-License-Identifier: Apache-2.0
//! This machine's requests in Flow: a small client for the few calls that
//! filing and following them takes. It only connects out.

use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::Duration;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use ureq::http::{Method, Request};
use ureq::tls::{Certificate, ClientCert, PemItem, PrivateKey, RootCerts, TlsConfig};
use workfort_proto::pbjson_types::{value::Kind, Struct, Value};
use workfort_proto::workfort::flow::v1::{
    CreateWorkItemRequest, TransitionWorkItemRequest, UpdateWorkItemRequest, WorkItem,
    WorkItemApproval, WorkItemAttachment,
};

use crate::config::RemoteConfig;
use crate::files::only_changeable_by;
use crate::protocol::{from_wire_json, to_wire_json};
use crate::remote::Answer;
use crate::sync::REFUSAL_FIELD;

/// For one call, uploads of the largest request included.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// The event stream is opened again after this long, so that one that died
/// without a sign isn't waited for. The requests are read again each time.
const STREAM_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// The most that is read of one answer.
const MAX_ANSWER: u64 = 32 * 1024 * 1024;

/// The steps of the workflow that aren't the end of it, in the order in which an
/// item moves through them.
pub const OPEN_STEPS: [&str; 4] = ["draft", "waiting", "approved", "refused"];

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// Flow can't be reached or doesn't work: nothing else will either.
    Unavailable(String),
    /// Flow refused this one call.
    Refused(u16, String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Unavailable(e) => write!(f, "Flow can't be reached: {e}"),
            // Found here, not an answer of Flow.
            Error::Refused(0, e) => write!(f, "{e}"),
            Error::Refused(status, e) => write!(f, "Flow refused a call ({status}): {e}"),
        }
    }
}

/// An item of this machine's instance. Its fields are hints to find it again;
/// nothing is approved or run because of them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Item {
    pub id: String,
    /// The step's name in the workflow, or its ID for an unknown one.
    pub step: String,
    pub machine_id: String,
    pub request_id: String,
    pub request_sha256: String,
    /// Why the last answer didn't count, as noted in Flow.
    pub last_refusal: String,
}

/// What a new item says. Approvers decide on the attached request only.
#[derive(Debug, Clone)]
pub struct NewItem {
    pub title: String,
    pub description: String,
    pub fields: Vec<(&'static str, String)>,
}

/// The calls to Flow. A trait so that tests can put a made-up Flow here.
pub trait Flow {
    /// Every item that hasn't ended.
    fn open_items(&self) -> Result<Vec<Item>, Error>;
    /// One item. `None` if it is gone.
    fn item(&self, id: &str) -> Result<Option<Item>, Error>;
    fn create(&self, item: &NewItem) -> Result<String, Error>;
    /// Name and size of each attachment.
    fn attachments(&self, item: &str) -> Result<Vec<(String, u64)>, Error>;
    fn attach(&self, item: &str, name: &str, bytes: &[u8]) -> Result<(), Error>;
    fn set_field(&self, item: &str, name: &str, value: &str) -> Result<(), Error>;
    /// Moves the item along the transition with this key.
    fn transition(&self, item: &str, key: &str, reason: &str) -> Result<(), Error>;
    /// The newest answer at the gate.
    fn last_answer(&self, item: &str) -> Result<Option<Answer>, Error>;
}

pub struct Client {
    config: RemoteConfig,
    token: Option<String>,
    calls: ureq::Agent,
    stream: ureq::Agent,
}

fn text(value: &str) -> Value {
    Value {
        kind: Some(Kind::StringValue(value.to_owned())),
    }
}

fn field(fields: &Option<Struct>, name: &str) -> String {
    match fields.as_ref().and_then(|f| f.fields.get(name)) {
        Some(Value {
            kind: Some(Kind::StringValue(s)),
        }) => s.clone(),
        _ => String::new(),
    }
}

/// Reads a file that only root may change and, if it is a `secret`, read.
fn read_file(path: &Path, secret: bool, trusted_uid: u32) -> Result<Vec<u8>, String> {
    let at = |e: std::io::Error| format!("{}: {e}", path.display());
    let real = path.canonicalize().map_err(at)?;
    only_changeable_by(&real, trusted_uid)?;
    if secret && real.metadata().map_err(at)?.mode() & 0o077 != 0 {
        return Err(format!("{} can be read by others", path.display()));
    }
    std::fs::read(&real).map_err(at)
}

fn certificates(pem: &[u8], path: &Path) -> Result<Vec<Certificate<'static>>, String> {
    let mut found = Vec::new();
    for item in ureq::tls::parse_pem(pem) {
        if let PemItem::Certificate(c) = item.map_err(|e| format!("{}: {e}", path.display()))? {
            found.push(c);
        }
    }
    if found.is_empty() {
        return Err(format!("{} holds no certificate", path.display()));
    }
    Ok(found)
}

/// Lists come as a bare array, or in a wrapper with one list of that name.
fn list<T: DeserializeOwned>(json: &str, name: &str) -> Result<Vec<T>, Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Answer<T> {
        Bare(Vec<T>),
        Wrapped(std::collections::HashMap<String, serde_json::Value>),
    }
    let bad = |e: serde_json::Error| Error::Unavailable(format!("unreadable answer: {e}"));
    match serde_json::from_str(json).map_err(bad)? {
        Answer::Bare(all) => Ok(all),
        Answer::Wrapped(mut all) => match all.remove(name) {
            Some(list) => serde_json::from_value(list).map_err(bad),
            None => Ok(Vec::new()),
        },
    }
}

impl Client {
    /// Reads the token and the certificates again, because they get renewed.
    pub fn new(config: &RemoteConfig, trusted_uid: u32) -> Result<Self, String> {
        let read = |path: &Path, secret| read_file(path, secret, trusted_uid);
        let token = match &config.token_file {
            Some(path) => {
                let token = String::from_utf8(read(path, true)?).unwrap_or_default();
                let token = token.trim().to_owned();
                if token.is_empty() || !token.chars().all(|c| c.is_ascii_graphic()) {
                    return Err(format!("{} holds no token", path.display()));
                }
                Some(token)
            }
            None => None,
        };
        let roots = match &config.ca_file {
            Some(path) => RootCerts::new_with_certs(&certificates(&read(path, false)?, path)?),
            None => RootCerts::PlatformVerifier,
        };
        let client_cert = match (&config.client_cert_file, &config.client_key_file) {
            (Some(cert), Some(key)) => {
                let chain = certificates(&read(cert, false)?, cert)?;
                let key = PrivateKey::from_pem(&read(key, true)?)
                    .map_err(|e| format!("{}: {e}", key.display()))?;
                Some(ClientCert::new_with_certs(&chain, key))
            }
            _ => None,
        };
        let tls = TlsConfig::builder()
            .root_certs(roots)
            .client_cert(client_cert)
            .build();
        let agent = |timeout| {
            ureq::Agent::config_builder()
                .tls_config(tls.clone())
                // The credentials go to Flow only.
                .max_redirects(0)
                .http_status_as_error(false)
                .user_agent("workfort-sudo-approver")
                .timeout_connect(Some(CONNECT_TIMEOUT))
                .timeout_global(Some(timeout))
                .build()
                .new_agent()
        };
        Ok(Self {
            config: config.clone(),
            token,
            calls: agent(CALL_TIMEOUT),
            stream: agent(STREAM_TIMEOUT),
        })
    }

    fn request(&self, method: Method, path: &str) -> ureq::http::request::Builder {
        let base = self.config.flow_url.trim_end_matches('/');
        let request = Request::builder()
            .method(method)
            .uri(format!("{base}{path}"));
        match &self.token {
            Some(token) => request.header("Authorization", format!("Bearer {token}")),
            None => request,
        }
    }

    /// Makes one call and returns the body of its answer.
    fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<(&str, &[u8])>,
    ) -> Result<String, Error> {
        let unavailable = |e: &dyn std::fmt::Display| Error::Unavailable(e.to_string());
        let request = self.request(method, path);
        let answer = match body {
            Some((kind, bytes)) => request
                .header("Content-Type", kind)
                .body(bytes)
                .map_err(|e| unavailable(&e))
                .and_then(|r| self.calls.run(r).map_err(|e| unavailable(&e))),
            None => request
                .body(())
                .map_err(|e| unavailable(&e))
                .and_then(|r| self.calls.run(r).map_err(|e| unavailable(&e))),
        };
        let mut answer = answer?;
        let status = answer.status().as_u16();
        let text = answer
            .body_mut()
            .with_config()
            .limit(MAX_ANSWER)
            .read_to_string()
            .map_err(|e| unavailable(&e))?;
        match status {
            200..=299 => Ok(text),
            // Signed out, too many calls, or not Flow at all: true for any call.
            300..=399 | 401 | 429 | 500.. => Err(Error::Unavailable(problem(status, &text))),
            _ => Err(Error::Refused(status, problem(status, &text))),
        }
    }

    /// One JSON body.
    fn json<T: Serialize>(body: &T) -> Result<String, Error> {
        to_wire_json(body).map_err(|e| Error::Unavailable(e.to_string()))
    }

    fn read_item(&self, item: WorkItem) -> Item {
        let step = OPEN_STEPS
            .iter()
            .find(|s| self.config.step_id(s) == item.current_step_id)
            .map_or(item.current_step_id, |s| (*s).to_owned());
        Item {
            id: item.id,
            step,
            machine_id: field(&item.fields, "machine_id"),
            request_id: field(&item.fields, "request_id"),
            request_sha256: field(&item.fields, "request_sha256"),
            last_refusal: field(&item.fields, REFUSAL_FIELD),
        }
    }

    /// Follows the instance's events until the connection ends, and calls
    /// `changed` once it is open and for each event. What they say doesn't
    /// matter: the items are read again.
    pub fn follow(&self, mut changed: impl FnMut()) -> Result<(), String> {
        let path = format!("/v1/instances/{}/events", self.config.flow_instance);
        let request = self
            .request(Method::GET, &path)
            .header("Accept", "text/event-stream")
            .body(())
            .map_err(|e| e.to_string())?;
        let mut answer = self.stream.run(request).map_err(|e| e.to_string())?;
        let status = answer.status().as_u16();
        if status != 200 {
            let body = answer.body_mut().with_config().limit(64 * 1024);
            return Err(problem(status, &body.read_to_string().unwrap_or_default()));
        }
        let mut lines = BufReader::new(answer.into_body().into_reader());
        loop {
            let mut line = Vec::new();
            let read = (&mut lines).take(64 * 1024).read_until(b'\n', &mut line);
            match read {
                Ok(0) => return Ok(()),
                Ok(_) if line.starts_with(b"data:") || line.starts_with(b": connected") => {
                    changed()
                }
                Ok(_) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

/// Flow's explanation of an error, short and on one line.
fn problem(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            ["detail", "error", "title"]
                .iter()
                .find_map(|k| v[*k].as_str().map(str::to_owned))
        })
        .unwrap_or_default();
    let clean: String = detail
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect();
    format!("HTTP {status} {clean}").trim_end().to_owned()
}

impl Flow for Client {
    fn open_items(&self) -> Result<Vec<Item>, Error> {
        let mut found: Vec<Item> = Vec::new();
        // In this order, an item that an approver moves meanwhile is seen twice
        // rather than not at all; the later step is the newer one.
        for step in OPEN_STEPS {
            let path = format!(
                "/v1/instances/{}/items?horizon=all&step_id={}",
                self.config.flow_instance,
                self.config.step_id(step)
            );
            let json = self.call(Method::GET, &path, None)?;
            for item in list::<WorkItem>(&json, "items")? {
                let item = self.read_item(item);
                found.retain(|i| i.id != item.id);
                found.push(item);
            }
        }
        Ok(found)
    }

    fn item(&self, id: &str) -> Result<Option<Item>, Error> {
        match self.call(Method::GET, &format!("/v1/items/{id}"), None) {
            Ok(json) => from_wire_json::<WorkItem>(&json)
                .map(|item| Some(self.read_item(item)))
                .map_err(|e| Error::Unavailable(format!("unreadable answer: {e}"))),
            Err(Error::Refused(404, _)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn create(&self, item: &NewItem) -> Result<String, Error> {
        let fields = item.fields.iter();
        let body = Self::json(&CreateWorkItemRequest {
            title: item.title.clone(),
            description: item.description.clone(),
            fields: Some(Struct {
                fields: fields.map(|(k, v)| ((*k).to_owned(), text(v))).collect(),
            }),
            ..Default::default()
        })?;
        let path = format!("/v1/instances/{}/items", self.config.flow_instance);
        let json = Some(("application/json", body.as_bytes()));
        let answer = self.call(Method::POST, &path, json)?;
        from_wire_json::<WorkItem>(&answer)
            .ok()
            .map(|item| item.id)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| Error::Unavailable("unreadable answer to a new item".into()))
    }

    fn attachments(&self, item: &str) -> Result<Vec<(String, u64)>, Error> {
        let path = format!("/v1/items/{item}/attachments");
        let json = self.call(Method::GET, &path, None)?;
        let all = list::<WorkItemAttachment>(&json, "attachments")?.into_iter();
        Ok(all
            .map(|a| (a.filename, a.size_bytes.max(0) as u64))
            .collect())
    }

    fn attach(&self, item: &str, name: &str, bytes: &[u8]) -> Result<(), Error> {
        let path = format!("/v1/items/{item}/attachments?filename={name}");
        // Not as JSON: Flow would read that as an order to copy a file.
        let body = Some(("application/octet-stream", bytes));
        self.call(Method::POST, &path, body).map(drop)
    }

    fn set_field(&self, item: &str, name: &str, value: &str) -> Result<(), Error> {
        let body = Self::json(&UpdateWorkItemRequest {
            fields_patch: Some(Struct {
                fields: [(name.to_owned(), text(value))].into(),
            }),
            ..Default::default()
        })?;
        let path = format!("/v1/items/{item}");
        let json = Some(("application/json", body.as_bytes()));
        self.call(Method::PATCH, &path, json).map(drop)
    }

    fn transition(&self, item: &str, key: &str, reason: &str) -> Result<(), Error> {
        let body = Self::json(&TransitionWorkItemRequest {
            transition_id: key.to_owned(),
            reason: reason.to_owned(),
            ..Default::default()
        })?;
        let path = format!("/v1/items/{item}/transition");
        let json = Some(("application/json", body.as_bytes()));
        self.call(Method::POST, &path, json).map(drop)
    }

    fn last_answer(&self, item: &str) -> Result<Option<Answer>, Error> {
        let path = format!("/v1/items/{item}/approvals");
        let json = self.call(Method::GET, &path, None)?;
        // Oldest first.
        let last = list::<WorkItemApproval>(&json, "approvals")?.pop();
        Ok(last.map(|a| Answer {
            id: a.id,
            decision: a.decision,
            signature: a.signature,
        }))
    }
}
