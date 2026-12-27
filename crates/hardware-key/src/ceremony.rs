// SPDX-License-Identifier: Apache-2.0
//! One request from start to end: fetch, check, show, ask the key, deliver.
//!
//! - What is shown comes from the checked request, and consent is bound to the
//!   digest of exactly that. It is fetched again before the key is asked.
//!   Each request needs a consent and a PIN of its own, also while a key with a
//!   cached touch would answer without being touched.
//! - The journal is written before the key is asked. If the result is then
//!   lost, the request is never repeated: only its authenticated status counts.
//! - Nothing is retried, and no capability falls back to another one.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::certificate::{self, Checked, Profile};
use crate::fido;
use crate::journal::{Entry, Journal};
use crate::piv::{self, Algorithm, Pin, TouchRule};
use crate::transport::{Cancel, Device};
use crate::unlock::{self, DocumentFormat, UnlockProfile};
use crate::{Binding, BindingSource, Error, Operation, Outcome, RemoteOutcome, RequestId, Result};

const MAX_STATUSES: usize = 256;

pub trait Clock {
    /// Unix seconds.
    fn now(&self) -> u64;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> u64 {
        // A clock before 1970 makes every request too new to accept.
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs())
    }
}

/// What the app trusts on its own, whatever a request says.
#[derive(Default)]
pub struct Pinned {
    pub profiles: Vec<Profile>,
    pub unlock_profiles: Vec<UnlockProfile>,
    pub recipients: Vec<String>,
    pub formats: Vec<Box<dyn DocumentFormat>>,
}

/// All that web content may learn about a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// This app knows nothing about it.
    None,
    /// Shown to the person.
    Open,
    /// The key is being asked.
    Working,
    Completed,
    /// An [`Error::code`].
    Failed(&'static str),
}

impl Status {
    pub fn code(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Open => "open",
            Self::Working => "working",
            Self::Completed => "completed",
            Self::Failed(code) => code,
        }
    }
}

/// What the native screen shows: all of it, as plain text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Review {
    pub title: &'static str,
    pub lines: Vec<(String, String)>,
    /// Labels of the enrolled keys, and which of them this review is for.
    pub keys: Vec<String>,
    pub key: usize,
    pub expires_at: u64,
}

/// A checked request, for one of its keys.
pub struct Prepared {
    id: RequestId,
    binding: Binding,
    digest: [u8; 32],
    key: usize,
    certificate: Option<Checked>,
    review: Review,
}

impl Prepared {
    pub fn review(&self) -> &Review {
        &self.review
    }

    /// Only for the native screen, once the person has agreed to the review.
    pub fn consent(&self) -> Consent {
        Consent {
            digest: self.digest,
            key: self.key,
        }
    }

    /// Whether the key is used through FIDO2 rather than PIV.
    pub fn uses_fido(&self) -> bool {
        matches!(self.binding.operation, Operation::Approve { .. })
    }
}

/// The person agreed to exactly one review.
pub struct Consent {
    digest: [u8; 32],
    key: usize,
}

pub struct Ceremony {
    source: Box<dyn BindingSource + Send + Sync>,
    journal: Box<dyn Journal + Send + Sync>,
    clock: Box<dyn Clock + Send + Sync>,
    pinned: Pinned,
    statuses: Mutex<HashMap<RequestId, Status>>,
}

impl Ceremony {
    pub fn new(
        source: impl BindingSource + Send + Sync + 'static,
        journal: impl Journal + Send + Sync + 'static,
        clock: impl Clock + Send + Sync + 'static,
        pinned: Pinned,
    ) -> Self {
        Self {
            source: Box::new(source),
            journal: Box::new(journal),
            clock: Box::new(clock),
            pinned,
            statuses: Mutex::default(),
        }
    }

    /// For web content. Never fetches or starts anything.
    pub fn status(&self, id: &RequestId) -> Status {
        let statuses = self.statuses.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(status) = statuses.get(id) {
            return *status;
        }
        match self.journal.read(id) {
            Ok(Some(Entry::Done)) => Status::Completed,
            Ok(Some(Entry::Dispatched)) => Status::Failed(Error::OutcomeUnknown.code()),
            Ok(None) => Status::None,
            Err(e) => Status::Failed(e.code()),
        }
    }

    fn set(&self, id: &RequestId, status: Status) {
        let mut statuses = self.statuses.lock().unwrap_or_else(|e| e.into_inner());
        if statuses.len() >= MAX_STATUSES {
            statuses.retain(|_, s| *s == Status::Working);
        }
        statuses.insert(id.clone(), status);
    }

    /// Fetches the request and checks all that can be checked without the key.
    /// `key` is the person's choice among the enrolled keys.
    pub fn prepare(&self, id: &RequestId, key: usize) -> Result<Prepared> {
        let result = self.try_prepare(id, key);
        self.set(
            id,
            match &result {
                Ok(_) => Status::Open,
                Err(Error::AlreadyDone) => Status::Completed,
                Err(e) => Status::Failed(e.code()),
            },
        );
        result
    }

    fn try_prepare(&self, id: &RequestId, key: usize) -> Result<Prepared> {
        self.settle(id)?;
        let binding = self.source.fetch(id)?;
        let now = self.clock.now();
        binding.check(id, now)?;
        let digest = binding.digest()?;
        let labels = binding.operation.key_labels();
        if labels.is_empty() || key >= labels.len() {
            return Err(Error::Rejected("it names no such key"));
        }
        let keys = labels.iter().map(|l| (*l).to_owned()).collect();

        let mut checked = None;
        let (title, details) = match &binding.operation {
            Operation::Approve { approval, keys } => {
                if approval.action.trim().is_empty() || keys[key].credential_id.is_empty() {
                    return Err(Error::Rejected("it doesn't say what to approve"));
                }
                ("Approve", vec![("Action", approval.action.clone())])
            }
            Operation::SignCertificate { choices } => {
                let request = &choices[key];
                piv::check_key(&request.key, Algorithm::EccP384)?;
                let profile = self
                    .pinned
                    .profiles
                    .iter()
                    .find(|p| p.name == request.profile)
                    .ok_or(Error::Rejected("no pinned profile fits this certificate"))?;
                let certificate = certificate::check(request, profile, now)?;
                let lines = certificate.lines.clone();
                checked = Some(certificate);
                ("Sign a CA certificate", lines)
            }
            Operation::Unlock { unlock, keys } => {
                unlock::check(unlock, keys, &self.pinned.recipients)?;
                self.format(&unlock.format)?;
                piv::check_key(&keys[key], Algorithm::EccP256)?;
                unlock::check_wrapped(unlock, &keys[key])?;
                let mut lines = unlock::lines(unlock);
                if self.touch_rule(&keys[key]) == TouchRule::AlwaysOrCached {
                    lines.push(("Touch", "The key may answer without a touch".to_owned()));
                }
                ("Unlock a secret", lines)
            }
        };
        let mut lines = vec![
            ("For".to_owned(), visible(&binding.target)),
            ("Requested by".to_owned(), visible(&binding.identity)),
        ];
        lines.extend(details.iter().map(|(k, v)| ((*k).to_owned(), visible(v))));
        let review = Review {
            title,
            lines,
            keys,
            key,
            expires_at: binding.expires_at,
        };
        Ok(Prepared {
            id: id.clone(),
            digest,
            key,
            certificate: checked,
            review,
            binding,
        })
    }

    fn format(&self, name: &str) -> Result<&dyn DocumentFormat> {
        self.pinned
            .formats
            .iter()
            .find(|f| f.name() == name)
            .map(|f| f.as_ref())
            .ok_or(Error::Unsupported("the document's format"))
    }

    fn touch_rule(&self, key: &piv::PivKey) -> TouchRule {
        unlock::touch_rule(&self.pinned.unlock_profiles, key)
    }

    /// Settles what an earlier attempt left open, by the service's word only.
    fn settle(&self, id: &RequestId) -> Result<()> {
        match self.journal.read(id)? {
            None => Ok(()),
            Some(Entry::Done) => Err(Error::AlreadyDone),
            Some(Entry::Dispatched) => match self.source.status(id)? {
                RemoteOutcome::Completed => {
                    self.journal.done(id)?;
                    Err(Error::AlreadyDone)
                }
                RemoteOutcome::Closed => Err(Error::Stale("it was closed without a result")),
                RemoteOutcome::Pending => Err(Error::OutcomeUnknown),
            },
        }
    }

    /// The person closed the screen without agreeing.
    pub fn dismiss(&self, prepared: Prepared) {
        self.set(&prepared.id, Status::Failed(Error::Cancelled.code()));
    }

    /// Asks the key, once, and hands over the result. The PIN is empty only for
    /// [`Device::SystemFido`].
    pub fn execute(
        &self,
        prepared: Prepared,
        consent: Consent,
        device: Device<'_>,
        pin: Pin,
        cancel: &Cancel,
    ) -> Result<()> {
        self.set(&prepared.id, Status::Working);
        let result = self.try_execute(&prepared, consent, device, pin, cancel);
        self.set(
            &prepared.id,
            match &result {
                Ok(()) => Status::Completed,
                Err(e) => Status::Failed(e.code()),
            },
        );
        result
    }

    fn try_execute(
        &self,
        prepared: &Prepared,
        consent: Consent,
        device: Device<'_>,
        pin: Pin,
        cancel: &Cancel,
    ) -> Result<()> {
        let id = &prepared.id;
        if consent.digest != prepared.digest || consent.key != prepared.key {
            return Err(Error::Stale("the approval was for something else"));
        }
        if pin.bytes().is_empty() && !matches!(device, Device::SystemFido(_)) {
            return Err(Error::Rejected("no PIN was typed"));
        }
        cancel.check()?;
        self.settle(id)?;
        let current = self.source.fetch(id)?;
        if current.digest()? != prepared.digest {
            return Err(Error::Stale("it changed after it was shown"));
        }
        prepared.binding.check(id, self.clock.now())?;

        let mut dispatched = false;
        let result = self.ask_key(prepared, device, pin, cancel, || {
            cancel.check()?;
            prepared.binding.check(id, self.clock.now())?;
            self.journal.dispatch(id)?;
            dispatched = true;
            Ok(())
        });
        let outcome = match result {
            // Thrown away unused.
            Ok(_) if cancel.is_cancelled() => {
                self.journal.clear(id)?;
                return Err(Error::Cancelled);
            }
            Ok(outcome) => outcome,
            Err(e) if !dispatched => return Err(e),
            // The answer got lost: the key may have acted.
            Err(Error::Removed | Error::Device(0)) => return Err(Error::OutcomeUnknown),
            Err(e) => {
                self.journal.clear(id)?;
                return Err(e);
            }
        };
        // If this fails, the service may have the result all the same.
        self.source
            .deliver(id, prepared.binding.revision, &outcome)
            .map_err(|_| Error::OutcomeUnknown)?;
        self.journal.done(id)
    }

    fn ask_key(
        &self,
        prepared: &Prepared,
        device: Device<'_>,
        pin: Pin,
        cancel: &Cancel,
        dispatch: impl FnOnce() -> Result<()>,
    ) -> Result<Outcome> {
        match (&prepared.binding.operation, device) {
            (Operation::Approve { approval, keys }, Device::Fido(transport)) => {
                let key = &keys[prepared.key];
                let hash = fido::client_data_hash(&prepared.digest, approval);
                let assertion = fido::assert(transport, key, &hash, pin, cancel, dispatch)?;
                Ok(Outcome::Approved {
                    credential_id: key.credential_id.clone(),
                    client_data_hash: hash,
                    authenticator_data: assertion.authenticator_data,
                    signature: assertion.signature,
                })
            }
            (Operation::Approve { approval, keys }, Device::SystemFido(system)) => {
                let key = &keys[prepared.key];
                let digest = &prepared.digest;
                let assertion =
                    fido::assert_by_system(system, key, digest, approval, cancel, dispatch)?;
                Ok(Outcome::Approved {
                    credential_id: key.credential_id.clone(),
                    client_data_hash: fido::client_data_hash(digest, approval),
                    authenticator_data: assertion.authenticator_data,
                    signature: assertion.signature,
                })
            }
            (Operation::SignCertificate { choices }, Device::Piv(transport)) => {
                let checked = prepared
                    .certificate
                    .as_ref()
                    .ok_or(Error::Rejected("the certificate wasn't checked"))?;
                let key = &choices[prepared.key].key;
                let mut card = piv::unlock(
                    transport,
                    key,
                    Algorithm::EccP384,
                    TouchRule::Always,
                    pin,
                    cancel,
                )?;
                dispatch()?;
                let signature = card.sign_p384(&checked.digest())?;
                Ok(Outcome::Certificate {
                    der: checked.finish(&signature)?,
                })
            }
            (Operation::Unlock { unlock, keys }, Device::Piv(transport)) => {
                let key = &keys[prepared.key];
                let format = self.format(&unlock.format)?;
                let card = piv::unlock(
                    transport,
                    key,
                    Algorithm::EccP256,
                    self.touch_rule(key),
                    pin,
                    cancel,
                )?;
                Ok(Outcome::Sealed {
                    recipient: unlock.recipient.clone(),
                    sealed: unlock::run(unlock, format, card, key, dispatch)?,
                })
            }
            _ => Err(Error::Unsupported(
                "this operation over the key's interface",
            )),
        }
    }
}

/// Writes out characters that don't show or that reorder the text, so that the
/// review can't look like something else.
fn visible(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{feff}'
            | '\u{00ad}'
            | '\u{061c}'
            | '\u{180e}'
            | '\u{e0000}'..='\u{e007f}' => format!("⟨U+{:04X}⟩", c as u32),
            c if c.is_control() => format!("⟨U+{:04X}⟩", c as u32),
            c => c.to_string(),
        })
        .collect()
}
