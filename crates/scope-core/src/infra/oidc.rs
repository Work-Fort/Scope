use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use super::error_chain;

/// OIDC public-client configuration for authenticating a fort via PKCE.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OidcConfig {
    pub server_url: String,
    pub issuer_url: String,
    pub client_id: String,
    pub redirect_uri: String,
    #[serde(default = "default_scopes")]
    pub scopes: Vec<String>,
}

pub(crate) fn default_scopes() -> Vec<String> {
    vec![
        "openid".to_string(),
        "profile".to_string(),
        "email".to_string(),
        "groups".to_string(),
        "offline_access".to_string(),
    ]
}

/// Generated PKCE verifier, S256 challenge, state, and nonce.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PkceChallenge {
    pub verifier: String,
    pub challenge: String,
    pub state: String,
    pub nonce: String,
}

/// OIDC public-client configuration advertised by Pylon `GET /api/discovery`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FortDiscoveryOidc {
    pub issuer_url: String,
    pub client_id: String,
    #[serde(default = "default_scopes")]
    pub scopes: Vec<String>,
}

/// Public fort discovery response from Pylon `GET /api/discovery`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FortDiscovery {
    #[serde(default)]
    pub fort: Option<String>,
    pub oidc: FortDiscoveryOidc,
}

/// Subset of OIDC provider discovery metadata (`.well-known/openid-configuration`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcDiscovery {
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub end_session_endpoint: Option<String>,
}

/// OAuth2 / OIDC token endpoint response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcTokenResponse {
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub id_token: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub token_type: Option<String>,
}

/// Identity object returned by Sharkfin `/api/v1/auth/session`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SharkfinIdentity {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(rename = "type", default)]
    pub identity_type: Option<String>,
    #[serde(default)]
    pub sub: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// Long-lived revocable session returned by `POST /api/v1/auth/session`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharkfinSession {
    pub token: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub identity: Option<SharkfinIdentity>,
}

/// Session inspection payload returned by `GET /api/v1/auth/session`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharkfinSessionStatus {
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub identity: Option<SharkfinIdentity>,
}

fn random_base64url(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Generate a fresh RFC 7636 S256 PKCE verifier/challenge pair plus CSRF state and nonce.
pub fn generate_pkce() -> PkceChallenge {
    let verifier = random_base64url(32);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    PkceChallenge {
        verifier,
        challenge,
        state: random_base64url(24),
        nonce: random_base64url(24),
    }
}

/// Fetch public OIDC sign-in configuration from Pylon `GET <fort_url>/api/discovery`.
pub async fn discover_fort(
    client: &reqwest::Client,
    fort_url: &str,
) -> Result<FortDiscovery, crate::Error> {
    let base = fort_url.trim_end_matches('/');
    let url = format!("{base}/api/discovery");
    let resp =
        client.get(&url).send().await.map_err(|e| {
            crate::Error::Other(format!("Fort discovery failed: {}", error_chain(&e)))
        })?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(crate::Error::Other(format!(
            "Fort discovery returned {status}: {body}"
        )));
    }

    let body = resp.text().await.map_err(|e| {
        crate::Error::Other(format!("invalid fort discovery JSON: {}", error_chain(&e)))
    })?;
    let mut discovery = crate::infra::wire::decode_fort_discovery(&body)
        .map_err(|e| crate::Error::Other(format!("invalid fort discovery JSON: {e}")))?;

    discovery.oidc.issuer_url = discovery.oidc.issuer_url.trim().to_string();
    discovery.oidc.client_id = discovery.oidc.client_id.trim().to_string();
    if discovery.oidc.issuer_url.is_empty() || discovery.oidc.client_id.is_empty() {
        return Err(crate::Error::Other(
            "fort discovery missing required oidc.issuer_url or oidc.client_id".into(),
        ));
    }
    if discovery.oidc.scopes.is_empty() {
        discovery.oidc.scopes = default_scopes();
    }

    Ok(discovery)
}

/// Fetch OIDC discovery metadata from `<issuer_url>/.well-known/openid-configuration`.
pub async fn discover(
    client: &reqwest::Client,
    issuer_url: &str,
) -> Result<OidcDiscovery, crate::Error> {
    let base = issuer_url.trim_end_matches('/');
    let url = format!("{base}/.well-known/openid-configuration");
    let resp =
        client.get(&url).send().await.map_err(|e| {
            crate::Error::Other(format!("OIDC discovery failed: {}", error_chain(&e)))
        })?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(crate::Error::Other(format!(
            "OIDC discovery returned {status}: {body}"
        )));
    }

    resp.json::<OidcDiscovery>().await.map_err(|e| {
        crate::Error::Other(format!("invalid OIDC discovery JSON: {}", error_chain(&e)))
    })
}

/// Build the authorization URL to open in the system browser / Android Custom Tab.
pub fn build_authorization_url(
    discovery: &OidcDiscovery,
    config: &OidcConfig,
    pkce: &PkceChallenge,
) -> Result<String, crate::Error> {
    let mut url = Url::parse(&discovery.authorization_endpoint)
        .map_err(|e| crate::Error::Other(format!("invalid authorization_endpoint: {e}")))?;

    let scope = if config.scopes.is_empty() {
        default_scopes().join(" ")
    } else {
        config.scopes.join(" ")
    };

    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &config.client_id)
        .append_pair("redirect_uri", &config.redirect_uri)
        .append_pair("scope", &scope)
        .append_pair("state", &pkce.state)
        .append_pair("nonce", &pkce.nonce)
        .append_pair("code_challenge", &pkce.challenge)
        .append_pair("code_challenge_method", "S256");

    Ok(url.to_string())
}

/// Validate an OIDC redirect callback URL and extract its authorization code.
pub fn parse_callback_url(
    callback_url: &str,
    expected_state: &str,
) -> Result<String, crate::Error> {
    let url = Url::parse(callback_url)
        .map_err(|e| crate::Error::Other(format!("invalid callback URL: {e}")))?;

    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    let mut error_desc: Option<String> = None;

    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "error_description" => error_desc = Some(v.into_owned()),
            _ => {}
        }
    }

    if let Some(err) = error {
        let detail = error_desc.unwrap_or_default();
        return Err(crate::Error::Other(if detail.is_empty() {
            format!("OIDC authorization error: {err}")
        } else {
            format!("OIDC authorization error: {err} ({detail})")
        }));
    }

    match state.as_deref() {
        Some(s) if s == expected_state => {}
        Some(_) => return Err(crate::Error::Other("OIDC state mismatch".into())),
        None => return Err(crate::Error::Other("missing OIDC state parameter".into())),
    }

    code.filter(|c| !c.is_empty())
        .ok_or_else(|| crate::Error::Other("missing OIDC authorization code".into()))
}

/// Exchange an authorization code + PKCE verifier at the OIDC token endpoint.
///
/// `client_secret` authenticates a confidential client with
/// `client_secret_post` (the secret goes in the form body). Local WorkFort's
/// Pylon issues one at `local-init`; public clients pass `None` and rely on
/// PKCE alone.
pub async fn exchange_code(
    client: &reqwest::Client,
    discovery: &OidcDiscovery,
    config: &OidcConfig,
    verifier: &str,
    code: &str,
    client_secret: Option<&str>,
) -> Result<OidcTokenResponse, crate::Error> {
    let mut params = vec![
        ("grant_type", "authorization_code"),
        ("client_id", config.client_id.as_str()),
        ("redirect_uri", config.redirect_uri.as_str()),
        ("code", code),
        ("code_verifier", verifier),
    ];
    push_client_secret(&mut params, client_secret);

    let resp = client
        .post(&discovery.token_endpoint)
        .form(&params)
        .send()
        .await
        .map_err(|e| crate::Error::Other(format!("OIDC token request failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(crate::Error::Other(format!(
            "OIDC token exchange failed ({status}): {body}"
        )));
    }

    resp.json::<OidcTokenResponse>()
        .await
        .map_err(|e| crate::Error::Other(format!("invalid OIDC token JSON: {e}")))
}

/// Returns the preferred JWT string from an OIDC token response (`id_token` first, then `access_token`).
pub fn preferred_oidc_jwt(tokens: &OidcTokenResponse) -> Option<String> {
    let id = tokens
        .id_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let access = tokens
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    id.or(access).map(str::to_string)
}

/// Adds `client_secret` (`client_secret_post`) when the client has one.
fn push_client_secret<'a>(params: &mut Vec<(&'static str, &'a str)>, secret: Option<&'a str>) {
    if let Some(secret) = secret.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(("client_secret", secret));
    }
}

/// Refresh OIDC tokens using an `offline_access` refresh token.
///
/// `client_secret` is sent with `client_secret_post` when present (see
/// [`exchange_code`]).
pub async fn refresh_tokens(
    client: &reqwest::Client,
    discovery: &OidcDiscovery,
    client_id: &str,
    refresh_token: &str,
    client_secret: Option<&str>,
) -> Result<OidcTokenResponse, crate::Error> {
    let mut params = vec![
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("refresh_token", refresh_token),
    ];
    push_client_secret(&mut params, client_secret);

    let resp = client
        .post(&discovery.token_endpoint)
        .form(&params)
        .send()
        .await
        .map_err(|e| crate::Error::Other(format!("OIDC refresh request failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(crate::Error::Other(format!(
            "OIDC token refresh failed ({status}): {body}"
        )));
    }

    resp.json::<OidcTokenResponse>()
        .await
        .map_err(|e| crate::Error::Other(format!("invalid OIDC refresh JSON: {e}")))
}

fn token_candidates(tokens: &OidcTokenResponse) -> Result<Vec<&str>, crate::Error> {
    let mut candidates: Vec<&str> = Vec::new();
    if let Some(id) = tokens.id_token.as_deref().filter(|s| !s.is_empty()) {
        candidates.push(id);
    }
    if let Some(access) = tokens.access_token.as_deref().filter(|s| !s.is_empty()) {
        if !candidates.contains(&access) {
            candidates.push(access);
        }
    }
    if candidates.is_empty() {
        return Err(crate::Error::Other(
            "OIDC response contained neither id_token nor access_token".into(),
        ));
    }
    Ok(candidates)
}

async fn request_with_bearer(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    bearer: &str,
) -> Result<(u16, String), crate::Error> {
    let resp = client
        .request(method, url)
        .header("Authorization", format!("Bearer {bearer}"))
        .send()
        .await
        .map_err(|e| crate::Error::Other(format!("authenticated request failed: {e}")))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Ok((status, body))
}

/// Fetch the authenticated fort service catalog from Pylon `GET <fort_url>/api/services`
/// using a single Bearer JWT. Returns `Ok(None)` when Pylon rejects the token with 401.
pub async fn fetch_fort_services_with_bearer(
    client: &reqwest::Client,
    fort_url: &str,
    bearer: &str,
) -> Result<Option<Vec<crate::domain::TrackedService>>, crate::Error> {
    let base = fort_url.trim_end_matches('/');
    let url = format!("{base}/api/services");
    let (status, body) = request_with_bearer(client, reqwest::Method::GET, &url, bearer).await?;
    if (200..300).contains(&status) {
        let services = serde_json::from_str::<serde_json::Value>(&body)
            .map_err(crate::infra::wire::WireError::from)
            .and_then(crate::infra::wire::decode_service_list)
            .map_err(|e| crate::Error::Other(format!("invalid Pylon services JSON: {e}")))?;
        return Ok(Some(services));
    }
    if status == 401 {
        return Ok(None);
    }
    Err(crate::Error::Other(format!(
        "Pylon services request failed ({status}): {body}"
    )))
}

/// Fetch the authenticated fort service catalog from Pylon `GET <fort_url>/api/services`.
pub async fn fetch_fort_services(
    client: &reqwest::Client,
    fort_url: &str,
    tokens: &OidcTokenResponse,
) -> Result<Vec<crate::domain::TrackedService>, crate::Error> {
    let candidates = token_candidates(tokens)?;

    let mut last_err = String::new();
    for (idx, bearer) in candidates.iter().enumerate() {
        match fetch_fort_services_with_bearer(client, fort_url, bearer).await {
            Ok(Some(services)) => return Ok(services),
            Ok(None) => {
                last_err = "Pylon rejected OIDC token (401)".to_string();
                if idx + 1 >= candidates.len() {
                    break;
                }
            }
            Err(e) => return Err(e),
        }
    }

    Err(crate::Error::Other(last_err))
}

/// Exchange an OIDC token response (`id_token` first, falling back to `access_token`
/// on 401) for a revocable Sharkfin session via `POST /api/v1/auth/session`.
pub async fn exchange_sharkfin_session(
    client: &reqwest::Client,
    server_url: &str,
    tokens: &OidcTokenResponse,
) -> Result<SharkfinSession, crate::Error> {
    let base = server_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/auth/session");
    let candidates = token_candidates(tokens)?;

    let mut last_err = String::new();
    for (idx, bearer) in candidates.iter().enumerate() {
        let (status, body) =
            request_with_bearer(client, reqwest::Method::POST, &url, bearer).await?;
        if (200..300).contains(&status) {
            return crate::infra::wire::decode_created_session(&body)
                .map_err(|e| crate::Error::Other(format!("invalid Sharkfin session JSON: {e}")));
        }
        last_err = format!("Sharkfin session exchange failed ({status}): {body}");
        // Only retry with the fallback token on 401 when another candidate exists.
        if status != 401 || idx + 1 >= candidates.len() {
            break;
        }
    }

    Err(crate::Error::Other(last_err))
}

/// Validate a stored Sharkfin session token via `GET /api/v1/auth/session`.
/// Returns `Ok(None)` if the session was rejected with 401.
pub async fn check_sharkfin_session(
    client: &reqwest::Client,
    server_url: &str,
    session_token: &str,
) -> Result<Option<SharkfinSessionStatus>, crate::Error> {
    let base = server_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/auth/session");
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {session_token}"))
        .send()
        .await
        .map_err(|e| crate::Error::Other(format!("session check failed: {e}")))?;

    let status = resp.status().as_u16();
    if status == 401 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(crate::Error::Other(format!(
            "session check returned {status}: {body}"
        )));
    }

    let val = resp
        .json::<serde_json::Value>()
        .await
        .map_err(|e| crate::Error::Other(format!("invalid session check JSON: {e}")))?;
    // Sharkfin accepted the session, whatever it says about it.
    let status = crate::infra::wire::decode_session_status(val).unwrap_or_else(|e| {
        log::warn!("unreadable Sharkfin session details: {e}");
        SharkfinSessionStatus {
            auth_method: None,
            expires_at: None,
            identity: None,
        }
    });
    Ok(Some(status))
}

/// Revoke a Sharkfin session token via `DELETE /api/v1/auth/session`.
pub async fn revoke_sharkfin_session(
    client: &reqwest::Client,
    server_url: &str,
    session_token: &str,
) -> Result<(), crate::Error> {
    let base = server_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/auth/session");
    let resp = client
        .delete(&url)
        .header("Authorization", format!("Bearer {session_token}"))
        .send()
        .await
        .map_err(|e| crate::Error::Other(format!("session revoke failed: {e}")))?;

    let status = resp.status().as_u16();
    if status == 401 || resp.status().is_success() {
        return Ok(());
    }
    let body = resp.text().await.unwrap_or_default();
    Err(crate::Error::Other(format!(
        "session revoke returned {status}: {body}"
    )))
}

/// Seconds-since-epoch `exp` claim of a JWT, read without verifying it (the
/// token is ours; this only decides whether to refresh it before use).
pub fn jwt_exp(token: &str) -> Option<u64> {
    let payload = token.split('.').nth(1)?;
    let raw = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    claims.get("exp")?.as_u64()
}

/// True when `token` is a JWT whose `exp` falls within `within` from now.
/// Opaque tokens (no readable `exp`) return false.
pub fn jwt_expires_within(token: &str, within: std::time::Duration) -> bool {
    let Some(exp) = jwt_exp(token) else {
        return false;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    exp <= now.saturating_add(within.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Form, Json, Router,
    };
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct MockState {
        last_verifier: Arc<Mutex<Option<String>>>,
        revoked: Arc<Mutex<bool>>,
    }

    #[test]
    fn pkce_challenge_matches_sha256_and_callback_parses() {
        let pkce = generate_pkce();
        assert_eq!(pkce.verifier.len(), 43);
        let expected_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(pkce.verifier.as_bytes()));
        assert_eq!(pkce.challenge, expected_challenge);

        let cb = format!("workfort://auth/callback?code=abc123&state={}", pkce.state);
        assert_eq!(parse_callback_url(&cb, &pkce.state).unwrap(), "abc123");

        let bad_state = "workfort://auth/callback?code=abc123&state=wrong";
        assert!(parse_callback_url(bad_state, &pkce.state).is_err());

        let err_cb =
            "workfort://auth/callback?error=access_denied&error_description=User%20cancelled";
        let err = parse_callback_url(err_cb, &pkce.state).unwrap_err();
        assert!(err.to_string().contains("access_denied"));
    }

    #[tokio::test]
    async fn full_pkce_and_sharkfin_session_roundtrip() {
        let mock_state = MockState::default();

        async fn well_known(State(addr): State<String>) -> Json<serde_json::Value> {
            Json(serde_json::json!({
                "authorization_endpoint": format!("{addr}/authorize"),
                "token_endpoint": format!("{addr}/token"),
            }))
        }

        async fn token_ep(
            State(st): State<MockState>,
            Form(form): Form<HashMap<String, String>>,
        ) -> (StatusCode, Json<serde_json::Value>) {
            assert_eq!(
                form.get("grant_type").map(String::as_str),
                Some("authorization_code")
            );
            assert_eq!(form.get("code").map(String::as_str), Some("test-code"));
            *st.last_verifier.lock().unwrap() = form.get("code_verifier").cloned();
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "id_token": "jwt-id-token",
                    "access_token": "jwt-access-token",
                    "token_type": "Bearer",
                    "expires_in": 3600
                })),
            )
        }

        async fn create_session(headers: HeaderMap) -> (StatusCode, Json<serde_json::Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth == "Bearer jwt-id-token" {
                (
                    StatusCode::CREATED,
                    Json(serde_json::json!({
                        "token": "sf_sess_test_123",
                        "expires_at": "2027-01-10T00:00:00Z",
                        "identity": {
                            "id": "user-1",
                            "username": "alice",
                            "display_name": "Alice",
                            "type": "user",
                            "role": "admin",
                            "groups": ["admin"]
                        }
                    })),
                )
            } else {
                (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({ "error": "unauthorized" })),
                )
            }
        }

        async fn get_session(
            State(st): State<MockState>,
            headers: HeaderMap,
        ) -> (StatusCode, Json<serde_json::Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if *st.revoked.lock().unwrap() || auth != "Bearer sf_sess_test_123" {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({ "error": "invalid" })),
                );
            }
            (
                StatusCode::OK,
                Json(serde_json::json!({ "identity": { "sub": "user-1", "role": "admin" } })),
            )
        }

        async fn delete_session(State(st): State<MockState>) -> StatusCode {
            *st.revoked.lock().unwrap() = true;
            StatusCode::NO_CONTENT
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());

        let app = Router::new()
            .route(
                "/.well-known/openid-configuration",
                get(well_known).with_state(addr.clone()),
            )
            .route("/token", post(token_ep).with_state(mock_state.clone()))
            .route(
                "/api/v1/auth/session",
                post(create_session)
                    .get(get_session)
                    .delete(delete_session)
                    .with_state(mock_state.clone()),
            );

        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = reqwest::Client::new();
        let cfg = OidcConfig {
            server_url: addr.clone(),
            issuer_url: addr.clone(),
            client_id: "scope-client".into(),
            redirect_uri: "workfort://auth/callback".into(),
            scopes: vec!["openid".into(), "profile".into()],
        };

        let pkce = generate_pkce();
        let disc = discover(&client, &cfg.issuer_url).await.unwrap();
        let auth_url = build_authorization_url(&disc, &cfg, &pkce).unwrap();
        assert!(auth_url.contains("code_challenge_method=S256"));
        assert!(auth_url.contains(&pkce.challenge));

        let tokens = exchange_code(&client, &disc, &cfg, &pkce.verifier, "test-code", None)
            .await
            .unwrap();
        assert_eq!(
            mock_state.last_verifier.lock().unwrap().as_deref(),
            Some(pkce.verifier.as_str())
        );

        let session = exchange_sharkfin_session(&client, &cfg.server_url, &tokens)
            .await
            .unwrap();
        assert_eq!(session.token, "sf_sess_test_123");

        let checked = check_sharkfin_session(&client, &cfg.server_url, &session.token)
            .await
            .unwrap();
        assert!(checked.is_some());

        revoke_sharkfin_session(&client, &cfg.server_url, &session.token)
            .await
            .unwrap();
        let after = check_sharkfin_session(&client, &cfg.server_url, &session.token)
            .await
            .unwrap();
        assert!(after.is_none());
    }

    /// `error sending request for url (...)` alone hides why a lookup failed.
    #[tokio::test]
    async fn discovery_errors_name_the_cause() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Nothing listens on the port of a listener that was just dropped.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let refused = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let fort = discover_fort(&client, &refused).await.unwrap_err();
        let issuer = discover(&client, &refused).await.unwrap_err();
        for (err, prefix) in [
            (fort.to_string(), "Fort discovery failed: "),
            (issuer.to_string(), "OIDC discovery failed: "),
        ] {
            assert!(err.contains(prefix), "{err}");
            assert!(err.contains("Connection refused"), "{err}");
        }

        // Accepts connections in its backlog, but never answers.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", silent.local_addr().unwrap());
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_millis(200))
            .build()
            .unwrap();
        let fort = discover_fort(&client, &url).await.unwrap_err().to_string();
        let issuer = discover(&client, &url).await.unwrap_err().to_string();
        for err in [fort, issuer] {
            assert!(err.contains("operation timed out"), "{err}");
        }
    }

    #[tokio::test]
    async fn discover_fort_and_fetch_services_with_bearer_fallback() {
        async fn discovery_ep() -> Json<serde_json::Value> {
            Json(serde_json::json!({
                "fort": "primary",
                "oidc": {
                    "issuer_url": "https://id.example.com",
                    "client_id": "scope-mobile",
                    "scopes": []
                }
            }))
        }

        async fn services_ep(headers: HeaderMap) -> (StatusCode, Json<serde_json::Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth == "Bearer accepted-access-token" {
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "services": [{
                            "name": "sharkfin",
                            "label": "Sharkfin",
                            "route": "/chat",
                            "base_url": "https://chat.example.com",
                            "ui": true,
                            "connected": true,
                            "display": "nav",
                            "ws_paths": ["/ws"],
                            "notification_path": "/notifications/subscribe"
                        }]
                    })),
                )
            } else {
                (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({ "error": "invalid token" })),
                )
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());

        let app = Router::new()
            .route("/api/discovery", get(discovery_ep))
            .route("/api/services", get(services_ep));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = reqwest::Client::new();
        let fort = discover_fort(&client, &addr).await.unwrap();
        assert_eq!(fort.fort.as_deref(), Some("primary"));
        assert_eq!(fort.oidc.issuer_url, "https://id.example.com");
        assert_eq!(fort.oidc.client_id, "scope-mobile");
        assert_eq!(
            fort.oidc.scopes,
            vec!["openid", "profile", "email", "groups", "offline_access"]
        );
        assert_eq!(
            preferred_oidc_jwt(&OidcTokenResponse {
                id_token: Some("id-tok".into()),
                access_token: Some("acc-tok".into()),
                refresh_token: None,
                expires_in: None,
                token_type: None,
            })
            .as_deref(),
            Some("id-tok")
        );
        assert_eq!(
            preferred_oidc_jwt(&OidcTokenResponse {
                id_token: Some("  ".into()),
                access_token: Some("acc-tok".into()),
                refresh_token: None,
                expires_in: None,
                token_type: None,
            })
            .as_deref(),
            Some("acc-tok")
        );

        let svcs = fetch_fort_services(
            &client,
            &addr,
            &OidcTokenResponse {
                id_token: Some("rejected-id-token".into()),
                access_token: Some("accepted-access-token".into()),
                refresh_token: None,
                expires_in: None,
                token_type: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(svcs.len(), 1);
        assert_eq!(svcs[0].name, "sharkfin");
        assert_eq!(svcs[0].base_url, "https://chat.example.com");

        let err = fetch_fort_services(
            &client,
            &addr,
            &OidcTokenResponse {
                id_token: Some("wrong-token".into()),
                access_token: None,
                refresh_token: None,
                expires_in: None,
                token_type: None,
            },
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("401"));
    }

    #[test]
    fn jwt_expiry_helpers() {
        let enc = |v: serde_json::Value| URL_SAFE_NO_PAD.encode(v.to_string());
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let soon = format!("h.{}.s", enc(serde_json::json!({ "exp": now + 10 })));
        let later = format!("h.{}.s", enc(serde_json::json!({ "exp": now + 3600 })));
        assert_eq!(jwt_exp(&later), Some(now + 3600));
        assert!(jwt_expires_within(
            &soon,
            std::time::Duration::from_secs(60)
        ));
        assert!(!jwt_expires_within(
            &later,
            std::time::Duration::from_secs(60)
        ));
        assert!(!jwt_expires_within(
            "opaque-session-token",
            std::time::Duration::from_secs(60)
        ));
    }

    /// Records every token-endpoint form so the tests can check which
    /// client-authentication fields were sent.
    type Forms = Arc<Mutex<Vec<HashMap<String, String>>>>;

    async fn spawn_token_recorder() -> (OidcDiscovery, Forms) {
        let forms: Forms = Arc::default();
        async fn token_ep(
            State(forms): State<Forms>,
            Form(form): Form<HashMap<String, String>>,
        ) -> Json<serde_json::Value> {
            forms.lock().unwrap().push(form);
            Json(serde_json::json!({
                "access_token": "at",
                "id_token": "it",
                "refresh_token": "rt2",
                "token_type": "Bearer",
            }))
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/token", post(token_ep).with_state(forms.clone()));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let disc = OidcDiscovery {
            authorization_endpoint: format!("{addr}/authorize"),
            token_endpoint: format!("{addr}/token"),
            end_session_endpoint: None,
        };
        (disc, forms)
    }

    fn local_cfg() -> OidcConfig {
        OidcConfig {
            server_url: "http://127.0.0.1:16180".into(),
            issuer_url: "http://127.0.0.1:16180".into(),
            client_id: "workfort-app".into(),
            redirect_uri: "http://127.0.0.1:16199/auth/callback".into(),
            scopes: default_scopes(),
        }
    }

    #[tokio::test]
    async fn exchange_code_sends_client_secret_post_only_when_present() {
        let (disc, forms) = spawn_token_recorder().await;
        let client = reqwest::Client::new();
        let cfg = local_cfg();

        exchange_code(&client, &disc, &cfg, "verifier", "code-1", None)
            .await
            .unwrap();
        exchange_code(&client, &disc, &cfg, "verifier", "code-2", Some("s3cret"))
            .await
            .unwrap();
        exchange_code(&client, &disc, &cfg, "verifier", "code-3", Some("  "))
            .await
            .unwrap();

        let forms = forms.lock().unwrap();
        assert_eq!(forms.len(), 3);
        assert!(!forms[0].contains_key("client_secret"));
        assert_eq!(forms[0].get("code_verifier").unwrap(), "verifier");
        assert_eq!(forms[1].get("client_secret").unwrap(), "s3cret");
        assert_eq!(forms[1].get("client_id").unwrap(), "workfort-app");
        assert_eq!(forms[1].get("code_verifier").unwrap(), "verifier");
        assert!(!forms[2].contains_key("client_secret"));
    }

    #[tokio::test]
    async fn refresh_tokens_sends_client_secret_post_only_when_present() {
        let (disc, forms) = spawn_token_recorder().await;
        let client = reqwest::Client::new();

        let t = refresh_tokens(&client, &disc, "workfort-app", "rt1", None)
            .await
            .unwrap();
        assert_eq!(t.refresh_token.as_deref(), Some("rt2"));
        refresh_tokens(&client, &disc, "workfort-app", "rt1", Some("s3cret"))
            .await
            .unwrap();

        let forms = forms.lock().unwrap();
        assert_eq!(forms[0].get("grant_type").unwrap(), "refresh_token");
        assert!(!forms[0].contains_key("client_secret"));
        assert_eq!(forms[1].get("client_secret").unwrap(), "s3cret");
        assert_eq!(forms[1].get("refresh_token").unwrap(), "rt1");
    }
}
