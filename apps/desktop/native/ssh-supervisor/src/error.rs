//! Stable error codes and supervisor errors.
//!
//! `message` strings are intentionally static and must never interpolate user
//! input, secret values, full environments, or login URLs (docs/34 §9.2).

pub const CODE_PROFILE_INVALID: &str = "profile_invalid";
pub const CODE_HOST_KEY_UNKNOWN: &str = "host_key_unknown";
pub const CODE_HOST_KEY_CHANGED: &str = "host_key_changed";
pub const CODE_DNS_FAILED: &str = "dns_failed";
pub const CODE_NETWORK_UNREACHABLE: &str = "network_unreachable";
pub const CODE_SSH_AUTH_FAILED: &str = "ssh_auth_failed";
pub const CODE_TUNNEL_START_FAILED: &str = "tunnel_start_failed";
pub const CODE_TUNNEL_LOST: &str = "tunnel_lost";
pub const CODE_SSH_CHANNEL_FAILED: &str = "ssh_channel_failed";
pub const CODE_WEB_UNREACHABLE: &str = "web_unreachable";
pub const CODE_SSH_CHANNEL_LIMIT_EXCEEDED: &str = "ssh_channel_limit_exceeded";
pub const CODE_SSH_TIMEOUT: &str = "ssh_timeout";
pub const CODE_STALE_EVENT_IGNORED: &str = "stale_event_ignored";
pub const CODE_SSH_UNKNOWN_FAILURE: &str = "ssh_unknown_failure";

// Supervisor transport / lifecycle protocol codes (mapped by Electron Main).
pub const CODE_PROTOCOL_ERROR: &str = "protocol_error";
pub const CODE_ATTEMPT_NOT_FOUND: &str = "attempt_not_found";
pub const CODE_MASTER_NOT_RUNNING: &str = "master_not_running";
pub const CODE_MASTER_NOT_READY: &str = "master_not_ready";
pub const CODE_CHANNEL_NOT_FOUND: &str = "channel_not_found";
pub const CODE_CHANNEL_ALREADY_EXISTS: &str = "channel_already_exists";
pub const CODE_MASTER_ALREADY_EXISTS: &str = "master_already_exists";
pub const CODE_CHANNEL_BRIDGE_UNAVAILABLE: &str = "channel_bridge_unavailable";
pub const CODE_SHUTDOWN_IN_PROGRESS: &str = "shutdown_in_progress";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupervisorError {
    pub code: &'static str,
    pub message: &'static str,
}

impl SupervisorError {
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }

    pub const fn profile(message: &'static str) -> Self {
        Self::new(CODE_PROFILE_INVALID, message)
    }

    pub const fn protocol(message: &'static str) -> Self {
        Self::new(CODE_PROTOCOL_ERROR, message)
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "code": self.code,
            "message": self.message,
        })
    }
}

impl std::fmt::Display for SupervisorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SupervisorError {}
