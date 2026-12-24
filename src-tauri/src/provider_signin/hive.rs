//! Hive's side of a provider sign-in: the open request and the delivery. Both
//! calls go through the app's normal proxy, with the user's own Hive access.

use std::str::FromStr;

use jiff::Timestamp;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use scope_core::infra::wire::{self, hivev1};

use super::EXPIRED;
use crate::proxy::{proxy_with_refresh, AppState, ProxiedResponse};

/// Hive's limit for an encrypted sign-in.
const MAX_SEALED: usize = 64 * 1024;

const UNREACHABLE: &str =
    "WorkFort can't reach Hive. Check that it's running and that you're connected, then try again.";
const BAD_REQUEST: &str =
    "Hive's request for this sign-in is incomplete. Update Hive and the WorkFort app, then try again.";

/// Everything but the unreserved characters of a URL.
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// The agreed key type, `age1…`. The age crate deprecates it in favor of
/// quantum-safe keys, which the receiver doesn't offer (yet).
#[allow(deprecated)]
pub type PublicKey = age::x25519::Recipient;

/// The receiver's request. Nothing in it is secret.
pub struct SignInRequest {
    pub request_id: String,
    pub account_id: String,
    pub public_key: PublicKey,
    pub host_id: String,
    pub expires_at: Timestamp,
    /// Set when the account signs in again.
    pub known: Option<KnownAccount>,
}

/// The ChatGPT account of an earlier sign-in.
pub struct KnownAccount {
    pub client_id: String,
    pub subject: String,
}

impl SignInRequest {
    pub fn check_not_expired(&self) -> Result<(), String> {
        if super::now() < self.expires_at {
            Ok(())
        } else {
            Err(EXPIRED.into())
        }
    }
}

pub struct Hive<'a> {
    state: &'a AppState,
    account: String,
    path: String,
}

impl<'a> Hive<'a> {
    /// `fort` is the path segment from the page's address, already URL-encoded.
    pub fn new(state: &'a AppState, fort: &str, account: &str) -> Result<Self, String> {
        let is_dots = |s: &str| s == "." || s == "..";
        if fort.is_empty()
            || fort.contains(['/', '\\', '?', '#'])
            || is_dots(&fort.to_ascii_lowercase().replace("%2e", "."))
        {
            return Err("Open this account in WorkFort again, then retry.".into());
        }
        if account.is_empty() || is_dots(account) {
            return Err("Hive didn't say which account to sign in.".into());
        }
        Ok(Self {
            state,
            account: account.to_string(),
            path: format!(
                "/forts/{fort}/api/hive/v1/catalog/accounts/{}/sign-in",
                utf8_percent_encode(account, SEGMENT)
            ),
        })
    }

    /// Reads the open request, so that every problem shows before the browser
    /// opens.
    pub async fn open_request(&self) -> Result<SignInRequest, String> {
        let resp = self.call("GET", &self.path, None).await?;
        if resp.status != 200 {
            return Err(self.refusal(resp.status));
        }
        let state: hivev1::SignInStatus = serde_json::from_slice(&resp.body)
            .map_err(wire::WireError::from)
            .and_then(wire::decode)
            .map_err(|e| {
                log::warn!("provider sign-in: unreadable answer from Hive: {e}");
                BAD_REQUEST
            })?;
        if state.state == "waiting_for_receiver" {
            return Err(
                "A sign-in for this account is already waiting to be picked up. Give it a \
                 moment. If nothing happens, try again in 10 minutes."
                    .into(),
            );
        }
        let Some(raw) = state.request else {
            return Err(
                "Nothing is waiting for a sign-in for this account. Check that its sign-in \
                 keeper is running, then try again."
                    .into(),
            );
        };
        self.check(raw)
    }

    fn check(&self, raw: hivev1::SignInRequest) -> Result<SignInRequest, String> {
        // Left out on the wire, so the request is incomplete.
        if raw.version == 0 {
            return Err(BAD_REQUEST.into());
        }
        if raw.version != 1 {
            return Err(
                "This sign-in needs a newer WorkFort app. Update it, then try again.".into(),
            );
        }
        let set = |s: String| Some(s).filter(|s| !s.is_empty());
        let known = match (set(raw.client_id), set(raw.subject)) {
            (None, None) => None,
            (Some(client_id), Some(subject)) => Some(KnownAccount { client_id, subject }),
            _ => return Err(BAD_REQUEST.into()),
        };
        if raw.account_id != self.account || raw.request_id.is_empty() || raw.host_id.is_empty() {
            return Err(BAD_REQUEST.into());
        }
        let expires_at = raw
            .expires_at
            .and_then(|t| Timestamp::new(t.seconds, t.nanos).ok())
            .ok_or(BAD_REQUEST)?;
        let request = SignInRequest {
            public_key: PublicKey::from_str(&raw.public_key).map_err(|_| BAD_REQUEST)?,
            request_id: raw.request_id,
            account_id: raw.account_id,
            host_id: raw.host_id,
            expires_at,
            known,
        };
        request.check_not_expired()?;
        Ok(request)
    }

    pub async fn deliver(&self, request_id: &str, sealed: &str) -> Result<(), String> {
        if sealed.len() > MAX_SEALED {
            return Err("The sign-in is too large for Hive, so it wasn't sent.".into());
        }
        let body = wire::to_wire_json(&hivev1::SealedSignIn {
            request_id: request_id.into(),
            sealed: sealed.into(),
        })
        .map_err(|e| e.to_string())?;
        let path = format!("{}/sealed", self.path);
        let resp = self.call("POST", &path, Some(body.into_bytes())).await?;
        match resp.status {
            202 => Ok(()),
            409 => Err(
                "Hive no longer accepts this sign-in: its request was replaced or has expired, \
                 or another sign-in is already waiting to be picked up. Try again."
                    .into(),
            ),
            status => Err(self.refusal(status)),
        }
    }

    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> Result<ProxiedResponse, String> {
        let headers = [("Content-Type".to_string(), "application/json".to_string())];
        let headers = if body.is_some() { &headers[..] } else { &[] };
        proxy_with_refresh(self.state, method, path, None, body, headers)
            .await
            .map_err(|e| {
                log::warn!("provider sign-in: Hive is unreachable: {e}");
                UNREACHABLE.to_string()
            })
    }

    fn refusal(&self, status: u16) -> String {
        match status {
            401 => "Your WorkFort sign-in has ended. Sign in to WorkFort, then try again.".into(),
            403 => "You don't have permission to manage this account in Hive.".into(),
            404 => format!(
                "Hive has no sign-in for an account named “{}”. Check the account, or update Hive.",
                self.account
            ),
            502..=504 => UNREACHABLE.into(),
            _ => format!("Hive couldn't handle the sign-in (error {status}). Try again later."),
        }
    }
}
