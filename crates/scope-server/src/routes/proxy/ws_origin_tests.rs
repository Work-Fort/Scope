//! A WebSocket to a service opens for Scope's own page only.

use super::session_token_tests::setup_state;
use std::sync::atomic::Ordering;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Error};

const EVIL: &str = "https://evil.example";

/// The status of an upgrade with Alice's cookie.
async fn upgrade(scope: &str, path: &str, headers: &[(&'static str, &str)]) -> u16 {
    let url = scope.replacen("http", "ws", 1);
    let mut req = format!("{url}/forts/default/{path}")
        .into_client_request()
        .unwrap();
    let cookie = "better-auth.session_token=alice";
    for (k, v) in [("cookie", cookie)].iter().chain(headers) {
        req.headers_mut().append(*k, v.parse().unwrap());
    }
    match tokio_tungstenite::connect_async(req).await {
        Ok((_, resp)) => resp.status().as_u16(),
        Err(Error::Http(resp)) => {
            let body = resp.body().as_deref().unwrap_or_default();
            assert_eq!(body, b"not a request of the app's own page", "{path}");
            resp.status().as_u16()
        }
        Err(e) => panic!("{path}: {e}"),
    }
}

#[tokio::test]
async fn other_origins_are_refused_before_the_token_exchange() {
    let (scope, exchanges, _) = setup_state().await;
    let own = scope.as_str();
    let refused: &[&[(&'static str, &str)]] = &[
        &[],
        &[("sec-fetch-site", "same-origin")],
        &[("origin", EVIL)],
        &[("origin", EVIL), ("sec-fetch-site", "same-origin")],
        &[("origin", "null")],
        &[("origin", "http://127.0.0.1:1")],
        &[("origin", own), ("sec-fetch-site", "same-site")],
        &[("origin", own), ("sec-fetch-site", "cross-site")],
        &[("origin", own), ("origin", EVIL)],
    ];
    // A service that doesn't exist answers alike: nothing was looked up.
    for path in ["api/echo/ws", "ws/echo/ws", "api/auth/ws", "ws/none/ws"] {
        for headers in refused {
            let status = upgrade(&scope, path, headers).await;
            assert_eq!(status, 403, "{path} {headers:?}");
        }
    }
    // The backend is dialed after the upgrade only, and there was none.
    assert_eq!(exchanges.load(Ordering::SeqCst), 0);

    for path in ["api/echo/ws", "ws/echo/ws"] {
        for site in [None, Some(("sec-fetch-site", "same-origin"))] {
            let headers: Vec<_> = [("origin", own)].into_iter().chain(site).collect();
            assert_eq!(upgrade(&scope, path, &headers).await, 101, "{path}");
        }
    }
    assert_eq!(exchanges.load(Ordering::SeqCst), 1);
}
