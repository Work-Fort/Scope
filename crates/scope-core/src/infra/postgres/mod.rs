use async_trait::async_trait;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

use crate::domain::{
    Fort, Notification, NotificationLevel, ServiceConfig, Store, StoredOidcSession, Urgency,
};
use crate::Error;

pub struct PostgresStore {
    pool: PgPool,
}

impl PostgresStore {
    pub async fn open(url: &str) -> Result<Self, Error> {
        let pool = PgPoolOptions::new()
            .max_connections(5)
            .connect(url)
            .await?;

        // Run migrations
        for migration in [
            include_str!("../../../migrations/postgres/001_initial.sql"),
            include_str!("../../../migrations/postgres/002_oidc_sessions.sql"),
            include_str!("../../../migrations/postgres/003_oidc_pylon_tokens.sql"),
        ] {
            for statement in migration.split(';') {
                let stmt = statement.trim();
                if !stmt.is_empty() {
                    sqlx::query(stmt).execute(&pool).await?;
                }
            }
        }

        Ok(Self { pool })
    }
}

fn urgency_to_str(u: Urgency) -> &'static str {
    match u {
        Urgency::Passive => "passive",
        Urgency::Active => "active",
    }
}

fn str_to_urgency(s: &str) -> Urgency {
    match s {
        "active" => Urgency::Active,
        _ => Urgency::Passive,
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
    async fn list_forts(&self) -> crate::domain::ports::Result<Vec<Fort>> {
        let rows = sqlx::query("SELECT name, local, pylon, active FROM forts")
            .fetch_all(&self.pool)
            .await?;

        let mut forts = Vec::with_capacity(rows.len());
        for row in rows {
            let name: String = row.get("name");
            let svc_rows =
                sqlx::query("SELECT url FROM fort_services WHERE fort_name = $1")
                    .bind(&name)
                    .fetch_all(&self.pool)
                    .await?;
            let services = svc_rows
                .iter()
                .map(|r| ServiceConfig {
                    url: r.get("url"),
                })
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
        let row =
            sqlx::query("SELECT name, local, pylon, active FROM forts WHERE name = $1")
                .bind(name)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| Error::NotFound(format!("fort '{name}'")))?;

        let svc_rows =
            sqlx::query("SELECT url FROM fort_services WHERE fort_name = $1")
                .bind(name)
                .fetch_all(&self.pool)
                .await?;
        let services = svc_rows
            .iter()
            .map(|r| ServiceConfig {
                url: r.get("url"),
            })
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
            sqlx::query(
                "INSERT INTO fort_services (fort_name, url) VALUES ($1, $2)",
            )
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
        let row =
            sqlx::query("SELECT name FROM forts WHERE active = true")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|r| r.get("name")))
    }

    async fn set_active_fort(&self, name: &str) -> crate::domain::ports::Result<()> {
        // Verify fort exists
        let exists =
            sqlx::query("SELECT 1 FROM forts WHERE name = $1")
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

    async fn insert_notification(
        &self,
        n: &Notification,
    ) -> crate::domain::ports::Result<i64> {
        let row = sqlx::query(
            "INSERT INTO notifications (service, title, body, urgency, route, created_at) \
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        )
        .bind(&n.service)
        .bind(&n.title)
        .bind(&n.body)
        .bind(urgency_to_str(n.urgency))
        .bind(&n.route)
        .bind(n.created_at)
        .fetch_one(&self.pool)
        .await?;

        Ok(row.get("id"))
    }

    async fn list_notifications(
        &self,
        limit: i64,
        before_id: Option<i64>,
    ) -> crate::domain::ports::Result<Vec<Notification>> {
        let rows = if let Some(bid) = before_id {
            sqlx::query(
                "SELECT id, service, title, body, urgency, route, read, created_at \
                 FROM notifications WHERE id < $1 ORDER BY id DESC LIMIT $2",
            )
            .bind(bid)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT id, service, title, body, urgency, route, read, created_at \
                 FROM notifications ORDER BY id DESC LIMIT $1",
            )
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        };

        let mut notifications = Vec::with_capacity(rows.len());
        for row in rows {
            let created_at: chrono::DateTime<chrono::Utc> = row.get("created_at");

            notifications.push(Notification {
                id: Some(row.get("id")),
                service: row.get("service"),
                title: row.get("title"),
                body: row.get("body"),
                urgency: str_to_urgency(row.get("urgency")),
                route: row.get("route"),
                read: row.get("read"),
                created_at,
            });
        }
        Ok(notifications)
    }

    async fn unread_count(&self) -> crate::domain::ports::Result<i64> {
        let row =
            sqlx::query("SELECT COUNT(*) as cnt FROM notifications WHERE read = false")
                .fetch_one(&self.pool)
                .await?;
        Ok(row.get::<i64, _>("cnt"))
    }

    async fn mark_read(&self, up_to_id: i64) -> crate::domain::ports::Result<()> {
        sqlx::query("UPDATE notifications SET read = true WHERE id <= $1 AND read = false")
            .bind(up_to_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn get_preference(
        &self,
        service: &str,
    ) -> crate::domain::ports::Result<NotificationLevel> {
        let row =
            sqlx::query("SELECT level FROM preferences WHERE service = $1")
                .bind(service)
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
            "INSERT INTO preferences (service, level) VALUES ($1, $2) \
             ON CONFLICT (service) DO UPDATE SET level = EXCLUDED.level",
        )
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

    async fn upsert_oidc_session(
        &self,
        s: &StoredOidcSession,
    ) -> crate::domain::ports::Result<()> {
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

    async fn delete_oidc_session(
        &self,
        fort_name: &str,
    ) -> crate::domain::ports::Result<()> {
        sqlx::query("DELETE FROM oidc_sessions WHERE fort_name = $1")
            .bind(fort_name)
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
}
