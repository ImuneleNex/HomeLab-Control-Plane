//! Delta tracker for cumulative counters (mirrors the Node agent's
//! `CounterTracker`): the first reading of a key establishes the baseline and
//! yields `None`, subsequent readings return the delta.

use std::collections::HashMap;

#[derive(Default)]
pub struct CounterTracker {
    prev: HashMap<String, f64>,
}

impl CounterTracker {
    /// Returns the delta since the last call for `key`, or `None` on first call.
    pub fn delta(&mut self, key: &str, value: f64) -> Option<f64> {
        let prev = self.prev.insert(key.to_string(), value);
        prev.map(|p| value - p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_call_has_no_baseline() {
        let mut t = CounterTracker::default();
        assert_eq!(t.delta("cpu:idle", 100.0), None);
    }

    #[test]
    fn subsequent_calls_return_deltas() {
        let mut t = CounterTracker::default();
        t.delta("cpu:idle", 100.0);
        assert_eq!(t.delta("cpu:idle", 250.0), Some(150.0));
        // A counter reset (reboot wrap) yields a negative delta — callers clamp.
        assert_eq!(t.delta("cpu:idle", 10.0), Some(-240.0));
    }

    #[test]
    fn keys_are_independent() {
        let mut t = CounterTracker::default();
        assert_eq!(t.delta("a", 1.0), None);
        assert_eq!(t.delta("b", 5.0), None);
        assert_eq!(t.delta("a", 3.0), Some(2.0));
        assert_eq!(t.delta("b", 5.0), Some(0.0));
    }
}
