// SPDX-License-Identifier: Apache-2.0
//! What the client for Flow sends, and what it makes of the answers.
#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::thread::JoinHandle;

use serde_json::{json, Value};
use sudo_approver::config::RemoteConfig;
use sudo_approver::flow::{Client, Error, Flow, NewItem};

/// The first line, whether the token came along, and the body.
type Request = (String, bool, String);

/// Gives these answers, one to each connection, and returns the requests.
fn serve(answers: Vec<String>) -> (String, JoinHandle<Vec<Request>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        let answer = |text: String| {
            let mut stream = listener.accept().unwrap().0;
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let (mut first, mut token, mut length) = (String::new(), false, 0);
            reader.read_line(&mut first).unwrap();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let line = line.trim();
                token |= line.eq_ignore_ascii_case("authorization: Bearer secret");
                if let Some((name, value)) = line.split_once(": ") {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.parse().unwrap();
                    }
                }
                if line.is_empty() {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            stream.write_all(text.as_bytes()).unwrap();
            let first = first.trim().trim_end_matches(" HTTP/1.1").to_owned();
            (first, token, String::from_utf8(body).unwrap())
        };
        answers.into_iter().map(answer).collect()
    });
    (url, served)
}

fn answer(status: &str, body: Value) -> String {
    let body = body.to_string();
    let length = body.len();
    format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n{body}")
}

fn mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

struct Setup {
    _dir: tempfile::TempDir,
    config: RemoteConfig,
}

fn me() -> u32 {
    nix::unistd::getuid().as_raw()
}

fn setup(url: &str) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("token");
    std::fs::write(&token, "secret\n").unwrap();
    mode(&token, 0o600);
    let config = RemoteConfig {
        machine_id: "web-1".into(),
        flow_url: format!("{url}/"),
        flow_instance: "ins_1".into(),
        step_id_prefix: None,
        token_file: Some(token),
        client_cert_file: None,
        client_key_file: None,
        ca_file: None,
    };
    Setup { _dir: dir, config }
}

fn client(url: &str) -> Client {
    Client::new(&setup(url).config, me()).unwrap()
}

#[test]
fn calls_carry_the_token_and_flows_own_types() {
    let item = json!({ "id": "wi_1", "current_step_id": "stp_sudo_web-1_waiting", "rank": 5,
        "fields": { "machine_id": "web-1", "request_id": "r1", "request_sha256": "ab", "n": 1 } });
    let approval = |id: &str| {
        json!({ "id": id, "decision": "approved", "signature": {
            "key_id": "k", "algorithm": "a", "statement": "AP8=", "signature": "/gE=" } })
    };
    let (url, served) = serve(vec![
        answer("200 OK", json!([])),
        // Lists may come in a wrapper later.
        answer("200 OK", json!({ "items": [item] })),
        answer("200 OK", json!([])),
        answer("200 OK", json!({})),
        answer("201 Created", json!({ "id": "wi_2" })),
        answer("201 Created", json!({ "id": "att_1" })),
        answer(
            "200 OK",
            json!([{ "id": "att_1", "filename": "f", "size_bytes": 3 }]),
        ),
        answer("200 OK", json!({ "id": "wi_2" })),
        answer("200 OK", json!({ "id": "wi_2" })),
        answer("200 OK", json!([approval("one"), approval("two")])),
    ]);
    let flow = client(&url);
    let items = flow.open_items().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!((&*items[0].step, &*items[0].request_id), ("waiting", "r1"));
    let new = NewItem {
        title: "t".into(),
        description: "d".into(),
        fields: vec![("request_id", "r2".into())],
    };
    assert_eq!(flow.create(&new).unwrap(), "wi_2");
    flow.attach("wi_2", "f", b"{ }").unwrap();
    assert_eq!(flow.attachments("wi_2").unwrap(), [("f".into(), 3)]);
    flow.set_field("wi_2", "x", "y").unwrap();
    flow.transition("wi_2", "draft_waiting", "why").unwrap();
    let last = flow.last_answer("wi_2").unwrap().unwrap();
    assert_eq!((&*last.id, &*last.decision), ("two", "approved"));
    assert_eq!(last.signature.unwrap().statement, [0, 0xff]);

    let requests = served.join().unwrap();
    assert!(requests.iter().all(|(_, token, _)| *token));
    let lines: Vec<&str> = requests.iter().map(|r| &*r.0).collect();
    let steps = ["draft", "waiting", "approved", "refused"];
    for (line, step) in lines.iter().zip(steps) {
        assert_eq!(
            *line,
            format!("GET /v1/instances/ins_1/items?horizon=all&step_id=stp_sudo_web-1_{step}")
        );
    }
    assert_eq!(
        lines[4..],
        [
            "POST /v1/instances/ins_1/items",
            "POST /v1/items/wi_2/attachments?filename=f",
            "GET /v1/items/wi_2/attachments",
            "PATCH /v1/items/wi_2",
            "POST /v1/items/wi_2/transition",
            "GET /v1/items/wi_2/approvals",
        ]
    );
    let body = |n: usize| serde_json::from_str::<Value>(&requests[n].2).unwrap();
    assert_eq!(
        body(4),
        json!({ "title": "t", "description": "d", "fields": { "request_id": "r2" } })
    );
    // Byte for byte: its hash is what gets signed.
    assert_eq!(requests[5].2, "{ }");
    assert_eq!(body(7), json!({ "fields_patch": { "x": "y" } }));
    assert_eq!(
        body(8),
        json!({ "transition_id": "draft_waiting", "reason": "why" })
    );
}

#[test]
fn errors_are_told_apart_and_redirects_not_followed() {
    let problem = json!({ "title": "Nope", "detail": "not\nnow" });
    let redirect = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let (url, served) = serve(vec![
        answer("404 Not Found", problem.clone()),
        answer("409 Conflict", problem.clone()),
        answer("401 Unauthorized", problem.clone()),
        answer("503 Service Unavailable", problem),
        redirect.into(),
        "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n<html".into(),
    ]);
    let flow = client(&url);
    assert_eq!(flow.item("wi_1"), Ok(None));
    assert_eq!(
        flow.transition("wi_1", "a_b", ""),
        Err(Error::Refused(409, "HTTP 409 not now".into()))
    );
    for _ in 0..4 {
        let result = flow.item("wi_1");
        assert!(matches!(result, Err(Error::Unavailable(_))), "{result:?}");
    }
    served.join().unwrap();
    // Nobody listens there any more.
    assert!(matches!(flow.item("wi_1"), Err(Error::Unavailable(_))));
}

#[test]
fn each_event_is_a_hint() {
    let (url, served) = serve(vec![
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n\
         : connected\n\n: keepalive\n\nevent: gate.approved\ndata: {\"item_id\":\"wi_1\"}\n\n\
         event: new\ndata: ?\n\n"
            .into(),
        answer("403 Forbidden", json!({ "detail": "no" })),
    ]);
    let flow = client(&url);
    let mut hints = 0;
    flow.follow(|| hints += 1).unwrap();
    assert_eq!(hints, 3);
    assert_eq!(flow.follow(|| hints += 1), Err("HTTP 403 no".into()));
    assert_eq!(hints, 3);
    let requests = served.join().unwrap();
    assert_eq!(requests[0].0, "GET /v1/instances/ins_1/events");
    assert!(requests[0].1);
}

#[test]
fn credentials_that_others_can_read_are_refused() {
    let s = setup("http://127.0.0.1:1");
    let token = s.config.token_file.clone().unwrap();
    assert!(Client::new(&s.config, me()).is_ok());
    mode(&token, 0o640);
    assert!(Client::new(&s.config, me()).is_err());
    mode(&token, 0o600);
    assert!(Client::new(&s.config, me() + 1).is_err());
    std::fs::write(&token, "\n").unwrap();
    assert!(Client::new(&s.config, me()).is_err());
    std::fs::write(&token, "a\nX-Other: b").unwrap();
    assert!(Client::new(&s.config, me()).is_err());
}
