//! Process-harness helpers for the `cli_server` real Server + PostgreSQL 18 E2E.
//!
//! Included via `#[path = "support/cli_server.rs"]` from `tests/cli_server.rs` so
//! existing test targets and `support/mod.rs` are not modified.

#![allow(dead_code)]

use std::{
    ffi::OsStr,
    fs,
    io::{self, Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnectOptions;

use crate::support::TestDatabase;

pub struct BinarySet {
    pub go_server: PathBuf,
    pub rust_server: PathBuf,
    pub cli: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerFlavor {
    Go,
    Rust,
}

impl ServerFlavor {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Go => "go",
            Self::Rust => "rust",
        }
    }
}

pub fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Shared gating policy for `REQUIRE_DIFFERENTIAL=1` vs optional local runs.
/// Under `require = true` any missing Go/Rust Server or CLI binary is an error;
/// otherwise `Ok(None)` tells the caller to skip explicitly.
pub fn check_required_binaries(paths: &BinarySet, require: bool) -> Result<bool, String> {
    let missing: Vec<String> = [
        ("Go Server", &paths.go_server),
        ("Rust Server", &paths.rust_server),
        ("CLI", &paths.cli),
    ]
    .into_iter()
    .filter(|(_, path)| !is_executable_file(path))
    .map(|(label, path)| format!("{label} binary at {}", path.display()))
    .collect();
    if missing.is_empty() {
        return Ok(true);
    }
    if require {
        return Err(format!(
            "missing or non-executable binaries: {}",
            missing.join(", ")
        ));
    }
    Ok(false)
}

pub fn unique_suffix(seed: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    let mut hasher = Sha256::new();
    hasher.update(format!("{}-{nanos}-{seed}", std::process::id()).as_bytes());
    hex::encode(&hasher.finalize()[..12])
}

pub async fn prepare_database(base: &PgConnectOptions) -> TestDatabase {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    database
        .migrate()
        .await
        .expect("apply baseline migrations to isolated PostgreSQL 18 database");
    database.close().await;
    test
}

pub struct ServerCredentials {
    pub owner_email: String,
    pub owner_password: String,
    pub bootstrap_token: String,
}

pub struct ServerProcess {
    child: Child,
    pub url: String,
    pub work_dir: PathBuf,
    stdout_log: PathBuf,
    stderr_log: PathBuf,
}

impl ServerProcess {
    pub async fn start(
        test: &TestDatabase,
        flavor: ServerFlavor,
        binary: &Path,
        credentials: &ServerCredentials,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("reserve loopback port");
        let address = listener.local_addr().expect("reserved port address");
        drop(listener);

        let work_dir = std::env::temp_dir().join(format!(
            "dshc-cli-e2e-{}-{}-{}",
            std::process::id(),
            flavor.label(),
            address.port()
        ));
        if work_dir.exists() {
            let _ = fs::remove_dir_all(&work_dir);
        }
        let attachment_dir = work_dir.join("attachments");
        fs::create_dir_all(&attachment_dir).expect("create isolated attachment directory");

        let url = format!("http://{address}");
        let database_url = test.database_url();
        let mut command = Command::new(binary);
        command
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &work_dir)
            .env("TMPDIR", &work_dir);

        if flavor == ServerFlavor::Rust {
            let quote = |value: &str| serde_json::to_string(value).expect("quote TOML string");
            let config = format!(
                r#"bootstrap_token = {}
database_url = {}
listen_addr = "{}"
server_url = {}
api_enabled = true
run_migrations = false
attachments_mode = "readwrite"
attachment_dir = {}
owner_email = {}
owner_password = {}
owner_name = "CLI E2E Owner"
"#,
                quote(&credentials.bootstrap_token),
                quote(&database_url),
                address,
                quote(&url),
                quote(&attachment_dir.to_string_lossy()),
                quote(&credentials.owner_email),
                quote(&credentials.owner_password),
            );
            let config_path = work_dir.join("config.toml");
            fs::write(&config_path, config).expect("write Rust server TOML config");
            command.arg("--config").arg(&config_path);
        } else {
            command
                .env("DSH_CONNECT_BOOTSTRAP_TOKEN", &credentials.bootstrap_token)
                .env("DSH_CONNECT_ATTACHMENTS", "readwrite")
                .env("DSH_CONNECT_ATTACHMENT_DIR", &attachment_dir)
                .env("DSH_CONNECT_DATABASE_URL", &database_url)
                .env("DSH_CONNECT_LISTEN_ADDR", address.to_string())
                .env("DSH_CONNECT_SERVER_URL", &url)
                .env(
                    "DSH_CONNECT_BOOTSTRAP_OWNER_EMAIL",
                    &credentials.owner_email,
                )
                .env(
                    "DSH_CONNECT_BOOTSTRAP_OWNER_PASSWORD",
                    &credentials.owner_password,
                )
                .env("DSH_CONNECT_BOOTSTRAP_OWNER_NAME", "CLI E2E Owner");
        }

        let stdout_log = work_dir.join("server.stdout.log");
        let stderr_log = work_dir.join("server.stderr.log");
        let stdout_file = fs::File::create(&stdout_log).expect("create server stdout log");
        let stderr_file = fs::File::create(&stderr_log).expect("create server stderr log");
        command
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        let child = command.spawn().expect("spawn real Server process");
        let mut process = Self {
            child,
            url,
            work_dir,
            stdout_log,
            stderr_log,
        };
        process.wait_ready(flavor, credentials).await;
        process
    }

    async fn wait_ready(&mut self, flavor: ServerFlavor, credentials: &ServerCredentials) {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .expect("build readiness HTTP client");
        let health_url = format!("{}/v1/mobile/me", self.url);
        for _ in 0..200 {
            if let Ok(Some(status)) = self.child.try_wait() {
                let logs = self.read_logs();
                let redacted = redact_static_secrets(&logs, credentials);
                panic!(
                    "{} Server exited before readiness ({status}): {}",
                    flavor.label(),
                    tail_chars(&redacted, 4000)
                );
            }
            if let Ok(response) = client.get(&health_url).send().await
                && response.status() == 401
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let logs = self.read_logs();
        let redacted = redact_static_secrets(&logs, credentials);
        panic!(
            "{} Server did not become ready within 20s: {}",
            flavor.label(),
            tail_chars(&redacted, 4000)
        );
    }

    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    pub fn read_logs(&self) -> String {
        let mut combined = String::new();
        if let Ok(text) = fs::read_to_string(&self.stdout_log) {
            combined.push_str(&text);
        }
        if let Ok(text) = fs::read_to_string(&self.stderr_log) {
            combined.push_str(&text);
        }
        combined
    }
}

impl Drop for ServerProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.work_dir);
    }
}

fn redact_static_secrets(text: &str, credentials: &ServerCredentials) -> String {
    text.replace(&credentials.owner_password, "<redacted>")
        .replace(&credentials.bootstrap_token, "<redacted>")
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(max_chars)).collect()
}

pub struct CliOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

enum StdinMode {
    Data(Vec<u8>),
    KeepOpen,
}

pub struct CliEnv<'a> {
    pub binary: &'a Path,
    pub server_url: &'a str,
    pub home_dir: &'a Path,
}

/// Runs a real CLI process and waits until it exits (bounded by `timeout`).
pub fn run_cli_process(
    target: &CliEnv<'_>,
    args: &[&str],
    extra_env: &[(String, String)],
    stdin_text: &str,
) -> CliOutput {
    let mut command = build_cli_command(target, args, extra_env);
    collect_child(
        &mut command,
        StdinMode::Data(stdin_text.as_bytes().to_vec()),
        Duration::from_secs(20),
    )
}

/// Runs a real CLI process while keeping stdin open and unwritten, proving that
/// confirmation gates and `--dry-run` never read stdin or touch the network.
pub fn run_cli_with_open_stdin(
    target: &CliEnv<'_>,
    args: &[&str],
    extra_env: &[(String, String)],
) -> CliOutput {
    let mut command = build_cli_command(target, args, extra_env);
    collect_child(&mut command, StdinMode::KeepOpen, Duration::from_secs(8))
}

fn build_cli_command(
    target: &CliEnv<'_>,
    args: &[&str],
    extra_env: &[(String, String)],
) -> Command {
    let mut command = Command::new(target.binary);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", target.home_dir)
        .env("DSH_CONNECT_URL", target.server_url)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in extra_env {
        command.env(key, value);
    }
    command
}

fn collect_child(command: &mut Command, stdin_mode: StdinMode, timeout: Duration) -> CliOutput {
    let args_desc = format!("{:?}", command.get_args().collect::<Vec<&OsStr>>());
    let mut child = command.spawn().expect("spawn CLI process");
    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let mut stderr_pipe = child.stderr.take().expect("piped stderr");
    let stdout_thread = thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buffer);
        buffer
    });
    let stderr_thread = thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buffer);
        buffer
    });

    let held_stdin = match stdin_mode {
        StdinMode::Data(bytes) => {
            let mut stdin_pipe = child.stdin.take().expect("piped stdin");
            if !bytes.is_empty() {
                stdin_pipe
                    .write_all(&bytes)
                    .expect("write CLI stdin payload");
            }
            drop(stdin_pipe);
            None
        }
        StdinMode::KeepOpen => child.stdin.take(),
    };

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    drop(held_stdin);
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    panic!("CLI process timed out after {timeout:?}; args={args_desc}");
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                drop(held_stdin);
                panic!("failed to poll CLI process status ({args_desc}): {error}");
            }
        }
    };
    drop(held_stdin);
    let _ = child.wait().expect("reap CLI child process");
    let stdout_bytes = stdout_thread.join().expect("join stdout reader thread");
    let stderr_bytes = stderr_thread.join().expect("join stderr reader thread");
    CliOutput {
        code: status.code(),
        stdout: String::from_utf8(stdout_bytes).expect("CLI stdout is valid UTF-8"),
        stderr: String::from_utf8(stderr_bytes).expect("CLI stderr is valid UTF-8"),
    }
}

/// Asserts zero TCP connections were initiated to a nonblocking loopback listener.
pub fn assert_zero_connections(listener: &TcpListener) {
    match listener.accept() {
        Ok(_) => panic!("write command without --yes opened an unexpected TCP connection"),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
        Err(error) => panic!("unexpected listener accept error: {error}"),
    }
}

pub fn assert_no_secrets(label: &str, text: &str, secrets: &[String]) {
    for secret in secrets {
        if secret.len() < 6 {
            continue;
        }
        assert!(
            !text.contains(secret.as_str()),
            "secret (len={}) leaked into {label}",
            secret.len()
        );
    }
}

pub fn assert_no_keys(value: &Value, forbidden: &[&str]) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                assert!(
                    !forbidden.contains(&key.as_str()),
                    "forbidden sensitive JSON key present: {key}"
                );
                assert_no_keys(child, forbidden);
            }
        }
        Value::Array(items) => {
            for item in items {
                assert_no_keys(item, forbidden);
            }
        }
        _ => {}
    }
}

pub fn assert_success_envelope(out: &CliOutput, command: &str, server_url: &str) -> Value {
    assert_eq!(
        out.code,
        Some(0),
        "CLI {command} must exit 0 (stdout_bytes={}, stderr_bytes={})",
        out.stdout.len(),
        out.stderr.len()
    );
    assert!(
        out.stderr.is_empty(),
        "CLI {command} must have empty stderr on success"
    );
    assert!(
        out.stdout.ends_with('\n'),
        "stdout envelope must end with LF"
    );
    assert_eq!(
        out.stdout.matches('\n').count(),
        1,
        "stdout envelope must be exactly one line"
    );
    let value: Value = serde_json::from_str(out.stdout.trim_end()).expect("stdout is valid JSON");
    assert_eq!(value["schemaVersion"], json!(1));
    assert_eq!(value["ok"], json!(true));
    assert_eq!(value["command"], json!(command));
    assert_eq!(value["serverUrl"], json!(server_url));
    assert!(value.get("data").is_some(), "success envelope missing data");
    assert!(
        value.get("error").is_none(),
        "success envelope has error key"
    );
    value["data"].clone()
}

pub struct ExpectedFailure {
    pub exit_code: i32,
    pub kind: &'static str,
    pub http_status: Option<u64>,
    pub code: Option<&'static str>,
}

pub fn assert_failure_envelope(
    out: &CliOutput,
    command: &str,
    expected: &ExpectedFailure,
) -> Value {
    assert_eq!(
        out.code,
        Some(expected.exit_code),
        "unexpected exit code for {command} (stdout_bytes={}, stderr_bytes={})",
        out.stdout.len(),
        out.stderr.len()
    );
    assert!(
        out.stdout.is_empty(),
        "failed CLI {command} must not write stdout"
    );
    assert!(
        out.stderr.ends_with('\n'),
        "stderr envelope must end with LF"
    );
    assert_eq!(
        out.stderr.matches('\n').count(),
        1,
        "stderr envelope must be exactly one line"
    );
    let value: Value = serde_json::from_str(out.stderr.trim_end()).expect("stderr is valid JSON");
    assert_eq!(value["schemaVersion"], json!(1));
    assert_eq!(value["ok"], json!(false));
    assert_eq!(value["command"], json!(command));
    assert!(value["serverUrl"].is_null() || value["serverUrl"].is_string());
    assert!(
        value.get("data").is_none(),
        "error envelope must not contain data"
    );
    assert_eq!(value["error"]["kind"], json!(expected.kind));
    assert_eq!(
        value["error"]["httpStatus"],
        match expected.http_status {
            Some(status) => json!(status),
            None => Value::Null,
        }
    );
    if let Some(code) = expected.code {
        assert_eq!(value["error"]["code"], json!(code));
    } else {
        assert!(value["error"]["code"].is_string());
    }
    assert!(value["error"]["message"].is_string());
    value["error"].clone()
}
