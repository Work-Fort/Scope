use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};

/// Deserializes a field that may be `null` as the type's Default value.
fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Fort {
    pub name: String,
    pub local: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pylon: Option<String>,
    pub services: Vec<ServiceConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceConfig {
    pub url: String,
}

/// Discovered at runtime by probing /ui/health.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackedService {
    pub name: String,
    pub label: String,
    pub route: String,
    /// The original base URL used to probe this service.
    pub base_url: String,
    pub ui: bool,
    pub connected: bool,
    #[serde(default)]
    pub setup_mode: bool,
    #[serde(default)]
    pub admin_only: bool,
    #[serde(default = "default_display")]
    pub display: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub ws_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_hash: Option<String>,
    /// Service-relative path of the declarative slash-command manifest
    /// (`workfort.common.v1.ServiceManifest.commands_path`), passed through
    /// to the shell as-is; the shell validates it before fetching.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands_path: Option<String>,
    /// Per-application notification sounds: sound key to service-relative
    /// `/ui/...` `.wav` path (`workfort.common.v1.ServiceManifest.notification_sounds`),
    /// already sanitized by [`crate::domain::sounds::sanitize_notification_sounds`].
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "deserialize_null_default"
    )]
    pub notification_sounds: BTreeMap<String, String>,
    /// Shared contracts the service serves
    /// (`workfort.common.v1.ServiceManifest.capabilities`), passed through to
    /// the shell as-is.
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_null_default"
    )]
    pub capabilities: Vec<String>,
    /// Capability name to the base path its contract is served under, relative
    /// to `base_url`; the shell validates a path before using it.
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "deserialize_null_default"
    )]
    pub capability_base_paths: BTreeMap<String, String>,
    /// Hive project of a hosted service; `None` for a fort-wide one. Pylon
    /// lists a hosted service only for callers who can access its project, so
    /// a list with one belongs to that caller. The shell groups by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

fn default_display() -> String {
    "nav".to_string()
}

/// Returns true if the session role grants access to `admin_only` services.
pub fn is_admin_role(role: Option<&str>) -> bool {
    matches!(
        role.map(|r| r.trim().to_ascii_lowercase()).as_deref(),
        Some("admin" | "super_admin")
    )
}

/// Filters `admin_only` services out unless the caller holds an admin role.
pub fn filter_services_for_role(
    services: Vec<TrackedService>,
    role: Option<&str>,
) -> Vec<TrackedService> {
    if is_admin_role(role) {
        return services;
    }
    services.into_iter().filter(|s| !s.admin_only).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svc(name: &str, admin_only: bool) -> TrackedService {
        TrackedService {
            name: name.to_string(),
            label: name.to_string(),
            route: format!("/{name}"),
            base_url: format!("http://127.0.0.1/{name}"),
            ui: true,
            connected: true,
            setup_mode: false,
            admin_only,
            display: "nav".to_string(),
            ws_paths: vec![],
            notification_path: None,
            version: None,
            ui_hash: None,
            commands_path: None,
            notification_sounds: Default::default(),
            capabilities: vec![],
            capability_base_paths: Default::default(),
            project_id: None,
        }
    }

    #[test]
    fn is_admin_role_matches_admin_and_super_admin() {
        assert!(!is_admin_role(None));
        assert!(!is_admin_role(Some("user")));
        assert!(!is_admin_role(Some("")));
        assert!(is_admin_role(Some("admin")));
        assert!(is_admin_role(Some("super_admin")));
        assert!(is_admin_role(Some(" ADMIN ")));
    }

    #[test]
    fn filter_services_for_role_hides_admin_only_for_non_admins() {
        let list = vec![svc("sharkfin", false), svc("nexus", true)];
        let guest = filter_services_for_role(list.clone(), None);
        assert_eq!(guest.len(), 1);
        assert_eq!(guest[0].name, "sharkfin");

        let user = filter_services_for_role(list.clone(), Some("user"));
        assert_eq!(user.len(), 1);
        assert_eq!(user[0].name, "sharkfin");

        let admin = filter_services_for_role(list.clone(), Some("admin"));
        assert_eq!(admin.len(), 2);

        let super_admin = filter_services_for_role(list, Some("super_admin"));
        assert_eq!(super_admin.len(), 2);
    }
}
