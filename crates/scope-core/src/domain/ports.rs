use std::sync::Arc;

use async_trait::async_trait;

use super::{Fort, Notification, NotificationLevel, StoredOidcSession};

/// Identifies the upstream channel targeted by a Sharkfin `dismiss` frame.
#[derive(Debug, Clone, Copy)]
pub struct SourceChannel<'a> {
    pub name: &'a str,
    /// When present, matched against the stored channel UUID; rows without a
    /// stored UUID fall back to matching on `name`.
    pub uuid: Option<&'a str>,
}

/// Whose notifications, preferences and replay cursors a [`Store`] works on.
///
/// The default owner is the machine's own single user (the desktop and Android
/// apps). Rows from before owners existed belong to it, so scope-server, which
/// serves many users, never shows them to anyone.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct Owner {
    user_id: String,
    fort: String,
}

impl Owner {
    /// The signed-in user `user_id` of `fort`. `None` without a user ID or fort:
    /// that would name the default owner, or nobody.
    pub fn user(user_id: &str, fort: &str) -> Option<Self> {
        (!user_id.trim().is_empty() && !fort.is_empty()).then(|| Self {
            user_id: user_id.to_string(),
            fort: fort.to_string(),
        })
    }

    /// Empty for the default owner.
    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    /// Empty for the default owner.
    pub fn fort(&self) -> &str {
        &self.fort
    }

    pub fn is_default(&self) -> bool {
        self.user_id.is_empty()
    }
}

pub type Result<T> = std::result::Result<T, crate::Error>;

#[async_trait]
pub trait Store: Send + Sync {
    /// Liveness check: succeeds when the backing database answers a trivial
    /// query. Used by the server's `/v1/health` endpoint.
    async fn ping(&self) -> Result<()> {
        self.get_active_fort().await.map(|_| ())
    }

    /// The same store, working on the notifications, preferences and replay
    /// cursors of `owner` only. An opened store works on the default owner's.
    fn for_owner(&self, owner: Owner) -> Arc<dyn Store>;

    // Fort config
    async fn list_forts(&self) -> Result<Vec<Fort>>;
    async fn get_fort(&self, name: &str) -> Result<Fort>;
    async fn upsert_fort(&self, fort: &Fort) -> Result<()>;
    async fn delete_fort(&self, name: &str) -> Result<()>;
    async fn get_active_fort(&self) -> Result<Option<String>>;
    async fn set_active_fort(&self, name: &str) -> Result<()>;

    // Notifications
    async fn insert_notification(&self, n: &Notification) -> Result<i64>;
    /// Like [`Self::insert_notification`], but returns `None` without storing
    /// anything when the same upstream message is already stored (a service
    /// replays messages when the replay cursor was not saved before a
    /// reconnect or restart).
    ///
    /// "Same" means equal service and source ID in the same channel: equal
    /// channel UUIDs or, when either side has none, equal channel name and
    /// creation time (source IDs and names can repeat across servers).
    async fn insert_notification_if_new(&self, n: &Notification) -> Result<Option<i64>>;
    async fn list_notifications(
        &self,
        limit: i64,
        before_id: Option<i64>,
    ) -> Result<Vec<Notification>>;
    /// Unread `critical` notifications, newest first, however old they are.
    async fn list_unread_critical(&self, limit: i64) -> Result<Vec<Notification>>;
    async fn unread_count(&self) -> Result<i64>;
    /// Mark everything up to `up_to_id` read, except `critical` notifications:
    /// those stay unread until they are opened or dismissed one by one.
    async fn mark_read(&self, up_to_id: i64) -> Result<()>;
    /// Mark one notification read. Returns `true` if it was unread before.
    async fn mark_one_read(&self, id: i64) -> Result<bool>;
    /// Mark the notification(s) of one upstream message of `service` read.
    /// Returns the local IDs changed.
    async fn mark_source_read(&self, service: &str, source_id: i64) -> Result<Vec<i64>>;
    /// Mark unread notifications from `service` in `channel` whose upstream
    /// source ID is `<= up_to_source_id` as read. Returns the local IDs changed.
    async fn mark_read_by_source(
        &self,
        service: &str,
        channel: SourceChannel<'_>,
        up_to_source_id: i64,
    ) -> Result<Vec<i64>>;

    // User preferences
    async fn get_preference(&self, service: &str) -> Result<NotificationLevel>;
    async fn set_preference(&self, service: &str, level: NotificationLevel) -> Result<()>;

    // Persistent OIDC / Sharkfin sessions
    async fn get_oidc_session(&self, fort_name: &str) -> Result<Option<StoredOidcSession>>;
    async fn upsert_oidc_session(&self, session: &StoredOidcSession) -> Result<()>;
    async fn delete_oidc_session(&self, fort_name: &str) -> Result<()>;
    async fn update_last_notification_id(&self, fort_name: &str, last_id: i64) -> Result<()>;

    // Per-service notification replay cursors
    /// The replay cursor (highest upstream notification ID seen) of
    /// `service` on `fort_name`, or 0 when none is stored.
    ///
    /// The default owner's Sharkfin ([`SHARKFIN_SERVICE`]) keeps its cursor in the OIDC session's
    /// `last_notification_id`, so it survives upgrades and is reset with the
    /// session when the Sharkfin server changes. Every other one has its
    /// own row: cursors are never shared across services or owners.
    async fn get_notification_cursor(&self, fort_name: &str, service: &str) -> Result<i64>;
    /// Raises the replay cursor of `service` on `fort_name` to `last_id`
    /// (never lowers it). See [`Self::get_notification_cursor`].
    async fn update_notification_cursor(
        &self,
        fort_name: &str,
        service: &str,
        last_id: i64,
    ) -> Result<()>;
}

/// Service name whose replay cursor lives in the OIDC session row.
pub const SHARKFIN_SERVICE: &str = "sharkfin";
