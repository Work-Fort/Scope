//! OpenAI's side of a ChatGPT sign-in: a public OAuth client with PKCE.
//! <https://developers.openai.com/siwc/token-sharing-open-source/sign-in>

use std::time::Duration;

use jiff::Timestamp;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use scope_core::infra::oidc::PkceChallenge;
use serde::Deserialize;
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use super::hive::{KnownAccount, SignInRequest};

/// Client ID of a first sign-in. OpenAI issues the real one in the callback.
const DYNAMIC_CLIENT: &str = "dynamic_agent_client";
const AGENT_NAME: &str = "WorkFort";
const RESOURCE: &str = "https://api.openai.com/v1";
const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";

/// Largest answer read from OpenAI.
pub const MAX_RESPONSE: usize = 64 * 1024;

const UNREACHABLE: &str =
    "The app can't reach OpenAI. Check your internet connection, then try again.";
const UNEXPECTED: &str = "OpenAI's answer wasn't what the app expected. Try again.";
const UNVERIFIED: &str = "The app couldn't verify that this sign-in comes from OpenAI. Try again.";

pub struct OpenAi {
    client: reqwest::Client,
    authorize: Url,
    token: Url,
    jwks: Url,
    issuer: String,
}

/// The token endpoint's answer. Wiped from memory when dropped; deliberately
/// without `Debug`.
#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct Tokens {
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub id_token: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    expires_in: u32,
    #[serde(default)]
    #[zeroize(skip)]
    earliest_refresh_at: Option<serde_json::Value>,
    #[serde(skip, default = "Timestamp::now")]
    #[zeroize(skip)]
    received_at: Timestamp,
}

impl Tokens {
    /// Everything the receiver needs is there, including the plan permission.
    pub fn check_complete(&self) -> Result<(), String> {
        if !self.scope.split_whitespace().any(|s| s == PLAN_SCOPE) {
            return Err("Permission to use the ChatGPT plan wasn't given.".into());
        }
        if self.access_token.is_empty() || self.refresh_token.is_empty() || self.expires_in == 0 {
            return Err(UNEXPECTED.into());
        }
        Ok(())
    }

    pub fn expires_at(&self) -> Result<Timestamp, String> {
        // Whole seconds are enough, and shorter to read.
        Timestamp::from_second(self.received_at.as_second() + i64::from(self.expires_in))
            .map_err(|_| UNEXPECTED.into())
    }

    /// OpenAI doesn't document the format, so both Unix seconds and RFC 3339
    /// are read. The field is optional: anything else counts as missing.
    pub fn earliest_refresh_at(&self) -> Option<Timestamp> {
        match self.earliest_refresh_at.as_ref()? {
            serde_json::Value::Number(n) => Timestamp::from_second(n.as_i64()?).ok(),
            serde_json::Value::String(s) => s.parse().ok(),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
struct IdClaims {
    sub: String,
    nonce: Option<String>,
}

#[derive(Deserialize)]
struct KeySet {
    keys: Vec<Key>,
}

/// One published key; other kinds than RSA lack `n` and `e`.
#[derive(Deserialize)]
struct Key {
    kid: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

impl OpenAi {
    /// OpenAI's fixed addresses, over HTTPS with the system's certificates.
    pub fn official() -> Result<Self, String> {
        let client = client_builder().https_only(true).build().map_err(|e| {
            log::warn!("provider sign-in: no HTTPS client: {e}");
            "The app couldn't set up a secure connection to OpenAI."
        })?;
        Ok(Self::at(client, "https://auth.openai.com"))
    }

    fn at(client: reqwest::Client, issuer: &str) -> Self {
        let url = |path| Url::parse(&format!("{issuer}{path}")).expect("fixed address");
        Self {
            client,
            authorize: url("/api/accounts/authorize"),
            token: url("/api/accounts/oauth/token"),
            jwks: url("/.well-known/jwks.json"),
            issuer: issuer.to_string(),
        }
    }

    /// A stand-in server on a loopback address.
    #[cfg(test)]
    pub fn stand_in(base: &str) -> Self {
        Self::at(client_builder().build().unwrap(), base)
    }

    pub fn authorize_url(
        &self,
        request: &SignInRequest,
        redirect_uri: &str,
        pkce: &PkceChallenge,
    ) -> Url {
        let mut url = self.authorize.clone();
        let mut query = url.query_pairs_mut();
        match &request.known {
            Some(known) => query.append_pair("client_id", &known.client_id),
            None => query
                .append_pair("client_id", DYNAMIC_CLIENT)
                .append_pair("agent_name_hint", AGENT_NAME),
        };
        query
            .append_pair("ext_agent_host_id", &request.host_id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", SCOPES)
            .append_pair("resource", RESOURCE)
            .append_pair("state", &pkce.state)
            .append_pair("nonce", &pkce.nonce)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &pkce.challenge);
        drop(query);
        url
    }

    /// Returns the code and the client ID to exchange it with. The listener has
    /// already checked `state`.
    pub fn read_callback(
        &self,
        callback: &Url,
        known: Option<&KnownAccount>,
    ) -> Result<(String, String), String> {
        let param = |name: &str| {
            callback
                .query_pairs()
                .find(|(k, v)| k == name && !v.is_empty())
                .map(|(_, v)| v.into_owned())
        };
        // RFC 9207: an answer that names its sender must name the right one.
        if param("iss").is_some_and(|iss| iss != self.issuer) {
            return Err(UNVERIFIED.into());
        }
        if let Some(error) = param("error") {
            return Err(if error == "access_denied" {
                "The sign-in was declined in ChatGPT.".into()
            } else {
                refused(&error)
            });
        }
        let client_id =
            match (known, param("client_id")) {
                (Some(known), None) => known.client_id.clone(),
                (Some(known), Some(id)) if id == known.client_id => id,
                (Some(_), Some(_)) => return Err(
                    "ChatGPT answered for a different registration than this account's. Try again."
                        .into(),
                ),
                (None, Some(id)) if id != DYNAMIC_CLIENT => id,
                (None, _) => {
                    return Err("ChatGPT didn't finish registering WorkFort. Try again.".into())
                }
            };
        let code = param("code").ok_or(UNEXPECTED)?;
        Ok((code, client_id))
    }

    pub async fn exchange(
        &self,
        code: &str,
        client_id: &str,
        redirect_uri: &str,
        verifier: &str,
    ) -> Result<Tokens, String> {
        let resp = self
            .client
            .post(self.token.clone())
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", client_id),
                ("code", code),
                ("code_verifier", verifier),
                ("redirect_uri", redirect_uri),
                ("resource", RESOURCE),
            ])
            .send()
            .await
            .map_err(unreachable)?;
        let status = resp.status();
        let body = read_body(resp).await?;
        if !status.is_success() {
            #[derive(Deserialize)]
            struct OAuthError {
                error: String,
            }
            // Only the code: the rest of the answer is not for display or logs.
            return Err(match serde_json::from_slice::<OAuthError>(&body) {
                Ok(e) => refused(&e.error),
                Err(_) => refused(status.as_str()),
            });
        }
        // The parser's message could quote the answer, so it isn't passed on.
        serde_json::from_slice(&body).map_err(|_| UNEXPECTED.into())
    }

    /// Checks signature, issuer, audience, expiry and nonce. Returns the subject.
    pub async fn check_id_token(
        &self,
        id_token: &str,
        client_id: &str,
        nonce: &str,
    ) -> Result<String, String> {
        let kid = jsonwebtoken::decode_header(id_token)
            .ok()
            .and_then(|h| h.kid)
            .ok_or(UNVERIFIED)?;
        let resp = self
            .client
            .get(self.jwks.clone())
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(unreachable)?;
        let set: KeySet =
            serde_json::from_slice(&read_body(resp).await?).map_err(|_| UNEXPECTED)?;
        let key = set
            .keys
            .iter()
            .filter(|k| k.kid.as_deref() == Some(&kid))
            .find_map(|k| DecodingKey::from_rsa_components(k.n.as_deref()?, k.e.as_deref()?).ok())
            .ok_or(UNVERIFIED)?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        validation.set_issuer(&[&self.issuer]);
        validation.set_audience(&[client_id]);
        let claims = jsonwebtoken::decode::<IdClaims>(id_token, &key, &validation)
            .map_err(|e| {
                // Not the error itself: some kinds carry parts of the token.
                log::warn!("provider sign-in: ID token refused");
                drop(e);
                UNVERIFIED
            })?
            .claims;
        if claims.nonce.as_deref() != Some(nonce) || claims.sub.is_empty() {
            return Err(UNVERIFIED.into());
        }
        Ok(claims.sub)
    }
}

/// No redirects: a code or verifier must not travel to another address.
fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
}

fn unreachable(e: reqwest::Error) -> String {
    log::warn!(
        "provider sign-in: OpenAI request failed: {}",
        e.without_url()
    );
    UNREACHABLE.into()
}

/// Shows an error code from OpenAI, if it looks like one.
fn refused(code: &str) -> String {
    let is_code = (1..=64).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if is_code {
        format!("OpenAI refused the sign-in ({code}). Try again.")
    } else {
        "OpenAI refused the sign-in. Try again.".into()
    }
}

/// Reads a limited answer into memory that is wiped afterwards. It never grows,
/// so no unwiped copy is left behind.
async fn read_body(mut resp: reqwest::Response) -> Result<Zeroizing<Vec<u8>>, String> {
    let mut body = Zeroizing::new(Vec::with_capacity(MAX_RESPONSE));
    while let Some(chunk) = resp.chunk().await.map_err(unreachable)? {
        if body.len() + chunk.len() > MAX_RESPONSE {
            return Err(UNEXPECTED.into());
        }
        body.extend_from_slice(&chunk);
        // Wipe the network buffer too when nothing else holds it.
        if let Ok(mut chunk) = chunk.try_into_mut() {
            chunk.as_mut().zeroize();
        }
    }
    Ok(body)
}
