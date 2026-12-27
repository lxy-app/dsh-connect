use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{
        HeaderMap, Request, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE},
    },
    response::Response,
    routing::{get, post},
};
use futures_util::StreamExt;
use secrecy::ExposeSecret;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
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
        let converter = LibreOfficeConverter::new(config.soffice.clone());
        Self::with_deadline_converter(
            config,
            move |directory, extension, deadline, cancellation| {
                let converter = converter.clone();
                async move {
                    converter
                        .convert(&directory, &extension, deadline, cancellation)
                        .await
                }
            },
        )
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
        let converter = Arc::new(move |directory, extension, deadline, cancellation| {
            Box::pin(converter(directory, extension, deadline, cancellation)) as ConverterFuture
        });
        Self {
            inner: Arc::new(Inner {
                slots: Arc::new(Semaphore::new(config.concurrency)),
                config,
                converter,
            }),
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/healthz", get(health))
            .route("/convert", post(convert))
            .fallback(not_found)
            .method_not_allowed_fallback(method_not_allowed)
            .layer(DefaultBodyLimit::disable())
            .layer(axum::middleware::from_fn(crate::transport::serve_mux_clean))
            .with_state(self.clone())
    }

    async fn execute(&self, body: Body, extension: &str) -> Result<Vec<u8>, WorkerError> {
        let deadline = tokio::time::Instant::now() + self.inner.config.timeout;
        let permit = tokio::time::timeout_at(deadline, self.inner.slots.clone().acquire_owned())
            .await
            .map_err(|_| WorkerError::ConversionTimeout)?
            .map_err(|_| WorkerError::ConversionFailedInternal)?;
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
        // the slot and temporary directory.
        let conversion = tokio::spawn(async move {
            let _permit = permit;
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
    let allow = if request.uri().path() == "/healthz" {
        "GET, HEAD"
    } else {
        "POST"
    };
    plain_http_error(
        StatusCode::METHOD_NOT_ALLOWED,
        "Method Not Allowed\n",
        Some(allow),
    )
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
}
