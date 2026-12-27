//! End-to-end routing tests for `/v1/admin/preview-worker/metrics` on the real
//! `dsh-connect-server` binary (`api_enabled = true`), backed by an isolated
//! throwaway PostgreSQL 18 Docker container and a local mock Preview Worker.
//!
//! Also verifies health-only binary plain-text 404 and that existing Server
//! `/v1/admin/system-metrics` remains unchanged alongside the new route.

mod support;

use std::{
    net::SocketAddr,
    path::Path,
    process::{Command as StdCommand, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::{Instant, sleep, timeout},
};
use tokio_util::sync::CancellationToken;

use support::{HttpResponse, raw_request};

const BOOTSTRAP: &str = "preview-route-e2e-bootstrap-token";
const WORKER_TOKEN: &str = "preview-route-e2e-worker-token";
const OWNER_EMAIL: &str = "owner@preview-route.test";
const OWNER_PASSWORD: &str = "OwnerPass-0123456789-abcdef";

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerMode {
    Full,
    NotFound,
    Unauthorized,
    ServerError,
}

struct MockWorkerState {
    mode: Mutex<WorkerMode>,
    hits: AtomicUsize,
    seen_paths: Mutex<Vec<String>>,
    seen_auth: Mutex<Vec<Option<String>>>,
}

async fn mock_internal_metrics(
    axum::extract::State(state): axum::extract::State<Arc<MockWorkerState>>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
) -> Response {
    state.hits.fetch_add(1, Ordering::SeqCst);
    state
        .seen_paths
        .lock()
        .expect("paths lock")
        .push(uri.path().to_owned());
    state.seen_auth.lock().expect("auth lock").push(
        headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned),
    );
    let mode = *state.mode.lock().expect("mode lock");
    match mode {
        WorkerMode::Full => (
            StatusCode::OK,
            [("content-type", "application/json")],
            r#"{"status":"ok","workerVersion":"0.4.1","sampledAt":"2026-12-27T04:34:08Z","processStartedAt":"2026-12-24T20:16:42Z","uptimeSeconds":202646,"cpuUsagePercent":6.4,"logicalCpuCount":8,"memoryRssBytes":134846669,"threadCount":18,"sampleWindowMs":5002,"activeJobs":1,"queuedJobs":0,"maxConcurrency":2,"futureExtraField":{"leak":true}}"#,
        )
            .into_response(),
        WorkerMode::NotFound => (StatusCode::NOT_FOUND, "route not found").into_response(),
        WorkerMode::Unauthorized => (
            StatusCode::UNAUTHORIZED,
            "worker secret auth detail must not leak",
        )
            .into_response(),
        WorkerMode::ServerError => (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response(),
    }
}

struct MockWorkerServer {
    url: String,
    state: Arc<MockWorkerState>,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

impl MockWorkerServer {
    async fn start() -> Self {
        let state = Arc::new(MockWorkerState {
            mode: Mutex::new(WorkerMode::Full),
            hits: AtomicUsize::new(0),
            seen_paths: Mutex::new(Vec::new()),
            seen_auth: Mutex::new(Vec::new()),
        });
        let app = Router::new()
            .route("/internal/metrics", get(mock_internal_metrics))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock worker");
        let address = listener.local_addr().expect("local address");
        let cancel = CancellationToken::new();
        let shutdown = cancel.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async move { shutdown.cancelled().await })
                .await
                .expect("serve mock worker");
        });
        Self {
            url: format!("http://{address}"),
            state,
            cancel,
            task,
        }
    }

    fn set_mode(&self, mode: WorkerMode) {
        *self.state.mode.lock().expect("mode lock") = mode;
    }

    fn hits(&self) -> usize {
        self.state.hits.load(Ordering::SeqCst)
    }

    async fn stop(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }
}

fn docker_available_with_pg18_image() -> Option<&'static str> {
    let ok = StdCommand::new("docker")
        .arg("info")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ok {
        return None;
    }
    for image in ["postgres:18-alpine", "postgres:18"] {
        let present = StdCommand::new("docker")
            .args(["image", "inspect", image])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if present {
            return Some(image);
        }
    }
    None
}

struct TempPgContainer {
    name: String,
    password: String,
    port: u16,
}

impl TempPgContainer {
    async fn start(image: &str) -> Self {
        let password = "PostgresTestPw-0123456789-abcdef";
        let name = format!(
            "dshc-preview-metrics-pg-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        );
        let run = StdCommand::new("docker")
            .args([
                "run",
                "-d",
                "--rm",
                "--name",
                &name,
                "-e",
                &format!("POSTGRES_PASSWORD={password}"),
                "-e",
                "POSTGRES_DB=dsh_connect",
                "-p",
                "127.0.0.1:0:5432",
                image,
            ])
            .stdin(Stdio::null())
            .output()
            .expect("docker run postgres 18");
        assert!(
            run.status.success(),
            "docker run failed: {}",
            String::from_utf8_lossy(&run.stderr)
        );

        let mut container = Self {
            name: name.clone(),
            password: password.to_owned(),
            port: 0,
        };

        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for PG mapped port"
            );
            if let Ok(output) = StdCommand::new("docker")
                .args(["port", &name, "5432/tcp"])
                .output()
            {
                let text = String::from_utf8_lossy(&output.stdout);
                if let Some(port) = text
                    .lines()
                    .next()
                    .and_then(|line| line.rsplit_once(':'))
                    .and_then(|(_, p)| p.trim().parse::<u16>().ok())
                    .filter(|p| *p != 0)
                {
                    container.port = port;
                    break;
                }
            }
            sleep(Duration::from_millis(200)).await;
        }

        // Wait for TCP PostgreSQL inside the container (not just unix-socket init phase).
        let pg_deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let ready = StdCommand::new("docker")
                .args([
                    "exec",
                    &container.name,
                    "pg_isready",
                    "-h",
                    "127.0.0.1",
                    "-U",
                    "postgres",
                    "-d",
                    "dsh_connect",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ready {
                break;
            }
            assert!(
                Instant::now() < pg_deadline,
                "PostgreSQL 18 container did not become ready in 60s"
            );
            sleep(Duration::from_millis(300)).await;
        }
        // Allow entrypoint post-init restart to settle.
        sleep(Duration::from_secs(2)).await;
        container
    }

    fn database_url(&self) -> String {
        format!(
            "postgres://postgres:{}@127.0.0.1:{}/dsh_connect?sslmode=disable",
            self.password, self.port
        )
    }
}

impl Drop for TempPgContainer {
    fn drop(&mut self) {
        let _ = StdCommand::new("docker")
            .args(["rm", "-f", &self.name])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

struct ServerProcess {
    child: Child,
    addr: SocketAddr,
    _tempdir: tempfile::TempDir,
}

impl ServerProcess {
    async fn stop(mut self) {
        #[cfg(unix)]
        {
            if let Some(id) = self.child.id()
                && let Ok(raw_pid) = i32::try_from(id)
                && let Some(pid) = rustix::process::Pid::from_raw(raw_pid)
            {
                let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
            }
            let _ = timeout(Duration::from_secs(15), self.child.wait()).await;
        }
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            i += 2;
            while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
        } else {
            out.push(char::from(bytes[i]));
            i += 1;
        }
    }
    out
}

fn extract_listen_addr(lines: &[String]) -> Option<SocketAddr> {
    for line in lines {
        if !line.contains("listening") {
            continue;
        }
        for token in line.split_whitespace() {
            if let Some(value) = token.strip_prefix("listen_addr=")
                && let Ok(addr) = value.parse::<SocketAddr>()
            {
                return Some(addr);
            }
        }
    }
    None
}

async fn spawn_api_binary(
    pg: &TempPgContainer,
    worker_url: Option<&str>,
    shared_dir: &Path,
) -> ServerProcess {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        let tempdir = tempfile::Builder::new()
            .tempdir_in(shared_dir)
            .expect("config tempdir");
        let config_path = tempdir.path().join("config.toml");
        let attachment_dir = tempdir.path().join("attachments");
        let worker_lines = match worker_url {
            Some(url) => format!(
                "preview_worker_url = \"{url}\"\npreview_worker_token = \"{WORKER_TOKEN}\"\n"
            ),
            None => String::new(),
        };
        std::fs::write(
            &config_path,
            format!(
                r#"
bootstrap_token = "{BOOTSTRAP}"
database_url = "{}"
listen_addr = "127.0.0.1:0"
api_enabled = true
run_migrations = true
attachments_mode = "off"
attachment_dir = "{}"
owner_email = "{OWNER_EMAIL}"
owner_password = "{OWNER_PASSWORD}"
preview_timeout_ms = 90000
{worker_lines}"#,
                pg.database_url(),
                attachment_dir.display(),
            ),
        )
        .expect("write server config");

        let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-connect-server"))
            .arg("--config")
            .arg(&config_path)
            .current_dir(tempdir.path())
            .env("RUST_LOG", "info")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn server binary");

        let logs = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(stdout) = child.stdout.take() {
            let logs_clone = logs.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    logs_clone.lock().expect("logs").push(strip_ansi(&line));
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let logs_clone = logs.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    logs_clone.lock().expect("logs").push(strip_ansi(&line));
                }
            });
        }

        let attempt_deadline = (Instant::now() + Duration::from_secs(30)).min(deadline);
        loop {
            let found_addr = { extract_listen_addr(&logs.lock().expect("logs")) };
            if let Some(addr) = found_addr {
                return ServerProcess {
                    child,
                    addr,
                    _tempdir: tempdir,
                };
            }
            if Instant::now() >= attempt_deadline {
                let _ = child.kill().await;
                let _ = child.wait().await;
                break;
            }
            tokio::select! {
                status = child.wait() => {
                    let _ = status;
                    break;
                }
                _ = sleep(Duration::from_millis(100)) => {}
            }
        }
        assert!(
            Instant::now() < deadline,
            "server binary failed to start with PostgreSQL: {}",
            logs.lock().expect("logs").join("\n")
        );
        sleep(Duration::from_millis(500)).await;
    }
}

async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
) -> HttpResponse {
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if let Some(token) = token {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if !body.is_empty() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    req.push_str("\r\n");
    req.push_str(body);
    raw_request(addr, req.as_bytes()).await
}

fn assert_no_store(response: &HttpResponse) {
    assert_eq!(
        response.header("cache-control"),
        Some("no-store"),
        "expected no-store, got headers {:?}",
        response.headers
    );
}

fn extract_string_field(json_body: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\":\"");
    let start = json_body.find(&needle)? + needle.len();
    let rest = &json_body[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn api_binary_mounts_preview_worker_metrics_route_and_preserves_system_metrics() {
    let require_pg = std::env::var("DSH_CONNECT_REQUIRE_PG").as_deref() == Ok("1");
    let Some(image) = docker_available_with_pg18_image() else {
        assert!(
            !require_pg,
            "DSH_CONNECT_REQUIRE_PG=1 requires Docker and local postgres:18 image"
        );
        eprintln!(
            "skipping main API binary PG18 test: Docker or local postgres:18 image unavailable"
        );
        return;
    };

    let mock_worker = MockWorkerServer::start().await;
    let pg = TempPgContainer::start(image).await;
    let shared_temp = tempfile::tempdir().expect("shared temp dir");

    // Instance 1: preview_worker_url configured pointing to the mock Worker.
    let server = spawn_api_binary(&pg, Some(&mock_worker.url), shared_temp.path()).await;
    let addr = server.addr;

    // 1. Missing/wrong credentials -> 401 without any upstream Worker request.
    for token in [None, Some("wrong-token")] {
        let response = http(addr, "GET", "/v1/admin/preview-worker/metrics", token, "").await;
        assert_eq!(response.status, 401, "{}", response.text_body());
        assert_no_store(&response);
        assert!(response.text_body().contains("\"code\":\"unauthorized\""));
    }
    assert_eq!(mock_worker.hits(), 0, "401 must not call Worker");

    // 2. Bootstrap token -> full strict DTO (13 keys, extra upstream field dropped).
    let ok_body = r#"{"status":"ok","workerVersion":"0.4.1","sampledAt":"2026-12-27T04:34:08Z","processStartedAt":"2026-12-24T20:16:42Z","uptimeSeconds":202646,"cpuUsagePercent":6.4,"logicalCpuCount":8,"memoryRssBytes":134846669,"threadCount":18,"sampleWindowMs":5002,"activeJobs":1,"queuedJobs":0,"maxConcurrency":2}"#;
    let full = http(
        addr,
        "GET",
        "/v1/admin/preview-worker/metrics",
        Some(BOOTSTRAP),
        "",
    )
    .await;
    assert_eq!(full.status, 200, "{}", full.text_body());
    assert_no_store(&full);
    assert_eq!(full.text_body(), ok_body);
    assert_eq!(mock_worker.hits(), 1);
    assert_eq!(
        mock_worker
            .state
            .seen_paths
            .lock()
            .expect("paths")
            .as_slice(),
        ["/internal/metrics".to_owned()]
    );
    assert_eq!(
        mock_worker.state.seen_auth.lock().expect("auth").as_slice(),
        [Some(format!("Bearer {WORKER_TOKEN}"))]
    );

    // 3. Real Owner Admin session login -> session token also authorized.
    let login_body = format!(r#"{{"email":"{OWNER_EMAIL}","password":"{OWNER_PASSWORD}"}}"#);
    let login = http(addr, "POST", "/v1/admin/auth/login", None, &login_body).await;
    assert_eq!(login.status, 200, "{}", login.text_body());
    let owner_token = extract_string_field(&login.text_body(), "token").expect("login token");
    let owner_resp = http(
        addr,
        "GET",
        "/v1/admin/preview-worker/metrics",
        Some(&owner_token),
        "",
    )
    .await;
    assert_eq!(owner_resp.status, 200, "{}", owner_resp.text_body());
    assert_eq!(owner_resp.text_body(), ok_body);

    // 4. Existing Server process metrics endpoint remains intact and independent.
    let sys = http(addr, "GET", "/v1/admin/system-metrics", Some(BOOTSTRAP), "").await;
    assert_eq!(sys.status, 200, "{}", sys.text_body());
    assert_no_store(&sys);
    let sys_text = sys.text_body();
    assert!(!sys_text.contains("workerVersion"), "{sys_text}");
    assert!(
        sys_text.contains("\"status\":\"ok\"") || sys_text.contains("\"status\":\"warming_up\""),
        "{sys_text}"
    );
    for key in [
        "\"status\":",
        "\"sampledAt\":",
        "\"sampleWindowMs\":",
        "\"processStartedAt\":",
        "\"uptimeSeconds\":",
        "\"cpuUsagePercent\":",
        "\"logicalCpuCount\":",
        "\"memoryRssBytes\":",
        "\"threadCount\":",
    ] {
        assert!(sys_text.contains(key), "missing {key} in {sys_text}");
    }
    assert_eq!(sys_text.matches("\":").count(), 9, "{sys_text}");

    // 5. Old Worker 404 -> 200 unsupported.
    mock_worker.set_mode(WorkerMode::NotFound);
    let unsupported = http(
        addr,
        "GET",
        "/v1/admin/preview-worker/metrics",
        Some(BOOTSTRAP),
        "",
    )
    .await;
    assert_eq!(unsupported.status, 200);
    assert_no_store(&unsupported);
    assert_eq!(unsupported.text_body(), r#"{"status":"unsupported"}"#);

    // 6. Upstream Worker 401 / 500 -> 503 preview_worker_metrics_unavailable (never 401).
    for mode in [WorkerMode::Unauthorized, WorkerMode::ServerError] {
        mock_worker.set_mode(mode);
        let before = mock_worker.hits();
        let unavailable = http(
            addr,
            "GET",
            "/v1/admin/preview-worker/metrics",
            Some(&owner_token),
            "",
        )
        .await;
        assert_eq!(unavailable.status, 503, "{}", unavailable.text_body());
        assert_no_store(&unavailable);
        assert_eq!(
            unavailable.text_body(),
            r#"{"v":1,"error":{"code":"preview_worker_metrics_unavailable","message":"preview Worker metrics are temporarily unavailable","retryable":true}}"#
        );
        assert!(!unavailable.text_body().contains("must not leak"));
        assert_eq!(mock_worker.hits(), before + 1);
    }

    server.stop().await;
    // Server shutdown must not touch running PostgreSQL container yet (shared below).

    // Instance 2: no preview_worker_url -> 200 not_configured with zero upstream hits.
    let unconfigured_server = spawn_api_binary(&pg, None, shared_temp.path()).await;
    let before_hits = mock_worker.hits();
    let not_configured = http(
        unconfigured_server.addr,
        "GET",
        "/v1/admin/preview-worker/metrics",
        Some(BOOTSTRAP),
        "",
    )
    .await;
    assert_eq!(not_configured.status, 200, "{}", not_configured.text_body());
    assert_no_store(&not_configured);
    assert_eq!(not_configured.text_body(), r#"{"status":"not_configured"}"#);
    assert_eq!(
        mock_worker.hits(),
        before_hits,
        "not_configured must not call Worker"
    );
    unconfigured_server.stop().await;

    mock_worker.stop().await;
    drop(pg);
}
