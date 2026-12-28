//! Passport JWTs cached by scope-server.
//!
//! A request only ever gets the token exchanged from its own cookie: entries
//! are keyed by fort plus a hash of the `Cookie` header sent to Passport.
//! Notification streams use the token of their user's own session. Discovery
//! polling has no user behind it: it uses a separate background token per fort,
//! which is never handed to a request or a notification stream.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

/// How long a token is cached (Passport's JWT lifetime).
const TOKEN_LIFETIME: Duration = Duration::from_secs(15 * 60);
/// A token this close to expiry is not used.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
/// Most sessions kept at once; the one closest to expiry makes room.
const MAX_SESSIONS: usize = 10_000;

#[derive(Clone)]
struct CachedToken {
    jwt: String,
    expiry: Instant,
}

impl CachedToken {
    fn is_fresh(&self, now: Instant) -> bool {
        self.expiry > now + EXPIRY_MARGIN
    }
}

/// Fort name and SHA-256 of the cookie; the raw cookie is not kept.
type SessionKey = (String, [u8; 32]);

fn session_key(fort: &str, cookie: &str) -> SessionKey {
    (fort.to_string(), Sha256::digest(cookie.as_bytes()).into())
}

#[derive(Default)]
pub struct TokenCache {
    sessions: HashMap<SessionKey, CachedToken>,
    background: HashMap<String, CachedToken>,
}

impl TokenCache {
    /// The unexpired token exchanged from exactly this cookie, if any.
    pub fn session(&mut self, fort: &str, cookie: &str) -> Option<String> {
        self.session_at(fort, cookie, Instant::now())
    }

    fn session_at(&mut self, fort: &str, cookie: &str, now: Instant) -> Option<String> {
        let token = self
            .sessions
            .get(&session_key(fort, cookie))
            .filter(|t| t.is_fresh(now))?
            .clone();
        self.offer_background(fort, &token, now);
        Some(token.jwt)
    }

    /// Caches the token exchanged from this cookie.
    pub fn insert(&mut self, fort: &str, cookie: &str, jwt: &str) {
        self.insert_at(fort, cookie, jwt, Instant::now());
    }

    fn insert_at(&mut self, fort: &str, cookie: &str, jwt: &str, now: Instant) {
        let key = session_key(fort, cookie);
        self.sessions.retain(|_, t| t.is_fresh(now));
        if self.sessions.len() >= MAX_SESSIONS && !self.sessions.contains_key(&key) {
            let oldest = self
                .sessions
                .iter()
                .min_by_key(|(_, t)| t.expiry)
                .map(|(k, _)| k.clone());
            if let Some(oldest) = oldest {
                self.sessions.remove(&oldest);
            }
        }
        let token = CachedToken {
            jwt: jwt.to_string(),
            expiry: now + TOKEN_LIFETIME,
        };
        self.offer_background(fort, &token, now);
        self.sessions.insert(key, token);
    }

    /// Makes `token` the fort's background token unless it has a fresh one.
    fn offer_background(&mut self, fort: &str, token: &CachedToken, now: Instant) {
        if !self.background.get(fort).is_some_and(|t| t.is_fresh(now)) {
            self.background.insert(fort.to_string(), token.clone());
        }
    }

    /// The fort's background token, possibly expired. Only for work that no
    /// request asked for: never use it to answer a request.
    pub fn background(&self, fort: &str) -> Option<String> {
        self.background.get(fort).map(|t| t.jwt.clone())
    }

    /// Drops the tokens exchanged from this cookie, on any fort: its session ended
    /// or a service refused them. If a fort's background token came from it, one
    /// of another session takes over, so discovery goes on for everybody else.
    pub fn forget(&mut self, cookie: &str) {
        let hash = session_key("", cookie).1;
        let now = Instant::now();
        let forgotten = self.sessions.extract_if(|(_, h), _| *h == hash);
        for ((fort, _), token) in forgotten.collect::<Vec<_>>() {
            if self
                .background
                .get(&fort)
                .is_none_or(|b| b.jwt != token.jwt)
            {
                continue;
            }
            let others = self.sessions.iter().filter(|((f, _), _)| *f == fort);
            let next = others.map(|(_, t)| t).filter(|t| t.is_fresh(now));
            match next.max_by_key(|t| t.expiry).cloned() {
                Some(next) => self.background.insert(fort, next),
                None => self.background.remove(&fort),
            };
        }
    }

    /// Drops the fort's background token after Pylon refused it, and the
    /// session entry it came from, so that session exchanges a new one.
    pub fn reject_background(&mut self, fort: &str) {
        if let Some(rejected) = self.background.remove(fort) {
            self.sessions
                .retain(|(f, _), t| f != fort || t.jwt != rejected.jwt);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_belong_to_one_cookie_and_fort() {
        let mut c = TokenCache::default();
        c.insert("f", "s=a", "jwt-a");
        c.insert("f", "s=b", "jwt-b");
        assert_eq!(c.session("f", "s=a").as_deref(), Some("jwt-a"));
        assert_eq!(c.session("f", "s=b").as_deref(), Some("jwt-b"));
        assert_eq!(c.session("f", "s=c"), None);
        assert_eq!(c.session("other", "s=a"), None);
    }

    #[test]
    fn expires_a_minute_early_and_evicts() {
        let mut c = TokenCache::default();
        let t0 = Instant::now();
        c.insert_at("f", "s=a", "jwt-a", t0);
        let before = t0 + Duration::from_secs(14 * 60 - 1);
        let after = t0 + Duration::from_secs(14 * 60);
        assert!(c.session_at("f", "s=a", before).is_some());
        assert!(c.session_at("f", "s=a", after).is_none());
        c.insert_at("f", "s=b", "jwt-b", after);
        assert_eq!(c.sessions.len(), 1);
        assert_eq!(c.background("f").as_deref(), Some("jwt-b"));
    }

    #[test]
    fn drops_the_oldest_session_when_full() {
        let mut c = TokenCache::default();
        let t0 = Instant::now();
        for i in 0..=MAX_SESSIONS {
            let now = t0 + Duration::from_millis(i as u64);
            c.insert_at("f", &format!("s={i}"), "jwt", now);
        }
        assert_eq!(c.sessions.len(), MAX_SESSIONS);
        assert!(c.session("f", "s=0").is_none());
        assert!(c.session("f", "s=1").is_some());
    }

    #[test]
    fn background_token_is_kept_until_rejected_then_refilled() {
        let mut c = TokenCache::default();
        c.insert("f", "s=a", "jwt-a");
        c.insert("f", "s=b", "jwt-b");
        assert_eq!(c.background("f").as_deref(), Some("jwt-a"));
        c.reject_background("f");
        assert_eq!(c.background("f"), None);
        assert_eq!(c.session("f", "s=a"), None);
        assert_eq!(c.session("f", "s=b").as_deref(), Some("jwt-b"));
        assert_eq!(c.background("f").as_deref(), Some("jwt-b"));
    }

    #[test]
    fn forgets_every_token_of_one_cookie() {
        let mut c = TokenCache::default();
        c.insert("f", "s=a", "jwt-a");
        c.insert("g", "s=a", "jwt-a2");
        c.insert("f", "s=b", "jwt-b");
        c.forget("s=a");
        assert_eq!(c.session("f", "s=a"), None);
        assert_eq!(c.session("g", "s=a"), None);
        assert_eq!(c.background("f").as_deref(), Some("jwt-b"));
        assert_eq!(c.background("g"), None);
        assert_eq!(c.session("f", "s=b").as_deref(), Some("jwt-b"));
    }
}
