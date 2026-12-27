//! Real binary tests for `dsh-connect-preview-worker` transport and shutdown.

#![cfg(unix)]

use std::{
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use rustix::process::Signal;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::{Instant, timeout},
};

#[derive(Debug)]
struct HttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl HttpResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

async fn read_response(stream: &mut TcpStream) -> HttpResponse {
    timeout(Duration::from_secs(5), async {
        let mut raw = Vec::new();
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            let mut chunk = [0u8; 1024];
            let n = stream.read(&mut chunk).await.expect("read head");
            assert!(n > 0, "EOF before response head: {raw:?}");
            raw.extend_from_slice(&chunk[..n]);
        };
        let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
        let mut lines = head.split("\r\n");
        let status_line = lines.next().expect("status line");
        assert!(
            status_line.starts_with("HTTP/1.1 "),
            "expected HTTP/1.1 response: {head:?}"
        );
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .expect("status code")
            .parse()
            .expect("numeric status");
        let mut headers = Vec::new();
        for line in lines {
            if line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                headers.push((k.trim().to_owned(), v.trim().to_owned()));
            }
        }
        let content_length = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = raw[header_end..].to_vec();
        while body.len() < content_length {
            let mut buf = vec![0u8; (content_length - body.len()).min(8192)];
            let n = stream.read(&mut buf).await.expect("read body");
            assert!(n > 0, "EOF before body complete");
            body.extend_from_slice(&buf[..n]);
        }
        HttpResponse {
            status,
            headers,
            body,
        }
    })
    .await
    .expect("response timeout")
}

async fn raw_request(addr: SocketAddr, bytes: &[u8]) -> HttpResponse {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    stream.write_all(bytes).await.expect("write request");
    read_response(&mut stream).await
}

async fn read_until_eof<R>(stream: &mut R, wait: Duration) -> Vec<u8>
where
    R: tokio::io::AsyncRead + Unpin,
{
    timeout(wait, async {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = stream.read(&mut buf).await.expect("read eof");
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        out
    })
    .await
    .expect("timed out waiting for EOF")
}

struct WorkerProcess {
    child: Child,
    addr: SocketAddr,
    _tempdir: tempfile::TempDir,
    marker: PathBuf,
    logs: Arc<Mutex<Vec<String>>>,
}

impl WorkerProcess {
    fn log_text(&self) -> String {
        self.logs.lock().expect("logs").join("\n")
    }

    fn signal(&self, signal: Signal) {
        let pid = rustix::process::Pid::from_raw(
            i32::try_from(self.child.id().expect("child pid")).expect("pid i32"),
        )
        .expect("nonzero pid");
        rustix::process::kill_process(pid, signal).expect("send signal");
    }

    async fn force_kill(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

async fn spawn_worker(soffice_script: &str) -> WorkerProcess {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let soffice = tempdir.path().join("fake-soffice");
    let marker = tempdir.path().join("soffice-ran");
    let script = soffice_script.replace("__MARKER__", &marker.to_string_lossy());
    std::fs::write(&soffice, script).expect("write fake soffice");
    std::fs::set_permissions(&soffice, std::fs::Permissions::from_mode(0o755))
        .expect("chmod fake soffice");

    let mut child = Command::new(env!("CARGO_BIN_EXE_dsh-connect-preview-worker"))
        .env_clear()
        .env(
            "DSH_CONNECT_PREVIEW_WORKER_TOKEN",
            "worker-transport-secret",
        )
        .env("DSH_CONNECT_PREVIEW_LISTEN_ADDR", "127.0.0.1:0")
        .env("DSH_CONNECT_PREVIEW_SOFFICE", &soffice)
        .env("DSH_CONNECT_MAX_PREVIEW_BYTES", "1048576")
        .env("DSH_CONNECT_PREVIEW_TIMEOUT", "60s")
        .env("DSH_CONNECT_PREVIEW_CONCURRENCY", "2")
        .env("RUST_LOG", "info")
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .current_dir(tempdir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn worker binary");

    let stdout = child.stdout.take().expect("stdout");
    let stderr = child.stderr.take().expect("stderr");
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let notify = Arc::new(tokio::sync::Notify::new());

    let out_logs = Arc::clone(&logs);
    let out_notify = Arc::clone(&notify);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            out_logs.lock().expect("logs").push(strip_ansi(&line));
            out_notify.notify_waiters();
        }
    });
    let err_logs = Arc::clone(&logs);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            err_logs.lock().expect("logs").push(strip_ansi(&line));
        }
    });

    let deadline = Instant::now() + Duration::from_secs(10);
    let addr = loop {
        if let Some(found) = extract_local_addr(&logs.lock().expect("logs")) {
            break found;
        }
        if Instant::now() >= deadline {
            panic!(
                "worker did not log listening addr: {}",
                logs.lock().expect("logs").join("\n")
            );
        }
        tokio::select! {
            _ = notify.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
        }
    };

    WorkerProcess {
        child,
        addr,
        _tempdir: tempdir,
        marker,
        logs,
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

fn extract_local_addr(lines: &[String]) -> Option<SocketAddr> {
    for line in lines {
        if !line.contains("listening") {
            continue;
        }
        for token in line.split_whitespace() {
            if let Some(value) = token.strip_prefix("local_addr=")
                && let Ok(addr) = value.parse::<SocketAddr>()
            {
                return Some(addr);
            }
        }
    }
    None
}

fn header_padded_request(total: usize) -> Vec<u8> {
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
async fn worker_binary_path_cleaning_headers_keepalive_and_404_405() {
    let mut worker = spawn_worker("#!/bin/sh\nexit 1\n").await;
    let addr = worker.addr;

    let health = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(health.status, 200);
    assert_eq!(health.text(), "ok\n");
    assert_eq!(
        health.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(health.header("cache-control"), Some("no-store"));

    // 404 and 405 bodies/headers stay unchanged.
    let not_found = raw_request(
        addr,
        b"GET /missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(not_found.status, 404);
    assert_eq!(not_found.text(), "404 page not found\n");
    assert_eq!(not_found.header("x-content-type-options"), Some("nosniff"));

    let method_not_allowed = raw_request(
        addr,
        b"GET /convert HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(method_not_allowed.status, 405);
    assert_eq!(method_not_allowed.header("allow"), Some("POST"));
    assert_eq!(method_not_allowed.text(), "Method Not Allowed\n");

    // Trailing slash is NOT redirected.
    let trailing = raw_request(
        addr,
        b"GET /healthz/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(trailing.status, 404);
    assert!(trailing.header("location").is_none());

    // 307 for literal //, ., .. preserving query and before /convert auth.
    let redir = raw_request(
        addr,
        b"GET //healthz?a=1&b=2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(redir.status, 307);
    assert_eq!(redir.header("location"), Some("/healthz?a=1&b=2"));

    let convert_redir = raw_request(
        addr,
        b"POST /./../convert//?ext=docx HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert_eq!(convert_redir.status, 307);
    assert_eq!(convert_redir.header("location"), Some("/convert/?ext=docx"));

    let convert_simple = raw_request(
        addr,
        b"POST //convert?x=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert_eq!(convert_simple.status, 307);
    assert_eq!(convert_simple.header("location"), Some("/convert?x=1"));

    let pct = raw_request(
        addr,
        b"GET /a%2Fb//c HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(pct.status, 307);
    assert_eq!(pct.header("location"), Some("/a%2Fb/c"));

    // OPTIONS * -> 400 + close.
    let mut star = TcpStream::connect(addr).await.expect("star");
    star.write_all(b"OPTIONS * HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write star");
    let star_resp = read_response(&mut star).await;
    assert_eq!(star_resp.status, 400);
    assert_eq!(star_resp.header("connection"), Some("close"));
    assert_eq!(
        read_until_eof(&mut star, Duration::from_secs(2))
            .await
            .len(),
        0
    );

    // 16 KiB header ceiling.
    assert_eq!(
        raw_request(addr, &header_padded_request(16 * 1024))
            .await
            .status,
        200
    );
    assert_eq!(
        raw_request(addr, &header_padded_request(16 * 1024 + 1))
            .await
            .status,
        431
    );

    // h2c preface rejected.
    let mut h2 = TcpStream::connect(addr).await.expect("h2");
    h2.write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
        .await
        .expect("write h2 preface");
    let h2_bytes = read_until_eof(&mut h2, Duration::from_secs(2)).await;
    assert!(h2_bytes.is_empty() || h2_bytes.starts_with(b"HTTP/1.1 400"));

    worker.force_kill().await;
}

#[tokio::test]
async fn worker_binary_slow_header_and_idle_keepalive_gap_10s() {
    let mut worker = spawn_worker("#!/bin/sh\necho ran >> __MARKER__\nexit 0\n").await;
    let addr = worker.addr;

    let (trickle, keepalive) = tokio::join!(
        async {
            let stream = TcpStream::connect(addr).await.expect("connect slow");
            let (mut reader, mut writer) = tokio::io::split(stream);
            writer
                .write_all(b"POST /convert HTTP/1.1\r\nHost: localhost\r\nX-Slow: ")
                .await
                .expect("write slow prefix");
            let started = Instant::now();
            let writer_task = tokio::spawn(async move {
                for _ in 0..70 {
                    if writer.write_all(b"x").await.is_err() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            });
            let received = read_until_eof(&mut reader, Duration::from_secs(15)).await;
            writer_task.abort();
            (started, received)
        },
        async {
            let mut stream = TcpStream::connect(addr).await.expect("connect ka");
            stream
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .expect("ka req 1");
            assert_eq!(read_response(&mut stream).await.status, 200);
            tokio::time::sleep(Duration::from_millis(300)).await;
            stream
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .expect("ka req 2");
            assert_eq!(read_response(&mut stream).await.status, 200);

            let idle_started = Instant::now();
            let leftover = read_until_eof(&mut stream, Duration::from_secs(15)).await;
            (idle_started, leftover)
        }
    );

    let (trickle_start, trickle_bytes) = trickle;
    assert!(
        trickle_bytes.is_empty(),
        "slow header must not receive response: {}",
        String::from_utf8_lossy(&trickle_bytes)
    );
    assert!(
        trickle_start.elapsed() >= Duration::from_secs(9)
            && trickle_start.elapsed() <= Duration::from_secs(13),
        "slow header closed after {:?} instead of ~10s",
        trickle_start.elapsed()
    );
    assert!(
        !worker.marker.exists(),
        "slow header must never enter convert handler or spawn converter"
    );

    let (idle_start, idle_leftover) = keepalive;
    assert!(idle_leftover.is_empty());
    assert!(
        idle_start.elapsed() >= Duration::from_secs(9)
            && idle_start.elapsed() <= Duration::from_secs(13),
        "keep-alive idle closed after {:?} instead of ~10s",
        idle_start.elapsed()
    );

    worker.force_kill().await;
}

#[tokio::test]
async fn worker_binary_sigint_stops_accept_and_exits_within_budget() {
    worker_signal_shutdown(Signal::INT).await;
}

#[tokio::test]
async fn worker_binary_sigterm_stops_accept_and_exits_within_budget() {
    worker_signal_shutdown(Signal::TERM).await;
}

async fn worker_signal_shutdown(signal: Signal) {
    let mut worker = spawn_worker("#!/bin/sh\nexit 1\n").await;
    let addr = worker.addr;

    let mut keepalive = TcpStream::connect(addr).await.expect("keepalive");
    keepalive
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write health");
    assert_eq!(read_response(&mut keepalive).await.status, 200);

    let started = Instant::now();
    worker.signal(signal);
    let status = timeout(Duration::from_secs(8), worker.child.wait())
        .await
        .expect("worker must exit well within 10s budget")
        .expect("wait child");
    assert!(
        status.success(),
        "expected exit 0, got {status}: {}",
        worker.log_text()
    );
    assert!(started.elapsed() < Duration::from_secs(4));
    assert!(
        TcpStream::connect(addr).await.is_err(),
        "accept socket closed"
    );
    let _ = read_until_eof(&mut keepalive, Duration::from_secs(2)).await;

    worker.force_kill().await;
}

#[tokio::test]
async fn worker_budget_aborts_hanging_conversion_within_10s_of_15s_grace() {
    // Fake soffice sleeps 30s (longer than worker's 10s shutdown budget, shorter than
    // nothing else in the test). Marker proves conversion actually started.
    let mut worker = spawn_worker("#!/bin/sh\necho started >> __MARKER__\nexec sleep 30\n").await;
    let addr = worker.addr;

    let mut convert_conn = TcpStream::connect(addr).await.expect("connect convert");
    convert_conn
        .write_all(
            b"POST /convert HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer worker-transport-secret\r\nX-DSH-Preview-Extension: docx\r\nContent-Type: application/octet-stream\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsource",
        )
        .await
        .expect("write convert request");

    // Wait until converter subprocess has really started.
    timeout(Duration::from_secs(5), async {
        while !worker.marker.exists() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("fake soffice started");

    let t0 = Instant::now();
    worker.signal(Signal::TERM);

    // While conversion is still hanging, listener socket must close immediately:
    // verify new TCP connects fail BEFORE the process exits.
    let refused_while_running = timeout(Duration::from_secs(2), async {
        loop {
            if TcpStream::connect(addr).await.is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(
        refused_while_running.is_ok(),
        "accept must stop immediately on SIGTERM"
    );
    assert!(
        worker.child.try_wait().expect("try_wait").is_none(),
        "process must still be draining in-flight conversion, not exited before budget"
    );

    // Now wait for exit: must be bounded by the 10s budget (not 30s conversion sleep),
    // and leave margin before compose's 15s stop_grace_period.
    let status = timeout(Duration::from_secs(14), worker.child.wait())
        .await
        .expect("worker must exit within 14s (< 15s compose grace)")
        .expect("wait worker");
    let elapsed = t0.elapsed();
    assert!(
        status.success(),
        "expected exit 0 after budget abort: {status}"
    );
    assert!(
        elapsed >= Duration::from_secs(8) && elapsed < Duration::from_secs(13),
        "hanging conversion should be bounded by ~10s total budget, took {elapsed:?}"
    );

    worker.force_kill().await;
}

#[tokio::test]
async fn worker_second_signal_force_exits_immediately_without_waiting_for_budget() {
    let mut worker = spawn_worker("#!/bin/sh\necho started >> __MARKER__\nexec sleep 30\n").await;
    let addr = worker.addr;

    let mut convert_conn = TcpStream::connect(addr).await.expect("connect convert");
    convert_conn
        .write_all(
            b"POST /convert HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer worker-transport-secret\r\nX-DSH-Preview-Extension: docx\r\nContent-Type: application/octet-stream\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsource",
        )
        .await
        .expect("write convert request");
    timeout(Duration::from_secs(5), async {
        while !worker.marker.exists() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("fake soffice started");

    worker.signal(Signal::TERM);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        worker.child.try_wait().expect("try_wait").is_none(),
        "worker should still be draining hanging conversion before second signal"
    );

    let second_at = Instant::now();
    worker.signal(Signal::INT);
    let status = timeout(Duration::from_secs(2), worker.child.wait())
        .await
        .expect("second signal must force exit promptly")
        .expect("wait worker");
    assert_eq!(
        status.code(),
        Some(130),
        "second SIGINT must exit via 128+SIGINT=130, got {status}"
    );
    assert!(second_at.elapsed() < Duration::from_secs(1));

    worker.force_kill().await;
}
