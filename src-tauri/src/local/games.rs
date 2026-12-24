//! Games in Local WorkFort: the port they open on, and handing their addresses
//! to a browser.
//!
//! Pylon serves games on a listener of its own, at
//! `http://<label>.localhost:<game port>`. Scope chooses the host side of that
//! port once and saves it, because a game's address, and with it what the
//! browser stores for the game, contains it. Sign-in and the API stay on
//! `127.0.0.1`. The container side is in [`super::bootstrap`].

use super::browsers;
use super::engine::{ContainerSpec, PortPublish};
use super::manifest::{ServiceSpec, StackManifest};
use super::state::LocalConfig;
use serde::Serialize;
use url::{Host, Url};

/// The first releases that open games on a single computer: Pylon with
/// browser checks a program can read, Combine with the `app-gateway` role.
pub const MIN_PYLON: semver::Version = semver::Version::new(0, 39, 0);
pub const MIN_COMBINE: semver::Version = semver::Version::new(0, 54, 0);

/// Pylon's port for games, inside its container.
pub const CONTAINER_PORT: u16 = 17000;

/// Which loopback addresses and ports of this computer are usable.
pub trait Loopback: Send + Sync {
    /// Whether this computer has `::1`. Without it no browser tries it either.
    fn has_ipv6(&self) -> bool;
    /// Whether nothing listens on `port`, on any loopback address.
    fn is_free(&self, port: u16) -> bool;
}

pub struct SystemLoopback;

impl Loopback for SystemLoopback {
    fn has_ipv6(&self) -> bool {
        std::net::TcpListener::bind(("::1", 0)).is_ok()
    }

    fn is_free(&self, port: u16) -> bool {
        super::preflight::loopback_port_free(port)
            && (!self.has_ipv6() || std::net::TcpListener::bind(("::1", port)).is_ok())
    }
}

/// How the game port is published.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GamePort {
    pub port: u16,
    pub ipv6: bool,
}

impl GamePort {
    /// Both loopback addresses: browsers try `::1` first, where another program
    /// could otherwise answer in Pylon's place.
    pub fn publish(self) -> Vec<PortPublish> {
        let mut ips = vec!["127.0.0.1"];
        if self.ipv6 {
            ips.push("::1");
        }
        ips.into_iter()
            .map(|ip| PortPublish {
                container_port: CONTAINER_PORT,
                host_ip: ip.into(),
                host_port: self.port,
            })
            .collect()
    }
}

/// The game port `spec` publishes, if any.
pub fn published_port(spec: &ContainerSpec) -> Option<u16> {
    spec.ports
        .iter()
        .find(|p| p.container_port == CONTAINER_PORT && spec.name == "workfort-pylon")
        .map(|p| p.host_port)
}

/// Whether the Pylon and Combine of `m` can open games on this computer.
pub fn supported(m: &StackManifest) -> bool {
    let at_least = |name: &str, min: &semver::Version| {
        m.service(name)
            .and_then(|s: &ServiceSpec| super::bootstrap::image_version(&s.image))
            .and_then(|t| semver::Version::parse(t.strip_prefix('v').unwrap_or(t)).ok())
            .is_some_and(|v| v >= *min)
    };
    at_least("pylon", &MIN_PYLON) && at_least("combine", &MIN_COMBINE)
}

/// A port for games: the last free one of the install's own port block that no
/// service uses. Other programs already keep clear of the block.
pub fn choose_port(m: &StackManifest, base: u16, net: &dyn Loopback) -> Result<u16, String> {
    let used: Vec<u16> = m
        .services
        .iter()
        .flat_map(|s| s.ports.iter().map(|p| p.host_offset))
        .collect();
    (0..m.port_block.size)
        .rev()
        .filter(|o| !used.contains(o))
        .filter_map(|o| base.checked_add(o))
        .filter(|p| !m.port_block.reserved.contains(p))
        .find(|p| net.is_free(*p))
        .ok_or_else(|| {
            format!(
                "Local WorkFort needs a port for games, but other programs use all of the ports \
                 it keeps for that ({}–{}). Close them, then try again.",
                base,
                base.saturating_add(m.port_block.size - 1)
            )
        })
}

pub fn port_taken(port: u16) -> String {
    format!(
        "Port {port}, which Local WorkFort uses for games, is in use by another program. \
         Close that program, then try again."
    )
}

/// The address to open, if it is one of a game or a browser check: `http`, one
/// label under `localhost`, on the game port.
pub fn checked_url(raw: &str, port: u16) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    let Some(Host::Domain(host)) = url.host() else {
        return None;
    };
    let label = host.strip_suffix(".localhost")?;
    let ok = url.scheme() == "http"
        && !label.is_empty()
        && !label.contains('.')
        && url.port() == Some(port)
        && url.username().is_empty()
        && url.password().is_none();
    ok.then_some(url)
}

/// What the shell needs to know before it offers Play (`local_games`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LocalGames {
    /// Games can open: the versions support it and the setup is complete.
    pub ready: bool,
    pub port: Option<u16>,
    /// Pylon's side of the port, which a game's route names.
    pub listen_port: u16,
    pub browsers: Vec<browsers::Browser>,
    /// The default browser, if it is one of `browsers`.
    pub default_browser: Option<String>,
}

/// The game port of an install that is ready for games.
pub fn ready_port(m: &StackManifest, cfg: Option<&LocalConfig>) -> Option<u16> {
    cfg.filter(|c| c.initialized && c.app_gateway && supported(m))
        .and_then(|c| c.game_port)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::local::manifest;

    /// A computer where only `taken` is in use.
    #[derive(Default)]
    pub struct FakeLoopback {
        pub taken: std::sync::Mutex<Vec<u16>>,
        pub no_ipv6: bool,
    }

    impl Loopback for FakeLoopback {
        fn has_ipv6(&self) -> bool {
            !self.no_ipv6
        }
        fn is_free(&self, port: u16) -> bool {
            !self.taken.lock().unwrap().contains(&port)
        }
    }

    /// This build's manifest with the given Pylon and Combine.
    pub fn manifest_with(pylon: &str, combine: &str) -> StackManifest {
        let mut m = manifest::embedded().clone();
        for s in &mut m.services {
            match s.name.as_str() {
                "pylon" => s.image = format!("ghcr.io/work-fort/pylon:{pylon}"),
                "combine" => s.image = format!("ghcr.io/work-fort/combine:{combine}"),
                _ => {}
            }
        }
        m
    }

    #[test]
    fn needs_both_versions() {
        for (pylon, combine, want) in [
            ("v0.39.0", "v0.54.0", true),
            ("v0.40.1", "v1.0.0", true),
            ("v0.38.0", "v0.54.0", false),
            ("v0.39.0", "v0.53.0", false),
            ("latest", "v0.54.0", false),
        ] {
            assert_eq!(
                supported(&manifest_with(pylon, combine)),
                want,
                "{pylon} {combine}"
            );
        }
    }

    #[test]
    fn chooses_a_spare_port_of_the_block() {
        let m = manifest_with("v0.39.0", "v0.54.0");
        let net = FakeLoopback::default();
        assert_eq!(choose_port(&m, 16180, &net), Ok(16189));
        // 16199 is the sign-in callback.
        assert_eq!(choose_port(&m, 16190, &net), Ok(16198));
        *net.taken.lock().unwrap() = vec![16189, 16188];
        assert_eq!(choose_port(&m, 16180, &net), Ok(16187));
        // Never a service's port, even if it looks free.
        *net.taken.lock().unwrap() = vec![16189, 16188, 16187, 16186];
        let err = choose_port(&m, 16180, &net).unwrap_err();
        assert!(err.contains("16180–16189"), "{err}");
    }

    #[test]
    fn sees_a_port_that_is_taken_on_either_loopback_address() {
        let v4 = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        assert!(!SystemLoopback.is_free(v4.local_addr().unwrap().port()));
        if let Ok(v6) = std::net::TcpListener::bind(("::1", 0)) {
            assert!(!SystemLoopback.is_free(v6.local_addr().unwrap().port()));
        }
    }

    #[test]
    fn opens_only_addresses_of_games() {
        let ok = "http://k7q2m9.localhost:16189/.well-known/workfort/app-launch/#ticket";
        assert_eq!(checked_url(ok, 16189).unwrap().as_str(), ok);
        for bad in [
            "https://k7q2m9.localhost:16189/",
            "http://k7q2m9.localhost:16180/",
            "http://k7q2m9.localhost/",
            "http://localhost:16189/",
            "http://a.b.localhost:16189/",
            "http://.localhost:16189/",
            "http://127.0.0.1:16189/",
            "http://[::1]:16189/",
            "http://a.localhost.evil.com:16189/",
            "http://a.localhost:16189@evil.com/",
            "http://me@a.localhost:16189/",
            "file:///etc/passwd",
            "--help",
        ] {
            assert!(checked_url(bad, 16189).is_none(), "{bad}");
        }
    }
}
