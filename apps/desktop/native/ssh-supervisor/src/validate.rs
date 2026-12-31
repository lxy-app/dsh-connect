//! Strict parameter and path validation against option / config / shell injection.
//!
//! None of these rules rely on `--` (which OpenSSH does not consistently honor
//! for every position). Leading `-`, control characters and unsafe config-lexer
//! characters are rejected before any process is spawned.

use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use crate::error::{SupervisorError, CODE_PROFILE_INVALID};

pub const MAX_CONTROL_PATH_BYTES: usize = 90;
pub const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100; // macOS sun_path is 104.

fn has_control(value: &str) -> bool {
    value.chars().any(|c| c.is_control() || (c as u32) == 0x7f)
}

fn has_whitespace(value: &str) -> bool {
    value.chars().any(char::is_whitespace)
}

pub fn validate_target(target: &str) -> Result<(), SupervisorError> {
    if target.is_empty() || target.len() > 255 {
        return Err(SupervisorError::profile("target length invalid"));
    }
    if target.starts_with('-') {
        return Err(SupervisorError::profile("target must not start with '-'"));
    }
    if has_control(target)
        || has_whitespace(target)
        || target.contains(['"', '\'', '\\', '/', '`', '$', ';', '&', '|', '<', '>'])
    {
        return Err(SupervisorError::profile(
            "target contains forbidden characters",
        ));
    }
    Ok(())
}

pub fn validate_user(user: &str) -> Result<(), SupervisorError> {
    if user.is_empty() || user.len() > 64 {
        return Err(SupervisorError::profile("user length invalid"));
    }
    if user.starts_with('-') {
        return Err(SupervisorError::profile("user must not start with '-'"));
    }
    if !user
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err(SupervisorError::profile("user contains invalid characters"));
    }
    Ok(())
}

pub fn validate_port(port: u64) -> Result<u16, SupervisorError> {
    if !(1..=65535).contains(&port) {
        return Err(SupervisorError::profile("port must be between 1 and 65535"));
    }
    Ok(port as u16)
}

pub fn validate_attempt_id(attempt_id: &str) -> Result<(), SupervisorError> {
    validate_opaque_id(attempt_id, "attemptId")
}

pub fn validate_channel_id(channel_id: &str) -> Result<(), SupervisorError> {
    validate_opaque_id(channel_id, "channelId")
}

pub fn validate_opaque_id(value: &str, _field: &'static str) -> Result<(), SupervisorError> {
    if value.is_empty() || value.len() > 64 {
        return Err(SupervisorError::profile("identifier length invalid"));
    }
    if value.starts_with('-') || value == "." || value == ".." {
        return Err(SupervisorError::profile("identifier prefix invalid"));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(SupervisorError::profile("identifier charset invalid"));
    }
    Ok(())
}

pub fn validate_channel_handle(handle: u32) -> Result<(), SupervisorError> {
    if handle == 0 {
        return Err(SupervisorError::new(
            CODE_PROFILE_INVALID,
            "channelHandle must be >= 1",
        ));
    }
    Ok(())
}

/// Validates an absolute filesystem path (private key, askpass helper, known_hosts).
/// Spaces are allowed; NUL/control characters are always rejected.
pub fn validate_abs_path(path: &str) -> Result<(), SupervisorError> {
    if !path.starts_with('/') || path.len() > 1024 || path.starts_with('-') {
        return Err(SupervisorError::profile("path must be an absolute path"));
    }
    if has_control(path) {
        return Err(SupervisorError::profile("path contains control characters"));
    }
    Ok(())
}

/// Mirrors `quoteSshConfigValue` in `src/main/ssh/openssh-args.ts` (verified against
/// OpenSSH `-G` config lexer: `\"` and `\\` unescape inside double quotes).
pub fn quote_ssh_config_value(value: &str) -> Result<String, SupervisorError> {
    if value.is_empty() || has_control(value) || value.len() > 1024 {
        return Err(SupervisorError::profile("ssh_config value invalid"));
    }
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(format!("\"{escaped}\""))
}

pub fn build_known_hosts_value(
    system_known_hosts: &str,
    app_known_hosts: Option<&str>,
) -> Result<String, SupervisorError> {
    validate_abs_path(system_known_hosts)?;
    if system_known_hosts == "/dev/null" {
        return Err(SupervisorError::profile(
            "known_hosts must not be /dev/null",
        ));
    }
    let sys_q = quote_ssh_config_value(system_known_hosts)?;
    match app_known_hosts {
        Some(app) => {
            validate_abs_path(app)?;
            if app == "/dev/null" || app == system_known_hosts {
                return Err(SupervisorError::profile(
                    "app known_hosts invalid or duplicate",
                ));
            }
            let app_q = quote_ssh_config_value(app)?;
            Ok(format!("{sys_q} {app_q}"))
        }
        None => Ok(sys_q),
    }
}

pub fn validate_global_known_hosts(path: &str) -> Result<(), SupervisorError> {
    validate_abs_path(path)?;
    if has_whitespace(path) || path.contains(['"', '\\']) {
        return Err(SupervisorError::profile(
            "global known_hosts must not contain whitespace or quotes",
        ));
    }
    Ok(())
}

pub fn validate_remote_host(remote_host: &str) -> Result<(), SupervisorError> {
    if remote_host != "127.0.0.1" && remote_host != "::1" {
        return Err(SupervisorError::profile(
            "remoteHost must be 127.0.0.1 or ::1",
        ));
    }
    Ok(())
}

pub fn format_direct_tcpip(remote_host: &str, remote_port: u16) -> Result<String, SupervisorError> {
    validate_remote_host(remote_host)?;
    if remote_host == "::1" {
        Ok(format!("[::1]:{remote_port}"))
    } else {
        Ok(format!("{remote_host}:{remote_port}"))
    }
}

pub fn validate_askpass_capability(cap: &str) -> Result<(), SupervisorError> {
    if cap.is_empty() || cap.len() > 128 {
        return Err(SupervisorError::profile("askpassCapability length invalid"));
    }
    if !cap
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(SupervisorError::profile(
            "askpassCapability charset invalid",
        ));
    }
    Ok(())
}

pub fn validate_control_path_bytes(path: &Path) -> Result<(), SupervisorError> {
    let bytes = path.as_os_str().as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_CONTROL_PATH_BYTES || bytes.contains(&0) {
        return Err(SupervisorError::profile(
            "controlPath exceeds 90-byte limit",
        ));
    }
    Ok(())
}

pub fn validate_unix_socket_path_bytes(path: &Path) -> Result<(), SupervisorError> {
    let bytes = path.as_os_str().as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_UNIX_SOCKET_PATH_BYTES || bytes.contains(&0) {
        return Err(SupervisorError::new(
            CODE_PROFILE_INVALID,
            "unix socket path exceeds macOS sun_path limit",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_option_injection_targets_users_and_paths() {
        for bad in [
            "-oProxyCommand=touch /tmp/pwn",
            "--",
            "-F",
            "-",
            "host; touch /tmp/x",
            "host $(id)",
            "host`id`",
            "host name",
            "host\n-oProxyCommand=x",
            "host\r",
            "",
        ] {
            assert!(validate_target(bad).is_err(), "accepted bad target {bad:?}");
        }
        assert!(validate_target("dev.example.com").is_ok());
        assert!(validate_target("my-alias_1").is_ok());

        for bad in [
            "-lroot",
            "-oStrictHostKeyChecking=no",
            "root;id",
            "user name",
            "u\0",
        ] {
            assert!(validate_user(bad).is_err(), "accepted bad user {bad:?}");
        }
        assert!(validate_user("developer").is_ok());

        assert!(validate_abs_path("-i/tmp/key").is_err());
        assert!(validate_abs_path("relative/key").is_err());
        assert!(validate_abs_path("/tmp/key\n").is_err());
        assert!(validate_abs_path("/Users/test/Work Files/id_ed25519").is_ok());
    }

    #[test]
    fn validates_ports_remote_loopback_and_direct_tcpip_format() {
        assert!(validate_port(0).is_err());
        assert!(validate_port(65536).is_err());
        assert_eq!(validate_port(22).unwrap(), 22);
        assert_eq!(validate_port(65535).unwrap(), 65535);

        assert!(validate_remote_host("10.0.0.1").is_err());
        assert!(validate_remote_host("localhost").is_err());
        assert!(validate_remote_host("127.0.0.1.evil").is_err());
        assert!(validate_remote_host("[::1]").is_err());
        assert_eq!(
            format_direct_tcpip("127.0.0.1", 3080).unwrap(),
            "127.0.0.1:3080"
        );
        assert_eq!(format_direct_tcpip("::1", 3080).unwrap(), "[::1]:3080");
    }

    #[test]
    fn quotes_known_hosts_paths_like_openssh_config() {
        let val = build_known_hosts_value(
            "/Users/test/.ssh/known_hosts",
            Some("/Users/test/Library/Application Support/DSH/known_hosts"),
        )
        .unwrap();
        assert_eq!(
            val,
            "\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\""
        );

        let tricky = quote_ssh_config_value("/tmp/a b/$(touch nope)/\"x\"\\y").unwrap();
        assert_eq!(tricky, "\"/tmp/a b/$(touch nope)/\\\"x\\\"\\\\y\"");

        assert!(build_known_hosts_value("/dev/null", None).is_err());
        assert!(build_known_hosts_value("/tmp/kh", Some("/tmp/kh")).is_err());
    }

    #[test]
    fn enforces_control_path_and_socket_sun_path_bounds() {
        assert!(
            validate_control_path_bytes(Path::new(&format!("/tmp/{}", "a".repeat(85)))).is_ok()
        );
        assert!(
            validate_control_path_bytes(Path::new(&format!("/tmp/{}", "a".repeat(86)))).is_err()
        );
        assert!(
            validate_unix_socket_path_bytes(Path::new(&format!("/tmp/{}", "a".repeat(90)))).is_ok()
        );
        assert!(
            validate_unix_socket_path_bytes(Path::new(&format!("/tmp/{}", "a".repeat(101))))
                .is_err()
        );
    }

    #[test]
    fn validates_opaque_ids_against_traversal_and_dash() {
        assert!(validate_attempt_id("01JTEST-abc_123").is_ok());
        assert!(validate_attempt_id("..").is_err());
        assert!(validate_attempt_id("../escape").is_err());
        assert!(validate_attempt_id("a/b").is_err());
        assert!(validate_attempt_id("-lead").is_err());
        assert!(validate_channel_handle(0).is_err());
        assert!(validate_channel_handle(1).is_ok());
    }
}
