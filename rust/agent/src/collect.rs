//! Metric collection — port of `agent/src/metrics.ts`.
//!
//! Layout mirrors the Node agent:
//!  - CPU / memory / load / uptime: sysinfo (cross-platform, like `os.*`)
//!  - network counters, temperatures: /proc and /sys directly (Linux only,
//!    like the Node agent)
//!  - filesystems: `df -B1 -P`; disks: optional `smartctl` (both with the
//!    same hard timeouts — a stuck smartctl must never freeze the tick)
//!
//! All parsing lives in pure functions at the bottom of this file so it is
//! unit-testable without touching the system.

use std::time::Duration;

use serde_json::Value;

use crate::config::Config;
use crate::counter::CounterTracker;
use crate::model::{DiskInfo, FilesystemInfo, MetricSample, SmartDetails, StorageSnapshot};
use crate::sysmetrics::SysMetrics;

/// Hard timeouts for the external collectors (same values as the Node agent):
/// `smartctl` is well known to hang on dying disks / USB-SAT bridges — without
/// a timeout one stuck call would freeze the tick forever.
const EXEC_TIMEOUT_DF: Duration = Duration::from_secs(10);
const EXEC_TIMEOUT_SMART_SCAN: Duration = Duration::from_secs(15);
const EXEC_TIMEOUT_SMART_DEVICE: Duration = Duration::from_secs(30);

/// Upper bound on the number of SMART devices probed per tick (Node parity).
const MAX_SMART_DEVICES: usize = 16;

pub struct CollectCtx {
    sys: SysMetrics,
    tracker: CounterTracker,
}

impl CollectCtx {
    pub fn new() -> Self {
        Self {
            sys: SysMetrics::new(),
            tracker: CounterTracker::default(),
        }
    }
}

pub struct Collected {
    pub samples: Vec<MetricSample>,
    pub storage: StorageSnapshot,
    pub warnings: Vec<String>,
}

/// Collect one full snapshot. Never fails: collectors that error out produce
/// warnings / missing samples, exactly like the Node agent's per-collector
/// catch blocks.
pub async fn collect(ctx: &mut CollectCtx, cfg: &Config) -> Collected {
    ctx.sys.refresh();
    let mut samples: Vec<MetricSample> = Vec::with_capacity(32);
    let mut warnings: Vec<String> = Vec::new();

    // ---- CPU usage % (delta since the previous tick) ----
    let cpu = ctx.sys.cpu_percent();
    if cpu.is_finite() {
        samples.push(MetricSample::new("cpu.usage_percent", cpu.clamp(0.0, 100.0)).with_unit("%"));
    }

    // ---- Memory ----
    let mem_total = ctx.sys.total_memory();
    if mem_total > 0 {
        let mem_avail = ctx.sys.available_memory();
        let mem_used = mem_total.saturating_sub(mem_avail);
        let pct = (mem_used as f64 / mem_total as f64) * 100.0;
        samples.push(MetricSample::new("mem.total_bytes", mem_total as f64).with_unit("bytes"));
        samples.push(MetricSample::new("mem.available_bytes", mem_avail as f64).with_unit("bytes"));
        samples.push(MetricSample::new("mem.used_bytes", mem_used as f64).with_unit("bytes"));
        samples.push(MetricSample::new("mem.usage_percent", pct).with_unit("%"));
    }

    // ---- Load average (1m) ----
    let load1 = ctx.sys.load_avg_1m();
    if load1.is_finite() {
        samples.push(MetricSample::new("load.avg_1m", load1).with_unit("load"));
    }

    // ---- Uptime ----
    let uptime = ctx.sys.uptime_seconds();
    if uptime > 0 {
        samples.push(MetricSample::new("uptime.seconds", uptime as f64).with_unit("s"));
    }

    // ---- Network rates (Linux, /proc/net/dev) ----
    #[cfg(target_os = "linux")]
    if let Some((rx, tx)) = read_net_counters().ok().flatten() {
        let rx_delta = ctx.tracker.delta("net:rx", rx as f64);
        let tx_delta = ctx.tracker.delta("net:tx", tx as f64);
        let dt_ms = ctx.tracker.delta("net:time", now_ms() as f64);
        if let (Some(rx), Some(tx), Some(dt)) = (rx_delta, tx_delta, dt_ms) {
            if dt > 0.0 {
                samples.push(
                    MetricSample::new("net.rx_bytes_per_sec", rx.max(0.0) / (dt / 1000.0))
                        .with_unit("B/s"),
                );
                samples.push(
                    MetricSample::new("net.tx_bytes_per_sec", tx.max(0.0) / (dt / 1000.0))
                        .with_unit("B/s"),
                );
            }
        }
    }

    // ---- Temperatures (Linux, /sys/class/thermal) ----
    #[cfg(target_os = "linux")]
    samples.extend(read_temperatures());

    // ---- Filesystems (df -B1 -P; POSIX only, like the Node agent) ----
    let mut filesystems: Vec<FilesystemInfo> = Vec::new();
    #[cfg(not(target_os = "windows"))]
    {
        match run_capture("df", &["-B1", "-P"], EXEC_TIMEOUT_DF).await {
            Ok(stdout) => {
                filesystems = parse_df_output(&stdout);
                for fs in &filesystems {
                    let pct = if fs.total_bytes > 0 {
                        (fs.used_bytes as f64 / fs.total_bytes as f64) * 100.0
                    } else {
                        0.0
                    };
                    samples.push(
                        MetricSample::new("disk.total_bytes", fs.total_bytes as f64)
                            .with_unit("bytes")
                            .with_label("mount", fs.mount_point.clone()),
                    );
                    samples.push(
                        MetricSample::new("disk.used_bytes", fs.used_bytes as f64)
                            .with_unit("bytes")
                            .with_label("mount", fs.mount_point.clone()),
                    );
                    samples.push(
                        MetricSample::new("disk.free_bytes", fs.free_bytes as f64)
                            .with_unit("bytes")
                            .with_label("mount", fs.mount_point.clone()),
                    );
                    samples.push(
                        MetricSample::new("disk.usage_percent", pct)
                            .with_unit("%")
                            .with_label("mount", fs.mount_point.clone()),
                    );
                }
            }
            Err(_) => {
                // Node parity: a failing df silently yields no filesystem samples.
            }
        }
    }

    // ---- SMART disks (optional) ----
    let disks = if cfg.smartctl_enabled {
        read_disks(&cfg.smartctl_path, &mut warnings).await
    } else {
        Vec::new()
    };

    Collected {
        samples,
        storage: StorageSnapshot { disks, filesystems },
        warnings,
    }
}

// ---------- system readers ----------

#[cfg(target_os = "linux")]
fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Read the aggregated RX/TX byte counters from /proc/net/dev.
///
/// Column layout (after the interface name): rx bytes(0) packets(1) errs(2)
/// drop(3) fifo(4) frame(5) compressed(6) multicast(7) | tx bytes(8) …
/// — the same seven receive columns the Node agent's regex skips to reach
/// the TX counter; here they are skipped by index.
#[cfg(target_os = "linux")]
fn read_net_counters() -> std::io::Result<Option<(u64, u64)>> {
    let text = std::fs::read_to_string("/proc/net/dev")?;
    Ok(parse_net_dev(&text))
}

#[cfg(target_os = "linux")]
fn read_temperatures() -> Vec<MetricSample> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/sys/class/thermal") else {
        return out;
    };
    let mut zones: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("thermal_zone"))
        .collect();
    zones.sort(); // deterministic order across readdir implementations
    for zone in zones {
        let base = format!("/sys/class/thermal/{zone}");
        let Ok(type_raw) = std::fs::read_to_string(format!("{base}/type")) else {
            continue;
        };
        let Ok(temp_raw) = std::fs::read_to_string(format!("{base}/temp")) else {
            continue;
        };
        if let Some((sensor, celsius)) = parse_thermal_zone(&zone, &type_raw, &temp_raw) {
            out.push(
                MetricSample::new("temp.celsius", celsius)
                    .with_unit("°C")
                    .with_label("sensor", sensor),
            );
        }
    }
    out
}

/// Optional smartctl collection. Returns the disk list; failures become
/// warnings (Node parity: one stuck/missing smartctl must not kill the tick).
async fn read_disks(smartctl_path: &str, warnings: &mut Vec<String>) -> Vec<DiskInfo> {
    let Ok(scan) = run_capture(smartctl_path, &["--scan"], EXEC_TIMEOUT_SMART_SCAN).await else {
        warnings.push("smartctl not available on this host".to_string());
        return Vec::new();
    };
    let mut devices: Vec<String> = Vec::new();
    for line in scan.lines() {
        let trimmed = line.trim();
        if let Some(first) = trimmed.split_whitespace().next() {
            if first.starts_with("/dev/") {
                devices.push(first.to_string());
            }
        }
    }
    let mut disks = Vec::new();
    for dev in devices.into_iter().take(MAX_SMART_DEVICES) {
        match run_capture(
            smartctl_path,
            &["--json", "--all", &dev],
            EXEC_TIMEOUT_SMART_DEVICE,
        )
        .await
        {
            Ok(json) => match serde_json::from_str::<Value>(&json) {
                Ok(value) => disks.push(parse_smart_json(&dev, &value)),
                Err(_) => warnings.push(format!("smartctl failed for {dev}")),
            },
            Err(_) => warnings.push(format!("smartctl failed for {dev}")),
        }
    }
    disks
}

/// Run a command with a hard timeout; Err on spawn failure, non-zero exit or
/// timeout (the caller decides whether that is a warning or silence).
async fn run_capture(program: &str, args: &[&str], timeout: Duration) -> Result<String, String> {
    let output = tokio::time::timeout(
        timeout,
        tokio::process::Command::new(program).args(args).output(),
    )
    .await
    .map_err(|_| format!("{program} timed out after {}s", timeout.as_secs()))?
    .map_err(|e| format!("{program} spawn failed: {e}"))?;
    if !output.status.success() {
        return Err(format!("{program} exited with status {}", output.status));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

// ---------- pure parsers (unit-tested below) ----------

/// Parse /proc/net/dev into aggregated (rx_bytes, tx_bytes).
///
/// Fields after `iface:` are: rx bytes, packets, errs, drop, fifo, frame,
/// compressed, multicast, tx bytes, … — so RX is field 0 and TX is field 8.
pub fn parse_net_dev(text: &str) -> Option<(u64, u64)> {
    let mut rx: u64 = 0;
    let mut tx: u64 = 0;
    let mut matched = false;
    for line in text.lines() {
        let Some((_iface, rest)) = line.split_once(':') else {
            continue; // header lines contain no colon
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if fields.len() < 9 {
            continue;
        }
        let (Ok(rx_field), Ok(tx_field)) = (fields[0].parse::<u64>(), fields[8].parse::<u64>())
        else {
            continue;
        };
        rx += rx_field;
        tx += tx_field;
        matched = true;
    }
    if matched {
        Some((rx, tx))
    } else {
        None
    }
}

/// Parse `df -B1 -P` output into filesystem records. The first line is the
/// header; rows need at least 6 whitespace-separated columns and a positive
/// byte total. Mount points are joined from column 5 onward (robust against
/// trailing whitespace oddities; identical to the Node parser for normal
/// single-token mounts).
pub fn parse_df_output(stdout: &str) -> Vec<FilesystemInfo> {
    let mut out = Vec::new();
    for (i, line) in stdout.lines().enumerate() {
        if i == 0 {
            continue; // header
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        let Ok(total) = parts[1].parse::<u64>() else {
            continue;
        };
        if total == 0 {
            continue;
        }
        let used = parts[2].parse::<u64>().unwrap_or(0);
        let free = parts[3].parse::<u64>().unwrap_or(0);
        out.push(FilesystemInfo {
            mount_point: parts[5..].join(" "),
            device: parts[0].to_string(),
            fs_type: None,
            total_bytes: total,
            used_bytes: used,
            free_bytes: free,
        });
    }
    out
}

/// Map one `smartctl --json --all` document onto a DiskInfo.
///
/// `device` comes from the `--scan` line (not the JSON), exactly like the
/// Node agent. Field semantics mirror `agent/src/metrics.ts`:
///  - sizeBytes  ← user_capacity.bytes
///  - kind/status ← device.type / device.string
///  - smartOk    ← smart_status.passed === true, or null when the block is
///    missing (the key itself is always emitted)
///  - smart      ← { temperature: temperature.current, powerOnHours: power_on_time.hours }
pub fn parse_smart_json(dev: &str, data: &Value) -> DiskInfo {
    let size_bytes = data.pointer("/user_capacity/bytes").and_then(Value::as_u64);
    let smart_ok = data
        .get("smart_status")
        .filter(|v| v.is_object())
        .map(|s| s.get("passed").and_then(Value::as_bool).unwrap_or(false));
    let smart = Some(SmartDetails {
        temperature: data.pointer("/temperature/current").and_then(Value::as_f64),
        power_on_hours: data.pointer("/power_on_time/hours").and_then(Value::as_u64),
    });
    DiskInfo {
        device: dev.to_string(),
        model: data
            .get("model_name")
            .and_then(Value::as_str)
            .map(str::to_string),
        serial: data
            .get("serial_number")
            .and_then(Value::as_str)
            .map(str::to_string),
        size_bytes,
        kind: data
            .pointer("/device/type")
            .and_then(Value::as_str)
            .map(str::to_string),
        status: data
            .pointer("/device/string")
            .and_then(Value::as_str)
            .map(str::to_string),
        smart_ok,
        smart,
    }
}

/// Parse one /sys/class/thermal zone: (sensor label, celsius).
/// Temp files hold milli-degrees; a 0 or non-finite reading is skipped and an
/// empty `type` file falls back to the zone name (Node parity).
pub fn parse_thermal_zone(zone: &str, type_raw: &str, temp_raw: &str) -> Option<(String, f64)> {
    let raw = temp_raw.trim().parse::<f64>().ok()?;
    if !raw.is_finite() || raw == 0.0 {
        return None;
    }
    let sensor = {
        let t = type_raw.trim();
        if t.is_empty() {
            zone.to_string()
        } else {
            t.to_string()
        }
    };
    Some((sensor, raw / 1000.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROC_NET_DEV: &str = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo:  100000     500    0    0    0     0          0         0  200000     600    0    0    0    0       0          0\n  eth0:  300000    1500    0    0    0     0          0        25  400000    1800    0    0    0    0       0          0\n";

    #[test]
    fn net_dev_sums_rx_and_tx_bytes_columns() {
        let (rx, tx) = parse_net_dev(PROC_NET_DEV).expect("should match interfaces");
        // rx: 100000 + 300000; tx is the TX-bytes column (field 8) —
        // NOT rx-multicast (field 7, which is 25 on the eth0 line).
        assert_eq!(rx, 400_000);
        assert_eq!(tx, 600_000);
    }

    #[test]
    fn net_dev_ignores_malformed_and_header_lines() {
        assert_eq!(
            parse_net_dev("Inter-| Receive | Transmit\n face |bytes\n"),
            None
        );
        assert_eq!(parse_net_dev("eth0: 1 2 3\n"), None); // too few fields
        let (rx, tx) = parse_net_dev(PROC_NET_DEV).unwrap();
        assert!(rx > 0 && tx > 0);
    }

    #[test]
    fn df_output_parses_rows_and_skips_header() {
        let out = "\
Filesystem     1B-blocks      Used    Available Use% Mounted on
/dev/sda1       960199634944 60000000000 900199634944   40% /
tmpfs            16672264192           0 16672264192    0% /dev/shm
overlay         960199634944 60000000000 900199634944   40% /var/lib/docker/overlay2/x/y
";
        let fs = parse_df_output(out);
        assert_eq!(fs.len(), 3);
        assert_eq!(fs[0].mount_point, "/");
        assert_eq!(fs[0].device, "/dev/sda1");
        assert_eq!(fs[0].total_bytes, 960_199_634_944);
        assert_eq!(fs[0].used_bytes, 60_000_000_000);
        assert_eq!(fs[0].free_bytes, 900_199_634_944);
        assert_eq!(fs[2].mount_point, "/var/lib/docker/overlay2/x/y");
    }

    #[test]
    fn df_output_skips_zero_and_garbage_totals() {
        let out = "\
Filesystem 1B-blocks Used Available Use% Mounted on
none              0     0           0  -  /proc/bus
devtmpfs  8163090432     0 8163090432   0% /dev
junk line
";
        let fs = parse_df_output(out);
        assert_eq!(fs.len(), 1);
        assert_eq!(fs[0].mount_point, "/dev");
    }

    #[test]
    fn smart_json_maps_all_fields() {
        let value: Value = serde_json::from_str(
            r#"{
  "model_name": "Samsung SSD 860",
  "serial_number": "S1234567890123",
  "user_capacity": { "blocks": 1879288064, "bytes": 960199634944 },
  "device": { "name": "/dev/sda", "type": "sat", "string": "SATA Device" },
  "smart_status": { "passed": true },
  "temperature": { "current": 34.0 },
  "power_on_time": { "hours": 21528 }
}"#,
        )
        .unwrap();
        let disk = parse_smart_json("/dev/sda", &value);
        assert_eq!(disk.device, "/dev/sda");
        assert_eq!(disk.model.as_deref(), Some("Samsung SSD 860"));
        assert_eq!(disk.serial.as_deref(), Some("S1234567890123"));
        assert_eq!(disk.size_bytes, Some(960_199_634_944));
        assert_eq!(disk.kind.as_deref(), Some("sat"));
        assert_eq!(disk.status.as_deref(), Some("SATA Device"));
        assert_eq!(disk.smart_ok, Some(true));
        let smart = disk.smart.expect("smart block present");
        assert_eq!(smart.temperature, Some(34.0));
        assert_eq!(smart.power_on_hours, Some(21528));
    }

    #[test]
    fn smart_json_handles_missing_blocks() {
        let value: Value = serde_json::from_str(r#"{"device": {"type": "sat"}}"#).unwrap();
        let disk = parse_smart_json("/dev/nvme0", &value);
        assert_eq!(disk.device, "/dev/nvme0");
        assert!(disk.model.is_none());
        assert_eq!(disk.size_bytes, None);
        // smart_status missing → smartOk must be null (key still emitted),
        // matching the Node agent's behaviour.
        assert_eq!(disk.smart_ok, None);
        let smart = disk.smart.expect("smart block present");
        assert_eq!(smart.temperature, None);
        assert_eq!(smart.power_on_hours, None);
    }

    #[test]
    fn smart_json_passed_false_is_false_not_null() {
        let value: Value = serde_json::from_str(r#"{"smart_status": {"passed": false}}"#).unwrap();
        assert_eq!(parse_smart_json("/dev/sdb", &value).smart_ok, Some(false));
    }

    #[test]
    fn thermal_zone_parses_milli_degrees_and_falls_back_to_zone_name() {
        assert_eq!(
            parse_thermal_zone("thermal_zone0", "cpu-0\n", "45500\n"),
            Some(("cpu-0".to_string(), 45.5))
        );
        assert_eq!(
            parse_thermal_zone("thermal_zone2", "\n", "50000"),
            Some(("thermal_zone2".to_string(), 50.0))
        );
        // Zero / garbage readings are skipped (Node parity).
        assert_eq!(parse_thermal_zone("thermal_zone1", "bat", "0"), None);
        assert_eq!(parse_thermal_zone("thermal_zone1", "bat", "n/a"), None);
    }
}
