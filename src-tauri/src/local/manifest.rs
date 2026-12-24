//! The embedded Local WorkFort stack manifest (`src-tauri/local-stack.json`).
//!
//! Every app release pins the images it runs here. An image with a `digest`
//! is pulled and run by digest (`<repo>@sha256:...`), so a tag that moves can't
//! change what a release runs.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::OnceLock;

const MANIFEST_JSON: &str = include_str!("../../local-stack.json");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StackManifest {
    pub schema: String,
    pub port_block: PortBlockSpec,
    pub services: Vec<ServiceSpec>,
    pub adjutant: AdjutantImages,
    pub tools: ToolsSpec,
    /// One switch per sign-in keeper (see [`super::keeper`]), by keeper name.
    /// A keeper without an entry, or with `enabled: false`, is off.
    #[serde(default)]
    pub keepers: BTreeMap<String, KeeperSwitch>,
    /// HTTPS URL of an optional verified update channel
    /// (`workfort.local-stack-channel/v1`): newer compatible digest-pinned
    /// images than this release pins. `null` keeps the pinned versions.
    #[serde(default)]
    pub update_channel: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortBlockSpec {
    /// First port of the default block.
    pub first_base: u16,
    /// Ports per block; candidate blocks start at `first_base + n * size`.
    pub size: u16,
    /// Ports no block may contain (16199 is the OIDC loopback callback).
    pub reserved: Vec<u16>,
    /// How many candidate blocks preflight tries.
    pub max_candidates: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImageRef {
    pub image: String,
    #[serde(default)]
    pub digest: Option<String>,
}

impl ImageRef {
    /// The reference to pull and run: pinned by digest when the manifest has one.
    pub fn reference(&self) -> String {
        pinned(&self.image, self.digest.as_deref())
    }
}

fn pinned(image: &str, digest: Option<&str>) -> String {
    match digest.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => {
            // `repo:tag@sha256:…` is valid, but drop the tag so only the digest decides.
            let repo = match image.rfind(':') {
                Some(i) if !image[i..].contains('/') => &image[..i],
                _ => image,
            };
            format!("{repo}@{d}")
        }
        None => image.to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortSpec {
    pub name: String,
    pub container: u16,
    pub host_offset: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServiceSpec {
    pub name: String,
    pub image: String,
    #[serde(default)]
    pub digest: Option<String>,
    /// `<uid>:<gid>` the service image runs as (`local-init --owner`).
    pub owner: String,
    pub ports: Vec<PortSpec>,
    pub health_path: String,
    /// API prefix Flow uses for the uniform `/v1/api-keys` client (peers only).
    #[serde(default)]
    pub peer_path: Option<String>,
    /// Scopes of the worker keys Flow mints on this peer (`local-init --worker-scopes`).
    #[serde(default)]
    pub worker_scopes: Vec<String>,
}

impl ServiceSpec {
    pub fn reference(&self) -> String {
        pinned(&self.image, self.digest.as_deref())
    }

    pub fn port(&self, name: &str) -> Option<&PortSpec> {
        self.ports.iter().find(|p| p.name == name)
    }

    /// The main (HTTP) port.
    pub fn http(&self) -> &PortSpec {
        self.port("http").unwrap_or(&self.ports[0])
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AdjutantImages {
    /// Agents and workers with an API key, and the auth keeper. Like `acp` this
    /// is `ghcr.io/work-fort/adjutant`, which holds both runtimes: it starts the
    /// one that the environment names (`ADJUTANT_RUNTIME`, `ADJUTANT_ACP_MODE`),
    /// else `adjutant-native`, and hands over to the other one when the agent's
    /// Hive profile or the worker's dispatch profile names that.
    pub native: ImageRef,
    /// Agents and workers with a sign-in, and the login keeper.
    pub acp: ImageRef,
    pub tools_updater: ImageRef,
}

/// Whether a sign-in keeper runs in this release.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeeperSwitch {
    #[serde(default)]
    pub enabled: bool,
    /// Hive's account kinds that the pinned Adjutant image signs in. The wizard
    /// offers GitHub Copilot only when `github-copilot` is listed, so
    /// list a kind only when the pinned image serves it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kinds: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolsSpec {
    pub volume: String,
    pub mount: String,
    pub keep_versions: u32,
}

/// Repositories that earlier releases took a component's image from. An update
/// still finds, and removes, what they left on the engine.
pub fn former_repos(id: &str) -> &'static [&'static str] {
    match id {
        "adjutant-acp" => &["ghcr.io/work-fort/adjutant-acp"],
        "adjutant-native" => &["ghcr.io/work-fort/adjutant-native"],
        _ => &[],
    }
}

impl StackManifest {
    pub fn parse(json: &str) -> Result<Self, String> {
        let m: StackManifest =
            serde_json::from_str(json).map_err(|e| format!("invalid local-stack.json: {e}"))?;
        m.validate()?;
        Ok(m)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema != "workfort.local-stack/v1" {
            return Err(format!("unsupported stack manifest schema {}", self.schema));
        }
        let pins = self
            .services
            .iter()
            .map(|s| (s.image.as_str(), s.digest.as_deref()))
            .chain(
                [
                    &self.adjutant.acp,
                    &self.adjutant.native,
                    &self.adjutant.tools_updater,
                ]
                .map(|r| (r.image.as_str(), r.digest.as_deref())),
            );
        for (image, digest) in pins {
            if let Some(d) = digest.filter(|d| !d.trim().is_empty()) {
                if !is_sha256_digest(d) {
                    return Err(format!("{image}: digest {d} is not sha256:<64 hex>"));
                }
            }
        }
        for name in self.keepers.keys() {
            if !super::secrets::KEEPERS.contains(&name.as_str()) {
                return Err(format!("local-stack.json: unknown keeper {name}"));
            }
        }
        for required in super::SERVICES {
            let svc = self
                .service(required)
                .ok_or_else(|| format!("local-stack.json is missing service {required}"))?;
            if svc.ports.is_empty() {
                return Err(format!("service {required} has no ports"));
            }
            for p in &svc.ports {
                if p.host_offset >= self.port_block.size {
                    return Err(format!("{required} port {} is outside the block", p.name));
                }
            }
            super::bootstrap::parse_owner(&svc.owner)?;
        }
        Ok(())
    }

    /// Whether the switch of keeper `name` is on (default off).
    pub fn keeper_enabled(&self, name: &str) -> bool {
        self.keepers.get(name).is_some_and(|k| k.enabled)
    }

    pub fn service(&self, name: &str) -> Option<&ServiceSpec> {
        self.services.iter().find(|s| s.name == name)
    }

    /// The manifest image of an update component (`pylon`, …, `adjutant-acp`,
    /// `adjutant-native`, `adjutant-tools-updater`).
    pub fn component_image(&self, id: &str) -> Option<ImageRef> {
        match id {
            "adjutant-acp" => Some(self.adjutant.acp.clone()),
            "adjutant-native" => Some(self.adjutant.native.clone()),
            "adjutant-tools-updater" => Some(self.adjutant.tools_updater.clone()),
            _ => self.service(id).map(|s| ImageRef {
                image: s.image.clone(),
                digest: s.digest.clone(),
            }),
        }
    }

    pub(super) fn set_component_image(&mut self, id: &str, r: ImageRef) {
        match id {
            "adjutant-acp" => self.adjutant.acp = r,
            "adjutant-native" => self.adjutant.native = r,
            "adjutant-tools-updater" => self.adjutant.tools_updater = r,
            _ => {
                if let Some(s) = self.services.iter_mut().find(|s| s.name == id) {
                    s.image = r.image;
                    s.digest = r.digest;
                }
            }
        }
    }

    /// This manifest with the compatible entries of `channel` applied, and the
    /// IDs of the components it changed. See [`compatible_update`].
    pub fn with_channel(&self, channel: &ChannelManifest) -> (StackManifest, Vec<String>) {
        let mut out = self.clone();
        let mut applied = Vec::new();
        if channel.schema != CHANNEL_SCHEMA {
            return (out, applied);
        }
        for (id, candidate) in &channel.images {
            let Some(pinned) = self.component_image(id) else {
                continue;
            };
            if compatible_update(&pinned, candidate) {
                out.set_component_image(id, candidate.clone());
                applied.push(id.clone());
            }
        }
        (out, applied)
    }

    /// Every image the stack runs (services first, then Adjutant).
    pub fn all_images(&self) -> Vec<String> {
        let mut v: Vec<String> = self.services.iter().map(ServiceSpec::reference).collect();
        v.push(self.adjutant.acp.reference());
        v.push(self.adjutant.native.reference());
        v.push(self.adjutant.tools_updater.reference());
        v
    }
}

pub const CHANNEL_SCHEMA: &str = "workfort.local-stack-channel/v1";

/// An update channel document: newer images by component ID.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChannelManifest {
    pub schema: String,
    #[serde(default)]
    pub images: BTreeMap<String, ImageRef>,
}

fn is_sha256_digest(d: &str) -> bool {
    d.strip_prefix("sha256:")
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn tag_semver(image: &str) -> Option<semver::Version> {
    let tag = super::bootstrap::image_version(image)?;
    semver::Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()
}

/// A channel image may replace a pinned one only when it is verifiable and
/// compatible: the same repository, pinned by a `sha256` digest, and a release
/// of the same `major.minor` line that is newer than the pinned one (or the
/// same version when this build pins no digest for it).
pub fn compatible_update(pinned: &ImageRef, candidate: &ImageRef) -> bool {
    use super::engine::image_repo;
    let Some(digest) = candidate.digest.as_deref() else {
        return false;
    };
    if !is_sha256_digest(digest) || image_repo(&pinned.image) != image_repo(&candidate.image) {
        return false;
    }
    let (Some(have), Some(want)) = (tag_semver(&pinned.image), tag_semver(&candidate.image)) else {
        return false;
    };
    if have.major != want.major || have.minor != want.minor {
        return false;
    }
    match want.cmp(&have) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Equal => pinned
            .digest
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty(),
        std::cmp::Ordering::Less => false,
    }
}

/// Environment variable that switches sign-in keepers on for testing
/// (`auth-keeper,login-keeper`). Read when the app starts. Not for users.
pub const KEEPERS_ENV: &str = "WORKFORT_LOCAL_KEEPERS";

/// What [`StackManifest::with_keepers_on`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeeperOverride {
    /// Keepers that are on now because the list named them.
    pub switched_on: Vec<String>,
    /// Names in the list that are no keeper.
    pub unknown: Vec<String>,
}

impl StackManifest {
    /// Switches on the keepers in `list` (comma-separated, spaces around names
    /// are ignored). It never switches one off; unknown names are returned.
    pub fn with_keepers_on(&self, list: &str) -> (StackManifest, KeeperOverride) {
        let mut out = self.clone();
        let mut report = KeeperOverride::default();
        for name in list.split(',').map(str::trim).filter(|n| !n.is_empty()) {
            if !super::secrets::KEEPERS.contains(&name) {
                if !report.unknown.iter().any(|u| u == name) {
                    report.unknown.push(name.to_string());
                }
                continue;
            }
            if !report.switched_on.iter().any(|k| k == name) {
                report.switched_on.push(name.to_string());
            }
            out.keepers.entry(name.to_string()).or_default().enabled = true;
        }
        (out, report)
    }
}

/// The embedded manifest with [`KEEPERS_ENV`] applied, and logs what it did.
fn from_environment(base: StackManifest, value: Option<&str>) -> StackManifest {
    let Some(list) = value else {
        return base;
    };
    let (m, report) = base.with_keepers_on(list);
    for u in &report.unknown {
        log::warn!("{KEEPERS_ENV}: unknown keeper {u:?} ignored");
    }
    if !report.switched_on.is_empty() {
        log::info!(
            "{KEEPERS_ENV}: switched on {} (for testing; an install without keys still gets none)",
            report.switched_on.join(", ")
        );
    }
    m
}

/// The manifest embedded in this build, with the testing switch
/// [`KEEPERS_ENV`] applied. Read once.
pub fn embedded() -> &'static StackManifest {
    static M: OnceLock<StackManifest> = OnceLock::new();
    M.get_or_init(|| {
        let base = StackManifest::parse(MANIFEST_JSON).expect("embedded local-stack.json");
        from_environment(base, std::env::var(KEEPERS_ENV).ok().as_deref())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_manifest_pins_the_locked_versions() {
        let m = embedded();
        let img = |n: &str| m.service(n).unwrap().image.clone();
        assert_eq!(img("pylon"), "ghcr.io/work-fort/pylon:v0.40.0");
        assert_eq!(img("sharkfin"), "ghcr.io/work-fort/sharkfin:v0.132.1");
        assert_eq!(img("hive"), "ghcr.io/work-fort/hive:v0.117.0");
        assert_eq!(img("flow"), "ghcr.io/work-fort/flow:v0.148.2");
        assert_eq!(img("combine"), "ghcr.io/work-fort/combine:v0.72.9");
        assert_eq!(m.service("pylon").unwrap().owner, "10001:10001");
        assert_eq!(
            m.service("combine").unwrap().port("ssh").unwrap().container,
            23231
        );
        assert_eq!(
            m.adjutant.tools_updater.image,
            "ghcr.io/work-fort/adjutant-tools-updater:v0.117.2"
        );
        assert_eq!(m.adjutant.acp.image, "ghcr.io/work-fort/adjutant:v0.117.2");
        assert_eq!(
            m.adjutant.native.image,
            "ghcr.io/work-fort/adjutant:v0.117.2"
        );
        assert_eq!(m.all_images().len(), 8);
    }

    #[test]
    fn flow_reads_the_numbers_of_combine() {
        // Combine v0.70.0 and later write 64-bit numbers as strings.
        let version = |n: &str| {
            let image = &embedded().service(n).unwrap().image;
            let tag = crate::local::bootstrap::image_version(image).unwrap();
            semver::Version::parse(tag.trim_start_matches('v')).unwrap()
        };
        assert!(
            version("combine") < semver::Version::new(0, 70, 0)
                || version("flow") >= semver::Version::new(0, 130, 0)
        );
    }

    #[test]
    fn every_keeper_switch_is_off_in_the_embedded_manifest() {
        // The file itself, not `embedded()`, which honours the testing variable.
        let m = &StackManifest::parse(MANIFEST_JSON).unwrap();
        assert!(m.keepers.contains_key("auth-keeper"));
        assert!(m.keepers.contains_key("login-keeper"));
        assert!(m.keepers.values().all(|k| !k.enabled));
        // The wizard offers GitHub Copilot because it is listed here. Adjutant signs
        // it in since v0.85.0 and reports its models since v0.87.0.
        assert_eq!(
            m.keepers["login-keeper"].kinds,
            ["claude-acp", "agy-acp", "github-copilot"]
        );
        assert!(!m.keeper_enabled("auth-keeper"));
        assert!(!m.keeper_enabled("login-keeper"));
    }

    #[test]
    fn the_testing_variable_only_switches_known_keepers_on() {
        let base = StackManifest::parse(MANIFEST_JSON).unwrap();
        let (m, r) = base.with_keepers_on(" login-keeper, nope ,,login-keeper");
        assert!(m.keeper_enabled("login-keeper") && !m.keeper_enabled("auth-keeper"));
        assert_eq!(r.switched_on, ["login-keeper"]);
        assert_eq!(r.unknown, ["nope"]);
        let (m, r) = base.with_keepers_on("auth-keeper,login-keeper");
        assert!(m.keeper_enabled("auth-keeper") && m.keeper_enabled("login-keeper"));
        assert!(r.unknown.is_empty());
        // Never off: a switch that is on stays on, and an empty list changes nothing.
        let (on, _) = base.with_keepers_on("auth-keeper");
        let (still, _) = on.with_keepers_on("");
        assert!(still.keeper_enabled("auth-keeper"));
        assert_eq!(base.with_keepers_on("").0, base);
        // Without the variable nothing changes.
        assert_eq!(from_environment(base.clone(), None), base);
        assert_eq!(from_environment(base.clone(), Some("")), base);
        assert!(from_environment(base.clone(), Some("login-keeper")).keeper_enabled("login-keeper"));
        // An unknown-only list changes nothing.
        assert_eq!(from_environment(base.clone(), Some("x,y")), base);
    }

    #[test]
    fn rejects_an_unknown_keeper_switch() {
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v["keepers"]["nope"] = serde_json::json!({"enabled": true});
        assert!(StackManifest::parse(&v.to_string())
            .unwrap_err()
            .contains("unknown keeper nope"));
        // A manifest without the section has every keeper off.
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v.as_object_mut().unwrap().remove("keepers");
        assert!(!StackManifest::parse(&v.to_string())
            .unwrap()
            .keeper_enabled("auth-keeper"));
    }

    #[test]
    fn digest_pins_replace_the_tag() {
        let r = ImageRef {
            image: "ghcr.io/work-fort/pylon:v0.21.0".into(),
            digest: Some("sha256:abc".into()),
        };
        assert_eq!(r.reference(), "ghcr.io/work-fort/pylon@sha256:abc");
        let r = ImageRef {
            image: "localhost:5000/pylon".into(),
            digest: Some("sha256:abc".into()),
        };
        assert_eq!(r.reference(), "localhost:5000/pylon@sha256:abc");
        let r = ImageRef {
            image: "ghcr.io/work-fort/pylon:v0.21.0".into(),
            digest: None,
        };
        assert_eq!(r.reference(), "ghcr.io/work-fort/pylon:v0.21.0");
    }

    const D1: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

    fn img(image: &str, digest: Option<&str>) -> ImageRef {
        ImageRef {
            image: image.into(),
            digest: digest.map(String::from),
        }
    }

    #[test]
    fn channel_updates_must_be_pinned_compatible_and_newer() {
        let pinned = img("ghcr.io/work-fort/pylon:v0.21.0", None);
        assert!(compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.21.3", Some(D1))
        ));
        // Same version, rebuilt: only when this build pins no digest.
        assert!(compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.21.0", Some(D1))
        ));
        let pinned_d = img("ghcr.io/work-fort/pylon:v0.21.0", Some(D1));
        assert!(!compatible_update(
            &pinned_d,
            &img("ghcr.io/work-fort/pylon:v0.21.0", Some(D1))
        ));
        // No digest, a bad digest, another repo, an older or incompatible version.
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.21.3", None)
        ));
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.21.3", Some("sha256:abc"))
        ));
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/evil/pylon:v0.21.3", Some(D1))
        ));
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.19.9", Some(D1))
        ));
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:v0.22.0", Some(D1))
        ));
        assert!(!compatible_update(
            &pinned,
            &img("ghcr.io/work-fort/pylon:latest", Some(D1))
        ));
    }

    #[test]
    fn channel_overlay_applies_only_compatible_entries() {
        let m = embedded();
        let channel = ChannelManifest {
            schema: CHANNEL_SCHEMA.into(),
            images: BTreeMap::from([
                (
                    "hive".into(),
                    img("ghcr.io/work-fort/hive:v0.117.2", Some(D1)),
                ),
                (
                    "adjutant-acp".into(),
                    img("ghcr.io/work-fort/adjutant:v0.117.3", Some(D1)),
                ),
                (
                    "flow".into(),
                    img("ghcr.io/work-fort/flow:v1.0.0", Some(D1)),
                ),
                (
                    "nope".into(),
                    img("ghcr.io/work-fort/nope:v1.0.0", Some(D1)),
                ),
            ]),
        };
        let (out, applied) = m.with_channel(&channel);
        assert_eq!(
            applied,
            vec!["adjutant-acp".to_string(), "hive".to_string()]
        );
        assert_eq!(
            out.service("hive").unwrap().reference(),
            format!("ghcr.io/work-fort/hive@{D1}")
        );
        assert_eq!(out.service("flow").unwrap(), m.service("flow").unwrap());
        assert_eq!(
            out.adjutant.acp.image,
            "ghcr.io/work-fort/adjutant:v0.117.3"
        );
        let wrong = ChannelManifest {
            schema: "x".into(),
            ..channel
        };
        assert!(m.with_channel(&wrong).1.is_empty());
    }

    #[test]
    fn rejects_unknown_schema_and_missing_services() {
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v["schema"] = "x".into();
        assert!(StackManifest::parse(&v.to_string()).is_err());
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v["services"]
            .as_array_mut()
            .unwrap()
            .retain(|s| s["name"] != "hive");
        assert!(StackManifest::parse(&v.to_string())
            .unwrap_err()
            .contains("hive"));
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v["adjutant"]["acp"]["digest"] = "sha256:short".into();
        assert!(StackManifest::parse(&v.to_string())
            .unwrap_err()
            .contains("not sha256"));
    }
}
