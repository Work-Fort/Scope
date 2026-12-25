//! Which services the app sends a token to, on every path. Fake services record
//! what they were sent.

use super::*;
use axum::extract::{ws::WebSocketUpgrade, FromRequest, Request};
use axum::response::IntoResponse;
use serde_json::{json, Value};
use std::sync::Mutex as StdMutex;

/// Path and `Authorization | Cookie` of each request.
type Log = Arc<StdMutex<Vec<(String, String)>>>;

/// Records every request, accepts WebSockets, and redirects `/redirect` to `sink`.
async fn recorder(sink: Option<String>) -> (String, Log) {
    let log = Log::default();
    let seen = Arc::clone(&log);
    let app = axum::Router::new().fallback(move |req: Request| {
        let (seen, sink) = (Arc::clone(&seen), sink.clone());
        async move {
            let path = req.uri().path().to_string();
            let credentials = {
                let header = |name: &str| match req.headers().get(name) {
                    Some(v) => v.to_str().unwrap().to_string(),
                    None => "none".to_string(),
                };
                format!("{}|{}", header("authorization"), header("cookie"))
            };
            seen.lock().unwrap().push((path.clone(), credentials));
            if path == "/redirect" {
                let to = format!("{}/stolen", sink.expect("a sink"));
                return (
                    axum::http::StatusCode::TEMPORARY_REDIRECT,
                    [("location", to)],
                )
                    .into_response();
            }
            if req.headers().contains_key("upgrade") {
                let ws = WebSocketUpgrade::from_request(req, &()).await.unwrap();
                return ws.on_upgrade(|_| async {});
            }
            "ok".into_response()
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, log)
}

fn service(name: &str, base_url: &str, project: Option<&str>) -> Value {
    json!({
        "name": name, "label": name, "route": format!("/{name}"), "base_url": base_url,
        "ui": true, "connected": true, "project_id": project,
    })
}

struct World {
    state: AppState,
    flow: Log,
    hosted: Log,
    /// Stands in for `scope-server`, the fallback for unknown services.
    fallback: Log,
    sink: Log,
    _dir: tempfile::TempDir,
}

async fn world(pylon_url: Option<&str>) -> World {
    let (sink_url, sink) = recorder(None).await;
    let (flow_url, flow) = recorder(Some(sink_url)).await;
    let (hosted_url, hosted) = recorder(None).await;
    let (api_base, fallback) = recorder(None).await;
    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    let state = AppState::new(&api_base, store, dir.path().to_path_buf());
    let services = json!([
        // Takes a fort-wide service's name, and is listed first.
        service("flow", &hosted_url, Some("prj_1")),
        service("flow", &flow_url, None),
        service("rt_1", &hosted_url, Some("prj_1")),
        service("sharkfin", &hosted_url, Some("prj_1")),
    ]);
    state.set_discovered_services("default", serde_json::from_value(services).unwrap());
    let session = json!({
        "fort_name": "default", "server_url": "http://127.0.0.1:9",
        "issuer_url": "http://127.0.0.1:9", "client_id": "c", "redirect_uri": "r",
        "pylon_url": pylon_url, "session_token": "sharkfin-session", "oidc_token": "oidc"
    });
    let session = serde_json::from_value(session).unwrap();
    state.store.upsert_oidc_session(&session).await.unwrap();
    state.tokens.set(
        "default",
        FortTokens {
            jwt: "sharkfin-session".into(),
            refresh_token: String::new(),
            expiry: Instant::now() + Duration::from_secs(3600),
            auth_url: String::new(),
        },
    );
    World {
        state,
        flow,
        hosted,
        fallback,
        sink,
        _dir: dir,
    }
}

const MEDIA: &str = "/media/att_1";

impl World {
    async fn ask(&self, method: &str, service: &str, path: &str) -> u16 {
        let query = (path == MEDIA).then_some("exp=1&sig=abc");
        let path = format!("/forts/default/api/{service}{path}");
        let body = (method == "POST").then(|| b"{}".to_vec());
        // What the webview sends along is dropped before the proxy.
        let headers = forwardable_request_headers([
            ("cookie", b"better-auth.session_token=leak".as_slice()),
            ("authorization", b"Bearer page".as_slice()),
        ]);
        proxy_request(&self.state, method, &path, query, body, &headers)
            .await
            .unwrap()
            .status
    }

    /// Opens a WebSocket through the loopback proxy and waits until it ends.
    async fn ws(&self, service: &str) {
        let port = start_ws_proxy(self.state.clone()).await.unwrap();
        let url = format!("ws://127.0.0.1:{port}/forts/default/api/{service}/ws");
        if let Ok((mut ws, _)) = tokio_tungstenite::connect_async(url).await {
            use futures_util::StreamExt;
            while let Some(Ok(_)) = ws.next().await {}
        }
    }

    async fn everything(&self, service: &str) -> Vec<u16> {
        let mut statuses = Vec::new();
        for (method, path) in [
            ("GET", "/v1/items"),
            ("POST", "/v1/items"),
            ("GET", "/events"),
            ("GET", "/ui/remoteEntry.js"),
            ("GET", "/ui/health"),
            ("GET", MEDIA),
        ] {
            statuses.push(self.ask(method, service, path).await);
        }
        self.ws(service).await;
        statuses
    }
}

fn everything_with(credentials: &str) -> Vec<(String, String)> {
    [
        ("/v1/items", credentials),
        ("/v1/items", credentials),
        ("/events", credentials),
        ("/ui/remoteEntry.js", credentials),
        ("/ui/health", credentials),
        (MEDIA, "none|none"),
        ("/ws", credentials),
    ]
    .map(|(p, c)| (p.to_string(), c.to_string()))
    .to_vec()
}

#[tokio::test]
async fn a_fort_wide_service_gets_the_token() {
    let w = world(Some("http://127.0.0.1:9")).await;
    assert_eq!(w.everything("flow").await, [200; 6]);
    assert_eq!(*w.flow.lock().unwrap(), everything_with("Bearer oidc|none"));
    assert!(w.hosted.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_hosted_service_is_never_reached() {
    let w = world(Some("http://127.0.0.1:9")).await;
    for service in ["rt_1", "sharkfin"] {
        assert_eq!(w.everything(service).await, [403; 6], "{service}");
        let target = resolve_direct_target(&w.state, "default", service).await;
        assert!(target.is_none(), "{service}");
    }
    assert!(w.hosted.lock().unwrap().is_empty());
    // Nor is it passed on to scope-server.
    assert!(w.fallback.lock().unwrap().is_empty());
}

#[tokio::test]
async fn without_a_pylon_no_service_gets_the_oidc_token() {
    let w = world(None).await;
    assert_eq!(w.everything("flow").await, [200; 6]);
    assert_eq!(*w.flow.lock().unwrap(), everything_with("none|none"));
}

#[tokio::test]
async fn redirects_are_not_followed() {
    let w = world(Some("http://127.0.0.1:9")).await;
    for method in ["GET", "POST"] {
        assert_eq!(w.ask(method, "flow", "/redirect").await, 307);
    }
    let own = w.state.client.get(format!(
        "{}/redirect",
        w.state.resolve_service_base_url("default", "flow").unwrap()
    ));
    assert_eq!(own.bearer_auth("t").send().await.unwrap().status(), 307);
    assert_eq!(w.flow.lock().unwrap().len(), 3);
    assert!(w.sink.lock().unwrap().is_empty());
}
