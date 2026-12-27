//! HTTP client for the control plane agent endpoints — port of
//! `agent/src/client.ts`: Bearer auth, per-request timeout, linear-backoff
//! retries and the same error-message shapes.

use std::time::Duration;

use serde_json::{json, Value};

use crate::model::{AgentPayload, AgentResponse};

pub struct ApiClient {
    http: reqwest::Client,
    server_url: String,
    token: String,
    retries: u64,
}

impl ApiClient {
    pub fn new(
        server_url: &str,
        token: &str,
        timeout_ms: u64,
        retries: u64,
    ) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(timeout_ms))
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        Ok(Self {
            http,
            server_url: server_url.to_string(),
            token: token.to_string(),
            retries,
        })
    }

    async fn try_request(&self, path: &str, body: &Value) -> Result<AgentResponse, String> {
        let url = format!("{}{path}", self.server_url);
        let res = self
            .http
            .post(&url)
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = res.status();
        if !status.is_success() {
            // Same envelope as the Node client: status + first 200 chars of the body.
            let text = res.text().await.unwrap_or_default();
            let snippet: String = text.chars().take(200).collect();
            return Err(format!("HTTP {}: {snippet}", status.as_u16()));
        }
        res.json::<AgentResponse>().await.map_err(|e| e.to_string())
    }

    /// POST with retries: `retries` extra attempts, sleeping 1s × (attempt+1)
    /// between them — identical to the Node client's backoff.
    async fn request(&self, path: &str, body: &Value) -> Result<AgentResponse, String> {
        let mut last_err = String::from("request failed");
        for attempt in 0..=self.retries {
            match self.try_request(path, body).await {
                Ok(res) => return Ok(res),
                Err(err) => {
                    last_err = err;
                    if attempt < self.retries {
                        tokio::time::sleep(Duration::from_millis(1000 * (attempt + 1))).await;
                    }
                }
            }
        }
        Err(last_err)
    }

    /// POST a metrics snapshot.
    pub async fn post_metrics(&self, payload: &AgentPayload) -> Result<AgentResponse, String> {
        let body = serde_json::to_value(payload).map_err(|e| e.to_string())?;
        self.request("/api/agent/metrics", &body).await
    }

    /// POST a control-plane event (agent started / degraded / lost).
    pub async fn post_event(&self, severity: &str, message: &str) -> Result<AgentResponse, String> {
        let body = json!({ "type": "agent.event", "severity": severity, "message": message });
        self.request("/api/agent/events", &body).await
    }
}
