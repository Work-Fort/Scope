//! The shell bell's HTTP endpoints, served from the local store.
//!
//! The notification feed (desktop: [`crate::desktop_notify`], Android:
//! `android_bell.rs`) writes to the local store, so the starting list, "mark all read" and click-to-read must use
//! that store too, not the remote server's. Responses match scope-server's
//! `/api/notifications*` routes (`crates/scope-server/src/routes/api.rs`).

use scope_core::domain::{NotificationsRead, Store};

/// Status, content type and body.
pub type RouteResponse = (u16, String, String);

const LIST_PATH: &str = "/api/notifications";
const DEFAULT_LIMIT: i64 = 20;
/// Most unread critical notifications sent with a list.
const MAX_CRITICAL: i64 = 100;

/// Handles a bell request, or returns `None` when `path` is not a bell endpoint.
pub async fn handle(
    store: &dyn Store,
    method: &str,
    path: &str,
    query: Option<&str>,
    body: Option<&[u8]>,
) -> Option<RouteResponse> {
    let rest = path.strip_prefix(LIST_PATH)?;
    let get = method.eq_ignore_ascii_case("GET");
    let post = method.eq_ignore_ascii_case("POST");

    if rest.is_empty() {
        return Some(if get {
            list(store, query).await
        } else {
            method_not_allowed()
        });
    }
    if rest == "/read" {
        return Some(if post {
            mark_read(store, body).await
        } else {
            method_not_allowed()
        });
    }
    let id = rest.strip_prefix('/')?.strip_suffix("/read")?;
    if id.contains('/') {
        return None;
    }
    Some(if post {
        mark_one_read(store, id).await
    } else {
        method_not_allowed()
    })
}

async fn list(store: &dyn Store, query: Option<&str>) -> RouteResponse {
    let mut limit = DEFAULT_LIMIT;
    let mut before_id = None;
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        let target = key.as_ref();
        if target != "limit" && target != "before_id" {
            continue;
        }
        let Ok(number) = value.parse::<i64>() else {
            return text(400, format!("invalid {target}"));
        };
        if target == "limit" {
            limit = number;
        } else {
            before_id = Some(number);
        }
    }
    match store.list_notifications(limit, before_id).await {
        Ok(notifications) => json(serde_json::json!({
            "notifications": notifications,
            "unread": store.unread_count().await.unwrap_or(0),
            "critical": store.list_unread_critical(MAX_CRITICAL).await.unwrap_or_default(),
        })),
        Err(e) => text(500, e.to_string()),
    }
}

async fn mark_read(store: &dyn Store, body: Option<&[u8]>) -> RouteResponse {
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(body.unwrap_or_default()) else {
        return text(400, "invalid JSON body".into());
    };
    let up_to_id = body.get("up_to_id").and_then(|v| v.as_i64()).unwrap_or(0);
    match store.mark_read(up_to_id).await {
        Ok(()) => text(200, String::new()),
        Err(e) => text(500, e.to_string()),
    }
}

async fn mark_one_read(store: &dyn Store, id: &str) -> RouteResponse {
    let Ok(id) = id.parse::<i64>() else {
        return text(400, "invalid notification id".into());
    };
    match store.mark_one_read(id).await {
        Ok(changed) => json(serde_json::json!(NotificationsRead {
            read_ids: if changed { vec![id] } else { Vec::new() },
        })),
        Err(e) => text(500, e.to_string()),
    }
}

fn json(value: serde_json::Value) -> RouteResponse {
    (200, "application/json".into(), value.to_string())
}

fn text(status: u16, body: String) -> RouteResponse {
    (status, "text/plain; charset=utf-8".into(), body)
}

fn method_not_allowed() -> RouteResponse {
    text(405, String::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use scope_core::domain::{Notification, Urgency};
    use std::sync::Arc;

    async fn insert(store: &dyn Store, title: &str) -> i64 {
        store
            .insert_notification(&Notification {
                id: None,
                service: "sharkfin".into(),
                title: title.into(),
                body: None,
                urgency: Urgency::Passive,
                route: None,
                read: false,
                created_at: "2026-12-15T10:00:00Z".parse().unwrap(),
                source_id: None,
                source_channel: None,
                source_channel_uuid: None,
                sound: None,
            })
            .await
            .unwrap()
    }

    async fn call(
        store: &Arc<dyn Store>,
        method: &str,
        path: &str,
        query: Option<&str>,
        body: Option<&str>,
    ) -> (u16, serde_json::Value) {
        let (status, _, body) = handle(
            store.as_ref(),
            method,
            path,
            query,
            body.map(|b| b.as_bytes()),
        )
        .await
        .expect("bell endpoint");
        (status, serde_json::from_str(&body).unwrap_or_default())
    }

    #[tokio::test]
    async fn click_and_mark_all_read_persist_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("scope.db");
        let db = db.to_str().unwrap();

        let store = scope_core::open_store(db).await.unwrap();
        let a = insert(store.as_ref(), "a").await;
        let b = insert(store.as_ref(), "b").await;
        let c = insert(store.as_ref(), "c").await;

        let one = format!("/api/notifications/{b}/read");
        let (status, body) = call(&store, "POST", &one, None, None).await;
        assert_eq!(
            (status, body),
            (200, serde_json::json!({ "read_ids": [b] }))
        );
        let (_, body) = call(&store, "POST", &one, None, None).await;
        assert_eq!(body, serde_json::json!({ "read_ids": [] }));
        drop(store);

        let store = scope_core::open_store(db).await.unwrap();
        let (status, body) = call(&store, "GET", "/api/notifications", None, None).await;
        assert_eq!(status, 200);
        assert_eq!(body["unread"], 2);
        let rows: Vec<_> = body["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| (n["id"].as_i64().unwrap(), n["read"].as_bool().unwrap()))
            .collect();
        assert_eq!(rows, vec![(c, false), (b, true), (a, false)]);

        let up_to = format!(r#"{{"up_to_id":{c}}}"#);
        let (status, _) = call(
            &store,
            "POST",
            "/api/notifications/read",
            None,
            Some(&up_to),
        )
        .await;
        assert_eq!(status, 200);
        drop(store);

        let store = scope_core::open_store(db).await.unwrap();
        let (_, body) = call(&store, "GET", "/api/notifications", None, None).await;
        assert_eq!(body["unread"], 0);
    }

    #[tokio::test]
    async fn list_pages_like_scope_server() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        for i in 0..25 {
            insert(store.as_ref(), &i.to_string()).await;
        }
        let path = "/api/notifications";
        let len = |v: &serde_json::Value| v["notifications"].as_array().unwrap().len();

        let (_, body) = call(&store, "GET", path, None, None).await;
        assert_eq!((len(&body), body["unread"].as_i64()), (20, Some(25)));
        let (_, body) = call(&store, "GET", path, Some("limit=3&before_id=3"), None).await;
        assert_eq!(len(&body), 2);
        let (status, _) = call(&store, "GET", path, Some("limit=x"), None).await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    async fn wrong_methods_change_nothing_and_other_paths_pass_through() {
        let store = scope_core::open_store(":memory:").await.unwrap();
        let id = insert(store.as_ref(), "a").await;
        let one = format!("/api/notifications/{id}/read");
        for (method, path) in [
            ("GET", "/api/notifications/read"),
            ("GET", one.as_str()),
            ("POST", "/api/notifications"),
        ] {
            assert_eq!(call(&store, method, path, None, None).await.0, 405);
        }
        let (status, _) = call(&store, "POST", "/api/notifications/read", None, None).await;
        assert_eq!(status, 400);
        let (status, _) = call(&store, "POST", "/api/notifications/x/read", None, None).await;
        assert_eq!(status, 400);
        assert_eq!(store.unread_count().await.unwrap(), 1);

        for path in [
            "/api/forts",
            "/api/notificationsx",
            "/api/notifications/1",
            "/api/notifications/1/2/read",
        ] {
            assert!(handle(store.as_ref(), "GET", path, None, None)
                .await
                .is_none());
        }
    }
}
