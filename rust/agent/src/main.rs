//! HomeLab Control Plane agent (Rust).
//!
//! Collects host metrics (CPU, memory, disks, network, load, uptime,
//! temperatures) plus optional SMART disk info and posts them to the control
//! plane's `/api/agent/metrics` endpoint. Wire-compatible drop-in for the
//! Node.js agent in `agent/` — same environment variables, same payload,
//! same event semantics — packaged as a single static-ish binary so the
//! target host does not need a Node.js runtime.
//!
//!   AGENT_SERVER_URL=https://homelab.example.com \
//!   AGENT_TOKEN=<token from the UI> \
//!   ./homelab-agent

mod client;
mod collect;
mod config;
mod counter;
mod model;
mod sysmetrics;

use std::time::Duration;

use client::ApiClient;
use collect::CollectCtx;
use model::AgentPayload;

#[tokio::main]
async fn main() {
    let cfg = config::load();
    let client = match ApiClient::new(&cfg.server_url, &cfg.token, cfg.timeout_ms, cfg.retries) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[agent] fatal: {e}");
            std::process::exit(1);
        }
    };

    println!(
        "[agent] starting v{} on {} ({}/{}) -> {} every {}ms",
        cfg.agent_version, cfg.hostname, cfg.platform, cfg.arch, cfg.server_url, cfg.interval_ms
    );

    let _ = client.post_event("info", "Агент запущен").await;

    let mut ctx = CollectCtx::new();
    let mut consecutive_failures: u32 = 0;
    let mut started = false;

    // Interval tick with Delay behaviour: a slow cycle (huge SMART scans,
    // unreachable server with retries) must not stack ticks — missed ticks
    // are skipped instead of bursting against the server's rate limit once
    // it comes back (same guarantee as the Node agent's `ticking` guard).
    let mut ticker = tokio::time::interval(Duration::from_millis(cfg.interval_ms));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = ticker.tick() => {
                let t0 = std::time::Instant::now();
                let collected = collect::collect(&mut ctx, &cfg).await;
                let payload = AgentPayload {
                    hostname: cfg.hostname.clone(),
                    platform: cfg.platform.clone(),
                    arch: cfg.arch.clone(),
                    agent_version: cfg.agent_version.clone(),
                    metrics: collected.samples,
                    storage: collected.storage,
                };
                match client.post_metrics(&payload).await {
                    Ok(_res) => {
                        consecutive_failures = 0;
                        if !started {
                            started = true;
                            println!("[agent] first report ok ({} metrics)", payload.metrics.len());
                        } else {
                            println!(
                                "[agent] reported {} metrics in {}ms",
                                payload.metrics.len(),
                                t0.elapsed().as_millis()
                            );
                        }
                        if !collected.warnings.is_empty() {
                            eprintln!("[agent] warnings: {}", collected.warnings.join("; "));
                        }
                    }
                    Err(message) => {
                        consecutive_failures += 1;
                        eprintln!("[agent] report failed (attempt {consecutive_failures}): {message}");
                        // Report degradation once at the start of a failure streak.
                        if consecutive_failures == 1 {
                            let _ = client
                                .post_event(
                                    "warning",
                                    &format!("Агент не может достучаться до сервера: {message}"),
                                )
                                .await;
                        }
                        if consecutive_failures >= 3 {
                            let _ = client
                                .post_event(
                                    "critical",
                                    &format!("Агент потерял связь ({consecutive_failures} ошибок подряд)"),
                                )
                                .await;
                            consecutive_failures = 0;
                        }
                    }
                }
            }
            signal = shutdown_signal() => {
                println!("[agent] received {signal}, exiting");
                break;
            }
        }
    }
}

/// Resolves on Ctrl-C (SIGINT) or SIGTERM; returns the signal name for the log.
async fn shutdown_signal() -> &'static str {
    let ctrl_c = async {
        if tokio::signal::ctrl_c().await.is_ok() {
            "SIGINT"
        } else {
            std::future::pending().await
        }
    };
    #[cfg(unix)]
    {
        let terminate = async {
            use tokio::signal::unix::{signal, SignalKind};
            match signal(SignalKind::terminate()) {
                Ok(mut s) => {
                    s.recv().await;
                    "SIGTERM"
                }
                Err(_) => std::future::pending().await,
            }
        };
        tokio::select! {
            name = ctrl_c => name,
            name = terminate => name,
        }
    }
    #[cfg(not(unix))]
    {
        ctrl_c.await
    }
}
