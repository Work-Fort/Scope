//! Subscription sign-in helper (`local_run_signin_helper`), built on the
//! Flow (`wi_a6ccd068`) and Adjutant Copilot (`wi_49ddd646`, #workfort#1145)
//! contracts.
//!
//! A short-lived helper container runs the vendor CLI's sign-in with the
//! provider's own volume mounted writable, so the sign-in lands where Flow's
//! workers expect it. It never sets `ADJUTANT_CLAUDE_CREDENTIALS_FILE` or
//! `ADJUTANT_GEMINI_TOKEN_FILE`: the CLIs keep their own files.

use super::bootstrap::labels;
use super::engine::{ContainerEngine, ContainerSpec, LogFollow, MountSpec};
use super::manifest::StackManifest;
use super::network::NetworkRuntime;
use super::tools::{chown_volume, harden};
use super::LABEL_SERVICE;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

pub const LABEL_SIGNIN: &str = "dev.workfort.signin";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SigninRequest {
    pub provider_id: String,
    /// `claude`, `antigravity` or `github_copilot`.
    pub kind: String,
    /// Must be `workfort-signin-<provider_id>`.
    pub volume_name: String,
}

/// One `local://signin-event`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SigninEvent {
    Started {
        provider_id: String,
    },
    /// A URL to open in the browser.
    Url {
        provider_id: String,
        url: String,
    },
    /// A device code to type in on that page.
    DeviceCode {
        provider_id: String,
        code: String,
    },
    Log {
        provider_id: String,
        line: String,
    },
    /// Flow was told; the provider is ready.
    SignedIn {
        provider_id: String,
    },
    Failed {
        provider_id: String,
        message: String,
    },
}

pub fn signin_volume(provider_id: &str) -> String {
    format!("workfort-signin-{provider_id}")
}

fn container_name(provider_id: &str) -> String {
    format!("workfort-signin-helper-{provider_id}")
}

pub fn validate(req: &SigninRequest) -> Result<(), String> {
    let id = &req.provider_id;
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("provider_id may only contain letters, digits, _ and -".into());
    }
    if !matches!(
        req.kind.as_str(),
        "claude" | "antigravity" | "github_copilot"
    ) {
        return Err(format!("unknown provider kind {}", req.kind));
    }
    if req.volume_name != signin_volume(id) {
        return Err(format!("volume_name must be {}", signin_volume(id)));
    }
    Ok(())
}

pub fn helper_spec(
    m: &StackManifest,
    req: &SigninRequest,
    net: &NetworkRuntime,
) -> Result<ContainerSpec, String> {
    validate(req)?;
    let kind = m
        .signin
        .get(&req.kind)
        .ok_or_else(|| format!("no sign-in helper for {}", req.kind))?;
    let mut spec = ContainerSpec::new(container_name(&req.provider_id), m.adjutant.acp.reference());
    spec.labels = labels(&[(LABEL_SERVICE, "signin"), (LABEL_SIGNIN, &req.provider_id)]);
    harden(&mut spec);
    let mut entry = Vec::new();
    if req.kind == "github_copilot" {
        // Without a session bus `@github/copilot` keeps its sign-in in $COPILOT_HOME.
        entry.extend(["env", "-u", "DBUS_SESSION_BUS_ADDRESS"].map(String::from));
    }
    entry.extend(kind.command.iter().cloned());
    spec.entrypoint = Some(entry);
    spec.env = kind
        .env
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    spec.mounts.push(MountSpec::volume(
        req.volume_name.clone(),
        kind.mount.clone(),
        false,
    ));
    spec.mounts.push(MountSpec::volume(
        m.tools.volume.clone(),
        m.tools.mount.clone(),
        true,
    ));
    net.apply(&mut spec);
    Ok(spec)
}

/// Picks sign-in URLs and device codes out of a log line.
pub fn parse_line(provider_id: &str, line: &str) -> Vec<SigninEvent> {
    let mut out = Vec::new();
    for word in line.split_whitespace() {
        let w = word.trim_matches(|c: char| {
            matches!(c, '"' | '\'' | '(' | ')' | '<' | '>' | ',' | '.' | ';')
        });
        if w.starts_with("https://") && url::Url::parse(w).is_ok() {
            out.push(SigninEvent::Url {
                provider_id: provider_id.into(),
                url: w.into(),
            });
        } else if is_device_code(w) {
            out.push(SigninEvent::DeviceCode {
                provider_id: provider_id.into(),
                code: w.into(),
            });
        }
    }
    out.push(SigninEvent::Log {
        provider_id: provider_id.into(),
        line: line.to_string(),
    });
    out
}

/// `ABCD-1234` style codes (GitHub and Google device flows).
fn is_device_code(w: &str) -> bool {
    let Some((a, b)) = w.split_once('-') else {
        return false;
    };
    let ok = |p: &str| {
        (4..=5).contains(&p.len())
            && p.chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    };
    ok(a) && ok(b) && w.chars().any(|c| c.is_ascii_uppercase())
}

/// Tells Flow the provider is signed in.
pub async fn notify_flow(
    client: &reqwest::Client,
    flow_base: &str,
    bearer: &str,
    provider_id: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/v1/agent-providers/{}/signed-in",
        flow_base.trim_end_matches('/'),
        provider_id
    );
    let resp = client
        .post(&url)
        .bearer_auth(bearer)
        .json(&serde_json::json!({}))
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Flow could not be reached: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("Flow answered {}", resp.status().as_u16()));
    }
    Ok(())
}

pub type EventFn = Arc<dyn Fn(SigninEvent) + Send + Sync>;

/// Runs the helper to its end, streaming events, then tells Flow.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    engine: &dyn ContainerEngine,
    follow: &dyn LogFollow,
    m: &StackManifest,
    req: &SigninRequest,
    net: &NetworkRuntime,
    client: &reqwest::Client,
    flow_base: &str,
    bearer: &str,
    emit: EventFn,
) -> Result<(), String> {
    let spec = helper_spec(m, req, net)?;
    let id = req.provider_id.clone();
    let fail = |msg: String| {
        emit(SigninEvent::Failed {
            provider_id: id.clone(),
            message: msg.clone(),
        });
        msg
    };

    let image = spec.image.clone();
    if !engine
        .image_exists(&image)
        .await
        .map_err(|e| fail(e.to_string()))?
    {
        engine
            .pull_image(&image)
            .await
            .map_err(|e| fail(e.to_string()))?;
    }
    if !engine
        .volume_exists(&req.volume_name)
        .await
        .map_err(|e| fail(e.to_string()))?
    {
        engine
            .create_volume(
                &req.volume_name,
                &labels(&[(LABEL_SERVICE, "signin"), (LABEL_SIGNIN, &id)]),
            )
            .await
            .map_err(|e| fail(e.to_string()))?;
    }
    chown_volume(
        engine,
        &format!("workfort-signin-prepare-{id}"),
        &image,
        &req.volume_name,
    )
    .await
    .map_err(fail)?;

    let _ = engine.remove_container(&spec.name).await;
    engine
        .create_container(&spec)
        .await
        .map_err(|e| fail(e.to_string()))?;
    emit(SigninEvent::Started {
        provider_id: id.clone(),
    });
    if let Err(e) = engine.start_container(&spec.name).await {
        let _ = engine.remove_container(&spec.name).await;
        return Err(fail(e.to_string()));
    }
    let sink_emit = emit.clone();
    let sink_id = id.clone();
    let lines = Arc::new(Mutex::new(0usize));
    let counter = lines.clone();
    let followed = follow
        .follow_logs(
            &spec.name,
            Box::new(move |line| {
                *counter.lock().unwrap() += 1;
                for ev in parse_line(&sink_id, &line) {
                    sink_emit(ev);
                }
            }),
        )
        .await;
    if let Err(e) = followed {
        log::warn!("sign-in helper log for {id}: {e}");
    }
    let code = engine.wait_container(&spec.name).await;
    let _ = engine.remove_container(&spec.name).await;
    match code {
        Ok(0) => {}
        Ok(c) => return Err(fail(format!("the sign-in did not finish (exit code {c})"))),
        Err(e) => return Err(fail(e.to_string())),
    }
    notify_flow(client, flow_base, bearer, &id)
        .await
        .map_err(fail)?;
    emit(SigninEvent::SignedIn { provider_id: id });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::engine::mock::MockEngine;
    use crate::local::engine::NetworkAttach;
    use crate::local::manifest;
    use axum::{extract::Path, http::HeaderMap, routing::post, Router};

    fn req(kind: &str) -> SigninRequest {
        SigninRequest {
            provider_id: "prv_1".into(),
            kind: kind.into(),
            volume_name: "workfort-signin-prv_1".into(),
        }
    }

    #[test]
    fn helper_mounts_the_right_state_dir_and_is_hardened() {
        let m = manifest::embedded();
        let net = NetworkRuntime {
            volume: Some("workfort-network".into()),
            env: vec![(
                "ADJUTANT_EXTRA_CA_FILE".into(),
                "/run/workfort/network/extra-ca.pem".into(),
            )],
        };
        for (kind, dir) in [
            ("claude", "/state/claude"),
            ("antigravity", "/state/gemini"),
            ("github_copilot", "/state/copilot"),
        ] {
            let s = helper_spec(m, &req(kind), &net).unwrap();
            assert_eq!(s.network, NetworkAttach::Default);
            assert_eq!(s.cap_drop, vec!["NET_RAW", "NET_ADMIN"]);
            assert_eq!(s.security_opt, vec!["no-new-privileges"]);
            let state = s.mounts.iter().find(|mnt| mnt.target == dir).unwrap();
            assert_eq!(state.source, "workfort-signin-prv_1");
            assert!(!state.read_only);
            assert!(s.mounts.contains(&MountSpec::volume(
                "workfort-network",
                "/run/workfort/network",
                true
            )));
            assert_eq!(
                s.env_value("ADJUTANT_EXTRA_CA_FILE"),
                Some("/run/workfort/network/extra-ca.pem")
            );
            assert_eq!(s.env_value("ADJUTANT_CLAUDE_CREDENTIALS_FILE"), None);
            assert_eq!(s.env_value("ADJUTANT_GEMINI_TOKEN_FILE"), None);
            assert_eq!(s.env_value("DBUS_SESSION_BUS_ADDRESS"), None);
        }
        let cp = helper_spec(m, &req("github_copilot"), &net).unwrap();
        assert_eq!(cp.env_value("COPILOT_HOME"), Some("/state/copilot"));
        assert_eq!(
            &cp.entrypoint.unwrap()[..3],
            &["env", "-u", "DBUS_SESSION_BUS_ADDRESS"]
        );
    }

    #[test]
    fn requests_are_validated() {
        assert!(validate(&req("claude")).is_ok());
        assert!(validate(&req("openai")).is_err());
        let mut r = req("claude");
        r.volume_name = "workfort-pylon-data".into();
        assert!(validate(&r).is_err());
        let mut r = req("claude");
        r.provider_id = "../x".into();
        assert!(validate(&r).is_err());
    }

    #[test]
    fn urls_and_device_codes_are_recognized() {
        let ev = parse_line(
            "p",
            "Open https://github.com/login/device and enter ABCD-1234.",
        );
        assert!(ev.contains(&SigninEvent::Url {
            provider_id: "p".into(),
            url: "https://github.com/login/device".into()
        }));
        assert!(ev.contains(&SigninEvent::DeviceCode {
            provider_id: "p".into(),
            code: "ABCD-1234".into()
        }));
        let ev = parse_line("p", "build 2026-1218 done");
        assert_eq!(ev.len(), 1);
    }

    #[tokio::test]
    async fn successful_helper_calls_flow_signed_in() {
        let hits: Arc<Mutex<Vec<(String, Option<String>)>>> = Arc::default();
        let h2 = hits.clone();
        let app = Router::new().route(
            "/v1/agent-providers/{id}/signed-in",
            post(move |Path(id): Path<String>, headers: HeaderMap| {
                let h2 = h2.clone();
                async move {
                    h2.lock().unwrap().push((
                        id,
                        headers
                            .get("authorization")
                            .map(|v| v.to_str().unwrap().to_string()),
                    ));
                    axum::http::StatusCode::NO_CONTENT
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let e = MockEngine::new();
        e.with(|s| {
            s.logs.insert(
                "workfort-signin-helper-prv_1".into(),
                vec!["Visit https://claude.ai/oauth/x to sign in".into()],
            );
        });
        let events: Arc<Mutex<Vec<SigninEvent>>> = Arc::default();
        let ev = events.clone();
        run(
            &e,
            &e,
            manifest::embedded(),
            &req("claude"),
            &NetworkRuntime::default(),
            &reqwest::Client::new(),
            &base,
            "jwt-9",
            Arc::new(move |x| ev.lock().unwrap().push(x)),
        )
        .await
        .unwrap();
        assert_eq!(
            hits.lock().unwrap().as_slice(),
            &[("prv_1".to_string(), Some("Bearer jwt-9".to_string()))]
        );
        let events = events.lock().unwrap();
        assert!(events.iter().any(
            |x| matches!(x, SigninEvent::Url { url, .. } if url == "https://claude.ai/oauth/x")
        ));
        assert_eq!(
            events.last().unwrap(),
            &SigninEvent::SignedIn {
                provider_id: "prv_1".into()
            }
        );
        e.with(|s| {
            assert!(!s.containers.contains_key("workfort-signin-helper-prv_1"));
            assert!(s.volumes.contains_key("workfort-signin-prv_1"));
        });
    }

    #[tokio::test]
    async fn failed_helper_does_not_call_flow() {
        let e = MockEngine::new();
        e.with(|s| {
            s.exit_codes
                .insert("workfort-signin-helper-prv_1".into(), 1);
        });
        let events: Arc<Mutex<Vec<SigninEvent>>> = Arc::default();
        let ev = events.clone();
        let err = run(
            &e,
            &e,
            manifest::embedded(),
            &req("antigravity"),
            &NetworkRuntime::default(),
            &reqwest::Client::new(),
            "http://127.0.0.1:9",
            "jwt",
            Arc::new(move |x| ev.lock().unwrap().push(x)),
        )
        .await
        .unwrap_err();
        assert!(err.contains("exit code 1"));
        assert!(matches!(
            events.lock().unwrap().last().unwrap(),
            SigninEvent::Failed { .. }
        ));
    }
}
