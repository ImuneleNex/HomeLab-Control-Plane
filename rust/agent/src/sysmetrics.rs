//! Thin wrapper around the `sysinfo` crate so all of its API usage stays in
//! one small place. CPU/memory are cross-platform (mirroring the Node agent's
//! `os.*` calls); load and uptime are read fresh from the OS on every call.
//! Network counters and temperatures are read from /proc and /sys directly
//! (see collect.rs), Linux-only like the Node agent.
//!
//! Pinned against sysinfo 0.34.x API (`global_cpu_usage`, static
//! `load_average`/`uptime`, `available_memory`).

use sysinfo::System;

pub struct SysMetrics {
    sys: System,
}

impl SysMetrics {
    /// Create the system snapshot and take a baseline refresh so the very
    /// first tick already has valid CPU deltas (the Node agent achieves the
    /// same with its CounterTracker warm-up).
    pub fn new() -> Self {
        let mut sys = System::new_all();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        Self { sys }
    }

    /// Refresh everything the collectors need. Call once per tick.
    pub fn refresh(&mut self) {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
    }

    /// Average CPU usage percent since the previous refresh.
    pub fn cpu_percent(&self) -> f64 {
        self.sys.global_cpu_usage() as f64
    }

    pub fn total_memory(&self) -> u64 {
        self.sys.total_memory()
    }

    /// Memory available to applications (MemAvailable on Linux — the same
    /// value Node's `os.freemem()` reports there).
    pub fn available_memory(&self) -> u64 {
        self.sys.available_memory()
    }

    /// 1-minute load average (read fresh from the OS).
    pub fn load_avg_1m(&self) -> f64 {
        System::load_average().one
    }

    /// System uptime in seconds (read fresh from the OS).
    pub fn uptime_seconds(&self) -> u64 {
        System::uptime()
    }
}
