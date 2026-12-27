//! Main Server CORS, route-level 404/405, and readiness tests:
//! - in-memory merged routers composed with `serve_mux_clean` exactly like `main.rs`;
//! - real in-process HTTP/1.1 transport readiness before/after shutdown flag flip;
//! - real `dsh-connect-server` binary in default health mode (`api_enabled = false`).

mod support;

use std::{
    net::SocketAddr,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post},
};
use dsh_connect_adapter::http::{self, CorsPolicy, ReadinessState};
use dsh_connect_app::HealthService;
use dsh_connect_server::transport::{self, TransportConfig, serve_mux_clean};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time::Instant,
};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

use support::{raw_request, raw_request_with_head_flag};

fn main_like_router(inner: Router, policy: CorsPolicy) -> Router {
    // Mirrors main.rs layering: route fallbacks -> request logs -> serve_mux_clean -> CORS.
    http::with_cors(
        http::with_route_error_fallbacks(inner)
            .layer(middleware::from_fn(http::log_requests))
            .layer(middleware::from_fn(serve_mux_clean)),
        policy,
    )
}

fn json_response(status: StatusCode, body: &'static str) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/json"),
    );
    response
}

async fn deny_unauthenticated(request: Request, next: Next) -> Response {
    if request.headers().contains_key(header::AUTHORIZATION) {
        next.run(request).await
    } else {
        json_response(
            StatusCode::UNAUTHORIZED,
            r#"{"error":{"code":"unauthorized"}}"#,
        )
    }
}

fn sample_business_router() -> Router {
    Router::new()
        .route("/v1/admin/auth/me", get(|| async { "me" }))
        .route(
            "/v1/admin/users/{userId}",
            delete(|| async { "del" }).patch(|| async { "patch" }),
        )
        .route("/v1/mobile/prompt", post(|| async { "prompt" }))
        .route_layer(middleware::from_fn(deny_unauthenticated))
        .merge(Router::new().route(
            "/v1/missing-resource",
            get(|| async {
                json_response(
                    StatusCode::NOT_FOUND,
                    r#"{"error":{"code":"not_found","message":"absent"}}"#,
                )
            }),
        ))
}

async fn oneshot(app: &Router, method: &str, uri: &str, origin: Option<&str>) -> Response {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(origin) = origin {
        builder = builder.header(header::ORIGIN, origin);
    }
    app.clone()
        .oneshot(builder.body(Body::empty()).expect("request"))
        .await
        .expect("response")
}

async fn body_of(response: Response) -> Vec<u8> {
    to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body")
        .to_vec()
}

fn header_str<'a>(response: &'a Response, name: &str) -> Option<&'a str> {
    response.headers().get(name).and_then(|v| v.to_str().ok())
}

#[tokio::test]
async fn in_memory_merged_router_cors_404_405_and_readiness() {
    let app = main_like_router(
        http::router_with_readiness(
            HealthService::new(),
            ReadinessState::health_mode(CancellationToken::new()),
        )
        .merge(sample_business_router()),
        CorsPolicy::new(""),
    );

    // CORS + path cleaning order: non-OPTIONS `//` still redirects 307 with CORS headers.
    let redirect = oneshot(&app, "GET", "//healthz?x=1", Some("http://localhost:5173")).await;
    assert_eq!(redirect.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(header_str(&redirect, "location"), Some("/healthz?x=1"));
    assert_eq!(
        header_str(&redirect, "access-control-allow-origin"),
        Some("http://localhost:5173")
    );

    // OPTIONS beats path cleaning (no 307 on //) and routing/auth (no 401/404).
    for uri in ["//v1//devices", "/v1/not-a-route", "/v1/mobile/prompt", "*"] {
        let preflight = oneshot(&app, "OPTIONS", uri, Some("http://127.0.0.1:5173")).await;
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT, "{uri}");
        assert_eq!(
            header_str(&preflight, "access-control-allow-origin"),
            Some("http://127.0.0.1:5173")
        );
        assert_eq!(
            header_str(&preflight, "access-control-allow-methods"),
            Some("GET, POST, PATCH, PUT, DELETE, OPTIONS")
        );
        assert_eq!(
            header_str(&preflight, "access-control-allow-headers"),
            Some("Authorization, Content-Type")
        );
        assert_eq!(
            header_str(&preflight, "access-control-allow-credentials"),
            Some("true")
        );
        assert_eq!(
            header_str(&preflight, "access-control-max-age"),
            Some("600")
        );
        assert_eq!(header_str(&preflight, "vary"), Some("Origin"));
        assert!(body_of(preflight).await.is_empty());
    }

    // Disallowed origin OPTIONS still 204 without any CORS headers.
    let evil_options = oneshot(
        &app,
        "OPTIONS",
        "/v1/not-a-route",
        Some("https://evil.example"),
    )
    .await;
    assert_eq!(evil_options.status(), StatusCode::NO_CONTENT);
    assert!(header_str(&evil_options, "access-control-allow-origin").is_none());
    assert!(header_str(&evil_options, "vary").is_none());

    // Route-level 404 plain text.
    let nf = oneshot(&app, "GET", "/v1/devices/", None).await;
    assert_eq!(nf.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        header_str(&nf, "content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(header_str(&nf, "x-content-type-options"), Some("nosniff"));
    assert_eq!(header_str(&nf, "allow"), None);
    assert_eq!(body_of(nf).await, b"404 page not found\n");

    // 405 Allow uses the fixed alphabetical method order joined by ", " even for path parameter routes.
    let mna = oneshot(&app, "PUT", "/v1/admin/users/usr_42", None).await;
    assert_eq!(mna.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(header_str(&mna, "allow"), Some("DELETE, PATCH"));
    assert_eq!(
        header_str(&mna, "content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(header_str(&mna, "x-content-type-options"), Some("nosniff"));
    assert_eq!(body_of(mna).await, b"Method Not Allowed\n");

    let mna_get = oneshot(&app, "PATCH", "/v1/admin/auth/me", None).await;
    assert_eq!(mna_get.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(header_str(&mna_get, "allow"), Some("GET, HEAD"));
    assert_eq!(body_of(mna_get).await, b"Method Not Allowed\n");

    // HEAD responses carry no body (404 and 405).
    let head_404 = oneshot(&app, "HEAD", "/v1/no-such", None).await;
    assert_eq!(head_404.status(), StatusCode::NOT_FOUND);
    assert!(body_of(head_404).await.is_empty());

    let head_405 = oneshot(&app, "HEAD", "/v1/mobile/prompt", None).await;
    assert_eq!(head_405.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(header_str(&head_405, "allow"), Some("POST"));
    assert!(body_of(head_405).await.is_empty());

    // Matched route auth failures stay JSON; business JSON 404 stays JSON.
    let unauth = oneshot(&app, "GET", "/v1/admin/auth/me", None).await;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        header_str(&unauth, "content-type"),
        Some("application/json")
    );

    let business_404 = oneshot(&app, "GET", "/v1/missing-resource", None).await;
    assert_eq!(business_404.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        header_str(&business_404, "content-type"),
        Some("application/json")
    );
    assert_eq!(
        body_of(business_404).await,
        br#"{"error":{"code":"not_found","message":"absent"}}"#
    );

    // Readiness in health mode and after shutdown flip.
    assert_eq!(
        oneshot(&app, "GET", "/readyz", None).await.status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn real_http_transport_readyz_flips_on_shutdown_while_healthz_stays_200() {
    let shutdown_flag = CancellationToken::new();
    let inner = http::router_with_readiness(
        HealthService::new(),
        ReadinessState::health_mode(shutdown_flag.clone()),
    );
    let app = http::with_cors(
        http::with_route_error_fallbacks(inner).layer(middleware::from_fn(serve_mux_clean)),
        CorsPolicy::new(""),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let transport_shutdown = CancellationToken::new();
    let force_close = CancellationToken::new();
    let running = transport::serve(
        listener,
        app,
        TransportConfig::default(),
        transport_shutdown.clone(),
        force_close.clone(),
    );

    async fn get_path(addr: SocketAddr, path: &str) -> (u16, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).await.expect("connect");
        stream
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .expect("write request");
        let response = support::read_response(&mut stream, false).await;
        (response.status, response.body)
    }

    assert_eq!(
        get_path(addr, "/readyz").await,
        (200, br#"{"status":"ready"}"#.to_vec())
    );

    // Signal flips readiness immediately without querying anything.
    shutdown_flag.cancel();
    let (ready_status, ready_body) = get_path(addr, "/readyz").await;
    assert_eq!(ready_status, 503);
    assert_eq!(ready_body, br#"{"status":"not_ready"}"#);
    let (health_status, health_body) = get_path(addr, "/healthz").await;
    assert_eq!(health_status, 200);
    assert_eq!(health_body, br#"{"status":"ok"}"#);

    running.abort();
}

struct BinaryProcess {
    child: Child,
    addr: SocketAddr,
    _tempdir: tempfile::TempDir,
    logs: Arc<Mutex<Vec<String>>>,
}

impl BinaryProcess {
    async fn force_kill(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

async fn spawn_health_binary(admin_origin_line: &str) -> BinaryProcess {
    let tempdir = tempfile::tempdir().expect("config tempdir");
    let config_path = tempdir.path().join("config.toml");
    let config = format!(
        r#"
bootstrap_token = "http-surface-bootstrap-token-0123456789abcdef"
database_url = "postgres://unused:unused@127.0.0.1:1/unused?sslmode=disable"
listen_addr = "127.0.0.1:0"
api_enabled = false
run_migrations = false
attachments_mode = "off"
{admin_origin_line}
"#
    );
    std::fs::write(&config_path, config).expect("write config");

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

    {
        let logs = Arc::clone(&logs);
        let notify = Arc::clone(&notify);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                logs.lock().expect("logs mutex").push(strip_ansi(&line));
                notify.notify_waiters();
            }
        });
    }
    {
        let logs = Arc::clone(&logs);
        let notify = Arc::clone(&notify);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                logs.lock().expect("logs mutex").push(strip_ansi(&line));
                notify.notify_waiters();
            }
        });
    }

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let found = {
            let lines = logs.lock().expect("logs mutex");
            extract_listen_addr(&lines)
        };
        if let Some(addr) = found {
            return BinaryProcess {
                child,
                addr,
                _tempdir: tempdir,
                logs,
            };
        }
        assert!(
            Instant::now() < deadline,
            "server binary did not log listening address in 10s: {}",
            logs.lock().expect("logs mutex").join("\n")
        );
        tokio::select! {
            _ = notify.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            status = child.wait() => {
                panic!("server exited early ({status:?}): {}", logs.lock().expect("logs mutex").join("\n"));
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

fn assert_raw_cors_exact(resp: &support::HttpResponse, origin: &str) {
    assert_eq!(resp.header("access-control-allow-origin"), Some(origin));
    assert_eq!(resp.header("vary"), Some("Origin"));
    assert_eq!(
        resp.header("access-control-allow-credentials"),
        Some("true")
    );
    assert_eq!(
        resp.header("access-control-allow-headers"),
        Some("Authorization, Content-Type")
    );
    assert_eq!(
        resp.header("access-control-allow-methods"),
        Some("GET, POST, PATCH, PUT, DELETE, OPTIONS")
    );
    assert_eq!(resp.header("access-control-max-age"), Some("600"));
}

fn assert_raw_no_cors(resp: &support::HttpResponse) {
    for name in [
        "access-control-allow-origin",
        "vary",
        "access-control-allow-credentials",
        "access-control-allow-headers",
        "access-control-allow-methods",
        "access-control-max-age",
    ] {
        assert_eq!(resp.header(name), None, "unexpected {name} on {resp:?}");
    }
}

#[tokio::test]
async fn binary_health_mode_serves_cors_plain_404_405_and_readyz_without_db() {
    let mut process = spawn_health_binary("").await;
    let addr = process.addr;

    let health = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(health.status, 200);
    assert_eq!(health.text_body(), "{\"status\":\"ok\"}");
    assert_eq!(health.header("content-type"), Some("application/json"));

    // Health mode is ready without touching the unreachable database URL.
    let ready = raw_request(
        addr,
        b"GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(ready.status, 200);
    assert_eq!(ready.text_body(), "{\"status\":\"ready\"}");
    assert_eq!(ready.header("content-type"), Some("application/json"));
    assert_eq!(ready.header("cache-control"), Some("no-store"));

    // Default loopback development origin gets exact CORS headers.
    let cors_ok = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nOrigin: http://127.0.0.1:5173\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(cors_ok.status, 200);
    assert_raw_cors_exact(&cors_ok, "http://127.0.0.1:5173");

    let disallowed = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(disallowed.status, 200);
    assert_raw_no_cors(&disallowed);

    // OPTIONS ahead of routing/auth and path cleaning, with and without Origin.
    for (origin_header, expected_origin) in [
        (
            "Origin: http://localhost:5173\r\n",
            Some("http://localhost:5173"),
        ),
        ("", None),
        ("Origin: https://evil.example\r\n", None),
    ] {
        for path in ["/v1/mobile/me", "/v1/not-a-route", "//v1//unknown"] {
            let raw = format!(
                "OPTIONS {path} HTTP/1.1\r\nHost: localhost\r\n{origin_header}Connection: close\r\n\r\n"
            );
            let resp = raw_request(addr, raw.as_bytes()).await;
            assert_eq!(resp.status, 204, "OPTIONS {path}");
            assert!(resp.body.is_empty());
            match expected_origin {
                Some(origin) => assert_raw_cors_exact(&resp, origin),
                None => assert_raw_no_cors(&resp),
            }
        }
    }

    // OPTIONS * is also answered 204 by outermost CORS before asterisk-target rejection.
    let star = raw_request(
        addr,
        b"OPTIONS * HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(star.status, 204);
    assert_raw_cors_exact(&star, "http://localhost:5173");

    // Route-level plain 404 and 405 with nosniff and fixed Allow.
    let not_found = raw_request(
        addr,
        b"GET /v1/not-a-route HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(not_found.status, 404);
    assert_eq!(not_found.text_body(), "404 page not found\n");
    assert_eq!(
        not_found.header("content-type"),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(not_found.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(not_found.header("allow"), None);

    for method in ["POST", "PUT", "DELETE", "PURGE"] {
        let raw = format!(
            "{method} /healthz HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let mna = raw_request(addr, raw.as_bytes()).await;
        assert_eq!(mna.status, 405, "{method}");
        assert_eq!(mna.text_body(), "Method Not Allowed\n");
        assert_eq!(mna.header("allow"), Some("GET, HEAD"));
        assert_eq!(
            mna.header("content-type"),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(mna.header("x-content-type-options"), Some("nosniff"));
    }

    // HEAD responses carry no body over the wire.
    let head_404 = raw_request_with_head_flag(
        addr,
        b"HEAD /v1/not-a-route HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        true,
    )
    .await;
    assert_eq!(head_404.status, 404);
    assert!(head_404.body.is_empty());
    assert_eq!(head_404.header("x-content-type-options"), Some("nosniff"));

    let head_health = raw_request_with_head_flag(
        addr,
        b"HEAD /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        true,
    )
    .await;
    assert_eq!(head_health.status, 200);
    assert!(head_health.body.is_empty());

    // Non-OPTIONS path cleaning still runs inside CORS (307 keeps CORS headers).
    let clean = raw_request(
        addr,
        b"GET //healthz?x=1 HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(clean.status, 307);
    assert_eq!(clean.header("location"), Some("/healthz?x=1"));
    assert_raw_cors_exact(&clean, "http://localhost:5173");

    process.force_kill().await;
}

#[tokio::test]
async fn binary_configured_admin_origin_replaces_loopback_default() {
    let mut process = spawn_health_binary(
        r#"admin_origin = " https://admin.example.com , https://ops.example.com ""#,
    )
    .await;
    let addr = process.addr;

    let allowed_case = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nOrigin: HTTPS://ADMIN.EXAMPLE.COM\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(allowed_case.status, 200);
    assert_raw_cors_exact(&allowed_case, "HTTPS://ADMIN.EXAMPLE.COM");

    // Default loopback origin is NOT implicitly allowed once admin_origin is set.
    let loopback_now_denied = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(loopback_now_denied.status, 200);
    assert_raw_no_cors(&loopback_now_denied);

    let preflight_ok = raw_request(
        addr,
        b"OPTIONS /v1/admin/users HTTP/1.1\r\nHost: localhost\r\nOrigin: https://ops.example.com\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(preflight_ok.status, 204);
    assert_raw_cors_exact(&preflight_ok, "https://ops.example.com");

    let preflight_denied = raw_request(
        addr,
        b"OPTIONS /v1/admin/users HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(preflight_denied.status, 204);
    assert_raw_no_cors(&preflight_denied);

    // Exact match: trailing slash or subdomain does not match configured origin.
    let suffix = raw_request(
        addr,
        b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nOrigin: https://admin.example.com/\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_raw_no_cors(&suffix);

    process.force_kill().await;
}

#[tokio::test]
async fn binary_readyz_404_and_405_do_not_log_tokens_or_query_in_logs() {
    let mut process = spawn_health_binary("").await;
    let addr = process.addr;

    let _ = raw_request(
        addr,
        b"GET /v1/not-a-route?accessToken=super-secret-token&x=body HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    let _ = raw_request(
        addr,
        b"OPTIONS /v1/events/ws?accessToken=ws-secret-token HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    let _ = raw_request(
        addr,
        b"POST /healthz?token=another-secret HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    )
    .await;

    tokio::time::sleep(Duration::from_millis(100)).await;
    let logs = process.logs.lock().expect("logs mutex").join("\n");
    assert!(!logs.contains("super-secret-token"), "{logs}");
    assert!(!logs.contains("ws-secret-token"), "{logs}");
    assert!(!logs.contains("another-secret"), "{logs}");

    process.force_kill().await;
}
