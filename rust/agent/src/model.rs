//! Wire types shared with the control plane backend.
//!
//! The JSON shape mirrors the Node.js agent (`agent/src/client.ts` and
//! `agent/src/metrics.ts`) one-to-one so the backend ingest
//! (`/api/agent/metrics`, `/api/agent/events`) cannot tell the two apart.

use serde::{Deserialize, Serialize};

/// One metric sample: canonical node_exporter-style name + value.
#[derive(Clone, Debug, Serialize)]
pub struct MetricSample {
    pub name: String,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<std::collections::BTreeMap<String, String>>,
}

impl MetricSample {
    pub fn new(name: impl Into<String>, value: f64) -> Self {
        Self {
            name: name.into(),
            value,
            unit: None,
            labels: None,
        }
    }

    pub fn with_unit(mut self, unit: impl Into<String>) -> Self {
        self.unit = Some(unit.into());
        self
    }

    pub fn with_label(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.labels
            .get_or_insert_with(std::collections::BTreeMap::new)
            .insert(key.into(), value.into());
        self
    }
}

/// SMART details for one disk (subset of the smartctl JSON we surface).
#[derive(Clone, Debug, Serialize)]
pub struct SmartDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_on_hours: Option<u64>,
}

/// One disk from `smartctl --json --all`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serial: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The Node agent always emits this key (null when unknown) — mirror it.
    pub smart_ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smart: Option<SmartDetails>,
}

/// One filesystem from `df -B1 -P`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemInfo {
    pub mount_point: String,
    pub device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fs_type: Option<String>,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub free_bytes: u64,
}

/// Storage snapshot posted alongside the metric samples.
#[derive(Clone, Debug, Default, Serialize)]
pub struct StorageSnapshot {
    pub disks: Vec<DiskInfo>,
    pub filesystems: Vec<FilesystemInfo>,
}

/// POST /api/agent/metrics body.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPayload {
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub agent_version: String,
    pub metrics: Vec<MetricSample>,
    pub storage: StorageSnapshot,
}

/// Response of both agent endpoints. Deserialized for completeness (the
/// backend returns `{ok, intervalMs, serverTime}`); the agent currently acts
/// on the success/failure of the call itself.
#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct AgentResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub interval_ms: Option<u64>,
    #[serde(default)]
    pub server_time: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metric_sample_omits_empty_optional_fields() {
        let v = serde_json::to_value(MetricSample::new("cpu.usage_percent", 12.5).with_unit("%"))
            .unwrap();
        assert_eq!(v["name"], "cpu.usage_percent");
        assert_eq!(v["value"], 12.5);
        assert_eq!(v["unit"], "%");
        assert!(v.get("labels").is_none());
    }

    #[test]
    fn payload_uses_camel_case_wire_names() {
        let payload = AgentPayload {
            hostname: "h1".into(),
            platform: "linux".into(),
            arch: "x64".into(),
            agent_version: "1.0.0-rust".into(),
            metrics: vec![MetricSample::new("uptime.seconds", 42.0).with_unit("s")],
            storage: StorageSnapshot::default(),
        };
        let v = serde_json::to_value(&payload).unwrap();
        assert_eq!(v["hostname"], "h1");
        assert_eq!(v["platform"], "linux");
        assert_eq!(v["arch"], "x64");
        assert_eq!(v["agentVersion"], "1.0.0-rust");
        assert_eq!(v["metrics"][0]["name"], "uptime.seconds");
        assert!(v["storage"]["disks"].as_array().unwrap().is_empty());
        assert!(v["storage"]["filesystems"].as_array().unwrap().is_empty());
    }

    #[test]
    fn disk_info_serializes_smart_ok_even_when_null() {
        let disk = DiskInfo {
            device: "/dev/sda".into(),
            model: Some("Model X".into()),
            serial: None,
            size_bytes: Some(960_199_634_944),
            kind: None,
            status: None,
            smart_ok: None,
            smart: None,
        };
        let v = serde_json::to_value(&disk).unwrap();
        assert_eq!(v["device"], "/dev/sda");
        assert_eq!(v["sizeBytes"], 960_199_634_944u64);
        assert_eq!(v["model"], "Model X");
        assert!(v["smartOk"].is_null()); // always present, like the Node agent
        assert!(v.get("serial").is_none());
        assert!(v.get("smart").is_none());
    }

    #[test]
    fn filesystem_uses_camel_case_names() {
        let fs = FilesystemInfo {
            mount_point: "/".into(),
            device: "/dev/sda1".into(),
            fs_type: None,
            total_bytes: 100,
            used_bytes: 60,
            free_bytes: 40,
        };
        let v = serde_json::to_value(&fs).unwrap();
        assert_eq!(v["mountPoint"], "/");
        assert_eq!(v["totalBytes"], 100);
        assert_eq!(v["usedBytes"], 60);
        assert_eq!(v["freeBytes"], 40);
        assert!(v.get("fsType").is_none());
    }

    #[test]
    fn response_tolerates_missing_fields() {
        let r: AgentResponse = serde_json::from_str(r#"{"ok":true}"#).unwrap();
        assert!(r.ok);
        assert!(r.interval_ms.is_none());
        assert!(r.server_time.is_none());
    }
}
