//! Whole sign-ins against stand-ins for OpenAI and Hive on loopback addresses.

use std::io::Read;
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, LazyLock, Once};

use axum::{
    extract::{Form, Request},
    http::StatusCode,
    response::IntoResponse,
    routing::{any, get, post},
    Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use rsa::{pkcs1::EncodeRsaPrivateKey, traits::PublicKeyParts};
use scope_core::domain::session::StoredOidcSession;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::net::TcpListener;
use tokio::sync::Notify;
use url::Url;

use super::*;

const ACCESS: &str = "SECRET-access-token";
const REFRESH: &str = "SECRET-refresh-token";
const CODE: &str = "SECRET-code";
const HIVE_TOKEN: &str = "SECRET-hive-token";
const ISSUED: &str = "oaiapp_issued";
const SUBJECT: &str = "user-sub-1";
const HOST: &str = "urn:uuid:0b5a";
const ALL_SCOPES: &str =
    "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";

// ── Log capture ─────────────────────────────────────────────────────

static LOGS: Mutex<String> = Mutex::new(String::new());

struct Capture;

impl log::Log for Capture {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, record: &log::Record) {
        let mut logs = LOGS.lock().unwrap_or_else(|e| e.into_inner());
        logs.push_str(&format!("{} {}\n", record.target(), record.args()));
    }
    fn flush(&self) {}
}

fn capture_logs() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        log::set_logger(&Capture).unwrap();
        log::set_max_level(log::LevelFilter::Trace);
    });
}

/// No token, code or ID token in `text`. ID tokens all start with the same
/// encoded header.
fn assert_no_secrets(text: &str, place: &str) {
    for secret in ["SECRET-", "eyJ"] {
        assert!(!text.contains(secret), "{secret} found in {place}: {text}");
    }
}

// ── Stand-ins ───────────────────────────────────────────────────────

struct SigningKey {
    encoding: jsonwebtoken::EncodingKey,
    jwk: Value,
}

fn signing_key() -> SigningKey {
    let key = rsa::RsaPrivateKey::new(&mut rand::thread_rng(), 2048).unwrap();
    SigningKey {
        encoding: jsonwebtoken::EncodingKey::from_rsa_der(key.to_pkcs1_der().unwrap().as_bytes()),
        jwk: json!({
            "kty": "RSA", "alg": "RS256", "use": "sig", "kid": "k1",
            "n": URL_SAFE_NO_PAD.encode(key.n().to_bytes_be()),
            "e": URL_SAFE_NO_PAD.encode(key.e().to_bytes_be()),
        }),
    }
}

static KEY: LazyLock<SigningKey> = LazyLock::new(signing_key);
static OTHER_KEY: LazyLock<SigningKey> = LazyLock::new(signing_key);

/// What differs from a normal sign-in.
#[derive(Clone)]
struct Setup {
    /// Fields that replace those of the request Hive returns; null removes one.
    request: Value,
    hive_state: &'static str,
    no_request: bool,
    /// Status of Hive's answer to the read and to the delivery.
    hive_get: u16,
    hive_post: u16,
    /// Query parameters that replace those of the callback; null removes one.
    callback: Value,
    /// Fields that replace those of OpenAI's token answer; null removes one.
    tokens: Value,
    /// Claims that replace those of the ID token; null removes one.
    claims: Value,
    wrong_signature: bool,
    token_status: u16,
    /// Time OpenAI takes for the exchange.
    token_delay: Duration,
    /// How far the app's clock jumps while OpenAI exchanges the code.
    clock_jump: Duration,
}

impl Default for Setup {
    fn default() -> Self {
        Self {
            request: json!({}),
            hive_state: "sign_in_required",
            no_request: false,
            hive_get: 200,
            hive_post: 202,
            callback: json!({}),
            tokens: json!({}),
            claims: json!({}),
            wrong_signature: false,
            token_status: 200,
            token_delay: Duration::ZERO,
            clock_jump: Duration::ZERO,
        }
    }
}

/// A request to sign in again to the account of [`SUBJECT`].
fn again() -> Value {
    json!({ "client_id": ISSUED, "subject": SUBJECT })
}

fn patch(mut base: Value, changes: &Value) -> Value {
    for (k, v) in changes.as_object().unwrap() {
        if v.is_null() {
            base.as_object_mut().unwrap().remove(k);
        } else {
            base[k] = v.clone();
        }
    }
    base
}

/// What the stand-ins saw.
#[derive(Default)]
struct Seen {
    authorize: HashMap<String, String>,
    exchanges: Vec<HashMap<String, String>>,
    /// Full path and authorization header of every Hive call.
    hive: Vec<(String, String)>,
    delivered: Option<Value>,
    page: String,
}

/// Shared with the stand-ins, for tests that act on what they see.
#[derive(Clone, Default)]
struct Hooks {
    /// The app's clock offset (see [`TEST_CLOCK`]), in seconds.
    clock: Arc<AtomicI64>,
    /// Notified once the browser has its page.
    page_shown: Arc<Notify>,
    /// Told when OpenAI receives a code to exchange.
    exchanging: Arc<Notify>,
}

struct World {
    state: AppState,
    hooks: Hooks,
    openai: OpenAi,
    identity: age::x25519::Identity,
    setup: Setup,
    seen: Arc<Mutex<Seen>>,
    _dir: tempfile::TempDir,
}

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

fn openai_app(setup: Setup, seen: Arc<Mutex<Seen>>, hooks: Hooks) -> Router {
    let token = move |req: axum::http::HeaderMap, Form(form): Form<HashMap<String, String>>| {
        let (setup, seen, hooks) = (setup.clone(), seen.clone(), hooks.clone());
        async move {
            let jump = i64::try_from(setup.clock_jump.as_secs()).unwrap();
            hooks.clock.fetch_add(jump, Ordering::SeqCst);
            hooks.exchanging.notify_one();
            let issuer = format!("http://{}", req["host"].to_str().unwrap());
            let (nonce, challenge) = {
                let mut seen = seen.lock().unwrap();
                seen.exchanges.push(form.clone());
                (
                    seen.authorize["nonce"].clone(),
                    seen.authorize["code_challenge"].clone(),
                )
            };
            assert_eq!(
                URL_SAFE_NO_PAD.encode(Sha256::digest(&form["code_verifier"])),
                challenge
            );
            tokio::time::sleep(setup.token_delay).await;
            if setup.token_status != 200 {
                let status = StatusCode::from_u16(setup.token_status).unwrap();
                let body = json!({ "error": "invalid_grant", "error_description": CODE });
                return (status, Json(body)).into_response();
            }
            let claims = patch(
                json!({
                    "iss": issuer, "aud": form["client_id"], "sub": SUBJECT, "nonce": nonce,
                    "exp": Timestamp::now().as_second() + 3600,
                }),
                &setup.claims,
            );
            let mut header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256);
            header.kid = Some("k1".into());
            let key = if setup.wrong_signature {
                &OTHER_KEY
            } else {
                &KEY
            };
            let id_token = jsonwebtoken::encode(&header, &claims, &key.encoding).unwrap();
            let tokens = json!({
                "access_token": ACCESS, "refresh_token": REFRESH, "id_token": id_token,
                "token_type": "Bearer", "expires_in": 3600, "scope": ALL_SCOPES,
            });
            Json(patch(tokens, &setup.tokens)).into_response()
        }
    };
    Router::new()
        .route("/api/accounts/oauth/token", post(token))
        .route(
            "/.well-known/jwks.json",
            get(|| async {
                // An unrelated kind of key must not get in the way.
                let other = json!({ "kty": "EC", "kid": "ec", "crv": "P-256", "x": "", "y": "" });
                Json(json!({ "keys": [other, KEY.jwk.clone()] }))
            }),
        )
}

fn hive_app(setup: Setup, request: Value, seen: Arc<Mutex<Seen>>) -> Router {
    Router::new().fallback(any(move |req: Request| {
        let (setup, request, seen) = (setup.clone(), request.clone(), seen.clone());
        async move {
            let auth = req.headers().get("authorization");
            let auth = auth.map(|v| v.to_str().unwrap().to_string());
            let call = (
                format!("{} {}", req.method(), req.uri().path()),
                auth.unwrap_or_default(),
            );
            seen.lock().unwrap().hive.push(call);
            if req.method() == "POST" {
                let body = axum::body::to_bytes(req.into_body(), 1 << 20)
                    .await
                    .unwrap();
                if setup.hive_post == 202 {
                    seen.lock().unwrap().delivered = Some(serde_json::from_slice(&body).unwrap());
                }
                return StatusCode::from_u16(setup.hive_post)
                    .unwrap()
                    .into_response();
            }
            if setup.hive_get != 200 {
                return StatusCode::from_u16(setup.hive_get)
                    .unwrap()
                    .into_response();
            }
            let request = if setup.no_request {
                Value::Null
            } else {
                request
            };
            Json(json!({
                "state": setup.hive_state, "connected": false, "reason": "",
                "updated_at": "2026-12-16T00:00:00Z", "request": request,
            }))
            .into_response()
        }
    }))
}

async fn world(setup: Setup) -> World {
    capture_logs();
    let seen = Arc::new(Mutex::new(Seen::default()));
    #[allow(deprecated)] // see `hive::PublicKey`
    let identity = age::x25519::Identity::generate();
    let request = patch(
        json!({
            "version": 1, "request_id": "req_1", "account_id": "my account/1",
            "public_key": identity.to_public().to_string(), "host_id": HOST,
            "expires_at": Timestamp::now() + Duration::from_secs(24 * 3600),
        }),
        &setup.request,
    );
    let hive = serve(hive_app(setup.clone(), request, seen.clone())).await;
    let hooks = Hooks::default();
    let openai = serve(openai_app(setup.clone(), seen.clone(), hooks.clone())).await;

    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    store
        .upsert_oidc_session(&StoredOidcSession {
            fort_name: "default".into(),
            server_url: "http://127.0.0.1:9".into(),
            issuer_url: "http://127.0.0.1:9".into(),
            client_id: "workfort".into(),
            redirect_uri: "http://127.0.0.1:16199/auth/callback".into(),
            session_token: Some("sharkfin".into()),
            expires_at: None,
            identity_json: None,
            last_notification_id: 0,
            pylon_url: Some("http://127.0.0.1:9".into()),
            oidc_token: Some(HIVE_TOKEN.into()),
            oidc_refresh_token: None,
        })
        .await
        .unwrap();
    let state = AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
    let service = serde_json::from_value(json!({
        "name": "hive", "label": "Hive", "route": "/hive",
        "base_url": hive, "ui": true, "connected": true,
    }))
    .unwrap();
    state.set_discovered_services("default", vec![service]);
    World {
        state,
        hooks,
        openai: OpenAi::stand_in(&openai),
        identity,
        setup,
        seen,
        _dir: dir,
    }
}

async fn http_get(url: &str) -> String {
    let resp = reqwest::get(url).await.unwrap();
    resp.text().await.unwrap()
}

impl World {
    fn hive(&self) -> Hive<'_> {
        Hive::new(&self.state, "default", "my account/1").unwrap()
    }

    /// Plays the browser: remembers the authorize address, then follows the
    /// redirect back to the app and keeps the page it gets.
    fn browser(&self) -> impl FnOnce(&str) -> Result<(), ()> {
        let (seen, changes) = (self.seen.clone(), self.setup.callback.clone());
        let shown = self.hooks.page_shown.clone();
        move |url: &str| {
            let sent: HashMap<String, String> = Url::parse(url)
                .unwrap()
                .query_pairs()
                .into_owned()
                .collect();
            let params = patch(
                json!({
                    "code": CODE, "scope": ALL_SCOPES,
                    "state": sent["state"], "client_id": ISSUED,
                }),
                &changes,
            );
            let mut back = Url::parse(&sent["redirect_uri"]).unwrap();
            for (k, v) in params.as_object().unwrap() {
                back.query_pairs_mut().append_pair(k, v.as_str().unwrap());
            }
            seen.lock().unwrap().authorize = sent;
            tokio::spawn(async move {
                let page = http_get(back.as_str()).await;
                seen.lock().unwrap().page = page;
                shown.notify_one();
            });
            Ok(())
        }
    }

    async fn run(&self) -> SignInResult {
        let (_keep, cancelled) = oneshot::channel();
        self.run_until(cancelled, Duration::from_secs(20)).await
    }

    async fn run_until(&self, cancelled: oneshot::Receiver<()>, limit: Duration) -> SignInResult {
        let hive = self.hive();
        let run = sign_in(&hive, &self.openai, self.browser(), limit, cancelled);
        let (result, came_back) = TEST_CLOCK.scope(self.hooks.clock.clone(), run).await;
        if came_back {
            for _ in 0..200 {
                if !self.seen.lock().unwrap().page.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_no_secrets(&self.page(), "the browser page");
        }
        let for_page = serde_json::to_string(&result).unwrap();
        assert_no_secrets(&for_page, "the result for the web page");
        assert_no_secrets(&LOGS.lock().unwrap(), "the logs");
        result
    }

    fn page(&self) -> String {
        self.seen.lock().unwrap().page.clone()
    }

    fn exchanges(&self) -> usize {
        self.seen.lock().unwrap().exchanges.len()
    }

    fn delivered(&self) -> Option<Value> {
        self.seen.lock().unwrap().delivered.clone()
    }

    fn browser_opened(&self) -> bool {
        !self.seen.lock().unwrap().authorize.is_empty()
    }

    /// Decrypts the delivery with the receiver's key.
    fn unseal(&self) -> Value {
        let delivered = self.delivered().expect("nothing was delivered");
        assert_eq!(delivered["request_id"], "req_1");
        let file = STANDARD
            .decode(delivered["sealed"].as_str().unwrap())
            .unwrap();
        assert!(file.starts_with(b"age-encryption.org/v1\n"));
        let mut plain = String::new();
        age::Decryptor::new(&file[..])
            .unwrap()
            .decrypt(std::iter::once(&self.identity as &dyn age::Identity))
            .unwrap()
            .read_to_string(&mut plain)
            .unwrap();
        serde_json::from_str(&plain).unwrap()
    }
}

/// Runs `setup`, which must fail with a reason containing `part`. Nothing may
/// be delivered.
async fn fails(setup: Setup, part: &str) -> World {
    let world = world(setup).await;
    match world.run().await {
        SignInResult::Failed(reason) => assert!(reason.contains(part), "{reason}"),
        other => panic!("expected a failure with {part:?}, got {other:?}"),
    }
    assert!(world.delivered().is_none());
    if !world.page().is_empty() {
        assert!(world.page().contains("ChatGPT sign-in didn't work"));
    }
    world
}

// ── Sign-ins that work ──────────────────────────────────────────────

#[tokio::test]
async fn signs_in_for_the_first_time() {
    let world = world(Setup::default()).await;
    assert_eq!(world.run().await, SignInResult::Delivered);

    {
        let seen = world.seen.lock().unwrap();
        let sent = &seen.authorize;
        assert_eq!(sent["client_id"], "dynamic_agent_client");
        assert_eq!(sent["agent_name_hint"], "WorkFort");
        assert_eq!(sent["ext_agent_host_id"], HOST);
        assert_eq!(sent["response_type"], "code");
        assert_eq!(sent["code_challenge_method"], "S256");
        assert_eq!(sent["resource"], "https://api.openai.com/v1");
        assert_eq!(
            sent["scope"],
            "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
        );
        let redirect = Url::parse(&sent["redirect_uri"]).unwrap();
        assert_eq!(redirect.host_str(), Some("127.0.0.1"));
        assert_eq!(redirect.path(), "/auth/callback");
        assert_ne!(redirect.port(), Some(16199));

        let form = &seen.exchanges[0];
        assert_eq!(form["grant_type"], "authorization_code");
        assert_eq!(form["client_id"], ISSUED);
        assert_eq!(form["code"], CODE);
        assert_eq!(form["redirect_uri"], sent["redirect_uri"]);
        assert_eq!(form["resource"], "https://api.openai.com/v1");
        assert!(!form.contains_key("client_secret"));

        let path = "/v1/catalog/accounts/my%20account%2F1/sign-in";
        let auth = format!("Bearer {HIVE_TOKEN}");
        assert_eq!(
            seen.hive,
            [
                (format!("GET {path}"), auth.clone()),
                (format!("POST {path}/sealed"), auth)
            ]
        );
    }
    assert!(world.page().contains("You're signed in to ChatGPT"));

    let mut content = world.unseal();
    let expires: Timestamp = content["expires_at"].as_str().unwrap().parse().unwrap();
    let left = expires.duration_since(Timestamp::now()).as_secs();
    assert!((3500..=3600).contains(&left), "{left}");
    assert!(content["id_token"].as_str().unwrap().starts_with("eyJ"));
    for key in ["expires_at", "id_token"] {
        content.as_object_mut().unwrap().remove(key);
    }
    assert_eq!(
        content,
        json!({
            "version": 1, "request_id": "req_1", "account_id": "my account/1", "host_id": HOST,
            "client_id": ISSUED, "access_token": ACCESS, "refresh_token": REFRESH,
            "scope": ALL_SCOPES,
        })
    );
}

#[tokio::test]
async fn signs_in_again_with_the_known_client() {
    // OpenAI may leave the client ID out of the callback.
    for callback in [json!({}), json!({ "client_id": null })] {
        let world = world(Setup {
            request: again(),
            callback,
            ..Default::default()
        })
        .await;
        assert_eq!(world.run().await, SignInResult::Delivered);
        let seen = world.seen.lock().unwrap();
        assert_eq!(seen.authorize["client_id"], ISSUED);
        assert!(!seen.authorize.contains_key("agent_name_hint"));
        assert_eq!(seen.exchanges[0]["client_id"], ISSUED);
    }
}

#[tokio::test]
async fn passes_on_the_earliest_refresh() {
    for (value, expected) in [
        (json!(1_790_032_532), json!("2026-09-21T23:15:32Z")),
        (
            json!("2026-09-21T23:15:32+00:00"),
            json!("2026-09-21T23:15:32Z"),
        ),
        (json!("soon"), Value::Null),
    ] {
        let world = world(Setup {
            tokens: json!({ "earliest_refresh_at": value }),
            ..Default::default()
        })
        .await;
        assert_eq!(world.run().await, SignInResult::Delivered);
        assert_eq!(world.unseal()["earliest_refresh_at"], expected);
    }
}

// ── Problems found before the browser opens ─────────────────────────

#[tokio::test]
async fn reports_hive_problems_before_opening_the_browser() {
    let hive_get = |hive_get| Setup {
        hive_get,
        ..Default::default()
    };
    let request = |request| Setup {
        request,
        ..Default::default()
    };
    let cases = [
        (hive_get(401), "Sign in to WorkFort"),
        (hive_get(403), "permission to manage this account"),
        (hive_get(404), "no sign-in for an account named"),
        (hive_get(503), "can't reach Hive"),
        (hive_get(500), "error 500"),
        (
            Setup {
                no_request: true,
                ..Default::default()
            },
            "Nothing is waiting for a sign-in",
        ),
        (
            Setup {
                hive_state: "waiting_for_receiver",
                ..Default::default()
            },
            "already waiting to be picked up",
        ),
        (
            request(json!({ "expires_at": "2026-01-01T00:00:00Z" })),
            "has expired",
        ),
        (request(json!({ "version": 2 })), "newer WorkFort app"),
        (request(json!({ "account_id": "other" })), "incomplete"),
        (request(json!({ "public_key": "age1nope" })), "incomplete"),
        (request(json!({ "host_id": null })), "incomplete"),
        // Without the subject, the app couldn't check that it's the same account.
        (request(json!({ "client_id": ISSUED })), "incomplete"),
    ];
    for (setup, part) in cases {
        let world = fails(setup, part).await;
        assert!(!world.browser_opened(), "{part}");
    }
}

#[tokio::test]
async fn reports_an_unreachable_hive() {
    let world = world(Setup::default()).await;
    world.state.clear_discovered_services("default");
    let SignInResult::Failed(reason) = world.run().await else {
        panic!("signed in without Hive");
    };
    assert!(reason.contains("can't reach Hive"), "{reason}");
    assert!(!world.browser_opened());
    // The log capture works, so finding no secrets in it means something.
    assert!(LOGS.lock().unwrap().contains("Hive is unreachable"));
}

#[tokio::test]
async fn refuses_names_that_change_the_path() {
    let world = world(Setup::default()).await;
    for (fort, account) in [
        ("", "a"),
        ("a/b", "a"),
        ("..", "a"),
        ("%2E%2e", "a"),
        ("a?b", "a"),
        ("default", ""),
        ("default", ".."),
    ] {
        assert!(
            Hive::new(&world.state, fort, account).is_err(),
            "{fort} {account}"
        );
    }
}

// ── Problems with OpenAI's answers ──────────────────────────────────

#[tokio::test]
async fn refuses_bad_callbacks_without_exchanging_a_code() {
    let cases = [
        (
            json!({}),
            json!({ "error": "access_denied", "code": null }),
            "declined",
        ),
        (
            json!({}),
            json!({ "error": "server_error" }),
            "(server_error)",
        ),
        (
            json!({}),
            json!({ "error": "<b>SECRET-x</b>" }),
            "refused the sign-in.",
        ),
        (
            json!({}),
            json!({ "client_id": null }),
            "didn't finish registering",
        ),
        (
            json!({}),
            json!({ "client_id": "dynamic_agent_client" }),
            "didn't finish registering",
        ),
        (
            again(),
            json!({ "client_id": "oaiapp_other" }),
            "different registration",
        ),
        (
            json!({}),
            json!({ "iss": "https://example.com" }),
            "couldn't verify",
        ),
        (
            json!({}),
            json!({ "code": null }),
            "wasn't what the app expected",
        ),
    ];
    for (request, callback, part) in cases {
        let world = fails(
            Setup {
                request,
                callback,
                ..Default::default()
            },
            part,
        )
        .await;
        assert_eq!(world.exchanges(), 0, "{part}");
    }
}

#[tokio::test]
async fn ignores_a_callback_with_the_wrong_state() {
    let world = world(Setup {
        callback: json!({ "state": "forged" }),
        ..Default::default()
    })
    .await;
    // The limit runs out only after the browser got its answer, however long
    // that takes: the clock jumps past it then.
    let shown = world.hooks.page_shown.clone();
    tokio::spawn(async move {
        shown.notified().await;
        tokio::time::pause();
        tokio::time::advance(BROWSER_LIMIT).await;
        tokio::time::resume();
    });
    let (_keep, cancelled) = oneshot::channel();
    let result = world.run_until(cancelled, BROWSER_LIMIT).await;
    assert!(matches!(result, SignInResult::Failed(r) if r.contains("in time")));
    assert!(world.page().contains("Sign-in link expired"));
    assert_eq!(world.exchanges(), 0);
    assert!(world.delivered().is_none());
}

#[tokio::test]
async fn refuses_bad_tokens() {
    let claims = |claims| Setup {
        claims,
        ..Default::default()
    };
    let tokens = |tokens| Setup {
        tokens,
        ..Default::default()
    };
    let unverified = "couldn't verify";
    let cases = [
        (claims(json!({ "nonce": "other" })), unverified),
        (claims(json!({ "nonce": null })), unverified),
        (claims(json!({ "aud": "oaiapp_other" })), unverified),
        (claims(json!({ "aud": null })), unverified),
        (claims(json!({ "iss": "https://example.com" })), unverified),
        (claims(json!({ "exp": 1_700_000_000 })), unverified),
        (claims(json!({ "exp": null })), unverified),
        (
            Setup {
                wrong_signature: true,
                ..Default::default()
            },
            unverified,
        ),
        (tokens(json!({ "id_token": null })), unverified),
        (
            tokens(json!({ "scope": "openid profile email" })),
            "Permission to use the ChatGPT plan wasn't given",
        ),
        (
            tokens(json!({ "scope": null })),
            "Permission to use the ChatGPT plan wasn't given",
        ),
        (
            tokens(json!({ "refresh_token": null })),
            "wasn't what the app expected",
        ),
        (
            tokens(json!({ "expires_in": "SECRET-x" })),
            "wasn't what the app expected",
        ),
        (
            Setup {
                token_status: 400,
                ..Default::default()
            },
            "(invalid_grant)",
        ),
        (
            Setup {
                request: again(),
                claims: json!({ "sub": "user-sub-2" }),
                ..Default::default()
            },
            "This is a different ChatGPT account. To use it, add a new account in Hive.",
        ),
    ];
    for (setup, part) in cases {
        fails(setup, part).await;
    }
}

// ── Delivery, expiry, cancelling ────────────────────────────────────

#[tokio::test]
async fn reports_a_refused_delivery() {
    for (hive_post, part) in [
        (409, "no longer accepts this sign-in"),
        (403, "permission to manage this account"),
        (503, "can't reach Hive"),
    ] {
        let world = fails(
            Setup {
                hive_post,
                ..Default::default()
            },
            part,
        )
        .await;
        assert_eq!(world.exchanges(), 1);
    }
}

#[tokio::test]
async fn does_not_deliver_after_the_request_expired() {
    // The request runs out while OpenAI exchanges the code: the clock jumps
    // past it then, so a slow machine can't make it run out sooner.
    let expires = Timestamp::now() + Duration::from_secs(3600);
    let world = fails(
        Setup {
            request: json!({ "expires_at": expires }),
            clock_jump: Duration::from_secs(2 * 3600),
            ..Default::default()
        },
        "has expired",
    )
    .await;
    assert_eq!(world.exchanges(), 1);
}

#[tokio::test]
async fn can_be_cancelled_while_the_browser_is_open() {
    let world = world(Setup::default()).await;
    let hive = world.hive();
    let running = Running::new();
    let (_, cancelled) = running.begin();
    let mut redirect = String::new();
    let open = |url: &str| {
        let url = Url::parse(url).unwrap();
        redirect = url
            .query_pairs()
            .find(|(k, _)| k == "redirect_uri")
            .unwrap()
            .1
            .into_owned();
        running.cancel();
        Ok(())
    };
    let limit = Duration::from_secs(20);
    let (result, came_back) = sign_in(&hive, &world.openai, open, limit, cancelled).await;
    assert_eq!(result, SignInResult::Cancelled);
    assert!(!came_back);
    // The port is closed again.
    assert!(reqwest::get(&redirect).await.is_err());
    assert!(world.delivered().is_none());
}

#[tokio::test]
async fn can_be_cancelled_during_the_exchange() {
    let world = world(Setup {
        token_delay: Duration::from_secs(10),
        ..Default::default()
    })
    .await;
    let (cancel, cancelled) = oneshot::channel::<()>();
    let exchanging = world.hooks.exchanging.clone();
    tokio::spawn(async move {
        exchanging.notified().await;
        drop(cancel);
    });
    let result = world.run_until(cancelled, Duration::from_secs(20)).await;
    assert_eq!(result, SignInResult::Cancelled);
    assert!(world.page().contains("Sign-in cancelled"));
    assert!(world.delivered().is_none());
}

#[test]
fn a_new_sign_in_cancels_the_previous_one() {
    let running = Running::new();
    let (first, mut first_cancelled) = running.begin();
    let (second, mut second_cancelled) = running.begin();
    use oneshot::error::TryRecvError::{Closed, Empty};
    assert_eq!(first_cancelled.try_recv(), Err(Closed));
    // The end of the first one must not touch the second.
    running.end(first);
    assert_eq!(second_cancelled.try_recv(), Err(Empty));
    running.end(second);
    assert!(running.slot().is_none());
    running.cancel();
}

#[test]
fn a_cancelled_sign_in_that_ends_late_leaves_the_next_one_running() {
    use oneshot::error::TryRecvError::{Closed, Empty};
    let running = Running::new();
    let (first, _first_cancelled) = running.begin();
    running.cancel();
    let (second, mut second_cancelled) = running.begin();
    assert_ne!(first, second);
    // The first one was delivering, so it ends only now.
    running.end(first);
    assert_eq!(second_cancelled.try_recv(), Err(Empty));
    running.cancel();
    assert_eq!(second_cancelled.try_recv(), Err(Closed));
}

// ── Next to a WorkFort sign-in ──────────────────────────────────────

#[tokio::test]
async fn runs_next_to_a_workfort_sign_in() {
    use tauri::Listener;

    let _lock = crate::loopback::TEST_LOCK.lock().await;
    let app = tauri::test::mock_app();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    app.listen(crate::loopback::CALLBACK_EVENT, move |event| {
        tx.send(event.payload().to_string()).unwrap();
    });
    let port = {
        let free = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        free.local_addr().unwrap().port()
    };
    let redirect = format!("http://127.0.0.1:{port}/auth/callback");
    let attempt = crate::loopback::Attempt::begin();
    crate::loopback::start(app.handle().clone(), &redirect, "workfort".into(), &attempt)
        .await
        .unwrap();

    // Neither a finished nor a cancelled provider sign-in stops it.
    let world = world(Setup::default()).await;
    assert_eq!(world.run().await, SignInResult::Delivered);
    cancel_provider_sign_in();

    let callback = format!("{redirect}?code=c&state=workfort");
    assert!(http_get(&callback).await.contains("Sign-in complete"));
    let event = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await;
    assert_eq!(event.unwrap().unwrap(), json!(callback).to_string());

    // And cancelling a WorkFort sign-in doesn't stop a provider sign-in.
    let listener = PrivateListener::bind().await.unwrap();
    let redirect = format!("{}?code=c&state=s", listener.redirect_uri());
    crate::loopback::cancel();
    let (page, _) = tokio::join!(http_get(&redirect), async {
        let (_, browser) = listener.wait("s").await;
        browser.reply("Done", "").await;
    });
    assert!(page.contains("Done"));
}

// ── Go ──────────────────────────────────────────────────────────────

/// Needs Go and its module proxy; run with `mise run test-sealed-go`.
#[tokio::test]
#[ignore = "needs Go: mise run test-sealed-go"]
async fn a_go_program_can_decrypt_the_delivery() {
    use age::secrecy::ExposeSecret;
    use std::io::Write;
    use std::process::{Command, Stdio};

    let world = world(Setup::default()).await;
    assert_eq!(world.run().await, SignInResult::Delivered);
    let sealed = world.delivered().unwrap()["sealed"]
        .as_str()
        .unwrap()
        .to_string();
    let mut go = Command::new("go")
        .args(["run", ".", world.identity.to_string().expose_secret()])
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/age-decrypt"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("go is not installed");
    let mut stdin = go.stdin.take().unwrap();
    stdin.write_all(sealed.as_bytes()).unwrap();
    drop(stdin);
    let out = go.wait_with_output().unwrap();
    assert!(out.status.success());
    let content: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(content, world.unseal());
    assert_eq!(content["refresh_token"], REFRESH);
}
