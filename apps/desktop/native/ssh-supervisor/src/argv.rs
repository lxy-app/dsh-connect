//! Fixed OpenSSH argv and environment builders (never a shell).
//!
//! Argument order intentionally mirrors `src/main/ssh/openssh-args.ts` so the
//! pure TS reference and the native supervisor agree byte-for-byte.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::OsStrExt;

use crate::error::SupervisorError;
use crate::validate::{
    build_known_hosts_value, format_direct_tcpip, validate_abs_path, validate_global_known_hosts,
    validate_port, validate_target, validate_user, MAX_UNIX_SOCKET_PATH_BYTES,
};

pub const DEFAULT_SSH_PATH: &str = "/usr/bin/ssh";
pub const FIXED_SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMethod {
    Agent,
    PrivateKey,
    Password,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MasterAuthMode {
    Batch,
    Interactive,
}

#[derive(Debug, Clone)]
pub struct MasterAuth {
    pub method: AuthMethod,
    pub mode: MasterAuthMode,
    pub askpass_path: Option<String>,
    pub askpass_capability: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ConnectionSpec {
    pub target: String,
    pub user: Option<String>,
    pub port: u16,
    pub private_key_path: Option<String>,
    pub system_known_hosts: String,
    pub app_known_hosts: Option<String>,
    pub global_known_hosts: String,
}

impl ConnectionSpec {
    #[allow(clippy::too_many_arguments)]
    pub fn validated(
        target: &str,
        user: Option<&str>,
        port: u64,
        private_key_path: Option<&str>,
        system_known_hosts: &str,
        app_known_hosts: Option<&str>,
        global_known_hosts: &str,
        allow_private_key: bool,
    ) -> Result<Self, SupervisorError> {
        validate_target(target)?;
        if let Some(u) = user {
            validate_user(u)?;
        }
        let port = validate_port(port)?;
        if let Some(k) = private_key_path {
            validate_abs_path(k)?;
            if !allow_private_key {
                return Err(SupervisorError::profile(
                    "privateKeyPath requires private_key auth",
                ));
            }
        }
        // Validate known_hosts quoting up front.
        build_known_hosts_value(system_known_hosts, app_known_hosts)?;
        validate_global_known_hosts(global_known_hosts)?;
        Ok(Self {
            target: target.to_owned(),
            user: user.map(str::to_owned),
            port,
            private_key_path: private_key_path.map(str::to_owned),
            system_known_hosts: system_known_hosts.to_owned(),
            app_known_hosts: app_known_hosts.map(str::to_owned),
            global_known_hosts: global_known_hosts.to_owned(),
        })
    }

    pub fn user_known_hosts_option(&self) -> Result<String, SupervisorError> {
        build_known_hosts_value(&self.system_known_hosts, self.app_known_hosts.as_deref())
    }
}

fn append_target_options(args: &mut Vec<String>, spec: &ConnectionSpec) {
    if let Some(user) = &spec.user {
        args.push("-l".to_owned());
        args.push(user.clone());
    }
    args.push("-p".to_owned());
    args.push(spec.port.to_string());
    if let Some(key) = &spec.private_key_path {
        args.push("-i".to_owned());
        args.push(key.clone());
    }
}

fn append_common_options(
    args: &mut Vec<String>,
    spec: &ConnectionSpec,
) -> Result<(), SupervisorError> {
    let kh = spec.user_known_hosts_option()?;
    for entry in [
        "-o".to_owned(),
        "UpdateHostKeys=no".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=yes".to_owned(),
        "-o".to_owned(),
        format!("UserKnownHostsFile={kh}"),
        "-o".to_owned(),
        format!("GlobalKnownHostsFile={}", spec.global_known_hosts),
        "-o".to_owned(),
        "CheckHostIP=no".to_owned(),
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "-o".to_owned(),
        "Tunnel=no".to_owned(),
        "-o".to_owned(),
        "ForwardAgent=no".to_owned(),
        "-o".to_owned(),
        "ForwardX11=no".to_owned(),
        "-o".to_owned(),
        "PermitLocalCommand=no".to_owned(),
        "-o".to_owned(),
        "RemoteCommand=none".to_owned(),
    ] {
        args.push(entry);
    }
    Ok(())
}

/// Master arguments AFTER the executable (`/usr/bin/ssh`). Fixed, no shell, no `-f`,
/// no `-L`, no `-R`, no `-D`, explicit `BatchMode` and `ControlPersist=no`.
pub fn build_master_args(
    spec: &ConnectionSpec,
    control_path: &str,
    auth_mode: MasterAuthMode,
) -> Result<Vec<String>, SupervisorError> {
    let mut args: Vec<String> = ["-M", "-N", "-T", "-a", "-x"]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    append_target_options(&mut args, spec);
    args.push("-S".to_owned());
    args.push(control_path.to_owned());
    args.push("-o".to_owned());
    args.push("ControlMaster=yes".to_owned());
    args.push("-o".to_owned());
    args.push("ControlPersist=no".to_owned());
    append_common_options(&mut args, spec)?;
    match auth_mode {
        MasterAuthMode::Batch => {
            args.push("-o".to_owned());
            args.push("BatchMode=yes".to_owned());
            args.push("-o".to_owned());
            args.push("NumberOfPasswordPrompts=0".to_owned());
        }
        MasterAuthMode::Interactive => {
            args.push("-o".to_owned());
            args.push("BatchMode=no".to_owned());
            args.push("-o".to_owned());
            args.push("NumberOfPasswordPrompts=1".to_owned());
        }
    }
    for s in [
        "ServerAliveInterval=15",
        "ServerAliveCountMax=3",
        "TCPKeepAlive=yes",
    ] {
        args.push("-o".to_owned());
        args.push(s.to_owned());
    }
    args.push(spec.target.clone());
    Ok(args)
}

/// `-W` channel (slave) arguments AFTER the executable.
/// Always `BatchMode=yes` and `NumberOfPasswordPrompts=0`; carries full target,
/// user, port, private key reference and known_hosts so that even a tiny TOCTOU
/// ControlPath fallback direct-connect can only reach the same strictly verified
/// sshd in non-interactive batch mode.
pub fn build_channel_args(
    spec: &ConnectionSpec,
    control_path: &str,
    remote_host: &str,
    remote_port: u16,
) -> Result<Vec<String>, SupervisorError> {
    let forward = format_direct_tcpip(remote_host, remote_port)?;
    let mut args: Vec<String> = vec!["-T".to_owned()];
    append_target_options(&mut args, spec);
    args.push("-S".to_owned());
    args.push(control_path.to_owned());
    for entry in [
        "-o".to_owned(),
        "ControlMaster=no".to_owned(),
        "-o".to_owned(),
        format!("ControlPath={control_path}"),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "NumberOfPasswordPrompts=0".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=5".to_owned(),
    ] {
        args.push(entry);
    }
    append_common_options(&mut args, spec)?;
    args.push("-W".to_owned());
    args.push(forward);
    args.push(spec.target.clone());
    Ok(args)
}

/// `ssh -O check` arguments AFTER the executable (local mux query only).
pub fn build_master_check_args(
    spec: &ConnectionSpec,
    control_path: &str,
) -> Result<Vec<String>, SupervisorError> {
    let mut args: Vec<String> = vec!["-T".to_owned()];
    append_target_options(&mut args, spec);
    args.push("-S".to_owned());
    args.push(control_path.to_owned());
    for s in [
        "BatchMode=yes",
        "NumberOfPasswordPrompts=0",
        "ConnectTimeout=5",
    ] {
        args.push("-o".to_owned());
        args.push(s.to_owned());
    }
    args.push("-O".to_owned());
    args.push("check".to_owned());
    args.push(spec.target.clone());
    Ok(args)
}

/// Whitelisted child environment matching `buildOpenSshEnvironment` in TS.
///
/// - `PATH` is always fixed to the system directories, never inherited from Electron.
/// - Model keys, `DSH_*` tokens and arbitrary Electron variables are never copied.
/// - `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE` appear ONLY for a master explicitly
///   given `askpass` (interactive mode). Slaves never receive them.
/// - `DSH_SSH_ASKPASS_SOCKET` is read only from the supervisor's own `parent_env`
///   and forwarded ONLY to that interactive master (`is_master && askpass.is_some()`).
///   Batch/agent masters and every `-W` slave explicitly strip it, along with
///   `DSH_SSH_ASKPASS_CAPABILITY`.
pub fn build_openssh_env(
    parent_env: &[(OsString, OsString)],
    is_master: bool,
    askpass: Option<(&str, Option<&str>)>,
) -> Vec<(OsString, OsString)> {
    let mut map: BTreeMap<OsString, OsString> = BTreeMap::new();
    map.insert(OsString::from("PATH"), OsString::from(FIXED_SYSTEM_PATH));

    const ALLOWED: [&str; 8] = [
        "HOME",
        "SSH_AUTH_SOCK",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TMPDIR",
        "USER",
        "LOGNAME",
    ];
    for (k, v) in parent_env {
        if let Some(ks) = k.to_str() {
            if ALLOWED.contains(&ks) {
                let vs = v.as_os_str().as_encoded_bytes();
                if !vs.is_empty() && !vs.iter().any(|b| *b < 0x20 || *b == 0x7f) {
                    map.insert(k.clone(), v.clone());
                }
            }
        }
    }

    // Explicitly strip any inherited askpass keys first.
    map.remove(OsStr::new("SSH_ASKPASS"));
    map.remove(OsStr::new("SSH_ASKPASS_REQUIRE"));
    map.remove(OsStr::new("DSH_SSH_ASKPASS_CAPABILITY"));
    map.remove(OsStr::new("DSH_SSH_ASKPASS_SOCKET"));

    if is_master {
        if let Some((helper, capability)) = askpass {
            map.insert(OsString::from("SSH_ASKPASS"), OsString::from(helper));
            map.insert(
                OsString::from("SSH_ASKPASS_REQUIRE"),
                OsString::from("force"),
            );
            if let Some(cap) = capability {
                map.insert(
                    OsString::from("DSH_SSH_ASKPASS_CAPABILITY"),
                    OsString::from(cap),
                );
            }
            // Private askpass bridge UDS path comes only from the supervisor's
            // own environment and only goes to an interactive Askpass master.
            for (k, v) in parent_env {
                if k.as_os_str() == OsStr::new("DSH_SSH_ASKPASS_SOCKET")
                    && valid_askpass_socket_env_value(v)
                {
                    map.insert(
                        OsString::from("DSH_SSH_ASKPASS_SOCKET"),
                        v.as_os_str().to_os_string(),
                    );
                }
            }
        }
    }

    // Double-check strip for non-interactive masters and every slave.
    if !is_master || askpass.is_none() {
        map.remove(OsStr::new("SSH_ASKPASS"));
        map.remove(OsStr::new("SSH_ASKPASS_REQUIRE"));
        map.remove(OsStr::new("DSH_SSH_ASKPASS_CAPABILITY"));
        map.remove(OsStr::new("DSH_SSH_ASKPASS_SOCKET"));
    }

    map.into_iter().collect()
}

fn valid_askpass_socket_env_value(value: &OsStr) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2
        && bytes.len() <= MAX_UNIX_SOCKET_PATH_BYTES
        && bytes.starts_with(b"/")
        && !bytes.iter().any(|b| *b < 0x20 || *b == 0x7f)
}

pub fn apply_env_clear_and_set(cmd: &mut std::process::Command, env: &[(OsString, OsString)]) {
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::validate::validate_target;

    fn sample_spec() -> ConnectionSpec {
        ConnectionSpec::validated(
            "dev.example.com",
            Some("developer"),
            2222,
            Some("/Users/test/.ssh/id_ed25519"),
            "/Users/test/.ssh/known_hosts",
            Some("/Users/test/Library/Application Support/DSH/known_hosts"),
            "/etc/ssh/ssh_known_hosts",
            true,
        )
        .unwrap()
    }

    #[test]
    fn master_argv_is_fixed_and_never_uses_shell_or_l_forwarding() {
        let spec = sample_spec();
        let args =
            build_master_args(&spec, "/tmp/dshc/master.sock", MasterAuthMode::Batch).unwrap();
        assert_eq!(&args[..5], &["-M", "-N", "-T", "-a", "-x"]);
        assert!(args.windows(2).any(|w| w == ["-l", "developer"]));
        assert!(args.windows(2).any(|w| w == ["-p", "2222"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["-i", "/Users/test/.ssh/id_ed25519"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["-S", "/tmp/dshc/master.sock"]));
        for required in [
            "ControlMaster=yes",
            "ControlPersist=no",
            "StrictHostKeyChecking=yes",
            "UpdateHostKeys=no",
            "ClearAllForwardings=yes",
            "Tunnel=no",
            "ForwardAgent=no",
            "ForwardX11=no",
            "PermitLocalCommand=no",
            "RemoteCommand=none",
            "BatchMode=yes",
            "NumberOfPasswordPrompts=0",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=3",
            "TCPKeepAlive=yes",
            "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts",
        ] {
            assert!(args.iter().any(|a| a == required), "missing {required}");
        }
        assert!(args
            .iter()
            .all(|a| a != "-L" && a != "-R" && a != "-D" && a != "-f"));
        assert_eq!(args.last().unwrap(), "dev.example.com");
        assert!(args.iter().any(|a| a
            == "UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\""));
    }

    #[test]
    fn master_interactive_vs_agent_batch_mode() {
        let spec = ConnectionSpec::validated(
            "example.invalid",
            None,
            22,
            None,
            "/Users/t/.ssh/known_hosts",
            None,
            "/etc/ssh/ssh_known_hosts",
            false,
        )
        .unwrap();
        let interactive = build_master_args(&spec, "/tmp/m", MasterAuthMode::Interactive).unwrap();
        assert!(interactive.windows(2).any(|w| w == ["-o", "BatchMode=no"]));
        assert!(interactive
            .windows(2)
            .any(|w| w == ["-o", "NumberOfPasswordPrompts=1"]));
        assert!(!interactive.iter().any(|a| a == "BatchMode=yes"));
    }

    #[test]
    fn channel_argv_is_batch_only_with_full_fallback_parameters() {
        let spec = sample_spec();
        let args = build_channel_args(&spec, "/tmp/m.sock", "::1", 3080).unwrap();
        assert_eq!(args[0], "-T");
        assert!(args.windows(2).any(|w| w == ["-l", "developer"]));
        assert!(args.windows(2).any(|w| w == ["-p", "2222"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["-i", "/Users/test/.ssh/id_ed25519"]));
        assert!(
            args.windows(2).any(|w| w == ["ControlMaster=no", "-o"])
                || args.iter().any(|a| a == "ControlMaster=no")
        );
        assert!(args.iter().any(|a| a == "BatchMode=yes"));
        assert!(args.iter().any(|a| a == "NumberOfPasswordPrompts=0"));
        assert!(args.iter().any(|a| a == "ConnectTimeout=5"));
        assert!(!args
            .iter()
            .any(|a| a == "BatchMode=no" || a == "NumberOfPasswordPrompts=1"));
        assert_eq!(
            &args[args.len() - 3..],
            &["-W", "[::1]:3080", "dev.example.com"]
        );
        assert!(args.iter().all(|a| a != "-L" && a != "-R" && a != "-D"));
    }

    #[test]
    fn check_argv_is_noninteractive_local_mux_check() {
        let spec = sample_spec();
        let args = build_master_check_args(&spec, "/tmp/m.sock").unwrap();
        assert_eq!(&args[args.len() - 3..], &["-O", "check", "dev.example.com"]);
        assert!(args.iter().any(|a| a == "BatchMode=yes"));
        assert!(args.iter().any(|a| a == "NumberOfPasswordPrompts=0"));
    }

    #[test]
    fn env_whitelist_strips_secrets_and_isolates_askpass_to_master() {
        let parent = vec![
            (OsString::from("HOME"), OsString::from("/Users/test")),
            (OsString::from("PATH"), OsString::from("/evil/path")),
            (
                OsString::from("DSH_SSH_ASKPASS_SOCKET"),
                OsString::from("/tmp/dsh-parent-askpass.sock"),
            ),
            (
                OsString::from("DSH_SSH_ASKPASS_CAPABILITY"),
                OsString::from("parent-cap-must-not-leak"),
            ),
            (
                OsString::from("SSH_AUTH_SOCK"),
                OsString::from("/tmp/agent.sock"),
            ),
            (OsString::from("DEEPSEEK_API_KEY"), OsString::from("secret")),
            (OsString::from("DSH_TOKEN"), OsString::from("secret")),
            (
                OsString::from("SSH_ASKPASS"),
                OsString::from("/evil/askpass"),
            ),
            (
                OsString::from("SSH_ASKPASS_REQUIRE"),
                OsString::from("prefer"),
            ),
            (OsString::from("LANG"), OsString::from("en_US.UTF-8")),
        ];

        let master_env = build_openssh_env(&parent, true, Some(("/app/askpass", Some("cap-123"))));
        let get = |env: &[(OsString, OsString)], key: &str| {
            env.iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.to_string_lossy().into_owned())
        };
        assert_eq!(get(&master_env, "PATH").unwrap(), FIXED_SYSTEM_PATH);
        assert_eq!(get(&master_env, "SSH_ASKPASS").unwrap(), "/app/askpass");
        assert_eq!(get(&master_env, "SSH_ASKPASS_REQUIRE").unwrap(), "force");
        assert_eq!(
            get(&master_env, "DSH_SSH_ASKPASS_CAPABILITY").unwrap(),
            "cap-123"
        );
        assert_eq!(
            get(&master_env, "DSH_SSH_ASKPASS_SOCKET").unwrap(),
            "/tmp/dsh-parent-askpass.sock"
        );
        assert_eq!(get(&master_env, "DEEPSEEK_API_KEY"), None);
        assert_eq!(get(&master_env, "DSH_TOKEN"), None);

        // Agent master without askpass gets NO askpass env even if parent had it.
        let batch_master = build_openssh_env(&parent, true, None);
        assert_eq!(get(&batch_master, "SSH_ASKPASS"), None);
        assert_eq!(get(&batch_master, "SSH_ASKPASS_REQUIRE"), None);
        assert_eq!(get(&batch_master, "DSH_SSH_ASKPASS_SOCKET"), None);
        assert_eq!(get(&batch_master, "DSH_SSH_ASKPASS_CAPABILITY"), None);

        // Slave NEVER gets askpass env even if explicitly attempted by parent.
        let slave_env = build_openssh_env(&parent, false, Some(("/app/askpass", Some("cap-123"))));
        assert_eq!(get(&slave_env, "SSH_ASKPASS"), None);
        assert_eq!(get(&slave_env, "SSH_ASKPASS_REQUIRE"), None);
        assert_eq!(get(&slave_env, "DSH_SSH_ASKPASS_CAPABILITY"), None);
        assert_eq!(get(&slave_env, "DSH_SSH_ASKPASS_SOCKET"), None);
        assert_eq!(get(&slave_env, "SSH_AUTH_SOCK").unwrap(), "/tmp/agent.sock");
    }

    #[test]
    fn askpass_socket_env_forwarded_only_from_valid_supervisor_env_to_interactive_master() {
        use std::os::unix::ffi::OsStringExt;

        let get = |env: &[(OsString, OsString)], key: &str| {
            env.iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.to_string_lossy().into_owned())
        };

        // Interactive master without capability still gets socket path.
        let parent_ok = vec![(
            OsString::from("DSH_SSH_ASKPASS_SOCKET"),
            OsString::from("/tmp/dsh-private/askpass.sock"),
        )];
        let master_no_cap = build_openssh_env(&parent_ok, true, Some(("/app/ssh-askpass", None)));
        assert_eq!(
            get(&master_no_cap, "DSH_SSH_ASKPASS_SOCKET").unwrap(),
            "/tmp/dsh-private/askpass.sock"
        );
        assert_eq!(get(&master_no_cap, "DSH_SSH_ASKPASS_CAPABILITY"), None);

        // Invalid socket values in supervisor env are never forwarded (helper fails closed).
        let long_bad = format!("/tmp/{}.sock", "a".repeat(120));
        for bad in ["", "relative.sock", "/tmp/bad\n.sock", long_bad.as_str()] {
            let parent_bad = vec![(
                OsString::from("DSH_SSH_ASKPASS_SOCKET"),
                OsString::from(bad),
            )];
            let env = build_openssh_env(&parent_bad, true, Some(("/app/ssh-askpass", None)));
            assert_eq!(
                get(&env, "DSH_SSH_ASKPASS_SOCKET"),
                None,
                "invalid socket env must not be forwarded"
            );
        }

        // Non-UTF8 bytes carrying control characters are rejected.
        let ctrl_non_utf8 = OsString::from_vec(vec![b'/', 0x01, 0xff]);
        let parent_ctrl = vec![(OsString::from("DSH_SSH_ASKPASS_SOCKET"), ctrl_non_utf8)];
        let env_ctrl = build_openssh_env(&parent_ctrl, true, Some(("/app/a", None)));
        assert_eq!(get(&env_ctrl, "DSH_SSH_ASKPASS_SOCKET"), None);
    }

    #[test]
    fn connection_spec_rejects_invalid_values() {
        assert!(validate_target("-oProxyCommand=x").is_err());
        assert!(ConnectionSpec::validated(
            "ok.example",
            None,
            22,
            Some("/tmp/k"),
            "/tmp/kh",
            None,
            "/etc/ssh/ssh_known_hosts",
            false,
        )
        .is_err());
    }

    #[test]
    fn matches_ts_openssh_args_exact_arrays() {
        // Expected arrays captured directly from executing src/main/ssh/openssh-args.ts via Node.
        let spec = sample_spec();
        let batch: Vec<String> = ["-M".to_owned(), "-N".to_owned(), "-T".to_owned(), "-a".to_owned(), "-x".to_owned(), "-l".to_owned(), "developer".to_owned(), "-p".to_owned(), "2222".to_owned(), "-i".to_owned(), "/Users/test/.ssh/id_ed25519".to_owned(), "-S".to_owned(), "/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "ControlMaster=yes".to_owned(), "-o".to_owned(), "ControlPersist=no".to_owned(), "-o".to_owned(), "UpdateHostKeys=no".to_owned(), "-o".to_owned(), "StrictHostKeyChecking=yes".to_owned(), "-o".to_owned(), "UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\"".to_owned(), "-o".to_owned(), "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts".to_owned(), "-o".to_owned(), "CheckHostIP=no".to_owned(), "-o".to_owned(), "ClearAllForwardings=yes".to_owned(), "-o".to_owned(), "Tunnel=no".to_owned(), "-o".to_owned(), "ForwardAgent=no".to_owned(), "-o".to_owned(), "ForwardX11=no".to_owned(), "-o".to_owned(), "PermitLocalCommand=no".to_owned(), "-o".to_owned(), "RemoteCommand=none".to_owned(), "-o".to_owned(), "BatchMode=yes".to_owned(), "-o".to_owned(), "NumberOfPasswordPrompts=0".to_owned(), "-o".to_owned(), "ServerAliveInterval=15".to_owned(), "-o".to_owned(), "ServerAliveCountMax=3".to_owned(), "-o".to_owned(), "TCPKeepAlive=yes".to_owned(), "dev.example.com".to_owned()].into_iter().collect::<Vec<String>>();
        let interactive: Vec<String> = ["-M".to_owned(), "-N".to_owned(), "-T".to_owned(), "-a".to_owned(), "-x".to_owned(), "-l".to_owned(), "developer".to_owned(), "-p".to_owned(), "2222".to_owned(), "-i".to_owned(), "/Users/test/.ssh/id_ed25519".to_owned(), "-S".to_owned(), "/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "ControlMaster=yes".to_owned(), "-o".to_owned(), "ControlPersist=no".to_owned(), "-o".to_owned(), "UpdateHostKeys=no".to_owned(), "-o".to_owned(), "StrictHostKeyChecking=yes".to_owned(), "-o".to_owned(), "UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\"".to_owned(), "-o".to_owned(), "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts".to_owned(), "-o".to_owned(), "CheckHostIP=no".to_owned(), "-o".to_owned(), "ClearAllForwardings=yes".to_owned(), "-o".to_owned(), "Tunnel=no".to_owned(), "-o".to_owned(), "ForwardAgent=no".to_owned(), "-o".to_owned(), "ForwardX11=no".to_owned(), "-o".to_owned(), "PermitLocalCommand=no".to_owned(), "-o".to_owned(), "RemoteCommand=none".to_owned(), "-o".to_owned(), "BatchMode=no".to_owned(), "-o".to_owned(), "NumberOfPasswordPrompts=1".to_owned(), "-o".to_owned(), "ServerAliveInterval=15".to_owned(), "-o".to_owned(), "ServerAliveCountMax=3".to_owned(), "-o".to_owned(), "TCPKeepAlive=yes".to_owned(), "dev.example.com".to_owned()].into_iter().collect::<Vec<String>>();
        let ch4: Vec<String> = ["-T".to_owned(), "-l".to_owned(), "developer".to_owned(), "-p".to_owned(), "2222".to_owned(), "-i".to_owned(), "/Users/test/.ssh/id_ed25519".to_owned(), "-S".to_owned(), "/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "ControlMaster=no".to_owned(), "-o".to_owned(), "ControlPath=/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "BatchMode=yes".to_owned(), "-o".to_owned(), "NumberOfPasswordPrompts=0".to_owned(), "-o".to_owned(), "ConnectTimeout=5".to_owned(), "-o".to_owned(), "UpdateHostKeys=no".to_owned(), "-o".to_owned(), "StrictHostKeyChecking=yes".to_owned(), "-o".to_owned(), "UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\"".to_owned(), "-o".to_owned(), "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts".to_owned(), "-o".to_owned(), "CheckHostIP=no".to_owned(), "-o".to_owned(), "ClearAllForwardings=yes".to_owned(), "-o".to_owned(), "Tunnel=no".to_owned(), "-o".to_owned(), "ForwardAgent=no".to_owned(), "-o".to_owned(), "ForwardX11=no".to_owned(), "-o".to_owned(), "PermitLocalCommand=no".to_owned(), "-o".to_owned(), "RemoteCommand=none".to_owned(), "-W".to_owned(), "127.0.0.1:3080".to_owned(), "dev.example.com".to_owned()].into_iter().collect::<Vec<String>>();
        let ch6: Vec<String> = ["-T".to_owned(), "-l".to_owned(), "developer".to_owned(), "-p".to_owned(), "2222".to_owned(), "-i".to_owned(), "/Users/test/.ssh/id_ed25519".to_owned(), "-S".to_owned(), "/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "ControlMaster=no".to_owned(), "-o".to_owned(), "ControlPath=/tmp/dshc-test/master.sock".to_owned(), "-o".to_owned(), "BatchMode=yes".to_owned(), "-o".to_owned(), "NumberOfPasswordPrompts=0".to_owned(), "-o".to_owned(), "ConnectTimeout=5".to_owned(), "-o".to_owned(), "UpdateHostKeys=no".to_owned(), "-o".to_owned(), "StrictHostKeyChecking=yes".to_owned(), "-o".to_owned(), "UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\" \"/Users/test/Library/Application Support/DSH/known_hosts\"".to_owned(), "-o".to_owned(), "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts".to_owned(), "-o".to_owned(), "CheckHostIP=no".to_owned(), "-o".to_owned(), "ClearAllForwardings=yes".to_owned(), "-o".to_owned(), "Tunnel=no".to_owned(), "-o".to_owned(), "ForwardAgent=no".to_owned(), "-o".to_owned(), "ForwardX11=no".to_owned(), "-o".to_owned(), "PermitLocalCommand=no".to_owned(), "-o".to_owned(), "RemoteCommand=none".to_owned(), "-W".to_owned(), "[::1]:3080".to_owned(), "dev.example.com".to_owned()].into_iter().collect::<Vec<String>>();
        let check: Vec<String> = [
            "-T".to_owned(),
            "-l".to_owned(),
            "developer".to_owned(),
            "-p".to_owned(),
            "2222".to_owned(),
            "-i".to_owned(),
            "/Users/test/.ssh/id_ed25519".to_owned(),
            "-S".to_owned(),
            "/tmp/dshc-test/master.sock".to_owned(),
            "-o".to_owned(),
            "BatchMode=yes".to_owned(),
            "-o".to_owned(),
            "NumberOfPasswordPrompts=0".to_owned(),
            "-o".to_owned(),
            "ConnectTimeout=5".to_owned(),
            "-O".to_owned(),
            "check".to_owned(),
            "dev.example.com".to_owned(),
        ]
        .into_iter()
        .collect::<Vec<String>>();
        assert_eq!(
            build_master_args(&spec, "/tmp/dshc-test/master.sock", MasterAuthMode::Batch).unwrap(),
            batch
        );
        assert_eq!(
            build_master_args(
                &spec,
                "/tmp/dshc-test/master.sock",
                MasterAuthMode::Interactive
            )
            .unwrap(),
            interactive
        );
        assert_eq!(
            build_channel_args(&spec, "/tmp/dshc-test/master.sock", "127.0.0.1", 3080).unwrap(),
            ch4
        );
        assert_eq!(
            build_channel_args(&spec, "/tmp/dshc-test/master.sock", "::1", 3080).unwrap(),
            ch6
        );
        assert_eq!(
            build_master_check_args(&spec, "/tmp/dshc-test/master.sock").unwrap(),
            check
        );
    }
}
