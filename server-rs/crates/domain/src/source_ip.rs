use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    str::FromStr,
    sync::Arc,
};

use thiserror::Error;

/// IPv4 or IPv6 CIDR block used to identify trusted reverse proxies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IpCidr {
    network: IpAddr,
    prefix: u8,
}

impl IpCidr {
    pub const fn prefix(&self) -> u8 {
        self.prefix
    }

    pub const fn network(&self) -> IpAddr {
        self.network
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, ip) {
            (IpAddr::V4(network), candidate) => {
                let IpAddr::V4(candidate) = candidate.to_canonical() else {
                    return false;
                };
                let mask = ipv4_mask(self.prefix);
                (u32::from(candidate) & mask) == (u32::from(network) & mask)
            }
            (IpAddr::V6(network), IpAddr::V6(candidate)) => {
                let mask = ipv6_mask(self.prefix);
                (u128::from(candidate) & mask) == (u128::from(network) & mask)
            }
            (IpAddr::V6(_), IpAddr::V4(_)) => false,
        }
    }
}

fn ipv4_mask(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

fn ipv6_mask(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

impl FromStr for IpCidr {
    type Err = SourceIpError;

    fn from_str(input: &str) -> Result<Self, Self::Err> {
        if input.is_empty() || input.chars().any(char::is_whitespace) {
            return Err(SourceIpError::InvalidCidr);
        }
        let (address, prefix_text) = input.split_once('/').ok_or(SourceIpError::InvalidCidr)?;
        if prefix_text.is_empty()
            || !prefix_text.bytes().all(|byte| byte.is_ascii_digit())
            || (prefix_text.len() > 1 && prefix_text.starts_with('0'))
        {
            return Err(SourceIpError::InvalidCidr);
        }
        let address = address
            .parse::<IpAddr>()
            .map_err(|_| SourceIpError::InvalidCidr)?;
        let prefix: u8 = prefix_text
            .parse()
            .map_err(|_| SourceIpError::InvalidCidr)?;
        match address {
            IpAddr::V4(value) if prefix <= 32 => {
                let masked = u32::from(value) & ipv4_mask(prefix);
                Ok(Self {
                    network: IpAddr::V4(Ipv4Addr::from(masked)),
                    prefix,
                })
            }
            IpAddr::V6(value) if prefix <= 128 => {
                let masked = u128::from(value) & ipv6_mask(prefix);
                Ok(Self {
                    network: IpAddr::V6(Ipv6Addr::from(masked)),
                    prefix,
                })
            }
            _ => Err(SourceIpError::InvalidCidr),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum SourceIpError {
    #[error("invalid IP CIDR; expected IPv4/prefix (0..=32) or IPv6/prefix (0..=128)")]
    InvalidCidr,
}

/// Resolves the effective client IP shared by rate limiters and audit records.
///
/// By default (`cidrs` empty) forwarding headers are never trusted. When the
/// direct peer is inside `cidrs`, `X-Forwarded-For` is walked right-to-left past
/// trusted proxies; malformed chains fail closed to the direct peer address.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SourceIpResolver {
    cidrs: Arc<[IpCidr]>,
}

impl SourceIpResolver {
    pub fn new(cidrs: Vec<IpCidr>) -> Self {
        Self {
            cidrs: cidrs.into(),
        }
    }

    pub fn cidrs(&self) -> &[IpCidr] {
        &self.cidrs
    }

    pub fn is_trusted(&self, ip: IpAddr) -> bool {
        !self.cidrs.is_empty() && self.cidrs.iter().any(|cidr| cidr.contains(ip))
    }

    pub fn resolve(&self, peer: IpAddr, xff_values: &[&str]) -> IpAddr {
        let peer = peer.to_canonical();
        if self.cidrs.is_empty() || !self.is_trusted(peer) || xff_values.is_empty() {
            return peer;
        }
        let combined = xff_values.join(", ");
        let mut chain = Vec::new();
        for token in combined.split(',') {
            let token = token.trim();
            if token.is_empty() {
                return peer;
            }
            match token.parse::<IpAddr>() {
                Ok(ip) => chain.push(ip.to_canonical()),
                Err(_) => return peer,
            }
        }
        let Some(mut current) = chain.pop() else {
            return peer;
        };
        for hop in chain.into_iter().rev() {
            if !self.is_trusted(current) {
                break;
            }
            current = hop;
        }
        current.to_canonical()
    }
}

#[cfg(test)]
mod tests {
    use std::{net::IpAddr, str::FromStr};

    use super::{IpCidr, SourceIpError, SourceIpResolver};

    fn ip(value: &str) -> IpAddr {
        value.parse().expect("ip")
    }

    #[test]
    fn cidr_parses_and_masks_strictly() {
        let cidr = IpCidr::from_str("10.1.2.3/8").expect("valid cidr");
        assert_eq!(cidr.network(), ip("10.0.0.0"));
        assert_eq!(cidr.prefix(), 8);
        assert!(cidr.contains(ip("10.250.1.1")));
        assert!(!cidr.contains(ip("11.0.0.1")));

        let v6 = IpCidr::from_str("2001:db8::1234/32").expect("valid v6 cidr");
        assert_eq!(v6.network(), ip("2001:db8::"));
        assert!(v6.contains(ip("2001:db8::ffff")));
        assert!(!v6.contains(ip("2001:db9::1")));
        assert!(!v6.contains(ip("10.0.0.1")));

        for invalid in [
            "",
            "127.0.0.1",
            "10.0.0.0/33",
            "2001:db8::/129",
            "10.0.0.0/-1",
            "10.0.0.0/+8",
            "10.0.0.0/08",
            "10.0.0.0/ 8",
            "10.0.0.0/8 ",
            " 10.0.0.0/8",
            "10.0.0.0/8/1",
            "/8",
            "bad/8",
        ] {
            assert_eq!(
                IpCidr::from_str(invalid),
                Err(SourceIpError::InvalidCidr),
                "expected rejection for {invalid:?}"
            );
        }
    }

    #[test]
    fn default_direct_mode_ignores_all_forwarding_headers() {
        let resolver = SourceIpResolver::default();
        assert_eq!(
            resolver.resolve(ip("203.0.113.10"), &["1.1.1.1", "10.0.0.1"]),
            ip("203.0.113.10")
        );
        assert_eq!(
            resolver.resolve(ip("127.0.0.1"), &["6.6.6.6"]),
            ip("127.0.0.1")
        );
    }

    #[test]
    fn untrusted_peer_cannot_spoof_xff_even_when_proxies_are_configured() {
        let resolver = SourceIpResolver::new(vec![
            IpCidr::from_str("10.0.0.0/8").expect("cidr"),
            IpCidr::from_str("127.0.0.1/32").expect("cidr"),
        ]);
        assert_eq!(
            resolver.resolve(ip("198.51.100.7"), &["6.6.6.6, 10.1.1.1"]),
            ip("198.51.100.7")
        );
    }

    #[test]
    fn trusted_chain_walks_right_to_left_ignoring_client_prepended_spoof() {
        let resolver = SourceIpResolver::new(vec![
            IpCidr::from_str("10.0.0.0/8").expect("cidr"),
            IpCidr::from_str("127.0.0.1/32").expect("cidr"),
        ]);
        // Client sent "6.6.6.6", edge proxy appended real client "198.51.100.9",
        // second proxy (10.0.0.2) appended first proxy IP.
        assert_eq!(
            resolver.resolve(ip("10.0.0.1"), &["6.6.6.6, 198.51.100.9, 10.0.0.2"]),
            ip("198.51.100.9")
        );
        // Single proxy overwrite.
        assert_eq!(
            resolver.resolve(ip("127.0.0.1"), &["198.51.100.42"]),
            ip("198.51.100.42")
        );
        // Multiple header lines concatenate in order.
        assert_eq!(
            resolver.resolve(ip("127.0.0.1"), &["198.51.100.42", "10.0.0.9"]),
            ip("198.51.100.42")
        );
        // All chain entries trusted -> leftmost trusted hop.
        assert_eq!(
            resolver.resolve(ip("10.0.0.1"), &["10.1.1.1, 10.1.1.2"]),
            ip("10.1.1.1")
        );
    }

    #[test]
    fn malformed_xff_fails_closed_and_ipv4_mapped_peer_matches_cidr() {
        let resolver = SourceIpResolver::new(vec![
            IpCidr::from_str("127.0.0.1/32").expect("cidr"),
            IpCidr::from_str("10.0.0.0/8").expect("cidr"),
        ]);
        for xff in [
            "not-an-ip",
            "1.2.3.4, bad",
            "1.2.3.4,",
            "",
            "1.2.3.4:8080",
            "[2001:db8::1]",
        ] {
            assert_eq!(
                resolver.resolve(ip("::ffff:127.0.0.1"), &[xff]),
                ip("127.0.0.1"),
                "expected fail-closed for {xff:?}"
            );
        }
        assert_eq!(
            resolver.resolve(ip("::ffff:127.0.0.1"), &["2001:db8::99"]),
            ip("2001:db8::99")
        );
        assert_eq!(
            resolver.resolve(ip("2001:db8::1"), &["2001:db8::99"]),
            ip("2001:db8::1")
        );
    }
}
