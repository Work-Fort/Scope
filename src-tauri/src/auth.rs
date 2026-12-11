use scope_core::domain::session::{FortTokens, StoredOidcSession};
use scope_core::infra::oidc::{
    self, OidcConfig, SharkfinIdentity,
};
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
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StartOidcResponse {
    pub auth_url: String,
    pub state: String,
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

/// Validate a configured server or OIDC issuer URL (HTTPS required, except localhost/127.0.0.1 for local tests).
pub fn validate_endpoint_url(raw: &str, field_name: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = Url::parse(trimmed).map_err(|e| format!("Invalid {field_name}: {e}"))?;
    match url.scheme() {
        "https" => Ok(trimmed.to_string()),
        "http" => {
            let host = url.host_str().unwrap_or("");
            if host == "localhost" || host == "127.0.0.1" {
                Ok(trimmed.to_string())
            } else {
                Err(format!("{field_name} must use https:// (http:// only allowed for localhost)"))
            }
        }
        other => Err(format!("Unsupported scheme '{other}' for {field_name}")),
    }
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
pub async fn logout(state: State<'_, AppState>, fort: String) -> Result<(), String> {
    state.tokens.remove(&fort);
    state.clear_discovered_services(&fort);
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
) -> Result<Option<MobileServiceCredentials>, String> {
    let Some(row) = state
        .store
        .get_oidc_session(&fort)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };

    let Some(token) = row.session_token.filter(|t| !t.is_empty()) else {
        return Ok(None);
    };

    Ok(Some(MobileServiceCredentials {
        fort_name: row.fort_name,
        server_url: row.server_url,
        session_token: token,
        last_notification_id: row.last_notification_id,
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
            existing.map(|e| e.last_notification_id).unwrap_or(0)
        } else {
            0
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
    let fort_url = validate_endpoint_url(&fort_url, "fort_url")?;
    oidc::discover_fort(&state.client, &fort_url)
        .await
        .map_err(|e| e.to_string())
}

/// Tauri command: start OIDC PKCE login by discovering issuer & client_id from a Fort/Pylon URL.
#[tauri::command]
pub async fn start_fort_login(
    state: State<'_, AppState>,
    fort: String,
    fort_url: String,
    redirect_uri: String,
) -> Result<StartOidcResponse, String> {
    let fort_url = validate_endpoint_url(&fort_url, "fort_url")?;
    let redirect_uri = redirect_uri.trim().to_string();
    if redirect_uri.is_empty() {
        return Err("redirect_uri is required".into());
    }

    let fort_disc = oidc::discover_fort(&state.client, &fort_url)
        .await
        .map_err(|e| e.to_string())?;
    let issuer_url = validate_endpoint_url(&fort_disc.oidc.issuer_url, "issuer_url")?;
    let client_id = fort_disc.oidc.client_id.trim().to_string();
    let scopes = if fort_disc.oidc.scopes.is_empty() {
        vec![
            "openid".into(),
            "profile".into(),
            "email".into(),
            "groups".into(),
        ]
    } else {
        fort_disc.oidc.scopes
    };

    let config = OidcConfig {
        server_url: fort_url.clone(),
        issuer_url: issuer_url.clone(),
        client_id,
        redirect_uri,
        scopes,
    };

    let discovery = oidc::discover(&state.client, &issuer_url)
        .await
        .map_err(|e| e.to_string())?;
    let pkce = oidc::generate_pkce();
    let auth_url = oidc::build_authorization_url(&discovery, &config, &pkce)
        .map_err(|e| e.to_string())?;

    let state_param = pkce.state.clone();
    state.pending_oidc.insert(
        &fort,
        PendingOidcLogin {
            config,
            discovery,
            pkce,
            pylon_url: Some(fort_url),
        },
    );

    Ok(StartOidcResponse {
        auth_url,
        state: state_param,
    })
}

/// Tauri command: start an OIDC PKCE login flow and return the authorization URL to open in a browser / Custom Tab.
#[tauri::command]
pub async fn start_oidc_login(
    state: State<'_, AppState>,
    fort: String,
    server_url: String,
    issuer_url: String,
    client_id: String,
    redirect_uri: String,
) -> Result<StartOidcResponse, String> {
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

    let discovery = oidc::discover(&state.client, &issuer_url)
        .await
        .map_err(|e| e.to_string())?;
    let pkce = oidc::generate_pkce();
    let auth_url = oidc::build_authorization_url(&discovery, &config, &pkce)
        .map_err(|e| e.to_string())?;

    let state_param = pkce.state.clone();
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

/// Tauri command: finish OIDC PKCE callback, exchange code for tokens, and exchange for a Sharkfin session.
#[tauri::command]
pub async fn complete_oidc_callback(
    state: State<'_, AppState>,
    fort: String,
    callback_url: String,
) -> Result<CompleteOidcResponse, String> {
    let pending = state
        .pending_oidc
        .take(&fort)
        .ok_or_else(|| "No pending OIDC login for this fort. Please start sign-in again.".to_string())?;

    let code = oidc::parse_callback_url(&callback_url, &pending.pkce.state)
        .map_err(|e| e.to_string())?;

    let oidc_tokens = oidc::exchange_code(
        &state.client,
        &pending.discovery,
        &pending.config,
        &pending.pkce.verifier,
        &code,
    )
    .await
    .map_err(|e| e.to_string())?;

    let (server_url, session_token, expires_at, identity, notification_url) =
        if let Some(ref pylon_url) = pending.pylon_url {
            let services = oidc::fetch_fort_services(&state.client, pylon_url, &oidc_tokens)
                .await
                .map_err(|e| e.to_string())?;
            state.set_discovered_services(&fort, services.clone());

            let sharkfin_url = services
                .iter()
                .find(|s| s.name == "sharkfin" || s.notification_path.is_some())
                .map(|s| s.base_url.trim_end_matches('/').to_string())
                .filter(|u| !u.is_empty());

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
                    .ok_or_else(|| "OIDC response did not include an access or ID token".to_string())?;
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
        Ok(Some(val)) => {
            let status: oidc::SharkfinSessionStatus =
                serde_json::from_value(val).unwrap_or(oidc::SharkfinSessionStatus {
                    auth_method: None,
                    expires_at: stored.expires_at.clone(),
                    identity: None,
                });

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
pub async fn oidc_logout(state: State<'_, AppState>, fort: String) -> Result<(), String> {
    if let Ok(Some(mut stored)) = state.store.get_oidc_session(&fort).await {
        if let Some(token) = stored.session_token.take().filter(|t| !t.is_empty()) {
            let _ = oidc::revoke_sharkfin_session(&state.client, &stored.server_url, &token).await;
        }
        stored.expires_at = None;
        stored.identity_json = None;
        state
            .store
            .upsert_oidc_session(&stored)
            .await
            .map_err(|e| e.to_string())?;
    }
    state.tokens.remove(&fort);
    state.clear_discovered_services(&fort);
    Ok(())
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
        assert!(validate_endpoint_url("ftp://chat.example.com", "server_url").is_err());
    }
}
