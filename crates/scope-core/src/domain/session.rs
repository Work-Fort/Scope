use serde::{Deserialize, Serialize};
use std::time::Instant;

pub struct FortTokens {
    pub jwt: String,
    pub refresh_token: String,
    pub expiry: Instant,
    pub auth_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserInfo {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthState {
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<UserInfo>,
}

/// Persistent OIDC + Sharkfin session config/state per fort (used across restarts
/// and by the Android background notification service).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredOidcSession {
    pub fort_name: String,
    pub server_url: String,
    pub issuer_url: String,
    pub client_id: String,
    pub redirect_uri: String,
    #[serde(default)]
    pub session_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub identity_json: Option<String>,
    #[serde(default)]
    pub last_notification_id: i64,
    #[serde(default)]
    pub pylon_url: Option<String>,
    #[serde(default)]
    pub oidc_token: Option<String>,
    #[serde(default)]
    pub oidc_refresh_token: Option<String>,
}
