//! WorkFort shared Protobuf contracts (`Work-Fort/Proto`) at Scope's HTTP/WS
//! wire boundaries.
//!
//! Peers (Pylon, micro-UI services, Sharkfin) speak `snake_case` ProtoJSON:
//! `false` booleans, empty strings and empty `repeated` fields are omitted.
//! Everything Scope reads from them is decoded here through the generated
//! `workfort.common.v1` / `workfort.pylon.v1` messages, then mapped onto
//! Scope's own domain types. Those domain types keep their existing JSON
//! shape towards `web/shell`, so the BFF responses do not change.

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::domain::sounds::sanitize_notification_sounds;
use crate::domain::TrackedService;
use crate::infra::oidc::{
    FortDiscovery, FortDiscoveryOidc, SharkfinIdentity, SharkfinSession, SharkfinSessionStatus,
};

pub use workfort_proto::pbjson_types;
pub use workfort_proto::wire::{from_wire_value, to_wire_json, to_wire_value};
pub use workfort_proto::workfort::common::v1 as commonv1;
pub use workfort_proto::workfort::flow::v1 as flowv1;
pub use workfort_proto::workfort::hive::v1 as hivev1;
pub use workfort_proto::workfort::nexus::v1 as nexusv1;
pub use workfort_proto::workfort::pylon::v1 as pylonv1;
pub use workfort_proto::workfort::sharkfin::v1 as sharkfinv1;

/// Keys holding an opaque `google.protobuf.Struct`, where `null` is a value.
const STRUCT_KEYS: &[&str] = &["metadata", "knobs"];

/// The `display` a service gets when it does not send one.
pub const DEFAULT_DISPLAY: &str = "nav";

/// Error decoding a peer's ProtoJSON payload.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct WireError(String);

impl From<serde_json::Error> for WireError {
    fn from(e: serde_json::Error) -> Self {
        Self(e.to_string())
    }
}

impl From<workfort_proto::wire::Error> for WireError {
    fn from(e: workfort_proto::wire::Error) -> Self {
        Self(e.to_string())
    }
}

/// ProtoJSON treats `null` as "field not set". The generated decoders reject
/// `null` for scalars and `repeated` fields, so drop such keys first (legacy
/// peers send `"ws_paths": null`). Opaque `Struct` values are left alone.
pub fn strip_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| {
                    if STRUCT_KEYS.contains(&k.as_str()) {
                        (k, v)
                    } else {
                        (k, strip_nulls(v))
                    }
                })
                .collect::<Map<String, Value>>(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(strip_nulls).collect()),
        other => other,
    }
}

/// Decodes a peer's ProtoJSON value into a generated message.
pub fn decode<T: DeserializeOwned>(value: Value) -> Result<T, WireError> {
    Ok(from_wire_value(strip_nulls(value))?)
}

/// Decodes a peer's ProtoJSON text into a generated message.
pub fn decode_str<T: DeserializeOwned>(json: &str) -> Result<T, WireError> {
    decode(serde_json::from_str(json)?)
}

fn display_or_default(display: String) -> String {
    if display.is_empty() {
        DEFAULT_DISPLAY.to_string()
    } else {
        display
    }
}

impl From<pylonv1::ServiceEntry> for TrackedService {
    fn from(e: pylonv1::ServiceEntry) -> Self {
        TrackedService {
            name: e.name,
            label: e.label,
            route: e.route,
            base_url: e.base_url,
            ui: e.ui,
            connected: e.connected,
            setup_mode: e.setup_mode,
            admin_only: e.admin_only,
            display: display_or_default(e.display),
            ws_paths: e.ws_paths,
            notification_path: e.notification_path,
            version: e.version,
            ui_hash: e.ui_hash,
            commands_path: e.commands_path,
            notification_sounds: sanitize_notification_sounds(e.notification_sounds),
            capabilities: e.capabilities,
            capability_base_paths: e.capability_base_paths.into_iter().collect(),
            route_id: e
                .route_id
                .filter(|id| e.project_id.is_some() && !id.trim().is_empty()),
            project_id: e.project_id,
            from_pylon: true,
        }
    }
}

impl From<&TrackedService> for pylonv1::ServiceEntry {
    fn from(s: &TrackedService) -> Self {
        pylonv1::ServiceEntry {
            name: s.name.clone(),
            label: s.label.clone(),
            route: s.route.clone(),
            base_url: s.base_url.clone(),
            ui: s.ui,
            connected: s.connected,
            setup_mode: s.setup_mode,
            admin_only: s.admin_only,
            display: s.display.clone(),
            ws_paths: s.ws_paths.clone(),
            notification_path: s.notification_path.clone(),
            version: s.version.clone(),
            ui_hash: s.ui_hash.clone(),
            commands_path: s.commands_path.clone(),
            notification_sounds: s
                .notification_sounds
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            metadata: None,
            capabilities: s.capabilities.clone(),
            capability_base_paths: s
                .capability_base_paths
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            project_id: s.project_id.clone(),
            route_id: s.route_id.clone(),
        }
    }
}

/// Builds the tracked service for a `GET /ui/health` manifest probed at
/// `base_url`; `ui` is whether the probe answered 200.
pub fn tracked_from_manifest(
    m: commonv1::ServiceManifest,
    base_url: &str,
    ui: bool,
) -> TrackedService {
    TrackedService {
        name: m.name,
        label: m.label,
        route: m.route,
        base_url: base_url.to_string(),
        ui,
        connected: true,
        setup_mode: m.setup_mode,
        admin_only: m.admin_only,
        display: display_or_default(m.display),
        ws_paths: m.ws_paths,
        notification_path: m.notification_path,
        version: m.version,
        ui_hash: m.ui_hash,
        commands_path: m.commands_path,
        notification_sounds: sanitize_notification_sounds(m.notification_sounds),
        capabilities: m.capabilities,
        capability_base_paths: m.capability_base_paths.into_iter().collect(),
        project_id: None,
        route_id: None,
        from_pylon: false,
    }
}

/// Decodes a Pylon `GET /api/services` body (`workfort.pylon.v1.ServiceList`).
/// An omitted `services` (ProtoJSON for "none") is an empty catalog. An entry
/// with a blank `project_id` is dropped: it is broken, and must not pass for a
/// fort-wide service, which gets the user's token.
pub fn decode_service_list(value: Value) -> Result<Vec<TrackedService>, WireError> {
    if !value.is_object() {
        return Err(WireError("service list is not a JSON object".into()));
    }
    let list: pylonv1::ServiceList = decode(value)?;
    Ok(list
        .services
        .into_iter()
        .filter(|e| {
            let blank = e.project_id.as_deref().is_some_and(|p| p.trim().is_empty());
            if blank {
                log::warn!("ignoring service {:?}: blank project_id", e.name);
            }
            !blank
        })
        .map(TrackedService::from)
        .collect())
}

/// The registered ceremony origins in Pylon's `GET /api/services` answer, as the
/// JSON of a `workfort.pylon.v1.ListCeremonyOriginsResponse`. The shell needs
/// nothing else of that answer to open a ceremony. An error for an answer that
/// isn't a signed-in caller's service list.
pub fn ceremony_origins_json(body: &str) -> Result<String, WireError> {
    let value: Value = serde_json::from_str(body)?;
    if !value.is_object() || value.get("passport_url").is_some() {
        return Err(WireError("not a service list".into()));
    }
    let list: pylonv1::ServiceList = decode(value)?;
    Ok(to_wire_json(&pylonv1::ListCeremonyOriginsResponse {
        ceremony_origins: list.ceremony_origins,
    })?)
}

impl TryFrom<pylonv1::DiscoveryResponse> for FortDiscovery {
    type Error = WireError;

    fn try_from(d: pylonv1::DiscoveryResponse) -> Result<Self, Self::Error> {
        let oidc = d
            .oidc
            .ok_or_else(|| WireError("missing field `oidc`".into()))?;
        let scopes = if oidc.scopes.is_empty() {
            crate::infra::oidc::default_scopes()
        } else {
            oidc.scopes
        };
        Ok(FortDiscovery {
            fort: d.fort,
            oidc: FortDiscoveryOidc {
                issuer_url: oidc.issuer_url,
                client_id: oidc.client_id,
                scopes,
            },
        })
    }
}

/// Decodes a Pylon `GET /api/discovery` body (`workfort.pylon.v1.DiscoveryResponse`).
pub fn decode_fort_discovery(json: &str) -> Result<FortDiscovery, WireError> {
    let value: Value = serde_json::from_str(json)?;
    if !value.is_object() {
        return Err(WireError("discovery response is not a JSON object".into()));
    }
    decode::<pylonv1::DiscoveryResponse>(value)?.try_into()
}

/// Turns integer `keys` into strings: Sharkfin sends numeric message IDs where
/// the shared contract has `string` fields.
fn stringify_numbers(value: &mut Value, keys: &[&str]) {
    if let Value::Object(map) = value {
        for key in keys {
            if let Some(v) = map.get_mut(*key) {
                if v.is_number() {
                    *v = Value::String(v.to_string());
                }
            }
        }
    }
}

/// Drops a `sent_at` that is not a valid ProtoJSON timestamp, so one bad
/// timestamp does not reject the whole notification (it falls back to "now").
fn drop_invalid_timestamp(value: &mut Value, key: &str) {
    if let Value::Object(map) = value {
        let valid = map
            .get(key)
            .is_none_or(|v| serde_json::from_value::<pbjson_types::Timestamp>(v.clone()).is_ok());
        if !valid {
            map.remove(key);
        }
    }
}

/// Decodes a notification frame (`workfort.common.v1.Notification`).
pub fn decode_notification(mut value: Value) -> Result<commonv1::Notification, WireError> {
    stringify_numbers(&mut value, &["id"]);
    drop_invalid_timestamp(&mut value, "sent_at");
    if let Value::Object(map) = &mut value {
        if map.get("metadata").is_some_and(|m| !m.is_object()) {
            map.remove("metadata");
        }
    }
    decode(value)
}

/// Decodes a dismiss frame (`workfort.common.v1.NotificationDismissed`).
pub fn decode_notification_dismissed(
    mut value: Value,
) -> Result<commonv1::NotificationDismissed, WireError> {
    stringify_numbers(&mut value, &["up_to_id"]);
    decode(value)
}

/// The contract leaves an empty string out, so both mean "not set".
fn set(s: String) -> Option<String> {
    Some(s).filter(|s| !s.is_empty())
}

impl From<sharkfinv1::SessionIdentity> for SharkfinIdentity {
    fn from(i: sharkfinv1::SessionIdentity) -> Self {
        SharkfinIdentity {
            id: set(i.id),
            username: set(i.username),
            display_name: set(i.display_name),
            identity_type: set(i.r#type),
            role: set(i.role),
            groups: i.groups,
            ..Default::default()
        }
    }
}

/// Decodes Sharkfin's `POST /api/v1/auth/session` answer
/// (`workfort.sharkfin.v1.CreateSessionResponse`). The error never quotes the
/// body: it holds the session token.
pub fn decode_created_session(json: &str) -> Result<SharkfinSession, WireError> {
    let r: sharkfinv1::CreateSessionResponse =
        decode_str(json).map_err(|_| WireError("not a CreateSessionResponse".into()))?;
    if r.token.is_empty() {
        return Err(WireError("missing field `token`".into()));
    }
    Ok(SharkfinSession {
        token: r.token,
        expires_at: set(r.expires_at),
        identity: r.identity.map(Into::into),
    })
}

/// Decodes Sharkfin's `GET /api/v1/auth/session` answer
/// (`workfort.sharkfin.v1.GetSessionResponse`).
pub fn decode_session_status(value: Value) -> Result<SharkfinSessionStatus, WireError> {
    let r: sharkfinv1::GetSessionResponse = decode(value)?;
    Ok(SharkfinSessionStatus {
        auth_method: set(r.auth_method),
        expires_at: set(r.expires_at),
        identity: r.identity.map(Into::into),
    })
}

/// The count of a badge frame (`workfort.flow.v1.NotificationBadge`); `None`
/// for a malformed one: `count` missing, negative or not an integer.
pub fn decode_badge_count(value: Value) -> Option<u64> {
    let badge: flowv1::NotificationBadge = decode(value).ok()?;
    badge.count.and_then(|n| u64::try_from(n).ok())
}

/// Converts a `google.protobuf.Timestamp` to a UTC date-time.
pub fn timestamp_to_utc(ts: &pbjson_types::Timestamp) -> Option<chrono::DateTime<chrono::Utc>> {
    let nanos = u32::try_from(ts.nanos).ok()?;
    chrono::DateTime::from_timestamp(ts.seconds, nanos)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn full_entry_json() -> Value {
        json!({
            "name": "chat",
            "label": "Chat",
            "route": "/chat",
            "base_url": "http://chat:8080",
            "ui": true,
            "connected": true,
            "setup_mode": true,
            "admin_only": true,
            "display": "menu",
            "ws_paths": ["/ws", "/presence"],
            "notification_path": "/notifications/subscribe",
            "version": "1.2.3",
            "ui_hash": "abc123",
            "commands_path": "/v1/commands",
            "notification_sounds": {
                "default": "/ui/sounds/default.wav",
                "urgent": "/ui/sounds/urgent.wav"
            }
        })
    }

    #[test]
    fn service_entry_full_round_trip_has_zero_drift() {
        let input = full_entry_json();
        let services = decode_service_list(json!({ "services": [input.clone()] })).unwrap();
        assert_eq!(services.len(), 1);
        let svc = &services[0];

        // BFF JSON towards web/shell keeps every key and value, and adds who
        // listed the service.
        let mut bff = input.clone();
        bff["from_pylon"] = true.into();
        assert_eq!(serde_json::to_value(svc).unwrap(), bff);

        // And re-encoding through the shared contract gives the same wire JSON.
        let entry = pylonv1::ServiceEntry::from(svc);
        assert_eq!(to_wire_value(&entry).unwrap(), input);
        let list = pylonv1::ServiceList {
            services: vec![entry],
            ceremony_origins: vec![],
        };
        let mut expected = json!({ "services": [input] });
        expected.sort_all_objects();
        assert_eq!(
            to_wire_json(&list).unwrap(),
            serde_json::to_string(&expected).unwrap()
        );
    }

    #[test]
    fn service_entry_with_omitted_defaults_decodes() {
        // ProtoJSON from Pylon: false booleans, empty strings and empty
        // repeated fields are all omitted.
        let services = decode_service_list(
            json!({ "services": [{ "name": "hive", "base_url": "http://hive" }] }),
        )
        .unwrap();
        let svc = &services[0];
        assert_eq!(svc.name, "hive");
        assert!(!svc.ui);
        assert!(!svc.connected);
        assert!(!svc.setup_mode);
        assert!(!svc.admin_only);
        assert_eq!(svc.display, "nav");
        assert!(svc.ws_paths.is_empty());
        assert_eq!(svc.notification_path, None);
        assert_eq!(svc.version, None);
        assert_eq!(svc.ui_hash, None);
        assert_eq!(svc.commands_path, None);
        assert!(svc.notification_sounds.is_empty());

        // web/shell still sees every key it expects.
        assert_eq!(
            serde_json::to_value(svc).unwrap(),
            json!({
                "name": "hive",
                "label": "",
                "route": "",
                "base_url": "http://hive",
                "ui": false,
                "connected": false,
                "setup_mode": false,
                "admin_only": false,
                "display": "nav",
                "ws_paths": [],
                "from_pylon": true
            })
        );
    }

    #[test]
    fn service_list_omitted_services_is_empty() {
        assert!(decode_service_list(json!({})).unwrap().is_empty());
        assert!(decode_service_list(json!({ "services": [] }))
            .unwrap()
            .is_empty());
        assert!(decode_service_list(json!({ "services": null }))
            .unwrap()
            .is_empty());
        assert!(decode_service_list(json!([1, 2])).is_err());
    }

    #[test]
    fn legacy_nulls_and_unknown_fields_are_tolerated() {
        let services = decode_service_list(json!({
            "services": [{
                "name": "chat",
                "base_url": "http://chat",
                "ui": true,
                "connected": true,
                "ws_paths": null,
                "notification_path": null,
                "display": null,
                "some_future_field": {"x": 1}
            }]
        }))
        .unwrap();
        assert!(services[0].ws_paths.is_empty());
        assert_eq!(services[0].notification_path, None);
        assert_eq!(services[0].display, "nav");
    }

    #[test]
    fn notification_sounds_are_sanitized_on_ingest() {
        let services = decode_service_list(json!({
            "services": [{
                "name": "chat",
                "base_url": "http://chat",
                "notification_sounds": {
                    "default": "/ui/d.wav",
                    "Bad Key": "/ui/b.wav",
                    "urgent": "https://evil.example/u.wav",
                    "mention": "/ui/../m.wav"
                }
            }]
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&services[0].notification_sounds).unwrap(),
            json!({ "default": "/ui/d.wav" })
        );

        // More than 8 keys: the whole map is dropped.
        let many: Map<String, Value> = (0..9)
            .map(|i| (format!("k{i}"), json!(format!("/ui/{i}.wav"))))
            .collect();
        let m: commonv1::ServiceManifest =
            decode(json!({ "name": "x", "notification_sounds": many })).unwrap();
        assert_eq!(m.notification_sounds.len(), 9);
        let svc = tracked_from_manifest(m, "http://x", true);
        assert!(svc.notification_sounds.is_empty());
        assert!(serde_json::to_value(&svc)
            .unwrap()
            .get("notification_sounds")
            .is_none());
    }

    #[test]
    fn capabilities_pass_through_to_the_shell() {
        let caps = json!(["workfort.policy.v1", "example.v1"]);
        let paths = json!({ "example.v1": "/api/v1/example" });
        let raw = json!({
            "name": "store",
            "capabilities": caps.clone(),
            "capability_base_paths": paths.clone(),
        });

        // From a probed manifest and from Pylon's catalog.
        let m: commonv1::ServiceManifest = decode(raw.clone()).unwrap();
        let probed = tracked_from_manifest(m, "http://store", true);
        let listed = decode_service_list(json!({ "services": [raw] })).unwrap();
        for svc in [&probed, &listed[0]] {
            let v = serde_json::to_value(svc).unwrap();
            assert_eq!(v["capabilities"], caps);
            assert_eq!(v["capability_base_paths"], paths);
            let entry = to_wire_value(&pylonv1::ServiceEntry::from(svc)).unwrap();
            assert_eq!(entry["capabilities"], caps);
            assert_eq!(entry["capability_base_paths"], paths);
        }

        // Omitted when the service has none.
        let m: commonv1::ServiceManifest = decode(json!({ "name": "x" })).unwrap();
        let v = serde_json::to_value(tracked_from_manifest(m, "http://x", true)).unwrap();
        assert!(v.get("capabilities").is_none());
        assert!(v.get("capability_base_paths").is_none());
    }

    #[test]
    fn a_hosted_service_keeps_its_project() {
        let list = decode_service_list(json!({ "services": [
            { "name": "rt_1", "project_id": "prj_1" },
            { "name": "flow" },
            { "name": "empty", "project_id": "" },
            { "name": "blank", "project_id": " \t" },
            { "name": "unset", "project_id": null },
        ]}))
        .unwrap();
        // A blank project drops the entry instead of making it fort-wide.
        let projects: Vec<_> = list
            .iter()
            .map(|s| (s.name.as_str(), s.project_id.as_deref()))
            .collect();
        assert_eq!(
            projects,
            [("rt_1", Some("prj_1")), ("flow", None), ("unset", None)]
        );
        assert!(list.iter().all(|s| s.from_pylon));
        // The shell gets the field as Pylon sent it, and none for fort-wide.
        let v = serde_json::to_value(&list).unwrap();
        assert_eq!(v[0]["project_id"], "prj_1");
        assert!(v[1].get("project_id").is_none());
        let entry = to_wire_value(&pylonv1::ServiceEntry::from(&list[0])).unwrap();
        assert_eq!(entry["project_id"], "prj_1");
    }

    #[test]
    fn only_a_hosted_service_keeps_its_launch_route() {
        let list = decode_service_list(json!({ "services": [
            { "name": "rt_1", "project_id": "prj_1", "route_id": "rte_1" },
            { "name": "rt_2", "project_id": "prj_1" },
            { "name": "blank", "project_id": "prj_1", "route_id": " " },
            { "name": "flow", "route_id": "rte_2" },
        ]}))
        .unwrap();
        let routes: Vec<_> = list.iter().map(|s| s.route_id.as_deref()).collect();
        assert_eq!(routes, [Some("rte_1"), None, None, None]);
        let shown = serde_json::to_value(&list).unwrap();
        assert_eq!(shown[0]["route_id"], "rte_1");
        assert!(shown[1].get("route_id").is_none());
        let entry = to_wire_value(&pylonv1::ServiceEntry::from(&list[0])).unwrap();
        assert_eq!(entry["route_id"], "rte_1");
    }

    #[test]
    fn service_manifest_round_trip() {
        let full = json!({
            "name": "chat",
            "label": "Chat",
            "route": "/chat",
            "setup_mode": true,
            "admin_only": true,
            "display": "menu",
            "ws_paths": ["/ws"],
            "notification_path": "/n",
            "version": "1.0.0",
            "ui_hash": "h",
            "commands_path": "/ui/commands.json",
            "status": "ok"
        });
        let m: commonv1::ServiceManifest = decode(full.clone()).unwrap();
        assert_eq!(to_wire_value(&m).unwrap(), full);

        let svc = tracked_from_manifest(m, "http://chat", true);
        assert_eq!(
            serde_json::to_value(&svc).unwrap(),
            json!({
                "name": "chat",
                "label": "Chat",
                "route": "/chat",
                "base_url": "http://chat",
                "ui": true,
                "connected": true,
                "setup_mode": true,
                "admin_only": true,
                "display": "menu",
                "ws_paths": ["/ws"],
                "notification_path": "/n",
                "version": "1.0.0",
                "ui_hash": "h",
                "commands_path": "/ui/commands.json",
                "from_pylon": false
            })
        );

        // Minimal ProtoJSON manifest (Go SDK with an empty manifest).
        let m: commonv1::ServiceManifest = decode_str(r#"{"status":"unavailable"}"#).unwrap();
        assert_eq!(m.status.as_deref(), Some("unavailable"));
        let svc = tracked_from_manifest(m, "http://x", false);
        assert_eq!(svc.display, "nav");
        assert!(svc.ws_paths.is_empty());
        assert!(!svc.ui);
    }

    #[test]
    fn discovery_round_trip_and_defaults() {
        let full = r#"{"fort":"home","oidc":{"client_id":"scope","issuer_url":"https://id.example","scopes":["openid","email"]}}"#;
        let d = decode_fort_discovery(full).unwrap();
        assert_eq!(d.fort.as_deref(), Some("home"));
        assert_eq!(d.oidc.scopes, vec!["openid", "email"]);
        let proto: pylonv1::DiscoveryResponse = decode_str(full).unwrap();
        assert_eq!(to_wire_json(&proto).unwrap(), full);

        // Omitted fort and scopes: fort stays None, scopes get the default.
        let d = decode_fort_discovery(
            r#"{"oidc":{"issuer_url":"https://id.example","client_id":"scope"}}"#,
        )
        .unwrap();
        assert_eq!(d.fort, None);
        assert_eq!(d.oidc.scopes, crate::infra::oidc::default_scopes());

        // Missing oidc is still an error.
        assert!(decode_fort_discovery(r#"{"fort":"home"}"#).is_err());
        assert!(decode_fort_discovery("[]").is_err());
    }

    #[test]
    fn notification_frames_decode() {
        let n = decode_notification(json!({
            "id": 42,
            "channel": "general",
            "channel_uuid": "u-1",
            "channel_type": "public",
            "from": "kaz",
            "from_type": "user",
            "title": "Hi",
            "body": "there",
            "urgency": "active",
            "route": "/chat",
            "sent_at": "2026-12-17T10:00:00Z",
            "sound": "mention",
            "metadata": {"k": null}
        }))
        .unwrap();
        assert_eq!(n.id, "42");
        assert_eq!(n.sound.as_deref(), Some("mention"));
        assert_eq!(n.urgency, "active");
        let at = timestamp_to_utc(n.sent_at.as_ref().unwrap()).unwrap();
        assert_eq!(at.to_rfc3339(), "2026-12-17T10:00:00+00:00");

        // An unparsable timestamp is dropped rather than rejecting the frame.
        let n = decode_notification(json!({ "title": "t", "sent_at": "yesterday" })).unwrap();
        assert!(n.sent_at.is_none());

        let d = decode_notification_dismissed(json!({
            "type": "dismiss",
            "channel": "general",
            "up_to_id": 7
        }))
        .unwrap();
        assert_eq!(d.r#type, "dismiss");
        assert_eq!(d.up_to_id, "7");
        assert_eq!(d.channel_uuid, "");
    }

    #[test]
    fn sessions_decode() {
        let identity = json!({
            "id": "user-1", "username": "alice", "display_name": "Alice",
            "type": "user", "role": "admin", "groups": ["admin"]
        });
        let created = json!({
            "token": "sf_sess_test", "expires_at": "2027-01-10T00:00:00Z", "identity": identity
        });
        let s = decode_created_session(&created.to_string()).unwrap();
        assert_eq!(s.token, "sf_sess_test");
        assert_eq!(s.expires_at.as_deref(), Some("2027-01-10T00:00:00Z"));
        // The identity JSON the app stores and shows keeps its shape.
        let mut shown = identity.clone();
        for unset in ["sub", "email", "name"] {
            shown[unset] = Value::Null;
        }
        assert_eq!(serde_json::to_value(s.identity).unwrap(), shown);
        // The generated type writes the same JSON.
        let typed: sharkfinv1::CreateSessionResponse = decode(created.clone()).unwrap();
        assert_eq!(to_wire_value(&typed).unwrap(), created);

        // Without a token there is no session, and the error doesn't quote the body.
        assert!(decode_created_session(r#"{"identity":{}}"#).is_err());
        let err = decode_created_session(r#"{"token":["sf_secret"]}"#).unwrap_err();
        assert!(!err.to_string().contains("sf_secret"));

        let status = decode_session_status(json!({
            "auth_method": "session", "expires_at": null, "identity": identity
        }))
        .unwrap();
        assert_eq!(status.auth_method.as_deref(), Some("session"));
        assert_eq!(status.expires_at, None);
        assert_eq!(status.identity.unwrap().role.as_deref(), Some("admin"));
    }

    #[test]
    fn service_list_with_a_project_decodes() {
        let sample = include_str!("../../../../testdata/proto/pylon/v1/service_list_project.json");
        let services = decode_service_list(serde_json::from_str(sample).unwrap()).unwrap();
        assert_eq!(services.len(), 2);
        // The shell groups hosted services by project; fort-wide ones have none.
        let shown = serde_json::to_value(&services).unwrap();
        assert!(shown[0].get("project_id").is_none());
        assert_eq!(shown[1]["project_id"], "prj_wiki");
    }

    #[test]
    fn hive_bodies_decode_from_go_field_names() {
        // From Proto's wire/service_calls_test.go.
        let agents: Vec<hivev1::AgentRecord> = decode(json!([{
            "ID": "agt_1", "Name": "dev", "TeamID": "t1", "NexusVMID": "vm-1",
            "LeaseExpiresAt": "0001-01-01T00:00:00Z", "Switch": {"enabled": true, "step": "on"},
            "roles": [{"AgentID": "agt_1", "RoleID": "r1", "Priority": 2}]
        }]))
        .unwrap();
        assert_eq!(agents[0].team_id, "t1");
        assert_eq!(agents[0].roles[0].role_id, "r1");
        let wake: hivev1::WakeAgentResponse =
            decode(json!({"status": "held", "hold_check": "active", "hold_id": "hold_1"})).unwrap();
        assert_eq!(wake.status, "held");
    }

    #[test]
    fn ceremony_origins_are_all_that_is_passed_on() {
        let origin = json!({
            "id": "keys", "origin": "https://keys.fort.example",
            "rp_id": "keys.fort.example", "revision": "7"
        });
        let body = json!({
            "services": [{"name": "flow", "base_url": "http://flow.internal"}],
            "ceremony_origins": [origin.clone()]
        });
        let out = ceremony_origins_json(&body.to_string()).unwrap();
        let out: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(out, json!({ "ceremony_origins": [origin] }));

        // An older Pylon registers none.
        assert_eq!(ceremony_origins_json(r#"{"services":[]}"#).unwrap(), "{}");
        for bad in [
            "[]",
            "not json",
            r#"{"passport_url":"https://id.example"}"#,
            r#"{"ceremony_origins":[{"id":5}]}"#,
        ] {
            assert!(ceremony_origins_json(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn theme_payload_round_trip() {
        // Struct numbers are f64 in ProtoJSON (an integer 4 re-encodes as 4.0),
        // which is why Scope proxies the theme body untouched.
        let full = r##"{"knobs":{"accent":"#ff0","radius":4.5},"skin":"glass","theme":"dark"}"##;
        let t: commonv1::ThemePayload = decode_str(full).unwrap();
        assert_eq!(t.theme.as_deref(), Some("dark"));
        assert_eq!(to_wire_json(&t).unwrap(), full);

        let empty: commonv1::ThemePayload = decode_str("{}").unwrap();
        assert_eq!(to_wire_json(&empty).unwrap(), "{}");
    }
}
