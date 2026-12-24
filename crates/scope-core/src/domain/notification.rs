use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// How much attention a notification asks for, lowest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Urgency {
    Passive,
    Active,
    /// Needs a person's attention soon: stays visible, and unread, until it is
    /// opened or dismissed by itself ("mark all read" leaves it).
    Critical,
}

impl Urgency {
    /// Reads `workfort.common.v1.Notification.urgency`, an open string: unset
    /// is `Passive`, and a value this version does not know is `Active`, so a
    /// tier added later still reaches the user.
    pub fn from_wire(value: &str) -> Self {
        match value {
            "" | "passive" => Self::Passive,
            "critical" => Self::Critical,
            _ => Self::Active,
        }
    }

    /// The wire and database form.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Passive => "passive",
            Self::Active => "active",
            Self::Critical => "critical",
        }
    }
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
