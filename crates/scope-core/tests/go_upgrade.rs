// SPDX-License-Identifier: Apache-2.0
//! A user's database when they change between the Tauri and the Go app, which may
//! be in either direction: the Tauri app stays the fallback of each platform.
//!
//! `tauri.db` is what the Tauri app leaves; the Go store's TestUpgradeFromTauri
//! reads it. After a change of the schema, write it anew:
//! `UPDATE_GO_FIXTURES=1 cargo test -p scope-core --test go_upgrade`.
//! With `SCOPE_GO_DB=<file>`, the Go test leaves its result there, and
//! `the_tauri_app_reads_what_the_go_app_wrote` checks it.

use scope_core::domain::*;
use scope_core::infra::sqlite::SqliteStore;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../go/scope/internal/store/testdata/tauri.db"
);

fn session() -> StoredOidcSession {
    StoredOidcSession {
        fort_name: "home".into(),
        server_url: "https://sharkfin.example.com".into(),
        issuer_url: "https://passport.example.com".into(),
        client_id: "workfort-app".into(),
        redirect_uri: "http://127.0.0.1/callback".into(),
        session_token: Some("test-session".into()),
        expires_at: Some("2027-01-02T03:04:05Z".into()),
        identity_json: Some(r#"{"username":"zoë"}"#.into()),
        last_notification_id: 41,
        pylon_url: Some("https://pylon.example.com".into()),
        oidc_token: Some("test-access".into()),
        oidc_refresh_token: Some("test-refresh".into()),
    }
}

fn notification(title: &str, source_id: i64, urgency: Urgency) -> Notification {
    Notification {
        id: None,
        service: "sharkfin".into(),
        title: title.into(),
        body: Some("Grüße".into()),
        urgency,
        route: Some("/?channel=ops&seq=7".into()),
        read: false,
        created_at: "2026-12-28T01:02:03.456Z".parse().unwrap(),
        source_id: Some(source_id),
        source_channel: Some("ops".into()),
        source_channel_uuid: Some("6f6c5d1e-0000-4000-8000-000000000001".into()),
        sound: Some("chime".into()),
    }
}

async fn write(path: &str) {
    let s = SqliteStore::open(path).await.unwrap();
    let fort = Fort {
        name: "home".into(),
        local: false,
        pylon: Some("https://pylon.example.com".into()),
        services: vec![],
    };
    s.upsert_fort(&fort).await.unwrap();
    s.set_active_fort("home").await.unwrap();
    s.upsert_oidc_session(&session()).await.unwrap();
    let read = notification("read", 5, Urgency::Passive);
    let id = s.insert_notification(&read).await.unwrap();
    assert!(s.mark_one_read(id).await.unwrap());
    let unread = notification("unread", 6, Urgency::Critical);
    s.insert_notification(&unread).await.unwrap();
    for (service, level) in [
        ("flow", NotificationLevel::Mute),
        ("hive", NotificationLevel::PassiveOnly),
    ] {
        s.set_preference(service, level).await.unwrap();
    }
    s.update_notification_cursor("home", "flow", 17)
        .await
        .unwrap();
    s.close().await;
}

/// What stays the same whichever app wrote last.
async fn check(s: &SqliteStore) {
    assert_eq!(s.get_active_fort().await.unwrap().as_deref(), Some("home"));
    let got = s.get_oidc_session("home").await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(got).unwrap(),
        serde_json::to_value(session()).unwrap()
    );
    let mute = s.get_preference("flow").await.unwrap();
    assert_eq!(mute, NotificationLevel::Mute);
    let passive = s.get_preference("hive").await.unwrap();
    assert_eq!(passive, NotificationLevel::PassiveOnly);
}

#[tokio::test]
async fn the_fixture_is_what_the_tauri_app_writes() {
    if std::env::var_os("UPDATE_GO_FIXTURES").is_some() {
        let _ = std::fs::remove_file(FIXTURE);
        write(FIXTURE).await;
    }
    let dir = tempfile::tempdir().unwrap();
    let fresh = dir.path().join("fresh.db");
    let copy = dir.path().join("copy.db");
    write(fresh.to_str().unwrap()).await;
    std::fs::copy(FIXTURE, &copy).unwrap();
    let mut seen = Vec::new();
    for path in [fresh, copy] {
        let s = SqliteStore::open(path.to_str().unwrap()).await.unwrap();
        check(&s).await;
        let cursor = s.get_notification_cursor("home", "flow").await.unwrap();
        assert_eq!(cursor, 17);
        let list = s.list_notifications(9, None).await.unwrap();
        seen.push(serde_json::to_value(list).unwrap());
        s.close().await;
    }
    assert_eq!(seen[0], seen[1], "write the fixture anew");
}

#[tokio::test]
async fn the_tauri_app_reads_what_the_go_app_wrote() {
    let Ok(path) = std::env::var("SCOPE_GO_DB") else {
        eprintln!("skipped: SCOPE_GO_DB is not set");
        return;
    };
    let s = SqliteStore::open(&path).await.unwrap();
    check(&s).await;
    let cursor = s.get_notification_cursor("home", "flow").await.unwrap();
    assert_eq!(cursor, 18);
    let list = s.list_notifications(9, None).await.unwrap();
    let titles: Vec<_> = list.iter().map(|n| (n.title.as_str(), n.read)).collect();
    assert_eq!(
        titles,
        [("from Go", false), ("unread", true), ("read", true)]
    );
    s.close().await;
}
