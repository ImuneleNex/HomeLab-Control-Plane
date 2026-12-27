//! Agent configuration from environment variables — a one-to-one port of
//! `agent/src/config.ts` (same names, same defaults, same clamping).

/// Values that come from the OS/runtime rather than the environment.
#[derive(Clone, Debug)]
pub struct SystemDefaults {
    pub hostname: String,
    /// Backend-compatible platform string (`linux` / `darwin` / `win32`).
    pub platform: String,
    /// Backend-compatible arch string (`x64` / `arm64` / …).
    pub arch: String,
    pub agent_version: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    /// Backend base URL, e.g. https://homelab.example.com
    pub server_url: String,
    /// Per-host agent token issued by the control plane.
    pub token: String,
    /// How often to collect and post metrics.
    pub interval_ms: u64,
    /// Reported hostname.
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub agent_version: String,
    /// HTTP timeout for each POST.
    pub timeout_ms: u64,
    /// How many times to retry a failed POST before giving up.
    pub retries: u64,
    /// Whether to attempt smartctl collection.
    pub smartctl_enabled: bool,
    pub smartctl_path: String,
}

/// Parse the configuration from an environment getter. Kept pure (no
/// `std::env` access) so tests can drive it deterministically.
pub fn parse_config(get: impl Fn(&str) -> Option<String>, sys: &SystemDefaults) -> Config {
    let server_url = get("AGENT_SERVER_URL").unwrap_or_else(|| "http://127.0.0.1:8080".to_string());
    // Same trailing-slash strip as the Node agent.
    let server_url = server_url.trim_end_matches('/').to_string();
    let token = get("AGENT_TOKEN").unwrap_or_default();
    let interval_ms = clamp_int(
        get("AGENT_INTERVAL_MS").as_deref(),
        5_000,
        3_600_000,
        15_000,
    ) as u64;
    let timeout_ms = clamp_int(get("AGENT_TIMEOUT_MS").as_deref(), 2_000, 120_000, 10_000) as u64;
    let retries = clamp_int(get("AGENT_RETRIES").as_deref(), 0, 10, 3) as u64;
    let smartctl_enabled = matches!(get("SMARTCTL_ENABLED").as_deref(), Some("true") | Some("1"));
    let smartctl_path = get("SMARTCTL_PATH").unwrap_or_else(|| "smartctl".to_string());
    let hostname = get("AGENT_HOSTNAME")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| sys.hostname.clone());
    Config {
        server_url,
        token,
        interval_ms,
        hostname,
        platform: sys.platform.clone(),
        arch: sys.arch.clone(),
        agent_version: sys.agent_version.clone(),
        timeout_ms,
        retries,
        smartctl_enabled,
        smartctl_path,
    }
}

/// Load the real configuration; prints the same token warning as the Node agent.
pub fn load() -> Config {
    let sys = SystemDefaults {
        hostname: os_hostname(),
        platform: map_platform(std::env::consts::OS),
        arch: map_arch(std::env::consts::ARCH),
        agent_version: format!("{}-rust", env!("CARGO_PKG_VERSION")),
    };
    let cfg = parse_config(|key| std::env::var(key).ok(), &sys);
    if cfg.token.is_empty() {
        eprintln!(
            "[agent] AGENT_TOKEN is not set; set it to the token shown when you added the host in the UI"
        );
    }
    cfg
}

/// `Number(raw)`-style clamping: unparseable → default, otherwise clamp to
/// [min, max] (negatives clamp to min, like the Node version).
fn clamp_int(raw: Option<&str>, min: i64, max: i64, default: i64) -> i64 {
    raw.and_then(|s| s.trim().parse::<i64>().ok())
        .map(|n| n.clamp(min, max))
        .unwrap_or(default)
}

fn os_hostname() -> String {
    hostname::get()
        .map(|h| h.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "unknown".to_string())
}

/// Map Rust's OS name to the backend's `process.platform` vocabulary.
pub fn map_platform(os: &str) -> String {
    match os {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
    .to_string()
}

/// Map Rust's arch name to the backend's `process.arch` vocabulary.
pub fn map_arch(arch: &str) -> String {
    match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn sys() -> SystemDefaults {
        SystemDefaults {
            hostname: "os-host".into(),
            platform: "linux".into(),
            arch: "x64".into(),
            agent_version: "1.0.0-rust".into(),
        }
    }

    fn parse(env: &[(&str, &str)]) -> Config {
        let map: HashMap<String, String> = env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        parse_config(|key| map.get(key).cloned(), &sys())
    }

    #[test]
    fn defaults_match_the_node_agent() {
        let cfg = parse(&[]);
        assert_eq!(cfg.server_url, "http://127.0.0.1:8080");
        assert_eq!(cfg.token, "");
        assert_eq!(cfg.interval_ms, 15_000);
        assert_eq!(cfg.timeout_ms, 10_000);
        assert_eq!(cfg.retries, 3);
        assert!(!cfg.smartctl_enabled);
        assert_eq!(cfg.smartctl_path, "smartctl");
        assert_eq!(cfg.hostname, "os-host");
    }

    #[test]
    fn strips_trailing_slashes_from_server_url() {
        let cfg = parse(&[("AGENT_SERVER_URL", "https://hl.example.com///")]);
        assert_eq!(cfg.server_url, "https://hl.example.com");
    }

    #[test]
    fn clamps_interval_timeout_and_retries() {
        let cfg = parse(&[
            ("AGENT_INTERVAL_MS", "1"),
            ("AGENT_TIMEOUT_MS", "999999"),
            ("AGENT_RETRIES", "-4"),
        ]);
        assert_eq!(cfg.interval_ms, 5_000);
        assert_eq!(cfg.timeout_ms, 120_000);
        assert_eq!(cfg.retries, 0);
    }

    #[test]
    fn unparseable_numbers_fall_back_to_defaults() {
        let cfg = parse(&[
            ("AGENT_INTERVAL_MS", "abc"),
            ("AGENT_TIMEOUT_MS", ""),
            ("AGENT_RETRIES", "12.7"),
        ]);
        assert_eq!(cfg.interval_ms, 15_000);
        assert_eq!(cfg.timeout_ms, 10_000);
        // 12.7 does not parse as i64 → default 3 (Node's Number('12.7') would
        // truncate to 12; an env value like that is a misconfiguration either
        // way and both behaviours are defensible — defaulting is safer).
        assert_eq!(cfg.retries, 3);
    }

    #[test]
    fn smartctl_enabled_accepts_true_and_1() {
        assert!(parse(&[("SMARTCTL_ENABLED", "true")]).smartctl_enabled);
        assert!(parse(&[("SMARTCTL_ENABLED", "1")]).smartctl_enabled);
        assert!(!parse(&[("SMARTCTL_ENABLED", "yes")]).smartctl_enabled);
        assert!(!parse(&[("SMARTCTL_ENABLED", "0")]).smartctl_enabled);
    }

    #[test]
    fn hostname_override_wins_over_os() {
        let cfg = parse(&[("AGENT_HOSTNAME", "  nas-01  ")]);
        assert_eq!(cfg.hostname, "nas-01");
        let cfg = parse(&[("AGENT_HOSTNAME", "   ")]);
        assert_eq!(cfg.hostname, "os-host");
    }

    #[test]
    fn platform_and_arch_mapping_matches_process_globals() {
        assert_eq!(map_platform("linux"), "linux");
        assert_eq!(map_platform("macos"), "darwin");
        assert_eq!(map_platform("windows"), "win32");
        assert_eq!(map_arch("x86_64"), "x64");
        assert_eq!(map_arch("aarch64"), "arm64");
        assert_eq!(map_arch("x86"), "ia32");
        assert_eq!(map_arch("arm"), "arm");
    }
}
