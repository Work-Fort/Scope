//! Notifications, preferences and `/ws/shell` belong to one signed-in user: end
//! to end against a fake sign-in service and a fake notification service.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::{
    extract::{
        ws::{Message as AxumMessage, WebSocket, WebSocketUpgrade},
        Query,
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use futures_util::StreamExt;
use reqwest::Method;
use scope_core::domain::{Fort, Notification, Owner, Store, TrackedService, Urgency};
use scope_core::infra::proxy::ProxyHandler;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

use crate::app_tests::{sample, scrape, serve, spa_dir};
use crate::state::AppState;
use crate::users::Users;
use crate::{build_app, metrics};

const ALICE: &str = "better-auth.session_token=alice";
const BOB: &str = "better-auth.session_token=bob";
/// Nothing arrived within this time: nothing will.
const QUIET: Duration = Duration::from_millis(300);
const SOON: Duration = Duration::from_secs(5);

type Shell =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The fake sign-in service: user ID per session cookie.
#[derive(Default)]
struct Passport {
    sessions: HashMap<String, String>,
    down: bool,
    /// Answers `/v1/token` with an error, though the session is good.
    no_tokens: bool,
}

impl Passport {
    fn user(&self, h: &HeaderMap) -> Option<String> {
        let cookie = h.get("cookie")?.to_str().ok()?;
        self.sessions.get(cookie).cloned()
    }
}

/// One stream the notification service has open.
struct Stream {
    authorization: String,
    since: Option<String>,
    tx: mpsc::UnboundedSender<Value>,
}

#[derive(Default)]
struct Flow {
    streams: Vec<Stream>,
    /// Every `Authorization` ever seen, refused ones too.
    seen: Vec<String>,
    refuse: Option<String>,
}

struct World {
    base: String,
    state: Arc<AppState>,
    passport: Arc<StdMutex<Passport>>,
    flow: Arc<StdMutex<Flow>>,
}

async fn flow_stream(mut socket: WebSocket, mut rx: mpsc::UnboundedReceiver<Value>) {
    loop {
        tokio::select! {
            frame = rx.recv() => {
                let Some(frame) = frame else { break };
                if socket.send(AxumMessage::Text(frame.to_string().into())).await.is_err() {
                    break;
                }
            }
            msg = socket.recv() => if !matches!(msg, Some(Ok(_))) { break },
        }
    }
}

async fn fake_flow(flow: Arc<StdMutex<Flow>>) -> String {
    let subscribe = move |h: HeaderMap,
                          Query(q): Query<HashMap<String, String>>,
                          ws: WebSocketUpgrade| async move {
        let auth = h
            .get("authorization")
            .map_or("none", |v| v.to_str().unwrap())
            .to_string();
        let (tx, rx) = mpsc::unbounded_channel();
        let mut f = flow.lock().unwrap();
        f.seen.push(auth.clone());
        if f.refuse.as_ref() == Some(&auth) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        f.streams.push(Stream {
            authorization: auth,
            since: q.get("since").cloned(),
            tx,
        });
        ws.on_upgrade(|socket| flow_stream(socket, rx))
    };
    serve(Router::new().route("/notifications/subscribe", get(subscribe))).await
}

async fn fake_passport(passport: Arc<StdMutex<Passport>>) -> String {
    let session = {
        let p = Arc::clone(&passport);
        move |h: HeaderMap| async move {
            let p = p.lock().unwrap();
            if p.down {
                return StatusCode::BAD_GATEWAY.into_response();
            }
            match p.user(&h) {
                Some(id) => Json(json!({ "session": { "id": "s" }, "user": { "id": id } })),
                None => Json(Value::Null),
            }
            .into_response()
        }
    };
    let token = {
        let p = Arc::clone(&passport);
        move |h: HeaderMap| async move {
            let p = p.lock().unwrap();
            match p.user(&h).filter(|_| !p.no_tokens) {
                Some(id) => Json(json!({ "token": format!("jwt-{id}") })).into_response(),
                None => StatusCode::UNAUTHORIZED.into_response(),
            }
        }
    };
    let sign_out = move |h: HeaderMap| async move {
        let cookie = h["cookie"].to_str().unwrap();
        passport.lock().unwrap().sessions.remove(cookie);
        Json(json!({ "success": true }))
    };
    serve(
        Router::new()
            .route("/v1/get-session", get(session))
            .route("/v1/token", get(token))
            .route("/v1/sign-out", post(sign_out)),
    )
    .await
}

/// Alice and Bob are signed in; Flow, listed by Pylon, sends notifications.
async fn world() -> World {
    let passport = Arc::new(StdMutex::new(Passport {
        sessions: HashMap::from([
            (ALICE.to_string(), "user-alice".to_string()),
            (BOB.to_string(), "user-bob".to_string()),
        ]),
        ..Default::default()
    }));
    let flow: Arc<StdMutex<Flow>> = Arc::default();
    let passport_url = fake_passport(Arc::clone(&passport)).await;
    let flow_url = fake_flow(Arc::clone(&flow)).await;
    let store = scope_core::open_store(":memory:").await.unwrap();
    let fort = Fort {
        name: "default".into(),
        local: true,
        pylon: None,
        services: vec![],
    };
    store.upsert_fort(&fort).await.unwrap();
    let mut service: TrackedService = serde_json::from_value(json!({
        "name": "flow", "label": "Flow", "route": "/flow", "base_url": flow_url, "ui": true,
        "connected": true, "notification_path": "/notifications/subscribe",
    }))
    .unwrap();
    service.from_pylon = true;
    let discovery = Arc::new(scope_core::infra::discovery::ServiceDiscovery::new());
    discovery.set_services(vec![service]).await;
    let state = Arc::new(AppState {
        store,
        discovery,
        services_tx: broadcast::channel(4).0,
        users: Users::checking_every(Duration::from_millis(100)),
        proxy: ProxyHandler::new(),
        tokens: Default::default(),
        passport_urls: Mutex::new(HashMap::from([("default".to_string(), passport_url)])),
        sign_in: crate::routes::proxy::sign_in_client(),
        public_origin: None,
        metrics: Default::default(),
    });
    World {
        base: serve(build_app(Arc::clone(&state), &spa_dir())).await,
        state,
        passport,
        flow,
    }
}

impl World {
    /// A request of Scope's own page, signed in with `cookie`.
    async fn ask(&self, method: Method, path: &str, cookie: &str, body: Value) -> (u16, Value) {
        let mut req = reqwest::Client::new()
            .request(method.clone(), format!("{}{path}", self.base))
            .header("cookie", cookie);
        if method != Method::GET {
            req = req.header("origin", &self.base).json(&body);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        (status, resp.json().await.unwrap_or_default())
    }

    async fn get(&self, path: &str, cookie: &str) -> (u16, Value) {
        self.ask(Method::GET, path, cookie, Value::Null).await
    }

    async fn upgrade(
        &self,
        cookie: Option<&str>,
        origin: Option<&str>,
    ) -> Result<Shell, tungstenite::Error> {
        let url = format!("{}/ws/shell", self.base.replacen("http://", "ws://", 1));
        let mut req = url.into_client_request().unwrap();
        for (name, value) in [("cookie", cookie), ("origin", origin)] {
            if let Some(value) = value {
                req.headers_mut().insert(name, value.parse().unwrap());
            }
        }
        Ok(tokio_tungstenite::connect_async(req).await?.0)
    }

    /// Opens a shell connection and reads its two initial frames.
    async fn shell(&self, cookie: &str) -> Shell {
        let mut ws = self.upgrade(Some(cookie), Some(&self.base)).await.unwrap();
        assert_eq!(next(&mut ws).await["type"], "services_changed");
        assert_eq!(next(&mut ws).await["type"], "service_badges");
        ws
    }

    /// Waits until Flow has `n` open streams of `user`.
    async fn streams(&self, user: &str, n: usize) {
        eventually(&format!("{n} streams of {user}"), || {
            self.open_streams(user) == n
        })
        .await;
    }

    fn open_streams(&self, user: &str) -> usize {
        let flow = self.flow.lock().unwrap();
        let of_user = |s: &&Stream| s.authorization == format!("Bearer jwt-{user}");
        let open = flow.streams.iter().filter(of_user);
        open.filter(|s| !s.tx.is_closed()).count()
    }

    /// Flow sends `frame` on the open streams of `user`.
    fn push(&self, user: &str, frame: Value) {
        for s in &self.flow.lock().unwrap().streams {
            if s.authorization == format!("Bearer jwt-{user}") {
                let _ = s.tx.send(frame.clone());
            }
        }
    }

    async fn stored(&self, user: &str, title: &str) -> i64 {
        let owner = Owner::user(user, "default").unwrap();
        insert(self.state.store.for_owner(owner).as_ref(), title).await
    }
}

async fn insert(store: &dyn Store, title: &str) -> i64 {
    let n = Notification {
        id: None,
        service: "flow".into(),
        title: title.into(),
        body: None,
        urgency: Urgency::Critical,
        route: None,
        read: false,
        created_at: "2026-12-28T00:00:00Z".parse().unwrap(),
        source_id: None,
        source_channel: None,
        source_channel_uuid: None,
        sound: None,
    };
    store.insert_notification(&n).await.unwrap()
}

async fn eventually(what: &str, mut ok: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + SOON;
    while !ok() {
        assert!(tokio::time::Instant::now() < deadline, "never: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The next frame, or `None` once closed.
async fn next_or_closed(ws: &mut Shell) -> Option<Value> {
    loop {
        match tokio::time::timeout(SOON, ws.next())
            .await
            .expect("no frame")
        {
            Some(Ok(tungstenite::Message::Text(t))) => {
                return Some(serde_json::from_str(&t).unwrap())
            }
            Some(Ok(tungstenite::Message::Close(_))) | None | Some(Err(_)) => return None,
            Some(Ok(_)) => {}
        }
    }
}

async fn next(ws: &mut Shell) -> Value {
    next_or_closed(ws).await.expect("shell WS closed")
}

async fn assert_quiet(ws: &mut Shell) {
    let got = tokio::time::timeout(QUIET, ws.next()).await;
    assert!(got.is_err(), "unexpected {got:?}");
}

fn refused(result: Result<Shell, tungstenite::Error>) -> u16 {
    match result {
        Err(tungstenite::Error::Http(resp)) => resp.status().as_u16(),
        other => panic!("not refused: {other:?}"),
    }
}

fn titles(list: &Value) -> Vec<&str> {
    let list = list.as_array().unwrap();
    list.iter().map(|n| n["title"].as_str().unwrap()).collect()
}

const ROUTES: [(Method, &str); 5] = [
    (Method::GET, "/api/notifications"),
    (Method::POST, "/api/notifications/read"),
    (Method::POST, "/api/notifications/1/read"),
    (Method::GET, "/api/preferences/flow"),
    (Method::PUT, "/api/preferences/flow"),
];

#[tokio::test]
async fn strangers_are_refused_everywhere() {
    let w = world().await;
    let client = reqwest::Client::new();
    for cookie in [None, Some("better-auth.session_token=forged")] {
        for (method, path) in ROUTES {
            // Also with a body or no origin: the session comes first.
            let mut req = client.request(method.clone(), format!("{}{path}", w.base));
            if let Some(c) = cookie {
                req = req.header("cookie", c);
            }
            let resp = req.header("x-user-id", "user-alice").send().await.unwrap();
            assert_eq!(resp.status().as_u16(), 401, "{method} {path} {cookie:?}");
        }
        assert_eq!(refused(w.upgrade(cookie, Some(&w.base)).await), 401);
        assert_eq!(refused(w.upgrade(cookie, None).await), 401);
    }
    assert!(w.flow.lock().unwrap().seen.is_empty());
}

#[tokio::test]
async fn nobody_is_served_while_sessions_cant_be_checked() {
    let w = world().await;
    w.passport.lock().unwrap().down = true;
    for (method, path) in ROUTES {
        let (status, body) = w.ask(method, path, ALICE, json!({})).await;
        assert_eq!((status, body), (503, Value::Null), "{path}");
    }
    assert_eq!(refused(w.upgrade(Some(ALICE), Some(&w.base)).await), 503);
    // Nor while the sign-in service isn't known.
    w.state.passport_urls.lock().await.clear();
    assert_eq!(w.get("/api/notifications", ALICE).await.0, 503);
}

#[tokio::test]
async fn other_origins_are_refused() {
    let w = world().await;
    let client = reqwest::Client::new();
    let evil = "https://evil.example";
    for origin in [None, Some(evil), Some("null"), Some("http://127.0.0.1:1")] {
        let got = refused(w.upgrade(Some(ALICE), origin).await);
        assert_eq!(got, 403, "{origin:?}");
    }
    let own = w.base.as_str();
    for (headers, want) in [
        (vec![("origin", evil)], 403),
        (
            vec![("origin", evil), ("sec-fetch-site", "same-origin")],
            403,
        ),
        (vec![("origin", own), ("sec-fetch-site", "same-site")], 403),
        (vec![("sec-fetch-site", "cross-site")], 403),
        (vec![("sec-fetch-site", "none")], 403),
        (vec![], 403),
        (vec![("origin", own)], 200),
        (vec![("sec-fetch-site", "same-origin")], 200),
    ] {
        for (method, path) in ROUTES.into_iter().filter(|(m, _)| m != Method::GET) {
            let mut req = client
                .request(method, format!("{}{path}", w.base))
                .header("cookie", ALICE)
                .json(&json!({ "level": "mute" }));
            for (name, value) in &headers {
                req = req.header(*name, *value);
            }
            let status = req.send().await.unwrap().status().as_u16();
            assert_eq!(status, want, "{path} {headers:?}");
        }
        let level = if want == 200 { "mute" } else { "allow_urgent" };
        let (_, preference) = w.get("/api/preferences/flow", ALICE).await;
        assert_eq!(preference["level"], level, "{headers:?}");
    }
}

#[tokio::test]
async fn users_have_their_own_history_read_marks_and_preferences() {
    let w = world().await;
    // From before notifications had an owner.
    insert(w.state.store.as_ref(), "unowned").await;
    let a = w.stored("user-alice", "for alice").await;
    let b = w.stored("user-bob", "for bob").await;

    let (_, list) = w.get("/api/notifications", ALICE).await;
    assert_eq!(titles(&list["notifications"]), ["for alice"]);
    assert_eq!(titles(&list["critical"]), ["for alice"]);
    assert_eq!(list["unread"], 1);

    // Alice can't mark Bob's read, by ID or all at once.
    let path = |id| format!("/api/notifications/{id}/read");
    let (_, read) = w.ask(Method::POST, &path(b), ALICE, json!({})).await;
    assert_eq!(read["read_ids"], json!([]));
    let body = json!({ "up_to_id": b + 10 });
    w.ask(Method::POST, "/api/notifications/read", ALICE, body)
        .await;
    let (_, read) = w.ask(Method::POST, &path(a), ALICE, json!({})).await;
    assert_eq!(read["read_ids"], json!([a]));
    let (_, list) = w.get("/api/notifications", BOB).await;
    assert_eq!(titles(&list["notifications"]), ["for bob"]);
    assert_eq!(list["unread"], 1);
    assert_eq!(w.get("/api/notifications", ALICE).await.1["unread"], 0);

    let preferences = "/api/preferences/flow";
    let mute = json!({ "level": "mute" });
    let (status, _) = w.ask(Method::PUT, preferences, ALICE, mute).await;
    assert_eq!(status, 200);
    assert_eq!(w.get(preferences, ALICE).await.1["level"], "mute");
    assert_eq!(w.get(preferences, BOB).await.1["level"], "allow_urgent");
}

#[tokio::test]
async fn live_events_reach_only_the_user_whose_token_fetched_them() {
    let w = world().await;
    let mut alice = w.shell(ALICE).await;
    let mut alice2 = w.shell(ALICE).await;
    let mut bob = w.shell(BOB).await;
    w.streams("user-alice", 1).await;
    w.streams("user-bob", 1).await;

    let note = json!({ "id": 7, "channel": "ops", "title": "secret of alice" });
    w.push("user-alice", note);
    let got = next(&mut alice).await;
    assert_eq!(got["data"]["title"], "secret of alice");
    assert_eq!(next(&mut alice2).await, got);
    w.push("user-alice", json!({ "type": "badge", "count": 3 }));
    for ws in [&mut alice, &mut alice2] {
        let badge = json!({ "type": "service_badge", "data": { "service": "flow", "count": 3 } });
        assert_eq!(next(ws).await, badge);
    }
    let dismiss = json!({ "type": "dismiss", "channel": "ops", "up_to_id": 7 });
    w.push("user-alice", dismiss);
    let read = json!({ "type": "notifications_read", "data": { "read_ids": [got["data"]["id"]] } });
    for ws in [&mut alice, &mut alice2] {
        assert_eq!(next(ws).await, read);
    }
    assert_quiet(&mut bob).await;

    // A click on one of Bob's own only tells Bob, and a new connection of Bob's
    // starts without Alice's badge.
    let b = w.stored("user-bob", "for bob").await;
    let path = format!("/api/notifications/{b}/read");
    w.ask(Method::POST, &path, BOB, json!({})).await;
    assert_eq!(next(&mut bob).await["data"]["read_ids"], json!([b]));
    assert_quiet(&mut alice).await;
    let mut bob2 = w.upgrade(Some(BOB), Some(&w.base)).await.unwrap();
    next(&mut bob2).await;
    assert_eq!(next(&mut bob2).await["data"], json!({}));

    let seen = w.flow.lock().unwrap().seen.clone();
    assert_eq!(seen, ["Bearer jwt-user-alice", "Bearer jwt-user-bob"]);
}

/// Alice's connections close and her streams end; Bob notices nothing.
async fn assert_only_alice_ended(w: &World, mut alice: Vec<Shell>, bob: &mut Shell) {
    for ws in &mut alice {
        assert_eq!(next_or_closed(ws).await, None);
    }
    w.streams("user-alice", 0).await;
    assert_eq!(w.open_streams("user-bob"), 1);
    w.push("user-bob", json!({ "id": 9, "title": "still here" }));
    assert_eq!(next(bob).await["data"]["title"], "still here");
    assert_eq!(w.get("/api/notifications", BOB).await.0, 200);
}

async fn assert_alice_refused(w: &World) {
    for (method, path) in ROUTES {
        let (status, _) = w.ask(method, path, ALICE, json!({})).await;
        assert_eq!(status, 401, "{path}");
    }
    assert_eq!(refused(w.upgrade(Some(ALICE), Some(&w.base)).await), 401);
    let token = w.state.tokens.lock().await.session("default", ALICE);
    assert_eq!(token, None);
}

#[tokio::test]
async fn signing_out_ends_the_users_connections_and_streams() {
    let w = world().await;
    let alice = vec![w.shell(ALICE).await, w.shell(ALICE).await];
    let mut bob = w.shell(BOB).await;
    w.streams("user-alice", 1).await;
    w.streams("user-bob", 1).await;
    let sign_out = "/forts/default/api/auth/v1/sign-out";
    let (status, _) = w.ask(Method::POST, sign_out, ALICE, json!({})).await;
    assert_eq!(status, 200);
    // Without waiting for the next periodic check.
    let owner = Owner::user("user-alice", "default").unwrap();
    assert!(w.state.users.end(Some(&owner), Some(ALICE)).is_empty());
    assert_only_alice_ended(&w, alice, &mut bob).await;
    assert_alice_refused(&w).await;
}

#[tokio::test]
async fn a_revoked_or_expired_session_ends_by_itself() {
    let w = world().await;
    let alice = vec![w.shell(ALICE).await];
    let mut bob = w.shell(BOB).await;
    w.streams("user-alice", 1).await;
    w.streams("user-bob", 1).await;
    w.passport.lock().unwrap().sessions.remove(ALICE);
    assert_only_alice_ended(&w, alice, &mut bob).await;
    assert_alice_refused(&w).await;
}

#[tokio::test]
async fn an_unavailable_sign_in_service_ends_open_connections() {
    let w = world().await;
    let mut alice = w.shell(ALICE).await;
    w.streams("user-alice", 1).await;
    w.passport.lock().unwrap().down = true;
    assert_eq!(next_or_closed(&mut alice).await, None);
    w.streams("user-alice", 0).await;
}

#[tokio::test]
async fn a_user_without_a_token_gets_no_stream_instead_of_anothers() {
    let w = world().await;
    let mut bob = w.shell(BOB).await;
    w.streams("user-bob", 1).await;
    // The background token is Bob's now, and Alice can't get one of her own.
    let background = w.state.tokens.lock().await.background("default");
    assert_eq!(background.as_deref(), Some("jwt-user-bob"));
    w.passport.lock().unwrap().no_tokens = true;
    let mut alice = w.shell(ALICE).await;
    tokio::time::sleep(QUIET).await;
    w.push("user-bob", json!({ "id": 1, "title": "for bob" }));
    assert_eq!(next(&mut bob).await["data"]["title"], "for bob");
    assert_quiet(&mut alice).await;
    assert_eq!(w.flow.lock().unwrap().seen, ["Bearer jwt-user-bob"]);
}

#[tokio::test]
async fn a_refused_token_is_dropped() {
    let w = world().await;
    let refused = "Bearer jwt-user-alice".to_string();
    w.flow.lock().unwrap().refuse = Some(refused.clone());
    let _alice = w.shell(ALICE).await;
    eventually("a refused stream", || {
        w.flow.lock().unwrap().seen.contains(&refused)
    })
    .await;
    let deadline = tokio::time::Instant::now() + SOON;
    while w
        .state
        .tokens
        .lock()
        .await
        .session("default", ALICE)
        .is_some()
    {
        assert!(tokio::time::Instant::now() < deadline, "token kept");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn streams_resume_from_the_users_own_cursor() {
    let w = world().await;
    let mut alice = w.shell(ALICE).await;
    w.streams("user-alice", 1).await;
    w.push("user-alice", json!({ "id": 11, "title": "n" }));
    next(&mut alice).await;
    let owner = Owner::user("user-alice", "default").unwrap();
    let store = w.state.store.for_owner(owner);
    let deadline = tokio::time::Instant::now() + SOON;
    while store
        .get_notification_cursor("default", "flow")
        .await
        .unwrap()
        != 11
    {
        assert!(tokio::time::Instant::now() < deadline, "cursor not saved");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Nobody listens any more, so the stream closes.
    drop(alice);
    w.streams("user-alice", 0).await;
    let _alice = w.shell(ALICE).await;
    let _bob = w.shell(BOB).await;
    w.streams("user-alice", 1).await;
    w.streams("user-bob", 1).await;
    let flow = w.flow.lock().unwrap();
    let since = |user: &str| {
        let of_user = |s: &&Stream| s.authorization.ends_with(user);
        flow.streams.iter().rfind(of_user).unwrap().since.clone()
    };
    assert_eq!(since("alice").as_deref(), Some("11"));
    assert_eq!(since("bob"), None);
}

#[tokio::test]
async fn shell_ws_connections_are_tracked() {
    let w = world().await;
    let metrics_base = serve(metrics::metrics_router(Arc::clone(&w.state))).await;
    let gauge = || async {
        let (_, text) = scrape(&metrics_base).await;
        sample(&text, "scope_server_shell_ws_connections")
    };
    let mut a = w.shell(ALICE).await;
    let _b = w.shell(BOB).await;
    assert_eq!(gauge().await, "2");
    a.close(None).await.unwrap();
    drop(a);
    let deadline = tokio::time::Instant::now() + SOON;
    while gauge().await != "1" {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
