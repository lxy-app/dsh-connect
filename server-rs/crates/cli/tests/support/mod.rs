//! Shared test harness: real local TCP/TLS HTTP/1.1 mock and isolated process runner.
//!
//! Every spawned CLI process starts from `env_clear()` (so no inherited
//! `DSH_CONNECT_*` leaks in), gets an isolated temporary `HOME`, and uses the
//! `test-support`-only 0600 file credential store inside that HOME — the real
//! OS keychain is never touched.

#![allow(dead_code)]

use std::{
    collections::BTreeMap,
    io::Write as _,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer},
    version::{TLS12, TLS13},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
    task::JoinHandle,
};

use tokio_rustls::TlsAcceptor;

// Shared repo test TLS fixtures (localhost + 127.0.0.1 SAN, ECDSA, 10-year test validity).
pub const CA_PEM: &str = include_str!("fixtures/test_ca.pem");
pub const SERVER_CERT_PEM: &str = include_str!("fixtures/test_server_cert.pem");
pub const SERVER_KEY_PEM: &str = include_str!("fixtures/test_server_key.pem");

#[derive(Debug, Clone)]
pub struct RecordedRequest {
    pub request_line: String,
    pub method: String,
    pub target: String,
    pub raw_path: String,
    pub raw_query: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl RecordedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn decoded_query(&self) -> BTreeMap<String, String> {
        url::form_urlencoded::parse(self.raw_query.as_bytes())
            .into_owned()
            .collect()
    }

    pub fn json_body(&self) -> Value {
        serde_json::from_slice(&self.body).expect("request body is JSON")
    }
}

#[derive(Debug, Clone)]
pub struct MockResponse {
    pub status: u16,
    pub reason: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub delay_ms: u64,
}

impl MockResponse {
    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            reason: reason_phrase(status).to_owned(),
            headers: vec![(
                "Content-Type".to_owned(),
                "application/json; charset=utf-8".to_owned(),
            )],
            body: serde_json::to_vec(&value).expect("json body"),
            delay_ms: 0,
        }
    }

    pub fn raw(status: u16, content_type: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            reason: reason_phrase(status).to_owned(),
            headers: vec![("Content-Type".to_owned(), content_type.to_owned())],
            body: body.into(),
            delay_ms: 0,
        }
    }

    pub fn v1_error(
        status: u16,
        code: &str,
        message: &str,
        retryable: bool,
        details: Option<Value>,
    ) -> Self {
        let mut error = json!({
            "code": code,
            "message": message,
            "retryable": retryable,
        });
        if let Some(details) = details {
            error["details"] = details;
        }
        Self::json(status, json!({ "v": 1, "error": error }))
    }

    pub fn no_content() -> Self {
        Self {
            status: 204,
            reason: "No Content".to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
            delay_ms: 0,
        }
    }

    pub fn redirect(location: &str) -> Self {
        let mut response = Self::raw(302, "text/plain", b"redirecting".to_vec());
        response
            .headers
            .push(("Location".to_owned(), location.to_owned()));
        response
    }

    pub fn with_header(mut self, key: &str, value: &str) -> Self {
        self.headers.push((key.to_owned(), value.to_owned()));
        self
    }

    pub fn with_delay(mut self, delay_ms: u64) -> Self {
        self.delay_ms = delay_ms;
        self
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

type Handler = dyn Fn(&RecordedRequest) -> MockResponse + Send + Sync;

pub struct MockServer {
    addr: SocketAddr,
    tls: bool,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

impl MockServer {
    pub fn url(&self) -> String {
        let scheme = if self.tls { "https" } else { "http" };
        format!("{scheme}://{}", self.addr)
    }

    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("requests lock").clone()
    }

    pub fn request_count(&self) -> usize {
        self.requests.lock().expect("requests lock").len()
    }

    pub async fn close_listener(self) {
        let mut this = self;
        if let Some(tx) = this.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = this.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
    }

    pub fn spawn<F>(handler: F) -> Self
    where
        F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
    {
        Self::spawn_inner(handler, false)
    }

    pub fn spawn_tls<F>(handler: F) -> Self
    where
        F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
    {
        Self::spawn_inner(handler, true)
    }

    fn spawn_inner<F>(handler: F, tls: bool) -> Self
    where
        F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
    {
        let handler: Arc<Handler> = Arc::new(handler);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_for_task = Arc::clone(&requests);
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind mock listener");
        std_listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let addr = std_listener.local_addr().expect("local addr");
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");

        let acceptor = if tls { Some(test_tls_acceptor()) } else { None };

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else { continue };
                        let handler = Arc::clone(&handler);
                        let requests = Arc::clone(&requests_for_task);
                        let acceptor = acceptor.clone();
                        tokio::spawn(async move {
                            if let Some(acceptor) = acceptor {
                                match acceptor.accept(stream).await {
                                    Ok(tls_stream) => {
                                        serve_stream(tls_stream, handler, requests).await;
                                    }
                                    Err(_) => {
                                        // TLS handshake failure (e.g. untrusted CA): no HTTP request.
                                    }
                                }
                            } else {
                                serve_stream(stream, handler, requests).await;
                            }
                        });
                    }
                }
            }
        });

        Self {
            addr,
            tls,
            requests,
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn serve_stream<S>(
    mut stream: S,
    handler: Arc<Handler>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let Some(recorded) = read_request(&mut stream).await else {
        return;
    };
    let response = handler(&recorded);
    requests.lock().expect("requests lock").push(recorded);

    if response.delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(response.delay_ms)).await;
    }

    let mut bytes = Vec::new();
    let reason = if response.reason.is_empty() {
        reason_phrase(response.status)
    } else {
        &response.reason
    };
    bytes.extend_from_slice(format!("HTTP/1.1 {} {}\r\n", response.status, reason).as_bytes());
    let mut has_content_length = false;
    for (key, value) in &response.headers {
        if key.eq_ignore_ascii_case("content-length") {
            has_content_length = true;
        }
        bytes.extend_from_slice(format!("{key}: {value}\r\n").as_bytes());
    }
    if !has_content_length && response.status != 204 && response.status != 304 {
        bytes.extend_from_slice(format!("Content-Length: {}\r\n", response.body.len()).as_bytes());
    }
    bytes.extend_from_slice(b"Connection: close\r\n\r\n");
    if response.status != 204 {
        bytes.extend_from_slice(&response.body);
    }
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        stream.write_all(&bytes).await?;
        stream.shutdown().await
    })
    .await;
}

async fn read_request<S>(stream: &mut S) -> Option<RecordedRequest>
where
    S: AsyncRead + Unpin,
{
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = find_subslice(&buffer, b"\r\n\r\n") {
            break pos + 4;
        }
        if buffer.len() > 64 * 1024 {
            return None;
        }
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };

    let head_text = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head_text.split("\r\n");
    let request_line = lines.next()?.to_owned();
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), value.trim().to_owned()));
        }
    }

    let content_length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    while buffer.len() < head_end + content_length {
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    let available = buffer.len().saturating_sub(head_end).min(content_length);
    let body = buffer[head_end..head_end + available].to_vec();
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((path, query)) => (path.to_owned(), query.to_owned()),
        None => (target.clone(), String::new()),
    };

    Some(RecordedRequest {
        request_line,
        method,
        target,
        raw_path,
        raw_query,
        headers,
        body,
    })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn pem_to_der(pem: &str) -> Vec<u8> {
    let base64_text: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----") && !line.trim().is_empty())
        .collect();
    BASE64.decode(base64_text).expect("valid base64 PEM")
}

fn test_tls_acceptor() -> TlsAcceptor {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&TLS13, &TLS12])
        .expect("ring supports TLS 1.2/1.3")
        .with_no_client_auth()
        .with_single_cert(
            vec![
                CertificateDer::from(pem_to_der(SERVER_CERT_PEM)),
                CertificateDer::from(pem_to_der(CA_PEM)),
            ],
            PrivateKeyDer::try_from(pem_to_der(SERVER_KEY_PEM)).expect("private key DER"),
        )
        .expect("valid test cert/key");
    TlsAcceptor::from(Arc::new(config))
}

pub struct CliRun {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl CliRun {
    pub fn stdout_str(&self) -> String {
        String::from_utf8(self.stdout.clone()).expect("stdout utf8")
    }

    pub fn stderr_str(&self) -> String {
        String::from_utf8(self.stderr.clone()).expect("stderr utf8")
    }

    pub fn assert_success(&self) -> Value {
        assert_eq!(
            self.code,
            0,
            "expected exit 0, got {}\nstdout={}\nstderr={}",
            self.code,
            self.stdout_str(),
            self.stderr_str()
        );
        assert!(
            self.stderr.is_empty(),
            "success stderr must be empty: {}",
            self.stderr_str()
        );
        let text = self.stdout_str();
        assert!(
            text.ends_with('\n') && text.matches('\n').count() == 1,
            "success stdout must be a single JSON line: {text:?}"
        );
        let value: Value = serde_json::from_str(text.trim_end()).expect("success stdout is JSON");
        assert_eq!(value["schemaVersion"], json!(1));
        assert_eq!(value["ok"], json!(true));
        assert!(value["command"].is_string());
        assert!(value.get("data").is_some());
        assert_eq!(value.get("error"), None);
        value
    }

    pub fn assert_error(&self, expected_code: i32) -> Value {
        assert_eq!(
            self.code,
            expected_code,
            "expected exit {expected_code}, got {}\nstdout={}\nstderr={}",
            self.code,
            self.stdout_str(),
            self.stderr_str()
        );
        assert!(
            self.stdout.is_empty(),
            "failure stdout must be empty: {}",
            self.stdout_str()
        );
        let text = self.stderr_str();
        assert!(
            text.ends_with('\n') && text.matches('\n').count() == 1,
            "failure stderr must be a single JSON line: {text:?}"
        );
        let value: Value = serde_json::from_str(text.trim_end()).expect("failure stderr is JSON");
        assert_eq!(value["schemaVersion"], json!(1));
        assert_eq!(value["ok"], json!(false));
        assert!(value["command"].is_string());
        let error = &value["error"];
        assert!(error["kind"].is_string(), "error.kind missing: {error}");
        assert!(error["code"].is_string(), "error.code missing: {error}");
        assert!(
            error["message"].is_string(),
            "error.message missing: {error}"
        );
        assert!(
            error["retryable"].is_boolean(),
            "retryable missing: {error}"
        );
        assert!(error.get("httpStatus").is_some(), "httpStatus missing");
        assert!(error.get("details").is_some(), "details missing");
        value
    }
}

pub struct TestEnv {
    pub temp: tempfile::TempDir,
    pub home: PathBuf,
    pub keyring_file: PathBuf,
}

impl TestEnv {
    pub fn new() -> Self {
        let temp = tempfile::tempdir().expect("tempdir for isolated HOME");
        let home = temp.path().join("home");
        std::fs::create_dir_all(&home).expect("create isolated HOME");
        let keyring_file = home.join("test-keyring").join("credentials.json");
        Self {
            temp,
            home,
            keyring_file,
        }
    }

    pub fn temp_path(&self) -> &Path {
        self.temp.path()
    }

    pub fn write_keyring_store_raw(&self, contents: &str) {
        std::fs::create_dir_all(self.keyring_file.parent().expect("parent")).expect("mkdir");
        std::fs::write(&self.keyring_file, contents).expect("write store");
    }

    pub fn read_keyring_store_raw(&self) -> String {
        std::fs::read_to_string(&self.keyring_file).unwrap_or_default()
    }

    pub fn keyring_contains(&self, needle: &str) -> bool {
        self.keyring_file.exists() && self.read_keyring_store_raw().contains(needle)
    }

    pub async fn run(&self, args: &[&str]) -> CliRun {
        self.run_with(None, args, &[], &[]).await
    }

    pub async fn run_with_server(&self, server_url: &str, args: &[&str]) -> CliRun {
        let mut full: Vec<&str> = vec!["--server", server_url];
        full.extend_from_slice(args);
        self.run(&full).await
    }

    pub async fn run_env_url(&self, server_url: &str, args: &[&str]) -> CliRun {
        self.run_with(Some(server_url), args, &[], &[]).await
    }

    pub async fn run_with(
        &self,
        env_url: Option<&str>,
        args: &[&str],
        extra_env: &[(&str, Option<&str>)],
        stdin_bytes: &[u8],
    ) -> CliRun {
        self.run_with_timeout(
            Duration::from_secs(20),
            env_url,
            args,
            extra_env,
            stdin_bytes,
        )
        .await
    }

    pub async fn run_with_timeout(
        &self,
        budget: Duration,
        env_url: Option<&str>,
        args: &[&str],
        extra_env: &[(&str, Option<&str>)],
        stdin_bytes: &[u8],
    ) -> CliRun {
        let home = self.home.clone();
        let tmp = self.temp.path().to_path_buf();
        let keyring_file = self.keyring_file.clone();
        let args: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
        let env_url = env_url.map(str::to_owned);
        let extra_env: Vec<(String, Option<String>)> = extra_env
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.map(str::to_owned)))
            .collect();
        let stdin_bytes = stdin_bytes.to_vec();

        let blocking = tokio::task::spawn_blocking(move || {
            let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-connect"));
            // Clear every inherited variable (including all DSH_CONNECT_*) so tests
            // never read ambient tokens, URLs or passwords from the developer shell.
            command.env_clear();
            command
                .env("HOME", &home)
                .env("TMPDIR", &tmp)
                .env("DSH_CONNECT_TEST_KEYRING_FILE", &keyring_file)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(url) = env_url {
                command.env("DSH_CONNECT_URL", url);
            }
            for (key, value) in extra_env {
                match value {
                    Some(value) => command.env(key, value),
                    None => command.env_remove(key),
                };
            }
            command.args(&args);

            let mut child = command.spawn().expect("spawn dsh-connect binary");
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(&stdin_bytes);
                // Drop closes stdin to deliver EOF.
            }
            let output = child.wait_with_output().expect("wait for dsh-connect");
            CliRun {
                code: output.status.code().unwrap_or(-1),
                stdout: output.stdout,
                stderr: output.stderr,
            }
        });

        tokio::time::timeout(budget, blocking)
            .await
            .expect("dsh-connect process finished within budget")
            .expect("process runner task joined")
    }

    /// Spawns the CLI with an **open, empty stdin pipe** that is never closed by the
    /// parent until after the child exits. If the child tries to read stdin, it blocks
    /// and `budget` expires (failing the test) — proving zero stdin reads.
    pub async fn run_with_open_stdin(
        &self,
        budget: Duration,
        env_url: Option<&str>,
        args: &[&str],
        extra_env: &[(&str, Option<&str>)],
    ) -> CliRun {
        let home = self.home.clone();
        let tmp = self.temp.path().to_path_buf();
        let keyring_file = self.keyring_file.clone();
        let args: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
        let env_url = env_url.map(str::to_owned);
        let extra_env: Vec<(String, Option<String>)> = extra_env
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.map(str::to_owned)))
            .collect();

        let blocking = tokio::task::spawn_blocking(move || {
            let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-connect"));
            command.env_clear();
            command
                .env("HOME", &home)
                .env("TMPDIR", &tmp)
                .env("DSH_CONNECT_TEST_KEYRING_FILE", &keyring_file)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(url) = env_url {
                command.env("DSH_CONNECT_URL", url);
            }
            for (key, value) in extra_env {
                match value {
                    Some(value) => command.env(key, value),
                    None => command.env_remove(key),
                };
            }
            command.args(&args);

            let mut child = command.spawn().expect("spawn dsh-connect binary");
            // Hold the write end of stdin open without writing anything.
            let stdin_guard = child.stdin.take().expect("stdin pipe handle");
            let output = child.wait_with_output().expect("wait for dsh-connect");
            drop(stdin_guard);
            CliRun {
                code: output.status.code().unwrap_or(-1),
                stdout: output.stdout,
                stderr: output.stderr,
            }
        });

        tokio::time::timeout(budget, blocking)
            .await
            .expect("dsh-connect did not block on open stdin pipe")
            .expect("open-stdin process runner task joined")
    }
}
