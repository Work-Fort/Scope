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
    pub signin: BTreeMap<String, SigninSpec>,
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
    pub native: ImageRef,
    pub acp: ImageRef,
    pub tools_updater: ImageRef,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolsSpec {
    pub volume: String,
    pub mount: String,
    pub keep_versions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SigninSpec {
    /// Where the provider's sign-in volume is mounted in the helper.
    pub mount: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub command: Vec<String>,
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

    pub fn service(&self, name: &str) -> Option<&ServiceSpec> {
        self.services.iter().find(|s| s.name == name)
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

/// The manifest embedded in this build.
pub fn embedded() -> &'static StackManifest {
    static M: OnceLock<StackManifest> = OnceLock::new();
    M.get_or_init(|| StackManifest::parse(MANIFEST_JSON).expect("embedded local-stack.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_manifest_pins_the_locked_versions() {
        let m = embedded();
        let img = |n: &str| m.service(n).unwrap().image.clone();
        assert_eq!(img("pylon"), "ghcr.io/work-fort/pylon:v0.12.0");
        assert_eq!(img("sharkfin"), "ghcr.io/work-fort/sharkfin:v0.86.0");
        assert_eq!(img("hive"), "ghcr.io/work-fort/hive:v0.41.0");
        assert_eq!(img("flow"), "ghcr.io/work-fort/flow:v0.59.0");
        assert_eq!(img("combine"), "ghcr.io/work-fort/combine:v0.22.0");
        assert_eq!(m.service("pylon").unwrap().owner, "10001:10001");
        assert_eq!(
            m.service("combine").unwrap().port("ssh").unwrap().container,
            23231
        );
        assert_eq!(
            m.adjutant.tools_updater.image,
            "ghcr.io/work-fort/adjutant-tools-updater:v0.58.0"
        );
        assert_eq!(
            m.adjutant.acp.image,
            "ghcr.io/work-fort/adjutant-acp:v0.58.0"
        );
        assert_eq!(
            m.adjutant.native.image,
            "ghcr.io/work-fort/adjutant-native:v0.58.0"
        );
        assert_eq!(m.all_images().len(), 8);
    }

    #[test]
    fn digest_pins_replace_the_tag() {
        let r = ImageRef {
            image: "ghcr.io/work-fort/pylon:v0.12.0".into(),
            digest: Some("sha256:abc".into()),
        };
        assert_eq!(r.reference(), "ghcr.io/work-fort/pylon@sha256:abc");
        let r = ImageRef {
            image: "localhost:5000/pylon".into(),
            digest: Some("sha256:abc".into()),
        };
        assert_eq!(r.reference(), "localhost:5000/pylon@sha256:abc");
        let r = ImageRef {
            image: "ghcr.io/work-fort/pylon:v0.12.0".into(),
            digest: None,
        };
        assert_eq!(r.reference(), "ghcr.io/work-fort/pylon:v0.12.0");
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
    }
}
