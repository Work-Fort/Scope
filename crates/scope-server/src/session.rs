//! Who is calling: the sign-in check behind every route that serves one user's
//! data, and the same-origin check that keeps other sites from using it.

use std::sync::Arc;

use axum::{
    extract::FromRequestParts,
    http::{request::Parts, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use reqwest::Url;
use scope_core::domain::{Owner, Store};

use crate::state::AppState;

/// A signed-in user, as the fort's sign-in service names them. Never built from
/// anything else the client sent.
#[derive(Clone)]
pub struct Caller {
    pub owner: Owner,
    pub role: String,
    /// The `Cookie` header the check was made with.
    pub cookie: String,
}

impl Caller {
    /// The store, limited to this user's rows.
    pub fn store(&self, state: &AppState) -> Arc<dyn Store> {
        state.store.for_owner(self.owner.clone())
    }
}

/// Why nobody is signed in. Neither may be answered with data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denied {
    /// No session, or one that ended.
    SignedOut,
    /// The sign-in service can't tell.
    Unavailable,
}

impl IntoResponse for Denied {
    fn into_response(self) -> Response {
        match self {
            Self::SignedOut => (StatusCode::UNAUTHORIZED, "not signed in"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "can't check the session"),
        }
        .into_response()
    }
}

/// Asks the sign-in service of `fort`, or of the server's own fort (the first)
/// for routes without one, whose session the request's cookie is.
pub async fn authenticate(
    state: &AppState,
    fort: Option<&str>,
    headers: &HeaderMap,
) -> Result<Caller, Denied> {
    let cookie = headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .ok_or(Denied::SignedOut)?;
    authenticate_cookie(state, fort, cookie).await
}

/// [`authenticate`] for a cookie kept from an earlier request.
pub async fn authenticate_cookie(
    state: &AppState,
    fort: Option<&str>,
    cookie: &str,
) -> Result<Caller, Denied> {
    let fort = match fort {
        Some(f) => f.to_string(),
        None => {
            let forts = state.store.list_forts().await.map_err(|e| {
                log::error!("session check: {e}");
                Denied::Unavailable
            })?;
            forts.into_iter().next().ok_or(Denied::Unavailable)?.name
        }
    };
    let auth_url = state.passport_urls.lock().await.get(&fort).cloned();
    let auth_url = auth_url.ok_or(Denied::Unavailable)?;
    let unavailable = |e: reqwest::Error| {
        log::warn!("session check failed: {}", e.without_url());
        Denied::Unavailable
    };
    let resp = state
        .sign_in
        .get(format!("{auth_url}/v1/get-session"))
        // A revoked session must not live on in its signed cache cookie.
        .query(&[("disableCookieCache", "true")])
        .header("cookie", cookie)
        .send()
        .await
        .map_err(unavailable)?;
    let status = resp.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(Denied::SignedOut);
    }
    if !status.is_success() {
        log::warn!("session check failed: sign-in service answered {status}");
        return Err(Denied::Unavailable);
    }
    // `null` when there is no session.
    let body: serde_json::Value = resp.json().await.map_err(unavailable)?;
    if !body["session"].is_object() {
        return Err(Denied::SignedOut);
    }
    let user = &body["user"];
    let owner = user["id"].as_str().and_then(|id| Owner::user(id, &fort));
    Ok(Caller {
        owner: owner.ok_or(Denied::SignedOut)?,
        role: user["role"].as_str().unwrap_or("user").to_string(),
        cookie: cookie.to_string(),
    })
}

/// The caller of a route without a fort. List it before every other argument, so
/// that nothing of the request is read, or answered, for a stranger.
impl FromRequestParts<Arc<AppState>> for Caller {
    type Rejection = Denied;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        authenticate(state, None, &parts.headers).await
    }
}

/// Proof that a request which changes something comes from Scope's own page: the
/// session cookie alone doesn't say so.
pub struct OwnPage;

impl FromRequestParts<Arc<AppState>> for OwnPage {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let has_origin = parts.headers.contains_key("origin");
        let ok = if has_origin {
            is_own_origin(&parts.headers, state.public_origin.as_deref())
        } else {
            // Some browsers leave `Origin` out of same-origin requests.
            parts.headers.contains_key("sec-fetch-site") && !is_cross_site(&parts.headers)
        };
        ok.then_some(Self).ok_or_else(foreign_origin)
    }
}

pub fn foreign_origin() -> Response {
    (StatusCode::FORBIDDEN, "not a request of the app's own page").into_response()
}

/// Browsers say in `Sec-Fetch-Site` where a request comes from; a page can't
/// change it.
fn is_cross_site(headers: &HeaderMap) -> bool {
    headers
        .get_all("sec-fetch-site")
        .iter()
        .any(|site| site.as_bytes() != b"same-origin")
}

/// Whether the request names Scope's own origin in `Origin`: `public_origin` when
/// one is configured, else the host the request was sent to. TLS usually ends
/// before Scope, so only a configured origin also pins the scheme. More than one
/// `Origin` is none.
pub fn is_own_origin(headers: &HeaderMap, public_origin: Option<&str>) -> bool {
    let value = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if is_cross_site(headers) || headers.get_all("origin").iter().count() != 1 {
        return false;
    }
    let Some(origin) = value("origin").and_then(|o| Url::parse(o).ok()) else {
        return false;
    };
    if !matches!(origin.scheme(), "http" | "https") {
        return false;
    }
    let own = match public_origin {
        Some(own) => Url::parse(own).ok(),
        None => value("host").and_then(|h| Url::parse(&format!("{}://{h}", origin.scheme())).ok()),
    };
    own.is_some_and(|own| own.origin() == origin.origin())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(k, v)| (k.parse().unwrap(), v.parse().unwrap()))
            .collect()
    }

    #[test]
    fn origin_must_be_the_requests_own_host() {
        let ok = |origin: &str, host: &str| {
            is_own_origin(&headers(&[("origin", origin), ("host", host)]), None)
        };
        assert!(ok("https://scope.example", "scope.example"));
        assert!(ok("https://scope.example", "scope.example:443"));
        assert!(ok("http://127.0.0.1:16100", "127.0.0.1:16100"));
        assert!(!ok("https://evil.example", "scope.example"));
        assert!(!ok("https://sub.scope.example", "scope.example"));
        assert!(!ok("https://scope.example.evil.example", "scope.example"));
        assert!(!ok("https://scope.example:8443", "scope.example"));
        assert!(!ok("http://127.0.0.1:5000", "127.0.0.1:16100"));
        assert!(!ok("null", "scope.example"));
        assert!(!ok("", "scope.example"));
        assert!(!is_own_origin(&headers(&[("host", "scope.example")]), None));
        assert!(!is_own_origin(
            &headers(&[
                ("origin", "https://scope.example"),
                ("host", "scope.example"),
                ("sec-fetch-site", "same-site"),
            ]),
            None
        ));
    }

    #[test]
    fn repeated_headers_must_all_be_right() {
        let own = ("origin", "https://scope.example");
        let host = ("host", "scope.example");
        let ok = |more: &[(&'static str, &str)]| {
            let mut all = HeaderMap::new();
            for (k, v) in [own, host].iter().chain(more) {
                all.append(*k, v.parse().unwrap());
            }
            is_own_origin(&all, None)
        };
        let same = ("sec-fetch-site", "same-origin");
        assert!(ok(&[same]));
        assert!(!ok(&[("origin", "https://evil.example")]));
        assert!(!ok(&[own]));
        assert!(!ok(&[same, ("sec-fetch-site", "cross-site")]));
    }

    #[test]
    fn a_configured_origin_replaces_the_host_and_pins_the_scheme() {
        let ok = |origin: &str| {
            is_own_origin(
                &headers(&[("origin", origin), ("host", "internal:16100")]),
                Some("https://scope.example"),
            )
        };
        assert!(ok("https://scope.example"));
        assert!(!ok("http://scope.example"));
        assert!(!ok("http://internal:16100"));
    }
}
