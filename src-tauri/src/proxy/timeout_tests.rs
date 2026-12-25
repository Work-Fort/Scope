//! Time limits of buffered requests, checked against a slow stub backend.

use super::*;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde_json::json;
use std::sync::atomic::AtomicUsize;

const TEST_PATH: &str = "/forts/default/api/flow/v1/agent-providers/prv_1/test";
const OTHER_PATH: &str = "/forts/default/api/flow/v1/agent-providers/prv_1";

/// The backend answers after the short limit and well within the long one.
const SHORT: Duration = Duration::from_millis(250);
const BACKEND_DELAY: Duration = Duration::from_millis(750);
const LONG: Duration = Duration::from_secs(30);

struct Stub {
    url: String,
    /// Requests that reached Flow, refused ones included.
    hits: Arc<AtomicUsize>,
}

/// Flow, the sign-in server and Passport in one. Flow refuses the token `stale`
/// at once and answers everything else after [`BACKEND_DELAY`].
async fn stub() -> Stub {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let (seen, issuer) = (hits.clone(), url.clone());
    let app = Router::new()
        .route(
            "/.well-known/openid-configuration",
            get(move || async move {
                Json(json!({
                    "authorization_endpoint": format!("{issuer}/authorize"),
                    "token_endpoint": format!("{issuer}/token"),
                }))
            }),
        )
        .route(
            "/token",
            post(|| async { Json(json!({ "access_token": "fresh" })) }),
        )
        .route(
            "/v1/auth/refresh",
            post(|| async { Json(json!({ "token": "fresh", "refresh_token": "r2" })) }),
        )
        .fallback(any(move |req: Request| {
            let seen = seen.clone();
            async move {
                seen.fetch_add(1, Ordering::SeqCst);
                if req
                    .headers()
                    .get("authorization")
                    .is_some_and(|v| v == "Bearer stale")
                {
                    return StatusCode::UNAUTHORIZED;
                }
                tokio::time::sleep(BACKEND_DELAY).await;
                StatusCode::OK
            }
        }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Stub { url, hits }
}

struct Harness {
    state: AppState,
    _dir: tempfile::TempDir,
}

/// App state that reaches Flow at `backend`: directly with an OIDC session, or
/// through `scope-server` with a Passport token.
async fn harness(backend: &str, direct: bool, token: &str, limits: BufferedTimeouts) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    // A direct route must not fall back to scope-server.
    let api_base = if direct {
        "http://127.0.0.1:9"
    } else {
        backend
    };
    let mut state = AppState::new(api_base, store, dir.path().to_path_buf());
    state.buffered_timeouts = limits;
    if direct {
        let service = serde_json::from_value(json!({
            "name": "flow", "label": "Flow", "route": "/flow",
            "base_url": backend, "ui": true, "connected": true
        }))
        .unwrap();
        state.set_discovered_services("default", vec![service]);
        let session = serde_json::from_value(json!({
            "fort_name": "default", "server_url": "http://127.0.0.1:9",
            "issuer_url": backend, "pylon_url": backend, "client_id": "c", "redirect_uri": "r",
            "oidc_token": token, "oidc_refresh_token": "r1"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&session).await.unwrap();
    } else {
        state.tokens.set(
            "default",
            FortTokens {
                jwt: token.into(),
                refresh_token: "r1".into(),
                expiry: Instant::now() + Duration::from_secs(3600),
                auth_url: backend.into(),
            },
        );
    }
    Harness { state, _dir: dir }
}

const SHORT_NORMAL: BufferedTimeouts = BufferedTimeouts {
    normal: SHORT,
    provider_test: LONG,
};

async fn send(h: &Harness, method: &str, path: &str) -> Result<u16, String> {
    proxy_with_refresh(&h.state, method, path, None, Some(b"{}".to_vec()), &[])
        .await
        .map(|r| r.status)
}

#[test]
fn default_limits() {
    let t = BufferedTimeouts::default();
    assert_eq!(t.for_request("POST", TEST_PATH), Duration::from_secs(120));
    assert_eq!(t.for_request("POST", OTHER_PATH), Duration::from_secs(30));
}

#[test]
fn only_the_provider_test_route_matches() {
    assert!(is_provider_test_request("POST", TEST_PATH));
    for method in ["GET", "HEAD", "PUT", "PATCH", "DELETE", "post"] {
        assert!(!is_provider_test_request(method, TEST_PATH), "{method}");
    }
    for path in [
        OTHER_PATH,
        "/forts/default/api/flow/v1/agent-providers",
        "/forts/default/api/flow/v1/agent-providers/test",
        "/forts/default/api/flow/v1/agent-providers//test",
        "/forts/default/api/flow/v1/agent-providers/prv_1/test/",
        "/forts/default/api/flow/v1/agent-providers/prv_1/tests",
        "/forts/default/api/flow/v1/agent-providers/prv_1/models/test",
        "/forts/default/api/flow/v2/agent-providers/prv_1/test",
        "/forts/default/api/hive/v1/agent-providers/prv_1/test",
        "/api/flow/v1/agent-providers/prv_1/test",
        "/v1/agent-providers/prv_1/test",
    ] {
        assert!(!is_provider_test_request("POST", path), "{path}");
    }
}

#[tokio::test]
async fn slow_answer_succeeds_only_on_the_provider_test() {
    for direct in [true, false] {
        let stub = stub().await;
        let h = harness(&stub.url, direct, "good", SHORT_NORMAL).await;
        assert_eq!(send(&h, "POST", TEST_PATH).await, Ok(200), "{direct}");
        assert!(send(&h, "POST", OTHER_PATH).await.is_err(), "{direct}");
        assert!(send(&h, "PUT", TEST_PATH).await.is_err(), "{direct}");
    }
}

#[tokio::test]
async fn retry_after_a_token_refresh_gets_the_long_limit_too() {
    for direct in [true, false] {
        let stub = stub().await;
        let h = harness(&stub.url, direct, "stale", SHORT_NORMAL).await;
        assert_eq!(send(&h, "POST", TEST_PATH).await, Ok(200), "{direct}");
        assert_eq!(stub.hits.load(Ordering::SeqCst), 2, "{direct}");
    }
}

#[tokio::test]
async fn a_timeout_never_sends_the_request_again() {
    let limits = BufferedTimeouts {
        normal: LONG,
        provider_test: SHORT,
    };
    // (token, requests): `stale` is refused once, then its retry times out.
    for (token, requests) in [("good", 1), ("stale", 2)] {
        for direct in [true, false] {
            let stub = stub().await;
            let h = harness(&stub.url, direct, token, limits).await;
            let result = send(&h, "POST", TEST_PATH).await;
            assert!(result.is_err(), "{token} {direct}: {result:?}");
            // Long enough for a wrong extra request to arrive.
            tokio::time::sleep(SHORT).await;
            let hits = stub.hits.load(Ordering::SeqCst);
            assert_eq!(hits, requests, "{token} {direct}");
        }
    }
}
