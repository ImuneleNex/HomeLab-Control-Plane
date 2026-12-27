//! homelab-scan — raw-ICMP subnet scanner CLI.
//!
//! Standalone tool and optional backend accelerator: when the control plane
//! has `SCAN_BINARY` configured, discovery sweeps go through this binary
//! (one process for the whole subnet instead of one `ping` spawn per host)
//! and fall back to the system ping on any failure.
//!
//!   homelab-scan --cidr 192.168.1.0/24 --timeout-ms 400 --concurrency 50
//!   homelab-scan --ips 192.168.1.1,192.168.1.14 --json
//!
//! Linux only (ping/raw ICMP sockets); elsewhere it exits 2 with a message
//! and the backend keeps its system-ping path.

mod cidr;
mod icmp;
mod output;
mod sweep;

use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use clap::Parser;

use output::{ScanOutput, Summary};
use sweep::sweep;

#[derive(Parser)]
#[command(
    name = "homelab-scan",
    version,
    about = "Raw-ICMP subnet scanner for HomeLab Control Plane discovery"
)]
struct Cli {
    /// CIDR subnets to scan (repeatable; /16–/30, same guards as the backend)
    #[arg(long = "cidr", value_name = "CIDR")]
    cidrs: Vec<String>,

    /// Comma-separated explicit IPs (sidecar mode used by the backend)
    #[arg(long = "ips", value_name = "LIST", value_delimiter = ',')]
    ips: Vec<String>,

    /// Per-host probe timeout in milliseconds
    #[arg(long = "timeout-ms", default_value_t = 400)]
    timeout_ms: u64,

    /// Number of concurrent probe workers
    #[arg(long = "concurrency", default_value_t = 50)]
    concurrency: usize,

    /// Emit machine-readable JSON on stdout
    #[arg(long)]
    json: bool,
}

fn main() -> std::process::ExitCode {
    let cli = Cli::parse();
    if cli.cidrs.is_empty() && cli.ips.is_empty() {
        eprintln!("error: nothing to scan — pass --cidr and/or --ips");
        return std::process::ExitCode::from(2);
    }

    // Collect targets: CIDR expansion first, then explicit IPs; deduplicated,
    // input order preserved.
    let mut seen: HashSet<String> = HashSet::new();
    let mut targets: Vec<String> = Vec::new();
    for cidr in &cli.cidrs {
        match cidr::expand_cidr(cidr) {
            Ok(hosts) => {
                for h in hosts {
                    if seen.insert(h.clone()) {
                        targets.push(h);
                    }
                }
            }
            Err(e) => {
                eprintln!("error: {e}");
                return std::process::ExitCode::from(2);
            }
        }
    }
    for ip in &cli.ips {
        if ip.parse::<Ipv4Addr>().is_err() {
            eprintln!("error: invalid IPv4 address: {ip}");
            return std::process::ExitCode::from(2);
        }
        if seen.insert(ip.clone()) {
            targets.push(ip.clone());
        }
    }
    if targets.is_empty() {
        eprintln!("error: no hosts to scan");
        return std::process::ExitCode::from(2);
    }

    let started = Instant::now();
    match sweep(
        &targets,
        cli.concurrency,
        Duration::from_millis(cli.timeout_ms),
        icmp::linux::IcmpProber::new,
    ) {
        Ok(results) => {
            let reachable = results.iter().filter(|r| r.reachable).count();
            let out = ScanOutput {
                results: results.clone(),
                summary: Summary {
                    scanned: results.len(),
                    reachable,
                    duration_ms: started.elapsed().as_millis() as u64,
                },
            };
            if cli.json {
                println!(
                    "{}",
                    serde_json::to_string(&out).expect("ScanOutput is always serializable")
                );
            } else {
                for r in &out.results {
                    match (r.reachable, r.latency_ms) {
                        (true, Some(ms)) => println!("{:<15} reachable   {ms:>8.2} ms", r.ip),
                        _ => println!("{:<15} —", r.ip),
                    }
                }
                eprintln!(
                    "scanned {} hosts, {} reachable in {} ms",
                    out.summary.scanned, out.summary.reachable, out.summary.duration_ms
                );
            }
            std::process::ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("error: {e}");
            std::process::ExitCode::from(2)
        }
    }
}
