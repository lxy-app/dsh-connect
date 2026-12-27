//! Real TCP transport tests for hyper HTTP/1.1 serve loop and Go ServeMux cleaning.

mod support;

use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    extract::{ConnectInfo, WebSocketUpgrade, ws::WebSocket},
    http::StatusCode,
    response::Response,
    routing::get,
};
use dsh_connect_server::transport::{self, RunningServer, TransportConfig, serve_mux_clean};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;

use support::{assert_elapsed_between, raw_request, read_response, read_until_eof};

struct TestServer {
    addr: SocketAddr,
    shutdown: CancellationToken,
    force_close: CancellationToken,
    server: RunningServer,
}

impl TestServer {
    async fn stop(mut self) {
        self.shutdown.cancel();
        self.force_close.cancel();
        self.server.abort();
        let _ = (&mut self.server.join).await;
    }
}

fn test_router(hits: &Arc<AtomicUsize>) -> Router {
    let health_hits = Arc::clone(hits);
    Router::new()
        .route(
            "/healthz",
            get(move || {
                let hits = Arc::clone(&health_hits);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/connect-info",
            get(|ConnectInfo(addr): ConnectInfo<SocketAddr>| async move { addr.to_string() }),
        )
        .route(
            "/hang",
            get(|| async { std::future::pending::<Response>().await }),
        )
        .route("/ws", get(ws_echo))
        .fallback(|uri: axum::http::Uri| async move { (StatusCode::NOT_FOUND, uri.to_string()) })
}

async fn start_test_server(router: Router, config: TransportConfig) -> TestServer {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("local addr");
    let shutdown = CancellationToken::new();
    let force_close = CancellationToken::new();
    let server = transport::serve(
        listener,
        router.layer(axum::middleware::from_fn(serve_mux_clean)),
        config,
        shutdown.clone(),
        force_close.clone(),
    );
    TestServer {
        addr,
        shutdown,
        force_close,
        server,
    }
}

async fn ws_echo(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket: WebSocket| async move {
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, axum::extract::ws::Message::Close(_)) {
                break;
            }
            if socket.send(message).await.is_err() {
                break;
            }
        }
    })
}

#[tokio::test]
async fn serve_mux_redirects_preserve_query_escapes_and_skip_connect() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let server = start_test_server(router, TransportConfig::default()).await;

    // Literal //, ., .. get 307 with query preserved verbatim.
    let resp = raw_request(
        server.addr,
        b"GET //a//b?x=1&y=2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(resp.status, 307, "{resp:?}");
    assert_eq!(resp.header("location"), Some("/a/b?x=1&y=2"));
    assert_eq!(
        resp.text_body(),
        "<a href=\"/a/b?x=1&amp;y=2\">Temporary Redirect</a>.\n\n"
    );

    let dot = raw_request(
        server.addr,
        b"GET /a/./b/../c?z=3 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(dot.status, 307);
    assert_eq!(dot.header("location"), Some("/a/c?z=3"));

    // POST redirect has Location and empty body (matching Go ServeMux Redirect).
    let post = raw_request(
        server.addr,
        b"POST //convert?a=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert_eq!(post.status, 307);
    assert_eq!(post.header("location"), Some("/convert?a=1"));
    assert_eq!(post.body.len(), 0);
    assert_eq!(post.header("content-type"), None);

    // %2F must not be decoded into a separator; case and encoding preserved.
    let pct = raw_request(
        server.addr,
        b"GET /a%2Fb//c?keep=%2F HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(pct.status, 307);
    assert_eq!(pct.header("location"), Some("/a%2Fb/c?keep=%2F"));

    // %2e%2e is NOT literal `..`: no redirect, forwarded verbatim to router.
    let pct_dot = raw_request(
        server.addr,
        b"GET /a/%2e%2e/b HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(pct_dot.status, 404);
    assert!(pct_dot.header("location").is_none());
    assert_eq!(pct_dot.text_body(), "/a/%2e%2e/b");

    // Clean escaped path containing %2F is not rewritten before routing.
    let clean_pct = raw_request(
        server.addr,
        b"GET /a%2Fb HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(clean_pct.status, 404);
    assert_eq!(clean_pct.text_body(), "/a%2Fb");

    // CONNECT is never path-canonicalized (no 307).
    let connect = raw_request(
        server.addr,
        b"CONNECT //a/../b HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_ne!(connect.status, 307);
    assert!(connect.header("location").is_none());

    // Trailing slash is preserved by clean_path and does NOT get an extra redirect.
    let trailing_clean = raw_request(
        server.addr,
        b"GET /healthz/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(
        trailing_clean.status, 404,
        "trailing slash must not redirect"
    );
    assert!(trailing_clean.header("location").is_none());

    let doubled_trailing = raw_request(
        server.addr,
        b"GET /a//b/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(doubled_trailing.status, 307);
    assert_eq!(doubled_trailing.header("location"), Some("/a/b/"));

    // Clean normal request and 404/405 remain intact.
    let ok = raw_request(
        server.addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(ok.status, 200);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let missing = raw_request(
        server.addr,
        b"GET /definitely-missing HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(missing.status, 404);

    let method_not_allowed = raw_request(
        server.addr,
        b"POST /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert_eq!(method_not_allowed.status, 405);
    assert!(method_not_allowed.header("allow").is_some());

    server.stop().await;
}

#[tokio::test]
async fn asterisk_requests_return_400_close_and_never_run_pipelined_requests() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let server = start_test_server(router, TransportConfig::default()).await;

    for method in ["OPTIONS", "GET"] {
        let mut stream = TcpStream::connect(server.addr).await.expect("connect");
        // Pipeline an extra real request after `*`: server must close before running it.
        let pipelined = format!(
            "{method} * HTTP/1.1\r\nHost: localhost\r\n\r\nGET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n"
        );
        stream
            .write_all(pipelined.as_bytes())
            .await
            .expect("write asterisk + pipelined");

        let first = read_response(&mut stream, false).await;
        assert_eq!(first.status, 400);
        assert_eq!(first.header("connection"), Some("close"));
        assert_eq!(first.body.len(), 0);

        // Socket must be closed immediately after the 400 response (no second response).
        let mut extra = [0u8; 16];
        let n = timeout(Duration::from_secs(1), stream.read(&mut extra))
            .await
            .expect("socket must close after OPTIONS * / * 400")
            .expect("read after 400");
        assert_eq!(n, 0, "expected EOF, got extra bytes");
    }

    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "no business handler may run for `*`"
    );
    server.stop().await;
}

#[tokio::test]
async fn slow_and_trickling_headers_time_out_via_timer_without_entering_business() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let config = TransportConfig {
        header_read_timeout: Duration::from_millis(700),
        ..TransportConfig::default()
    };
    let server = start_test_server(router, config).await;

    // 1. Partial header with no completion: closed at timer deadline, no HTTP response.
    let started = Instant::now();
    let mut partial = TcpStream::connect(server.addr).await.expect("connect slow");
    partial
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Incomplete: ")
        .await
        .expect("write partial header");
    let bytes = read_until_eof(&mut partial, Duration::from_secs(4)).await;
    assert_elapsed_between(
        started,
        Duration::from_millis(550),
        Duration::from_secs(3),
        "partial header timeout",
    );
    assert!(
        bytes.is_empty(),
        "slow header must not yield HTTP response: {bytes:?}"
    );

    // 2. Trickling one byte every 50ms continuously: absolute timer still fires (~700ms).
    let trickle_stream = TcpStream::connect(server.addr)
        .await
        .expect("connect trickle");
    let (mut reader, mut writer) = tokio::io::split(trickle_stream);
    writer
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Long: ")
        .await
        .expect("write trickle prefix");
    let trickle_start = Instant::now();
    let write_handle = tokio::spawn(async move {
        for _ in 0..40 {
            if writer.write_all(b"a").await.is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });

    let mut response_bytes = Vec::new();
    let mut buf = [0u8; 256];
    loop {
        let n = timeout(Duration::from_secs(3), reader.read(&mut buf))
            .await
            .expect("trickle socket closed at timer deadline")
            .expect("trickle read");
        if n == 0 {
            break;
        }
        response_bytes.extend_from_slice(&buf[..n]);
    }
    assert_elapsed_between(
        trickle_start,
        Duration::from_millis(550),
        Duration::from_millis(2000),
        "trickling header absolute timer",
    );
    assert!(
        response_bytes.is_empty(),
        "trickled header must not produce response"
    );
    write_handle.abort();

    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "slow headers must never enter business router"
    );
    server.stop().await;
}

fn request_with_total_header_bytes(total: usize) -> Vec<u8> {
    let prefix = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-Pad: ";
    let suffix = b"\r\n\r\n";
    assert!(total >= prefix.len() + suffix.len());
    let pad = total - prefix.len() - suffix.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(prefix);
    out.resize(prefix.len() + pad, b'x');
    out.extend_from_slice(suffix);
    assert_eq!(out.len(), total);
    out
}

#[tokio::test]
async fn header_limit_accepts_16kib_and_rejects_larger_with_431() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let server = start_test_server(router, TransportConfig::default()).await;

    let exact = request_with_total_header_bytes(16 * 1024);
    let ok = raw_request(server.addr, &exact).await;
    assert_eq!(
        ok.status, 200,
        "16KiB exact header block must be accepted: {ok:?}"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let over = request_with_total_header_bytes(16 * 1024 + 1);
    let rejected = raw_request(server.addr, &over).await;
    assert_eq!(
        rejected.status, 431,
        ">16KiB headers must be rejected with 431"
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "oversized header must not enter business"
    );

    let much_larger = request_with_total_header_bytes(64 * 1024);
    let rejected_large = raw_request(server.addr, &much_larger).await;
    assert_eq!(rejected_large.status, 431);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    server.stop().await;
}

#[tokio::test]
async fn keepalive_reuses_within_window_and_reclaims_idle_conservatively() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let config = TransportConfig {
        header_read_timeout: Duration::from_millis(900),
        ..TransportConfig::default()
    };
    let server = start_test_server(router, config).await;

    let mut stream = TcpStream::connect(server.addr)
        .await
        .expect("connect keepalive");
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write req 1");
    let r1 = read_response(&mut stream, false).await;
    assert_eq!(r1.status, 200);

    tokio::time::sleep(Duration::from_millis(150)).await;
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write req 2");
    let r2 = read_response(&mut stream, false).await;
    assert_eq!(r2.status, 200, "keep-alive reuse within window must work");
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    // Idle connection is reclaimed near header_read_timeout (more conservative than 60s).
    let idle_started = Instant::now();
    let leftover = read_until_eof(&mut stream, Duration::from_secs(4)).await;
    assert!(
        leftover.is_empty(),
        "idle socket closed without extra response: {leftover:?}"
    );
    assert_elapsed_between(
        idle_started,
        Duration::from_millis(750),
        Duration::from_millis(2500),
        "idle keepalive reclamation",
    );

    server.stop().await;
}

#[tokio::test]
async fn h2c_preface_and_upgrade_header_never_enable_h2c() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let server = start_test_server(router, TransportConfig::default()).await;

    // h2c prior-knowledge preface must be rejected without reaching router.
    let mut preface = TcpStream::connect(server.addr)
        .await
        .expect("connect preface");
    preface
        .write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
        .await
        .expect("write preface");
    let preface_bytes = read_until_eof(&mut preface, Duration::from_secs(2)).await;
    assert!(
        preface_bytes.is_empty() || preface_bytes.starts_with(b"HTTP/1.1 400"),
        "h2c preface must be rejected, got {preface_bytes:?}"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    // `Upgrade: h2c` header must stay HTTP/1.1 and never switch protocol to h2c.
    let mut upgrade = TcpStream::connect(server.addr)
        .await
        .expect("connect upgrade");
    upgrade
        .write_all(
            b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n\r\n",
        )
        .await
        .expect("write h2c upgrade header");
    let upgrade_resp = read_response(&mut upgrade, false).await;
    assert_eq!(
        upgrade_resp.status, 200,
        "must serve plain HTTP/1.1, not h2c"
    );
    assert!(upgrade_resp.raw_head.starts_with("HTTP/1.1 "));
    assert_ne!(upgrade_resp.header("upgrade"), Some("h2c"));

    server.stop().await;
}

#[tokio::test]
async fn websocket_upgrade_real_handshake_and_frame_roundtrip() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let server = start_test_server(router, TransportConfig::default()).await;

    let url = format!("ws://{}/ws", server.addr);
    let (mut socket, response) = tokio_tungstenite::connect_async(url)
        .await
        .expect("websocket handshake");
    assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);

    socket
        .send(tokio_tungstenite::tungstenite::Message::Text(
            "ping-你好".into(),
        ))
        .await
        .expect("send text frame");
    let echoed = timeout(Duration::from_secs(3), socket.next())
        .await
        .expect("echo timeout")
        .expect("stream open")
        .expect("text frame ok");
    assert_eq!(
        echoed,
        tokio_tungstenite::tungstenite::Message::Text("ping-你好".into())
    );

    socket
        .send(tokio_tungstenite::tungstenite::Message::Binary(
            vec![0u8, 1, 2, 254, 255].into(),
        ))
        .await
        .expect("send binary frame");
    let echoed_bin = timeout(Duration::from_secs(3), socket.next())
        .await
        .expect("binary echo timeout")
        .expect("stream open")
        .expect("binary frame ok");
    assert_eq!(
        echoed_bin,
        tokio_tungstenite::tungstenite::Message::Binary(vec![0u8, 1, 2, 254, 255].into())
    );

    socket.close(None).await.expect("close ws");

    // ConnectInfo<SocketAddr> must still be populated by transport.
    let info = raw_request(
        server.addr,
        b"GET /connect-info HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(info.status, 200);
    assert!(
        info.text_body().starts_with("127.0.0.1:"),
        "ConnectInfo body: {}",
        info.text_body()
    );

    server.stop().await;
}

#[tokio::test]
async fn graceful_shutdown_stops_accept_and_force_close_aborts_hung_requests() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let mut server = start_test_server(router, TransportConfig::default()).await;

    // One in-flight never-ending request, plus one idle slow-header connection.
    let mut hanging = TcpStream::connect(server.addr).await.expect("connect hang");
    hanging
        .write_all(b"GET /hang HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("write hang request");

    let mut slow_idle = TcpStream::connect(server.addr)
        .await
        .expect("connect slow idle");
    slow_idle
        .write_all(b"GET /healthz HTTP/1.1\r\nX-Partial: ")
        .await
        .expect("write partial");

    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!server.server.join.is_finished());

    server.shutdown.cancel();

    // Listener socket must close immediately.
    timeout(Duration::from_secs(1), server.server.wait_listener_closed())
        .await
        .expect("listener closed promptly");
    let refused = TcpStream::connect(server.addr).await;
    assert!(
        refused.is_err(),
        "new TCP connect must be refused once listener dropped"
    );

    // Idle / slow-header connections are closed by graceful shutdown right away.
    let idle_eof = read_until_eof(&mut slow_idle, Duration::from_secs(2)).await;
    assert!(idle_eof.is_empty());

    // In-flight `/hang` handler is still running under graceful shutdown, not killed early.
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(
        !server.server.join.is_finished(),
        "in-flight request should still be draining during graceful shutdown"
    );

    // Budget expiry -> force_close aborts connection task/socket and finishes server task.
    server.force_close.cancel();
    timeout(Duration::from_secs(2), &mut server.server.join)
        .await
        .expect("server task must finish after force_close")
        .expect("join handle")
        .expect("serve ok");

    server.shutdown.cancel();
}

#[tokio::test]
async fn connection_admission_is_bounded_by_max_connections_semaphore() {
    let hits = Arc::new(AtomicUsize::new(0));
    let router = test_router(&hits);
    let config = TransportConfig {
        header_read_timeout: Duration::from_secs(10),
        max_connections: 2,
        ..TransportConfig::default()
    };
    let server = start_test_server(router, config).await;

    // Two connections hold slots with incomplete headers.
    let mut s1 = TcpStream::connect(server.addr).await.expect("s1");
    s1.write_all(b"GET / HTTP/1.1\r\n")
        .await
        .expect("s1 partial");
    let mut s2 = TcpStream::connect(server.addr).await.expect("s2");
    s2.write_all(b"GET / HTTP/1.1\r\n")
        .await
        .expect("s2 partial");
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Third connection cannot be accepted/served until a slot frees.
    let mut s3 = TcpStream::connect(server.addr).await.expect("s3");
    s3.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .expect("s3 write");
    let mut early = [0u8; 64];
    let early_result = timeout(Duration::from_millis(300), s3.read(&mut early)).await;
    assert!(
        early_result.is_err(),
        "third connection must be backpressured while 2 slots are occupied"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    // Free one slot -> third connection is accepted and served.
    drop(s1);
    drop(s2);
    let resp = read_response(&mut s3, false).await;
    assert_eq!(resp.status, 200);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    server.stop().await;
}
