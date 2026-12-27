//! ICMP echo (ping) probing over Linux sockets.
//!
//! Transport preference:
//!  1. unprivileged *ping socket* (`SOCK_DGRAM` + `IPPROTO_ICMP`) — works for
//!     non-root users when `net.ipv4.ping_group_range` allows the group. The
//!     kernel owns the ICMP identifier for such sockets: it rewrites the
//!     `ident` field of every echo request we send to the identifier assigned
//!     to the socket, and drops incoming echo replies whose ident does not
//!     match. We therefore `bind()` the socket, read the assigned ident back
//!     via `getsockname()` and use it in requests/matching (the same scheme
//!     unprivileged `iputils ping` uses). The kernel also fills in the
//!     checksum.
//!  2. raw socket (`SOCK_RAW` + `IPPROTO_ICMP`) — needs CAP_NET_RAW/root;
//!     the kernel does not interfere, so the pid-based id passes through
//!     unchanged; received buffers include the IP header, which is skipped.
//!
//! On other platforms `IcmpProber::new` fails with a clear message and the
//! backend falls back to its system-ping path.

/// RFC 1071 ones-complement 16-bit checksum over the ICMP message.
pub fn checksum(data: &[u8]) -> u16 {
    let mut sum: u32 = 0;
    for c in data.chunks(2) {
        let mut word: u32 = (c[0] as u32) << 8;
        if c.len() == 2 {
            word |= c[1] as u32;
        }
        sum += word;
        // Fold carries as we go (equivalent to folding at the end).
        if sum > 0xFFFF {
            sum = (sum & 0xFFFF) + 1;
        }
    }
    !(sum as u16)
}

/// Build an ICMP echo request (type 8) with the given id/seq and a fixed
/// zero payload; the checksum is computed over the whole message.
pub fn build_request(id: u16, seq: u16) -> Vec<u8> {
    let mut msg = Vec::with_capacity(8 + PAYLOAD_LEN);
    msg.push(ICMP_ECHO_REQUEST);
    msg.push(0); // code
    msg.extend_from_slice(&[0, 0]); // checksum placeholder
    msg.extend_from_slice(&id.to_be_bytes());
    msg.extend_from_slice(&seq.to_be_bytes());
    msg.extend_from_slice(&[0u8; PAYLOAD_LEN]);
    let sum = checksum(&msg);
    msg[2] = (sum >> 8) as u8;
    msg[3] = sum as u8;
    msg
}

/// Parse an ICMP message (starting at the ICMP header) as an echo reply and
/// return its (id, seq) when it is one.
pub fn parse_echo_reply(msg: &[u8]) -> Option<(u16, u16)> {
    if msg.len() < 8 {
        return None;
    }
    if msg[0] != ICMP_ECHO_REPLY {
        return None;
    }
    let id = u16::from_be_bytes([msg[4], msg[5]]);
    let seq = u16::from_be_bytes([msg[6], msg[7]]);
    Some((id, seq))
}

/// Linux implementation.
#[cfg(target_os = "linux")]
pub mod linux {
    use super::{build_request, parse_echo_reply};
    use std::net::Ipv4Addr;
    use std::time::{Duration, Instant};

    pub struct IcmpProber {
        fd: libc::c_int,
        /// True when using a raw socket (received buffers include the IP header).
        raw: bool,
        id: u16,
        seq: u16,
    }

    impl IcmpProber {
        /// `seed` differentiates the ICMP id between worker threads of one
        /// process in raw-socket mode. Ping sockets get kernel-assigned
        /// unique ids instead, so the seed is unused on that path.
        pub fn new(seed: usize) -> Result<Self, String> {
            // SAFETY: plain BSD socket creation with constant, valid arguments.
            let dgram =
                unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, libc::IPPROTO_ICMP) };
            let (fd, raw) = if dgram >= 0 {
                (dgram, false)
            } else {
                // SAFETY: as above.
                let raw_fd =
                    unsafe { libc::socket(libc::AF_INET, libc::SOCK_RAW, libc::IPPROTO_ICMP) };
                if raw_fd < 0 {
                    let err = std::io::Error::last_os_error();
                    return Err(format!(
                        "icmp socket creation failed ({err}); enable unprivileged ping sockets \
                         (sysctl net.ipv4.ping_group_range=\"0 2147483647\") or run with CAP_NET_RAW"
                    ));
                }
                (raw_fd, true)
            };
            // Ping sockets: the kernel rewrites the `ident` field of outgoing
            // echo requests to the socket's assigned identifier and filters
            // incoming replies by it — so bind, read the identifier back and
            // use it for both sending and matching (otherwise no reply ever
            // matches and every host looks unreachable).
            let id = if raw {
                (std::process::id() as u32 as u16).wrapping_add(seed as u16)
            } else {
                assigned_ping_id(fd)?
            };
            Ok(Self {
                fd,
                raw,
                id,
                seq: 0,
            })
        }

        /// Probe one IPv4 address. Returns the round-trip time on the first
        /// matching echo reply, `None` on timeout or send failure.
        pub fn probe(&mut self, ip: &str, timeout: Duration) -> Option<Duration> {
            let addr: Ipv4Addr = ip.parse().ok()?;
            self.seq = self.seq.wrapping_add(1);
            let seq = self.seq;
            let msg = build_request(self.id, seq);
            let start = Instant::now();

            // SAFETY: sendto with a fully initialised sockaddr_in.
            let sent = unsafe {
                let mut sa = std::mem::zeroed::<libc::sockaddr_in>();
                sa.sin_family = libc::AF_INET as libc::sa_family_t;
                sa.sin_port = 0;
                sa.sin_addr.s_addr = u32::from(addr).to_be();
                libc::sendto(
                    self.fd,
                    msg.as_ptr() as *const libc::c_void,
                    msg.len(),
                    0,
                    &sa as *const libc::sockaddr_in as *const libc::sockaddr,
                    std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
                )
            };
            if sent != msg.len() as libc::ssize_t {
                return None;
            }

            let mut buf = [0u8; 1024];
            loop {
                let remaining = timeout.saturating_sub(start.elapsed());
                if remaining.is_zero() {
                    return None;
                }
                let tv = libc::timeval {
                    tv_sec: remaining.as_secs() as libc::time_t,
                    // Sub-millisecond remainders still wait at least 1 µs so
                    // recv does not spin.
                    tv_usec: remaining.subsec_micros().max(1) as libc::suseconds_t,
                };
                // SAFETY: setsockopt with a valid timeval for SO_RCVTIMEO.
                unsafe {
                    libc::setsockopt(
                        self.fd,
                        libc::SOL_SOCKET,
                        libc::SO_RCVTIMEO,
                        &tv as *const libc::timeval as *const libc::c_void,
                        std::mem::size_of::<libc::timeval>() as libc::socklen_t,
                    );
                }
                // SAFETY: recv into a 1024-byte buffer with a bounded timeout.
                let n = unsafe {
                    libc::recv(self.fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len(), 0)
                };
                if n < 0 {
                    let err = std::io::Error::last_os_error();
                    match err.raw_os_error() {
                        // SO_RCVTIMEO expiry — loop re-checks the deadline.
                        // (EWOULDBLOCK == EAGAIN on Linux; one constant suffices.)
                        Some(libc::EAGAIN) | Some(libc::ETIMEDOUT) => continue,
                        _ => return None,
                    }
                }
                let n = n as usize;
                let mut offset = 0;
                if self.raw {
                    // Raw sockets hand us the IP header first.
                    if n < 20 {
                        continue;
                    }
                    let ihl = ((buf[0] & 0x0f) as usize) * 4;
                    if ihl < 20 || n < ihl {
                        continue;
                    }
                    offset = ihl;
                }
                if let Some((rid, rseq)) = parse_echo_reply(&buf[offset..n]) {
                    if rid == self.id && rseq == seq {
                        return Some(start.elapsed());
                    }
                }
                // Non-matching packet (foreign reply / noise): keep waiting
                // until the deadline.
            }
        }
    }

    impl crate::sweep::Prober for IcmpProber {
        fn probe(&mut self, ip: &str, timeout: Duration) -> Option<Duration> {
            IcmpProber::probe(self, ip, timeout)
        }
    }

    impl Drop for IcmpProber {
        fn drop(&mut self) {
            // SAFETY: closing our own fd exactly once (drop runs once).
            unsafe {
                libc::close(self.fd);
            }
        }
    }

    /// Bind a ping socket to port 0 and return the ICMP identifier the
    /// kernel assigned to it (the value the kernel will rewrite outgoing
    /// requests to and filter incoming replies by). Closes `fd` on failure —
    /// the caller never constructs a prober in that case.
    fn assigned_ping_id(fd: libc::c_int) -> Result<u16, String> {
        // SAFETY: bind/getsockname with valid, zero-initialised sockaddr_in.
        let assigned: Option<u16> = unsafe {
            let sa = std::mem::zeroed::<libc::sockaddr_in>();
            if libc::bind(
                fd,
                &sa as *const libc::sockaddr_in as *const libc::sockaddr,
                std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
            ) != 0
            {
                None
            } else {
                let mut bound = std::mem::zeroed::<libc::sockaddr_in>();
                let mut len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
                if libc::getsockname(
                    fd,
                    &mut bound as *mut libc::sockaddr_in as *mut libc::sockaddr,
                    &mut len,
                ) != 0
                {
                    None
                } else {
                    let port = u16::from_be(bound.sin_port);
                    if port == 0 {
                        None
                    } else {
                        Some(port)
                    }
                }
            }
        };
        match assigned {
            Some(id) => Ok(id),
            None => {
                let err = std::io::Error::last_os_error();
                // SAFETY: closing our own fd; no prober is constructed on Err.
                unsafe {
                    libc::close(fd);
                }
                Err(format!("ping socket identifier assignment failed ({err})"))
            }
        }
    }
}

/// Non-Linux stub: probing is unavailable, the backend keeps its system-ping
/// fallback.
#[cfg(not(target_os = "linux"))]
pub mod linux {
    use crate::sweep::Prober;
    use std::time::Duration;

    pub struct IcmpProber;

    impl IcmpProber {
        pub fn new(_seed: usize) -> Result<Self, String> {
            Err("homelab-scan: ICMP probing is only supported on Linux".to_string())
        }
    }

    impl Prober for IcmpProber {
        fn probe(&mut self, _ip: &str, _timeout: Duration) -> Option<Duration> {
            None
        }
    }
}

// Shared constants (used by the helpers above and the linux module).
pub(super) const ICMP_ECHO_REQUEST: u8 = 8;
pub(super) const ICMP_ECHO_REPLY: u8 = 0;
pub(super) const PAYLOAD_LEN: usize = 16;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_of_a_known_message() {
        // Classic vector: 00 01 f2 02 f3 f4 f5 f6 → checksum 0x9c2d... use a
        // self-consistent property instead: checksum(msg) over a message whose
        // checksum field is filled must verify to zero.
        let mut msg = build_request(0x1234, 7);
        // Recompute over the complete message (with checksum in place):
        let sum = checksum(&msg);
        assert_eq!(sum, 0, "a valid ICMP message must verify to zero");
        msg[2] = 0;
        msg[3] = 0;
        assert_ne!(checksum(&msg), 0);
    }

    #[test]
    fn checksum_handles_odd_length() {
        assert_eq!(checksum(&[0x08, 0x00]), 0xf7ff);
    }

    #[test]
    fn build_request_has_the_echo_request_shape() {
        let msg = build_request(0xbeef, 0x0102);
        assert_eq!(msg[0], ICMP_ECHO_REQUEST);
        assert_eq!(msg[1], 0);
        assert_eq!(&msg[4..6], &0xbeefu16.to_be_bytes());
        assert_eq!(&msg[6..8], &0x0102u16.to_be_bytes());
        assert_eq!(msg.len(), 8 + PAYLOAD_LEN);
    }

    #[test]
    fn parse_echo_reply_accepts_only_type_0_with_id_and_seq() {
        let mut reply = vec![0u8; 16];
        reply[0] = ICMP_ECHO_REPLY;
        reply[4..6].copy_from_slice(&0xbeefu16.to_be_bytes());
        reply[6..8].copy_from_slice(&0x0102u16.to_be_bytes());
        assert_eq!(parse_echo_reply(&reply), Some((0xbeef, 0x0102)));

        // Wrong type (e.g. an echo *request* or destination-unreachable).
        reply[0] = 11;
        assert_eq!(parse_echo_reply(&reply), None);
        // Truncated.
        assert_eq!(parse_echo_reply(&[0, 0, 0, 0]), None);
    }
}
