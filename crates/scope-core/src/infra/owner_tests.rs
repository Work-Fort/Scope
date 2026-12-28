//! What every store must keep apart, run against each of them.

use crate::domain::{Notification, NotificationLevel, Owner, SourceChannel, Store, Urgency};

fn notification(title: &str, urgency: Urgency) -> Notification {
    Notification {
        id: None,
        service: "sharkfin".into(),
        title: title.into(),
        body: None,
        urgency,
        route: None,
        read: false,
        created_at: "2026-12-28T00:00:00Z".parse().unwrap(),
        source_id: Some(5),
        source_channel: Some("ops".into()),
        source_channel_uuid: None,
        sound: None,
    }
}

/// Two users of a fort, one of them on another fort, and the default owner.
pub async fn owners_share_nothing(store: &dyn Store) {
    assert_eq!(Owner::user("", "home"), None);
    assert_eq!(Owner::user(" ", "home"), None);
    assert_eq!(Owner::user("u1", ""), None);
    let user = |id, fort| store.for_owner(Owner::user(id, fort).unwrap());
    let owners = [
        user("u1", "home"),
        user("u2", "home"),
        user("u1", "away"),
        store.for_owner(Owner::default()),
    ];
    let mut ids = Vec::new();
    for (i, s) in owners.iter().enumerate() {
        // The same upstream message is new to each of them, once.
        let n = notification(&format!("for {i}"), Urgency::Critical);
        let id = s.insert_notification_if_new(&n).await.unwrap();
        ids.push(id.expect("new to this owner"));
        assert_eq!(s.insert_notification_if_new(&n).await.unwrap(), None);
        let n = notification(&format!("plain {i}"), Urgency::Passive);
        s.insert_notification(&n).await.unwrap();
        s.update_notification_cursor("home", "flow", 10 + i as i64)
            .await
            .unwrap();
    }
    for (i, s) in owners.iter().enumerate() {
        for before in [None, Some(i64::MAX)] {
            let list = s.list_notifications(10, before).await.unwrap();
            let titles: Vec<_> = list.iter().map(|n| n.title.as_str()).collect();
            assert_eq!(titles, [format!("plain {i}"), format!("for {i}")]);
        }
        let critical = s.list_unread_critical(10).await.unwrap();
        assert_eq!(critical.len(), 1);
        assert_eq!(critical[0].id, Some(ids[i]));
        assert_eq!(s.unread_count().await.unwrap(), 2);
    }
    // Cursors name their fort themselves.
    for (owner, cursor) in [(&owners[1], 11), (&owners[3], 13)] {
        let got = owner.get_notification_cursor("home", "flow").await;
        assert_eq!(got.unwrap(), cursor);
    }

    // The first user reads and mutes everything they can.
    let first = &owners[0];
    assert!(!first.mark_one_read(ids[1]).await.unwrap());
    assert!(!first.mark_one_read(ids[2]).await.unwrap());
    first.mark_read(i64::MAX).await.unwrap();
    assert_eq!(first.unread_count().await.unwrap(), 1);
    let ops = SourceChannel {
        name: "ops",
        uuid: None,
    };
    let read = first.mark_read_by_source("sharkfin", ops, 100).await;
    assert_eq!(read.unwrap(), [ids[0]]);
    let read = first.mark_source_read("sharkfin", 5).await.unwrap();
    assert!(read.is_empty());
    let mute = NotificationLevel::Mute;
    first.set_preference("flow", mute).await.unwrap();
    assert_eq!(first.get_preference("flow").await.unwrap(), mute);
    // A user's Sharkfin cursor needs no OIDC session, unlike the default owner's.
    for cursor in [3, 2] {
        first
            .update_notification_cursor("home", "sharkfin", cursor)
            .await
            .unwrap();
    }
    let got = first.get_notification_cursor("home", "sharkfin").await;
    assert_eq!(got.unwrap(), 3);
    for (other, fort) in owners[1..].iter().zip(["home", "away", "home"]) {
        assert_eq!(other.unread_count().await.unwrap(), 2);
        let level = other.get_preference("flow").await.unwrap();
        assert_eq!(level, NotificationLevel::AllowUrgent);
        let got = other.get_notification_cursor(fort, "sharkfin").await;
        assert_eq!(got.unwrap(), 0);
    }
}
