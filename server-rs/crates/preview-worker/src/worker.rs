use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{
        HeaderMap, HeaderValue, Request, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_process_metrics::{
    ProcessMetricsReader, ProcessMetricsReading, ProcessMetricsSnapshot,
};
use dsh_connect_protocol::{PreviewWorkerMetrics, PreviewWorkerMetricsStatus};
use futures_util::StreamExt;
use secrecy::ExposeSecret;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use time::format_description::well_known::Rfc3339;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Semaphore,
};

use tokio_util::sync::CancellationToken;

use crate::{
    config::WorkerConfig,
    converter::{ConversionError, LibreOfficeConverter},
};

const EXTENSION_HEADER: &str = "X-DSH-Preview-Extension";
const OFFICE_EXTENSIONS: [&str; 6] = ["doc", "docx", "ppt", "pptx", "xls", "xlsx"];

type ConverterFuture = Pin<Box<dyn Future<Output = Result<(), ConversionError>> + Send + 'static>>;
type ConverterFn = dyn Fn(PathBuf, String, tokio::time::Instant, CancellationToken) -> ConverterFuture
    + Send
    + Sync
    + 'static;

#[derive(Clone)]
pub struct Worker {
    inner: Arc<Inner>,
}

struct Inner {
    config: WorkerConfig,
    converter: Arc<ConverterFn>,
    slots: Arc<Semaphore>,
    metrics: ProcessMetricsReader,
    active_jobs: Arc<AtomicUsize>,
    queued_jobs: Arc<AtomicUsize>,
}

impl std::fmt::Debug for Worker {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Worker")
            .field("config", &self.inner.config)
            .finish_non_exhaustive()
    }
}

impl Worker {
    pub fn new(config: WorkerConfig) -> Self {
        let converter = libreoffice_converter(&config);
        Self::with_deadline_converter(config, converter)
    }

    /// Constructs a Worker with an explicit shared process metrics reader.
    ///
    /// The caller (`main`) owns the sampler handle and its lifecycle; Worker only
    /// keeps a cloneable reader and never starts background sampling itself.
    pub fn with_process_metrics(config: WorkerConfig, metrics: ProcessMetricsReader) -> Self {
        let converter = libreoffice_converter(&config);
        Self::with_deadline_converter_and_metrics(config, metrics, converter)
    }

    #[cfg(test)]
    fn with_converter<F, Fut>(config: WorkerConfig, converter: F) -> Self
    where
        F: Fn(PathBuf, String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), ConversionError>> + Send + 'static,
    {
        Self::with_deadline_converter(config, move |directory, extension, _, _| {
            converter(directory, extension)
        })
    }

    fn with_deadline_converter<F, Fut>(config: WorkerConfig, converter: F) -> Self
    where
        F: Fn(PathBuf, String, tokio::time::Instant, CancellationToken) -> Fut
            + Send
            + Sync
            + 'static,
        Fut: Future<Output = Result<(), ConversionError>> + Send + 'static,
    {
        Self::with_deadline_converter_and_metrics(
            config,
            ProcessMetricsReader::unavailable(),
            converter,
        )
    }

    fn with_deadline_converter_and_metrics<F, Fut>(
        config: WorkerConfig,
        metrics: ProcessMetricsReader,
        converter: F,
    ) -> Self
    where
        F: Fn(PathBuf, String, tokio::time::Instant, CancellationToken) -> Fut
            + Send
            + Sync
            + 'static,
        Fut: Future<Output = Result<(), ConversionError>> + Send + 'static,
    {
        let converter = Arc::new(move |directory, extension, deadline, cancellation| {
            Box::pin(converter(directory, extension, deadline, cancellation)) as ConverterFuture
        });
        Self {
            inner: Arc::new(Inner {
                slots: Arc::new(Semaphore::new(config.concurrency)),
                config,
                converter,
                metrics,
                active_jobs: Arc::new(AtomicUsize::new(0)),
                queued_jobs: Arc::new(AtomicUsize::new(0)),
            }),
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/healthz", get(health))
            .route("/convert", post(convert))
            .route("/internal/metrics", get(internal_metrics))
            .fallback(not_found)
            .method_not_allowed_fallback(method_not_allowed)
            .layer(DefaultBodyLimit::disable())
            .layer(axum::middleware::from_fn(crate::transport::serve_mux_clean))
            .with_state(self.clone())
    }

    async fn execute(&self, body: Body, extension: &str) -> Result<Vec<u8>, WorkerError> {
        let deadline = tokio::time::Instant::now() + self.inner.config.timeout;
        let queued = QueuedJobGuard::new(self.inner.queued_jobs.clone());
        let permit = tokio::time::timeout_at(deadline, self.inner.slots.clone().acquire_owned())
            .await
            .map_err(|_| WorkerError::ConversionTimeout)?
            .map_err(|_| WorkerError::ConversionFailedInternal)?;

        // Leave the queue before counting as active so one job is never in both.
        drop(queued);
        let active = ActiveJobGuard::new(self.inner.active_jobs.clone());

        let directory = tempfile::Builder::new()
            .prefix("dsh-connect-preview-")
            .tempdir()
            .map_err(|_| WorkerError::ConversionFailedInternal)?;
        let job_directory = std::path::absolute(directory.path())
            .map_err(|_| WorkerError::ConversionFailedInternal)?;
        match tokio::time::timeout_at(
            deadline,
            write_input(body, &job_directory, extension, self.inner.config.max_bytes),
        )
        .await
        {
            Err(_) => return Err(WorkerError::ConversionTimeout),
            Ok(result) => result?,
        }
        let cancellation = CancellationToken::new();
        let _cancel_on_drop = CancelRequestOnDrop(cancellation.clone());
        let converter = self.inner.converter.clone();
        let extension = extension.to_owned();
        let max_bytes = self.inner.config.max_bytes;
        // At most `concurrency` conversion tasks exist because each task is
        // spawned only after acquiring its slot. If the HTTP future is dropped,
        // cancellation still lets the task kill/reap LibreOffice before releasing
        // the slot, active count, and temporary directory.
        let conversion = tokio::spawn(async move {
            let _permit = permit;
            let _active = active;
            let _directory = directory;
            match converter(job_directory.clone(), extension, deadline, cancellation).await {
                Ok(()) => {}
                Err(ConversionError::Timeout) => return Err(WorkerError::ConversionTimeout),
                Err(ConversionError::Failed) if tokio::time::Instant::now() >= deadline => {
                    return Err(WorkerError::ConversionTimeout);
                }
                Err(ConversionError::Failed) => return Err(WorkerError::ConversionFailed),
            }
            read_converted_pdf(&job_directory.join("source.pdf"), max_bytes).await
        });
        match conversion.await {
            Ok(result) => result,
            Err(_) => Err(WorkerError::ConversionFailedInternal),
        }
    }

    fn metrics_response(&self) -> Response {
        let ProcessMetricsReading::Available(snapshot) = self.inner.metrics.current_metrics()
        else {
            return metrics_unavailable_response();
        };
        let Some(dto) = build_metrics_dto(
            &snapshot,
            self.inner.active_jobs.load(Ordering::Relaxed),
            self.inner.queued_jobs.load(Ordering::Relaxed),
            self.inner.config.concurrency,
        ) else {
            return metrics_unavailable_response();
        };
        // Serialize the DTO directly (not via serde_json::Value) so f32 CPU values
        // keep their compact shortest representation.
        let mut response = (StatusCode::OK, axum::Json(dto)).into_response();
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.headers_mut().insert(
            "X-Content-Type-Options",
            HeaderValue::from_static("nosniff"),
        );
        response
    }
}

fn libreoffice_converter(
    config: &WorkerConfig,
) -> impl Fn(PathBuf, String, tokio::time::Instant, CancellationToken) -> ConverterFuture
+ Send
+ Sync
+ 'static {
    let converter = LibreOfficeConverter::new(config.soffice.clone());
    move |directory, extension, deadline, cancellation| {
        let converter = converter.clone();
        Box::pin(async move {
            converter
                .convert(&directory, &extension, deadline, cancellation)
                .await
        })
    }
}

struct QueuedJobGuard {
    counter: Arc<AtomicUsize>,
}

impl QueuedJobGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self { counter }
    }
}

impl Drop for QueuedJobGuard {
    fn drop(&mut self) {
        let previous = self.counter.fetch_sub(1, Ordering::Relaxed);
        debug_assert!(previous >= 1, "queued job counter underflow");
    }
}

struct ActiveJobGuard {
    counter: Arc<AtomicUsize>,
}

impl ActiveJobGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self { counter }
    }
}

impl Drop for ActiveJobGuard {
    fn drop(&mut self) {
        let previous = self.counter.fetch_sub(1, Ordering::Relaxed);
        debug_assert!(previous >= 1, "active job counter underflow");
    }
}

fn build_metrics_dto(
    snapshot: &ProcessMetricsSnapshot,
    active_jobs: usize,
    queued_jobs: usize,
    max_concurrency: usize,
) -> Option<PreviewWorkerMetrics> {
    if !snapshot.is_consistent() || max_concurrency == 0 || active_jobs > max_concurrency {
        return None;
    }
    let sampled_at = snapshot.sampled_at.format(&Rfc3339).ok()?;
    let process_started_at = snapshot.process_started_at.format(&Rfc3339).ok()?;
    let status = if snapshot.is_warming_up() {
        PreviewWorkerMetricsStatus::WarmingUp
    } else {
        PreviewWorkerMetricsStatus::Ok
    };
    Some(PreviewWorkerMetrics {
        status,
        worker_version: env!("CARGO_PKG_VERSION").to_owned(),
        sampled_at,
        process_started_at,
        uptime_seconds: snapshot.uptime_seconds(),
        cpu_usage_percent: snapshot.cpu_usage_percent,
        logical_cpu_count: snapshot.logical_cpu_count,
        memory_rss_bytes: snapshot.memory_rss_bytes,
        thread_count: snapshot.thread_count,
        sample_window_ms: snapshot.sample_window_ms,
        active_jobs: u64::try_from(active_jobs).ok()?,
        queued_jobs: u64::try_from(queued_jobs).ok()?,
        max_concurrency: u64::try_from(max_concurrency).ok()?,
    })
}

struct CancelRequestOnDrop(CancellationToken);

impl Drop for CancelRequestOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

async fn health() -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from("ok\n"))
        .expect("static health response")
}

async fn not_found() -> Response {
    plain_http_error(StatusCode::NOT_FOUND, "404 page not found\n", None)
}

async fn method_not_allowed(request: Request<Body>) -> Response {
    let path = request.uri().path();
    let allow = match path {
        "/healthz" | "/internal/metrics" => "GET, HEAD",
        _ => "POST",
    };
    let mut response = plain_http_error(
        StatusCode::METHOD_NOT_ALLOWED,
        "Method Not Allowed\n",
        Some(allow),
    );
    if path == "/internal/metrics" {
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

fn plain_http_error(
    status: StatusCode,
    body: &'static str,
    allow: Option<&'static str>,
) -> Response {
    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff");
    if let Some(allow) = allow {
        builder = builder.header("Allow", allow);
    }
    builder.body(Body::from(body)).expect("static HTTP error")
}

async fn convert(State(worker): State<Worker>, request: Request<Body>) -> Response {
    let (parts, body) = request.into_parts();
    if !authorized(&parts.headers, worker.inner.config.token.expose_secret()) {
        return worker_error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let extension = parts
        .headers
        .get(EXTENSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if !OFFICE_EXTENSIONS.contains(&extension) {
        return worker_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "preview_unsupported");
    }
    let media_type = parts
        .headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    if media_type != "application/octet-stream" {
        return worker_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "octet_stream_required");
    }
    if parts
        .headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > worker.inner.config.max_bytes as u64)
    {
        return worker_error(StatusCode::PAYLOAD_TOO_LARGE, "preview_too_large");
    }

    let extension = extension.to_owned();
    match worker.execute(body, &extension).await {
        Err(error) => error.into_response(),
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/pdf")
            .header("X-Content-Type-Options", "nosniff")
            .header(CACHE_CONTROL, "no-store")
            .body(Body::from(bytes))
            .expect("static PDF response"),
    }
}

fn authorized(headers: &HeaderMap, expected: &str) -> bool {
    let Some(token) = headers
        .get(AUTHORIZATION)
        .and_then(|value| std::str::from_utf8(value.as_bytes()).ok())
        .and_then(worker_bearer_token)
    else {
        return false;
    };
    let left = Sha256::digest(token.as_bytes());
    let right = Sha256::digest(expected.as_bytes());
    left.ct_eq(&right).into()
}

fn worker_bearer_token(header: &str) -> Option<&str> {
    let mut fields = header.split_whitespace();
    let scheme = fields.next()?;
    let token = fields.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || fields.next().is_some() {
        return None;
    }
    Some(token)
}

async fn write_input(
    body: Body,
    directory: &std::path::Path,
    extension: &str,
    max_bytes: usize,
) -> Result<(), WorkerError> {
    let path = directory.join(format!("source.{extension}"));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut input = options
        .open(path)
        .await
        .map_err(|_| WorkerError::ConversionFailedInternal)?;
    let mut stream = body.into_data_stream();
    let mut written = 0_usize;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| WorkerError::InvalidInput)?;
        written = written.saturating_add(chunk.len());
        if written > max_bytes {
            return Err(WorkerError::TooLarge);
        }
        input
            .write_all(&chunk)
            .await
            .map_err(|_| WorkerError::InvalidInput)?;
    }
    input.flush().await.map_err(|_| WorkerError::InvalidInput)?;
    drop(input);
    if written == 0 {
        return Err(WorkerError::EmptyInput);
    }
    Ok(())
}

async fn read_converted_pdf(
    path: &std::path::Path,
    max_bytes: usize,
) -> Result<Vec<u8>, WorkerError> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| WorkerError::InvalidPdf)?;
    let metadata = file.metadata().await.map_err(|_| WorkerError::InvalidPdf)?;
    if !metadata.is_file() || metadata.len() > max_bytes as u64 {
        return Err(WorkerError::InvalidPdf);
    }
    let mut bytes = Vec::new();
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| WorkerError::InvalidPdf)?;
    if bytes.is_empty() || bytes.len() > max_bytes || !bytes.starts_with(b"%PDF-") {
        return Err(WorkerError::InvalidPdf);
    }
    Ok(bytes)
}

#[derive(Debug)]
enum WorkerError {
    ConversionFailedInternal,
    InvalidInput,
    EmptyInput,
    TooLarge,
    ConversionTimeout,
    ConversionFailed,
    InvalidPdf,
}

impl WorkerError {
    fn into_response(self) -> Response {
        match self {
            Self::ConversionFailedInternal => {
                worker_error(StatusCode::INTERNAL_SERVER_ERROR, "conversion_failed")
            }
            Self::InvalidInput => worker_error(StatusCode::BAD_REQUEST, "invalid_input"),
            Self::EmptyInput => worker_error(StatusCode::BAD_REQUEST, "empty_input"),
            Self::TooLarge => worker_error(StatusCode::PAYLOAD_TOO_LARGE, "preview_too_large"),
            Self::ConversionTimeout => {
                worker_error(StatusCode::GATEWAY_TIMEOUT, "conversion_timeout")
            }
            Self::ConversionFailed => {
                worker_error(StatusCode::UNPROCESSABLE_ENTITY, "conversion_failed")
            }
            Self::InvalidPdf => worker_error(StatusCode::UNPROCESSABLE_ENTITY, "invalid_pdf"),
        }
    }
}

fn worker_error(status: StatusCode, code: &str) -> Response {
    let body = serde_json::to_vec(&serde_json::json!({"error": {"code": code}}))
        .expect("static worker error JSON");
    let mut body_with_newline = body;
    body_with_newline.push(b'\n');
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from(body_with_newline))
        .expect("static worker error response")
}

fn metrics_unavailable_response() -> Response {
    worker_error(StatusCode::SERVICE_UNAVAILABLE, "metrics_unavailable")
}

async fn internal_metrics(State(worker): State<Worker>, headers: HeaderMap) -> Response {
    // Authenticate before touching the metrics reader, mirroring `/convert`.
    if !authorized(&headers, worker.inner.config.token.expose_secret()) {
        return worker_error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    worker.metrics_response()
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use http_body_util::BodyExt;
    use tokio::sync::{mpsc, watch};
    use tower::ServiceExt;

    use super::*;

    fn config(max_bytes: usize, timeout: Duration, concurrency: usize) -> WorkerConfig {
        WorkerConfig::from_lookup(|name| match name {
            "DSH_CONNECT_PREVIEW_WORKER_TOKEN" => Some("shared-secret".to_owned()),
            "DSH_CONNECT_MAX_PREVIEW_BYTES" => Some(max_bytes.to_string()),
            "DSH_CONNECT_PREVIEW_TIMEOUT" => Some(format!("{}ms", timeout.as_millis())),
            "DSH_CONNECT_PREVIEW_CONCURRENCY" => Some(concurrency.to_string()),
            _ => None,
        })
        .expect("valid test config")
    }

    fn request(body: &'static [u8], token: Option<&str>, extension: &str) -> Request<Body> {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/convert")
            .header(CONTENT_TYPE, "application/octet-stream")
            .header(EXTENSION_HEADER, extension);
        if let Some(token) = token {
            builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
        }
        builder.body(Body::from(body)).expect("request")
    }

    async fn response_bytes(response: Response) -> Vec<u8> {
        response
            .into_body()
            .collect()
            .await
            .expect("response body")
            .to_bytes()
            .to_vec()
    }

    #[tokio::test]
    async fn health_needs_no_credentials_or_sensitive_metadata() {
        let worker =
            Worker::with_converter(config(1024, Duration::from_secs(1), 2), |_, _| async {
                Ok(())
            });
        let response = worker
            .router()
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .expect("health request"),
            )
            .await
            .expect("health response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(CONTENT_TYPE).unwrap(),
            "text/plain; charset=utf-8"
        );
        assert_eq!(response_bytes(response).await, b"ok\n");
    }

    #[tokio::test]
    async fn authenticates_and_uses_fixed_safe_filenames() {
        let calls = Arc::new(AtomicUsize::new(0));
        let temporary_directory = Arc::new(Mutex::new(None::<PathBuf>));
        let worker = Worker::with_converter(config(1024, Duration::from_secs(1), 2), {
            let calls = calls.clone();
            let temporary_directory = temporary_directory.clone();
            move |directory, extension| {
                let calls = calls.clone();
                let temporary_directory = temporary_directory.clone();
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(extension, "docx");
                    *temporary_directory.lock().expect("directory lock") = Some(directory.clone());
                    let mut entries = tokio::fs::read_dir(&directory)
                        .await
                        .expect("job directory");
                    let mut names = Vec::new();
                    while let Some(entry) = entries.next_entry().await.expect("directory entry") {
                        names.push(entry.file_name().to_string_lossy().into_owned());
                    }
                    assert_eq!(names, ["source.docx"]);
                    assert_eq!(
                        tokio::fs::read(directory.join("source.docx"))
                            .await
                            .expect("input"),
                        b"authorized-office-bytes"
                    );
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-1.7\nconverted")
                        .await
                        .expect("output");
                    Ok(())
                }
            }
        });
        for token in [None, Some("wrong-secret")] {
            let response = worker
                .router()
                .oneshot(request(b"ignored", token, "docx"))
                .await
                .expect("unauthorized response");
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(
                response_bytes(response).await,
                b"{\"error\":{\"code\":\"unauthorized\"}}\n"
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        let mut authorized = request(b"authorized-office-bytes", Some("shared-secret"), "docx");
        authorized.headers_mut().insert(
            "X-Filename",
            "../../desktop/private/secret.docx".parse().unwrap(),
        );
        let response = worker
            .router()
            .oneshot(authorized)
            .await
            .expect("conversion response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(CONTENT_TYPE).unwrap(),
            "application/pdf"
        );
        assert!(response_bytes(response).await.starts_with(b"%PDF-"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let directory = temporary_directory
            .lock()
            .expect("directory lock")
            .clone()
            .expect("captured directory");
        assert!(!directory.exists(), "temporary directory was not removed");
    }

    #[tokio::test]
    async fn rejects_invalid_headers_empty_and_oversized_input_before_conversion() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(4, Duration::from_secs(1), 2), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        for extension in ["", ".docx", "DOCX", "exe", "pdf"] {
            let response = worker
                .router()
                .oneshot(request(b"doc", Some("shared-secret"), extension))
                .await
                .expect("extension response");
            assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        }
        let mut wrong_media_type = request(b"doc", Some("shared-secret"), "docx");
        wrong_media_type
            .headers_mut()
            .insert(CONTENT_TYPE, "text/plain".parse().unwrap());
        let response = worker
            .router()
            .oneshot(wrong_media_type)
            .await
            .expect("media type response");
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        for (body, expected_status) in [
            (&b""[..], StatusCode::BAD_REQUEST),
            (&b"12345"[..], StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let response = worker
                .router()
                .oneshot(request(body, Some("shared-secret"), "docx"))
                .await
                .expect("input response");
            assert_eq!(response.status(), expected_status);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn bearer_auth_supports_utf8_tokens_and_unicode_whitespace() {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            axum::http::HeaderValue::from_bytes("Bearer 共享🔐".as_bytes())
                .expect("UTF-8 authorization header"),
        );
        assert!(authorized(&headers, "共享🔐"));
        headers.insert(
            AUTHORIZATION,
            axum::http::HeaderValue::from_bytes("Bearer\u{3000}shared-secret".as_bytes())
                .expect("Unicode whitespace authorization header"),
        );
        assert!(authorized(&headers, "shared-secret"));
    }

    #[tokio::test]
    async fn streamed_oversized_input_is_rejected_without_content_length() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(4, Duration::from_secs(1), 1), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        let chunks = futures_util::stream::iter([
            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"12")),
            Ok(axum::body::Bytes::from_static(b"345")),
        ]);
        let mut streamed = request(b"doc", Some("shared-secret"), "docx");
        *streamed.body_mut() = Body::from_stream(chunks);
        let response = worker
            .router()
            .oneshot(streamed)
            .await
            .expect("streamed input response");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            response_bytes(response).await,
            b"{\"error\":{\"code\":\"preview_too_large\"}}\n"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn slow_upload_honors_the_remaining_deadline() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(1024, Duration::from_millis(20), 1), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        let pending = futures_util::stream::pending::<Result<axum::body::Bytes, std::io::Error>>();
        let mut streamed = request(b"doc", Some("shared-secret"), "docx");
        *streamed.body_mut() = Body::from_stream(pending);
        let response = worker
            .router()
            .oneshot(streamed)
            .await
            .expect("upload timeout response");
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn dropped_http_future_cleans_conversion_before_releasing_slot() {
        let calls = Arc::new(AtomicUsize::new(0));
        let (started_tx, mut started_rx) = mpsc::channel(1);
        let (cleaned_tx, mut cleaned_rx) = mpsc::channel(1);
        let worker = Worker::with_deadline_converter(
            config(1024, Duration::from_secs(1), 1),
            move |directory, _, _, cancellation| {
                let calls = calls.clone();
                let started_tx = started_tx.clone();
                let cleaned_tx = cleaned_tx.clone();
                async move {
                    if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                        started_tx.send(()).await.expect("started signal");
                        cancellation.cancelled().await;
                        cleaned_tx.send(()).await.expect("cleanup signal");
                        return Err(ConversionError::Failed);
                    }
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-next")
                        .await
                        .expect("next output");
                    Ok(())
                }
            },
        );
        let first = tokio::spawn(worker.clone().router().oneshot(request(
            b"source",
            Some("shared-secret"),
            "docx",
        )));
        tokio::time::timeout(Duration::from_secs(1), started_rx.recv())
            .await
            .expect("conversion start")
            .expect("started signal");
        first.abort();
        let _ = first.await;
        tokio::time::timeout(Duration::from_secs(1), cleaned_rx.recv())
            .await
            .expect("conversion cleanup")
            .expect("cleanup signal");
        let next = worker
            .router()
            .oneshot(request(b"source", Some("shared-secret"), "docx"))
            .await
            .expect("next conversion response");
        assert_eq!(next.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn bounds_concurrent_conversion_processes() {
        let active = Arc::new(AtomicUsize::new(0));
        let overlapped = Arc::new(AtomicBool::new(false));
        let (started_tx, mut started_rx) = mpsc::channel(4);
        let (release_tx, _release_rx) = watch::channel(false);
        let worker = Worker::with_converter(config(1024, Duration::from_secs(1), 1), {
            let active = active.clone();
            let overlapped = overlapped.clone();
            let started_tx = started_tx.clone();
            let release_tx = release_tx.clone();
            move |directory, _| {
                let active = active.clone();
                let overlapped = overlapped.clone();
                let started_tx = started_tx.clone();
                let mut release = release_tx.subscribe();
                async move {
                    if active.fetch_add(1, Ordering::SeqCst) > 0 {
                        overlapped.store(true, Ordering::SeqCst);
                    }
                    started_tx.send(()).await.expect("started signal");
                    release
                        .wait_for(|released| *released)
                        .await
                        .expect("release");
                    active.fetch_sub(1, Ordering::SeqCst);
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-bound")
                        .await
                        .expect("output");
                    Ok(())
                }
            }
        });
        let serve = |worker: Worker| {
            tokio::spawn(async move {
                worker
                    .router()
                    .oneshot(request(b"source", Some("shared-secret"), "docx"))
                    .await
                    .expect("conversion response")
            })
        };
        let first = serve(worker.clone());
        tokio::time::timeout(Duration::from_secs(1), started_rx.recv())
            .await
            .expect("first conversion start")
            .expect("first started signal");
        let second = serve(worker);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), started_rx.recv())
                .await
                .is_err()
        );
        release_tx.send(true).expect("release conversions");
        for task in [first, second] {
            let response = tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .expect("conversion completion")
                .expect("conversion task");
            assert_eq!(response.status(), StatusCode::OK);
        }
        assert!(!overlapped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn queue_wait_honors_the_configured_timeout() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(1024, Duration::from_millis(40), 1), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        let _slot = worker
            .inner
            .slots
            .clone()
            .acquire_owned()
            .await
            .expect("hold the only conversion slot");
        let response = worker
            .router()
            .oneshot(request(b"source", Some("shared-secret"), "docx"))
            .await
            .expect("queued response");
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn validates_output_and_honors_conversion_timeout() {
        for (mode, expected_status) in [
            ("missing", StatusCode::UNPROCESSABLE_ENTITY),
            ("empty", StatusCode::UNPROCESSABLE_ENTITY),
            ("wrong", StatusCode::UNPROCESSABLE_ENTITY),
            ("oversized", StatusCode::UNPROCESSABLE_ENTITY),
            ("failed", StatusCode::UNPROCESSABLE_ENTITY),
            ("timeout", StatusCode::GATEWAY_TIMEOUT),
        ] {
            let worker = Worker::with_deadline_converter(
                config(8, Duration::from_millis(20), 1),
                move |directory, _, deadline, _cancellation| async move {
                    match mode {
                        "missing" => {}
                        "empty" => tokio::fs::write(directory.join("source.pdf"), b"")
                            .await
                            .expect("empty output"),
                        "wrong" => tokio::fs::write(directory.join("source.pdf"), b"not-a-pdf")
                            .await
                            .expect("wrong output"),
                        "oversized" => {
                            tokio::fs::write(directory.join("source.pdf"), b"%PDF-too-large")
                                .await
                                .expect("oversized output")
                        }
                        "failed" => return Err(ConversionError::Failed),
                        "timeout" => {
                            tokio::time::sleep_until(deadline).await;
                            return Err(ConversionError::Timeout);
                        }
                        _ => unreachable!(),
                    }
                    Ok(())
                },
            );
            let response = worker
                .router()
                .oneshot(request(b"doc", Some("shared-secret"), "docx"))
                .await
                .expect("validation response");
            assert_eq!(response.status(), expected_status, "mode {mode}");
        }
    }

    use dsh_connect_process_metrics::spawn_process_metrics_sampler;
    use time::OffsetDateTime;

    fn metrics_request(method: &str, token: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri("/internal/metrics");
        if let Some(token) = token {
            builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
        }
        builder.body(Body::empty()).expect("metrics request")
    }

    async fn metrics_response(worker: &Worker) -> (StatusCode, HeaderMap, Vec<u8>) {
        let response = worker
            .router()
            .oneshot(metrics_request("GET", Some("shared-secret")))
            .await
            .expect("metrics response");
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response_bytes(response).await;
        (status, headers, bytes)
    }

    async fn metrics_json(worker: &Worker) -> (StatusCode, HeaderMap, serde_json::Value) {
        let (status, headers, bytes) = metrics_response(worker).await;
        let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, headers, value)
    }

    async fn wait_for_counter(counter: &AtomicUsize, expected: usize) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while counter.load(Ordering::Relaxed) != expected {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "counter did not reach {expected} before timeout (now {})",
                counter.load(Ordering::Relaxed)
            )
        });
    }

    async fn wait_for_available_reader(reader: &ProcessMetricsReader) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !matches!(
                reader.current_metrics(),
                ProcessMetricsReading::Available(_)
            ) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("process metrics reader became available");
    }

    fn metrics_worker_with<F, Fut>(
        config: WorkerConfig,
        reader: ProcessMetricsReader,
        converter: F,
    ) -> Worker
    where
        F: Fn(PathBuf, String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), ConversionError>> + Send + 'static,
    {
        Worker::with_deadline_converter_and_metrics(config, reader, move |dir, ext, _, _| {
            converter(dir, ext)
        })
    }

    fn assert_no_store(response_headers: &HeaderMap) {
        assert_eq!(
            response_headers
                .get(CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
    }

    #[tokio::test]
    async fn internal_metrics_authenticates_before_reading_unavailable_reader() {
        let worker = Worker::with_process_metrics(
            config(1024, Duration::from_secs(1), 2),
            ProcessMetricsReader::unavailable(),
        );
        for token in [
            None,
            Some("wrong-secret"),
            Some("shared-secret extra"),
            Some(""),
        ] {
            let response = worker
                .router()
                .oneshot(metrics_request("GET", token))
                .await
                .expect("unauthorized metrics response");
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_no_store(response.headers());
            let body = response_bytes(response).await;
            assert_eq!(body, b"{\"error\":{\"code\":\"unauthorized\"}}\n");
            let text = String::from_utf8_lossy(&body);
            assert!(!text.contains("wrong-secret"));
            assert!(!text.contains("shared-secret"));
        }

        let (status, headers, body) = metrics_response(&worker).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_no_store(&headers);
        assert_eq!(
            body, b"{\"error\":{\"code\":\"metrics_unavailable\"}}\n",
            "503 must use a fixed generic body"
        );
        let body_text = String::from_utf8_lossy(&body);
        assert!(!body_text.contains("shared-secret"));
        assert!(!body_text.contains("soffice"));

        // Compatibility constructor defaults to an unavailable reader and never
        // spawns sampling on its own; auth still runs first.
        let compat = Worker::new(config(1024, Duration::from_secs(1), 2));
        let (status, headers, _) = metrics_json(&compat).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_no_store(&headers);
        let unauth = compat
            .router()
            .oneshot(metrics_request("GET", None))
            .await
            .expect("compat unauthorized");
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
        assert_no_store(unauth.headers());

        assert_eq!(worker.inner.active_jobs.load(Ordering::Relaxed), 0);
        assert_eq!(worker.inner.queued_jobs.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn internal_metrics_405_allow_and_other_routes_unchanged() {
        let worker = Worker::new(config(1024, Duration::from_secs(1), 2));
        for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
            for token in [None, Some("shared-secret")] {
                let response = worker
                    .router()
                    .oneshot(metrics_request(method, token))
                    .await
                    .expect("method not allowed response");
                assert_eq!(
                    response.status(),
                    StatusCode::METHOD_NOT_ALLOWED,
                    "{method}"
                );
                assert_eq!(
                    response
                        .headers()
                        .get("allow")
                        .and_then(|value| value.to_str().ok()),
                    Some("GET, HEAD"),
                    "{method}"
                );
                assert_no_store(response.headers());
                assert_eq!(response_bytes(response).await, b"Method Not Allowed\n");
            }
        }

        let health_post = worker
            .router()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/healthz")
                    .body(Body::empty())
                    .expect("health post"),
            )
            .await
            .expect("health post response");
        assert_eq!(health_post.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(health_post.headers().get("allow").unwrap(), "GET, HEAD");
        assert!(health_post.headers().get(CACHE_CONTROL).is_none());

        let convert_get = worker
            .router()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/convert")
                    .body(Body::empty())
                    .expect("convert get"),
            )
            .await
            .expect("convert get response");
        assert_eq!(convert_get.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(convert_get.headers().get("allow").unwrap(), "POST");
        assert!(convert_get.headers().get(CACHE_CONTROL).is_none());

        let trailing = worker
            .router()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/internal/metrics/")
                    .body(Body::empty())
                    .expect("trailing request"),
            )
            .await
            .expect("trailing response");
        assert_eq!(trailing.status(), StatusCode::NOT_FOUND);
        assert!(trailing.headers().get("allow").is_none());
    }

    #[tokio::test]
    async fn internal_metrics_real_sampler_warming_up_and_stops_on_shutdown_or_parent_cancel() {
        let parent = CancellationToken::new();
        let handle = spawn_process_metrics_sampler(parent.clone());
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker =
            Worker::with_process_metrics(config(1024, Duration::from_secs(1), 3), handle.reader());

        let response = worker
            .router()
            .oneshot(metrics_request("GET", Some("shared-secret")))
            .await
            .expect("metrics response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_no_store(response.headers());
        assert_eq!(
            response.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        let bytes = response_bytes(response).await;
        let body_text = String::from_utf8(bytes.clone()).expect("utf8 metrics json");
        assert!(!body_text.contains("shared-secret"));
        assert!(!body_text.contains("source."));
        assert!(!body_text.contains("soffice"));

        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("valid metrics json");
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 13, "unexpected keys: {object:?}");
        for key in [
            "status",
            "workerVersion",
            "sampledAt",
            "processStartedAt",
            "uptimeSeconds",
            "cpuUsagePercent",
            "logicalCpuCount",
            "memoryRssBytes",
            "threadCount",
            "sampleWindowMs",
            "activeJobs",
            "queuedJobs",
            "maxConcurrency",
        ] {
            assert!(object.contains_key(key), "missing field {key}");
        }
        assert_eq!(value["status"], "warming_up");
        assert_eq!(value["cpuUsagePercent"], serde_json::Value::Null);
        assert_eq!(value["sampleWindowMs"], serde_json::Value::Null);
        assert_eq!(value["workerVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(value["maxConcurrency"], 3);
        assert_eq!(value["activeJobs"], 0);
        assert_eq!(value["queuedJobs"], 0);
        assert!(
            value["logicalCpuCount"]
                .as_u64()
                .is_some_and(|count| count >= 1)
        );
        assert!(value["memoryRssBytes"].as_u64().is_some_and(|rss| rss > 0));

        let dto: PreviewWorkerMetrics = serde_json::from_slice(&bytes).expect("deserializable DTO");
        assert_eq!(dto.status, PreviewWorkerMetricsStatus::WarmingUp);
        assert!(OffsetDateTime::parse(&dto.sampled_at, &Rfc3339).is_ok());
        assert!(OffsetDateTime::parse(&dto.process_started_at, &Rfc3339).is_ok());

        let head = worker
            .router()
            .oneshot(metrics_request("HEAD", Some("shared-secret")))
            .await
            .expect("head metrics response");
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(
            head.headers().get(CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_no_store(head.headers());
        assert!(response_bytes(head).await.is_empty());

        // Sampler shutdown makes subsequent reads unavailable within budget.
        handle.shutdown().await;
        assert!(
            !parent.is_cancelled(),
            "handle shutdown must not cancel parent"
        );
        let (status, headers, _) = metrics_json(&worker).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_no_store(&headers);

        // Parent cancellation (main shutdown token) also stops the sampler.
        let parent2 = CancellationToken::new();
        let handle2 = spawn_process_metrics_sampler(parent2.clone());
        let worker2 =
            Worker::with_process_metrics(config(1024, Duration::from_secs(1), 2), handle2.reader());
        wait_for_available_reader(&handle2.reader()).await;
        parent2.cancel();
        handle2.shutdown().await;
        let (status, _, _) = metrics_json(&worker2).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn build_metrics_dto_maps_ok_and_warming_up_and_rejects_inconsistent_values() {
        let started = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("started");
        let base = ProcessMetricsSnapshot {
            sampled_at: started + time::Duration::seconds(42),
            process_started_at: started,
            cpu_usage_percent: Some(12.5),
            logical_cpu_count: 8,
            memory_rss_bytes: 90_000_000,
            thread_count: Some(16),
            sample_window_ms: Some(5002),
        };

        // active == max is valid, and queued may exceed max.
        let ok = build_metrics_dto(&base, 2, 7, 2).expect("valid ok dto");
        assert_eq!(ok.status, PreviewWorkerMetricsStatus::Ok);
        assert_eq!(ok.uptime_seconds, 42);
        assert_eq!(ok.active_jobs, 2);
        assert_eq!(ok.queued_jobs, 7);
        assert_eq!(ok.max_concurrency, 2);
        assert_eq!(ok.worker_version, env!("CARGO_PKG_VERSION"));
        let compact = serde_json::to_string(&ok).expect("serialize ok");
        assert!(compact.contains("\"cpuUsagePercent\":12.5"), "{compact}");
        assert!(compact.contains("\"status\":\"ok\""), "{compact}");

        let mut threadless = base.clone();
        threadless.thread_count = None;
        let threadless_dto = build_metrics_dto(&threadless, 0, 0, 2).expect("thread null ok");
        assert_eq!(threadless_dto.status, PreviewWorkerMetricsStatus::Ok);
        assert_eq!(threadless_dto.thread_count, None);

        let warming = ProcessMetricsSnapshot {
            cpu_usage_percent: None,
            sample_window_ms: None,
            ..base.clone()
        };
        let warming_dto = build_metrics_dto(&warming, 0, 0, 2).expect("warming dto");
        assert_eq!(warming_dto.status, PreviewWorkerMetricsStatus::WarmingUp);
        let warming_json: serde_json::Value =
            serde_json::to_value(&warming_dto).expect("warming value");
        assert_eq!(warming_json["cpuUsagePercent"], serde_json::Value::Null);
        assert_eq!(warming_json["sampleWindowMs"], serde_json::Value::Null);

        assert!(build_metrics_dto(&base, 3, 0, 2).is_none(), "active > max");
        assert!(build_metrics_dto(&base, 0, 0, 0).is_none(), "zero max");
        for bad_percent in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.01, 100.01] {
            let bad = ProcessMetricsSnapshot {
                cpu_usage_percent: Some(bad_percent),
                ..base.clone()
            };
            assert!(build_metrics_dto(&bad, 0, 0, 2).is_none(), "{bad_percent}");
        }
        for (percent, window) in [(None, Some(100)), (Some(10.0), None), (Some(10.0), Some(0))] {
            let bad = ProcessMetricsSnapshot {
                cpu_usage_percent: percent,
                sample_window_ms: window,
                ..base.clone()
            };
            assert!(build_metrics_dto(&bad, 0, 0, 2).is_none());
        }
        let zero_cpus = ProcessMetricsSnapshot {
            logical_cpu_count: 0,
            ..base.clone()
        };
        assert!(build_metrics_dto(&zero_cpus, 0, 0, 2).is_none());

        // RFC3339 cannot format negative years; fail closed, never panic.
        let negative_year =
            OffsetDateTime::from_unix_timestamp(-100_000_000_000).expect("negative year");
        let bad_sampled = ProcessMetricsSnapshot {
            sampled_at: negative_year,
            ..base.clone()
        };
        assert!(build_metrics_dto(&bad_sampled, 0, 0, 2).is_none());
        let bad_started = ProcessMetricsSnapshot {
            process_started_at: negative_year,
            ..base.clone()
        };
        assert!(build_metrics_dto(&bad_started, 0, 0, 2).is_none());
    }

    #[tokio::test]
    async fn internal_metrics_rejects_active_above_max_via_router() {
        let parent = CancellationToken::new();
        let handle = spawn_process_metrics_sampler(parent);
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker =
            Worker::with_process_metrics(config(1024, Duration::from_secs(1), 2), handle.reader());
        worker.inner.active_jobs.store(3, Ordering::Relaxed);
        let (status, headers, bytes) = metrics_response(&worker).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_no_store(&headers);
        assert!(!String::from_utf8_lossy(&bytes).contains("12.5"));
        worker.inner.active_jobs.store(0, Ordering::Relaxed);
        let (status, _, _) = metrics_json(&worker).await;
        assert_eq!(status, StatusCode::OK);
        handle.shutdown().await;
    }

    #[test]
    fn job_guards_increment_once_and_decrement_on_drop_only() {
        let counter = Arc::new(AtomicUsize::new(0));
        let first = QueuedJobGuard::new(counter.clone());
        assert_eq!(counter.load(Ordering::Relaxed), 1);
        {
            let second = QueuedJobGuard::new(counter.clone());
            assert_eq!(counter.load(Ordering::Relaxed), 2);
            drop(first);
            assert_eq!(counter.load(Ordering::Relaxed), 1);
            drop(second);
            assert_eq!(counter.load(Ordering::Relaxed), 0);
        }

        let active = Arc::new(AtomicUsize::new(0));
        {
            let _guard = ActiveJobGuard::new(active.clone());
            assert_eq!(active.load(Ordering::Relaxed), 1);
        }
        assert_eq!(active.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn metrics_expose_queue_wait_and_slot_handoff_and_never_block_on_slots() {
        let calls = Arc::new(AtomicUsize::new(0));
        let (started_tx, mut started_rx) = mpsc::channel(4);
        let (release_tx, release_rx) = watch::channel(false);
        let handle = spawn_process_metrics_sampler(CancellationToken::new());
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker = metrics_worker_with(
            config(1024, Duration::from_secs(5), 1),
            reader,
            move |directory, _| {
                let id = calls.fetch_add(1, Ordering::SeqCst);
                let started_tx = started_tx.clone();
                let mut release = release_rx.clone();
                async move {
                    started_tx.send(id).await.expect("started signal");
                    if id == 0 {
                        release.wait_for(|value| *value).await.expect("release");
                    }
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-handoff")
                        .await
                        .expect("write pdf");
                    Ok(())
                }
            },
        );
        let active_counter = worker.inner.active_jobs.clone();
        let queued_counter = worker.inner.queued_jobs.clone();
        let serve = |worker: Worker| {
            tokio::spawn(async move {
                worker
                    .router()
                    .oneshot(request(b"source", Some("shared-secret"), "docx"))
                    .await
                    .expect("conversion response")
            })
        };

        let first = serve(worker.clone());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), started_rx.recv())
                .await
                .expect("first started timeout")
                .expect("first started"),
            0
        );
        assert_eq!(active_counter.load(Ordering::Relaxed), 1);
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        let (status, headers, json) = metrics_json(&worker).await;
        assert_eq!(status, StatusCode::OK);
        assert_no_store(&headers);
        assert_eq!(json["activeJobs"], 1);
        assert_eq!(json["queuedJobs"], 0);
        assert_eq!(json["maxConcurrency"], 1);

        let second = serve(worker.clone());
        wait_for_counter(&queued_counter, 1).await;
        assert_eq!(active_counter.load(Ordering::Relaxed), 1);

        // Metrics and health must respond without waiting for conversion slots.
        tokio::time::timeout(Duration::from_millis(300), async {
            let (_, _, json) = metrics_json(&worker).await;
            assert_eq!(json["activeJobs"], 1);
            assert_eq!(json["queuedJobs"], 1);
            assert_eq!(json["maxConcurrency"], 1);
            let health = worker
                .router()
                .oneshot(
                    Request::builder()
                        .uri("/healthz")
                        .body(Body::empty())
                        .expect("health request"),
                )
                .await
                .expect("health response");
            assert_eq!(health.status(), StatusCode::OK);
        })
        .await
        .expect("metrics must not wait on conversion slots");

        release_tx.send(true).expect("release first conversion");
        for task in [first, second] {
            let response = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .expect("conversion completion")
                .expect("conversion task");
            assert_eq!(response.status(), StatusCode::OK);
        }
        wait_for_counter(&active_counter, 0).await;
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        let (_, _, json) = metrics_json(&worker).await;
        assert_eq!(json["activeJobs"], 0);
        assert_eq!(json["queuedJobs"], 0);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn metrics_cover_upload_in_progress_and_disconnect_during_upload_releases_slot() {
        let calls = Arc::new(AtomicUsize::new(0));
        let handle = spawn_process_metrics_sampler(CancellationToken::new());
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker = metrics_worker_with(config(1024, Duration::from_secs(5), 1), reader, {
            let calls = calls.clone();
            move |directory, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-upload")
                        .await
                        .expect("write pdf");
                    Ok(())
                }
            }
        });
        let active_counter = worker.inner.active_jobs.clone();
        let queued_counter = worker.inner.queued_jobs.clone();

        let first_chunk = futures_util::stream::once(async {
            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"part"))
        });
        let pending = futures_util::stream::pending::<Result<axum::body::Bytes, std::io::Error>>();
        let mut slow_upload = request(b"", Some("shared-secret"), "docx");
        *slow_upload.body_mut() = Body::from_stream(first_chunk.chain(pending));
        let upload_task = tokio::spawn(worker.clone().router().oneshot(slow_upload));

        wait_for_counter(&active_counter, 1).await;
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "converter must not start before upload completes"
        );
        let (_, _, json) = metrics_json(&worker).await;
        assert_eq!(json["activeJobs"], 1, "uploading job holds an active slot");
        assert_eq!(json["queuedJobs"], 0);

        let next = tokio::spawn(worker.clone().router().oneshot(request(
            b"next",
            Some("shared-secret"),
            "docx",
        )));
        wait_for_counter(&queued_counter, 1).await;
        assert_eq!(active_counter.load(Ordering::Relaxed), 1);

        // Disconnect during upload drops write_input in-place (not detached).
        upload_task.abort();
        let _ = upload_task.await;

        let next_response = tokio::time::timeout(Duration::from_secs(2), next)
            .await
            .expect("next request must proceed once upload slot released")
            .expect("next task")
            .expect("next response");
        assert_eq!(next_response.status(), StatusCode::OK);
        wait_for_counter(&active_counter, 0).await;
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn queued_count_recovers_on_disconnect_and_timeout_and_invalid_requests_not_counted() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(1024, Duration::from_millis(80), 1), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        let active_counter = worker.inner.active_jobs.clone();
        let queued_counter = worker.inner.queued_jobs.clone();

        // 1. Disconnect while queued drops QueuedJobGuard immediately.
        let held = worker
            .inner
            .slots
            .clone()
            .acquire_owned()
            .await
            .expect("hold only slot");
        let queued_task = tokio::spawn(worker.clone().router().oneshot(request(
            b"source",
            Some("shared-secret"),
            "docx",
        )));
        wait_for_counter(&queued_counter, 1).await;
        assert_eq!(active_counter.load(Ordering::Relaxed), 0);
        queued_task.abort();
        let _ = queued_task.await;
        wait_for_counter(&queued_counter, 0).await;

        // 2. Requests failing pre-execute validation never touch queued/active.
        for invalid in [
            request(b"source", None, "docx"),
            request(b"source", Some("wrong"), "docx"),
            request(b"source", Some("shared-secret"), "exe"),
        ] {
            let response = worker
                .router()
                .oneshot(invalid)
                .await
                .expect("invalid response");
            assert!(response.status().is_client_error());
        }
        let mut too_large_header = request(b"source", Some("shared-secret"), "docx");
        too_large_header
            .headers_mut()
            .insert(CONTENT_LENGTH, "999999".parse().expect("content length"));
        let response = worker
            .router()
            .oneshot(too_large_header)
            .await
            .expect("oversized content-length response");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        assert_eq!(active_counter.load(Ordering::Relaxed), 0);

        // 3. Queue wait timeout maps to 504 and releases queued count.
        let timing_out = tokio::spawn(worker.clone().router().oneshot(request(
            b"source",
            Some("shared-secret"),
            "docx",
        )));
        wait_for_counter(&queued_counter, 1).await;
        let timeout_response = tokio::time::timeout(Duration::from_secs(1), timing_out)
            .await
            .expect("queue timeout")
            .expect("timing out task")
            .expect("timing out response");
        assert_eq!(timeout_response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);
        assert_eq!(active_counter.load(Ordering::Relaxed), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        drop(held);
    }

    #[tokio::test]
    async fn upload_timeout_recovers_active_count_immediately() {
        let calls = Arc::new(AtomicUsize::new(0));
        let worker = Worker::with_converter(config(1024, Duration::from_millis(40), 1), {
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            }
        });
        let pending = futures_util::stream::pending::<Result<axum::body::Bytes, std::io::Error>>();
        let mut streamed = request(b"", Some("shared-secret"), "docx");
        *streamed.body_mut() = Body::from_stream(pending);
        let response = worker
            .router()
            .oneshot(streamed)
            .await
            .expect("upload timeout response");
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(worker.inner.active_jobs.load(Ordering::Relaxed), 0);
        assert_eq!(worker.inner.queued_jobs.load(Ordering::Relaxed), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn active_count_stays_held_after_http_disconnect_until_background_cleanup_finishes() {
        let calls = Arc::new(AtomicUsize::new(0));
        let (started_tx, mut started_rx) = mpsc::channel(1);
        let (cleaned_tx, mut cleaned_rx) = mpsc::channel(1);
        let handle = spawn_process_metrics_sampler(CancellationToken::new());
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker = Worker::with_deadline_converter_and_metrics(
            config(1024, Duration::from_secs(5), 1),
            reader,
            move |directory, _, _, cancellation| {
                let id = calls.fetch_add(1, Ordering::SeqCst);
                let started_tx = started_tx.clone();
                let cleaned_tx = cleaned_tx.clone();
                async move {
                    if id == 0 {
                        started_tx.send(()).await.expect("started signal");
                        cancellation.cancelled().await;
                        // Simulate LibreOffice process-group kill/reap time.
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        cleaned_tx.send(()).await.expect("cleaned signal");
                        return Err(ConversionError::Failed);
                    }
                    tokio::fs::write(directory.join("source.pdf"), b"%PDF-next")
                        .await
                        .expect("next output");
                    Ok(())
                }
            },
        );
        let active_counter = worker.inner.active_jobs.clone();
        let queued_counter = worker.inner.queued_jobs.clone();
        let first = tokio::spawn(worker.clone().router().oneshot(request(
            b"source",
            Some("shared-secret"),
            "docx",
        )));
        tokio::time::timeout(Duration::from_secs(1), started_rx.recv())
            .await
            .expect("started timeout")
            .expect("started signal");
        assert_eq!(active_counter.load(Ordering::Relaxed), 1);
        assert_eq!(queued_counter.load(Ordering::Relaxed), 0);

        first.abort();
        assert!(
            first
                .await
                .expect_err("first HTTP task must be aborted")
                .is_cancelled()
        );
        // HTTP waiter is gone, but the detached background task is still cleaning up.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            active_counter.load(Ordering::Relaxed),
            1,
            "activeJobs must follow the background task, not the HTTP waiter"
        );
        let (_, _, json) = metrics_json(&worker).await;
        assert_eq!(json["activeJobs"], 1);
        assert_eq!(json["queuedJobs"], 0);

        tokio::time::timeout(Duration::from_secs(2), cleaned_rx.recv())
            .await
            .expect("cleanup timeout")
            .expect("cleanup signal");
        wait_for_counter(&active_counter, 0).await;
        let (_, _, json) = metrics_json(&worker).await;
        assert_eq!(json["activeJobs"], 0);
        assert_eq!(json["queuedJobs"], 0);

        let next = worker
            .router()
            .oneshot(request(b"source", Some("shared-secret"), "docx"))
            .await
            .expect("next response");
        assert_eq!(next.status(), StatusCode::OK);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn active_and_queued_recover_after_panic_failure_timeout_and_invalid_pdf() {
        let handle = spawn_process_metrics_sampler(CancellationToken::new());
        let reader = handle.reader();
        wait_for_available_reader(&reader).await;
        let worker = metrics_worker_with(
            config(64, Duration::from_millis(300), 2),
            reader,
            move |directory, extension| async move {
                let input = tokio::fs::read(directory.join(format!("source.{extension}")))
                    .await
                    .expect("read input");
                match input.as_slice() {
                    b"panic" => panic!("simulated conversion task panic"),
                    b"fail" => Err(ConversionError::Failed),
                    b"badpdf" => {
                        tokio::fs::write(directory.join("source.pdf"), b"not-a-pdf")
                            .await
                            .expect("write bad pdf");
                        Ok(())
                    }
                    _ => {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        Err(ConversionError::Timeout)
                    }
                }
            },
        );
        let router = worker.router();
        let tasks: Vec<_> = [
            (&b"panic"[..], StatusCode::INTERNAL_SERVER_ERROR),
            (&b"fail"[..], StatusCode::UNPROCESSABLE_ENTITY),
            (&b"badpdf"[..], StatusCode::UNPROCESSABLE_ENTITY),
            (&b"sleep"[..], StatusCode::GATEWAY_TIMEOUT),
        ]
        .into_iter()
        .map(|(body, expected)| {
            let router = router.clone();
            tokio::spawn(async move {
                let response = router
                    .oneshot(request(body, Some("shared-secret"), "docx"))
                    .await
                    .expect("response");
                (response.status(), expected)
            })
        })
        .collect();
        for task in tasks {
            let (actual, expected) = task.await.expect("request task join");
            assert_eq!(actual, expected);
        }

        assert_eq!(worker.inner.active_jobs.load(Ordering::Relaxed), 0);
        assert_eq!(worker.inner.queued_jobs.load(Ordering::Relaxed), 0);
        // Worker process sampler itself is unaffected by conversion task panics.
        let (status, _, json) = metrics_json(&worker).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["activeJobs"], 0);
        assert_eq!(json["queuedJobs"], 0);
        handle.shutdown().await;
    }
}
