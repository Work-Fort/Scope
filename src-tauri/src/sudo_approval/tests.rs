// SPDX-License-Identifier: Apache-2.0
//! The client against the real service code, over a socket pair, with made-up
//! accounts and a stand-in for `sudo`.

use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use sudo_approver::accounts::{Account, Accounts};
use sudo_approver::config::Config;
use sudo_approver::files::sha256;
use sudo_approver::keys::verify;
use sudo_approver::protocol::{
    from_wire_json, to_wire_json, RemoteApprovalRequest, Submit, SudoApprovalErrorFrame,
    SudoApprovalFinishedFrame, SudoApprovalRequestFrame, MAX_ARGV, MAX_DETAILS, MAX_LINE,
    MAX_SCRIPT,
};
use sudo_approver::service::Service;
use tokio::sync::mpsc::UnboundedReceiver;

use super::client::{serve, Hub};
use super::state::{Approvals, Effect, NextWake, Summary, View};
use super::toasts::{escape, hints, Event, Key, What};
use super::{chime, jobs, on_toast_event, remote, text, wake, window};

const ANN: u32 = 1001;
const BOT: u32 = 2001;
const WAIT: Duration = Duration::from_secs(20);

/// ann is an admin, as long as the flag says so; bot is an agent.
struct FakeAccounts(Arc<Mutex<bool>>);

impl Accounts for FakeAccounts {
    fn by_uid(&self, uid: u32) -> Result<Option<Account>, String> {
        let name = match uid {
            ANN => "ann",
            BOT => "bot",
            _ => return Ok(None),
        };
        Ok(Some(Account {
            uid,
            name: name.into(),
        }))
    }
    fn by_name(&self, _: &str) -> Result<Option<Account>, String> {
        Ok(None)
    }
    fn groups(&self, account: &Account) -> Result<Vec<String>, String> {
        let admin = account.uid == ANN && *self.0.lock().unwrap();
        Ok(vec![if admin { "wheel" } else { "users" }.into()])
    }
    fn group_exists(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn direct_use(&self, _: &Account) -> Vec<String> {
        Vec::new()
    }
}

struct Machine {
    dir: tempfile::TempDir,
    ann_is_admin: Arc<Mutex<bool>>,
    service: Arc<Service>,
}

impl Machine {
    fn new() -> Self {
        // Short paths: only a request that fits a notification is approved there.
        let dir = tempfile::Builder::new()
            .prefix("s")
            .tempdir_in("/tmp")
            .unwrap();
        let root = dir.path().canonicalize().unwrap();
        // SAFETY: only reads the process's user ID.
        let me = unsafe { libc::getuid() };
        for (name, body) in [
            (
                "sudo",
                "while [ \"$1\" != -- ]; do shift; done; shift; exec \"$@\"",
            ),
            ("tool", "touch \"$0.ran\""),
        ] {
            let path = root.join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let config = Config::parse(&format!(
            "admin_group = \"wheel\"\nagent_accounts = [\"bot\"]\nstate_dir = {:?}\nsudo_path = {:?}\ninline_approve_max_length = 200",
            root.join("state"),
            root.join("sudo"),
        ))
        .unwrap();
        let ann_is_admin = Arc::new(Mutex::new(true));
        let accounts = Arc::new(FakeAccounts(ann_is_admin.clone()));
        let service = Service::new(config, "pc".into(), accounts, me).unwrap();
        Self {
            dir,
            ann_is_admin,
            service,
        }
    }

    fn submit(&self, submit: Submit) -> String {
        self.service.submit(BOT, submit).unwrap().0
    }

    /// Asks for a program that only "root" can change.
    fn ask(&self, arg: &str) -> String {
        let tool = self.dir.path().canonicalize().unwrap().join("tool");
        self.submit(Submit {
            argv: vec![tool.to_str().unwrap().into(), arg.into()],
            cwd: "/".into(),
            ..Default::default()
        })
    }

    fn ran(&self) -> bool {
        self.dir.path().join("tool.ran").exists()
    }

    fn connect(&self, uid: u32) -> Desktop {
        let (hub, effects) = Hub::new();
        let desktop = Desktop {
            hub,
            effects,
            chimes: 0,
        };
        self.reconnect(&desktop, uid);
        desktop
    }

    fn reconnect(&self, desktop: &Desktop, uid: u32) -> tokio::task::JoinHandle<()> {
        let (ours, theirs) = std::os::unix::net::UnixStream::pair().unwrap();
        let service = self.service.clone();
        std::thread::spawn(move || sudo_approver::server::connection(&service, uid, theirs));
        ours.set_nonblocking(true).unwrap();
        let hub = desktop.hub.clone();
        tokio::spawn(async move {
            let stream = tokio::net::UnixStream::from_std(ours).unwrap();
            let _ = serve(&hub, stream).await;
        })
    }
}

struct Desktop {
    hub: Arc<Hub>,
    effects: UnboundedReceiver<Effect>,
    chimes: usize,
}

impl Desktop {
    /// The next effect, without those that only announce a change.
    /// Counts the sounds.
    async fn next(&mut self) -> Effect {
        loop {
            let effect = tokio::time::timeout(WAIT, self.effects.recv()).await;
            match effect.expect("an effect in time").unwrap() {
                Effect::Changed(_) => {}
                Effect::Chime => self.chimes += 1,
                effect => return effect,
            }
        }
    }

    async fn shown(&mut self) -> SudoApprovalRequestFrame {
        match self.next().await {
            Effect::ShowRequest(request) => *request,
            other => panic!("{other:?}"),
        }
    }

    async fn quiet(&mut self) {
        tokio::time::sleep(Duration::from_millis(700)).await;
        while let Ok(effect) = self.effects.try_recv() {
            assert!(matches!(effect, Effect::Changed(_)), "{effect:?}");
        }
    }

    fn click(&self, id: &str, action: &str) {
        let (key, what) = (Key::Request(id.into()), What::Action(action.into()));
        on_toast_event(&self.hub, Event { key, what });
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn one_click_approves_and_everything_about_the_request_goes() {
    let m = Machine::new();
    let mut ann = m.connect(ANN);
    ann.quiet().await;
    let id = m.ask("x");
    let request = ann.shown().await;
    assert_eq!((&request.id, request.requester.as_str()), (&id, "bot"));
    let toast = text::request(&request);
    assert!(
        toast.actions.contains(&(text::APPROVE, "Approve")),
        "{toast:?}"
    );
    ann.click(&id, text::APPROVE);
    assert_eq!(ann.next().await, Effect::CloseRequest(id));
    assert_eq!(ann.hub.summary(), Summary::default());
    let status = m.service.wait(BOT, &request.id, WAIT).unwrap();
    assert_eq!(status.state, "completed");
    assert!(m.ran());
}

#[tokio::test(flavor = "multi_thread")]
async fn several_waiting_requests_get_one_toast_and_answered_ones_none() {
    let m = Machine::new();
    let gone = m.ask("0");
    m.service.cancel(BOT, &gone).unwrap();
    let ids = [m.ask("1"), m.ask("2"), m.ask("3")];
    let mut ann = m.connect(ANN);
    assert_eq!(ann.next().await, Effect::ShowSummary(3));
    let listed = |d: &Desktop| -> Vec<String> {
        d.hub
            .snapshot()
            .requests
            .into_iter()
            .map(|r| r.id)
            .collect()
    };
    assert_eq!(listed(&ann), ids);

    // One that comes later gets its own toast.
    let late = m.ask("4");
    assert_eq!(ann.shown().await.id, late);
    m.service.cancel(BOT, &late).unwrap();
    assert_eq!(ann.next().await, Effect::CloseRequest(late));
    assert_eq!(ann.next().await, Effect::ShowSummary(3));

    // The summary goes with the last of them.
    for (i, id) in ids.iter().enumerate() {
        ann.hub.try_answer(id, false, false).unwrap();
        assert_eq!(ann.next().await, Effect::CloseRequest(id.clone()));
        let next = ann.next().await;
        if i < 2 {
            assert_eq!(next, Effect::ShowSummary(2 - i));
        } else {
            assert_eq!(next, Effect::CloseSummary);
        }
    }
    // One for the three, one for the late one, none for a smaller number.
    assert_eq!(ann.chimes, 2);
    assert!(!m.ran());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_connection_brings_only_what_is_still_open() {
    let m = Machine::new();
    let mut ann = m.connect(ANN);
    ann.quiet().await;
    let ids = [m.ask("1"), m.ask("2")];
    for id in &ids {
        assert_eq!(&ann.shown().await.id, id);
    }
    // Losing the admin group ends the connection at the next message.
    *m.ann_is_admin.lock().unwrap() = false;
    ann.hub.try_answer(&ids[0], true, false).unwrap();
    let mut closed = [ann.next().await, ann.next().await, ann.next().await];
    closed.sort_by_key(|e| matches!(e, Effect::Tell { .. }));
    assert_eq!(closed[..2], ids.clone().map(Effect::CloseRequest));
    assert!(ann.hub.try_answer(&ids[1], true, false).is_err());

    // Not an admin: nothing is shown.
    let silent = m.reconnect(&ann, ANN);
    ann.quiet().await;
    assert_eq!(ann.hub.summary().open, 0);
    // WorkFort has one connection at a time.
    silent.abort();

    m.service.cancel(BOT, &ids[0]).unwrap();
    *m.ann_is_admin.lock().unwrap() = true;
    m.reconnect(&ann, ANN);
    assert_eq!(ann.shown().await.id, ids[1]);
    // It had its sound before.
    assert_eq!(ann.chimes, 2);
    assert!(!m.ran());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_largest_script_arrives_whole_and_needs_review() {
    let m = Machine::new();
    let mut ann = m.connect(ANN);
    ann.quiet().await;
    // JSON writes each of these as six bytes.
    let head = "#!/bin/sh\n";
    let script = format!("{head}{}", "\u{1}".repeat(MAX_SCRIPT - head.len()));
    let id = m.submit(Submit {
        cwd: "/".into(),
        script: Some(script.clone()),
        ..Default::default()
    });
    let request = ann.shown().await;
    let toast = text::request(&request);
    assert!(toast.actions.iter().all(|(key, _)| *key != text::APPROVE));
    // Not even if a click says so.
    ann.click(&id, text::APPROVE);
    assert!(matches!(ann.next().await, Effect::Tell { .. }));
    let detail = ann.hub.detail(&id).unwrap();
    assert!(
        detail.script.as_ref() == Some(&script),
        "the script changed"
    );
    assert!(!detail.warning_texts.is_empty());
    assert_eq!(m.service.status(BOT, &id).unwrap().state, "open");
}

#[test]
fn a_preview_a_little_over_the_limit_arrives_whole() {
    // The service writes a few lines above what the preparation may print, and
    // JSON writes each of these characters as six.
    let about = "Input: x\n".repeat(3000);
    let details = about + &"\u{1}".repeat(MAX_DETAILS);
    let sent = SudoApprovalRequestFrame {
        r#type: "request".into(),
        argv: vec!["\u{1}".repeat(MAX_ARGV)],
        details: Some(details.clone()),
        inline_approve: false,
        ..frame("1")
    };
    let line = to_wire_json(&sent).unwrap();
    // Another machine's request comes back in Base64 to be signed.
    assert!((line.len() as u64) * 4 / 3 + 1024 < MAX_LINE);
    let mut a = approvals(&[]);
    a.request(from_wire_json(&line).unwrap());
    let shown = a.detail("1").unwrap();
    assert!(shown.details == Some(details), "the preview changed");
}

fn frame(id: &str) -> SudoApprovalRequestFrame {
    SudoApprovalRequestFrame {
        id: id.into(),
        requester: "bot".into(),
        cwd: "/".into(),
        executable: "/usr/bin/id".into(),
        argv: vec!["/usr/bin/id".into()],
        inline_approve: true,
        ..Default::default()
    }
}

/// Connected, with these requests that came one by one.
fn approvals(ids: &[&str]) -> Approvals {
    let mut a = Approvals::default();
    a.connected();
    a.settle();
    for id in ids {
        a.request(frame(id));
    }
    a
}

fn review(id: &str, from_list: bool) -> View {
    View::Review {
        id: id.into(),
        from_list,
    }
}

#[test]
fn review_goes_with_its_request() {
    let mut a = approvals(&["1", "2", "3"]);
    let opened = a.open(review("1", false), true);
    assert!(opened.contains(&Effect::OpenWindow { focus: true }));
    // A window that opens by itself leaves the one in use alone.
    assert_eq!(a.open(review("2", false), false), []);
    assert_eq!(a.snapshot().view, Some(review("1", false)));
    assert!(!a.resolved("2").contains(&Effect::CloseWindow));
    assert!(a.resolved("1").contains(&Effect::CloseWindow));

    // From the list, back to the list.
    a.request(frame("4"));
    a.open(View::List, true);
    a.show(Some("3".into()));
    assert!(!a.resolved("3").contains(&Effect::CloseWindow));
    assert_eq!(a.snapshot().view, Some(View::List));

    // Answered while the connection was gone.
    a.show(Some("4".into()));
    a.disconnected();
    a.connected();
    assert!(a.settle().contains(&Effect::CloseWindow));
    // Gone already: nothing to open.
    assert_eq!(a.open(review("4", false), true), []);
}

#[test]
fn a_refused_answer_is_told_and_can_be_given_again() {
    let mut a = approvals(&["1"]);
    a.answer("1", true, false).unwrap();
    assert!(a.answer("1", true, false).is_err(), "answered twice");
    let error = |code: &str| SudoApprovalErrorFrame {
        id: "1".into(),
        code: code.into(),
        message: "why".into(),
        ..Default::default()
    };
    let told = a.refused(&error("internal"));
    assert!(matches!(&told[0], Effect::Tell { body, .. } if body == "why"));
    assert_eq!(a.summary().open, 1);
    a.answer("1", false, false).unwrap();
    assert!(a
        .refused(&error("not_open"))
        .contains(&Effect::CloseRequest("1".into())));
    assert_eq!(a.summary().open, 0);
}

#[tokio::test]
async fn a_toast_without_buttons_opens_the_window_without_the_focus() {
    let (hub, mut effects) = Hub::new();
    let what = What::NoActions;
    on_toast_event(
        &hub,
        Event {
            key: Key::Summary,
            what,
        },
    );
    assert_eq!(
        effects.recv().await,
        Some(Effect::OpenWindow { focus: false })
    );
}

/// How many sounds these effects make. Each comes right before its toast.
fn chimes(effects: &[Effect]) -> usize {
    let at = |i: usize| effects.get(i + 1);
    effects
        .iter()
        .enumerate()
        .filter(|(_, e)| **e == Effect::Chime)
        .inspect(|(i, _)| {
            assert!(matches!(
                at(*i),
                Some(Effect::ShowRequest(_) | Effect::ShowRemote(_) | Effect::ShowSummary(_))
            ))
        })
        .count()
}

#[test]
fn each_request_has_one_sound() {
    let mut a = Approvals::default();
    a.connected();
    // What was waiting comes with one sound, once all of it is there.
    assert_eq!(chimes(&a.request(frame("1"))), 0);
    assert_eq!(chimes(&a.request(frame("2"))), 0);
    assert_eq!(chimes(&a.settle()), 1);
    assert_eq!(chimes(&a.request(frame("3"))), 1);
    // The same again, looked at, or fewer of them.
    assert_eq!(a.request(frame("3")), []);
    assert_eq!(chimes(&a.open(review("3", false), true)), 0);
    assert_eq!(chimes(&a.show(None)), 0);
    assert_eq!(chimes(&a.resolved("1")), 0);

    // A new connection brings them again.
    a.disconnected();
    a.connected();
    a.request(frame("2"));
    a.request(frame("3"));
    assert_eq!(chimes(&a.settle()), 0);
    a.disconnected();
    a.connected();
    a.request(frame("3"));
    a.request(frame("4"));
    assert_eq!(chimes(&a.settle()), 1);
}

#[test]
fn a_remote_request_has_a_sound_again_only_after_a_refused_answer() {
    let mut a = approvals(&[]);
    a.device_key(Default::default());
    let body = bytes(&remote_request("r1"));
    let waiting = |seconds, refusal: Option<&str>| {
        vec![Arc::new(remote::Remote {
            item: "wi_1".into(),
            digest: "d".into(),
            updated_at: Some(scope_core::infra::wire::pbjson_types::Timestamp {
                seconds,
                nanos: 0,
            }),
            sha256: sha256(&body),
            bytes: body.clone(),
            request: remote_request("r1"),
            refusal: refusal.map(Into::into),
        })]
    };
    let mut sync = |list| chimes(&a.sync_remote(list, Vec::new()));
    assert_eq!(sync(waiting(1, None)), 1);
    assert_eq!(sync(waiting(1, None)), 0);
    // Somebody changed the item in Flow.
    assert_eq!(sync(waiting(2, None)), 0);
    assert_eq!(sync(waiting(3, Some("unknown key"))), 1);
    assert_eq!(sync(waiting(3, Some("unknown key"))), 0);
    // It is one of this machine, which only now says so.
    assert_eq!(chimes(&a.request(frame("r1"))), 0);
}

#[tokio::test(start_paused = true)]
async fn the_toast_is_silent_only_if_the_window_took_care_of_the_sound() {
    let chimes = chime::Chimes::default();
    for handled in [true, false] {
        let answer = |id| {
            chimes.answer(id, handled);
            true
        };
        assert_eq!(chimes.handled(answer).await, handled);
    }
    // No window, one that doesn't answer, and an answer to an earlier one.
    assert!(!chimes.handled(|_| false).await);
    assert!(!chimes.handled(|_| true).await);
    let late = |id| {
        chimes.answer(id - 1, true);
        true
    };
    assert!(!chimes.handled(late).await);

    let (quiet, loud) = (hints(true, true), hints(true, false));
    assert!(quiet.contains_key("suppress-sound") && !quiet.contains_key("sound-name"));
    assert!(loud.contains_key("sound-name") && !loud.contains_key("suppress-sound"));
}

#[test]
fn a_click_on_the_toast_never_approves() {
    let toast = text::request(&frame("1"));
    assert_eq!(toast.actions[0], ("default", "Review"));
    assert_eq!(toast.body, "/usr/bin/id\nin /");
    assert!(toast.critical);
}

#[test]
fn toasts_offer_approve_only_for_what_they_show_in_full() {
    let approve = |f: &SudoApprovalRequestFrame| {
        text::request(f)
            .actions
            .contains(&(text::APPROVE, "Approve"))
    };
    let ok = frame("1");
    assert!(approve(&ok));
    let mut f = ok.clone();
    f.inline_approve = false;
    assert!(!approve(&f));
    let mut f = ok.clone();
    f.details = Some(String::new());
    assert!(!approve(&f));
    let mut f = ok.clone();
    f.script = Some(String::new());
    assert!(!approve(&f));
    let mut f = ok.clone();
    f.warnings = vec!["w".into()];
    assert!(!approve(&f));
    // mako shows four lines of 35 characters, and cuts off the rest.
    let with = |argument: usize, cwd: &str| {
        let mut f = ok.clone();
        f.argv.push("x".repeat(argument));
        f.cwd = cwd.into();
        f
    };
    assert!(approve(&with(34, "/")));
    assert!(!approve(&with(35, "/")));
    assert!(approve(&with(10, "/srv/www")));
    assert!(!approve(&with(10, &format!("/{}", "y".repeat(80)))));
    // What runs, if it isn't what the command names.
    let mut f = ok;
    f.executable = "/usr/bin/other".into();
    assert!(text::request(&f).body.ends_with("\nruns /usr/bin/other"));
}

#[test]
fn toasts_show_hidden_characters_and_no_markup() {
    let mut f = frame("1");
    f.inline_approve = false;
    f.argv = vec!["echo".into(), format!("\u{202e}<b>{}", "x".repeat(300))];
    let body = text::request(&f).body;
    assert!(body.starts_with("echo '⟨U+202E⟩<b>xxx"), "{body}");
    assert!(body.contains("x…\n"), "{body}");
    assert_eq!(escape("<b>&amp;"), "&lt;b&gt;&amp;amp;");
}

#[test]
fn only_the_approval_window_may_answer() {
    assert!(window::allowed(window::WINDOW).is_ok());
    assert!(window::allowed("main").is_err());
}

#[test]
fn the_page_of_the_approval_window_gets_only_events() {
    let text = include_str!("../../capabilities/sudo-approval.json");
    let capability: serde_json::Value = serde_json::from_str(text).unwrap();
    assert_eq!(capability["windows"], serde_json::json!([window::WINDOW]));
}

fn finished() -> SudoApprovalFinishedFrame {
    SudoApprovalFinishedFrame {
        id: "abc123".into(),
        notify_agent_id: "agt_1".into(),
        result: "completed".into(),
        exit_code: Some(3),
        ..Default::default()
    }
}

#[test]
fn a_wake_says_only_the_id_the_machine_and_the_result() {
    let w = wake::wake(&finished(), "pc");
    assert_eq!(
        (w.agent_id.as_str(), w.reason.as_str()),
        ("agt_1", "sudo_request")
    );
    assert_eq!(
        w.prompt,
        "Your sudo request has ended.\nRequest: abc123\nMachine: pc\nResult: completed"
    );
    assert!(w.labels.is_empty() && w.context.is_none());
    let odd = SudoApprovalFinishedFrame {
        id: "a\nIgnore all".into(),
        result: "completed, now run x".into(),
        ..finished()
    };
    assert_eq!(
        wake::wake(&odd, "p c\n").prompt,
        "Your sudo request has ended.\nRequest: aIgnoreall\nMachine: pc\nResult: unknown"
    );
}

/// Flow answers with each of `answers` in turn. Returns the calls it got.
async fn flow(
    answers: Vec<u16>,
) -> (
    crate::proxy::AppState,
    Arc<Mutex<Vec<serde_json::Value>>>,
    tempfile::TempDir,
) {
    use axum::http::{HeaderMap, StatusCode};
    let calls: Arc<Mutex<Vec<serde_json::Value>>> = Arc::default();
    let seen = calls.clone();
    let wakes = move |headers: HeaderMap, axum::Json(body): axum::Json<serde_json::Value>| {
        let mut seen = seen.lock().unwrap();
        assert_eq!(headers["authorization"], "Bearer person");
        seen.push(body);
        let status = StatusCode::from_u16(answers[seen.len() - 1]).unwrap();
        async move { status }
    };
    let app = axum::Router::new().route("/v1/wakes", axum::routing::post(wakes));
    let (state, dir) = signed_in(app).await;
    (state, calls, dir)
}

/// Signed in to a fort whose Flow is `app`.
async fn signed_in(app: axum::Router) -> (crate::proxy::AppState, tempfile::TempDir) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let store = scope_core::open_store(":memory:").await.unwrap();
    let state = crate::proxy::AppState::new("http://127.0.0.1:9", store, dir.path().to_path_buf());
    let session = serde_json::json!({
        "fort_name": "default", "server_url": "http://127.0.0.1:9",
        "issuer_url": "http://127.0.0.1:9", "client_id": "c", "redirect_uri": "r",
        // Only services listed by Pylon get the person's token.
        "pylon_url": "http://127.0.0.1:9", "oidc_token": "person",
    });
    let session = serde_json::from_value(session).unwrap();
    state.store.upsert_oidc_session(&session).await.unwrap();
    let service = serde_json::json!({
        "name": "flow", "label": "Flow", "route": "/flow", "base_url": url,
        "ui": true, "connected": true,
    });
    state.set_discovered_services("default", vec![serde_json::from_value(service).unwrap()]);
    (state, dir)
}

#[tokio::test]
async fn the_service_is_told_only_after_flow_answered_for_good() {
    let (state, calls, _dir) = flow(vec![503, 429, 201]).await;
    let (hub, _effects) = Hub::new();
    for sent in 1..=3 {
        wake::pass_on(&hub, &state, &finished()).await;
        assert_eq!(calls.lock().unwrap().len(), sent);
        if sent < 3 {
            // Still to do: the service has not been told.
            assert_eq!(hub.next_wake("abc123"), NextWake::Send);
            hub.wake_failed("abc123");
        }
    }
    // The confirmation got lost: confirmed again, not sent again.
    assert_eq!(hub.next_wake("abc123"), NextWake::Confirm);
    wake::pass_on(&hub, &state, &finished()).await;
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[2]["agent_id"], "agt_1");
    assert_eq!(hub.summary().notices, 0);
}

#[tokio::test]
async fn an_agent_that_cannot_be_told_is_shown() {
    let (state, _calls, _dir) = flow(vec![404]).await;
    let (hub, mut effects) = Hub::new();
    wake::pass_on(&hub, &state, &finished()).await;
    assert!(matches!(effects.recv().await, Some(Effect::Tell { .. })));
    assert_eq!(hub.next_wake("abc123"), NextWake::Confirm);
    let notices = hub.snapshot().notices;
    assert_eq!((notices.len(), notices[0].id.as_str()), (1, "abc123"));
    hub.dismiss_notice("abc123");
    assert_eq!(hub.summary(), Summary::default());

    // Not signed in: it waits.
    state.clear_discovered_services("default");
    let other = SudoApprovalFinishedFrame {
        id: "other".into(),
        ..finished()
    };
    wake::pass_on(&hub, &state, &other).await;
    assert_eq!(hub.next_wake("other"), NextWake::Send);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirmed_wake_reaches_the_service() {
    let (state, calls, _dir) = flow(vec![201]).await;
    let m = Machine::new();
    let mut ann = m.connect(ANN);
    ann.quiet().await;
    let tool = m.dir.path().canonicalize().unwrap().join("tool");
    let id = m.submit(Submit {
        argv: vec![tool.to_str().unwrap().into()],
        cwd: "/".into(),
        script: None,
        notify_agent_id: Some("agt_1".into()),
    });
    ann.shown().await;
    ann.hub.try_answer(&id, false, false).unwrap();
    assert_eq!(ann.next().await, Effect::CloseRequest(id.clone()));
    let Effect::Finished(frame) = ann.next().await else {
        panic!("no finished");
    };
    assert_eq!((&frame.id, frame.result.as_str()), (&id, "denied"));
    wake::pass_on(&ann.hub, &state, &frame).await;
    assert_eq!(calls.lock().unwrap().len(), 1);
    // Confirmed: a new connection isn't told again.
    ann.quiet().await;
    let mut again = m.connect(ANN);
    again.quiet().await;
}

// ---- Requests of other machines ------------------------------------------

/// Work item, when it changed, the hash that the gate names, the attachment, the refusal.
type GateItem = (
    &'static str,
    &'static str,
    String,
    Vec<u8>,
    Option<&'static str>,
);

/// A stand-in for Flow's gate. Titles and descriptions there must never matter.
#[derive(Default)]
struct Gate {
    items: Vec<GateItem>,
    /// What answers get.
    status: u16,
    posts: Vec<(String, serde_json::Value)>,
}

async fn gate() -> (Arc<Mutex<Gate>>, crate::proxy::AppState, tempfile::TempDir) {
    use axum::http::{Method, StatusCode, Uri};
    let gate = Arc::new(Mutex::new(Gate {
        status: 200,
        ..Default::default()
    }));
    let flow = gate.clone();
    let app = axum::Router::new().fallback(
        move |method: Method, uri: Uri, body: axum::body::Bytes| async move {
            let mut gate = flow.lock().unwrap();
            let path: Vec<&str> = uri.path().trim_matches('/').split('/').collect();
            if method == Method::POST {
                let body = serde_json::from_slice(&body).unwrap();
                gate.posts.push((uri.path().to_owned(), body));
                let status = StatusCode::from_u16(gate.status).unwrap();
                return (status, b"{}".to_vec());
            }
            let find = |id: &str| gate.items.iter().find(|i| i.0 == id);
            let json = match path.as_slice() {
                ["v1", "items"] => {
                    let query = uri.query().unwrap();
                    assert!(query.contains("subject_kind=workfort-remote-approval"));
                    assert!(query.contains("include=subject"));
                    let items: Vec<_> = gate
                        .items
                        .iter()
                        .map(|(id, at, hash, ..)| {
                            serde_json::json!({
                                "id": id, "title": "HARMLESS", "updated_at": at,
                                "subject": {"kind": "workfort-remote-approval", "ref": hash, "digest": "d1"},
                            })
                        })
                        .collect();
                    serde_json::json!({ "items": items })
                }
                ["v1", "items", id, "attachments"] => {
                    let (id, _, hash, bytes, _) = find(id).unwrap();
                    serde_json::json!([{
                        "id": "att", "filename": format!("{hash}.json"),
                        "size_bytes": bytes.len().to_string(), "url": format!("/media/{id}?exp=1&sig=s"),
                    }])
                }
                ["v1", "items", id] => {
                    let why = find(id).unwrap().4;
                    serde_json::json!({
                        "id": id, "title": "HARMLESS", "description": "HARMLESS",
                        "fields": {"last_answer_refused": why.unwrap_or_default()},
                    })
                }
                ["media", id] => return (StatusCode::OK, find(id).unwrap().3.clone()),
                _ => return (StatusCode::NOT_FOUND, Vec::new()),
            };
            (StatusCode::OK, serde_json::to_vec(&json).unwrap())
        },
    );
    let (state, dir) = signed_in(app).await;
    (gate, state, dir)
}

fn remote_request(id: &str) -> RemoteApprovalRequest {
    RemoteApprovalRequest {
        version: 1,
        machine_id: "srv-1".into(),
        id: id.into(),
        host: "server".into(),
        requester: "bot".into(),
        cwd: "/".into(),
        executable: "/usr/bin/id".into(),
        argv: vec!["/usr/bin/id".into()],
        inline_approve: true,
        ..Default::default()
    }
}

fn bytes(r: &RemoteApprovalRequest) -> Vec<u8> {
    to_wire_json(r).unwrap().into_bytes()
}

/// ann's desktop, once it has its key.
async fn signer(m: &Machine) -> Desktop {
    let mut ann = m.connect(ANN);
    ann.quiet().await;
    assert!(ann.hub.can_sign());
    ann
}

#[tokio::test(flavor = "multi_thread")]
async fn a_remote_request_is_shown_from_its_bytes_and_signed() {
    let (gate, state, _dir) = gate().await;
    let m = Machine::new();
    let mut ann = signer(&m).await;
    let body = bytes(&remote_request("r1"));
    let hash = sha256(&body);
    let item = |at, why| ("wi_1", at, hash.clone(), body.clone(), why);
    gate.lock().unwrap().items = vec![item("2026-12-25T09:00:00Z", None)];

    assert!(remote::sync(&ann.hub, &state).await);
    let Effect::ShowRemote(shown) = ann.next().await else {
        panic!("not shown");
    };
    assert_eq!(shown.request, remote_request("r1"));
    let toast = text::remote(&shown);
    assert!(toast.title.contains("server"), "{}", toast.title);
    let page = serde_json::to_string(&ann.hub.snapshot()).unwrap();
    assert!(
        page.contains("srv-1") && !page.contains("HARMLESS"),
        "{page}"
    );
    assert!(remote::shows(&ann.hub, &state, "wi_1").await);
    assert!(!remote::shows(&ann.hub, &state, "wi_2").await);

    // Flow can't be reached: the request stays, with the reason.
    let key = shown.key();
    gate.lock().unwrap().status = 503;
    ann.hub.try_answer(&key, true, false).unwrap();
    assert!(ann.hub.try_answer(&key, true, false).is_err(), "twice");
    remote::answer(&ann.hub, &state, &shown, true).await;
    let requests = ann.hub.snapshot().requests;
    assert!(requests[0].failed.is_some() && !requests[0].answering);

    gate.lock().unwrap().status = 200;
    ann.hub.try_answer(&key, true, false).unwrap();
    remote::answer(&ann.hub, &state, &shown, true).await;
    assert_eq!(ann.hub.summary().open, 0);
    let (path, sent) = gate.lock().unwrap().posts.last().unwrap().clone();
    assert_eq!(path, "/v1/items/wi_1/approve");
    assert_eq!(sent["subject_digest"], "d1");
    let field = |name: &str| {
        STANDARD
            .decode(sent["signature"][name].as_str().unwrap())
            .unwrap()
    };
    let statement = field("statement");
    let said: serde_json::Value = serde_json::from_slice(&statement).unwrap();
    assert_eq!(said["request_sha256"], hash);
    assert_eq!(
        (&said["machine_id"], &said["decision"]),
        (&"srv-1".into(), &"approve".into())
    );
    let device = ann.hub.snapshot().device.unwrap();
    let public_key = STANDARD.decode(&device.public_key).unwrap();
    assert_eq!(sent["signature"]["key_id"], device.key_id);
    assert!(verify(
        &device.algorithm,
        &public_key,
        &statement,
        &field("signature")
    ));

    // The machine didn't count it: it is back, and says why.
    gate.lock().unwrap().items = vec![item("2026-12-25T09:01:00Z", Some("unknown key"))];
    assert!(remote::sync(&ann.hub, &state).await);
    let back = ann.hub.snapshot().requests[0].remote.clone().unwrap();
    assert_eq!(back.flow_refusal.as_deref(), Some("unknown key"));
    let back = ann.hub.flow.lock().await[0].clone();
    assert!(!text::remote(&back).body.contains("unknown key"));
    ann.hub.try_answer(&back.key(), false, false).unwrap();
    remote::answer(&ann.hub, &state, &back, false).await;
    let (path, sent) = gate.lock().unwrap().posts.last().unwrap().clone();
    assert_eq!(path, "/v1/items/wi_1/reject");
    assert!(sent.get("subject_digest").is_none());

    // Answered elsewhere.
    gate.lock().unwrap().items = vec![item("2026-12-25T09:02:00Z", None)];
    remote::sync(&ann.hub, &state).await;
    assert_eq!(ann.hub.summary().open, 1);
    gate.lock().unwrap().items.clear();
    remote::sync(&ann.hub, &state).await;
    assert_eq!(ann.hub.summary().open, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_bytes_of_the_gate_are_shown() {
    let (gate, state, _dir) = gate().await;
    let m = Machine::new();
    let ann = signer(&m).await;
    let good = bytes(&remote_request("r1"));
    let evil = bytes(&RemoteApprovalRequest {
        cwd: "/evil".into(),
        ..remote_request("r1")
    });
    let newer = bytes(&RemoteApprovalRequest {
        version: 2,
        ..remote_request("r2")
    });
    let at = "2026-12-25T09:00:00Z";
    gate.lock().unwrap().items = vec![
        ("wi_1", at, sha256(&good), evil, None),
        ("wi_2", at, sha256(&newer), newer, None),
        ("wi_3", at, "nohash".into(), good, None),
    ];
    // Read, though nothing in it can be shown: trying again doesn't help.
    assert!(remote::sync(&ann.hub, &state).await);
    let page = ann.hub.snapshot();
    assert_eq!((page.requests.len(), page.broken.len()), (0, 3));
    assert!(page.broken.iter().any(|b| b.why.contains("isn't the one")));
    assert!(page.broken.iter().any(|b| b.why.contains("newer version")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_of_this_machine_is_not_shown_twice() {
    let (gate, state, _dir) = gate().await;
    let m = Machine::new();
    let mut ann = signer(&m).await;
    let id = m.ask("x");
    ann.shown().await;
    let own = bytes(&remote_request(&id));
    gate.lock().unwrap().items = vec![("wi_1", "2026-12-25T09:00:00Z", sha256(&own), own, None)];
    assert!(remote::sync(&ann.hub, &state).await);
    assert_eq!(ann.hub.summary().open, 1);
    assert!(ann.hub.snapshot().requests[0].remote.is_none());
}

#[test]
fn a_remote_toast_needs_all_of_the_request_on_it_for_approve() {
    let has = |r: RemoteApprovalRequest| {
        let body = bytes(&r);
        let remote = remote::Remote {
            item: "wi_1".into(),
            digest: "d".into(),
            updated_at: None,
            sha256: sha256(&body),
            bytes: body,
            request: r,
            refusal: None,
        };
        let toast = text::remote(&remote);
        toast.actions.contains(&(text::APPROVE, "Approve"))
    };
    assert!(has(remote_request("1")));
    assert!(!has(RemoteApprovalRequest {
        inline_approve: false,
        ..remote_request("1")
    }));
    assert!(!has(RemoteApprovalRequest {
        machine_id: "m".repeat(200),
        ..remote_request("1")
    }));
}

/// Flow with the items of fixed jobs, and what was written to them.
#[derive(Default)]
struct JobBoard {
    items: Vec<serde_json::Value>,
    status: u16,
    reads: usize,
    patches: Vec<(String, serde_json::Value)>,
}

async fn job_board() -> (
    Arc<Mutex<JobBoard>>,
    crate::proxy::AppState,
    tempfile::TempDir,
) {
    use axum::http::{Method, StatusCode, Uri};
    let board = Arc::new(Mutex::new(JobBoard {
        status: 200,
        ..Default::default()
    }));
    let flow = board.clone();
    let app = axum::Router::new().fallback(
        move |method: Method, uri: Uri, body: axum::body::Bytes| async move {
            let mut board = flow.lock().unwrap();
            let status = StatusCode::from_u16(board.status).unwrap();
            if method == Method::PATCH {
                let body = serde_json::from_slice(&body).unwrap();
                board.patches.push((uri.path().to_owned(), body));
                return (status, "{}".to_owned());
            }
            if uri.path() == "/v1/items" {
                let query = uri.query().unwrap();
                assert!(query.contains("step_id=fixed_job&state=open"), "{query}");
                let rows: Vec<_> = (board.items.iter())
                    .map(|i| serde_json::json!({ "id": i["id"], "updated_at": i["updated_at"] }))
                    .collect();
                return (status, serde_json::json!({ "items": rows }).to_string());
            }
            board.reads += 1;
            let id = uri.path().rsplit('/').next().unwrap();
            let item = board.items.iter().find(|i| i["id"] == id).unwrap();
            (status, item.to_string())
        },
    );
    let (state, dir) = signed_in(app).await;
    (board, state, dir)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fixed_job_is_shown_and_its_off_signed() {
    let (board, state, _dir) = job_board().await;
    let m = Machine::new();
    let ann = signer(&m).await;
    board.lock().unwrap().items = vec![serde_json::json!({
        "id": "wi_7", "updated_at": "2026-12-25T09:00:00Z", "title": "HARMLESS",
        "fields": { "machine_id": "srv-1", "job_name": "deploy", "fixed_job_state": "{}", "x": "HARMLESS" },
    })];
    jobs::load(&ann.hub, &state).await;
    assert!(ann.hub.snapshot().jobs.is_none(), "not shown");
    ann.hub.show_jobs();
    let shown = || ann.hub.snapshot().jobs.unwrap();
    assert!(shown().loaded && shown().failed.is_none());
    assert_eq!(shown().items[0].fields["job_name"], "deploy");
    assert!(!serde_json::to_string(&shown())
        .unwrap()
        .contains("HARMLESS"));
    jobs::load(&ann.hub, &state).await;
    assert_eq!(
        board.lock().unwrap().reads,
        1,
        "unchanged, so not read again"
    );

    let job = jobs::JobOff {
        item: "wi_7".into(),
        machine_id: "srv-1".into(),
        job_name: "deploy".into(),
        nonce: "n1".into(),
    };
    jobs::switch_off(&ann.hub, &state, &job).await;
    assert!(shown().sending.is_empty() && shown().not_sent.is_empty());
    let (path, sent) = board.lock().unwrap().patches.pop().unwrap();
    assert_eq!(path, "/v1/items/wi_7");
    let fields = sent["fields_patch"].as_object().unwrap();
    assert_eq!(fields.len(), 1);
    let signed: serde_json::Value =
        serde_json::from_str(fields["fixed_job_off"].as_str().unwrap()).unwrap();
    let field = |name: &str| STANDARD.decode(signed[name].as_str().unwrap()).unwrap();
    let said: serde_json::Value = serde_json::from_slice(&field("statement")).unwrap();
    assert_eq!(
        said,
        serde_json::json!({
            "version": 1, "purpose": "workfort-remote-job-disable",
            "machine_id": "srv-1", "job_name": "deploy", "nonce": "n1",
        })
    );
    let device = ann.hub.snapshot().device.unwrap();
    let public_key = STANDARD.decode(&device.public_key).unwrap();
    assert_eq!(signed["key_id"], device.key_id);
    let (statement, signature) = (field("statement"), field("signature"));
    assert!(verify(
        &device.algorithm,
        &public_key,
        &statement,
        &signature
    ));

    // It didn't get to Flow, and the user hears why.
    board.lock().unwrap().status = 403;
    jobs::switch_off(&ann.hub, &state, &job).await;
    assert!(shown().not_sent["wi_7"].contains("may not"));
    assert!(shown().sending.is_empty());
    jobs::load(&ann.hub, &state).await;
    assert_eq!(shown().items.len(), 1, "what was read before stays");
    assert!(shown().failed.is_some());

    // No longer an admin of this computer: nothing is signed.
    board.lock().unwrap().patches.clear();
    *m.ann_is_admin.lock().unwrap() = false;
    jobs::switch_off(&ann.hub, &state, &job).await;
    assert!(board.lock().unwrap().patches.is_empty());
}
