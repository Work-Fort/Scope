use chrono::Utc;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

use crate::domain::{
    Fort, Notification, NotificationLevel, Owner, ServiceConfig, SourceChannel, Store,
    StoredOidcSession, Urgency,
};

use super::{SqlitePool, SqliteStore};

async fn mem_store() -> SqliteStore {
    SqliteStore::open(":memory:").await.unwrap()
}

#[tokio::test]
async fn fort_crud() {
    let store = mem_store().await;

    // Initially empty
    let forts = store.list_forts().await.unwrap();
    assert!(forts.is_empty());

    // Insert
    let fort = Fort {
        name: "local".into(),
        local: true,
        pylon: None,
        services: vec![
            ServiceConfig {
                url: "http://localhost:8080".into(),
            },
            ServiceConfig {
                url: "http://localhost:9090".into(),
            },
        ],
    };
    store.upsert_fort(&fort).await.unwrap();

    // List
    let forts = store.list_forts().await.unwrap();
    assert_eq!(forts.len(), 1);
    assert_eq!(forts[0].name, "local");
    assert!(forts[0].local);
    assert_eq!(forts[0].services.len(), 2);

    // Get
    let f = store.get_fort("local").await.unwrap();
    assert_eq!(f.name, "local");
    assert_eq!(f.services.len(), 2);

    // Update — change pylon and services
    let updated = Fort {
        name: "local".into(),
        local: true,
        pylon: Some("https://gw.example.com".into()),
        services: vec![ServiceConfig {
            url: "http://localhost:3000".into(),
        }],
    };
    store.upsert_fort(&updated).await.unwrap();
    let f = store.get_fort("local").await.unwrap();
    assert_eq!(f.pylon.as_deref(), Some("https://gw.example.com"));
    assert_eq!(f.services.len(), 1);
    assert_eq!(f.services[0].url, "http://localhost:3000");

    // Delete
    store.delete_fort("local").await.unwrap();
    let forts = store.list_forts().await.unwrap();
    assert!(forts.is_empty());

    // Get missing → NotFound
    let err = store.get_fort("local").await.unwrap_err();
    assert!(matches!(err, crate::Error::NotFound(_)));
}

#[tokio::test]
async fn active_fort() {
    let store = mem_store().await;

    store
        .upsert_fort(&Fort {
            name: "a".into(),
            local: true,
            pylon: None,
            services: vec![],
        })
        .await
        .unwrap();
    store
        .upsert_fort(&Fort {
            name: "b".into(),
            local: false,
            pylon: Some("https://b.example.com".into()),
            services: vec![],
        })
        .await
        .unwrap();

    // No active fort initially
    assert!(store.get_active_fort().await.unwrap().is_none());

    // Set active
    store.set_active_fort("a").await.unwrap();
    assert_eq!(store.get_active_fort().await.unwrap().as_deref(), Some("a"));

    // Switch active
    store.set_active_fort("b").await.unwrap();
    assert_eq!(store.get_active_fort().await.unwrap().as_deref(), Some("b"));

    // Setting active to non-existent fort → NotFound
    let err = store.set_active_fort("nope").await.unwrap_err();
    assert!(matches!(err, crate::Error::NotFound(_)));
}

#[tokio::test]
async fn fort_delete_cascades_services() {
    let store = mem_store().await;

    store
        .upsert_fort(&Fort {
            name: "x".into(),
            local: true,
            pylon: None,
            services: vec![
                ServiceConfig {
                    url: "http://a".into(),
                },
                ServiceConfig {
                    url: "http://b".into(),
                },
            ],
        })
        .await
        .unwrap();

    // Verify services exist
    let f = store.get_fort("x").await.unwrap();
    assert_eq!(f.services.len(), 2);

    // Delete fort — services should cascade
    store.delete_fort("x").await.unwrap();

    // Verify no orphaned services via raw query
    let rows = sqlx::query("SELECT COUNT(*) as cnt FROM fort_services WHERE fort_name = 'x'")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let cnt: i64 = sqlx::Row::get(&rows, "cnt");
    assert_eq!(cnt, 0);
}

#[tokio::test]
async fn notification_crud() {
    let store = mem_store().await;

    // Insert several notifications
    let now = Utc::now();
    let mut ids = Vec::new();
    for i in 0..5 {
        let id = store
            .insert_notification(&Notification {
                id: None,
                service: "chat".into(),
                title: format!("msg {i}"),
                body: Some(format!("body {i}")),
                urgency: if i % 2 == 0 {
                    Urgency::Passive
                } else {
                    Urgency::Active
                },
                route: Some("/chat".into()),
                read: false,
                created_at: now,
                source_id: None,
                source_channel: None,
                source_channel_uuid: None,
                sound: None,
            })
            .await
            .unwrap();
        ids.push(id);
    }

    // Unread count
    assert_eq!(store.unread_count().await.unwrap(), 5);

    // List all (limit 10) — newest first
    let all = store.list_notifications(10, None).await.unwrap();
    assert_eq!(all.len(), 5);
    assert_eq!(all[0].title, "msg 4");
    assert_eq!(all[4].title, "msg 0");

    // Pagination with before_id
    let page = store.list_notifications(2, Some(ids[4])).await.unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0].title, "msg 3");
    assert_eq!(page[1].title, "msg 2");

    // Mark read up to id 3
    store.mark_read(ids[2]).await.unwrap();
    assert_eq!(store.unread_count().await.unwrap(), 2);

    // Verify read flag
    let all = store.list_notifications(10, None).await.unwrap();
    assert!(!all[0].read); // msg 4
    assert!(!all[1].read); // msg 3
    assert!(all[2].read); // msg 2
    assert!(all[3].read); // msg 1
    assert!(all[4].read); // msg 0
}

#[tokio::test]
async fn preferences() {
    let store = mem_store().await;

    // Default when no row
    let level = store.get_preference("chat").await.unwrap();
    assert_eq!(level, NotificationLevel::AllowUrgent);

    // Set
    store
        .set_preference("chat", NotificationLevel::Mute)
        .await
        .unwrap();
    assert_eq!(
        store.get_preference("chat").await.unwrap(),
        NotificationLevel::Mute,
    );

    // Update
    store
        .set_preference("chat", NotificationLevel::PassiveOnly)
        .await
        .unwrap();
    assert_eq!(
        store.get_preference("chat").await.unwrap(),
        NotificationLevel::PassiveOnly,
    );

    // Different service still has default
    assert_eq!(
        store.get_preference("other").await.unwrap(),
        NotificationLevel::AllowUrgent,
    );
}

#[tokio::test]
async fn oidc_session_crud_and_cursor() {
    let store = mem_store().await;

    assert!(store.get_oidc_session("primary").await.unwrap().is_none());

    let session = StoredOidcSession {
        fort_name: "primary".into(),
        server_url: "https://chat.example.com".into(),
        issuer_url: "https://id.example.com".into(),
        client_id: "example-client".into(),
        redirect_uri: "workfort://auth/callback".into(),
        session_token: Some("sf_sess_1".into()),
        expires_at: Some("2027-01-10T00:00:00Z".into()),
        identity_json: Some(r#"{"sub":"u1"}"#.into()),
        last_notification_id: 10,
        pylon_url: Some("https://fort.example.com".into()),
        oidc_token: Some("jwt_1".into()),
        oidc_refresh_token: Some("rt_1".into()),
    };
    store.upsert_oidc_session(&session).await.unwrap();

    let got = store.get_oidc_session("primary").await.unwrap().unwrap();
    assert_eq!(got, session);

    // Monotonic cursor update ignores smaller IDs and advances on larger IDs
    store
        .update_last_notification_id("primary", 5)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_oidc_session("primary")
            .await
            .unwrap()
            .unwrap()
            .last_notification_id,
        10
    );
    store
        .update_last_notification_id("primary", 42)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_oidc_session("primary")
            .await
            .unwrap()
            .unwrap()
            .last_notification_id,
        42
    );

    store.delete_oidc_session("primary").await.unwrap();
    assert!(store.get_oidc_session("primary").await.unwrap().is_none());
}

#[tokio::test]
async fn open_supports_plain_and_sqlite_prefixed_paths() {
    let dir = tempfile::tempdir().unwrap();
    let plain_path = dir.path().join("plain.db");
    let plain_str = plain_path.to_string_lossy().to_string();
    let store_plain = SqliteStore::open(&plain_str).await.unwrap();
    assert!(store_plain.list_forts().await.unwrap().is_empty());

    let prefixed_path = dir.path().join("prefixed.db");
    let prefixed_str = format!("sqlite:{}", prefixed_path.display());
    let store_prefixed = SqliteStore::open(&prefixed_str).await.unwrap();
    assert!(store_prefixed.list_forts().await.unwrap().is_empty());
}

async fn insert_sourced(
    store: &SqliteStore,
    service: &str,
    channel: &str,
    uuid: Option<&str>,
    source_id: i64,
) -> i64 {
    store
        .insert_notification(&Notification {
            id: None,
            service: service.into(),
            title: format!("#{channel} {source_id}"),
            body: None,
            urgency: Urgency::Passive,
            route: None,
            read: false,
            created_at: Utc::now(),
            source_id: Some(source_id),
            source_channel: Some(channel.into()),
            source_channel_uuid: uuid.map(str::to_string),
            sound: None,
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn notification_source_fields_round_trip() {
    let store = mem_store().await;
    let id = insert_sourced(&store, "sharkfin", "ops", Some("u-ops"), 42).await;
    let all = store.list_notifications(10, None).await.unwrap();
    assert_eq!(all[0].id, Some(id));
    assert_eq!(all[0].source_id, Some(42));
    assert_eq!(all[0].source_channel.as_deref(), Some("ops"));
    assert_eq!(all[0].source_channel_uuid.as_deref(), Some("u-ops"));
}

#[tokio::test]
async fn mark_read_by_source_scopes_by_service_channel_and_id() {
    let store = mem_store().await;
    let ops10 = insert_sourced(&store, "sharkfin", "ops", None, 10).await;
    let ops20 = insert_sourced(&store, "sharkfin", "ops", None, 20).await;
    let _ops30 = insert_sourced(&store, "sharkfin", "ops", None, 30).await;
    let _gen15 = insert_sourced(&store, "sharkfin", "general", None, 15).await;
    let _other = insert_sourced(&store, "other", "ops", None, 5).await;

    let ids = store
        .mark_read_by_source(
            "sharkfin",
            SourceChannel {
                name: "ops",
                uuid: None,
            },
            20,
        )
        .await
        .unwrap();
    assert_eq!(ids, vec![ops10, ops20]);
    assert_eq!(store.unread_count().await.unwrap(), 3);

    // Idempotent: already-read rows are not reported again.
    let again = store
        .mark_read_by_source(
            "sharkfin",
            SourceChannel {
                name: "ops",
                uuid: None,
            },
            20,
        )
        .await
        .unwrap();
    assert!(again.is_empty());
}

#[tokio::test]
async fn mark_read_by_source_prefers_uuid_and_falls_back_to_name() {
    let store = mem_store().await;
    // Same name, different UUID (channel renamed/recreated): must not match.
    let other_uuid = insert_sourced(&store, "sharkfin", "ops", Some("u-old"), 5).await;
    let same_uuid_renamed = insert_sourced(&store, "sharkfin", "ops-old", Some("u-ops"), 6).await;
    let no_uuid = insert_sourced(&store, "sharkfin", "ops", None, 7).await;

    let ids = store
        .mark_read_by_source(
            "sharkfin",
            SourceChannel {
                name: "ops",
                uuid: Some("u-ops"),
            },
            100,
        )
        .await
        .unwrap();
    assert_eq!(ids, vec![same_uuid_renamed, no_uuid]);
    let all = store.list_notifications(10, None).await.unwrap();
    let unread: Vec<i64> = all
        .iter()
        .filter(|n| !n.read)
        .filter_map(|n| n.id)
        .collect();
    assert_eq!(unread, vec![other_uuid]);
}

#[tokio::test]
async fn mark_one_read_reports_change() {
    let store = mem_store().await;
    let id = insert_sourced(&store, "sharkfin", "ops", None, 1).await;
    assert!(store.mark_one_read(id).await.unwrap());
    assert!(!store.mark_one_read(id).await.unwrap());
    assert_eq!(store.unread_count().await.unwrap(), 0);
}

fn sourced(channel: &str, uuid: Option<&str>, source_id: Option<i64>, at: &str) -> Notification {
    Notification {
        id: None,
        service: "sharkfin".into(),
        title: "t".into(),
        body: None,
        urgency: Urgency::Passive,
        route: None,
        read: false,
        created_at: at.parse().unwrap(),
        source_id,
        source_channel: Some(channel.into()),
        source_channel_uuid: uuid.map(str::to_string),
        sound: None,
    }
}

#[tokio::test]
async fn insert_if_new_skips_only_replays_of_the_same_message() {
    const T1: &str = "2026-12-15T10:00:00Z";
    const T2: &str = "2026-12-15T11:00:00Z";
    let store = mem_store().await;
    for (n, stored) in [
        (sourced("ops", Some("u-ops"), Some(1), T1), true),
        (sourced("ops", Some("u-ops"), Some(1), T1), false),
        // Renamed channel, same UUID.
        (sourced("ops-new", Some("u-ops"), Some(1), T1), false),
        // Another server's channel with the same message ID.
        (sourced("ops", Some("u-other"), Some(1), T1), true),
        (sourced("ops", Some("u-ops"), Some(2), T1), true),
        // No UUID: name and time decide.
        (sourced("general", None, Some(5), T1), true),
        (sourced("general", None, Some(5), T1), false),
        (sourced("general", None, Some(5), T2), true),
        // No source ID: never a known replay.
        (sourced("ops", None, None, T1), true),
        (sourced("ops", None, None, T1), true),
    ] {
        let got = store.insert_notification_if_new(&n).await.unwrap();
        assert_eq!(got.is_some(), stored, "{n:?}");
    }

    // A replay of a message already read does not bring it back.
    let top = store.list_notifications(1, None).await.unwrap()[0].id;
    store.mark_read(top.unwrap()).await.unwrap();
    let replay = sourced("ops", Some("u-ops"), Some(1), T1);
    assert_eq!(
        store.insert_notification_if_new(&replay).await.unwrap(),
        None
    );
    assert_eq!(store.unread_count().await.unwrap(), 0);
}

#[tokio::test]
async fn old_sharkfin_rows_without_source_are_marked_read_once() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scope.db");
    let path = path.to_str().unwrap();

    // A database from before v0.22.0: no source columns, no user_version.
    {
        let pool = SqlitePoolOptions::new()
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        for stmt in include_str!("../../../migrations/sqlite/001_initial.sql").split(';') {
            if !stmt.trim().is_empty() {
                sqlx::query(stmt).execute(&pool).await.unwrap();
            }
        }
        for service in ["sharkfin", "sharkfin", "nexus"] {
            sqlx::query(
                "INSERT INTO notifications (service, title, urgency) VALUES (?, 'old', 'passive')",
            )
            .bind(service)
            .execute(&pool)
            .await
            .unwrap();
        }
        pool.close().await;
    }

    let unread = |all: Vec<Notification>| -> Vec<(String, Option<i64>)> {
        all.into_iter()
            .filter(|n| !n.read)
            .map(|n| (n.service, n.source_id))
            .collect()
    };
    {
        let store = SqliteStore::open(path).await.unwrap();
        let left = unread(store.list_notifications(10, None).await.unwrap());
        assert_eq!(left, vec![("nexus".to_string(), None)]);
        insert_sourced(&store, "sharkfin", "ops", None, 7).await;
        let mut unsourced = sourced("ops", None, None, "2026-12-15T10:00:00Z");
        unsourced.title = "after upgrade".into();
        store.insert_notification(&unsourced).await.unwrap();
        store.pool.close().await;
    }
    // Runs once: rows stored after the upgrade stay unread on the next start.
    let store = SqliteStore::open(path).await.unwrap();
    let left = unread(store.list_notifications(10, None).await.unwrap());
    assert_eq!(
        left,
        vec![
            ("sharkfin".to_string(), None),
            ("sharkfin".to_string(), Some(7)),
            ("nexus".to_string(), None),
        ]
    );
}

fn oidc_session(fort: &str, last_notification_id: i64) -> StoredOidcSession {
    StoredOidcSession {
        fort_name: fort.into(),
        server_url: "https://chat.example.com".into(),
        issuer_url: "https://id.example.com".into(),
        client_id: "example-client".into(),
        redirect_uri: "workfort://auth/callback".into(),
        session_token: Some("sf_sess_1".into()),
        expires_at: None,
        identity_json: None,
        last_notification_id,
        pylon_url: None,
        oidc_token: None,
        oidc_refresh_token: None,
    }
}

#[tokio::test]
async fn notification_cursors_are_per_service_and_monotonic() {
    let store = mem_store().await;
    // Sharkfin's cursor is the session's existing `last_notification_id`, so
    // upgrading keeps it and nothing is replayed.
    store
        .upsert_oidc_session(&oidc_session("default", 77))
        .await
        .unwrap();
    assert_eq!(
        store
            .get_notification_cursor("default", "sharkfin")
            .await
            .unwrap(),
        77
    );
    assert_eq!(
        store
            .get_notification_cursor("default", "flow")
            .await
            .unwrap(),
        0
    );

    store
        .update_notification_cursor("default", "flow", 12)
        .await
        .unwrap();
    store
        .update_notification_cursor("default", "flow", 5)
        .await
        .unwrap();
    store
        .update_notification_cursor("default", "hive", 3)
        .await
        .unwrap();
    store
        .update_notification_cursor("default", "sharkfin", 80)
        .await
        .unwrap();
    store
        .update_notification_cursor("other", "flow", 99)
        .await
        .unwrap();

    assert_eq!(
        store
            .get_notification_cursor("default", "flow")
            .await
            .unwrap(),
        12
    );
    assert_eq!(
        store
            .get_notification_cursor("default", "hive")
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        store
            .get_oidc_session("default")
            .await
            .unwrap()
            .unwrap()
            .last_notification_id,
        80
    );

    // Signing out forgets the fort's cursors, like the Sharkfin one.
    store.delete_oidc_session("default").await.unwrap();
    assert_eq!(
        store
            .get_notification_cursor("default", "flow")
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .get_notification_cursor("default", "sharkfin")
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .get_notification_cursor("other", "flow")
            .await
            .unwrap(),
        99
    );
}

fn critical(source_id: i64) -> Notification {
    Notification {
        urgency: Urgency::Critical,
        ..sourced("ops", None, Some(source_id), "2026-12-24T10:00:00Z")
    }
}

#[tokio::test]
async fn mark_all_read_leaves_critical_notifications_unread() {
    let store = mem_store().await;
    let first = store.insert_notification(&critical(1)).await.unwrap();
    let plain = insert_sourced(&store, "sharkfin", "ops", None, 2).await;
    let second = store.insert_notification(&critical(3)).await.unwrap();

    store.mark_read(second).await.unwrap();
    let ids = |all: Vec<Notification>| all.into_iter().filter_map(|n| n.id).collect::<Vec<_>>();
    assert_eq!(
        ids(store.list_unread_critical(10).await.unwrap()),
        vec![second, first]
    );
    assert_eq!(ids(store.list_unread_critical(1).await.unwrap()), [second]);
    assert_eq!(store.unread_count().await.unwrap(), 2);
    assert!(!store.mark_one_read(plain).await.unwrap());

    // Opened or dismissed by itself, on this device or by its message id.
    assert!(store.mark_one_read(first).await.unwrap());
    let other_service = store.mark_source_read("flow", 3).await.unwrap();
    assert!(other_service.is_empty());
    assert_eq!(
        store.mark_source_read("sharkfin", 3).await.unwrap(),
        vec![second]
    );
    assert!(store.list_unread_critical(10).await.unwrap().is_empty());

    // Read elsewhere (a `dismiss` frame).
    let third = store.insert_notification(&critical(4)).await.unwrap();
    let ops = SourceChannel {
        name: "ops",
        uuid: None,
    };
    let read = store.mark_read_by_source("sharkfin", ops, 4).await.unwrap();
    assert_eq!(read, vec![third]);
}

#[tokio::test]
async fn a_database_limited_to_two_urgencies_is_opened_without_losing_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scope.db");
    let path = path.to_str().unwrap();
    {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .connect_with(options)
            .await
            .unwrap();
        for stmt in include_str!("../../../migrations/sqlite/001_initial.sql").split(';') {
            if !stmt.trim().is_empty() {
                sqlx::query(stmt).execute(&pool).await.unwrap();
            }
        }
        for (title, read) in [("one", 1), ("two", 0), ("gone", 0)] {
            sqlx::query(
                "INSERT INTO notifications (service, title, urgency, read) VALUES ('flow', ?, 'active', ?)",
            )
            .bind(title)
            .bind(read)
            .execute(&pool)
            .await
            .unwrap();
        }
        // Row ids are never reused, also not across the rebuild.
        sqlx::query("DELETE FROM notifications WHERE title = 'gone'")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }
    for expected in [4, 5] {
        let store = SqliteStore::open(path).await.unwrap();
        let id = store
            .insert_notification(&critical(expected))
            .await
            .unwrap();
        assert_eq!(id, expected);
        let rows = store.list_notifications(10, None).await.unwrap();
        let old: Vec<_> = rows
            .iter()
            .rev()
            .take(2)
            .map(|n| (n.id.unwrap(), n.title.as_str(), n.read, n.urgency))
            .collect();
        assert_eq!(
            old,
            vec![
                (1, "one", true, Urgency::Active),
                (2, "two", false, Urgency::Active)
            ]
        );
        store.pool.close().await;
    }
}

#[tokio::test]
async fn owners_share_nothing() {
    let store = SqliteStore::open(":memory:").await.unwrap();
    crate::infra::owner_tests::owners_share_nothing(&store).await;
}

/// A database from before owners existed: everything in it stays with the
/// default owner, and no user sees it.
#[tokio::test]
async fn rows_from_before_owners_belong_to_the_default_owner() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scope.db");
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    for sql in [
        include_str!("../../../migrations/sqlite/001_initial.sql"),
        include_str!("../../../migrations/sqlite/003_notification_cursors.sql"),
        "INSERT INTO notifications (service, title, urgency) VALUES ('flow', 'old', 'passive'); \
         INSERT INTO preferences VALUES ('flow', 'mute'); \
         INSERT INTO notification_cursors VALUES ('home', 'flow', 7)",
    ] {
        for stmt in sql.split(';').filter(|s| !s.trim().is_empty()) {
            sqlx::query(stmt).execute(&pool).await.unwrap();
        }
    }
    pool.close().await;

    // The second time, there is nothing left to migrate.
    for _ in 0..2 {
        let store = SqliteStore::open(path.to_str().unwrap()).await.unwrap();
        let list = store.list_notifications(10, None).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "old");
        let level = store.get_preference("flow").await.unwrap();
        assert_eq!(level, NotificationLevel::Mute);
        let cursor = store.get_notification_cursor("home", "flow").await;
        assert_eq!(cursor.unwrap(), 7);

        let user = store.for_owner(Owner::user("u1", "home").unwrap());
        assert!(user.list_notifications(10, None).await.unwrap().is_empty());
        assert_eq!(user.unread_count().await.unwrap(), 0);
        let level = user.get_preference("flow").await.unwrap();
        assert_eq!(level, NotificationLevel::AllowUrgent);
        let cursor = user.get_notification_cursor("home", "flow").await;
        assert_eq!(cursor.unwrap(), 0);
        store.close().await;
    }
}
