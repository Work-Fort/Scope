//! Desktop `proxy_http` passes Hive's synced user preferences API
//! (`/v1/me/preferences[/{ns}]`) through verbatim, both directly (OIDC fort
//! session) and through `scope-server`: methods, `application/merge-patch+json`,
//! `If-Match`, `If-None-Match`, `ETag` and the `304` / `412` / `204` statuses.

use super::*;
use axum::body::Body;
use axum::extract::Request;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::json;
use std::sync::Mutex as StdMutex;

const NS: &str = "/v1/me/preferences/sharkfin";

#[derive(Default, Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    content_type: Option<String>,
    if_match: Option<String>,
    if_none_match: Option<String>,
    authorization: Option<String>,
    body: String,
}

/// A Hive-like preferences namespace at revision 3, mounted at `prefix`.
async fn hive(prefix: &'static str) -> (String, Arc<StdMutex<Seen>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(StdMutex::new(Seen::default()));
    let s = seen.clone();
    let app = Router::new().fallback(any(move |req: Request| {
        let s = s.clone();
        async move {
            let (parts, body) = req.into_parts();
            let bytes = axum::body::to_bytes(body, 1 << 20).await.unwrap();
            let h = |n: &str| {
                parts
                    .headers
                    .get(n)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            };
            let seen = Seen {
                method: parts.method.to_string(),
                path: parts.uri.path().to_string(),
                content_type: h("content-type"),
                if_match: h("if-match"),
                if_none_match: h("if-none-match"),
                authorization: h("authorization"),
                body: String::from_utf8_lossy(&bytes).into_owned(),
            };
            *s.lock().unwrap() = seen.clone();
            if seen.path.strip_prefix(prefix) != Some(NS) {
                return Response::builder().status(404).body(Body::empty()).unwrap();
            }
            let doc = |rev: u64| {
                json!({"namespace": "sharkfin", "value": {"a": 1}, "revision": rev}).to_string()
            };
            let reply = |status: u16, etag: &str, body: String| {
                Response::builder()
                    .status(status)
                    .header("content-type", "application/json")
                    .header("etag", etag)
                    .body(Body::from(body))
                    .unwrap()
            };
            match seen.method.as_str() {
                "GET" if seen.if_none_match.as_deref() == Some("\"3\"") => Response::builder()
                    .status(304)
                    .header("etag", "\"3\"")
                    .body(Body::empty())
                    .unwrap(),
                "GET" => reply(200, "\"3\"", doc(3)),
                "PATCH" | "PUT" => match seen.if_match.as_deref() {
                    Some(rev) if rev != "\"3\"" => reply(412, "\"3\"", "{}".into()),
                    _ => reply(200, "\"4\"", doc(4)),
                },
                "DELETE" => Response::builder().status(204).body(Body::empty()).unwrap(),
                _ => Response::builder().status(405).body(Body::empty()).unwrap(),
            }
        }
    }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, seen)
}

struct Harness {
    state: AppState,
    seen: Arc<StdMutex<Seen>>,
    _dir: tempfile::TempDir,
}

/// Reaches Hive directly with an OIDC session, or through a `scope-server`
/// stand-in (which sees the full `/forts/default/api/hive/...` path).
async fn harness(direct: bool) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    let (backend, seen) = hive(if direct {
        ""
    } else {
        "/forts/default/api/hive"
    })
    .await;
    let api_base = if direct {
        "http://127.0.0.1:9".to_string()
    } else {
        backend.clone()
    };
    let state = AppState::new(&api_base, store, dir.path().to_path_buf());
    if direct {
        let service = serde_json::from_value(json!({
            "name": "hive", "label": "Hive", "route": "/hive",
            "base_url": backend, "ui": true, "connected": true
        }))
        .unwrap();
        state.set_discovered_services("default", vec![service]);
        let session = serde_json::from_value(json!({
            "fort_name": "default", "server_url": "http://127.0.0.1:9",
            "issuer_url": backend, "pylon_url": backend, "client_id": "c", "redirect_uri": "r",
            "oidc_token": "oidc", "oidc_refresh_token": "r1"
        }))
        .unwrap();
        state.store.upsert_oidc_session(&session).await.unwrap();
    } else {
        state.tokens.set(
            "default",
            FortTokens {
                jwt: "fort-jwt".into(),
                refresh_token: String::new(),
                expiry: Instant::now() + Duration::from_secs(3600),
                auth_url: backend.clone(),
            },
        );
    }
    Harness {
        state,
        seen,
        _dir: dir,
    }
}

const PATH: &str = "/forts/default/api/hive/v1/me/preferences/sharkfin";

/// Like the `proxy_http` command: page headers in, end-to-end headers out.
async fn proxy_http_like(
    h: &Harness,
    method: &str,
    body: Option<&str>,
    content_type: Option<&str>,
    headers: &[(&str, &str)],
) -> (u16, Vec<(String, String)>) {
    let headers = proxy_http_request_headers(
        content_type.map(str::to_string),
        Some(
            headers
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        ),
    );
    let resp = proxy_with_refresh(
        &h.state,
        method,
        PATH,
        None,
        body.map(|b| b.as_bytes().to_vec()),
        &headers,
    )
    .await
    .unwrap();
    (resp.status, passthrough_response_headers(&resp.headers))
}

fn get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

#[test]
fn request_headers_keep_conditionals_and_drop_credentials() {
    let out = proxy_http_request_headers(
        Some("application/merge-patch+json".into()),
        Some(vec![
            ("If-Match".into(), "\"3\"".into()),
            ("If-None-Match".into(), "\"2\"".into()),
            ("Content-Type".into(), "text/plain".into()),
            ("Authorization".into(), "Bearer page".into()),
            ("Cookie".into(), "a=b".into()),
            ("Connection".into(), "close".into()),
        ]),
    );
    assert_eq!(
        out,
        vec![
            ("If-Match".to_string(), "\"3\"".to_string()),
            ("If-None-Match".to_string(), "\"2\"".to_string()),
            (
                "Content-Type".to_string(),
                "application/merge-patch+json".to_string()
            ),
        ]
    );
    // Without an explicit content type the page's own is kept.
    assert_eq!(
        proxy_http_request_headers(None, Some(vec![("Content-Type".into(), "a/b".into())])),
        vec![("Content-Type".to_string(), "a/b".to_string())]
    );
    assert!(proxy_http_request_headers(None, None).is_empty());
}

#[tokio::test]
async fn patch_with_if_match_and_etag_round_trips() {
    for direct in [true, false] {
        let h = harness(direct).await;
        let (status, headers) = proxy_http_like(
            &h,
            "PATCH",
            Some(r#"{"b":null}"#),
            Some("application/merge-patch+json"),
            &[("If-Match", "\"3\"")],
        )
        .await;
        assert_eq!(status, 200, "direct={direct}");
        assert_eq!(get(&headers, "etag"), Some("\"4\""), "direct={direct}");
        let seen = h.seen.lock().unwrap().clone();
        assert_eq!(seen.method, "PATCH");
        assert_eq!(
            seen.content_type.as_deref(),
            Some("application/merge-patch+json")
        );
        assert_eq!(seen.if_match.as_deref(), Some("\"3\""));
        assert_eq!(seen.body, r#"{"b":null}"#);
        let want = if direct {
            "Bearer oidc"
        } else {
            "Bearer fort-jwt"
        };
        assert_eq!(seen.authorization.as_deref(), Some(want));
    }
}

#[tokio::test]
async fn stale_if_match_412_put_and_delete_pass_through() {
    for direct in [true, false] {
        let h = harness(direct).await;
        let (status, headers) = proxy_http_like(
            &h,
            "PATCH",
            Some("{}"),
            Some("application/merge-patch+json"),
            &[("If-Match", "\"1\"")],
        )
        .await;
        assert_eq!(status, 412, "direct={direct}");
        assert_eq!(get(&headers, "etag"), Some("\"3\""));

        let (status, _) =
            proxy_http_like(&h, "PUT", Some("{}"), Some("application/json"), &[]).await;
        assert_eq!(status, 200);
        assert_eq!(h.seen.lock().unwrap().method, "PUT");

        let (status, _) = proxy_http_like(&h, "DELETE", None, None, &[]).await;
        assert_eq!(status, 204);
        assert_eq!(h.seen.lock().unwrap().method, "DELETE");
    }
}

#[tokio::test]
async fn if_none_match_304_passes_through() {
    // GETs come from the custom protocol, which forwards with the same filters.
    for direct in [true, false] {
        let h = harness(direct).await;
        let headers = forwardable_request_headers([("If-None-Match", b"\"3\"".as_slice())]);
        let resp = proxy_with_refresh(&h.state, "GET", PATH, None, None, &headers)
            .await
            .unwrap();
        assert_eq!(resp.status, 304, "direct={direct}");
        let out = passthrough_response_headers(&resp.headers);
        assert_eq!(get(&out, "etag"), Some("\"3\""));
        assert_eq!(
            h.seen.lock().unwrap().if_none_match.as_deref(),
            Some("\"3\"")
        );
    }
}
