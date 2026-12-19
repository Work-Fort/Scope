use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Urgency {
    Passive,
    Active,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationLevel {
    Mute,
    PassiveOnly,
    #[default]
    AllowUrgent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Notification {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    pub service: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub urgency: Urgency,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    #[serde(default)]
    pub read: bool,
    pub created_at: DateTime<Utc>,
    /// Upstream (e.g. Sharkfin) message ID that triggered this notification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<i64>,
    /// Upstream channel name the source message was posted in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_channel: Option<String>,
    /// Upstream immutable channel UUID, when the service provides one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_channel_uuid: Option<String>,
    /// Sound key from the sender (`workfort.common.v1.Notification.sound`),
    /// sanitized; resolved against the service's `notification_sounds` by the
    /// shell. Only carried on live deliveries, never persisted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<String>,
}

/// Result of marking notifications read: the local IDs that flipped from
/// unread to read in this operation.
///
/// Deliberately carries no absolute unread total: new notifications reach
/// clients as +1 deltas on a separate stream, so a total computed here could
/// arrive after a newer notification and wipe it from the badge. Each ID
/// flips exactly once, so clients decrement by the IDs they have not yet
/// applied.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationsRead {
    pub read_ids: Vec<i64>,
}
