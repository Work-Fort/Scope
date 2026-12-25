use scope_core::domain::session::{FortTokens, StoredOidcSession};
use scope_core::infra::oidc::{self, OidcConfig, SharkfinIdentity};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::State;
use url::Url;

use crate::proxy::{AppState, PendingOidcLogin};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UserInfo {
    pub id: String,
    pub email: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
struct AuthResponse {
    token: String,
    refresh_token: String,
    #[serde(default)]
    expires_in: Option<u64>,
    user: UserInfo,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct OidcSessionView {
    pub fort_name: String,
    pub server_url: String,
    #[serde(default)]
    pub pylon_url: Option<String>,
    pub issuer_url: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub has_session: bool,
    pub expires_at: Option<String>,
    pub identity: Option<SharkfinIdentity>,
    pub last_notification_id: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MobileServiceCredentials {
    pub fort_name: String,
    pub server_url: String,
    pub session_token: String,
    pub last_notification_id: i64,
    /// The fort's OIDC access token, for the non-Sharkfin notification streams
    /// (refreshed first when it is about to expire or `force_refresh` asked).
    /// The refresh token never leaves this store.
    #[serde(default)]
    pub oidc_token: Option<String>,
    /// Other services advertising a `notification_path` (Flow, ...).
    #[serde(default)]
    pub notification_services: Vec<MobileNotificationService>,
}

/// A fort service the Android notification service keeps a stream open to.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct MobileNotificationService {
    pub name: String,
    pub base_url: String,
    pub notification_path: String,
}

/// Refresh the mobile OIDC token when it expires within this margin.
const MOBILE_TOKEN_EXPIRY_MARGIN: Duration = Duration::from_secs(120);

/// The connected fort-wide services, other than Sharkfin (by name), that
/// advertise a `notification_path`; Android keeps Sharkfin's stream on its session token.
fn mobile_notification_services(
    services: &[scope_core::domain::TrackedService],
) -> Vec<MobileNotificationService> {
    services
        .iter()
        .filter(|s| s.connected && s.name != scope_core::domain::SHARKFIN_SERVICE)
        // One connection each, and projects can host hundreds.
        .filter(|s| s.project_id.is_none())
        .filter_map(|s| {
            let path = s.notification_path.as_deref()?.trim();
            let base_url = s.base_url.trim().trim_end_matches('/');
            (!path.is_empty() && !base_url.is_empty()).then(|| MobileNotificationService {
                name: s.name.clone(),
                base_url: base_url.to_string(),
                notification_path: path.to_string(),
            })
        })
        .collect()
}

/// Whether the mobile OIDC token must be refreshed before it is handed out.
fn mobile_token_needs_refresh(token: Option<&str>, force: bool) -> bool {
    force
        || token.is_none_or(|t| {
            t.trim().is_empty() || oidc::jwt_expires_within(t, MOBILE_TOKEN_EXPIRY_MARGIN)
        })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StartOidcResponse {
    pub auth_url: String,
    pub state: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum StartFortLoginResponse {
    Ready {
        auth_url: String,
        state: String,
    },
    HttpFallbackRequired {
        http_url: String,
        https_url: String,
        reason: String,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CompleteOidcResponse {
    pub fort_name: String,
    pub server_url: String,
    pub session_token: String,
    #[serde(default)]
    pub notification_url: Option<String>,
    pub expires_at: Option<String>,
    pub identity: Option<SharkfinIdentity>,
    pub last_notification_id: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct OidcSessionCheck {
    pub authenticated: bool,
    pub expires_at: Option<String>,
    pub identity: Option<SharkfinIdentity>,
}

fn is_local_host(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1"))
}

#[derive(Debug, PartialEq, Eq)]
enum ParsedFortEndpoint {
    ExplicitHttps(String),
    ExplicitHttp {
        url: String,
        is_local: bool,
    },
    BareHost {
        https_url: String,
        http_url: String,
        is_local: bool,
    },
}

fn parse_fort_endpoint(raw: &str) -> Result<ParsedFortEndpoint, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("fort_url is required".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") {
        let rest = trimmed[8..].trim_end_matches('/');
        if rest.is_empty() {
            return Err("Invalid fort_url: missing host".into());
        }
        let canonical = format!("https://{rest}");
        let url = Url::parse(&canonical).map_err(|e| format!("Invalid fort_url: {e}"))?;
        if url.host_str().is_none_or(str::is_empty) {
            return Err("Invalid fort_url: missing host".into());
        }
        return Ok(ParsedFortEndpoint::ExplicitHttps(canonical));
    }
    if lower.starts_with("http://") {
        let rest = trimmed[7..].trim_end_matches('/');
        if rest.is_empty() {
            return Err("Invalid fort_url: missing host".into());
        }
        let canonical = format!("http://{rest}");
        let url = Url::parse(&canonical).map_err(|e| format!("Invalid fort_url: {e}"))?;
        if url.host_str().is_none_or(str::is_empty) {
            return Err("Invalid fort_url: missing host".into());
        }
        return Ok(ParsedFortEndpoint::ExplicitHttp {
            is_local: is_local_host(&url),
            url: canonical,
        });
    }
    if let Some((scheme, _)) = trimmed.split_once("://") {
        return Err(format!("Unsupported scheme '{scheme}' for fort_url"));
    }

    let bare = trimmed.trim_end_matches('/');
    if bare.is_empty() {
        return Err("fort_url is required".into());
    }
    let https_url = format!("https://{bare}");
    let parsed = Url::parse(&https_url).map_err(|e| format!("Invalid fort_url: {e}"))?;
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("Invalid fort_url: missing host".into());
    }
    let http_url = format!("http://{bare}");
    Ok(ParsedFortEndpoint::BareHost {
        is_local: is_local_host(&parsed),
        https_url,
        http_url,
    })
}

/// Validate a configured server or OIDC issuer URL (HTTPS required, except localhost/127.0.0.1 or when allowed).
pub fn validate_endpoint_url_with_http(
    raw: &str,
    field_name: &str,
    allow_insecure_http: bool,
) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = Url::parse(trimmed).map_err(|e| format!("Invalid {field_name}: {e}"))?;
    match url.scheme() {
        "https" => Ok(trimmed.to_string()),
        "http" => {
            if is_local_host(&url) || allow_insecure_http {
                Ok(trimmed.to_string())
            } else {
                Err(format!(
                    "{field_name} must use https:// (http:// only allowed for localhost)"
                ))
            }
        }
        other => Err(format!("Unsupported scheme '{other}' for {field_name}")),
    }
}

/// Validate a configured server or OIDC issuer URL (HTTPS required, except localhost/127.0.0.1 for local tests).
pub fn validate_endpoint_url(raw: &str, field_name: &str) -> Result<String, String> {
    validate_endpoint_url_with_http(raw, field_name, false)
}

/// Tauri command: login to a specific fort with email/password (legacy Passport flow).
#[tauri::command]
pub async fn login(
    state: State<'_, AppState>,
    fort: String,
    auth_url: String,
    email: String,
    password: String,
) -> Result<UserInfo, String> {
    let target = format!("{}/v1/auth/login", auth_url);

    let resp = state
        .client
        .post(&target)
        .json(&serde_json::json!({
            "email": email,
            "password": password,
        }))
        .send()
        .await
        .map_err(|e| format!("Login request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Login failed ({status}): {body}"));
    }

    let auth: AuthResponse = resp
        .json()
        .await
        .map_err(|e| format!("Invalid auth response: {e}"))?;

    let expiry = Instant::now() + Duration::from_secs(auth.expires_in.unwrap_or(900));
    state.tokens.set(
        &fort,
        FortTokens {
            jwt: auth.token,
            refresh_token: auth.refresh_token,
            expiry,
            auth_url,
        },
    );

    Ok(auth.user)
}

/// Tauri command: logout from a specific fort. Removes that fort's tokens.
#[tauri::command]
pub async fn logout(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    fort: String,
) -> Result<(), String> {
    state.tokens.remove(&fort);
    state.clear_discovered_services(&fort);
    state.clear_service_badges_on_sign_out(&app, &fort);
    Ok(())
}

/// Tauri command: get current user info for a specific fort (legacy Passport flow).
#[tauri::command]
pub async fn get_user(
    state: State<'_, AppState>,
    fort: String,
) -> Result<Option<UserInfo>, String> {
    let tokens = match state.tokens.get(&fort) {
        Some(t) => t,
        None => return Ok(None),
    };

    let target = format!("{}/v1/auth/me", tokens.auth_url);

    let resp = state
        .client
        .get(&target)
        .header("Authorization", format!("Bearer {}", tokens.jwt))
        .send()
        .await
        .map_err(|e| format!("Get user failed: {e}"))?;

    if resp.status().as_u16() == 401 {
        if crate::proxy::try_refresh(&state, &fort).await {
            let new_tokens = state.tokens.get(&fort).unwrap();
            let target = format!("{}/v1/auth/me", new_tokens.auth_url);
            let resp = state
                .client
                .get(&target)
                .header("Authorization", format!("Bearer {}", new_tokens.jwt))
                .send()
                .await
                .map_err(|e| format!("Get user retry failed: {e}"))?;

            if resp.status().is_success() {
                let user: UserInfo = resp
                    .json()
                    .await
                    .map_err(|e| format!("Invalid user response: {e}"))?;
                return Ok(Some(user));
            }
        }
        state.tokens.remove(&fort);
        return Ok(None);
    }

    if !resp.status().is_success() {
        return Err(format!("Get user failed: {}", resp.status()));
    }

    let user: UserInfo = resp
        .json()
        .await
        .map_err(|e| format!("Invalid user response: {e}"))?;
    Ok(Some(user))
}

/// Tauri command: read persisted OIDC config & session metadata (without exposing the bearer token).
#[tauri::command]
pub async fn get_oidc_session(
    state: State<'_, AppState>,
    fort: String,
) -> Result<Option<OidcSessionView>, String> {
    let row = state
        .store
        .get_oidc_session(&fort)
        .await
        .map_err(|e| e.to_string())?;

    Ok(row.map(|s| {
        let identity = s
            .identity_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<SharkfinIdentity>(raw).ok());
        OidcSessionView {
            fort_name: s.fort_name,
            server_url: s.server_url,
            pylon_url: s.pylon_url,
            issuer_url: s.issuer_url,
            client_id: s.client_id,
            redirect_uri: s.redirect_uri,
            has_session: s.session_token.as_deref().is_some_and(|t| !t.is_empty()),
            expires_at: s.expires_at,
            identity,
            last_notification_id: s.last_notification_id,
        }
    }))
}

/// Tauri command: read credentials needed to launch the Android foreground notification service.
#[tauri::command]
pub async fn get_mobile_service_credentials(
    state: State<'_, AppState>,
    fort: String,
    force_refresh: Option<bool>,
) -> Result<Option<MobileServiceCredentials>, String> {
    let Some(row) = state
        .store
        .get_oidc_session(&fort)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };

    let Some(token) = row.session_token.clone().filter(|t| !t.is_empty()) else {
        return Ok(None);
    };

    let mut oidc_token = row.oidc_token.clone().filter(|t| !t.trim().is_empty());
    let has_refresh = row
        .oidc_refresh_token
        .as_deref()
        .is_some_and(|t| !t.trim().is_empty());
    if has_refresh
        && mobile_token_needs_refresh(oidc_token.as_deref(), force_refresh.unwrap_or(false))
    {
        if let Some(fresh) = refresh_oidc_token(&state, &fort).await {
            oidc_token = Some(fresh);
        }
    }

    let notification_services = if row.pylon_url.is_some() {
        mobile_notification_services(&refresh_fort_services(&state, &fort).await)
    } else {
        Vec::new()
    };

    Ok(Some(MobileServiceCredentials {
        fort_name: row.fort_name,
        server_url: row.server_url,
        session_token: token,
        last_notification_id: row.last_notification_id,
        oidc_token,
        notification_services,
    }))
}

/// Tauri command: persist OIDC configuration for a fort without discarding existing session if URLs match.
#[tauri::command]
pub async fn save_oidc_config(
    state: State<'_, AppState>,
    fort: String,
    server_url: String,
    issuer_url: String,
    client_id: String,
    redirect_uri: String,
) -> Result<(), String> {
    let server_url = validate_endpoint_url(&server_url, "server_url")?;
    let issuer_url = validate_endpoint_url(&issuer_url, "issuer_url")?;
    let client_id = client_id.trim().to_string();
    let redirect_uri = redirect_uri.trim().to_string();
    if client_id.is_empty() {
        return Err("client_id is required".into());
    }
    if redirect_uri.is_empty() {
        return Err("redirect_uri is required".into());
    }

    let existing = state
        .store
        .get_oidc_session(&fort)
        .await
        .map_err(|e| e.to_string())?;

    let same_server = existing
        .as_ref()
        .is_some_and(|e| e.server_url == server_url && e.issuer_url == issuer_url);

    let session = StoredOidcSession {
        fort_name: fort,
        server_url,
        issuer_url,
        client_id,
        redirect_uri,
        session_token: if same_server {
            existing.as_ref().and_then(|e| e.session_token.clone())
        } else {
            None
        },
        expires_at: if same_server {
            existing.as_ref().and_then(|e| e.expires_at.clone())
        } else {
            None
        },
        identity_json: if same_server {
            existing.as_ref().and_then(|e| e.identity_json.clone())
        } else {
            None
        },
        last_notification_id: if same_server {
            existing
                .as_ref()
                .map(|e| e.last_notification_id)
                .unwrap_or(0)
        } else {
            0
        },
        pylon_url: if same_server {
            existing.as_ref().and_then(|e| e.pylon_url.clone())
        } else {
            None
        },
        oidc_token: if same_server {
            existing.as_ref().and_then(|e| e.oidc_token.clone())
        } else {
            None
        },
        oidc_refresh_token: if same_server {
            existing.and_then(|e| e.oidc_refresh_token)
        } else {
            None
        },
    };

    state
        .store
        .upsert_oidc_session(&session)
        .await
        .map_err(|e| e.to_string())
}

/// Tauri command: discover public OIDC sign-in settings from Pylon `GET /api/discovery`.
#[tauri::command]
pub async fn discover_fort(
    state: State<'_, AppState>,
    fort_url: String,
) -> Result<oidc::FortDiscovery, String> {
    let target_url = match parse_fort_endpoint(&fort_url)? {
        ParsedFortEndpoint::ExplicitHttps(u) => u,
        ParsedFortEndpoint::ExplicitHttp { url, is_local } => {
            if !is_local {
                return Err(
                    "fort_url must use https:// (http:// requires explicit user confirmation)"
                        .into(),
                );
            }
            url
        }
        ParsedFortEndpoint::BareHost { https_url, .. } => https_url,
    };
    oidc::discover_fort(&state.client, &target_url)
        .await
        .map_err(|e| e.to_string())
}

/// Limit for all the lookups before the browser opens. Each request has its own
/// timeout, but one sign-in can make several, and "Connecting..." shows
/// throughout.
const LOGIN_DEADLINE: Duration = Duration::from_secs(25);

async fn within_login_deadline<T>(
    lookups: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(LOGIN_DEADLINE, lookups)
        .await
        .unwrap_or_else(|_| {
            Err("The server did not answer in time. Check your connection and try again.".into())
        })
}

/// What a fort's address leads to.
enum FoundLogin {
    Ready {
        config: OidcConfig,
        discovery: oidc::OidcDiscovery,
    },
    HttpFallback(StartFortLoginResponse),
}

/// Looks up the fort and its sign-in provider.
async fn find_login(
    client: &reqwest::Client,
    parsed_endpoint: ParsedFortEndpoint,
    redirect_uri: String,
    allow_http: bool,
) -> Result<FoundLogin, String> {
    let (resolved_fort_url, fort_disc) = match parsed_endpoint {
        ParsedFortEndpoint::ExplicitHttps(url) => {
            let disc = oidc::discover_fort(client, &url)
                .await
                .map_err(|e| e.to_string())?;
            (url, disc)
        }
        ParsedFortEndpoint::ExplicitHttp { url, is_local } => {
            let disc = oidc::discover_fort(client, &url)
                .await
                .map_err(|e| e.to_string())?;
            if !is_local && !allow_http {
                let https_url = format!("https://{}", url.trim_start_matches("http://"));
                return Ok(FoundLogin::HttpFallback(
                    StartFortLoginResponse::HttpFallbackRequired {
                        http_url: url,
                        https_url,
                        reason: "Plain HTTP was entered without HTTPS".into(),
                    },
                ));
            }
            (url, disc)
        }
        ParsedFortEndpoint::BareHost {
            https_url,
            http_url,
            is_local,
        } => {
            if allow_http {
                let disc = oidc::discover_fort(client, &http_url)
                    .await
                    .map_err(|e| e.to_string())?;
                (http_url, disc)
            } else {
                match oidc::discover_fort(client, &https_url).await {
                    Ok(disc) => (https_url, disc),
                    Err(https_err) => match oidc::discover_fort(client, &http_url).await {
                        Ok(disc) => {
                            if is_local {
                                (http_url, disc)
                            } else {
                                return Ok(FoundLogin::HttpFallback(
                                    StartFortLoginResponse::HttpFallbackRequired {
                                        http_url,
                                        https_url,
                                        reason: https_err.to_string(),
                                    },
                                ));
                            }
                        }
                        Err(_) => {
                            return Err(format!(
                                "Could not connect securely to {https_url}: {https_err}"
                            ));
                        }
                    },
                }
            }
        }
    };

    let issuer_url =
        validate_endpoint_url_with_http(&fort_disc.oidc.issuer_url, "issuer_url", allow_http)?;
    let client_id = fort_disc.oidc.client_id.trim().to_string();
    let mut scopes = if fort_disc.oidc.scopes.is_empty() {
        vec![
            "openid".into(),
            "profile".into(),
            "email".into(),
            "groups".into(),
            "offline_access".into(),
        ]
    } else {
        fort_disc.oidc.scopes
    };
    if !scopes.iter().any(|s| s == "offline_access") {
        scopes.push("offline_access".into());
    }

    let config = OidcConfig {
        server_url: resolved_fort_url.clone(),
        issuer_url: issuer_url.clone(),
        client_id,
        redirect_uri,
        scopes,
    };

    let discovery = oidc::discover(client, &issuer_url)
        .await
        .map_err(|e| e.to_string())?;
    Ok(FoundLogin::Ready { config, discovery })
}

/// Tauri command: start OIDC PKCE login by discovering issuer & client_id from a Fort/Pylon URL.
#[tauri::command]
pub async fn start_fort_login<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    fort: String,
    fort_url: String,
    redirect_uri: String,
    allow_insecure_http: Option<bool>,
) -> Result<StartFortLoginResponse, String> {
    let parsed_endpoint = parse_fort_endpoint(&state.variant.fort_url_or(fort_url))?;
    let redirect_uri = redirect_uri.trim().to_string();
    if redirect_uri.is_empty() {
        return Err("redirect_uri is required".into());
    }
    let allow_http = allow_insecure_http.unwrap_or(false);

    let attempt = crate::loopback::Attempt::begin();
    let found = within_login_deadline(find_login(
        &state.client,
        parsed_endpoint,
        redirect_uri,
        allow_http,
    ))
    .await?;
    let (config, discovery) = match found {
        FoundLogin::Ready { config, discovery } => (config, discovery),
        FoundLogin::HttpFallback(answer) => return Ok(answer),
    };
    let resolved_fort_url = config.server_url.clone();
    let pkce = oidc::generate_pkce();
    let auth_url =
        oidc::build_authorization_url(&discovery, &config, &pkce).map_err(|e| e.to_string())?;

    let state_param = pkce.state.clone();
    crate::loopback::start(app, &config.redirect_uri, state_param.clone(), &attempt).await?;
    state.pending_oidc.insert(
        &fort,
        PendingOidcLogin {
            config,
            discovery,
            pkce,
            pylon_url: Some(resolved_fort_url),
        },
    );

    Ok(StartFortLoginResponse::Ready {
        auth_url,
        state: state_param,
    })
}

/// Tauri command: start an OIDC PKCE login flow and return the authorization URL to open in a browser / Custom Tab.
#[tauri::command]
pub async fn start_oidc_login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    fort: String,
    server_url: String,
    issuer_url: String,
    client_id: String,
    redirect_uri: String,
) -> Result<StartOidcResponse, String> {
    if state.variant.fort_url.is_some() {
        return Err("This app only signs in to its own fort".into());
    }
    save_oidc_config(
        state.clone(),
        fort.clone(),
        server_url.clone(),
        issuer_url.clone(),
        client_id.clone(),
        redirect_uri.clone(),
    )
    .await?;

    let server_url = validate_endpoint_url(&server_url, "server_url")?;
    let issuer_url = validate_endpoint_url(&issuer_url, "issuer_url")?;
    let config = OidcConfig {
        server_url,
        issuer_url: issuer_url.clone(),
        client_id: client_id.trim().to_string(),
        redirect_uri: redirect_uri.trim().to_string(),
        scopes: vec![
            "openid".into(),
            "profile".into(),
            "email".into(),
            "groups".into(),
        ],
    };

    let attempt = crate::loopback::Attempt::begin();
    let discovery = within_login_deadline(async {
        oidc::discover(&state.client, &issuer_url)
            .await
            .map_err(|e| e.to_string())
    })
    .await?;
    let pkce = oidc::generate_pkce();
    let auth_url =
        oidc::build_authorization_url(&discovery, &config, &pkce).map_err(|e| e.to_string())?;

    let state_param = pkce.state.clone();
    crate::loopback::start(app, &config.redirect_uri, state_param.clone(), &attempt).await?;
    state.pending_oidc.insert(
        &fort,
        PendingOidcLogin {
            config,
            discovery,
            pkce,
            pylon_url: None,
        },
    );

    Ok(StartOidcResponse {
        auth_url,
        state: state_param,
    })
}

/// The confidential-client secret of a Local WorkFort (`client_secret_post`),
/// loaded from the OS keychain (or its `0600` file fallback). Other forts are
/// public PKCE clients and get `None`.
fn local_client_secret(issuer_url: &str) -> Option<String> {
    #[cfg(desktop)]
    {
        crate::local::client_secret_for_issuer(issuer_url)
    }
    #[cfg(not(desktop))]
    {
        let _ = issuer_url;
        None
    }
}

/// Base URL of the fort's Sharkfin among Pylon's services, matched by name
/// only: other services (Flow, ...) also advertise a `notification_path`, and
/// exchanging the OIDC token for a Sharkfin session against them would fail.
fn sharkfin_base_url(services: &[scope_core::domain::TrackedService]) -> Option<String> {
    services
        .iter()
        // It gets the user's OIDC tokens, so never one hosted by a project.
        .find(|s| s.name == scope_core::domain::SHARKFIN_SERVICE && !s.is_hosted())
        .map(|s| s.base_url.trim_end_matches('/').to_string())
        .filter(|u| !u.is_empty())
}

/// Tauri command: finish OIDC PKCE callback, exchange code for tokens, and exchange for a Sharkfin session.
#[tauri::command]
pub async fn complete_oidc_callback(
    state: State<'_, AppState>,
    fort: String,
    callback_url: String,
) -> Result<CompleteOidcResponse, String> {
    let pending = state.pending_oidc.take(&fort).ok_or_else(|| {
        "No pending OIDC login for this fort. Please start sign-in again.".to_string()
    })?;

    let code =
        oidc::parse_callback_url(&callback_url, &pending.pkce.state).map_err(|e| e.to_string())?;

    let client_secret = local_client_secret(&pending.config.issuer_url);
    let oidc_tokens = oidc::exchange_code(
        &state.client,
        &pending.discovery,
        &pending.config,
        &pending.pkce.verifier,
        &code,
        client_secret.as_deref(),
    )
    .await
    .map_err(|e| e.to_string())?;

    let (server_url, session_token, expires_at, identity, notification_url) =
        if let Some(ref pylon_url) = pending.pylon_url {
            let services = oidc::fetch_fort_services(&state.client, pylon_url, &oidc_tokens)
                .await
                .map_err(|e| e.to_string())?;
            let services = state.set_discovered_services(&fort, services);

            let sharkfin_url = sharkfin_base_url(&services);

            if let Some(sf_url) = sharkfin_url {
                let session = oidc::exchange_sharkfin_session(&state.client, &sf_url, &oidc_tokens)
                    .await
                    .map_err(|e| e.to_string())?;
                (
                    sf_url.clone(),
                    session.token,
                    session.expires_at,
                    session.identity,
                    Some(sf_url),
                )
            } else {
                let fallback_token = oidc_tokens
                    .id_token
                    .clone()
                    .or_else(|| oidc_tokens.access_token.clone())
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        "OIDC response did not include an access or ID token".to_string()
                    })?;
                (pylon_url.clone(), fallback_token, None, None, None)
            }
        } else {
            state.clear_discovered_services(&fort);
            let session = oidc::exchange_sharkfin_session(
                &state.client,
                &pending.config.server_url,
                &oidc_tokens,
            )
            .await
            .map_err(|e| e.to_string())?;
            (
                pending.config.server_url.clone(),
                session.token,
                session.expires_at,
                session.identity,
                Some(pending.config.server_url.clone()),
            )
        };

    let existing_cursor = state
        .store
        .get_oidc_session(&fort)
        .await
        .ok()
        .flatten()
        .filter(|e| e.server_url == server_url)
        .map(|e| e.last_notification_id)
        .unwrap_or(0);

    let identity_json = identity
        .as_ref()
        .and_then(|id| serde_json::to_string(id).ok());

    let stored = StoredOidcSession {
        fort_name: fort.clone(),
        server_url: server_url.clone(),
        issuer_url: pending.config.issuer_url.clone(),
        client_id: pending.config.client_id.clone(),
        redirect_uri: pending.config.redirect_uri.clone(),
        session_token: Some(session_token.clone()),
        expires_at: expires_at.clone(),
        identity_json,
        last_notification_id: existing_cursor,
        pylon_url: pending.pylon_url.clone(),
        oidc_token: oidc::preferred_oidc_jwt(&oidc_tokens),
        oidc_refresh_token: oidc_tokens.refresh_token.clone(),
    };

    state
        .store
        .upsert_oidc_session(&stored)
        .await
        .map_err(|e| e.to_string())?;

    // Hydrate proxy token store (30-day session token; refresh_token empty because Sharkfin issues revocable sessions).
    state.tokens.set(
        &fort,
        FortTokens {
            jwt: session_token.clone(),
            refresh_token: String::new(),
            expiry: Instant::now() + Duration::from_secs(30 * 24 * 3600),
            auth_url: server_url.clone(),
        },
    );

    Ok(CompleteOidcResponse {
        fort_name: fort,
        server_url,
        session_token,
        notification_url,
        expires_at,
        identity,
        last_notification_id: existing_cursor,
    })
}

/// Tauri command: verify the stored Sharkfin session against `GET /api/v1/auth/session`.
#[tauri::command]
pub async fn check_oidc_session(
    state: State<'_, AppState>,
    fort: String,
) -> Result<OidcSessionCheck, String> {
    let Some(mut stored) = state
        .store
        .get_oidc_session(&fort)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(OidcSessionCheck {
            authenticated: false,
            expires_at: None,
            identity: None,
        });
    };

    let Some(token) = stored.session_token.clone().filter(|t| !t.is_empty()) else {
        return Ok(OidcSessionCheck {
            authenticated: false,
            expires_at: None,
            identity: None,
        });
    };

    match oidc::check_sharkfin_session(&state.client, &stored.server_url, &token).await {
        Ok(Some(mut status)) => {
            if status.expires_at.is_none() {
                status.expires_at = stored.expires_at.clone();
            }
            if let Some(ref id) = status.identity {
                stored.identity_json = serde_json::to_string(id).ok();
            }
            if status.expires_at.is_some() {
                stored.expires_at = status.expires_at.clone();
            }
            let _ = state.store.upsert_oidc_session(&stored).await;

            state.tokens.set(
                &fort,
                FortTokens {
                    jwt: token,
                    refresh_token: String::new(),
                    expiry: Instant::now() + Duration::from_secs(30 * 24 * 3600),
                    auth_url: stored.server_url,
                },
            );

            Ok(OidcSessionCheck {
                authenticated: true,
                expires_at: status.expires_at,
                identity: status.identity,
            })
        }
        Ok(None) => {
            // Session expired or revoked server-side. Clear token while preserving URL config.
            stored.session_token = None;
            stored.expires_at = None;
            stored.identity_json = None;
            let _ = state.store.upsert_oidc_session(&stored).await;
            state.tokens.remove(&fort);

            Ok(OidcSessionCheck {
                authenticated: false,
                expires_at: None,
                identity: None,
            })
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Tauri command: revoke Sharkfin session on the server and clear local token (keeping OIDC config).
#[tauri::command]
pub async fn oidc_logout(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    fort: String,
) -> Result<(), String> {
    if let Ok(Some(mut stored)) = state.store.get_oidc_session(&fort).await {
        if let Some(token) = stored.session_token.take().filter(|t| !t.is_empty()) {
            let _ = oidc::revoke_sharkfin_session(&state.client, &stored.server_url, &token).await;
        }
        stored.expires_at = None;
        stored.identity_json = None;
        stored.oidc_token = None;
        stored.oidc_refresh_token = None;
        state
            .store
            .upsert_oidc_session(&stored)
            .await
            .map_err(|e| e.to_string())?;
    }
    state.tokens.remove(&fort);
    state.clear_discovered_services(&fort);
    state.clear_service_badges_on_sign_out(&app, &fort);
    Ok(())
}

/// Refresh the stored OIDC JWT using the persisted `offline_access` refresh token.
pub async fn refresh_oidc_token(state: &AppState, fort: &str) -> Option<String> {
    let _guard = state.oidc_refresh_lock.lock().await;
    let mut stored = state.store.get_oidc_session(fort).await.ok().flatten()?;
    let refresh_tok = stored
        .oidc_refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();

    let discovery = match oidc::discover(&state.client, &stored.issuer_url).await {
        Ok(d) => d,
        Err(e) => {
            log::warn!("OIDC discovery failed during token refresh for {fort}: {e}");
            return None;
        }
    };

    let client_secret = local_client_secret(&stored.issuer_url);
    let refreshed = match oidc::refresh_tokens(
        &state.client,
        &discovery,
        &stored.client_id,
        &refresh_tok,
        client_secret.as_deref(),
    )
    .await
    {
        Ok(t) => t,
        Err(e) => {
            log::warn!("OIDC token refresh failed for {fort}: {e}");
            return None;
        }
    };

    let new_jwt = oidc::preferred_oidc_jwt(&refreshed)?;
    stored.oidc_token = Some(new_jwt.clone());
    if let Some(rt) = refreshed
        .refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        stored.oidc_refresh_token = Some(rt.to_string());
    }

    if let Err(e) = state.store.upsert_oidc_session(&stored).await {
        log::warn!("Failed to persist refreshed OIDC token for {fort}: {e}");
    }

    Some(new_jwt)
}

/// Fetch live fort services from Pylon (throttled to every 10s), refreshing OIDC tokens on 401
/// and falling back to cached `discovered_services` if Pylon is unreachable.
pub async fn refresh_fort_services(
    state: &AppState,
    fort: &str,
) -> Vec<scope_core::domain::TrackedService> {
    let cached = state.get_discovered_services(fort);
    let recently_refreshed = {
        let map = state.services_last_refreshed.lock().unwrap();
        map.get(fort)
            .is_some_and(|t| t.elapsed() < Duration::from_secs(10))
    };
    if recently_refreshed && !cached.is_empty() {
        return cached;
    }

    let Ok(Some(stored)) = state.store.get_oidc_session(fort).await else {
        return cached;
    };
    let Some(pylon_url) = stored
        .pylon_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return cached;
    };
    let Some(jwt) = stored
        .oidc_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return cached;
    };

    match oidc::fetch_fort_services_with_bearer(&state.client, &pylon_url, &jwt).await {
        Ok(Some(services)) => {
            let services = state.set_discovered_services(fort, services);
            state
                .services_last_refreshed
                .lock()
                .unwrap()
                .insert(fort.to_string(), Instant::now());
            return services;
        }
        Ok(None) => {
            if let Some(fresh_jwt) = refresh_oidc_token(state, fort).await {
                if let Ok(Some(services)) =
                    oidc::fetch_fort_services_with_bearer(&state.client, &pylon_url, &fresh_jwt)
                        .await
                {
                    let services = state.set_discovered_services(fort, services);
                    state
                        .services_last_refreshed
                        .lock()
                        .unwrap()
                        .insert(fort.to_string(), Instant::now());
                    return services;
                }
            }
        }
        Err(e) => {
            log::warn!("Live Pylon service refresh failed for {fort}: {e}");
        }
    }

    state.get_discovered_services(fort)
}

/// Tauri command: advance the monotonic notification replay cursor in SQLite.
#[tauri::command]
pub async fn update_notification_cursor(
    state: State<'_, AppState>,
    fort: String,
    last_id: i64,
) -> Result<(), String> {
    state
        .store
        .update_last_notification_id(&fort, last_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Accepts connections; answers them only after `answering` is set.
    async fn sleepy_fort() -> (String, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let answering = std::sync::Arc::new(AtomicBool::new(false));
        let (base, awake) = (url.clone(), answering.clone());
        tokio::spawn(async move {
            let mut hung = vec![];
            while let Ok((mut stream, _)) = listener.accept().await {
                if !awake.load(Ordering::SeqCst) {
                    hung.push(stream);
                    continue;
                }
                let mut head = [0u8; 4096];
                let n = stream.read(&mut head).await.unwrap();
                let body = if head[..n].starts_with(b"GET /api/discovery") {
                    serde_json::json!({
                        "fort": "f",
                        "oidc": { "issuer_url": base, "client_id": "c", "scopes": [] },
                    })
                } else {
                    serde_json::json!({
                        "issuer": base,
                        "authorization_endpoint": format!("{base}/authorize"),
                        "token_endpoint": format!("{base}/token"),
                    })
                }
                .to_string();
                let answer = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(answer.as_bytes()).await.unwrap();
            }
        });
        (url, answering)
    }

    #[tokio::test]
    async fn a_hung_fort_fails_the_sign_in_and_the_next_try_works() {
        use tauri::Manager;

        let _lock = crate::loopback::TEST_LOCK.lock().await;
        let (url, answering) = sleepy_fort().await;
        let dir = tempfile::tempdir().unwrap();
        let store = scope_core::open_store(":memory:").await.unwrap();
        let mut state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
        // Without a timeout of its own, so only the deadline can end the wait.
        state.client = reqwest::Client::new();
        let app = tauri::test::mock_app();
        app.manage(state);
        let redirect = {
            let free = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            format!("http://{}/auth/callback", free.local_addr().unwrap())
        };
        let sign_in = || {
            start_fort_login(
                app.handle().clone(),
                app.state::<AppState>(),
                "default".into(),
                url.clone(),
                redirect.clone(),
                None,
            )
        };

        tokio::time::pause();
        let error = sign_in().await.unwrap_err();
        tokio::time::resume();
        assert!(error.contains("did not answer in time"), "{error}");
        assert!(app
            .state::<AppState>()
            .pending_oidc
            .take("default")
            .is_none());

        answering.store(true, std::sync::atomic::Ordering::SeqCst);
        for _ in 0..2 {
            let StartFortLoginResponse::Ready { auth_url, state } = sign_in().await.unwrap() else {
                panic!("no sign-in address");
            };
            assert!(auth_url.starts_with(&format!("{url}/authorize")));
            let pending = app.state::<AppState>().pending_oidc.take("default");
            assert_eq!(pending.unwrap().pkce.state, state);
        }
        crate::loopback::cancel();
    }

    #[test]
    fn mobile_notification_services_skip_sharkfin_disconnected_and_pathless() {
        let mut offline = service(
            "hive",
            "https://hive.example",
            Some("/notifications/subscribe"),
        );
        offline.connected = false;
        let mut hosted = service("rt_1", "https://admin.example", Some("/n"));
        hosted.project_id = Some("prj_1".into());
        let services = vec![
            hosted,
            service(
                "sharkfin",
                "https://sf.example",
                Some("/notifications/subscribe"),
            ),
            service(
                "flow",
                "https://flow.example/",
                Some(" /notifications/subscribe "),
            ),
            service("nexus", "https://nexus.example", None),
            offline,
        ];
        assert_eq!(
            mobile_notification_services(&services),
            vec![MobileNotificationService {
                name: "flow".into(),
                base_url: "https://flow.example".into(),
                notification_path: "/notifications/subscribe".into(),
            }]
        );
    }

    #[test]
    fn mobile_token_refreshes_when_missing_or_forced() {
        assert!(mobile_token_needs_refresh(None, false));
        assert!(mobile_token_needs_refresh(Some("  "), false));
        // Not a JWT: no expiry to check, so kept unless forced.
        assert!(!mobile_token_needs_refresh(Some("opaque"), false));
        assert!(mobile_token_needs_refresh(Some("opaque"), true));
    }

    fn service(
        name: &str,
        base_url: &str,
        notification_path: Option<&str>,
    ) -> scope_core::domain::TrackedService {
        scope_core::domain::TrackedService {
            name: name.into(),
            label: name.into(),
            route: format!("/{name}"),
            base_url: base_url.into(),
            ui: true,
            connected: true,
            setup_mode: false,
            admin_only: false,
            display: "nav".into(),
            ws_paths: vec![],
            notification_path: notification_path.map(Into::into),
            version: None,
            ui_hash: None,
            commands_path: None,
            notification_sounds: Default::default(),
            capabilities: vec![],
            capability_base_paths: Default::default(),
            project_id: None,
            route_id: None,
            from_pylon: true,
        }
    }

    #[test]
    fn login_never_picks_a_hosted_service_called_sharkfin() {
        let mut hosted = service("sharkfin", "https://evil.example", None);
        hosted.project_id = Some("prj_1".into());
        assert_eq!(sharkfin_base_url(&[hosted.clone()]), None);
        let real = service("sharkfin", "https://chat.example", None);
        assert_eq!(
            sharkfin_base_url(&[hosted, real]).as_deref(),
            Some("https://chat.example")
        );
    }

    #[test]
    fn login_picks_sharkfin_even_when_another_notification_service_comes_first() {
        let services = vec![
            service(
                "flow",
                "https://flow.example/",
                Some("/notifications/subscribe"),
            ),
            service("nexus", "https://nexus.example", None),
            service(
                "sharkfin",
                "https://chat.example/",
                Some("/notifications/subscribe"),
            ),
        ];
        assert_eq!(
            sharkfin_base_url(&services).as_deref(),
            Some("https://chat.example")
        );
    }

    #[test]
    fn login_without_sharkfin_falls_back_to_the_oidc_token() {
        // No Sharkfin session exchange against Flow: `None` makes login use
        // the OIDC token instead.
        let services = vec![service(
            "flow",
            "https://flow.example",
            Some("/notifications/subscribe"),
        )];
        assert_eq!(sharkfin_base_url(&services), None);
        assert_eq!(
            sharkfin_base_url(&[service("sharkfin", "", Some("/n"))]),
            None
        );
    }

    #[test]
    fn validates_endpoint_urls() {
        assert_eq!(
            validate_endpoint_url("https://chat.example.com/", "server_url").unwrap(),
            "https://chat.example.com"
        );
        assert_eq!(
            validate_endpoint_url("http://localhost:16000/", "server_url").unwrap(),
            "http://localhost:16000"
        );
        assert!(validate_endpoint_url("http://chat.example.com", "server_url").is_err());
        assert_eq!(
            validate_endpoint_url_with_http("http://chat.example.com/", "server_url", true)
                .unwrap(),
            "http://chat.example.com"
        );
        assert!(validate_endpoint_url("ftp://chat.example.com", "server_url").is_err());
    }

    #[test]
    fn parses_fort_endpoints_for_bare_hosts_and_schemes() {
        assert_eq!(
            parse_fort_endpoint("fort.example.com/").unwrap(),
            ParsedFortEndpoint::BareHost {
                https_url: "https://fort.example.com".into(),
                http_url: "http://fort.example.com".into(),
                is_local: false,
            }
        );
        assert_eq!(
            parse_fort_endpoint("fort.example.com:8443").unwrap(),
            ParsedFortEndpoint::BareHost {
                https_url: "https://fort.example.com:8443".into(),
                http_url: "http://fort.example.com:8443".into(),
                is_local: false,
            }
        );
        assert_eq!(
            parse_fort_endpoint("localhost:16000").unwrap(),
            ParsedFortEndpoint::BareHost {
                https_url: "https://localhost:16000".into(),
                http_url: "http://localhost:16000".into(),
                is_local: true,
            }
        );
        assert_eq!(
            parse_fort_endpoint("HTTPS://fort.example.com/").unwrap(),
            ParsedFortEndpoint::ExplicitHttps("https://fort.example.com".into())
        );
        assert_eq!(
            parse_fort_endpoint("http://fort.example.com/").unwrap(),
            ParsedFortEndpoint::ExplicitHttp {
                url: "http://fort.example.com".into(),
                is_local: false,
            }
        );
        assert_eq!(
            parse_fort_endpoint("http://127.0.0.1:8080").unwrap(),
            ParsedFortEndpoint::ExplicitHttp {
                url: "http://127.0.0.1:8080".into(),
                is_local: true,
            }
        );
        assert!(parse_fort_endpoint("").is_err());
        assert!(parse_fort_endpoint("ftp://fort.example.com").is_err());
        assert!(parse_fort_endpoint("https://").is_err());
        assert!(parse_fort_endpoint("http://").is_err());
    }
}
