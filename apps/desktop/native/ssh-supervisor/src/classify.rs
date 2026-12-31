//! Bounded stderr ring buffer and conservative OpenSSH error classification.
//!
//! Raw stderr is never put into responses or events; only stable error codes and
//! numeric exit/signal codes leave the supervisor (docs/34 §5.6 and §9).

use std::collections::VecDeque;

use crate::error::{
    CODE_DNS_FAILED, CODE_HOST_KEY_CHANGED, CODE_HOST_KEY_UNKNOWN, CODE_NETWORK_UNREACHABLE,
    CODE_SSH_AUTH_FAILED, CODE_SSH_CHANNEL_FAILED, CODE_SSH_TIMEOUT, CODE_SSH_UNKNOWN_FAILURE,
    CODE_WEB_UNREACHABLE,
};

pub const DEFAULT_STDERR_CAP: usize = 8192;

#[derive(Debug)]
pub struct StderrRing {
    data: VecDeque<u8>,
    cap: usize,
}

impl Default for StderrRing {
    fn default() -> Self {
        Self::new(DEFAULT_STDERR_CAP)
    }
}

impl StderrRing {
    pub fn new(cap: usize) -> Self {
        Self {
            data: VecDeque::with_capacity(cap.min(1024)),
            cap,
        }
    }

    pub fn push_slice(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.data.len() >= self.cap {
                self.data.pop_front();
            }
            self.data.push_back(b);
        }
    }

    pub fn len(&self) -> usize {
        self.data.len()
    }

    pub fn is_empty(&self) -> bool {
        self.data.is_empty()
    }

    /// Lowercase text with control bytes replaced by spaces for safe matching.
    pub fn normalized_lowercase(&self) -> String {
        let bytes: Vec<u8> = self.data.iter().copied().collect();
        String::from_utf8_lossy(&bytes)
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .to_lowercase()
    }
}

/// Extracts `N` from `Master running (pid=N)` regardless of CR/LF or surrounding text.
pub fn parse_master_pid(output: &str) -> Option<u32> {
    const NEEDLE: &str = "Master running (pid=";
    for (idx, _) in output.match_indices(NEEDLE) {
        let rest = &output[idx + NEEDLE.len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() || !rest[digits.len()..].starts_with(')') {
            continue;
        }
        if let Ok(pid) = digits.parse::<u32>() {
            if pid > 0 {
                return Some(pid);
            }
        }
    }
    None
}

fn is_host_key_changed(text: &str) -> bool {
    text.contains("remote host identification has changed")
        || text.contains("host key has changed")
        || (text.contains("offending") && text.contains("key"))
}

fn is_host_key_unknown(text: &str) -> bool {
    text.contains("host key verification failed")
        || text.contains("authenticity of host")
        || text.contains("host key is not known")
        || (text.contains("no ") && text.contains("host key is known"))
}

fn is_dns_failed(text: &str) -> bool {
    text.contains("could not resolve hostname")
        || text.contains("name or service not known")
        || text.contains("nodename nor servname")
        || text.contains("temporary failure in name resolution")
}

fn is_network_unreachable(text: &str) -> bool {
    text.contains("network is unreachable")
        || text.contains("no route to host")
        || text.contains("network is down")
}

fn is_timeout(text: &str) -> bool {
    text.contains("timed out") || text.contains("connection timeout")
}

fn is_auth_failed(text: &str) -> bool {
    text.contains("permission denied")
        || text.contains("authentication failed")
        || text.contains("too many authentication failures")
}

pub fn classify_master_error(ring: &StderrRing) -> &'static str {
    let text = ring.normalized_lowercase();
    if is_host_key_changed(&text) {
        return CODE_HOST_KEY_CHANGED;
    }
    if is_host_key_unknown(&text) {
        return CODE_HOST_KEY_UNKNOWN;
    }
    if is_dns_failed(&text) {
        return CODE_DNS_FAILED;
    }
    if is_network_unreachable(&text) {
        return CODE_NETWORK_UNREACHABLE;
    }
    if is_timeout(&text) {
        return CODE_SSH_TIMEOUT;
    }
    if is_auth_failed(&text) {
        return CODE_SSH_AUTH_FAILED;
    }
    // Conservative per docs/34 §9.1: do not guess network/auth from generic text.
    CODE_SSH_UNKNOWN_FAILURE
}

pub fn classify_channel_error(
    ring: &StderrRing,
    code: Option<i32>,
    stopped: bool,
) -> Option<&'static str> {
    if code == Some(0) || stopped {
        return None;
    }
    let text = ring.normalized_lowercase();
    // A single -W failing to reach remote DSH is `web_unreachable` / degraded and
    // must NOT be treated as Master failure (docs/34 §5.1.1).
    if text.contains("connection refused")
        || text.contains("administratively prohibited")
        || text.contains("open failed")
        || text.contains("connect failed")
    {
        return Some(CODE_WEB_UNREACHABLE);
    }
    if is_host_key_changed(&text) {
        return Some(CODE_HOST_KEY_CHANGED);
    }
    if is_host_key_unknown(&text) {
        return Some(CODE_HOST_KEY_UNKNOWN);
    }
    if is_dns_failed(&text) {
        return Some(CODE_DNS_FAILED);
    }
    if is_network_unreachable(&text) {
        return Some(CODE_NETWORK_UNREACHABLE);
    }
    if is_timeout(&text) {
        return Some(CODE_SSH_TIMEOUT);
    }
    if is_auth_failed(&text) {
        return Some(CODE_SSH_AUTH_FAILED);
    }
    Some(CODE_SSH_CHANNEL_FAILED)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ring_of(s: &str) -> StderrRing {
        let mut r = StderrRing::new(256);
        r.push_slice(s.as_bytes());
        r
    }

    #[test]
    fn ring_is_bounded_and_keeps_tail() {
        let mut r = StderrRing::new(16);
        r.push_slice(b"0123456789abcdefghijklmnopqrstuv");
        assert_eq!(r.len(), 16);
        assert_eq!(r.normalized_lowercase(), "ghijklmnopqrstuv");
    }

    #[test]
    fn classifies_stable_codes_without_leaking_raw_stderr() {
        assert_eq!(
            classify_master_error(&ring_of("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!")),
            CODE_HOST_KEY_CHANGED
        );
        assert_eq!(
            classify_master_error(&ring_of("Host key verification failed.\r\n")),
            CODE_HOST_KEY_UNKNOWN
        );
        assert_eq!(
            classify_master_error(&ring_of("Permission denied (publickey,password).")),
            CODE_SSH_AUTH_FAILED
        );
        assert_eq!(
            classify_master_error(&ring_of(
                "ssh: Could not resolve hostname foo: nodename nor servname"
            )),
            CODE_DNS_FAILED
        );
        assert_eq!(
            classify_master_error(&ring_of(
                "ssh: connect to host x port 22: Network is unreachable"
            )),
            CODE_NETWORK_UNREACHABLE
        );
        assert_eq!(
            classify_master_error(&ring_of("Connection timed out during banner exchange")),
            CODE_SSH_TIMEOUT
        );
        assert_eq!(
            classify_master_error(&ring_of("some totally unrecognised secret=abc")),
            CODE_SSH_UNKNOWN_FAILURE
        );

        assert_eq!(
            classify_channel_error(
                &ring_of("channel 0: open failed: connect failed: Connection refused"),
                Some(255),
                false
            ),
            Some(CODE_WEB_UNREACHABLE)
        );
        assert_eq!(
            classify_channel_error(&ring_of("anything"), Some(15), true),
            None
        );
        assert_eq!(classify_channel_error(&ring_of(""), Some(0), false), None);
    }

    #[test]
    fn parses_master_pid_strictly() {
        assert_eq!(
            parse_master_pid("Master running (pid=1234)\r\n"),
            Some(1234)
        );
        assert_eq!(
            parse_master_pid("debug noise\nMaster running (pid=42)\n"),
            Some(42)
        );
        assert_eq!(parse_master_pid("Master running (pid=)"), None);
        assert_eq!(parse_master_pid("Master running (pid=0)"), None);
        assert_eq!(parse_master_pid("Master running (pid=abc)"), None);
        assert_eq!(parse_master_pid("Master exited"), None);
    }
}
