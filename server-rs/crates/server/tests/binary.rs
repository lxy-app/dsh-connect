//! Real binary tests for `dsh-connect-server` (health mode, no PostgreSQL required).

mod support;

use std::{
    net::SocketAddr,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::{Instant, timeout},
};

use support::{
    assert_connection_closed, assert_elapsed_between, raw_request, read_response, read_until_eof,
};

struct BinaryProcess {
    child: Child,
    addr: SocketAddr,
    _tempdir: tempfile::TempDir,
    logs: Arc<Mutex<Vec<String>>>,
}

impl BinaryProcess {
    fn log_text(&self) -> String {
        self.logs.lock().expect("logs mutex").join("\n")
    }

    #[cfg(unix)]
    fn signal(&self, signal: rustix::process::Signal) {
        let raw_pid = i32::try_from(self.child.id().expect("child pid")).expect("pid fits i32");
        let pid = rustix::process::Pid::from_raw(raw_pid).expect("valid non-zero pid");
        rustix::process::kill_process(pid, signal).expect("send signal to server binary");
    }

    async fn force_kill(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

async fn spawn_health_binary() -> BinaryProcess {
    let tempdir = tempfile::tempdir().expect("config tempdir");
    let config_path = tempdir.path().join("config.toml");
    std::fs::write(
        &config_path,
        r#"
bootstrap_token = "transport-test-bootstrap-token-0123456789abcdef"
database_url = "postgres://unused:unused@127.0.0.1:5432/unused?sslmode=disable"
listen_addr = "127.0.0.1:0"
api_enabled = false
run_migrations = false
attachments_mode = "off"
"#,
    )
    .expect("write config");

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

    let stdout = child.stdout.take().expect("stdout piped");
    let stderr = child.stderr.take().expect("stderr piped");
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let notify = Arc::new(tokio::sync::Notify::new());

    let out_logs = Arc::clone(&logs);
    let out_notify = Arc::clone(&notify);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            out_logs.lock().expect("logs mutex").push(strip_ansi(&line));
            out_notify.notify_waiters();
        }
    });

    let err_logs = Arc::clone(&logs);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            err_logs.lock().expect("logs mutex").push(strip_ansi(&line));
        }
    });

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let found_addr = extract_listen_addr(&logs.lock().expect("logs mutex"));
        if let Some(addr) = found_addr {
            return BinaryProcess {
                child,
                addr,
                _tempdir: tempdir,
                logs,
            };
        }
        if Instant::now() >= deadline {
            panic!(
                "server binary did not log listening address in 10s; logs:\n{}",
                logs.lock().expect("logs mutex").join("\n")
            );
        }
        tokio::select! {
            _ = notify.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            status = child.wait() => {
                panic!("server binary exited early ({status:?}): {}", logs.lock().expect("logs mutex").join("\n"));
            }
        }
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

fn request_with_total_header_bytes(total: usize) -> Vec<u8> {
    let prefix = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-Pad: ";
    let suffix = b"\r\n\r\n";
    let pad = total - prefix.len() - suffix.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(prefix);
    out.resize(prefix.len() + pad, b'x');
    out.extend_from_slice(suffix);
    out
}

#[tokio::test]
async fn binary_transport_normal_cleaning_limits_and_404_405() {
    let mut process = spawn_health_binary().await;
    let addr = process.addr;

    // Normal request works.
    let health = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(health.status, 200);
    assert_eq!(health.text_body(), "{\"status\":\"ok\"}");

    // Health-only mode does not mount the Rust API-only process metrics extension.
    let metrics = raw_request(
        addr,
        b"GET /v1/admin/system-metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(metrics.status, 404);
    assert_eq!(metrics.text_body(), "404 page not found\n");

    // Health-only mode also does not mount Preview Worker metrics aggregation.
    let worker_metrics = raw_request(
        addr,
        b"GET /v1/admin/preview-worker/metrics HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer transport-test-bootstrap-token-0123456789abcdef\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(worker_metrics.status, 404);
    assert_eq!(worker_metrics.text_body(), "404 page not found\n");

    // Keep-alive works within the window on default config.
    let mut ka = TcpStream::connect(addr).await.expect("connect keepalive");
    ka.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write ka 1");
    assert_eq!(read_response(&mut ka, false).await.status, 200);
    ka.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write ka 2");
    assert_eq!(read_response(&mut ka, false).await.status, 200);
    drop(ka);

    // 307 literal //, ., .. with query preserved.
    let redirect = raw_request(
        addr,
        b"GET //healthz?token=abc&b=2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(redirect.status, 307);
    assert_eq!(redirect.header("location"), Some("/healthz?token=abc&b=2"));

    let dot_redirect = raw_request(
        addr,
        b"GET /v1/./sessions/../devices?cursor=x%2Fy HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(dot_redirect.status, 307);
    assert_eq!(
        dot_redirect.header("location"),
        Some("/v1/devices?cursor=x%2Fy")
    );

    // %2F never becomes a separator; %2e%2e is not cleaned as `..`.
    let encoded = raw_request(
        addr,
        b"GET /a%2Fb//c HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(encoded.status, 307);
    assert_eq!(encoded.header("location"), Some("/a%2Fb/c"));

    let encoded_dot = raw_request(
        addr,
        b"GET /%2e%2e/healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(encoded_dot.status, 404);
    assert!(encoded_dot.header("location").is_none());

    // Trailing slash does not get an extra redirect.
    let trailing = raw_request(
        addr,
        b"GET /healthz/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(trailing.status, 404);
    assert!(trailing.header("location").is_none());

    // Outer CORS intercepts every OPTIONS (including `*`) ahead of path canonicalization,
    // returning 204 rather than the 400 asterisk rejection.
    let mut star = TcpStream::connect(addr).await.expect("connect star");
    star.write_all(b"OPTIONS * HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .expect("write OPTIONS *");
    let star_resp = read_response(&mut star, false).await;
    assert_eq!(star_resp.status, 204);
    assert!(star_resp.body.is_empty());
    assert_eq!(
        read_until_eof(&mut star, Duration::from_secs(2))
            .await
            .len(),
        0
    );

    // 404 and 405 remain intact (not swallowed or redirected).
    let not_found = raw_request(
        addr,
        b"GET /v1/not-implemented HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(not_found.status, 404);

    let method_not_allowed = raw_request(
        addr,
        b"POST /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert_eq!(method_not_allowed.status, 405);

    // Header byte limit: 16384 accepted, 16385 and larger rejected with 431.
    let exact = raw_request(addr, &request_with_total_header_bytes(16 * 1024)).await;
    assert_eq!(exact.status, 200);

    let over = raw_request(addr, &request_with_total_header_bytes(16 * 1024 + 1)).await;
    assert_eq!(over.status, 431);

    // h2c preface rejected, never reaches business.
    let mut preface = TcpStream::connect(addr).await.expect("connect preface");
    preface
        .write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
        .await
        .expect("write preface");
    let preface_resp = read_until_eof(&mut preface, Duration::from_secs(2)).await;
    assert!(
        preface_resp.is_empty() || preface_resp.starts_with(b"HTTP/1.1 400"),
        "unexpected h2c preface response: {preface_resp:?}"
    );

    process.force_kill().await;
}

#[tokio::test]
async fn binary_slow_header_timer_and_exact_keepalive_idle_gap() {
    let mut process = spawn_health_binary().await;
    let addr = process.addr;

    // Run slow trickle and keep-alive idle concurrently: both have a 10s deadline.
    let (trickle_result, keepalive_result) = tokio::join!(
        async {
            let stream = TcpStream::connect(addr).await.expect("connect trickle");
            let (mut reader, mut writer) = tokio::io::split(stream);
            writer
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Trickle: ")
                .await
                .expect("write trickle head");
            let started = Instant::now();
            let writer_task = tokio::spawn(async move {
                for _ in 0..70 {
                    if writer.write_all(b"a").await.is_err() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            });

            let mut received = Vec::new();
            let mut buf = [0u8; 512];
            loop {
                let n = timeout(Duration::from_secs(15), reader.read(&mut buf))
                    .await
                    .expect("slow trickle socket must close within 15s")
                    .expect("trickle read");
                if n == 0 {
                    break;
                }
                received.extend_from_slice(&buf[..n]);
            }
            writer_task.abort();
            (started, received)
        },
        async {
            let mut stream = TcpStream::connect(addr).await.expect("connect idle ka");
            // Verify an idle gap of 2s is still fine and keep-alive remains usable.
            stream
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .expect("write first ka request");
            assert_eq!(read_response(&mut stream, false).await.status, 200);
            tokio::time::sleep(Duration::from_secs(2)).await;
            stream
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .expect("write second ka request after 2s idle");
            assert_eq!(read_response(&mut stream, false).await.status, 200);

            // Now leave fully idle: measure exact server-initiated close time.
            let idle_started = Instant::now();
            let leftover = read_until_eof(&mut stream, Duration::from_secs(15)).await;
            (idle_started, leftover)
        }
    );

    let (trickle_started, trickle_bytes) = trickle_result;
    assert!(
        trickle_bytes.is_empty(),
        "slow header must never enter business or emit HTTP response: {}",
        String::from_utf8_lossy(&trickle_bytes)
    );
    assert_elapsed_between(
        trickle_started,
        Duration::from_secs(9),
        Duration::from_secs(13),
        "10s header read timer on trickled slow headers",
    );

    let (idle_started, idle_leftover) = keepalive_result;
    assert!(
        idle_leftover.is_empty(),
        "no extra data after keep-alive close"
    );
    assert_elapsed_between(
        idle_started,
        Duration::from_secs(9),
        Duration::from_secs(13),
        "keep-alive idle reclamation (expected 10s hyper limit)",
    );

    process.force_kill().await;
}

#[cfg(unix)]
#[tokio::test]
async fn binary_sigint_stops_accept_and_exits_within_budget() {
    signal_shutdown_exits(2).await;
}

#[cfg(unix)]
#[tokio::test]
async fn binary_sigterm_stops_accept_and_exits_within_budget() {
    signal_shutdown_exits(15).await;
}

#[cfg(unix)]
async fn signal_shutdown_exits(signum: i32) {
    let mut process = spawn_health_binary().await;
    let addr = process.addr;

    // Open an idle keep-alive connection and an incomplete header connection.
    let mut keepalive = TcpStream::connect(addr).await.expect("connect keepalive");
    keepalive
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write health");
    assert_eq!(read_response(&mut keepalive, false).await.status, 200);

    let mut partial = TcpStream::connect(addr).await.expect("connect partial");
    partial
        .write_all(b"GET /healthz HTTP/1.1\r\nX-Partial: ")
        .await
        .expect("write partial");

    let signal = if signum == 2 {
        rustix::process::Signal::INT
    } else {
        rustix::process::Signal::TERM
    };
    let started = Instant::now();
    process.signal(signal);

    let exit_status = timeout(Duration::from_secs(15), process.child.wait())
        .await
        .expect("process must exit well within 45s budget")
        .expect("wait child");
    assert!(
        exit_status.success(),
        "graceful signal shutdown must exit 0: {exit_status}, logs:\n{}",
        process.log_text()
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "health mode graceful exit should be immediate, took {:?}",
        started.elapsed()
    );

    // Listening socket is closed: fresh TCP connections are refused.
    let connect_result = TcpStream::connect(addr).await;
    assert!(
        connect_result.is_err(),
        "port must refuse connections after shutdown"
    );

    // Existing connections are closed as the process exits cleanly.
    assert_connection_closed(&mut keepalive, Duration::from_secs(2)).await;
    assert_connection_closed(&mut partial, Duration::from_secs(2)).await;

    process.force_kill().await;
}
