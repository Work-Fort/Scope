//! Persistent agents after an update of Local WorkFort.
//!
//! Flow creates an agent's container from the image it is set to use, and
//! replaces an outdated container only when it is stopped. So an agent that
//! runs during an update would stay on the old image. After the update this
//! stops each such agent through Flow and has Hive wake it again. Flow keeps
//! the agent's volumes, so its workspace and history stay.
//!
//! The rules are those of Hive's own restart: a held agent is never stopped, a
//! sleeping one stays asleep, and after a stop only the start is repeated.

use super::engine::{ContainerEngine, ContainerSummary};
use super::manifest::StackManifest;
use super::updates::RUNTIME_IDS;
use async_trait::async_trait;
use futures_util::future::BoxFuture;
use reqwest::Method;
use scope_core::infra::wire::{self, flowv1, hivev1};
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Duration;

/// Flow labels every persistent agent's container with the agent's Hive ID.
pub const AGENT_LABEL: &str = "dev.workfort.agent";

const START_ATTEMPTS: u32 = 3;
const START_RETRY: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Flow gives a runner time to finish before it is killed.
const STOP_TIMEOUT: Duration = Duration::from_secs(150);
/// Hive gives Flow 60 seconds to create the container.
const WAKE_TIMEOUT: Duration = Duration::from_secs(75);
const MAX_DETAIL: usize = 300;

/// What a restart needs from Flow and Hive.
#[async_trait]
pub trait AgentControl: Send + Sync {
    /// Whether the agent has an open hold.
    async fn held(&self, agent: &str) -> Result<bool, String>;
    /// Stops the agent. The answer says whether it ran; `None` if Flow didn't say.
    async fn stop(&self, agent: &str) -> Result<Option<bool>, String>;
    /// Starts the agent, in a new container if its old one is outdated.
    async fn start(&self, agent: &str) -> Result<(), String>;
}

/// What became of an agent on an outdated image.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Restart {
    Restarted,
    /// It went to sleep meanwhile. Its next wake brings the new image.
    Asleep,
    /// Not restarted, or not known to run again: a message for the user.
    Warning(String),
}

/// The IDs of the running agents whose container isn't on an image of `m`.
pub async fn outdated(
    engine: &dyn ContainerEngine,
    m: &StackManifest,
    containers: &BTreeMap<String, ContainerSummary>,
) -> Result<Vec<String>, String> {
    let mut references = Vec::new();
    let mut ids = Vec::new();
    for r in RUNTIME_IDS.iter().filter_map(|id| m.component_image(id)) {
        let reference = r.reference();
        ids.extend(
            engine
                .image_id(&reference)
                .await
                .map_err(|e| e.to_string())?,
        );
        references.push(reference);
    }
    Ok(containers
        .values()
        .filter(|c| c.state == "running")
        .filter(|c| match &c.image_id {
            Some(id) => !ids.contains(id),
            None => !references.contains(&c.image),
        })
        .filter_map(|c| c.labels.get(AGENT_LABEL).cloned())
        .collect())
}

/// Restarts one running agent, so that it gets a container of the new image.
pub async fn restart(control: &dyn AgentControl, agent: &str) -> Restart {
    restart_with(control, agent, START_RETRY).await
}

async fn restart_with(control: &dyn AgentControl, agent: &str, retry: Duration) -> Restart {
    let old = format!("The agent {agent} still runs the previous version");
    match control.held(agent).await {
        Ok(false) => {}
        Ok(true) => {
            return Restart::Warning(format!(
                "{old}, because it is on hold. Restart it after the hold is released"
            ))
        }
        Err(e) => return Restart::Warning(format!("{old}: {e}")),
    }
    match control.stop(agent).await {
        Ok(Some(true)) => {}
        Ok(Some(false)) => return Restart::Asleep,
        Ok(None) => {
            return Restart::Warning(format!(
                "The agent {agent} was stopped, but Flow didn't say whether it was running. Wake it if you need it"
            ))
        }
        Err(e) => {
            return Restart::Warning(format!(
                "The agent {agent} could not be restarted; check whether it runs: {e}"
            ))
        }
    }
    // Never stopped again: a second stop would say that it didn't run.
    let mut attempt = 1;
    loop {
        match control.start(agent).await {
            Ok(()) => return Restart::Restarted,
            Err(e) if attempt == START_ATTEMPTS => {
                return Restart::Warning(format!(
                    "The agent {agent} is stopped and could not be started again: {e}"
                ))
            }
            Err(e) => log::warn!("start of agent {agent}, attempt {attempt}: {e}"),
        }
        attempt += 1;
        tokio::time::sleep(retry).await;
    }
}

/// Gives a fresh token of the Local WorkFort's user.
pub type Bearer<'a> = Box<dyn Fn() -> BoxFuture<'a, Result<String, String>> + Send + Sync + 'a>;

/// [`AgentControl`] through the APIs of the local Flow and Hive.
pub struct Services<'a> {
    pub client: &'a reqwest::Client,
    pub flow_url: String,
    pub hive_url: String,
    pub bearer: Bearer<'a>,
}

impl Services<'_> {
    /// Sends a request and returns the JSON answer, or an error that says why not.
    async fn call(
        &self,
        method: Method,
        base: &str,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let token = (self.bearer)().await?;
        let mut req = self
            .client
            .request(method, format!("{}{path}", base.trim_end_matches('/')))
            .bearer_auth(token)
            .timeout(timeout);
        if let Some(b) = &body {
            req = req.json(b);
        }
        let failed = |e: reqwest::Error| e.without_url().to_string();
        let res = req.send().await.map_err(failed)?;
        let status = res.status();
        let bytes = res.bytes().await.map_err(failed)?;
        let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        if status.is_success() {
            return Ok(answer);
        }
        let detail: String = ["error", "detail"]
            .iter()
            .find_map(|k| answer[*k].as_str())
            .unwrap_or("no reason given")
            .chars()
            .take(MAX_DETAIL)
            .collect();
        Err(format!("{detail} (HTTP {})", status.as_u16()))
    }
}

/// The ID comes from a container's label and goes into a URL.
fn checked(agent: &str) -> Result<&str, String> {
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    if !agent.is_empty() && !agent.starts_with('.') && agent.bytes().all(ok) {
        Ok(agent)
    } else {
        Err(format!("{agent:?} is not an agent ID"))
    }
}

fn message<T: serde::Serialize>(m: &T) -> Result<Option<Value>, String> {
    wire::to_wire_value(m).map(Some).map_err(|e| e.to_string())
}

#[async_trait]
impl AgentControl for Services<'_> {
    async fn held(&self, agent: &str) -> Result<bool, String> {
        let path = format!("/v1/holds?target=agent:{}&active=true", checked(agent)?);
        let what = "Flow could not say whether it is on hold";
        let answer = self
            .call(Method::GET, &self.flow_url, &path, None, REQUEST_TIMEOUT)
            .await
            .map_err(|e| format!("{what}: {e}"))?;
        wire::decode::<flowv1::ActiveHoldResponse>(answer)
            .map_err(|e| format!("{what}: {e}"))?
            .active
            .ok_or_else(|| what.into())
    }

    async fn stop(&self, agent: &str) -> Result<Option<bool>, String> {
        let path = format!("/v1/runtime/agents/{}/stop", checked(agent)?);
        let body = message(&flowv1::StopRuntimeAgentRequest {
            agent_id: agent.into(),
        })?;
        let answer = self
            .call(Method::POST, &self.flow_url, &path, body, STOP_TIMEOUT)
            .await
            .map_err(|e| format!("Flow did not stop it: {e}"))?;
        let stopped: flowv1::RuntimeAgentResponse =
            wire::decode(answer).map_err(|e| e.to_string())?;
        Ok(stopped.was_running)
    }

    async fn start(&self, agent: &str) -> Result<(), String> {
        let path = format!("/v1/agents/{}/wake", checked(agent)?);
        let body = message(&hivev1::WakeAgentRequest {
            reason: "Local WorkFort was updated".into(),
            ..Default::default()
        })?;
        let answer = self
            .call(Method::POST, &self.hive_url, &path, body, WAKE_TIMEOUT)
            .await?;
        let wake: hivev1::WakeAgentResponse = wire::decode(answer).map_err(|e| e.to_string())?;
        match wake.status.as_str() {
            "waking" | "already_running" => Ok(()),
            other => Err(format!("Hive answered {other:?}")),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// Answers as told and records the calls.
    #[derive(Default)]
    pub(crate) struct FakeControl {
        pub held: bool,
        pub was_running: Option<bool>,
        /// Errors of the first starts.
        pub start_errors: Mutex<VecDeque<String>>,
        pub calls: Mutex<Vec<String>>,
    }

    impl FakeControl {
        pub fn running() -> Self {
            Self {
                was_running: Some(true),
                ..Default::default()
            }
        }

        pub fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl AgentControl for FakeControl {
        async fn held(&self, agent: &str) -> Result<bool, String> {
            self.calls.lock().unwrap().push(format!("held {agent}"));
            Ok(self.held)
        }
        async fn stop(&self, agent: &str) -> Result<Option<bool>, String> {
            self.calls.lock().unwrap().push(format!("stop {agent}"));
            Ok(self.was_running)
        }
        async fn start(&self, agent: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("start {agent}"));
            match self.start_errors.lock().unwrap().pop_front() {
                Some(e) => Err(e),
                None => Ok(()),
            }
        }
    }

    async fn run(c: &FakeControl) -> Restart {
        restart_with(c, "a", Duration::ZERO).await
    }

    #[tokio::test]
    async fn a_running_agent_is_stopped_once_and_started_again() {
        let c = FakeControl::running();
        assert_eq!(run(&c).await, Restart::Restarted);
        assert_eq!(c.calls(), ["held a", "stop a", "start a"]);

        // Only the start is repeated.
        let c = FakeControl::running();
        c.start_errors.lock().unwrap().push_back("busy".into());
        assert_eq!(run(&c).await, Restart::Restarted);
        assert_eq!(c.calls(), ["held a", "stop a", "start a", "start a"]);
    }

    #[tokio::test]
    async fn an_agent_that_stays_down_is_reported() {
        let c = FakeControl::running();
        *c.start_errors.lock().unwrap() = vec!["no provider".to_string(); 3].into();
        let Restart::Warning(w) = run(&c).await else {
            panic!("no warning")
        };
        assert!(w.contains("is stopped") && w.contains("no provider"), "{w}");
        assert_eq!(c.calls().iter().filter(|c| *c == "stop a").count(), 1);
        assert_eq!(c.calls().iter().filter(|c| *c == "start a").count(), 3);
    }

    #[tokio::test]
    async fn held_sleeping_and_unconfirmed_agents_are_not_started() {
        let c = FakeControl {
            held: true,
            ..FakeControl::running()
        };
        assert!(matches!(run(&c).await, Restart::Warning(w) if w.contains("on hold")));
        assert_eq!(c.calls(), ["held a"]);

        let c = FakeControl {
            was_running: Some(false),
            ..Default::default()
        };
        assert_eq!(run(&c).await, Restart::Asleep);
        assert_eq!(c.calls(), ["held a", "stop a"]);

        let c = FakeControl::default();
        assert!(matches!(run(&c).await, Restart::Warning(w) if w.contains("didn't say")));
        assert_eq!(c.calls(), ["held a", "stop a"]);
    }

    #[tokio::test]
    async fn the_services_are_called_as_the_user() {
        use axum::{extract::Request, response::IntoResponse, Json, Router};
        use serde_json::json;
        use std::sync::Arc;

        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = Router::new().fallback(move |req: Request| {
            let log = log.clone();
            async move {
                assert_eq!(req.headers()["authorization"], "Bearer tok");
                let call = format!("{} {}", req.method(), req.uri());
                log.lock().unwrap().push(call.clone());
                if call.starts_with("GET /v1/holds") {
                    Json(json!({"active": false})).into_response()
                } else if call.ends_with("/stop") {
                    Json(json!({"status": "stopped", "agent_id": "a-1", "was_running": true}))
                        .into_response()
                } else if call.contains("/a-1/") {
                    (
                        axum::http::StatusCode::ACCEPTED,
                        Json(json!({"status": "waking"})),
                    )
                        .into_response()
                } else {
                    (
                        axum::http::StatusCode::CONFLICT,
                        Json(json!({"status": "held", "error": "on hold"})),
                    )
                        .into_response()
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = reqwest::Client::new();
        let s = Services {
            client: &client,
            flow_url: url.clone(),
            hive_url: url,
            bearer: Box::new(|| Box::pin(async { Ok("tok".to_string()) })),
        };
        assert_eq!(
            restart_with(&s, "a-1", Duration::ZERO).await,
            Restart::Restarted
        );
        assert_eq!(
            *seen.lock().unwrap(),
            [
                "GET /v1/holds?target=agent:a-1&active=true",
                "POST /v1/runtime/agents/a-1/stop",
                "POST /v1/agents/a-1/wake",
            ]
        );
        let err = s.start("b").await.unwrap_err();
        assert!(err.contains("on hold") && err.contains("409"), "{err}");
        assert!(s.stop("../x").await.is_err());
        assert_eq!(seen.lock().unwrap().len(), 4);
    }
}
