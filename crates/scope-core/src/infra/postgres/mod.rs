use std::sync::Arc;

use async_trait::async_trait;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

use crate::domain::{
    Fort, Notification, NotificationLevel, Owner, ServiceConfig, Store, StoredOidcSession, Urgency,
    SHARKFIN_SERVICE,
};
use crate::Error;

pub struct PostgresStore {
    pool: PgPool,
    owner: Owner,
}

impl PostgresStore {
    pub async fn open(url: &str) -> Result<Self, Error> {
        let pool = PgPoolOptions::new().max_connections(5).connect(url).await?;

        // Run migrations
        for migration in [
            include_str!("../../../migrations/postgres/001_initial.sql"),
            include_str!("../../../migrations/postgres/002_oidc_sessions.sql"),
            include_str!("../../../migrations/postgres/003_oidc_pylon_tokens.sql"),
            include_str!("../../../migrations/postgres/004_notification_source.sql"),
            include_str!("../../../migrations/postgres/005_notification_cursors.sql"),
            include_str!("../../../migrations/postgres/006_notification_urgency_open.sql"),
            include_str!("../../../migrations/postgres/007_owners.sql"),
        ] {
            for statement in migration.split(';') {
                let stmt = statement.trim();
                if !stmt.is_empty() {
                    sqlx::query(stmt).execute(&pool).await?;
                }
            }
        }

        Ok(Self {
            pool,
            owner: Owner::default(),
        })
    }
}

fn notification_from_row(row: &sqlx::postgres::PgRow) -> Notification {
    let created_at: chrono::DateTime<chrono::Utc> = row.get("created_at");

    Notification {
        id: Some(row.get("id")),
        service: row.get("service"),
        title: row.get("title"),
        body: row.get("body"),
        urgency: Urgency::from_wire(row.get("urgency")),
        route: row.get("route"),
        read: row.get("read"),
        created_at,
        source_id: row.get("source_id"),
        source_channel: row.get("source_channel"),
        source_channel_uuid: row.get("source_channel_uuid"),
        sound: None,
    }
}

fn level_to_str(l: NotificationLevel) -> &'static str {
    match l {
        NotificationLevel::Mute => "mute",
        NotificationLevel::PassiveOnly => "passive_only",
        NotificationLevel::AllowUrgent => "allow_urgent",
    }
}

fn str_to_level(s: &str) -> NotificationLevel {
    match s {
        "mute" => NotificationLevel::Mute,
        "passive_only" => NotificationLevel::PassiveOnly,
        _ => NotificationLevel::AllowUrgent,
    }
}

#[async_trait]
impl Store for PostgresStore {
    fn for_owner(&self, owner: Owner) -> Arc<dyn Store> {
        Arc::new(Self {
            pool: self.pool.clone(),
            owner,
        })
    }

    async fn ping(&self) -> crate::domain::ports::Result<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    async fn list_forts(&self) -> crate::domain::ports::Result<Vec<Fort>> {
        let rows = sqlx::query("SELECT name, local, pylon, active FROM forts")
            .fetch_all(&self.pool)
            .await?;

        let mut forts = Vec::with_capacity(rows.len());
        for row in rows {
            let name: String = row.get("name");
            let svc_rows = sqlx::query("SELECT url FROM fort_services WHERE fort_name = $1")
                .bind(&name)
                .fetch_all(&self.pool)
                .await?;
            let services = svc_rows
                .iter()
                .map(|r| ServiceConfig { url: r.get("url") })
                .collect();
            forts.push(Fort {
                name,
                local: row.get("local"),
                pylon: row.get("pylon"),
                services,
            });
        }
        Ok(forts)
    }

    async fn get_fort(&self, name: &str) -> crate::domain::ports::Result<Fort> {
        let row = sqlx::query("SELECT name, local, pylon, active FROM forts WHERE name = $1")
            .bind(name)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Error::NotFound(format!("fort '{name}'")))?;

        let svc_rows = sqlx::query("SELECT url FROM fort_services WHERE fort_name = $1")
            .bind(name)
            .fetch_all(&self.pool)
            .await?;
        let services = svc_rows
            .iter()
            .map(|r| ServiceConfig { url: r.get("url") })
            .collect();

        Ok(Fort {
            name: row.get("name"),
            local: row.get("local"),
            pylon: row.get("pylon"),
            services,
        })
    }

    async fn upsert_fort(&self, fort: &Fort) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "INSERT INTO forts (name, local, pylon) VALUES ($1, $2, $3) \
             ON CONFLICT (name) DO UPDATE SET local = EXCLUDED.local, pylon = EXCLUDED.pylon",
        )
        .bind(&fort.name)
        .bind(fort.local)
        .bind(&fort.pylon)
        .execute(&self.pool)
        .await?;

        // Replace services: delete old, insert new
        sqlx::query("DELETE FROM fort_services WHERE fort_name = $1")
            .bind(&fort.name)
            .execute(&self.pool)
            .await?;

        for svc in &fort.services {
            sqlx::query("INSERT INTO fort_services (fort_name, url) VALUES ($1, $2)")
                .bind(&fort.name)
                .bind(&svc.url)
                .execute(&self.pool)
                .await?;
        }

        Ok(())
    }

    async fn delete_fort(&self, name: &str) -> crate::domain::ports::Result<()> {
        let result = sqlx::query("DELETE FROM forts WHERE name = $1")
            .bind(name)
            .execute(&self.pool)
            .await?;

        if result.rows_affected() == 0 {
            return Err(Error::NotFound(format!("fort '{name}'")));
        }
        Ok(())
    }

    async fn get_active_fort(&self) -> crate::domain::ports::Result<Option<String>> {
        let row = sqlx::query("SELECT name FROM forts WHERE active = true")
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| r.get("name")))
    }

    async fn set_active_fort(&self, name: &str) -> crate::domain::ports::Result<()> {
        // Verify fort exists
        let exists = sqlx::query("SELECT 1 FROM forts WHERE name = $1")
            .bind(name)
            .fetch_optional(&self.pool)
            .await?;
        if exists.is_none() {
            return Err(Error::NotFound(format!("fort '{name}'")));
        }

        sqlx::query("UPDATE forts SET active = false")
            .execute(&self.pool)
            .await?;
        sqlx::query("UPDATE forts SET active = true WHERE name = $1")
            .bind(name)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn insert_notification(&self, n: &Notification) -> crate::domain::ports::Result<i64> {
        let row = sqlx::query(
            "INSERT INTO notifications \
             (service, title, body, urgency, route, created_at, source_id, source_channel, source_channel_uuid, \
              user_id, fort) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id",
        )
        .bind(&n.service)
        .bind(&n.title)
        .bind(&n.body)
        .bind(n.urgency.as_str())
        .bind(&n.route)
        .bind(n.created_at)
        .bind(n.source_id)
        .bind(&n.source_channel)
        .bind(&n.source_channel_uuid)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_one(&self.pool)
        .await?;

        Ok(row.get("id"))
    }

    async fn insert_notification_if_new(
        &self,
        n: &Notification,
    ) -> crate::domain::ports::Result<Option<i64>> {
        let row = sqlx::query(
            "INSERT INTO notifications \
             (service, title, body, urgency, route, created_at, source_id, source_channel, source_channel_uuid, \
              user_id, fort) \
             SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::timestamptz, \
                    $7::bigint, $8::text, $9::text, $10::text, $11::text \
             WHERE NOT EXISTS ( \
                 SELECT 1 FROM notifications WHERE user_id = $10 AND fort = $11 \
                 AND service = $1 AND source_id = $7 \
                 AND (source_channel_uuid = $9 \
                      OR ((source_channel_uuid IS NULL OR $9 IS NULL) \
                          AND source_channel IS NOT DISTINCT FROM $8 AND created_at = $6))) \
             RETURNING id",
        )
        .bind(&n.service)
        .bind(&n.title)
        .bind(&n.body)
        .bind(n.urgency.as_str())
        .bind(&n.route)
        .bind(n.created_at)
        .bind(n.source_id)
        .bind(&n.source_channel)
        .bind(&n.source_channel_uuid)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| r.get("id")))
    }

    async fn list_notifications(
        &self,
        limit: i64,
        before_id: Option<i64>,
    ) -> crate::domain::ports::Result<Vec<Notification>> {
        let rows = if let Some(bid) = before_id {
            sqlx::query(
                "SELECT id, service, title, body, urgency, route, read, created_at, \
                 source_id, source_channel, source_channel_uuid \
                 FROM notifications WHERE user_id = $3 AND fort = $4 \
                 AND id < $1 ORDER BY id DESC LIMIT $2",
            )
            .bind(bid)
            .bind(limit)
            .bind(self.owner.user_id())
            .bind(self.owner.fort())
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT id, service, title, body, urgency, route, read, created_at, \
                 source_id, source_channel, source_channel_uuid \
                 FROM notifications WHERE user_id = $2 AND fort = $3 \
                 ORDER BY id DESC LIMIT $1",
            )
            .bind(limit)
            .bind(self.owner.user_id())
            .bind(self.owner.fort())
            .fetch_all(&self.pool)
            .await?
        };

        Ok(rows.iter().map(notification_from_row).collect())
    }

    async fn list_unread_critical(
        &self,
        limit: i64,
    ) -> crate::domain::ports::Result<Vec<Notification>> {
        let rows = sqlx::query(
            "SELECT id, service, title, body, urgency, route, read, created_at, \
             source_id, source_channel, source_channel_uuid \
             FROM notifications WHERE user_id = $2 AND fort = $3 \
             AND read = false AND urgency = 'critical' \
             ORDER BY id DESC LIMIT $1",
        )
        .bind(limit)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.iter().map(notification_from_row).collect())
    }

    async fn unread_count(&self) -> crate::domain::ports::Result<i64> {
        let row = sqlx::query(
            "SELECT COUNT(*) as cnt FROM notifications \
             WHERE user_id = $1 AND fort = $2 AND read = false",
        )
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_one(&self.pool)
        .await?;
        Ok(row.get::<i64, _>("cnt"))
    }

    async fn mark_read(&self, up_to_id: i64) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "UPDATE notifications SET read = true \
             WHERE user_id = $2 AND fort = $3 \
             AND id <= $1 AND read = false AND urgency <> 'critical'",
        )
        .bind(up_to_id)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn mark_one_read(&self, id: i64) -> crate::domain::ports::Result<bool> {
        let res = sqlx::query(
            "UPDATE notifications SET read = true \
             WHERE user_id = $2 AND fort = $3 AND id = $1 AND read = false",
        )
        .bind(id)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    async fn mark_source_read(
        &self,
        service: &str,
        source_id: i64,
    ) -> crate::domain::ports::Result<Vec<i64>> {
        let rows = sqlx::query(
            "UPDATE notifications SET read = true \
             WHERE user_id = $3 AND fort = $4 \
             AND read = false AND service = $1 AND source_id = $2 RETURNING id",
        )
        .bind(service)
        .bind(source_id)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|r| r.get("id")).collect())
    }

    async fn mark_read_by_source(
        &self,
        service: &str,
        channel: crate::domain::SourceChannel<'_>,
        up_to_source_id: i64,
    ) -> crate::domain::ports::Result<Vec<i64>> {
        let rows = sqlx::query(
            "UPDATE notifications SET read = true \
             WHERE user_id = $5 AND fort = $6 \
               AND read = false AND service = $1 \
               AND source_id IS NOT NULL AND source_id <= $2 \
               AND (($3::TEXT IS NOT NULL AND source_channel_uuid = $3) \
                    OR (($3::TEXT IS NULL OR source_channel_uuid IS NULL) AND source_channel = $4)) \
             RETURNING id",
        )
        .bind(service)
        .bind(up_to_source_id)
        .bind(channel.uuid)
        .bind(channel.name)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_all(&self.pool)
        .await?;
        let mut ids: Vec<i64> = rows.into_iter().map(|r| r.get("id")).collect();
        ids.sort_unstable();
        Ok(ids)
    }

    async fn get_preference(
        &self,
        service: &str,
    ) -> crate::domain::ports::Result<NotificationLevel> {
        let row = sqlx::query(
            "SELECT level FROM preferences \
             WHERE user_id = $2 AND fort = $3 AND service = $1",
        )
        .bind(service)
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(r) => Ok(str_to_level(r.get("level"))),
            None => Ok(NotificationLevel::AllowUrgent),
        }
    }

    async fn set_preference(
        &self,
        service: &str,
        level: NotificationLevel,
    ) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "INSERT INTO preferences (user_id, fort, service, level) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (user_id, fort, service) DO UPDATE SET level = excluded.level",
        )
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .bind(service)
        .bind(level_to_str(level))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn get_oidc_session(
        &self,
        fort_name: &str,
    ) -> crate::domain::ports::Result<Option<StoredOidcSession>> {
        let row = sqlx::query(
            "SELECT fort_name, server_url, issuer_url, client_id, redirect_uri, \
             session_token, expires_at, identity_json, last_notification_id, \
             pylon_url, oidc_token, oidc_refresh_token \
             FROM oidc_sessions WHERE fort_name = $1",
        )
        .bind(fort_name)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| StoredOidcSession {
            fort_name: r.get("fort_name"),
            server_url: r.get("server_url"),
            issuer_url: r.get("issuer_url"),
            client_id: r.get("client_id"),
            redirect_uri: r.get("redirect_uri"),
            session_token: r.get("session_token"),
            expires_at: r.get("expires_at"),
            identity_json: r.get("identity_json"),
            last_notification_id: r.get("last_notification_id"),
            pylon_url: r.get("pylon_url"),
            oidc_token: r.get("oidc_token"),
            oidc_refresh_token: r.get("oidc_refresh_token"),
        }))
    }

    async fn upsert_oidc_session(&self, s: &StoredOidcSession) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "INSERT INTO oidc_sessions \
             (fort_name, server_url, issuer_url, client_id, redirect_uri, \
              session_token, expires_at, identity_json, last_notification_id, \
              pylon_url, oidc_token, oidc_refresh_token) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             ON CONFLICT (fort_name) DO UPDATE SET \
               server_url = EXCLUDED.server_url, \
               issuer_url = EXCLUDED.issuer_url, \
               client_id = EXCLUDED.client_id, \
               redirect_uri = EXCLUDED.redirect_uri, \
               session_token = EXCLUDED.session_token, \
               expires_at = EXCLUDED.expires_at, \
               identity_json = EXCLUDED.identity_json, \
               last_notification_id = EXCLUDED.last_notification_id, \
               pylon_url = EXCLUDED.pylon_url, \
               oidc_token = EXCLUDED.oidc_token, \
               oidc_refresh_token = EXCLUDED.oidc_refresh_token",
        )
        .bind(&s.fort_name)
        .bind(&s.server_url)
        .bind(&s.issuer_url)
        .bind(&s.client_id)
        .bind(&s.redirect_uri)
        .bind(&s.session_token)
        .bind(&s.expires_at)
        .bind(&s.identity_json)
        .bind(s.last_notification_id)
        .bind(&s.pylon_url)
        .bind(&s.oidc_token)
        .bind(&s.oidc_refresh_token)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn delete_oidc_session(&self, fort_name: &str) -> crate::domain::ports::Result<()> {
        sqlx::query("DELETE FROM oidc_sessions WHERE fort_name = $1")
            .bind(fort_name)
            .execute(&self.pool)
            .await?;
        sqlx::query("DELETE FROM notification_cursors WHERE fort_name = $1 AND user_id = $2")
            .bind(fort_name)
            .bind(self.owner.user_id())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn update_last_notification_id(
        &self,
        fort_name: &str,
        last_id: i64,
    ) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "UPDATE oidc_sessions SET last_notification_id = GREATEST(last_notification_id, $1) \
             WHERE fort_name = $2",
        )
        .bind(last_id)
        .bind(fort_name)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn get_notification_cursor(
        &self,
        fort_name: &str,
        service: &str,
    ) -> crate::domain::ports::Result<i64> {
        if service == SHARKFIN_SERVICE && self.owner.is_default() {
            return Ok(self
                .get_oidc_session(fort_name)
                .await?
                .map_or(0, |s| s.last_notification_id));
        }
        let row = sqlx::query(
            "SELECT last_notification_id FROM notification_cursors \
             WHERE fort_name = $1 AND service = $2 AND user_id = $3",
        )
        .bind(fort_name)
        .bind(service)
        .bind(self.owner.user_id())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map_or(0, |r| r.get("last_notification_id")))
    }

    async fn update_notification_cursor(
        &self,
        fort_name: &str,
        service: &str,
        last_id: i64,
    ) -> crate::domain::ports::Result<()> {
        if service == SHARKFIN_SERVICE && self.owner.is_default() {
            return self.update_last_notification_id(fort_name, last_id).await;
        }
        sqlx::query(
            "INSERT INTO notification_cursors (fort_name, service, last_notification_id, user_id) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (user_id, fort_name, service) DO UPDATE SET \
             last_notification_id = GREATEST(notification_cursors.last_notification_id, \
             EXCLUDED.last_notification_id)",
        )
        .bind(fort_name)
        .bind(service)
        .bind(last_id)
        .bind(self.owner.user_id())
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::SourceChannel;
    use chrono::Utc;

    /// The tests share one database and `store()` empties it.
    static DB: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// Runs against a disposable database named by `SCOPE_TEST_POSTGRES_URL`;
    /// skipped when unset.
    async fn store() -> Option<PostgresStore> {
        let url = std::env::var("SCOPE_TEST_POSTGRES_URL").ok()?;
        let store = PostgresStore::open(&url).await.expect("open postgres");
        sqlx::query("TRUNCATE notifications, preferences, notification_cursors RESTART IDENTITY")
            .execute(&store.pool)
            .await
            .unwrap();
        Some(store)
    }

    async fn insert(
        store: &PostgresStore,
        service: &str,
        channel: &str,
        uuid: Option<&str>,
        source_id: i64,
    ) -> i64 {
        store
            .insert_notification(&Notification {
                id: None,
                service: service.into(),
                title: "t".into(),
                body: None,
                urgency: Urgency::Passive,
                route: None,
                read: false,
                created_at: Utc::now(),
                source_id: Some(source_id),
                source_channel: Some(channel.into()),
                source_channel_uuid: uuid.map(Into::into),
                sound: None,
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn owners_share_nothing() {
        let _db = DB.lock().await;
        let Some(store) = store().await else {
            eprintln!("SCOPE_TEST_POSTGRES_URL unset; skipping");
            return;
        };
        crate::infra::owner_tests::owners_share_nothing(&store).await;
    }

    /// The schema and rows of a database from before owners existed.
    #[tokio::test]
    async fn rows_from_before_owners_belong_to_the_default_owner() {
        let _db = DB.lock().await;
        let Some(store) = store().await else {
            eprintln!("SCOPE_TEST_POSTGRES_URL unset; skipping");
            return;
        };
        for sql in [
            "DROP TABLE notifications, preferences, notification_cursors",
            include_str!("../../../migrations/postgres/001_initial.sql"),
            include_str!("../../../migrations/postgres/005_notification_cursors.sql"),
            "INSERT INTO notifications (service, title, urgency) VALUES ('flow', 'old', 'passive'); \
             INSERT INTO preferences VALUES ('flow', 'mute'); \
             INSERT INTO notification_cursors VALUES ('home', 'flow', 7)",
        ] {
            for stmt in sql.split(';').filter(|s| !s.trim().is_empty()) {
                sqlx::query(stmt).execute(&store.pool).await.unwrap();
            }
        }
        let url = std::env::var("SCOPE_TEST_POSTGRES_URL").unwrap();
        for _ in 0..2 {
            let store = PostgresStore::open(&url).await.unwrap();
            assert_eq!(store.list_notifications(10, None).await.unwrap().len(), 1);
            let level = store.get_preference("flow").await.unwrap();
            assert_eq!(level, NotificationLevel::Mute);
            let cursor = store.get_notification_cursor("home", "flow").await;
            assert_eq!(cursor.unwrap(), 7);
            let user = store.for_owner(Owner::user("u1", "home").unwrap());
            assert!(user.list_notifications(10, None).await.unwrap().is_empty());
            let level = user.get_preference("flow").await.unwrap();
            assert_eq!(level, NotificationLevel::AllowUrgent);
        }
    }

    #[tokio::test]
    async fn mark_read_by_source_matches_uuid_then_name() {
        let _db = DB.lock().await;
        let Some(store) = store().await else {
            eprintln!("SCOPE_TEST_POSTGRES_URL unset; skipping");
            return;
        };
        let other_uuid = insert(&store, "sharkfin", "ops", Some("u-old"), 5).await;
        let renamed = insert(&store, "sharkfin", "ops-old", Some("u-ops"), 6).await;
        let no_uuid = insert(&store, "sharkfin", "ops", None, 7).await;
        let too_new = insert(&store, "sharkfin", "ops", Some("u-ops"), 50).await;
        let other_service = insert(&store, "nexus", "ops", Some("u-ops"), 1).await;

        let ids = store
            .mark_read_by_source(
                "sharkfin",
                SourceChannel {
                    name: "ops",
                    uuid: Some("u-ops"),
                },
                20,
            )
            .await
            .unwrap();
        assert_eq!(ids, vec![renamed, no_uuid]);

        let unread: Vec<i64> = store
            .list_notifications(10, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|n| !n.read)
            .filter_map(|n| n.id)
            .collect();
        assert_eq!(unread, vec![other_service, too_new, other_uuid]);

        // Name-only frame matches rows by name, and is idempotent.
        let ids = store
            .mark_read_by_source(
                "sharkfin",
                SourceChannel {
                    name: "ops",
                    uuid: None,
                },
                5,
            )
            .await
            .unwrap();
        assert_eq!(ids, vec![other_uuid]);
        assert_eq!(store.unread_count().await.unwrap(), 2);
    }

    #[tokio::test]
    async fn insert_if_new_skips_replayed_source() {
        let _db = DB.lock().await;
        let Some(store) = store().await else {
            eprintln!("SCOPE_TEST_POSTGRES_URL unset; skipping");
            return;
        };
        let mut n = Notification {
            id: None,
            service: "sharkfin".into(),
            title: "t".into(),
            body: None,
            urgency: Urgency::Passive,
            route: None,
            read: false,
            created_at: "2026-12-15T10:00:00Z".parse().unwrap(),
            source_id: Some(1),
            source_channel: Some("ops".into()),
            source_channel_uuid: Some("u-ops".into()),
            sound: None,
        };
        assert!(store
            .insert_notification_if_new(&n)
            .await
            .unwrap()
            .is_some());
        assert!(store
            .insert_notification_if_new(&n)
            .await
            .unwrap()
            .is_none());
        n.source_channel_uuid = None;
        assert!(store
            .insert_notification_if_new(&n)
            .await
            .unwrap()
            .is_none());
        n.source_id = None;
        assert!(store
            .insert_notification_if_new(&n)
            .await
            .unwrap()
            .is_some());
        assert!(store
            .insert_notification_if_new(&n)
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn critical_stays_unread_until_read_by_itself() {
        let _db = DB.lock().await;
        let Some(store) = store().await else {
            eprintln!("SCOPE_TEST_POSTGRES_URL unset; skipping");
            return;
        };
        let plain = insert(&store, "sharkfin", "ops", None, 1).await;
        let mut ids = Vec::new();
        for source_id in [2, 3] {
            let critical = Notification {
                id: None,
                service: "sharkfin".into(),
                title: "t".into(),
                body: None,
                urgency: Urgency::Critical,
                route: None,
                read: false,
                created_at: Utc::now(),
                source_id: Some(source_id),
                source_channel: Some("ops".into()),
                source_channel_uuid: None,
                sound: None,
            };
            let id = store.insert_notification_if_new(&critical).await.unwrap();
            ids.push(id.unwrap());
        }
        store.mark_read(ids[1]).await.unwrap();
        assert!(!store.mark_one_read(plain).await.unwrap());
        let unread = store.list_unread_critical(10).await.unwrap();
        assert!(unread.iter().all(|n| n.urgency == Urgency::Critical));
        let unread: Vec<_> = unread.into_iter().filter_map(|n| n.id).collect();
        assert_eq!(unread, vec![ids[1], ids[0]]);

        let read = store.mark_source_read("sharkfin", 3).await.unwrap();
        assert_eq!(read, vec![ids[1]]);
        assert!(store.mark_one_read(ids[0]).await.unwrap());
        assert_eq!(store.unread_count().await.unwrap(), 0);
    }
}
