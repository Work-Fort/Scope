//! Which credentials reach which backend, on every path. Fake services record
//! what they were sent.

use super::media_tests::serve;
use crate::state::AppState;
use axum::{
    extract::{ws::WebSocketUpgrade, FromRequest, Request},
    http::HeaderMap,
    response::IntoResponse,
    Json, Router,
};
use scope_core::domain::{Fort, TrackedService};
use scope_core::infra::proxy::ProxyHandler;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{broadcast, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

/// What a browser (or a hostile page) sends along.
const COOKIES: &str =
    "theme=dark; better-auth.session_token=alice; better-auth.session_data=origin";
const CLIENT_AUTH: &str = "Bearer from-client";
/// The one cookie the sign-in service gets from the proxy.
const SESSION: &str = "better-auth.session_token=alice";
const TOKEN: &str = "Bearer jwt-alice";

const MEDIA: &str = "media/att_1?exp=1&sig=abc";

/// One request as a fake service saw it.
#[derive(Debug, Clone, PartialEq)]
struct Got {
    path: String,
    authorization: Option<String>,
    cookie: Option<String>,
}

type Log = Arc<StdMutex<Vec<Got>>>;

fn all(h: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<_> = h
        .get_all(name)
        .iter()
        .map(|v| v.to_str().unwrap())
        .collect();
    (!values.is_empty()).then(|| values.join(","))
}

/// A service that records every request. It accepts WebSockets, streams events
/// at `/events`, redirects `/redirect` to `sink`, and as Passport answers
/// `/v1/token` and `/v1/get-session` (with a redirect too if `bounce`).
async fn recorder(sink: Option<String>, bounce: bool) -> (String, Log) {
    let log = Log::default();
    let seen = Arc::clone(&log);
    let app = Router::new().fallback(move |req: Request| {
        let (seen, sink) = (Arc::clone(&seen), sink.clone());
        async move {
            let path = req.uri().path().to_string();
            seen.lock().unwrap().push(Got {
                path: path.clone(),
                authorization: all(req.headers(), "authorization"),
                cookie: all(req.headers(), "cookie"),
            });
            let sign_in = matches!(path.as_str(), "/v1/token" | "/v1/get-session");
            if path == "/redirect" || (bounce && sign_in) {
                let to = format!("{}/stolen", sink.expect("a sink"));
                // 307 keeps the method and body, so it is the worst case.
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
            match path.as_str() {
                "/events" => {
                    ([("content-type", "text/event-stream")], "data: hi\n\n").into_response()
                }
                "/v1/token" => Json(json!({ "token": "jwt-alice" })).into_response(),
                "/v1/get-session" => {
                    Json(json!({ "session": {}, "user": { "id": "u1", "role": "admin" } }))
                        .into_response()
                }
                _ => "ok".into_response(),
            }
        }
    });
    (serve(app).await, log)
}

fn entry(name: &str, base_url: &str, project: Option<&str>) -> Value {
    let mut v = json!({
        "name": name, "label": name, "route": format!("/{name}"),
        "base_url": base_url, "ui": true, "connected": true,
    });
    if let Some(p) = project {
        v["project_id"] = p.into();
    }
    v
}

/// A Scope server in front of fake services: `flow` (fort-wide, from Pylon),
/// `rt_1` (hosted), `auth` (calls itself that), `probed` (not from Pylon), and
/// the real sign-in service.
struct World {
    scope: String,
    flow: Log,
    hosted: Log,
    fake_auth: Log,
    probed: Log,
    passport: Log,
    /// Where every `/redirect` points.
    sink: Log,
}

async fn world(passport_known: bool, passport_bounces: bool) -> World {
    let (sink_url, sink) = recorder(None, false).await;
    let to = || Some(sink_url.clone());
    let (flow_url, flow) = recorder(to(), false).await;
    let (hosted_url, hosted) = recorder(to(), false).await;
    let (fake_url, fake_auth) = recorder(to(), false).await;
    let (probed_url, probed) = recorder(to(), false).await;
    let (passport_url, passport) = recorder(to(), passport_bounces).await;

    let listing = json!({ "services": [
        entry("auth", &fake_url, None),
        entry("flow", &flow_url, None),
        entry("rt_1", &hosted_url, Some("prj_1")),
        // Broken: must not pass for a fort-wide service.
        entry("rt_blank", &hosted_url, Some(" ")),
    ]});
    let pylon = serve(Router::new().fallback(move || async move { Json(listing) })).await;
    let store = scope_core::open_store(":memory:").await.unwrap();
    let fort = Fort {
        name: "acme".into(),
        local: false,
        pylon: Some(pylon),
        services: vec![],
    };
    store.upsert_fort(&fort).await.unwrap();
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    discovery.fetch_from_pylon(&fort, Some("jwt-alice")).await;
    // As if discovery ever held these: a probed service, and a hosted one.
    let mut services = discovery.services().await;
    let mut held: TrackedService =
        serde_json::from_value(entry("rt_held", &hosted_url, Some("prj_1"))).unwrap();
    held.from_pylon = true;
    services.push(held);
    services.push(serde_json::from_value(entry("probed", &probed_url, None)).unwrap());
    discovery.set_services(services).await;

    let mut passport_urls = HashMap::new();
    if passport_known {
        passport_urls.insert("acme".to_string(), passport_url);
    }
    let state = Arc::new(AppState {
        store,
        discovery,
        services_tx: broadcast::channel(4).0,
        users: Default::default(),
        proxy: ProxyHandler::new(),
        tokens: Default::default(),
        passport_urls: Mutex::new(passport_urls),
        sign_in: crate::routes::proxy::sign_in_client(),
        public_origin: None,
        metrics: Default::default(),
    });
    World {
        scope: serve(crate::build_app(state, "no-spa")).await,
        flow,
        hosted,
        fake_auth,
        probed,
        passport,
        sink,
    }
}

fn take(log: &Log) -> Vec<Got> {
    std::mem::take(&mut *log.lock().unwrap())
}

fn got(path: &str, authorization: Option<&str>, cookie: Option<&str>) -> Got {
    Got {
        path: path.into(),
        authorization: authorization.map(Into::into),
        cookie: cookie.map(Into::into),
    }
}

impl World {
    async fn http(&self, method: &str, path: &str, content_type: &str) -> reqwest::Response {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
            .request(method.parse().unwrap(), format!("{}/{path}", self.scope))
            .header("cookie", COOKIES)
            .header("authorization", CLIENT_AUTH)
            .header("content-type", content_type)
            .body(if method == "GET" { "" } else { "{}" })
            .send()
            .await
            .unwrap()
    }

    /// Opens a WebSocket and waits until it ends; an error is a refused one.
    async fn ws(&self, path: &str) -> Result<(), u16> {
        let url = self.scope.replacen("http", "ws", 1);
        let mut req = format!("{url}/{path}").into_client_request().unwrap();
        for (k, v) in [
            ("cookie", COOKIES),
            ("authorization", CLIENT_AUTH),
            ("origin", &self.scope),
        ] {
            req.headers_mut().insert(k, v.parse().unwrap());
        }
        match tokio_tungstenite::connect_async(req).await {
            Ok((mut ws, _)) => {
                while let Some(Ok(_)) = futures_util::StreamExt::next(&mut ws).await {}
                Ok(())
            }
            Err(tokio_tungstenite::tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
            Err(e) => panic!("{e}"),
        }
    }

    /// Every kind of request to `service`; returns the HTTP statuses.
    async fn everything(&self, service: &str) -> Vec<u16> {
        let api = format!("forts/acme/api/{service}");
        let mut statuses = Vec::new();
        for (method, path, content_type) in [
            ("GET", "v1/items", "application/json"),
            ("POST", "v1/items", "application/json"),
            ("POST", "v1/upload", "application/octet-stream"),
            ("GET", "events", "text/plain"),
            ("GET", "ui/remoteEntry.js", "text/plain"),
            ("GET", "ui/health", "text/plain"),
            ("GET", MEDIA, "text/plain"),
        ] {
            let resp = self
                .http(method, &format!("{api}/{path}"), content_type)
                .await;
            statuses.push(resp.status().as_u16());
            resp.bytes().await.unwrap();
        }
        for route in ["api", "ws"] {
            let status = self.ws(&format!("forts/acme/{route}/{service}/ws")).await;
            statuses.push(status.err().unwrap_or(101));
        }
        statuses
    }
}

/// What [`World::everything`] looks like to a service that gets these
/// credentials; signed media never gets any.
fn everything_with(authorization: Option<&str>, cookie: Option<&str>) -> Vec<Got> {
    let mut want: Vec<_> = [
        "/v1/items",
        "/v1/items",
        "/v1/upload",
        "/events",
        "/ui/remoteEntry.js",
        "/ui/health",
    ]
    .iter()
    .map(|p| got(p, authorization, cookie))
    .collect();
    want.push(got("/media/att_1", None, None));
    // WebSockets never carry the cookie.
    want.push(got("/ws", authorization, None));
    want.push(got("/ws", authorization, None));
    want
}

const ALL_OK: [u16; 9] = [200, 200, 200, 200, 200, 200, 200, 101, 101];

#[tokio::test]
async fn a_fort_wide_service_gets_the_token_but_no_client_credentials() {
    let w = world(true, false).await;
    assert_eq!(w.everything("flow").await, ALL_OK);
    assert_eq!(take(&w.flow), everything_with(Some(TOKEN), None));
}

#[tokio::test]
async fn a_hosted_service_is_never_reached() {
    let w = world(true, false).await;
    for service in ["rt_1", "rt_held", "rt_blank"] {
        assert_eq!(w.everything(service).await, [502; 9], "{service}");
    }
    assert_eq!(take(&w.hosted), []);
}

#[tokio::test]
async fn a_service_not_listed_by_pylon_gets_nothing() {
    let w = world(true, false).await;
    assert_eq!(w.everything("probed").await, ALL_OK);
    assert_eq!(take(&w.probed), everything_with(None, None));
}

#[tokio::test]
async fn only_the_configured_sign_in_service_gets_the_cookie() {
    let w = world(true, false).await;
    assert_eq!(w.everything("auth").await, ALL_OK);
    let mut seen = take(&w.passport);
    // Scope's own token exchange, with the caller's cookies, comes first.
    assert_eq!(seen.remove(0), got("/v1/token", None, Some(COOKIES)));
    assert_eq!(seen, everything_with(Some(TOKEN), Some(SESSION)));

    let session = w.http("GET", "forts/acme/api/session", "text/plain").await;
    assert_eq!(session.json::<Value>().await.unwrap()["role"], "admin");
    let session = w.http("GET", "api/session", "text/plain").await;
    assert_eq!(session.json::<Value>().await.unwrap()["role"], "admin");
    assert!(take(&w.passport).contains(&got("/v1/get-session", None, Some(COOKIES))));

    assert_eq!(take(&w.fake_auth), []);
}

#[tokio::test]
async fn a_service_called_auth_is_no_substitute_for_the_sign_in_service() {
    let w = world(false, false).await;
    assert_eq!(w.everything("auth").await, [502; 9]);
    for path in ["api/session", "forts/acme/api/session"] {
        let resp = w.http("GET", path, "text/plain").await;
        assert_eq!(
            resp.json::<Value>().await.unwrap()["authenticated"],
            false,
            "{path}"
        );
    }
    // No token either: there is nowhere to exchange the cookie.
    assert_eq!(w.everything("flow").await, ALL_OK);
    assert_eq!(take(&w.flow), everything_with(None, None));
    assert_eq!(take(&w.fake_auth), []);
}

#[tokio::test]
async fn redirects_are_passed_on_and_never_followed() {
    let w = world(true, false).await;
    for service in ["flow", "auth"] {
        let path = format!("forts/acme/api/{service}/redirect");
        for (method, content_type) in [
            ("GET", "text/plain"),
            ("POST", "application/json"),
            ("POST", "application/octet-stream"),
        ] {
            let resp = w.http(method, &path, content_type).await;
            assert_eq!(resp.status().as_u16(), 307, "{service} {method}");
        }
        w.ws(&path).await.unwrap();
    }
    assert_eq!(take(&w.flow).len(), 4);
    assert_eq!(take(&w.sink), []);
}

#[tokio::test]
async fn the_sign_in_service_cannot_redirect_the_cookie_away() {
    let w = world(true, true).await;
    let resp = w.http("GET", "forts/acme/api/session", "text/plain").await;
    assert_eq!(resp.json::<Value>().await.unwrap()["authenticated"], false);
    w.http("GET", "forts/acme/api/flow/v1/items", "text/plain")
        .await;
    // Both were asked, and neither answer was followed.
    let asked: Vec<_> = take(&w.passport).into_iter().map(|g| g.path).collect();
    assert_eq!(asked, ["/v1/get-session", "/v1/token"]);
    assert_eq!(take(&w.flow), [got("/v1/items", None, None)]);
    assert_eq!(take(&w.sink), []);
}
