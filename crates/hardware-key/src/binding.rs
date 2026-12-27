// SPDX-License-Identifier: Apache-2.0
//! The authenticated request: what to do, for whom, and with which keys.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::certificate::CertificateRequest;
use crate::fido::{Approval, FidoKey};
use crate::piv::PivKey;
use crate::unlock::SecretUnlock;
use crate::{Error, Result};

/// The only thing web content can pass in. It is looked up, never interpreted.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RequestId(String);

impl RequestId {
    pub fn parse(id: &str) -> Result<Self> {
        let valid = (1..=64).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !valid {
            return Err(Error::Rejected("not a request ID"));
        }
        Ok(Self(id.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A request as its service states it. Only a [`BindingSource`] makes one.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub request_id: String,
    pub revision: u64,
    /// Unix seconds.
    pub issued_at: u64,
    pub expires_at: u64,
    /// The signed-in person the request is for.
    pub identity: String,
    /// What the operation acts on, such as a host or a service.
    pub target: String,
    pub operation: Operation,
}

/// One of the three capabilities, with the keys enrolled for it. The person
/// picks one of the keys in the native screen; the others are for recovery.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Approve {
        approval: Approval,
        keys: Vec<FidoKey>,
    },
    /// Each key belongs to an issuer of its own, so each has its own certificate.
    SignCertificate { choices: Vec<CertificateRequest> },
    Unlock {
        unlock: SecretUnlock,
        keys: Vec<PivKey>,
    },
}

impl Operation {
    pub fn key_labels(&self) -> Vec<&str> {
        match self {
            Self::Approve { keys, .. } => keys.iter().map(|k| k.label.as_str()).collect(),
            Self::SignCertificate { choices } => {
                choices.iter().map(|c| c.key.label.as_str()).collect()
            }
            Self::Unlock { keys, .. } => keys.iter().map(|k| k.label.as_str()).collect(),
        }
    }
}

impl Binding {
    /// Covers every field, so consent to it is consent to these exact bytes.
    pub fn digest(&self) -> Result<[u8; 32]> {
        let bytes = serde_json::to_vec(self).map_err(|_| Error::Rejected("unreadable request"))?;
        Ok(Sha256::digest(&bytes).into())
    }

    pub(crate) fn check(&self, id: &RequestId, now: u64) -> Result<()> {
        if self.request_id != id.as_str() {
            return Err(Error::Stale("another request was returned"));
        }
        if self.issued_at > now.saturating_add(MAX_CLOCK_SKEW) || self.issued_at >= self.expires_at
        {
            return Err(Error::Stale("its dates aren't valid"));
        }
        if now >= self.expires_at {
            return Err(Error::Stale("it has expired"));
        }
        if self.identity.trim().is_empty() || self.target.trim().is_empty() {
            return Err(Error::Rejected("it doesn't say who and what it is for"));
        }
        Ok(())
    }
}

/// How far the clocks of the service and this device may differ, in seconds.
pub const MAX_CLOCK_SKEW: u64 = 60;

/// What goes back to the service. Nothing in here is secret: `sealed` can be
/// opened only by the pinned recipient.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Outcome {
    Approved {
        credential_id: Vec<u8>,
        client_data_hash: [u8; 32],
        authenticator_data: Vec<u8>,
        signature: Vec<u8>,
    },
    Certificate {
        der: Vec<u8>,
    },
    Sealed {
        recipient: String,
        sealed: Vec<u8>,
    },
}

/// What the service knows about a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoteOutcome {
    /// It has the result.
    Completed,
    /// It has no result, and says that none will be accepted for this ID.
    Closed,
    /// It has no result (yet).
    Pending,
}

/// The authenticated connection to the service that owns the request. It uses
/// the native session; web content has no part in it.
pub trait BindingSource {
    fn fetch(&self, id: &RequestId) -> Result<Binding>;
    fn status(&self, id: &RequestId) -> Result<RemoteOutcome>;
    /// Hands over the result for this revision, at most once.
    fn deliver(&self, id: &RequestId, revision: u64, outcome: &Outcome) -> Result<()>;
}
