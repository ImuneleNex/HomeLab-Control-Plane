//! IPv4 CIDR expansion — a port of `backend/src/discovery/ping.ts`'s
//! `expandCidr` with the same guards (P2.23): prefixes /16–/30 only, network
//! and broadcast addresses excluded, strict octet validation (no leading
//! zeros, 0–255).

/// Expand a CIDR (IPv4) into its usable host list (network & broadcast
/// excluded), identical to the backend's expandCidr.
pub fn expand_cidr(cidr: &str) -> Result<Vec<String>, String> {
    let (ip_part, prefix_part) = cidr
        .split_once('/')
        .ok_or_else(|| format!("invalid CIDR: {cidr}"))?;
    let prefix: u32 = prefix_part
        .trim()
        .parse()
        .map_err(|_| format!("invalid CIDR: {cidr}"))?;
    if !(16..=30).contains(&prefix) {
        return Err(format!("unsupported prefix /{prefix} (supported /16–/30)"));
    }
    let octets: Vec<&str> = ip_part.split('.').collect();
    if octets.len() != 4 {
        return Err(format!("invalid CIDR: {cidr}"));
    }
    let mut base: u32 = 0;
    for (i, o) in octets.iter().enumerate() {
        // Strict octet: 1–3 ascii digits, no leading zeros (unless "0"), 0–255.
        if o.is_empty() || o.len() > 3 || !o.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("invalid CIDR: {cidr}"));
        }
        if o.len() > 1 && o.starts_with('0') {
            return Err(format!("invalid CIDR: {cidr}"));
        }
        let v: u32 = o.parse().map_err(|_| format!("invalid CIDR: {cidr}"))?;
        if v > 255 {
            return Err(format!("invalid CIDR: {cidr}"));
        }
        base |= v << (24 - 8 * i);
    }
    let shift = 32 - prefix;
    let masked = (base >> shift) << shift;
    let count: u32 = 1u32 << shift;
    let mut hosts = Vec::with_capacity(count.saturating_sub(2) as usize);
    for i in 1..count.saturating_sub(1) {
        hosts.push(u32_to_ip(masked + i));
    }
    Ok(hosts)
}

pub fn u32_to_ip(int: u32) -> String {
    format!(
        "{}.{}.{}.{}",
        (int >> 24) & 255,
        (int >> 16) & 255,
        (int >> 8) & 255,
        int & 255
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_a_30_to_two_usable_hosts() {
        // Mirrors backend test/unit/ping.test.ts
        assert_eq!(
            expand_cidr("192.168.1.0/30").unwrap(),
            vec!["192.168.1.1", "192.168.1.2"]
        );
    }

    #[test]
    fn expands_24_to_254_hosts() {
        let hosts = expand_cidr("10.0.0.0/24").unwrap();
        assert_eq!(hosts.len(), 254);
        assert_eq!(hosts.first().map(String::as_str), Some("10.0.0.1"));
        assert_eq!(hosts.last().map(String::as_str), Some("10.0.0.254"));
    }

    #[test]
    fn rejects_invalid_input() {
        assert!(expand_cidr("nope").is_err());
        assert!(expand_cidr("192.168.1.0/31").is_err());
        assert!(expand_cidr("192.168.1.0/7").is_err());
        assert!(expand_cidr("192.168.1.0/").is_err());
        assert!(expand_cidr("192.168.1/24").is_err());
        assert!(expand_cidr("256.1.1.1/24").is_err());
        assert!(expand_cidr("192.168.01.1/24").is_err()); // leading zero (backend regex parity)
    }

    #[test]
    fn rejects_scans_that_would_expand_to_millions_of_hosts() {
        // P2.23 parity: /15 and /8 must fail with a message naming the /16 floor.
        for bad in ["192.168.0.0/15", "10.0.0.0/8"] {
            let err = expand_cidr(bad).unwrap_err();
            assert!(
                err.contains("/16"),
                "message should mention the /16 floor: {err}"
            );
        }
        // /16 itself remains valid (65534 hosts).
        assert_eq!(expand_cidr("10.0.0.0/16").unwrap().len(), 65_534);
    }

    #[test]
    fn round_trips_ip_conversions() {
        assert_eq!(
            "192.168.1.1"
                .parse::<std::net::Ipv4Addr>()
                .ok()
                .map(u32::from),
            Some(3_232_235_777)
        );
        assert_eq!(u32_to_ip(3_232_235_777), "192.168.1.1");
    }
}
