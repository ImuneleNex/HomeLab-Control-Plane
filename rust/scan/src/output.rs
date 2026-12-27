//! JSON output shape of `homelab-scan --json` (the contract the backend's
//! sidecar mode parses — see backend/src/discovery/ping.ts parseScanOutput).

use serde::Serialize;

use crate::sweep::ProbeResult;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub scanned: usize,
    pub reachable: usize,
    pub duration_ms: u64,
}

#[derive(Serialize)]
pub struct ScanOutput {
    pub results: Vec<ProbeResult>,
    pub summary: Summary,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_matches_the_backend_contract() {
        let out = ScanOutput {
            results: vec![
                ProbeResult {
                    ip: "10.0.0.1".into(),
                    reachable: true,
                    latency_ms: Some(0.42),
                },
                ProbeResult {
                    ip: "10.0.0.2".into(),
                    reachable: false,
                    latency_ms: None,
                },
            ],
            summary: Summary {
                scanned: 2,
                reachable: 1,
                duration_ms: 412,
            },
        };
        let v: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&out).unwrap()).unwrap();
        assert_eq!(v["results"][0]["ip"], "10.0.0.1");
        assert_eq!(v["results"][0]["reachable"], true);
        assert_eq!(v["results"][0]["latencyMs"], 0.42);
        assert!(v["results"][1]["latencyMs"].is_null());
        assert_eq!(v["summary"]["scanned"], 2);
        assert_eq!(v["summary"]["reachable"], 1);
        assert_eq!(v["summary"]["durationMs"], 412);
    }
}
