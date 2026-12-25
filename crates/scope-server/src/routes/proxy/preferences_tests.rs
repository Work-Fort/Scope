//! The `/forts/{fort}/api/{*rest}` proxy passes Hive's synced user preferences
//! API (`/v1/me/preferences[/{ns}]`) through verbatim: methods (`GET`, `PATCH`,
//! `PUT`, `DELETE`), `Content-Type: application/merge-patch+json`, `ETag`,
//! `If-None-Match`, `If-Match`, and the `304` / `412` / `204` statuses.

use super::proxy_handler;
use crate::state::AppState;
use axum::{
    body::Body,
    extract::Request,
    http::HeaderMap,
    response::Response,
    routing::{any, get},
    Router,
};
use futures_util::StreamExt;
use scope_core::infra::proxy::ProxyHandler;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};

const NS_PATH: &str = "/forts/default/api/hive/v1/me/preferences/sharkfin";
const LIST_PATH: &str = "/forts/default/api/hive/v1/me/preferences";
const LIST_ETAG: &str = "\"list-7\"";

/// What the stub Hive saw on its last request.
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

fn header(h: &HeaderMap, name: &str) -> Option<String> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// The session the cached `fort-jwt` belongs to; sent with every request.
const SESSION_COOKIE: &str = "better-auth.session_token=fort";

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// A Hive-like preferences namespace at revision 3.
async fn hive_handler(seen: Arc<Mutex<Seen>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let mut stream = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(Ok(chunk)) = stream.next().await {
        bytes.extend_from_slice(&chunk);
    }
    let h = &parts.headers;
    let s = Seen {
        method: parts.method.to_string(),
        path: parts.uri.path().to_string(),
        content_type: header(h, "content-type"),
        if_match: header(h, "if-match"),
        if_none_match: header(h, "if-none-match"),
        authorization: header(h, "authorization"),
        body: String::from_utf8_lossy(&bytes).into_owned(),
    };
    *seen.lock().await = s.clone();

    let doc = |rev: u64| {
        format!(
            r#"{{"namespace":"sharkfin","value":{{"a":1}},"revision":{rev},"updated_at":"2026-12-19T00:00:00Z"}}"#
        )
    };
    let json = |status: u16, etag: &str, body: String| {
        Response::builder()
            .status(status)
            .header("content-type", "application/json")
            .header("etag", etag)
            .body(Body::from(body))
            .unwrap()
    };
    if s.path == "/v1/me/preferences" {
        if s.if_none_match.as_deref() == Some(LIST_ETAG) {
            return Response::builder()
                .status(304)
                .header("etag", LIST_ETAG)
                .body(Body::empty())
                .unwrap();
        }
        return json(200, LIST_ETAG, r#"{"preferences":{}}"#.into());
    }
    match s.method.as_str() {
        "GET" if s.if_none_match.as_deref() == Some("\"3\"") => Response::builder()
            .status(304)
            .header("etag", "\"3\"")
            .body(Body::empty())
            .unwrap(),
        "GET" => json(200, "\"3\"", doc(3)),
        "PATCH" | "PUT" => match s.if_match.as_deref() {
            Some(rev) if rev != "\"3\"" => {
                json(412, "\"3\"", r#"{"error":"precondition failed"}"#.into())
            }
            _ => json(200, "\"4\"", doc(4)),
        },
        "DELETE" => Response::builder().status(204).body(Body::empty()).unwrap(),
        _ => Response::builder().status(405).body(Body::empty()).unwrap(),
    }
}

async fn setup() -> (String, Arc<Mutex<Seen>>) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s = seen.clone();
    let hive = serve(
        Router::new()
            .route(
                "/v1/me/preferences",
                get({
                    let s = s.clone();
                    move |req: Request| hive_handler(s.clone(), req)
                }),
            )
            .route(
                "/v1/me/preferences/{ns}",
                any(move |req: Request| hive_handler(s.clone(), req)),
            ),
    )
    .await;

    let store = scope_core::open_store(":memory:").await.unwrap();
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    let mut svcs: Vec<scope_core::domain::TrackedService> = serde_json::from_value(serde_json::json!([
        { "name": "hive", "label": "Hive", "route": "/hive", "base_url": hive, "ui": true, "connected": true }
    ]))
    .unwrap();
    svcs.iter_mut().for_each(|s| s.from_pylon = true);
    discovery.set_services(svcs).await;
    let mut tokens = crate::tokens::TokenCache::default();
    tokens.insert("default", SESSION_COOKIE, "fort-jwt");
    let state = Arc::new(AppState {
        store,
        discovery,
        notify_tx: broadcast::channel(4).0,
        read_tx: broadcast::channel(4).0,
        services_tx: broadcast::channel(4).0,
        badges: Default::default(),
        badge_tx: broadcast::channel(4).0,
        proxy: ProxyHandler::new(),
        tokens: Mutex::new(tokens),
        passport_urls: Mutex::new(HashMap::new()),
        metrics: Default::default(),
    });
    let app = Router::new()
        .route("/forts/{fort}/api/{*rest}", any(proxy_handler))
        .with_state(state);
    (serve(app).await, seen)
}

fn client() -> reqwest::Client {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("cookie", SESSION_COOKIE.parse().unwrap());
    reqwest::Client::builder()
        .no_gzip()
        .default_headers(headers)
        .build()
        .unwrap()
}

fn etag(resp: &reqwest::Response) -> Option<String> {
    resp.headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

#[tokio::test]
async fn patch_merge_patch_with_if_match_round_trips() {
    let (scope, seen) = setup().await;
    let resp = client()
        .patch(format!("{scope}{NS_PATH}"))
        .header("content-type", "application/merge-patch+json")
        .header("if-match", "\"3\"")
        .body(r#"{"a":1,"b":null}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(etag(&resp).as_deref(), Some("\"4\""));
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["revision"], 4);

    let s = seen.lock().await.clone();
    assert_eq!(s.method, "PATCH");
    assert_eq!(s.path, "/v1/me/preferences/sharkfin");
    assert_eq!(
        s.content_type.as_deref(),
        Some("application/merge-patch+json")
    );
    assert_eq!(s.if_match.as_deref(), Some("\"3\""));
    assert_eq!(s.authorization.as_deref(), Some("Bearer fort-jwt"));
    assert_eq!(s.body, r#"{"a":1,"b":null}"#);
}

#[tokio::test]
async fn stale_if_match_412_passes_through_with_etag() {
    let (scope, _) = setup().await;
    let resp = client()
        .patch(format!("{scope}{NS_PATH}"))
        .header("content-type", "application/merge-patch+json")
        .header("if-match", "\"1\"")
        .body(r#"{"a":2}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 412);
    assert_eq!(etag(&resp).as_deref(), Some("\"3\""));
}

#[tokio::test]
async fn put_full_replace_passes_through() {
    let (scope, seen) = setup().await;
    let resp = client()
        .put(format!("{scope}{NS_PATH}"))
        .header("content-type", "application/json")
        .body(r#"{"a":1}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(etag(&resp).as_deref(), Some("\"4\""));
    assert_eq!(seen.lock().await.method, "PUT");
}

#[tokio::test]
async fn delete_204_passes_through() {
    let (scope, seen) = setup().await;
    let resp = client()
        .delete(format!("{scope}{NS_PATH}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);
    assert_eq!(seen.lock().await.method, "DELETE");
}

#[tokio::test]
async fn if_none_match_304_passes_through_for_namespace_and_list() {
    let (scope, seen) = setup().await;
    let resp = client()
        .get(format!("{scope}{NS_PATH}"))
        .header("if-none-match", "\"3\"")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 304);
    assert_eq!(etag(&resp).as_deref(), Some("\"3\""));

    let resp = client()
        .get(format!("{scope}{LIST_PATH}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(etag(&resp).as_deref(), Some(LIST_ETAG));

    let resp = client()
        .get(format!("{scope}{LIST_PATH}"))
        .header("if-none-match", LIST_ETAG)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 304);
    assert_eq!(etag(&resp).as_deref(), Some(LIST_ETAG));
    assert_eq!(seen.lock().await.if_none_match.as_deref(), Some(LIST_ETAG));
}
