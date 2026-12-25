pub mod notifications;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::Client;
use tokio::sync::RwLock;

use crate::domain::{Fort, TrackedService};
use crate::infra::wire::{self, commonv1};

enum PylonFetch {
    Services(Vec<TrackedService>),
    AuthRequired(String),
    Expired,
    Error,
}

/// How long a caller's hosted services are served without asking Pylon again.
const HOSTED_TTL: Duration = Duration::from_secs(10);
/// How long they are still used while Pylon does not answer.
const HOSTED_MAX_AGE: Duration = Duration::from_secs(60);

/// Hosted services per fort and caller token, with when Pylon listed them.
type HostedCache = HashMap<(String, String), (Instant, Vec<TrackedService>)>;

pub struct ServiceDiscovery {
    client: Client,
    /// The fort-wide services, the same for every caller.
    services: Arc<RwLock<Vec<TrackedService>>>,
    hosted: RwLock<HostedCache>,
    /// Failed Pylon catalog refreshes (network, status or decode errors).
    errors: AtomicU64,
}

impl Default for ServiceDiscovery {
    fn default() -> Self {
        Self::new()
    }
}

impl ServiceDiscovery {
    pub fn new() -> Self {
        let client = crate::infra::tls::build_reqwest_client(Duration::from_secs(5), &[])
            .unwrap_or_else(|e| {
                log::warn!("falling back to default discovery client: {e}");
                Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(5))
                    .build()
                    .expect("failed to build discovery client")
            });
        Self {
            client,
            services: Arc::new(RwLock::new(Vec::new())),
            hosted: RwLock::default(),
            errors: AtomicU64::new(0),
        }
    }

    /// Total failed Pylon discovery refreshes since start.
    pub fn errors_total(&self) -> u64 {
        self.errors.load(Ordering::Relaxed)
    }

    /// Probe all service URLs in a fort, parse /ui/health manifests.
    pub async fn probe_all(&self, fort: &Fort) {
        if !fort.local && fort.pylon.is_some() {
            return;
        }

        let mut discovered = Vec::new();
        for svc_config in &fort.services {
            if let Some(tracked) = self.probe_one(&svc_config.url).await {
                discovered.push(tracked);
            }
        }
        *self.services.write().await = discovered;
    }

    /// Fetch service list from a Pylon server. Used for non-local forts.
    /// Keeps only the fort-wide services: the hosted ones Pylon adds are for
    /// this token's user alone (see [`Self::hosted_services`]).
    /// Returns Some(passport_url) if authentication is required.
    /// Returns Some("__expired__") if the token is invalid (401).
    /// Returns None on success (services updated) or on network error.
    pub async fn fetch_from_pylon(&self, fort: &Fort, token: Option<&str>) -> Option<String> {
        match self.request_pylon_services(fort, token).await {
            PylonFetch::AuthRequired(url) => Some(url),
            PylonFetch::Expired => Some("__expired__".into()),
            PylonFetch::Services(mut services) => {
                services.retain(|s| s.project_id.is_none());
                *self.services.write().await = services;
                None
            }
            PylonFetch::Error => None,
        }
    }

    /// Probe local `fort.services` AND merge Pylon's service catalog for forts
    /// that set both `local: true` and `pylon: Some(...)`.
    pub async fn probe_and_merge_pylon(&self, fort: &Fort, token: Option<&str>) -> Option<String> {
        let mut merged = Vec::new();
        for svc_config in &fort.services {
            if let Some(tracked) = self.probe_one(&svc_config.url).await {
                merged.push(tracked);
            }
        }

        let auth_notice = match self.request_pylon_services(fort, token).await {
            PylonFetch::AuthRequired(url) => Some(url),
            PylonFetch::Expired => Some("__expired__".into()),
            PylonFetch::Services(pylon_svcs) => {
                for svc in pylon_svcs.into_iter().filter(|s| s.project_id.is_none()) {
                    if !merged.iter().any(|existing| existing.name == svc.name) {
                        merged.push(svc);
                    }
                }
                None
            }
            PylonFetch::Error => None,
        };

        *self.services.write().await = merged;
        auth_notice
    }

    /// The hosted services Pylon lists for the caller `token` belongs to.
    /// Pylon decides which ones that is; they are never shared with another
    /// caller. Empty without a token or for a fort without Pylon.
    pub async fn hosted_services(&self, fort: &Fort, token: Option<&str>) -> Vec<TrackedService> {
        let (Some(token), Some(_)) = (token, fort.pylon.as_deref()) else {
            return Vec::new();
        };
        let key = (fort.name.clone(), token.to_string());
        let known = self.hosted.read().await.get(&key).cloned();
        if let Some((at, services)) = &known {
            if at.elapsed() < HOSTED_TTL {
                return services.clone();
            }
        }
        match self.request_pylon_services(fort, Some(token)).await {
            PylonFetch::Services(mut services) => {
                services.retain(|s| s.project_id.is_some());
                let mut hosted = self.hosted.write().await;
                hosted.retain(|_, (at, _)| at.elapsed() < HOSTED_MAX_AGE);
                hosted.insert(key, (Instant::now(), services.clone()));
                services
            }
            PylonFetch::Error => known
                .filter(|(at, _)| at.elapsed() < HOSTED_MAX_AGE)
                .map(|(_, services)| services)
                .unwrap_or_default(),
            PylonFetch::AuthRequired(_) | PylonFetch::Expired => {
                self.hosted.write().await.remove(&key);
                Vec::new()
            }
        }
    }

    async fn request_pylon_services(&self, fort: &Fort, token: Option<&str>) -> PylonFetch {
        let result = self.request_pylon_services_inner(fort, token).await;
        if matches!(result, PylonFetch::Error) && fort.pylon.is_some() {
            self.errors.fetch_add(1, Ordering::Relaxed);
        }
        result
    }

    async fn request_pylon_services_inner(&self, fort: &Fort, token: Option<&str>) -> PylonFetch {
        let Some(pylon_url) = fort.pylon.as_deref() else {
            return PylonFetch::Error;
        };
        let base = pylon_url.trim_end_matches('/');
        let url = format!("{base}/api/services");

        let mut req = self.client.get(&url);
        if let Some(tok) = token {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                log::warn!("pylon fetch failed for {}: {e}", fort.name);
                return PylonFetch::Error;
            }
        };

        let status = resp.status();
        if status.as_u16() == 401 {
            log::info!("pylon token expired for {}", fort.name);
            return PylonFetch::Expired;
        }

        let body: serde_json::Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => {
                log::warn!("pylon response parse failed for {}: {e}", fort.name);
                return PylonFetch::Error;
            }
        };

        if let Some(passport_url) = body.get("passport_url").and_then(|v| v.as_str()) {
            return PylonFetch::AuthRequired(passport_url.to_string());
        }

        if !status.is_success() {
            log::warn!("pylon services for {} returned {status}", fort.name);
            return PylonFetch::Error;
        }

        // workfort.pylon.v1.ServiceList; ProtoJSON omits an empty `services`.
        match wire::decode_service_list(body) {
            Ok(services) => PylonFetch::Services(services),
            Err(e) => {
                log::warn!("pylon services decode failed for {}: {e}", fort.name);
                PylonFetch::Error
            }
        }
    }

    /// Probe a single service URL. Returns None if unreachable or unparseable.
    async fn probe_one(&self, service_url: &str) -> Option<TrackedService> {
        let base = service_url.trim_end_matches('/');
        let url = format!("{}/ui/health", base);
        let resp = self.client.get(&url).send().await.ok()?;

        let status = resp.status();
        let body = resp.text().await.ok()?;
        let manifest: commonv1::ServiceManifest = match wire::decode_str(&body) {
            Ok(m) => m,
            Err(e) => {
                log::debug!("unparseable /ui/health from {base}: {e}");
                return None;
            }
        };

        Some(wire::tracked_from_manifest(
            manifest,
            base,
            status.as_u16() == 200,
        ))
    }

    /// Start background polling. Returns a JoinHandle that can be aborted to stop.
    pub fn start_polling(
        self: &Arc<Self>,
        fort: Fort,
        interval: Duration,
    ) -> tokio::task::JoinHandle<()> {
        let discovery = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                discovery.probe_all(&fort).await;
                tokio::time::sleep(interval).await;
            }
        })
    }

    /// Replace the tracked services (static setups and tests).
    pub async fn set_services(&self, services: Vec<TrackedService>) {
        *self.services.write().await = services;
    }

    /// Get a snapshot of currently tracked services.
    pub async fn services(&self) -> Vec<TrackedService> {
        self.services.read().await.clone()
    }

    /// Check if services have changed since the given snapshot.
    pub async fn has_changed_since(&self, prev: &[TrackedService]) -> bool {
        let current = self.services.read().await;
        if current.len() != prev.len() {
            return true;
        }
        for (a, b) in current.iter().zip(prev.iter()) {
            if a.name != b.name
                || a.connected != b.connected
                || a.ui != b.ui
                || a.base_url != b.base_url
                || a.setup_mode != b.setup_mode
                || a.admin_only != b.admin_only
                || a.version != b.version
                || a.ui_hash != b.ui_hash
                || a.commands_path != b.commands_path
                || a.from_pylon != b.from_pylon
            {
                return true;
            }
        }
        false
    }

    /// Get services that have notification_path set.
    /// Returns (service_name, base_url, notification_path) tuples.
    pub async fn notification_services(&self) -> Vec<(String, String, String)> {
        self.services
            .read()
            .await
            .iter()
            .filter_map(|s| {
                s.notification_path
                    .as_ref()
                    .map(|path| (s.name.clone(), s.base_url.clone(), path.clone()))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::ServiceConfig;
    use axum::response::IntoResponse;
    use axum::{routing::get, Json, Router};

    #[tokio::test]
    async fn discovery_probes_health() {
        let manifest = serde_json::json!({
            "name": "sharkfin",
            "label": "Sharkfin Chat",
            "route": "/chat",
            "setup_mode": false,
            "admin_only": false,
            "ws_paths": ["/ws"],
            "notification_path": "/notifications/subscribe",
            "version": "v0.40.0",
            "ui_hash": "6a67c23a63640655",
            "commands_path": "/v1/commands"
        });

        let app = Router::new().route(
            "/ui/health",
            get(move || {
                let m = manifest.clone();
                async move { Json(m) }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fort = Fort {
            name: "test".into(),
            local: true,
            pylon: None,
            services: vec![ServiceConfig {
                url: format!("http://{}", addr),
            }],
        };

        let discovery = ServiceDiscovery::new();
        discovery.probe_all(&fort).await;

        let services = discovery.services().await;
        assert_eq!(services.len(), 1);

        let svc = &services[0];
        assert_eq!(svc.name, "sharkfin");
        assert_eq!(svc.label, "Sharkfin Chat");
        assert_eq!(svc.route, "/chat");
        assert!(svc.ui);
        assert!(svc.connected);
        assert!(!svc.setup_mode);
        assert!(!svc.admin_only);
        assert_eq!(svc.ws_paths, vec!["/ws"]);
        assert_eq!(
            svc.notification_path.as_deref(),
            Some("/notifications/subscribe")
        );
        assert_eq!(svc.version.as_deref(), Some("v0.40.0"));
        assert_eq!(svc.ui_hash.as_deref(), Some("6a67c23a63640655"));
        assert_eq!(svc.commands_path.as_deref(), Some("/v1/commands"));
        assert_eq!(svc.base_url, format!("http://{}", addr));
    }

    #[tokio::test]
    async fn discovery_skips_unreachable() {
        let fort = Fort {
            name: "test".into(),
            local: true,
            pylon: None,
            services: vec![ServiceConfig {
                url: "http://127.0.0.1:1".into(), // nothing listening
            }],
        };

        let discovery = ServiceDiscovery::new();
        discovery.probe_all(&fort).await;
        assert!(discovery.services().await.is_empty());
    }

    #[tokio::test]
    async fn counts_failed_pylon_refreshes_only() {
        use axum::http::StatusCode;
        let app = Router::new()
            .route(
                "/broken/api/services",
                get(|| async {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({})),
                    )
                }),
            )
            .route(
                "/expired/api/services",
                get(|| async { StatusCode::UNAUTHORIZED }),
            )
            .route(
                "/ok/api/services",
                get(|| async { Json(serde_json::json!({})) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let fort = |path: &str| Fort {
            name: "test".into(),
            local: false,
            pylon: Some(format!("http://{addr}/{path}")),
            services: vec![],
        };

        let discovery = ServiceDiscovery::new();
        assert_eq!(discovery.errors_total(), 0);
        discovery.fetch_from_pylon(&fort("ok"), None).await;
        discovery.fetch_from_pylon(&fort("expired"), None).await;
        assert_eq!(discovery.errors_total(), 0);
        discovery.fetch_from_pylon(&fort("broken"), None).await;
        discovery.probe_and_merge_pylon(&fort("broken"), None).await;
        assert_eq!(discovery.errors_total(), 2);
        // A fort without a Pylon URL is not a refresh failure.
        let mut no_pylon = fort("ok");
        no_pylon.pylon = None;
        discovery.fetch_from_pylon(&no_pylon, None).await;
        assert_eq!(discovery.errors_total(), 2);
    }

    #[tokio::test]
    async fn notification_services_filters() {
        let discovery = ServiceDiscovery::new();
        {
            let mut svcs = discovery.services.write().await;
            svcs.push(TrackedService {
                name: "chat".into(),
                label: "Chat".into(),
                route: "/chat".into(),
                base_url: "http://localhost:3000".into(),
                ui: true,
                connected: true,
                setup_mode: false,
                admin_only: false,
                display: "nav".into(),
                ws_paths: vec![],
                notification_path: Some("/notifications/subscribe".into()),
                version: None,
                ui_hash: None,
                commands_path: None,
                notification_sounds: Default::default(),
                capabilities: vec![],
                capability_base_paths: Default::default(),
                project_id: None,
                route_id: None,
                from_pylon: false,
            });
            svcs.push(TrackedService {
                name: "wiki".into(),
                label: "Wiki".into(),
                route: "/wiki".into(),
                base_url: "http://localhost:3001".into(),
                ui: true,
                connected: true,
                setup_mode: false,
                admin_only: false,
                display: "nav".into(),
                ws_paths: vec![],
                notification_path: None,
                version: None,
                ui_hash: None,
                commands_path: None,
                notification_sounds: Default::default(),
                capabilities: vec![],
                capability_base_paths: Default::default(),
                project_id: None,
                route_id: None,
                from_pylon: false,
            });
        }

        let notif_services = discovery.notification_services().await;
        assert_eq!(notif_services.len(), 1);
        assert_eq!(notif_services[0].0, "chat");
        assert_eq!(notif_services[0].1, "http://localhost:3000");
        assert_eq!(notif_services[0].2, "/notifications/subscribe");
    }

    #[tokio::test]
    async fn discovery_267_sets_ui_false() {
        let manifest = serde_json::json!({
            "name": "nexus",
            "label": "VMs",
            "route": "/vms",
        });

        let app = Router::new().route(
            "/ui/health",
            get(move || {
                let m = manifest.clone();
                async move { (axum::http::StatusCode::from_u16(267).unwrap(), Json(m)) }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fort = Fort {
            name: "test".into(),
            local: true,
            pylon: None,
            services: vec![ServiceConfig {
                url: format!("http://{}", addr),
            }],
        };

        let discovery = ServiceDiscovery::new();
        discovery.probe_all(&fort).await;

        let services = discovery.services().await;
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].name, "nexus");
        assert!(services[0].connected);
        assert!(!services[0].ui); // 267 means no UI
    }

    #[tokio::test]
    async fn discovery_fetches_from_pylon() {
        let app = Router::new().route(
            "/api/services",
            get(|headers: axum::http::HeaderMap| async move {
                let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
                match auth {
                    Some(h) if h.starts_with("Bearer ") => Json(serde_json::json!({
                        "services": [{
                            "name": "sharkfin",
                            "label": "Chat",
                            "route": "/chat",
                            "base_url": "http://10.0.0.1:16000",
                            "ui": true,
                            "connected": true,
                            "display": "nav",
                            "ws_paths": ["/ws"],
                        }]
                    }))
                    .into_response(),
                    _ => Json(serde_json::json!({
                        "passport_url": "https://passport.example.com"
                    }))
                    .into_response(),
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fort = Fort {
            name: "acme".into(),
            local: false,
            pylon: Some(format!("http://{}", addr)),
            services: vec![],
        };

        let discovery = ServiceDiscovery::new();
        let result = discovery.fetch_from_pylon(&fort, Some("test-jwt")).await;

        // No passport_url returned when token is valid
        assert!(result.is_none());

        let services = discovery.services().await;
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].name, "sharkfin");
        assert_eq!(services[0].base_url, "http://10.0.0.1:16000");
        assert!(services[0].ui);
    }

    #[tokio::test]
    async fn hosted_services_stay_with_their_caller() {
        use axum::http::StatusCode;
        use std::sync::atomic::AtomicUsize;
        // Like Pylon: the fort-wide service for everyone, plus the hosted
        // service of the caller's own project.
        let calls = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&calls);
        let app = Router::new().route(
            "/api/services",
            get(move |headers: axum::http::HeaderMap| async move {
                count.fetch_add(1, Ordering::SeqCst);
                let user = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .unwrap_or_default()
                    .to_string();
                if user == "expired" {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                Json(serde_json::json!({ "services": [
                    { "name": "flow", "label": "Flow", "route": "/flow", "ui": true },
                    { "name": format!("rt_{user}"), "label": "Admin", "route": format!("/rt_{user}"),
                      "ui": true, "project_id": format!("prj_{user}") },
                ]}))
                .into_response()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut fort = Fort {
            name: "acme".into(),
            local: false,
            pylon: Some(format!("http://{addr}")),
            services: vec![],
        };
        let names =
            |list: Vec<TrackedService>| list.into_iter().map(|s| s.name).collect::<Vec<_>>();

        let discovery = ServiceDiscovery::new();
        // The shared list never holds what one user's token could see.
        discovery.fetch_from_pylon(&fort, Some("alice")).await;
        assert_eq!(names(discovery.services().await), ["flow"]);
        discovery.probe_and_merge_pylon(&fort, Some("alice")).await;
        assert_eq!(names(discovery.services().await), ["flow"]);

        let alice = discovery.hosted_services(&fort, Some("alice")).await;
        assert_eq!(alice[0].project_id.as_deref(), Some("prj_alice"));
        assert_eq!(names(alice), ["rt_alice"]);
        assert_eq!(
            names(discovery.hosted_services(&fort, Some("bob")).await),
            ["rt_bob"]
        );
        // Asked again at once: answered without Pylon, still per caller.
        let before = calls.load(Ordering::SeqCst);
        assert_eq!(
            names(discovery.hosted_services(&fort, Some("alice")).await),
            ["rt_alice"]
        );
        assert_eq!(calls.load(Ordering::SeqCst), before);

        assert!(discovery.hosted_services(&fort, None).await.is_empty());
        assert!(discovery
            .hosted_services(&fort, Some("expired"))
            .await
            .is_empty());
        fort.pylon = None;
        assert!(discovery
            .hosted_services(&fort, Some("alice"))
            .await
            .is_empty());
    }

    #[tokio::test]
    async fn has_changed_since_detects_differences() {
        let discovery = ServiceDiscovery::new();

        let svc = TrackedService {
            name: "chat".into(),
            label: "Chat".into(),
            route: "/chat".into(),
            base_url: "http://localhost:3000".into(),
            ui: true,
            connected: true,
            setup_mode: false,
            admin_only: false,
            display: "nav".into(),
            ws_paths: vec![],
            notification_path: None,
            version: None,
            ui_hash: None,
            commands_path: None,
            notification_sounds: Default::default(),
            capabilities: vec![],
            capability_base_paths: Default::default(),
            project_id: None,
            route_id: None,
            from_pylon: false,
        };

        // Set initial state
        {
            let mut svcs = discovery.services.write().await;
            svcs.push(svc.clone());
        }

        let snapshot = discovery.services().await;

        // Same state — no change
        assert!(!discovery.has_changed_since(&snapshot).await);

        // Change ui_hash status
        {
            let mut svcs = discovery.services.write().await;
            svcs[0].ui_hash = Some("abc123".into());
        }
        assert!(discovery.has_changed_since(&snapshot).await);

        // Change commands_path
        {
            let mut svcs = discovery.services.write().await;
            svcs[0].ui_hash = None;
            svcs[0].commands_path = Some("/v1/commands".into());
        }
        assert!(discovery.has_changed_since(&snapshot).await);

        // Change connected status
        {
            let mut svcs = discovery.services.write().await;
            svcs[0].commands_path = None;
            svcs[0].connected = false;
        }
        assert!(discovery.has_changed_since(&snapshot).await);

        // Different length
        {
            let mut svcs = discovery.services.write().await;
            svcs[0].connected = true; // restore
            svcs.push(TrackedService {
                name: "wiki".into(),
                label: "Wiki".into(),
                route: "/wiki".into(),
                base_url: "http://localhost:4000".into(),
                ui: true,
                connected: true,
                setup_mode: false,
                admin_only: false,
                display: "nav".into(),
                ws_paths: vec![],
                notification_path: None,
                version: None,
                ui_hash: None,
                commands_path: None,
                notification_sounds: Default::default(),
                capabilities: vec![],
                capability_base_paths: Default::default(),
                project_id: None,
                route_id: None,
                from_pylon: false,
            });
        }
        assert!(discovery.has_changed_since(&snapshot).await);
    }

    #[tokio::test]
    async fn discovery_pylon_returns_passport_url_when_no_token() {
        let app = Router::new().route(
            "/api/services",
            get(|| async {
                Json(serde_json::json!({
                    "passport_url": "https://passport.example.com"
                }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fort = Fort {
            name: "acme".into(),
            local: false,
            pylon: Some(format!("http://{}", addr)),
            services: vec![],
        };

        let discovery = ServiceDiscovery::new();
        let result = discovery.fetch_from_pylon(&fort, None).await;

        assert_eq!(result.as_deref(), Some("https://passport.example.com"));
        assert!(discovery.services().await.is_empty());
    }

    #[tokio::test]
    async fn discovery_local_merges_pylon_without_clobbering_direct_services() {
        let local_app = Router::new().route(
            "/ui/health",
            get(|| async {
                Json(serde_json::json!({
                    "name": "passport",
                    "label": "Passport",
                    "route": "/auth"
                }))
            }),
        );
        let pylon_app = Router::new().route(
            "/api/services",
            get(|| async {
                Json(serde_json::json!({
                    "services": [
                        {
                            "name": "sharkfin",
                            "label": "Sharkfin Chat",
                            "route": "/chat",
                            "base_url": "http://localhost:16000",
                            "ui": true,
                            "connected": true
                        }
                    ]
                }))
            }),
        );

        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a1 = l1.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(l1, local_app).await.unwrap();
        });

        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a2 = l2.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(l2, pylon_app).await.unwrap();
        });

        let fort = Fort {
            name: "hybrid".into(),
            local: true,
            pylon: Some(format!("http://{}", a2)),
            services: vec![crate::domain::ServiceConfig {
                url: format!("http://{}", a1),
            }],
        };

        let discovery = ServiceDiscovery::new();
        let res = discovery.probe_and_merge_pylon(&fort, None).await;
        assert!(res.is_none());

        let svcs = discovery.services().await;
        assert_eq!(svcs.len(), 2);
        assert!(svcs.iter().any(|s| s.name == "passport"));
        assert!(svcs.iter().any(|s| s.name == "sharkfin"));
    }
}
