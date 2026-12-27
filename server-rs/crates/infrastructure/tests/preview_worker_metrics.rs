//! HTTP-level tests for `PreviewService` as `PreviewWorkerMetricsSource` against
//! local mock Preview Workers. No PostgreSQL or LibreOffice is used.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{OriginalUri, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{
    PreviewWorkerMetricsOutcome, PreviewWorkerMetricsSource, PreviewWorkerMetricsUnavailable,
};
use dsh_connect_infrastructure::preview::{
    OfficePreview, PreviewConfig, PreviewError, PreviewService,
};
use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

const WORKER_TOKEN: &str = "preview-worker-secret-token";

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        static SEQUENCE: AtomicU64 = AtomicU64::new(1);
        let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "dsh-preview-worker-metrics-test-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temp test dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
enum MockMode {
    Respond { status: u16, body: String },
    Redirect { status: u16, location: String },
    HangHeaders,
    StallBody { prefix: String },
}

struct MockWorker {
    mode: Mutex<MockMode>,
    metrics_hits: AtomicUsize,
    other_hits: AtomicUsize,
    redirect_target_hits: AtomicUsize,
    convert_hits: AtomicUsize,
    seen_paths: Mutex<Vec<String>>,
    seen_auth: Mutex<Vec<Option<String>>>,
}

impl MockWorker {
    fn new(mode: MockMode) -> Arc<Self> {
        Arc::new(Self {
            mode: Mutex::new(mode),
            metrics_hits: AtomicUsize::new(0),
            other_hits: AtomicUsize::new(0),
            redirect_target_hits: AtomicUsize::new(0),
            convert_hits: AtomicUsize::new(0),
            seen_paths: Mutex::new(Vec::new()),
            seen_auth: Mutex::new(Vec::new()),
        })
    }

    fn set_mode(&self, mode: MockMode) {
        *self.mode.lock().expect("mode lock") = mode;
    }
}

struct RunningWorker {
    base_url: String,
    state: Arc<MockWorker>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl RunningWorker {
    async fn start(state: Arc<MockWorker>) -> Self {
        let router = Router::new()
            .route("/internal/metrics", get(mock_metrics_handler))
            .route("/redirect-target", get(mock_redirect_target))
            .route("/convert", post(mock_convert))
            .fallback(mock_other)
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock worker");
        let address = listener.local_addr().expect("local address");
        let cancel = CancellationToken::new();
        let shutdown = cancel.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async move { shutdown.cancelled().await })
                .await
                .expect("serve mock worker");
        });
        Self {
            base_url: format!("http://{address}"),
            state,
            cancel,
            task,
        }
    }

    fn url(&self, suffix: &str) -> String {
        format!("{}{}", self.base_url, suffix)
    }

    async fn stop(self) {
        self.cancel.cancel();
        let _ = self.task.await;
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn mock_metrics_handler(
    State(state): State<Arc<MockWorker>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    state.metrics_hits.fetch_add(1, Ordering::SeqCst);
    state
        .seen_paths
        .lock()
        .expect("paths lock")
        .push(uri.path().to_owned());
    state
        .seen_auth
        .lock()
        .expect("auth lock")
        .push(bearer(&headers));

    let mode = state.mode.lock().expect("mode lock").clone();
    match mode {
        MockMode::Respond { status, body } => {
            let code = StatusCode::from_u16(status).expect("status");
            let mut response = (code, body).into_response();
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            response
        }
        MockMode::Redirect { status, location } => {
            let code = StatusCode::from_u16(status).expect("redirect status");
            let mut response = (code, "redirecting").into_response();
            response.headers_mut().insert(
                header::LOCATION,
                HeaderValue::from_str(&location).expect("location header"),
            );
            response
        }
        MockMode::HangHeaders => {
            tokio::time::sleep(Duration::from_secs(10)).await;
            (StatusCode::OK, "{}").into_response()
        }
        MockMode::StallBody { prefix } => {
            let stream = futures_util::stream::unfold(0_u8, move |step| {
                let prefix = prefix.clone();
                async move {
                    match step {
                        0 => Some((Ok::<Bytes, std::io::Error>(Bytes::from(prefix)), 1_u8)),
                        1 => {
                            std::future::pending::<()>().await;
                            None
                        }
                        _ => None,
                    }
                }
            });
            (StatusCode::OK, Body::from_stream(stream)).into_response()
        }
    }
}

async fn mock_redirect_target(State(state): State<Arc<MockWorker>>) -> Response {
    state.redirect_target_hits.fetch_add(1, Ordering::SeqCst);
    (StatusCode::OK, "{}").into_response()
}

async fn mock_other(
    State(state): State<Arc<MockWorker>>,
    OriginalUri(uri): OriginalUri,
) -> Response {
    state.other_hits.fetch_add(1, Ordering::SeqCst);
    state
        .seen_paths
        .lock()
        .expect("paths lock")
        .push(uri.path().to_owned());
    (StatusCode::NOT_FOUND, "not found").into_response()
}

async fn mock_convert(State(state): State<Arc<MockWorker>>) -> Response {
    state.convert_hits.fetch_add(1, Ordering::SeqCst);
    (StatusCode::OK, b"%PDF-1.4\n%mock\n".to_vec()).into_response()
}

fn preview_service(
    worker_url: Option<String>,
    worker_token: Option<&str>,
    timeout: Duration,
    directory: &Path,
) -> PreviewService {
    PreviewService::new(PreviewConfig::new(
        worker_url,
        worker_token.map(|token| SecretString::from(token.to_owned())),
        timeout,
        16 * 1024 * 1024,
        directory.to_path_buf(),
    ))
    .expect("valid preview config")
}

fn ok_payload() -> Value {
    json!({
        "status": "ok",
        "workerVersion": "0.4.1",
        "sampledAt": "2026-12-27T04:34:08Z",
        "processStartedAt": "2026-12-24T20:16:42Z",
        "uptimeSeconds": 202646,
        "cpuUsagePercent": 6.4,
        "logicalCpuCount": 8,
        "memoryRssBytes": 134846669,
        "threadCount": 18,
        "sampleWindowMs": 5002,
        "activeJobs": 1,
        "queuedJobs": 0,
        "maxConcurrency": 2,
    })
}

fn respond_json(value: &Value) -> MockMode {
    MockMode::Respond {
        status: 200,
        body: value.to_string(),
    }
}

#[tokio::test]
async fn not_configured_never_sends_upstream_http_requests() {
    let worker = RunningWorker::start(MockWorker::new(respond_json(&ok_payload()))).await;
    let dir = TestDir::new();

    for worker_url in [None, Some("   ".to_owned())] {
        let service = preview_service(
            worker_url,
            Some(WORKER_TOKEN),
            Duration::from_secs(90),
            dir.path(),
        );
        let outcome = service
            .load_preview_worker_metrics()
            .await
            .expect("not configured outcome");
        assert_eq!(outcome, PreviewWorkerMetricsOutcome::NotConfigured);
        assert_eq!(
            service.office_preview(&"ab".repeat(32), "docx").await,
            Err(PreviewError::WorkerNotConfigured)
        );
    }

    assert_eq!(worker.state.metrics_hits.load(Ordering::SeqCst), 0);
    assert_eq!(worker.state.other_hits.load(Ordering::SeqCst), 0);
    worker.stop().await;
}

#[tokio::test]
async fn configured_worker_sends_bearer_to_internal_metrics_and_maps_ok_and_warming_up() {
    let state = MockWorker::new(respond_json(&ok_payload()));
    let worker = RunningWorker::start(state.clone()).await;
    let dir = TestDir::new();
    // Trailing slash and 90s conversion timeout must not change metrics URL or budget.
    let service = preview_service(
        Some(worker.url("/")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );

    let outcome = service
        .load_preview_worker_metrics()
        .await
        .expect("available outcome");
    let PreviewWorkerMetricsOutcome::Available(snapshot) = outcome else {
        panic!("expected Available, got {outcome:?}");
    };
    assert_eq!(snapshot.worker_version, "0.4.1");
    assert_eq!(snapshot.active_jobs, 1);
    assert_eq!(snapshot.queued_jobs, 0);
    assert_eq!(snapshot.max_concurrency, 2);
    assert!(snapshot.process.is_consistent());
    assert!(!snapshot.process.is_warming_up());
    assert_eq!(snapshot.process.cpu_usage_percent, Some(6.4));
    assert_eq!(snapshot.process.uptime_seconds(), 202646);
    assert_eq!(
        state.seen_paths.lock().expect("paths lock").as_slice(),
        ["/internal/metrics".to_owned()]
    );
    assert_eq!(
        state.seen_auth.lock().expect("auth lock").as_slice(),
        [Some(format!("Bearer {WORKER_TOKEN}"))]
    );
    assert_eq!(state.other_hits.load(Ordering::SeqCst), 0);

    // warming_up with null threadCount and non-zero queue with active == max.
    let mut warming = ok_payload();
    warming["status"] = json!("warming_up");
    warming["cpuUsagePercent"] = Value::Null;
    warming["sampleWindowMs"] = Value::Null;
    warming["threadCount"] = Value::Null;
    warming["activeJobs"] = json!(2);
    warming["queuedJobs"] = json!(17);
    // Note: activeJobs + queuedJobs may exceed maxConcurrency (queue waits for slots).
    state.set_mode(respond_json(&warming));
    let outcome = service
        .load_preview_worker_metrics()
        .await
        .expect("warming outcome");
    let PreviewWorkerMetricsOutcome::Available(snapshot) = outcome else {
        panic!("expected Available warming_up, got {outcome:?}");
    };
    assert!(snapshot.process.is_warming_up());
    assert!(snapshot.process.thread_count.is_none());
    assert_eq!(snapshot.active_jobs, 2);
    assert_eq!(snapshot.queued_jobs, 17);

    // Forward-compatible extra upstream fields are ignored.
    let mut with_extra = ok_payload();
    with_extra["futureNested"] = json!({"pids": [1, 2, 3]});
    with_extra["containerHostname"] = json!("internal-only-host");
    with_extra["status"] = json!("ok");
    state.set_mode(respond_json(&with_extra));
    let outcome = service
        .load_preview_worker_metrics()
        .await
        .expect("extra fields tolerated");
    assert!(matches!(outcome, PreviewWorkerMetricsOutcome::Available(_)));

    // ok with threadCount null is valid on platforms without thread counting.
    let mut ok_null_threads = ok_payload();
    ok_null_threads["threadCount"] = Value::Null;
    state.set_mode(respond_json(&ok_null_threads));
    let outcome = service
        .load_preview_worker_metrics()
        .await
        .expect("ok with null threadCount");
    let PreviewWorkerMetricsOutcome::Available(snapshot) = outcome else {
        panic!("expected ok null threadCount");
    };
    assert_eq!(snapshot.process.thread_count, None);
    assert!(!snapshot.process.is_warming_up());

    worker.stop().await;
}

#[tokio::test]
async fn convert_endpoint_still_uses_convert_path_when_metrics_endpoint_exists() {
    let state = MockWorker::new(MockMode::Respond {
        status: 500,
        body: "boom".to_owned(),
    });
    let worker = RunningWorker::start(state.clone()).await;
    let dir = TestDir::new();
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(5),
        dir.path(),
    );

    // Metrics failing (500) must not affect conversion path on /convert.
    assert_eq!(
        service.load_preview_worker_metrics().await,
        Err(PreviewWorkerMetricsUnavailable)
    );
    use sha2::{Digest, Sha256};
    let source_bytes = b"fake office payload for preview worker test";
    let sha = hex::encode(Sha256::digest(source_bytes));
    let blob_dir = dir.path().join(&sha[..2]);
    std::fs::create_dir_all(&blob_dir).expect("create blob dir");
    std::fs::write(blob_dir.join(&sha), source_bytes).expect("write source blob");
    let mut converted = false;
    for _ in 0..20 {
        match service.office_preview(&sha, "docx").await {
            Ok(OfficePreview::Converting) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Ok(OfficePreview::Ready { bytes, .. }) => {
                assert!(bytes.starts_with(b"%PDF-"));
                converted = true;
                break;
            }
            Err(error) => panic!("unexpected preview error: {error:?}"),
        }
    }
    assert!(converted, "conversion did not complete");
    assert!(state.convert_hits.load(Ordering::SeqCst) >= 1);
    assert!(state.metrics_hits.load(Ordering::SeqCst) >= 1);
    worker.stop().await;
}

#[tokio::test]
async fn authenticated_worker_404_maps_to_unsupported_only() {
    let state = MockWorker::new(MockMode::Respond {
        status: 404,
        body: r#"{"error":"unknown route"}"#.to_owned(),
    });
    let worker = RunningWorker::start(state.clone()).await;
    let dir = TestDir::new();
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );

    assert_eq!(
        service.load_preview_worker_metrics().await,
        Ok(PreviewWorkerMetricsOutcome::Unsupported)
    );
    assert_eq!(state.metrics_hits.load(Ordering::SeqCst), 1);
    let expected_auth = format!("Bearer {WORKER_TOKEN}");
    assert_eq!(
        state.seen_auth.lock().expect("auth lock")[0].as_deref(),
        Some(expected_auth.as_str())
    );
    worker.stop().await;
}

#[tokio::test]
async fn upstream_auth_server_and_other_error_statuses_all_map_to_unavailable() {
    for status in [400, 401, 403, 405, 409, 429, 500, 502, 503, 504] {
        let state = MockWorker::new(MockMode::Respond {
            status,
            body: "sensitive upstream body".to_owned(),
        });
        let worker = RunningWorker::start(state.clone()).await;
        let dir = TestDir::new();
        let service = preview_service(
            Some(worker.url("")),
            Some(WORKER_TOKEN),
            Duration::from_secs(90),
            dir.path(),
        );
        let result = service.load_preview_worker_metrics().await;
        assert_eq!(
            result,
            Err(PreviewWorkerMetricsUnavailable),
            "upstream status {status} must become Unavailable"
        );
        // Error type has no payload: nothing upstream-specific can leak.
        let rendered = format!("{result:?}");
        assert!(!rendered.contains("sensitive upstream body"));
        assert!(!rendered.contains(&status.to_string()));
        assert_eq!(state.metrics_hits.load(Ordering::SeqCst), 1);
        worker.stop().await;
    }
}

#[tokio::test]
async fn redirects_are_never_followed() {
    for status in [301, 302, 307, 308] {
        let state = MockWorker::new(MockMode::Redirect {
            status,
            location: String::new(),
        });
        let worker = RunningWorker::start(state.clone()).await;
        state.set_mode(MockMode::Redirect {
            status,
            location: format!("{}/redirect-target", worker.base_url),
        });
        let dir = TestDir::new();
        let service = preview_service(
            Some(worker.url("")),
            Some(WORKER_TOKEN),
            Duration::from_secs(90),
            dir.path(),
        );
        assert_eq!(
            service.load_preview_worker_metrics().await,
            Err(PreviewWorkerMetricsUnavailable),
            "redirect {status} must not be followed"
        );
        assert_eq!(state.redirect_target_hits.load(Ordering::SeqCst), 0);
        worker.stop().await;
    }
}

#[tokio::test]
async fn two_second_total_timeout_covers_headers_and_stalled_body_not_conversion_timeout() {
    let dir = TestDir::new();

    // 1. Headers never arrive within 10s: total budget must be 2s, not 90s conversion timeout.
    let state = MockWorker::new(MockMode::HangHeaders);
    let worker = RunningWorker::start(state).await;
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    let start = tokio::time::Instant::now();
    let result = service.load_preview_worker_metrics().await;
    let elapsed = start.elapsed();
    assert_eq!(result, Err(PreviewWorkerMetricsUnavailable));
    assert!(
        elapsed >= Duration::from_millis(1_800) && elapsed < Duration::from_millis(3_500),
        "header hang timeout elapsed {elapsed:?}, expected around 2s"
    );
    worker.stop().await;

    // 2. Headers + partial JSON arrive immediately, then body stalls forever.
    let state = MockWorker::new(MockMode::StallBody {
        prefix: "{\"status\":\"ok\",\"workerVersion\":".to_owned(),
    });
    let worker = RunningWorker::start(state).await;
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    let start = tokio::time::Instant::now();
    let result = service.load_preview_worker_metrics().await;
    let elapsed = start.elapsed();
    assert_eq!(result, Err(PreviewWorkerMetricsUnavailable));
    assert!(
        elapsed >= Duration::from_millis(1_800) && elapsed < Duration::from_millis(3_500),
        "stalled body timeout elapsed {elapsed:?}, expected around 2s total"
    );
    worker.stop().await;
}

#[tokio::test]
async fn connection_refused_maps_to_unavailable() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    drop(listener);
    let dir = TestDir::new();
    let service = preview_service(
        Some(format!("http://{addr}")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    assert_eq!(
        service.load_preview_worker_metrics().await,
        Err(PreviewWorkerMetricsUnavailable)
    );
}

#[tokio::test]
async fn response_size_limit_enforces_64_kib_boundary_for_content_length_and_chunked() {
    let dir = TestDir::new();
    let compact = ok_payload().to_string();
    assert!(compact.len() < 64 * 1024);

    // Exact 64 KiB (padded with trailing JSON whitespace) is accepted.
    let exact_64kib = format!("{compact}{}", " ".repeat(64 * 1024 - compact.len()));
    assert_eq!(exact_64kib.len(), 64 * 1024);
    let worker = RunningWorker::start(MockWorker::new(MockMode::Respond {
        status: 200,
        body: exact_64kib,
    }))
    .await;
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    assert!(matches!(
        service.load_preview_worker_metrics().await,
        Ok(PreviewWorkerMetricsOutcome::Available(_))
    ));

    // 64 KiB + 1 byte with Content-Length is rejected.
    worker.state.set_mode(MockMode::Respond {
        status: 200,
        body: format!("{compact}{}", " ".repeat(64 * 1024 + 1 - compact.len())),
    });
    assert_eq!(
        service.load_preview_worker_metrics().await,
        Err(PreviewWorkerMetricsUnavailable)
    );

    // Chunked body without Content-Length also cannot exceed 64 KiB.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind chunked server");
    let address = listener.local_addr().expect("chunked addr");
    let cancel = CancellationToken::new();
    let shutdown = cancel.clone();
    let app = Router::new().route(
        "/internal/metrics",
        get(|| async {
            // First chunk alone exceeds 64 KiB; stream emits it and closes.
            let big = vec![b' '; 80 * 1024];
            let stream =
                futures_util::stream::iter(vec![Ok::<Bytes, std::io::Error>(Bytes::from(big))]);
            (StatusCode::OK, Body::from_stream(stream)).into_response()
        }),
    );
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move { shutdown.cancelled().await })
            .await;
    });
    let chunked_service = preview_service(
        Some(format!("http://{address}")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    assert_eq!(
        chunked_service.load_preview_worker_metrics().await,
        Err(PreviewWorkerMetricsUnavailable)
    );
    cancel.cancel();
    let _ = server.await;

    worker.stop().await;
}

#[tokio::test]
async fn invalid_or_inconsistent_upstream_payloads_map_to_unavailable() {
    let mut cases: Vec<(&str, Value)> = Vec::new();

    let mut v = ok_payload();
    v["status"] = json!("degraded");
    cases.push(("unknown status", v));

    let mut v = ok_payload();
    v["status"] = json!("Ok");
    cases.push(("non snake_case status", v));

    let mut v = ok_payload();
    v["activeJobs"] = json!(3);
    cases.push(("active > max", v));

    let mut v = ok_payload();
    v["maxConcurrency"] = json!(0);
    cases.push(("maxConcurrency zero", v));

    let mut v = ok_payload();
    v["cpuUsagePercent"] = json!(100.5);
    cases.push(("cpu > 100", v));

    let mut v = ok_payload();
    v["cpuUsagePercent"] = json!(-0.5);
    cases.push(("cpu negative", v));

    let mut v = ok_payload();
    v["cpuUsagePercent"] = json!(1e100); // overflows f32 to inf
    cases.push(("cpu overflows f32", v));

    let mut v = ok_payload();
    v["cpuUsagePercent"] = Value::Null;
    cases.push(("ok status with null cpu", v));

    let mut v = ok_payload();
    v["sampleWindowMs"] = Value::Null;
    cases.push(("ok cpu with null window", v));

    let mut v = ok_payload();
    v["sampleWindowMs"] = json!(0);
    cases.push(("zero window", v));

    let mut v = ok_payload();
    v["status"] = json!("warming_up"); // cpu still 6.4
    cases.push(("warming_up status with non-null cpu", v));

    let mut v = ok_payload();
    v["status"] = json!("warming_up");
    v["cpuUsagePercent"] = Value::Null; // window still 5002
    cases.push(("warming_up null cpu with non-null window", v));

    let mut v = ok_payload();
    v["logicalCpuCount"] = json!(0);
    cases.push(("logicalCpuCount zero", v));

    let mut v = ok_payload();
    v["sampledAt"] = json!("not-a-timestamp");
    cases.push(("invalid sampledAt", v));

    let mut v = ok_payload();
    v["processStartedAt"] = json!("2026-02-30T00:00:00Z");
    cases.push(("impossible calendar processStartedAt", v));

    let mut v = ok_payload();
    v["sampledAt"] = json!(1234567890);
    cases.push(("numeric sampledAt", v));

    let mut v = ok_payload();
    v["workerVersion"] = json!("");
    cases.push(("empty workerVersion", v));

    let mut v = ok_payload();
    v["workerVersion"] = json!("   ");
    cases.push(("blank workerVersion", v));

    let mut v = ok_payload();
    v["workerVersion"] = json!("x".repeat(65));
    cases.push(("overlong workerVersion", v));

    let mut v = ok_payload();
    v["memoryRssBytes"] = json!(-1);
    cases.push(("negative memoryRssBytes", v));

    let mut v = ok_payload();
    v["uptimeSeconds"] = json!(999_999_999);
    cases.push(("uptime inconsistent with timestamps", v));

    let mut v = ok_payload();
    v["activeJobs"] = json!(1.5);
    cases.push(("non-integer activeJobs", v));

    let mut v = ok_payload();
    v["activeJobs"] = json!(-1);
    cases.push(("negative activeJobs", v));

    let mut v = ok_payload();
    v["threadCount"] = json!("many");
    cases.push(("string threadCount", v));

    let mut v = ok_payload();
    v.as_object_mut().expect("object").remove("maxConcurrency");
    cases.push(("missing maxConcurrency", v));

    for (label, body) in cases {
        let worker = RunningWorker::start(MockWorker::new(respond_json(&body))).await;
        let dir = TestDir::new();
        let service = preview_service(
            Some(worker.url("")),
            Some(WORKER_TOKEN),
            Duration::from_secs(90),
            dir.path(),
        );
        assert_eq!(
            service.load_preview_worker_metrics().await,
            Err(PreviewWorkerMetricsUnavailable),
            "case must be rejected: {label}"
        );
        worker.stop().await;
    }

    // Malformed JSON / non-JSON bodies.
    for raw in [
        "",
        "not json",
        "<html>502</html>",
        "{\"status\":",
        "null",
        "[]",
    ] {
        let worker = RunningWorker::start(MockWorker::new(MockMode::Respond {
            status: 200,
            body: raw.to_owned(),
        }))
        .await;
        let dir = TestDir::new();
        let service = preview_service(
            Some(worker.url("")),
            Some(WORKER_TOKEN),
            Duration::from_secs(90),
            dir.path(),
        );
        assert_eq!(
            service.load_preview_worker_metrics().await,
            Err(PreviewWorkerMetricsUnavailable),
            "raw body must be rejected: {raw:?}"
        );
        worker.stop().await;
    }

    // Version is trimmed and validated timestamps/uptime normalize cleanly.
    let mut padded_version = ok_payload();
    padded_version["workerVersion"] = json!("  0.4.1  ");
    let worker = RunningWorker::start(MockWorker::new(respond_json(&padded_version))).await;
    let dir = TestDir::new();
    let service = preview_service(
        Some(worker.url("")),
        Some(WORKER_TOKEN),
        Duration::from_secs(90),
        dir.path(),
    );
    let outcome = service
        .load_preview_worker_metrics()
        .await
        .expect("trimmed version accepted");
    let PreviewWorkerMetricsOutcome::Available(snapshot) = outcome else {
        panic!("expected available");
    };
    assert_eq!(snapshot.worker_version, "0.4.1");

    worker.stop().await;
}
