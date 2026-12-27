//! Bounded-concurrency sweep over a list of IPs.
//!
//! Mirrors `PingProbe.sweep` in the backend: worker threads pull indices from
//! a shared cursor (dynamic load balancing — a slow host blocks only its own
//! worker), every IP gets exactly one result, and results come back in input
//! order. The prober is abstracted behind a trait so the orchestration is
//! unit-testable without real sockets.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

/// One probe: returns the round-trip time when the host answered in time.
pub trait Prober {
    fn probe(&mut self, ip: &str, timeout: Duration) -> Option<Duration>;
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub ip: String,
    pub reachable: bool,
    pub latency_ms: Option<f64>,
}

/// Sweep `ips` with at most `concurrency` workers. `make_prober` receives the
/// worker index (0-based) and is called once per worker — it may fail (e.g.
/// socket permissions), in which case the whole sweep fails with that message.
pub fn sweep<P, F>(
    ips: &[String],
    concurrency: usize,
    timeout: Duration,
    make_prober: F,
) -> Result<Vec<ProbeResult>, String>
where
    F: Fn(usize) -> Result<P, String> + Sync,
    P: Prober,
{
    if ips.is_empty() {
        return Ok(Vec::new());
    }
    let workers = concurrency.max(1).min(ips.len());
    let next = AtomicUsize::new(0);
    let results: Mutex<Vec<(usize, ProbeResult)>> = Mutex::new(Vec::with_capacity(ips.len()));
    let errors: Mutex<Vec<String>> = Mutex::new(Vec::new());
    // Pre-made shared handles: every capture below is a `Copy` reference, so
    // the `move` closures copy these handles and never move the factory `F`
    // or the loop variable. Scoped threads join before `sweep` returns.
    let (next_ref, results_ref, errors_ref, factory_ref) = (&next, &results, &errors, &make_prober);

    std::thread::scope(|scope| {
        for w in 0..workers {
            scope.spawn(move || {
                let mut prober = match factory_ref(w) {
                    Ok(p) => p,
                    Err(e) => {
                        errors_ref.lock().unwrap().push(e);
                        return;
                    }
                };
                loop {
                    let i = next_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= ips.len() {
                        break;
                    }
                    let ip = &ips[i];
                    let latency = prober.probe(ip, timeout);
                    let result = ProbeResult {
                        ip: ip.clone(),
                        reachable: latency.is_some(),
                        // Round to microseconds so the JSON stays readable.
                        latency_ms: latency
                            .map(|d| (d.as_secs_f64() * 1_000_000.0).round() / 1000.0),
                    };
                    results_ref.lock().unwrap().push((i, result));
                }
            });
        }
    });

    if let Some(first) = errors.into_inner().map_err(|_| "worker panicked")?.first() {
        return Err(first.clone());
    }
    let mut indexed = results.into_inner().map_err(|_| "worker panicked")?;
    indexed.sort_by_key(|(i, _)| *i);
    Ok(indexed.into_iter().map(|(_, r)| r).collect())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    struct FakeProber {
        reachable: HashSet<String>,
        seed: usize,
    }

    impl Prober for FakeProber {
        fn probe(&mut self, ip: &str, _timeout: Duration) -> Option<Duration> {
            if self.reachable.contains(ip) {
                // Deterministic, seed-dependent latency so tests can assert
                // that every worker contributed.
                Some(Duration::from_secs_f64(0.001 * (self.seed as f64 + 1.0)))
            } else {
                None
            }
        }
    }

    fn ips(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn returns_every_ip_in_input_order_with_correct_reachability() {
        let targets = ips(&["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4", "10.0.0.5"]);
        let alive: HashSet<String> = ["10.0.0.2", "10.0.0.5"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let out = sweep(&targets, 3, Duration::from_millis(50), |seed| {
            Ok(FakeProber {
                reachable: alive.clone(),
                seed,
            })
        })
        .expect("sweep ok");
        assert_eq!(out.len(), 5);
        let got: Vec<(&str, bool)> = out.iter().map(|r| (r.ip.as_str(), r.reachable)).collect();
        assert_eq!(
            got,
            vec![
                ("10.0.0.1", false),
                ("10.0.0.2", true),
                ("10.0.0.3", false),
                ("10.0.0.4", false),
                ("10.0.0.5", true),
            ]
        );
        assert!(out[1].latency_ms.is_some());
        assert_eq!(out[0].latency_ms, None);
    }

    #[test]
    fn empty_input_yields_empty_output() {
        let out = sweep(&[], 4, Duration::from_millis(10), |_| {
            Ok(FakeProber {
                reachable: HashSet::new(),
                seed: 0,
            })
        })
        .unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn concurrency_above_host_count_is_clamped_but_harmless() {
        let targets = ips(&["10.0.0.1", "10.0.0.2"]);
        let out = sweep(&targets, 999, Duration::from_millis(10), |seed| {
            Ok(FakeProber {
                reachable: HashSet::new(),
                seed,
            })
        })
        .unwrap();
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn prober_factory_failure_fails_the_whole_sweep() {
        // Two IPs → two workers (seeds 0 and 1); the seed-1 factory fails.
        let targets = ips(&["10.0.0.1", "10.0.0.2"]);
        let err = sweep(&targets, 2, Duration::from_millis(10), |seed| {
            if seed == 1 {
                Err("icmp socket creation failed".to_string())
            } else {
                Ok(FakeProber {
                    reachable: HashSet::new(),
                    seed,
                })
            }
        })
        .expect_err("must fail");
        assert!(err.contains("icmp socket"));
    }
}
