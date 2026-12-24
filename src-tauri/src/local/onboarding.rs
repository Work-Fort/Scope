//! The first-run onboarding agent (#workfort-product#208).
//!
//! The app only registers the agent in Hive and asks Hive to wake it. What the
//! agent says is Hive's built-in `onboarding` role, and its container is created
//! by Flow's local runtime, which Hive's wake calls.

use scope_core::infra::wire::{self, hivev1};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

/// The agent's ID, which is also its identity on every service. The local seed
/// policies grant agents their rights by the `local-worker-` prefix: under any
/// other name the agent could not read its own role in Hive.
pub const AGENT_ID: &str = "local-worker-onboarding";
const AGENT_NAME: &str = "Onboarding";
/// Hive's built-in role.
const ROLE: &str = "onboarding";
/// The container's size. One core, because engines refuse more than the host has.
const CORES: i32 = 1;
const MEMORY_GIB: i32 = 2;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Hive gives Flow 60 seconds to create the container.
const WAKE_TIMEOUT: Duration = Duration::from_secs(75);
const MAX_DETAIL: usize = 300;

/// The Hive worker profile to run the agent with: names only, never secrets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentProfile {
    /// An existing Hive provider account.
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OnboardingAgent {
    pub agent_id: String,
    /// `false` when the agent was registered before.
    pub created: bool,
    /// `waking` or `already_running`.
    pub status: String,
}

/// `GET /v1/catalog/sign-in-settings`. Proto has no type for it yet
/// (`docs/service-calls.json`).
#[derive(Deserialize)]
struct SignInSettings {
    #[serde(default)]
    local_worker_team_id: String,
}

struct Hive<'a> {
    client: &'a reqwest::Client,
    base: &'a str,
    bearer: &'a str,
}

struct Answer {
    status: reqwest::StatusCode,
    body: Vec<u8>,
}

impl Answer {
    /// The decoded body, or an error that says what could not be done.
    fn json<T: DeserializeOwned>(&self, what: &str) -> Result<T, String> {
        self.check(what)?;
        serde_json::from_slice(&self.body)
            .map_err(wire::WireError::from)
            .and_then(wire::decode)
            .map_err(|e| format!("{what}: unexpected answer from Hive: {e}"))
    }

    fn check(&self, what: &str) -> Result<(), String> {
        if self.status.is_success() {
            return Ok(());
        }
        // `error` in a wake answer, `detail` in every other one.
        let body: Value = serde_json::from_slice(&self.body).unwrap_or_default();
        let detail: String = ["error", "detail"]
            .iter()
            .find_map(|k| body[*k].as_str())
            .unwrap_or_default()
            .chars()
            .take(MAX_DETAIL)
            .collect();
        let code = self.status.as_u16();
        Err(if detail.is_empty() {
            format!("{what}: Hive answered {code}")
        } else {
            format!("{what}: {detail} (Hive answered {code})")
        })
    }
}

impl Hive<'_> {
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Answer, String> {
        let url = format!("{}{path}", self.base.trim_end_matches('/'));
        let mut req = self
            .client
            .request(method, url)
            .bearer_auth(self.bearer)
            .timeout(timeout);
        if let Some(b) = body {
            req = req.json(b);
        }
        let unreachable =
            |e: reqwest::Error| format!("Hive could not be reached: {}", e.without_url());
        let res = req.send().await.map_err(unreachable)?;
        Ok(Answer {
            status: res.status(),
            body: res.bytes().await.map_err(unreachable)?.to_vec(),
        })
    }

    async fn get(&self, path: &str) -> Result<Answer, String> {
        self.send(reqwest::Method::GET, path, None, REQUEST_TIMEOUT)
            .await
    }

    async fn post(&self, path: &str, body: Value) -> Result<Answer, String> {
        self.send(reqwest::Method::POST, path, Some(&body), REQUEST_TIMEOUT)
            .await
    }

    async fn put(&self, path: &str, body: Value) -> Result<Answer, String> {
        self.send(reqwest::Method::PUT, path, Some(&body), REQUEST_TIMEOUT)
            .await
    }
}

fn encoded<T: Serialize>(message: &T) -> Result<Value, String> {
    wire::to_wire_value(message).map_err(|e| e.to_string())
}

/// Registers the onboarding agent in the Hive at `hive_url`, as the user whose
/// token `bearer` is, and wakes it. Safe to repeat: an agent that exists is kept
/// and only completed, so a run that failed halfway can be run again.
///
/// Without `profile` the agent uses the local worker team's default.
pub async fn bootstrap(
    client: &reqwest::Client,
    hive_url: &str,
    bearer: &str,
    profile: Option<&AgentProfile>,
) -> Result<OnboardingAgent, String> {
    let hive = Hive {
        client,
        base: hive_url,
        bearer,
    };
    let agent = format!("/v1/agents/{AGENT_ID}");

    // Looked up first, so that a Hive without the role gets no agent.
    let role = hive
        .get("/v1/roles")
        .await?
        .json::<Vec<hivev1::RoleRecord>>("reading the roles")?
        .into_iter()
        .find(|r| r.builtin && r.name == ROLE)
        .ok_or("this Hive has no built-in onboarding role; update Local WorkFort")?;
    let team = hive
        .get("/v1/catalog/sign-in-settings")
        .await?
        .json::<SignInSettings>("reading the local worker team")?
        .local_worker_team_id;
    if team.is_empty() {
        return Err("Hive has no local worker team; it does not run in local mode".into());
    }

    let res = hive
        .post(
            "/v1/agents",
            json!({"id": AGENT_ID, "name": AGENT_NAME, "team_id": team}),
        )
        .await?;
    let created = res.status != reqwest::StatusCode::CONFLICT;
    if created {
        res.check("creating the onboarding agent")?;
    }

    // Hive assigns roles separately, and the request replaces all of them.
    let mut roles = hive
        .get(&agent)
        .await?
        .json::<hivev1::AgentRecord>("reading the onboarding agent")?
        .roles;
    if !roles.iter().any(|r| r.role_id == role.id) {
        roles.push(hivev1::AgentRoleAssignment {
            role_id: role.id,
            ..Default::default()
        });
        let roles: Vec<Value> = roles
            .iter()
            .map(|r| json!({"role_id": r.role_id, "priority": r.priority}))
            .collect();
        hive.put(&format!("{agent}/roles"), json!({ "roles": roles }))
            .await?
            .check("assigning the onboarding role")?;
    }

    if let Some(p) = profile {
        hive.put(&format!("{agent}/profile"), json!(p))
            .await?
            .check("setting the onboarding agent's provider")?;
    }

    // Everything else (image, provider sign-in, keys, volumes, restart policy)
    // is Flow's to choose.
    hive.put(
        &format!("{agent}/wake-spec"),
        encoded(&hivev1::PutWakeSpecRequest {
            cores: CORES,
            memory_gib: MEMORY_GIB,
            ..Default::default()
        })?,
    )
    .await?
    .check("saving how to start the onboarding agent")?;

    let wake = hive
        .send(
            reqwest::Method::POST,
            &format!("{agent}/wake"),
            Some(&encoded(&hivev1::WakeAgentRequest {
                reason: "first-run onboarding".into(),
                channel: "general".into(),
                ..Default::default()
            })?),
            WAKE_TIMEOUT,
        )
        .await?
        .json::<hivev1::WakeAgentResponse>("starting the onboarding agent")?;
    if wake.status.is_empty() {
        return Err("starting the onboarding agent: Hive's answer has no status".into());
    }
    Ok(OnboardingAgent {
        agent_id: AGENT_ID.into(),
        created,
        status: wake.status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::{HeaderMap, Method, StatusCode, Uri},
        routing::any,
        Json, Router,
    };
    use std::sync::{Arc, Mutex};

    /// The parts of Hive that the bootstrap uses.
    struct MockHive {
        requests: Vec<(String, Value)>,
        tokens: Vec<String>,
        agent: Option<Value>,
        roles: Value,
        team: &'static str,
        running: bool,
        wake_error: Option<(StatusCode, Value)>,
    }

    type Shared = Arc<Mutex<MockHive>>;

    async fn handle(
        State(hive): State<Shared>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: String,
    ) -> (StatusCode, Json<Value>) {
        let mut h = hive.lock().unwrap();
        let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let call = format!("{method} {}", uri.path());
        h.requests.push((call.clone(), body.clone()));
        h.tokens
            .push(headers["authorization"].to_str().unwrap().to_string());
        let (code, answer) = match call.as_str() {
            "GET /v1/roles" => (StatusCode::OK, h.roles.clone()),
            "GET /v1/catalog/sign-in-settings" => (
                StatusCode::OK,
                json!({"default_keeper": "", "local_worker_team_id": h.team}),
            ),
            "POST /v1/agents" if h.agent.is_some() => (
                StatusCode::CONFLICT,
                json!({"status": 409, "detail": "already exists"}),
            ),
            "POST /v1/agents" => {
                // Hive refuses fields it doesn't know, such as `role`.
                let known = ["id", "name", "team_id"];
                if body
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|k| !known.contains(&k.as_str()))
                {
                    return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({})));
                }
                h.agent = Some(json!({"ID": body["id"], "roles": []}));
                (StatusCode::CREATED, json!({"ID": body["id"]}))
            }
            "GET /v1/agents/local-worker-onboarding" => (StatusCode::OK, h.agent.clone().unwrap()),
            "PUT /v1/agents/local-worker-onboarding/roles" => {
                let roles: Vec<Value> = body["roles"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| json!({"RoleID": r["role_id"], "Priority": r["priority"]}))
                    .collect();
                h.agent.as_mut().unwrap()["roles"] = json!(roles);
                (StatusCode::OK, json!(roles))
            }
            "PUT /v1/agents/local-worker-onboarding/profile"
            | "PUT /v1/agents/local-worker-onboarding/wake-spec" => (StatusCode::OK, json!({})),
            "POST /v1/agents/local-worker-onboarding/wake" => {
                if let Some((code, answer)) = h.wake_error.clone() {
                    (code, answer)
                } else if std::mem::replace(&mut h.running, true) {
                    (StatusCode::OK, json!({"status": "already_running"}))
                } else {
                    (StatusCode::ACCEPTED, json!({"status": "waking"}))
                }
            }
            _ => (StatusCode::NOT_FOUND, json!({"detail": "no such route"})),
        };
        (code, Json(answer))
    }

    async fn mock() -> (String, Shared) {
        let hive = Arc::new(Mutex::new(MockHive {
            requests: Vec::new(),
            tokens: Vec::new(),
            agent: None,
            roles: json!([
                {"ID": "rl_other", "Name": "dev", "builtin": false},
                {"ID": "rl_onb", "Name": "onboarding", "builtin": true, "builtin_version": 1},
            ]),
            team: "tm_local",
            running: false,
            wake_error: None,
        }));
        let app = Router::new().fallback(any(handle)).with_state(hive.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, hive)
    }

    async fn run(base: &str, profile: Option<&AgentProfile>) -> Result<OnboardingAgent, String> {
        bootstrap(&reqwest::Client::new(), base, "jwt-1", profile).await
    }

    /// The requests since the last call, without the reads.
    fn writes(hive: &Shared) -> Vec<(String, Value)> {
        let mut seen = std::mem::take(&mut hive.lock().unwrap().requests);
        seen.retain(|(call, _)| !call.starts_with("GET "));
        seen
    }

    fn calls(writes: &[(String, Value)]) -> Vec<&str> {
        writes.iter().map(|(c, _)| c.as_str()).collect()
    }

    #[tokio::test]
    async fn creates_assigns_the_role_saves_the_wake_spec_and_wakes() {
        let (base, hive) = mock().await;
        let out = run(&base, None).await.unwrap();
        assert_eq!(
            out,
            OnboardingAgent {
                agent_id: "local-worker-onboarding".into(),
                created: true,
                status: "waking".into(),
            }
        );
        let w = writes(&hive);
        assert_eq!(
            calls(&w),
            vec![
                "POST /v1/agents",
                "PUT /v1/agents/local-worker-onboarding/roles",
                "PUT /v1/agents/local-worker-onboarding/wake-spec",
                "POST /v1/agents/local-worker-onboarding/wake",
            ]
        );
        assert_eq!(
            w[0].1,
            json!({"id": "local-worker-onboarding", "name": "Onboarding", "team_id": "tm_local"})
        );
        assert_eq!(
            w[1].1,
            json!({"roles": [{"role_id": "rl_onb", "priority": 0}]})
        );
        // Sizing only: no env, credentials, image or Nexus node.
        assert_eq!(w[2].1, json!({"cores": 1, "memory_gib": 2}));
        let h = hive.lock().unwrap();
        assert!(h.tokens.iter().all(|t| t == "Bearer jwt-1"));
    }

    #[tokio::test]
    async fn the_chosen_profile_is_saved_before_the_wake() {
        let (base, hive) = mock().await;
        let profile = AgentProfile {
            account: "anthropic".into(),
            preset: None,
            model: Some("claude-sonnet-5-5".into()),
        };
        run(&base, Some(&profile)).await.unwrap();
        let w = writes(&hive);
        let at = |call: &str| calls(&w).iter().position(|c| c.ends_with(call)).unwrap();
        assert!(at("/profile") < at("/wake"));
        assert_eq!(
            w[at("/profile")].1,
            json!({"account": "anthropic", "model": "claude-sonnet-5-5"})
        );
    }

    #[tokio::test]
    async fn repeating_it_keeps_the_agent_and_ensures_spec_and_wake() {
        let (base, hive) = mock().await;
        run(&base, None).await.unwrap();
        writes(&hive);
        let again = run(&base, None).await.unwrap();
        assert!(!again.created);
        assert_eq!(again.status, "already_running");
        assert_eq!(
            calls(&writes(&hive)),
            vec![
                "POST /v1/agents",
                "PUT /v1/agents/local-worker-onboarding/wake-spec",
                "POST /v1/agents/local-worker-onboarding/wake",
            ]
        );
    }

    #[tokio::test]
    async fn completes_an_existing_agent_and_keeps_its_other_roles() {
        let (base, hive) = mock().await;
        hive.lock().unwrap().agent =
            Some(json!({"roles": [{"RoleID": "rl_other", "Priority": 3}]}));
        assert!(!run(&base, None).await.unwrap().created);
        let w = writes(&hive);
        assert_eq!(
            w[1].1,
            json!({"roles": [
                {"role_id": "rl_other", "priority": 3},
                {"role_id": "rl_onb", "priority": 0},
            ]})
        );
    }

    #[tokio::test]
    async fn a_refused_wake_is_reported_and_can_be_retried() {
        let (base, hive) = mock().await;
        hive.lock().unwrap().wake_error = Some((
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"status": "not_wakeable", "error": "no agent provider"}),
        ));
        let err = run(&base, None).await.unwrap_err();
        assert_eq!(
            err,
            "starting the onboarding agent: no agent provider (Hive answered 422)"
        );
        hive.lock().unwrap().wake_error = None;
        let out = run(&base, None).await.unwrap();
        assert_eq!((out.created, out.status.as_str()), (false, "waking"));
    }

    #[tokio::test]
    async fn nothing_is_created_without_the_builtin_role_or_the_worker_team() {
        let (base, hive) = mock().await;
        // An operator's own role of that name is not Hive's.
        hive.lock().unwrap().roles =
            json!([{"ID": "rl_x", "Name": "onboarding", "builtin": false}]);
        assert!(run(&base, None)
            .await
            .unwrap_err()
            .contains("no built-in onboarding role"));
        assert!(writes(&hive).is_empty());

        let (base, hive) = mock().await;
        hive.lock().unwrap().team = "";
        assert!(run(&base, None)
            .await
            .unwrap_err()
            .contains("no local worker team"));
        assert!(writes(&hive).is_empty());
    }
}
