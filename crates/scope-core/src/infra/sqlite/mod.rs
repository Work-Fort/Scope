use std::sync::Arc;

use async_trait::async_trait;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};

use crate::domain::{
    Fort, Notification, NotificationLevel, Owner, ServiceConfig, SourceChannel, Store,
    StoredOidcSession, Urgency, SHARKFIN_SERVICE,
};
use crate::Error;

pub struct SqliteStore {
    pool: SqlitePool,
    owner: Owner,
}

impl SqliteStore {
    /// Closes the connection pool; every later query fails. Lets tests
    /// simulate an unreachable store.
    pub async fn close(&self) {
        self.pool.close().await;
    }

    pub async fn open(path: &str) -> Result<Self, Error> {
        let path = path
            .strip_prefix("sqlite://")
            .or_else(|| path.strip_prefix("sqlite:"))
            .unwrap_or(path);
        let opts = if path == ":memory:" {
            SqliteConnectOptions::new()
                .filename(":memory:")
                .create_if_missing(true)
        } else {
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true)
                .pragma("journal_mode", "WAL")
                .pragma("busy_timeout", "5000")
                .pragma("synchronous", "NORMAL")
        };

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await?;

        // Enable foreign keys
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(&pool)
            .await?;

        // Run migrations
        for migration in [
            include_str!("../../../migrations/sqlite/001_initial.sql"),
            include_str!("../../../migrations/sqlite/002_oidc_sessions.sql"),
            include_str!("../../../migrations/sqlite/003_notification_cursors.sql"),
        ] {
            for statement in migration.split(';') {
                let stmt = statement.trim();
                if !stmt.is_empty() {
                    sqlx::query(stmt).execute(&pool).await?;
                }
            }
        }

        // Idempotently add Pylon + OIDC token columns to existing oidc_sessions tables.
        let cols: Vec<String> = sqlx::query("PRAGMA table_info(oidc_sessions)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|r| r.get::<String, _>("name"))
            .collect();
        for col in ["pylon_url", "oidc_token", "oidc_refresh_token"] {
            if !cols.iter().any(|c| c == col) {
                sqlx::query(&format!("ALTER TABLE oidc_sessions ADD COLUMN {col} TEXT"))
                    .execute(&pool)
                    .await?;
            }
        }

        // Idempotently add upstream source columns used to match Sharkfin dismiss frames.
        let notif_cols: Vec<String> = sqlx::query("PRAGMA table_info(notifications)")
            .fetch_all(&pool)
            .await?
            .into_iter()
            .map(|r| r.get::<String, _>("name"))
            .collect();
        for (col, ty) in [
            ("source_id", "INTEGER"),
            ("source_channel", "TEXT"),
            ("source_channel_uuid", "TEXT"),
        ] {
            if !notif_cols.iter().any(|c| c == col) {
                sqlx::query(&format!("ALTER TABLE notifications ADD COLUMN {col} {ty}"))
                    .execute(&pool)
                    .await?;
            }
        }
        open_urgency_column(&pool).await?;
        add_owner_columns(&pool).await?;

        // Name and UUID matches are separate OR arms, so each gets an index.
        for stmt in [
            "CREATE INDEX IF NOT EXISTS idx_notifications_source \
             ON notifications (service, source_channel, source_id)",
            "CREATE INDEX IF NOT EXISTS idx_notifications_source_uuid \
             ON notifications (service, source_channel_uuid, source_id)",
        ] {
            sqlx::query(stmt).execute(&pool).await?;
        }

        mark_unsourced_sharkfin_read(&pool).await?;

        Ok(Self {
            pool,
            owner: Owner::default(),
        })
    }
}

/// Databases from before the `critical` tier limit `urgency` to `passive` and
/// `active`. SQLite cannot drop a CHECK, so rebuild the table without it, once.
async fn open_urgency_column(pool: &SqlitePool) -> Result<(), Error> {
    let sql: String = sqlx::query(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notifications'",
    )
    .fetch_one(pool)
    .await?
    .get(0);
    if !sql.contains("CHECK (urgency") {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    for stmt in
        include_str!("../../../migrations/sqlite/004_notification_urgency_open.sql").split(';')
    {
        if !stmt.trim().is_empty() {
            sqlx::query(stmt).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Databases from before owners existed hold one user's rows: give them to the
/// default owner, once.
async fn add_owner_columns(pool: &SqlitePool) -> Result<(), Error> {
    let owned =
        sqlx::query("SELECT 1 FROM pragma_table_info('notifications') WHERE name = 'user_id'")
            .fetch_optional(pool)
            .await?;
    if owned.is_some() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    for stmt in include_str!("../../../migrations/sqlite/005_owners.sql").split(';') {
        if !stmt.trim().is_empty() {
            sqlx::query(stmt).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// `PRAGMA user_version` once the one-time data fix-ups below have run.
const DATA_VERSION: i64 = 1;

/// Sharkfin rows stored before source columns existed have no `source_id`, so
/// no dismiss frame can ever clear them. Mark them read, once per database.
async fn mark_unsourced_sharkfin_read(pool: &SqlitePool) -> Result<(), Error> {
    let version: i64 = sqlx::query("PRAGMA user_version")
        .fetch_one(pool)
        .await?
        .get(0);
    if version >= DATA_VERSION {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    sqlx::query(
        "UPDATE notifications SET read = 1 \
         WHERE read = 0 AND service = 'sharkfin' AND source_id IS NULL",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(&format!("PRAGMA user_version = {DATA_VERSION}"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

fn notification_from_row(row: &sqlx::sqlite::SqliteRow) -> Notification {
    let created_str: String = row.get("created_at");
    let created_at = chrono::DateTime::parse_from_rfc3339(&created_str)
        .map(|dt| dt.with_timezone(&chrono::Utc))
        .unwrap_or_else(|_| chrono::Utc::now());

    Notification {
        id: Some(row.get("id")),
        service: row.get("service"),
        title: row.get("title"),
        body: row.get("body"),
        urgency: Urgency::from_wire(row.get("urgency")),
        route: row.get("route"),
        read: row.get::<i32, _>("read") != 0,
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
impl Store for SqliteStore {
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
            let svc_rows = sqlx::query("SELECT url FROM fort_services WHERE fort_name = ?")
                .bind(&name)
                .fetch_all(&self.pool)
                .await?;
            let services = svc_rows
                .iter()
                .map(|r| ServiceConfig { url: r.get("url") })
                .collect();
            forts.push(Fort {
                name,
                local: row.get::<i32, _>("local") != 0,
                pylon: row.get("pylon"),
                services,
            });
        }
        Ok(forts)
    }

    async fn get_fort(&self, name: &str) -> crate::domain::ports::Result<Fort> {
        let row = sqlx::query("SELECT name, local, pylon, active FROM forts WHERE name = ?")
            .bind(name)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Error::NotFound(format!("fort '{name}'")))?;

        let svc_rows = sqlx::query("SELECT url FROM fort_services WHERE fort_name = ?")
            .bind(name)
            .fetch_all(&self.pool)
            .await?;
        let services = svc_rows
            .iter()
            .map(|r| ServiceConfig { url: r.get("url") })
            .collect();

        Ok(Fort {
            name: row.get("name"),
            local: row.get::<i32, _>("local") != 0,
            pylon: row.get("pylon"),
            services,
        })
    }

    async fn upsert_fort(&self, fort: &Fort) -> crate::domain::ports::Result<()> {
        sqlx::query("INSERT OR REPLACE INTO forts (name, local, pylon) VALUES (?, ?, ?)")
            .bind(&fort.name)
            .bind(fort.local as i32)
            .bind(&fort.pylon)
            .execute(&self.pool)
            .await?;

        // Replace services: delete old, insert new
        sqlx::query("DELETE FROM fort_services WHERE fort_name = ?")
            .bind(&fort.name)
            .execute(&self.pool)
            .await?;

        for svc in &fort.services {
            sqlx::query("INSERT INTO fort_services (fort_name, url) VALUES (?, ?)")
                .bind(&fort.name)
                .bind(&svc.url)
                .execute(&self.pool)
                .await?;
        }

        Ok(())
    }

    async fn delete_fort(&self, name: &str) -> crate::domain::ports::Result<()> {
        let result = sqlx::query("DELETE FROM forts WHERE name = ?")
            .bind(name)
            .execute(&self.pool)
            .await?;

        if result.rows_affected() == 0 {
            return Err(Error::NotFound(format!("fort '{name}'")));
        }
        Ok(())
    }

    async fn get_active_fort(&self) -> crate::domain::ports::Result<Option<String>> {
        let row = sqlx::query("SELECT name FROM forts WHERE active = 1")
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| r.get("name")))
    }

    async fn set_active_fort(&self, name: &str) -> crate::domain::ports::Result<()> {
        // Verify fort exists
        let exists = sqlx::query("SELECT 1 FROM forts WHERE name = ?")
            .bind(name)
            .fetch_optional(&self.pool)
            .await?;
        if exists.is_none() {
            return Err(Error::NotFound(format!("fort '{name}'")));
        }

        sqlx::query("UPDATE forts SET active = 0")
            .execute(&self.pool)
            .await?;
        sqlx::query("UPDATE forts SET active = 1 WHERE name = ?")
            .bind(name)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn insert_notification(&self, n: &Notification) -> crate::domain::ports::Result<i64> {
        let created = n.created_at.to_rfc3339();
        let row = sqlx::query(
            "INSERT INTO notifications \
             (service, title, body, urgency, route, created_at, source_id, source_channel, source_channel_uuid, \
              user_id, fort) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .bind(&n.service)
        .bind(&n.title)
        .bind(&n.body)
        .bind(n.urgency.as_str())
        .bind(&n.route)
        .bind(&created)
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
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 \
             WHERE NOT EXISTS ( \
                 SELECT 1 FROM notifications WHERE user_id = ?10 AND fort = ?11 \
                 AND service = ?1 AND source_id = ?7 \
                 AND (source_channel_uuid = ?9 \
                      OR ((source_channel_uuid IS NULL OR ?9 IS NULL) \
                          AND source_channel IS ?8 AND created_at = ?6))) \
             RETURNING id",
        )
        .bind(&n.service)
        .bind(&n.title)
        .bind(&n.body)
        .bind(n.urgency.as_str())
        .bind(&n.route)
        .bind(n.created_at.to_rfc3339())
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
                 FROM notifications WHERE user_id = ?3 AND fort = ?4 \
                 AND id < ?1 ORDER BY id DESC LIMIT ?2",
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
                 FROM notifications WHERE user_id = ?2 AND fort = ?3 \
                 ORDER BY id DESC LIMIT ?1",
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
             FROM notifications WHERE user_id = ?2 AND fort = ?3 \
             AND read = 0 AND urgency = 'critical' \
             ORDER BY id DESC LIMIT ?1",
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
             WHERE user_id = ?1 AND fort = ?2 AND read = 0",
        )
        .bind(self.owner.user_id())
        .bind(self.owner.fort())
        .fetch_one(&self.pool)
        .await?;
        Ok(row.get::<i64, _>("cnt"))
    }

    async fn mark_read(&self, up_to_id: i64) -> crate::domain::ports::Result<()> {
        sqlx::query(
            "UPDATE notifications SET read = 1 \
             WHERE user_id = ?2 AND fort = ?3 \
             AND id <= ?1 AND read = 0 AND urgency <> 'critical'",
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
            "UPDATE notifications SET read = 1 \
             WHERE user_id = ?2 AND fort = ?3 AND id = ?1 AND read = 0",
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
            "UPDATE notifications SET read = 1 \
             WHERE user_id = ?3 AND fort = ?4 \
             AND read = 0 AND service = ?1 AND source_id = ?2 RETURNING id",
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
        channel: SourceChannel<'_>,
        up_to_source_id: i64,
    ) -> crate::domain::ports::Result<Vec<i64>> {
        let rows = sqlx::query(
            "UPDATE notifications SET read = 1 \
             WHERE user_id = ?5 AND fort = ?6 \
               AND read = 0 AND service = ?1 \
               AND source_id IS NOT NULL AND source_id <= ?2 \
               AND ((?3 IS NOT NULL AND source_channel_uuid = ?3) \
                    OR ((?3 IS NULL OR source_channel_uuid IS NULL) AND source_channel = ?4)) \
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
             WHERE user_id = ?2 AND fort = ?3 AND service = ?1",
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
             VALUES (?1, ?2, ?3, ?4) \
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
             FROM oidc_sessions WHERE fort_name = ?",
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
            "INSERT OR REPLACE INTO oidc_sessions \
             (fort_name, server_url, issuer_url, client_id, redirect_uri, \
              session_token, expires_at, identity_json, last_notification_id, \
              pylon_url, oidc_token, oidc_refresh_token) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        sqlx::query("DELETE FROM oidc_sessions WHERE fort_name = ?")
            .bind(fort_name)
            .execute(&self.pool)
            .await?;
        sqlx::query("DELETE FROM notification_cursors WHERE fort_name = ? AND user_id = ?")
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
            "UPDATE oidc_sessions SET last_notification_id = MAX(last_notification_id, ?) \
             WHERE fort_name = ?",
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
             WHERE fort_name = ? AND service = ? AND user_id = ?",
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
             VALUES (?, ?, ?, ?) \
             ON CONFLICT (user_id, fort_name, service) DO UPDATE SET \
             last_notification_id = MAX(last_notification_id, excluded.last_notification_id)",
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
mod tests;
