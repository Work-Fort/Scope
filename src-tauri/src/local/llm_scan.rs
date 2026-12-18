//! `local_scan_llm_servers`: looks for local model servers, only when the user
//! clicks "Scan for local servers" (#workfort-product#88). Nothing else in
//! the app probes these ports.

use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerKind {
    Ollama,
    LlamaCpp,
    Vllm,
}

#[derive(Debug, Clone, Copy)]
pub struct ScanTarget {
    pub kind: ServerKind,
    pub port: u16,
    pub path: &'static str,
}

pub const DEFAULT_TARGETS: [ScanTarget; 3] = [
    ScanTarget {
        kind: ServerKind::Ollama,
        port: 11434,
        path: "/api/tags",
    },
    ScanTarget {
        kind: ServerKind::LlamaCpp,
        port: 8080,
        path: "/v1/models",
    },
    ScanTarget {
        kind: ServerKind::Vllm,
        port: 8000,
        path: "/v1/models",
    },
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FoundServer {
    pub kind: ServerKind,
    pub port: u16,
    pub models: Vec<String>,
    /// How agent containers reach it (`http://<host alias>:<port>`).
    pub base_url: String,
    /// OpenAI-compatible base for providers (`…/v1`).
    pub openai_base_url: String,
}

/// Model names from an Ollama `/api/tags` or OpenAI `/v1/models` answer.
pub fn parse_models(kind: ServerKind, body: &serde_json::Value) -> Option<Vec<String>> {
    let names: Vec<String> = match kind {
        ServerKind::Ollama => body
            .get("models")?
            .as_array()?
            .iter()
            .filter_map(|m| m.get("name").or_else(|| m.get("model"))?.as_str())
            .map(str::to_string)
            .collect(),
        ServerKind::LlamaCpp | ServerKind::Vllm => body
            .get("data")?
            .as_array()?
            .iter()
            .filter_map(|m| m.get("id")?.as_str())
            .map(str::to_string)
            .collect(),
    };
    Some(names)
}

/// Probes each target on `host` (normally `127.0.0.1`) concurrently.
pub async fn scan(
    client: &reqwest::Client,
    host: &str,
    targets: &[ScanTarget],
    host_alias: &str,
) -> Vec<FoundServer> {
    let probes = targets.iter().map(|t| async move {
        let url = format!("http://{host}:{}{}", t.port, t.path);
        let resp = client.get(&url).timeout(PROBE_TIMEOUT).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: serde_json::Value = resp.json().await.ok()?;
        let models = parse_models(t.kind, &body)?;
        let base_url = format!("http://{host_alias}:{}", t.port);
        Some(FoundServer {
            kind: t.kind,
            port: t.port,
            models,
            openai_base_url: format!("{base_url}/v1"),
            base_url,
        })
    });
    futures_util::future::join_all(probes)
        .await
        .into_iter()
        .flatten()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};

    async fn serve(app: Router) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        port
    }

    #[tokio::test]
    async fn finds_ollama_and_openai_compatible_servers() {
        let ollama = serve(Router::new().route(
            "/api/tags",
            get(|| async {
                Json(serde_json::json!({"models": [{"name": "llama3.2:3b"}, {"name": "qwen3:8b"}]}))
            }),
        ))
        .await;
        let vllm = serve(Router::new().route(
            "/v1/models",
            get(|| async {
                Json(serde_json::json!({"object": "list", "data": [{"id": "Qwen/Qwen3-8B"}]}))
            }),
        ))
        .await;
        // Something else answering on the llama.cpp port: not a model server.
        let other = serve(Router::new().route("/v1/models", get(|| async { "hello" }))).await;
        // Nothing listens here.
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let targets = [
            ScanTarget {
                kind: ServerKind::Ollama,
                port: ollama,
                path: "/api/tags",
            },
            ScanTarget {
                kind: ServerKind::LlamaCpp,
                port: other,
                path: "/v1/models",
            },
            ScanTarget {
                kind: ServerKind::Vllm,
                port: vllm,
                path: "/v1/models",
            },
            ScanTarget {
                kind: ServerKind::LlamaCpp,
                port: closed,
                path: "/v1/models",
            },
        ];
        let found = scan(
            &reqwest::Client::new(),
            "127.0.0.1",
            &targets,
            "host.docker.internal",
        )
        .await;
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].kind, ServerKind::Ollama);
        assert_eq!(found[0].models, vec!["llama3.2:3b", "qwen3:8b"]);
        assert_eq!(
            found[0].base_url,
            format!("http://host.docker.internal:{ollama}")
        );
        assert_eq!(found[1].kind, ServerKind::Vllm);
        assert_eq!(found[1].models, vec!["Qwen/Qwen3-8B"]);
        assert_eq!(
            found[1].openai_base_url,
            format!("http://host.docker.internal:{vllm}/v1")
        );
    }

    #[test]
    fn default_targets_are_the_well_known_ports() {
        let ports: Vec<u16> = DEFAULT_TARGETS.iter().map(|t| t.port).collect();
        assert_eq!(ports, vec![11434, 8080, 8000]);
        assert!(PROBE_TIMEOUT <= Duration::from_millis(1500));
    }
}
