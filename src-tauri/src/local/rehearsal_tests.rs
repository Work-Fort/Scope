//! Updates to the pinned versions, on a real Docker or Podman with the real
//! releases: from before games, and from the last pins. Ignored by default. Run it with
//!
//! ```sh
//! bash .mise/tasks/test-local-engine docker   # or: podman
//! ```
//!
//! which sets [`ENDPOINT_ENV`]. Every case sets up its own Local WorkFort and
//! removes it afterwards, so the engine must not have one: `init` deletes
//! whatever carries our label. The update also removes superseded images of
//! our repositories.

use super::*;
use crate::local::bollard_engine::BollardEngine;
use crate::local::games::SystemLoopback;
use crate::local::network::NetworkRuntime;
use crate::local::state::{LOCAL_CLIENT_ID, LOCAL_REDIRECT_URI};
use crate::local::updates::{self, ApplyOptions, ApplyStatus, ChannelReport};
use crate::local::{manifest, preflight};
use futures_util::FutureExt;
use reqwest::{Method, StatusCode};
use scope_core::infra::oidc;
use serde_json::{json, Value};
use std::future::Future;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::panic::AssertUnwindSafe;
use std::process::Command;
use tokio::sync::Notify;

/// The engine to use, e.g. `unix:///var/run/docker.sock`.
const ENDPOINT_ENV: &str = "WORKFORT_TEST_ENGINE";
/// What Local WorkFort ran before games.
const BEFORE_GAMES: &[(&str, &str)] = &[
    ("pylon", "v0.21.0"),
    ("flow", "v0.98.2"),
    ("combine", "v0.33.1"),
];
/// What it ran before Flow could read the numbers of Combine v0.70.0 and later.
const BEFORE_PROTO_NUMBERS: &[(&str, &str)] = &[
    ("pylon", "v0.40.0"),
    ("flow", "v0.98.2"),
    ("combine", "v0.69.3"),
];
const REPO: &str = "rehearsal";

/// The cases share one engine and one set of container names.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn say(msg: impl std::fmt::Display) {
    println!("[{}] {msg}", jiff::Timestamp::now().strftime("%H:%M:%S"));
}

/// Stops the app at a certain point: once Combine is healthy, its health check
/// never answers, and the caller drops the orchestrator's future.
struct StopAtCombine {
    inner: ReqwestProbe,
    combine: String,
    reached: Arc<Notify>,
}

#[async_trait]
impl HttpProbe for StopAtCombine {
    async fn healthy(&self, url: &str) -> bool {
        let healthy = self.inner.healthy(url).await;
        if healthy && url.starts_with(&self.combine) {
            self.reached.notify_one();
            std::future::pending::<()>().await;
        }
        healthy
    }
}

struct Rehearsal {
    orch: Orchestrator,
    client: reqwest::Client,
    ports: HostPorts,
    _dir: tempfile::TempDir,
}

/// What the old install had, to be found again after the update.
struct Before {
    subject: Value,
    refresh_token: String,
    team: Value,
    instance: String,
    /// The work item Flow opened a pull request for, and its links.
    item: String,
    links: Value,
    head: String,
}

/// The embedded manifest with other versions of some services.
fn manifest_with(versions: &[(&str, &str)]) -> StackManifest {
    let mut m = target();
    for (name, version) in versions {
        let s = m.services.iter_mut().find(|s| s.name == *name).unwrap();
        s.image = format!("ghcr.io/work-fort/{name}:{version}");
    }
    m
}

/// Runs `case` on a new install with the `old` versions and cleans up, also if it fails.
async fn rehearse<F, Fut>(name: &str, old: &[(&str, &str)], case: F)
where
    F: FnOnce(Arc<Rehearsal>) -> Fut,
    Fut: Future<Output = ()>,
{
    let endpoint = std::env::var(ENDPOINT_ENV)
        .unwrap_or_else(|_| panic!("set {ENDPOINT_ENV} to the engine's endpoint"));
    let _one = ONE_AT_A_TIME.lock().await;
    let engine = Arc::new(BollardEngine::connect(&endpoint).unwrap());
    let info = engine.info().await.unwrap();
    say(format!("=== {name}: {} {}", info.flavor, info.version));

    let theirs = engine.list_containers(LABEL_LOCAL, "1").await.unwrap();
    let volumes = engine.list_volumes(LABEL_LOCAL, "1").await.unwrap();
    assert!(
        theirs.is_empty() && volumes.is_empty() && !engine.network_exists(NETWORK).await.unwrap(),
        "this engine already has a Local WorkFort, which the test would delete: \
         containers {theirs:?}, volumes {volumes:?}"
    );

    let dir = tempfile::tempdir().unwrap();
    let old = manifest_with(old);
    let base = preflight::select_port_block(&old.port_block, None, preflight::loopback_port_free)
        .unwrap()
        .base;
    let paths = LocalPaths::new(dir.path());
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let orch = Orchestrator {
        engine,
        manifest: old,
        secrets: Arc::new(SecretStore::file_only(&paths.secrets_dir())),
        paths,
        probe: Arc::new(ReqwestProbe(client.clone())),
        loopback: Arc::new(SystemLoopback),
        progress: Arc::new(|p| {
            let service = p.service.unwrap_or_default();
            say(format!(
                "  {} {service} {}: {}",
                p.step, p.status, p.message
            ));
        }),
        platform: Platform::current(),
        health_timeout: Duration::from_secs(180),
        health_interval: Duration::from_secs(1),
    };
    let cfg = LocalConfig {
        engine_endpoint: endpoint,
        engine_flavor: info.flavor.clone(),
        port_base: base,
        host_alias: preflight::host_alias(&info.flavor).into(),
        initialized: false,
        initialized_at: None,
        max_workers: Some(1),
        game_port: None,
        app_gateway: false,
    };
    let r = Arc::new(Rehearsal {
        orch,
        client,
        ports: HostPorts { base },
        _dir: dir,
    });

    let run = async {
        let user = LocalUser {
            user_name: "rehearsal".into(),
            display_name: Some("Rehearsal".into()),
        };
        r.orch.init(cfg, &user, Some(1)).await.unwrap();
        case(r.clone()).await;
    };
    let result = AssertUnwindSafe(run).catch_unwind().await;
    if result.is_err() {
        for s in SERVICES.iter().map(|s| container_name(s)) {
            let logs = r.orch.engine.logs(&s, LOG_TAIL_ON_ERROR).await;
            say(format!(
                "--- {s}\n{}",
                logs.unwrap_or_else(|e| e.to_string())
            ));
        }
    }
    let cleaned = r.orch.reset(true).await;
    match result {
        Ok(()) => say(format!("=== {name}: passed")),
        Err(e) => {
            say(format!("=== {name}: FAILED (clean-up: {cleaned:?})"));
            std::panic::resume_unwind(e);
        }
    }
    cleaned.unwrap();
}

fn git(dir: &std::path::Path, key: &str, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=Rehearsal",
            "-c",
            "user.email=rehearsal@localhost",
        ])
        .args([
            "-c",
            &format!("http.extraHeader=Authorization: Bearer {key}"),
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", dir.join("no-config"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("this test needs git");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "git {args:?}: {err}");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn target() -> StackManifest {
    manifest::embedded().clone()
}

impl Rehearsal {
    /// The app after its own update, which brings the new versions.
    fn updated_app(&self) -> Orchestrator {
        let o = &self.orch;
        Orchestrator {
            engine: o.engine.clone(),
            manifest: target(),
            paths: o.paths.clone(),
            secrets: o.secrets.clone(),
            probe: o.probe.clone(),
            loopback: o.loopback.clone(),
            progress: o.progress.clone(),
            platform: o.platform,
            health_timeout: o.health_timeout,
            health_interval: o.health_interval,
        }
    }

    async fn update(&self) -> Result<updates::ApplyOutcome, String> {
        updates::apply(
            &self.updated_app(),
            &NetworkRuntime::default(),
            &ApplyOptions::default(),
            ChannelReport::default(),
        )
        .await
    }

    fn url(&self, service: &str, path: &str) -> String {
        format!(
            "{}{path}",
            self.ports.url(svc(&self.orch.manifest, service))
        )
    }

    async fn send(
        &self,
        token: &str,
        method: Method,
        service: &str,
        path: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut req = self
            .client
            .request(method, self.url(service, path))
            .bearer_auth(token);
        if !body.is_null() {
            req = req.json(&body);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        let body = serde_json::from_str(&text).unwrap_or(Value::String(text));
        (status, body)
    }

    async fn ask(
        &self,
        token: &str,
        method: Method,
        service: &str,
        path: &str,
        body: Value,
    ) -> Value {
        let (status, answer) = self.send(token, method.clone(), service, path, body).await;
        assert!(
            status.is_success(),
            "{method} {service} {path}: {status} {answer}"
        );
        answer
    }

    async fn get(&self, token: &str, service: &str, path: &str) -> Value {
        self.ask(token, Method::GET, service, path, Value::Null)
            .await
    }

    fn client_secret(&self) -> String {
        let key = oidc_client_secret_key(LOCAL_FORT_ID);
        self.orch.secrets.get(&key).unwrap().unwrap()
    }

    async fn discover(&self) -> oidc::OidcDiscovery {
        oidc::discover(&self.client, &self.url("pylon", ""))
            .await
            .unwrap()
    }

    /// Signs in as the app does: (JWT, refresh token).
    async fn sign_in(&self) -> (String, String) {
        let discovery = self.discover().await;
        let issuer = self.url("pylon", "");
        let config = oidc::OidcConfig {
            server_url: issuer.clone(),
            issuer_url: issuer,
            client_id: LOCAL_CLIENT_ID.into(),
            redirect_uri: LOCAL_REDIRECT_URI.into(),
            scopes: Vec::new(),
        };
        let pkce = oidc::generate_pkce();
        let url = oidc::build_authorization_url(&discovery, &config, &pkce).unwrap();
        let res = self.client.get(url).send().await.unwrap();
        let back = res.headers()["location"].to_str().unwrap();
        let code = oidc::parse_callback_url(back, &pkce.state).unwrap();
        let secret = self.client_secret();
        let tokens = oidc::exchange_code(
            &self.client,
            &discovery,
            &config,
            &pkce.verifier,
            &code,
            Some(&secret),
        )
        .await
        .unwrap();
        let jwt = oidc::preferred_oidc_jwt(&tokens).unwrap();
        (jwt, tokens.refresh_token.unwrap())
    }

    /// A key of the user for git.
    async fn git_key(&self, token: &str, name: &str) -> String {
        let made = self
            .ask(
                token,
                Method::POST,
                "combine",
                "/api/v1/user/tokens",
                json!({ "name": name }),
            )
            .await;
        made["token"].as_str().unwrap().to_string()
    }

    /// Has Flow open a pull request for `branch` in Combine, with Flow's own key.
    /// Returns the work item.
    async fn flow_opens_pull_request(&self, token: &str, instance: &str, branch: &str) -> String {
        let path = format!("/v1/instances/{instance}/items");
        let item = json!({ "title": branch, "fields": { "combine_branch": branch } });
        let item = self.ask(token, Method::POST, "flow", &path, item).await;
        let id = item["id"].as_str().unwrap().to_string();
        let path = format!("/v1/items/{id}/transition");
        let go = json!({ "transition_id": "rehearsal_go" });
        self.ask(token, Method::POST, "flow", &path, go).await;
        let pulls = self.pulls(token).await;
        assert!(pulls.contains(&branch.to_string()), "{pulls:?}");
        id
    }

    /// The links of a work item, among them its pull request.
    async fn links(&self, token: &str, item: &str) -> Value {
        self.get(token, "flow", &format!("/v1/items/{item}/links"))
            .await
    }

    /// The source branches of the repository's pull requests.
    async fn pulls(&self, token: &str) -> Vec<String> {
        let path = format!("/api/v1/repos/{REPO}/pulls");
        let list = self.get(token, "combine", &path).await;
        let list = list.as_array().unwrap().iter();
        list.map(|p| p["source_branch"].as_str().unwrap().to_string())
            .collect()
    }

    /// Signs in and leaves data in Combine, Hive and Flow.
    async fn use_it(&self) -> Before {
        let (token, refresh_token) = self.sign_in().await;
        let t = token.as_str();
        let user = self.get(t, "combine", "/api/v1/user").await;

        let repo = json!({ "name": REPO, "private": true });
        self.ask(t, Method::POST, "combine", "/api/v1/repos", repo)
            .await;
        let key = self.git_key(t, "before").await;
        let dir = tempfile::tempdir().unwrap();
        let url = self.url("combine", &format!("/{REPO}.git"));
        let run = |args: &[&str]| git(dir.path(), &key, args);
        run(&["init", "-q"]);
        run(&["commit", "-q", "--allow-empty", "-m", "one"]);
        run(&["push", "-q", &url, "HEAD:refs/heads/main"]);
        let head = run(&["rev-parse", "HEAD"]);
        run(&["commit", "-q", "--allow-empty", "-m", "two"]);
        run(&["push", "-q", &url, "HEAD:refs/heads/before"]);

        let team = json!({ "name": REPO });
        let team = self.ask(t, Method::POST, "hive", "/v1/teams", team).await;
        let template = json!({ "name": "Rehearsal" });
        let template = self
            .ask(t, Method::POST, "flow", "/v1/templates", template)
            .await;
        let steps = json!({
            "steps": [
                { "id": "rehearsal_open", "key": "open", "name": "Open", "type": "task", "position": 0 },
                { "id": "rehearsal_pr", "key": "pr", "name": "PR", "type": "task", "position": 1 },
            ],
            "transitions": [{
                "id": "rehearsal_go", "key": "go", "name": "Go",
                "from_step_id": "rehearsal_open", "to_step_id": "rehearsal_pr",
            }],
            "integration_hooks": [{
                "id": "rehearsal_hook", "transition_id": "rehearsal_go", "event": "on_transition",
                "adapter_type": "combine", "action": "open_pr",
                "config": { "repo": REPO, "base": "main" },
            }],
        });
        let path = format!("/v1/templates/{}", template["id"].as_str().unwrap());
        self.ask(t, Method::PATCH, "flow", &path, steps).await;
        let instance = json!({
            "template_id": template["id"], "team_id": team["ID"], "name": "Rehearsal",
        });
        let instance = self
            .ask(t, Method::POST, "flow", "/v1/instances", instance)
            .await;
        let instance = instance["id"].as_str().unwrap().to_string();
        let item = self.flow_opens_pull_request(t, &instance, "before").await;
        let links = self.links(t, &item).await;
        assert!(links.to_string().contains(REPO), "{links}");
        say("the old install has a signed-in user, a repository, a pull request and a team");
        Before {
            subject: user["subject"].clone(),
            refresh_token,
            team: team["ID"].clone(),
            instance,
            item,
            links,
            head,
        }
    }

    /// Everything the old install had is there and still works.
    async fn assert_data_kept(&self, before: &Before) {
        // The app stays signed in.
        let tokens = oidc::refresh_tokens(
            &self.client,
            &self.discover().await,
            LOCAL_CLIENT_ID,
            &before.refresh_token,
            Some(&self.client_secret()),
        )
        .await
        .unwrap();
        let token = oidc::preferred_oidc_jwt(&tokens).unwrap();
        let t = token.as_str();
        let user = self.get(t, "combine", "/api/v1/user").await;
        assert_eq!(user["subject"], before.subject);
        assert_eq!(user["super_admin"], true, "{user}");
        self.sign_in().await;

        assert_eq!(self.pulls(t).await, ["before"]);
        let key = self.git_key(t, "after").await;
        let dir = tempfile::tempdir().unwrap();
        let url = self.url("combine", &format!("/{REPO}.git"));
        let run = |args: &[&str]| git(dir.path(), &key, args);
        run(&["clone", "-q", "--branch", "main", &url, "."]);
        assert_eq!(run(&["rev-parse", "HEAD"]), before.head);
        run(&["commit", "-q", "--allow-empty", "-m", "three"]);
        run(&["push", "-q", "origin", "HEAD:refs/heads/after"]);

        // Flow kept its data and works with the new Combine. Hive never calls Combine.
        assert_eq!(self.links(t, &before.item).await, before.links);
        self.flow_opens_pull_request(t, &before.instance, "after")
            .await;
        let teams = self.get(t, "hive", "/v1/teams").await;
        let mut teams = teams.as_array().unwrap().iter();
        assert!(teams.any(|x| x["ID"] == before.team));
        // Pylon's key for Combine is there, once.
        let keys = self
            .get(t, "combine", "/api/v1/api-keys?principal=pylon")
            .await;
        assert_eq!(keys.as_array().unwrap().len(), 1, "{keys}");
        say("the data is there; sign-in, git, Flow with Combine, and Hive work");
    }

    /// The new versions run, are ready for games, and no seed is left.
    async fn assert_updated(&self) {
        let app = self.updated_app();
        let cfg = app.require_config().unwrap();
        assert!(cfg.app_gateway && cfg.game_port.is_some(), "{cfg:?}");
        let status = app.status().await.unwrap();
        for s in &status.services {
            assert!(s.healthy, "{s:?}");
        }
        let engine = &app.engine;
        let all = app.containers_by_name().await.unwrap();
        for s in SERVICES {
            let c = &all[&container_name(s)];
            say(format!("{} runs {}", c.name, c.image));
            assert_eq!(c.image, svc(&app.manifest, s).reference());
        }
        assert!(!all.contains_key(LOCAL_INIT_CONTAINER));
        assert!(engine
            .list_volumes(LABEL_SEED, "1")
            .await
            .unwrap()
            .is_empty());
        assert!(!engine.volume_exists(&seed_volume("combine")).await.unwrap());
        assert!(engine
            .list_containers(LABEL_SEED, "1")
            .await
            .unwrap()
            .is_empty());
        let left = updates::inspect(&app, ChannelReport::default())
            .await
            .unwrap();
        assert!(!left.pending, "still pending: {:?}", left.components);
    }

    /// Starts the updated app and stops it while Combine runs with the seed.
    async fn stop_app_while_combine_has_the_seed(&self) {
        let reached = Arc::new(Notify::new());
        let mut app = self.updated_app();
        app.probe = Arc::new(StopAtCombine {
            inner: ReqwestProbe(self.client.clone()),
            combine: self.url("combine", ""),
            reached: reached.clone(),
        });
        tokio::select! {
            r = app.start() => panic!("start ended before Combine was healthy: {r:?}"),
            _ = reached.notified() => {}
        }
        let engine = &self.orch.engine;
        let seeded = engine.list_containers(LABEL_SEED, "1").await.unwrap();
        assert_eq!(seeded.len(), 1, "{seeded:?}");
        assert_eq!(seeded[0].name, container_name("combine"));
        assert!(engine.volume_exists(&seed_volume("combine")).await.unwrap());
        assert!(!app.require_config().unwrap().app_gateway);
        say("the app stopped while Combine runs with the seed");
    }

    /// Stops the updated app while `local-init` runs.
    async fn stop_app_during_local_init(&self) {
        let app = self.updated_app();
        for name in ["pylon", "combine"] {
            let image = svc(&app.manifest, name).reference();
            app.engine.pull_image(&image).await.unwrap();
        }
        // The first half of `begin_games_setup`, which goes on to wait.
        let cfg = app.require_config().unwrap();
        app.reserve_game_port(cfg).await.unwrap();
        app.start_gateway_init(self.ports).await.unwrap();
        assert!(!app.require_config().unwrap().app_gateway);
        say("the app stopped during local-init");
    }

    /// The game port reaches Pylon on both loopback addresses only.
    async fn assert_game_port_on_loopback_only(&self) {
        let port = self.orch.require_config().unwrap().game_port.unwrap();
        assert!(SystemLoopback.has_ipv6(), "this case needs ::1");
        // Pylon listens only while something can be opened.
        let (token, _) = self.sign_in().await;
        let host = "app-rehearsal.localhost";
        let route = json!({ "route": {
            "project_id": "prj_rehearsal",
            "listener": {
                "protocol": "ROUTE_PROTOCOL_HTTP", "port": games::CONTAINER_PORT,
                "match": { "host": host },
            },
            "upstream": { "static_bundle": { "app_id": "rehearsal", "digest": "a".repeat(64) } },
            "access": { "mode": "ROUTE_ACCESS_MODE_TICKET" },
        }});
        self.ask(&token, Method::POST, "pylon", "/v1/routes", route)
            .await;

        for ip in ["127.0.0.1", "[::1]"] {
            let req = self.client.get(format!("http://{ip}:{port}/"));
            let res = req.header("Host", format!("{host}:{port}")).send().await;
            let res = res.unwrap_or_else(|e| panic!("{ip}:{port}: {e:?}"));
            let status = res.status();
            let body = res.text().await.unwrap();
            say(format!("{ip}:{port} answers {status} {body}"));
            // Pylon's answer to someone who didn't launch the game.
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert!(serde_json::from_str::<Value>(&body).unwrap()["code"].is_string());
        }

        for ip in other_addresses() {
            let to = SocketAddr::new(ip, port);
            let open = TcpStream::connect_timeout(&to, Duration::from_secs(3));
            say(format!("{to}: {:?}", open.as_ref().map(|_| "open")));
            assert!(open.is_err(), "the game port is open on {ip}");
        }
        let listening = listening_on(port);
        say(format!("listening on port {port}: {listening:?}"));
        assert!(listening.iter().all(IpAddr::is_loopback), "{listening:?}");
    }
}

/// This computer's own addresses towards other networks. Sends nothing.
fn other_addresses() -> Vec<IpAddr> {
    let own = |bind: &str, to: &str| {
        let s = UdpSocket::bind(bind).ok()?;
        s.connect(to).ok()?;
        s.local_addr().ok().map(|a| a.ip())
    };
    [
        own("0.0.0.0:0", "192.0.2.1:9"),
        own("[::]:0", "[2001:db8::1]:9"),
    ]
    .into_iter()
    .flatten()
    .filter(|ip| !ip.is_loopback())
    .collect()
}

/// The addresses something listens on at `port` (Linux; elsewhere empty).
fn listening_on(port: u16) -> Vec<IpAddr> {
    let mut found = Vec::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let text = std::fs::read_to_string(file).unwrap_or_default();
        for line in text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            let Some((addr, p)) = cols.get(1).and_then(|a| a.split_once(':')) else {
                continue;
            };
            // 0A is LISTEN.
            if cols.get(3) != Some(&"0A") || u16::from_str_radix(p, 16) != Ok(port) {
                continue;
            }
            // Groups of four bytes, each in the machine's byte order.
            let bytes: Vec<u8> = (0..addr.len() / 8)
                .flat_map(|i| {
                    let word = u32::from_str_radix(&addr[i * 8..i * 8 + 8], 16).unwrap();
                    word.to_ne_bytes()
                })
                .collect();
            found.push(match <[u8; 4]>::try_from(bytes.as_slice()) {
                Ok(v4) => IpAddr::from(v4),
                Err(_) => IpAddr::from(<[u8; 16]>::try_from(bytes.as_slice()).unwrap()),
            });
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real container engine: see .mise/tasks/test-local-engine"]
async fn case_1_and_4_the_update_keeps_the_data_and_opens_the_game_port() {
    rehearse("cases 1 and 4", BEFORE_GAMES, |r| async move {
        let before = r.use_it().await;
        let outcome = r.update().await.unwrap();
        assert_eq!(outcome.status, ApplyStatus::Updated);
        assert!(outcome.warnings.is_empty(), "{:?}", outcome.warnings);
        r.assert_updated().await;
        r.assert_data_kept(&before).await;
        say("case 1 passed");
        r.assert_game_port_on_loopback_only().await;
        say("case 4 passed");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real container engine: see .mise/tasks/test-local-engine"]
async fn case_2_an_update_interrupted_during_local_init_completes() {
    rehearse("case 2", BEFORE_GAMES, |r| async move {
        let before = r.use_it().await;
        // The app is gone, and local-init runs to its end.
        r.stop_app_during_local_init().await;
        // Again, and this time local-init is stopped as well.
        r.stop_app_during_local_init().await;
        let _ = r.orch.engine.stop_container(LOCAL_INIT_CONTAINER).await;
        r.update().await.unwrap();
        r.assert_updated().await;
        r.assert_data_kept(&before).await;
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real container engine: see .mise/tasks/test-local-engine"]
async fn case_3_an_update_interrupted_while_combine_has_the_seed_completes() {
    rehearse("case 3", BEFORE_GAMES, |r| async move {
        let before = r.use_it().await;
        r.stop_app_while_combine_has_the_seed().await;
        // Again, and this time the containers are stopped as well.
        r.stop_app_while_combine_has_the_seed().await;
        r.updated_app().stop().await.unwrap();
        r.updated_app().start().await.unwrap();
        r.assert_updated().await;
        r.assert_data_kept(&before).await;
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real container engine: see .mise/tasks/test-local-engine"]
async fn case_5_a_taken_game_port_stops_the_update_and_nothing_else() {
    rehearse("case 5", BEFORE_GAMES, |r| async move {
        let before = r.use_it().await;
        // An earlier try saved the port. Without one, another port is chosen.
        let mut cfg = r.orch.require_config().unwrap();
        let port = games::choose_port(&target(), cfg.port_base, &SystemLoopback).unwrap();
        cfg.game_port = Some(port);
        r.orch.paths.save_config(&cfg).unwrap();
        let running = r.orch.containers_by_name().await.unwrap();

        for ip in ["127.0.0.1", "::1"] {
            let other = TcpListener::bind((ip, port)).unwrap();
            let app = r.updated_app();
            for (how, err) in [
                ("update", r.update().await.map(|_| ()).unwrap_err()),
                ("start", app.start().await.map(|_| ()).unwrap_err()),
            ] {
                say(format!("{how} with {ip}:{port} taken: {err}"));
                assert_eq!(err, games::port_taken(port));
            }
            drop(other);
            let now = r.orch.containers_by_name().await.unwrap();
            for (name, c) in &running {
                assert_eq!(
                    (&c.image, "running"),
                    (&now[name].image, now[name].state.as_str())
                );
            }
            let status = r.orch.status().await.unwrap();
            assert!(status.services.iter().all(|s| s.healthy), "{status:?}");
        }
        // With the port free again, the same update goes through.
        r.update().await.unwrap();
        r.assert_updated().await;
        r.assert_data_kept(&before).await;
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a real container engine: see .mise/tasks/test-local-engine"]
async fn case_6_the_update_from_the_last_versions_keeps_the_data() {
    rehearse("case 6", BEFORE_PROTO_NUMBERS, |r| async move {
        let before = r.use_it().await;
        let port = r.orch.require_config().unwrap().game_port;
        assert!(port.is_some());
        let outcome = r.update().await.unwrap();
        assert_eq!(outcome.status, ApplyStatus::Updated);
        assert!(outcome.warnings.is_empty(), "{:?}", outcome.warnings);
        r.assert_updated().await;
        assert_eq!(r.orch.require_config().unwrap().game_port, port);
        r.assert_data_kept(&before).await;
    })
    .await;
}
