//! Office-to-PDF preview client, derived PDF cache, and bounded conversion flights.
//!
//! Conversion always happens in the separate preview Worker over HTTP. The main
//! Server process never invokes LibreOffice or any office suite. Derived PDFs are
//! cached by `sha256(originalSHA + "\0" + CONVERTER_VERSION)` under
//! `<directory>/previews/<key[..2]>/<key>.pdf` and published with an atomic rename.

use std::{
    collections::HashMap,
    fmt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use dsh_connect_app::{
    AttachmentStore, PreviewWorkerMetricsOutcome, PreviewWorkerMetricsSnapshot,
    PreviewWorkerMetricsSource, PreviewWorkerMetricsUnavailable, ProcessMetricsSnapshot,
};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::Semaphore;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use url::Url;

/// Part of every derived preview cache key; bump when the conversion format changes.
pub const CONVERTER_VERSION: &str = "libreoffice-pdf-v1";
/// Header carrying only an allowlisted Office extension to the Worker.
pub const EXTENSION_HEADER: &str = "X-DSH-Preview-Extension";
/// Maximum number of tracked (running or recently failed) flight entries.
pub const MAX_PREVIEW_FLIGHTS: usize = 1024;
/// Maximum number of conversions actively executing against the Worker.
pub const MAX_PREVIEW_CONCURRENCY: usize = 4;

const FAILED_FLIGHT_TTL: Duration = Duration::from_secs(30);
const OFFICE_EXTENSIONS: [&str; 6] = ["doc", "docx", "ppt", "pptx", "xls", "xlsx"];
/// Total budget for Server -> Worker `GET /internal/metrics` (connect + headers + body).
const METRICS_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
/// Maximum accepted upstream metrics response body size (64 KiB).
const MAX_METRICS_RESPONSE_BYTES: usize = 64 * 1024;
/// Maximum accepted Worker package version length after trimming.
const MAX_WORKER_VERSION_LEN: usize = 64;

/// Configuration for [`PreviewService`].
///
/// `directory` is the attachment root directory (the same directory passed to
/// `AttachmentService`); derived previews live in its `previews/` subdirectory.
/// When `worker_url` is `None` (or blank), PDF passthrough remains available and
/// Office conversion reports `PreviewError::WorkerNotConfigured`.
pub struct PreviewConfig {
    pub worker_url: Option<String>,
    pub worker_token: Option<SecretString>,
    pub timeout: Duration,
    pub max_bytes: usize,
    pub directory: PathBuf,
    attachments: Option<Arc<dyn AttachmentStore>>,
}

impl PreviewConfig {
    pub fn new(
        worker_url: Option<String>,
        worker_token: Option<SecretString>,
        timeout: Duration,
        max_bytes: usize,
        directory: PathBuf,
    ) -> Self {
        Self {
            worker_url,
            worker_token,
            timeout,
            max_bytes,
            directory,
            attachments: None,
        }
    }

    /// Refresh the source blob only after a real conversion, not a cache hit.
    pub fn with_attachment_store(mut self, store: Arc<dyn AttachmentStore>) -> Self {
        self.attachments = Some(store);
        self
    }
}

impl fmt::Debug for PreviewConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PreviewConfig")
            .field(
                "worker_configured",
                &self
                    .worker_url
                    .as_deref()
                    .is_some_and(|url| !url.trim().is_empty()),
            )
            .field("timeout", &self.timeout)
            .field("max_bytes", &self.max_bytes)
            .field("directory", &self.directory)
            .finish()
    }
}

#[derive(Debug, Error)]
pub enum PreviewConfigError {
    #[error(
        "preview Worker URL must be an absolute HTTP(S) URL without credentials, query or fragment"
    )]
    InvalidWorkerUrl,
    #[error(
        "preview Worker token is required when worker_url is configured and must be header-safe"
    )]
    InvalidWorkerToken,
    #[error("preview timeout and max_bytes must be positive")]
    InvalidLimits,
    #[error("preview directory must not be empty")]
    InvalidDirectory,
    #[error("could not build preview HTTP client")]
    HttpClient(#[source] reqwest::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum PreviewError {
    #[error("Office preview Worker is not configured")]
    WorkerNotConfigured,
    #[error("preview service is temporarily unavailable")]
    Unavailable,
    #[error("preview exceeds the configured size limit")]
    TooLarge,
    #[error("preview conversion failed")]
    Failed,
    #[error("preview cache operation failed")]
    Internal,
}

/// Non-blocking result of an Office preview poll.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfficePreview {
    /// A conversion is running (or was just started); retry after `Retry-After`.
    Converting,
    /// Cached/converted PDF bytes and the unquoted cache key used as ETag tag.
    Ready { bytes: Vec<u8>, key: String },
}

#[derive(Clone)]
pub struct PreviewService {
    inner: Arc<Inner>,
}

impl fmt::Debug for PreviewService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PreviewService")
            .field("worker_configured", &self.is_worker_configured())
            .field("timeout", &self.inner.timeout)
            .field("max_bytes", &self.inner.max_bytes)
            .field("directory", &self.inner.directory)
            .finish()
    }
}

struct Inner {
    endpoint: Option<String>,
    metrics_endpoint: Option<String>,
    token: Option<SecretString>,
    http: reqwest::Client,
    timeout: Duration,
    max_bytes: usize,
    directory: PathBuf,
    attachments: Option<Arc<dyn AttachmentStore>>,
    registry: Mutex<Registry>,
    convert_permits: Arc<Semaphore>,
    tasks: TaskTracker,
    cancellation: CancellationToken,
}

struct Registry {
    accepting: bool,
    next_generation: u64,
    flights: HashMap<String, FlightEntry>,
}

struct FlightEntry {
    generation: u64,
    status: FlightStatus,
}

#[derive(Clone, Copy)]
enum FlightStatus {
    Running,
    Failed {
        error: PreviewError,
        failed_at: Instant,
    },
}

impl PreviewService {
    pub fn new(config: PreviewConfig) -> Result<Self, PreviewConfigError> {
        if config.timeout.is_zero() || config.max_bytes == 0 {
            return Err(PreviewConfigError::InvalidLimits);
        }
        if config.directory.as_os_str().is_empty() {
            return Err(PreviewConfigError::InvalidDirectory);
        }
        let (endpoint, metrics_endpoint, token) = match config
            .worker_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
        {
            Some(raw_url) => {
                let parsed =
                    Url::parse(raw_url).map_err(|_| PreviewConfigError::InvalidWorkerUrl)?;
                if !matches!(parsed.scheme(), "http" | "https")
                    || parsed.host_str().is_none()
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                    || parsed.query().is_some()
                    || parsed.fragment().is_some()
                {
                    return Err(PreviewConfigError::InvalidWorkerUrl);
                }
                let token = config
                    .worker_token
                    .as_ref()
                    .filter(|token| !token.expose_secret().is_empty())
                    .ok_or(PreviewConfigError::InvalidWorkerToken)?;
                let authorization = format!("Bearer {}", token.expose_secret());
                if reqwest::header::HeaderValue::from_str(&authorization).is_err() {
                    return Err(PreviewConfigError::InvalidWorkerToken);
                }
                let base = parsed.as_str().trim_end_matches('/');
                (
                    Some(format!("{base}/convert")),
                    Some(format!("{base}/internal/metrics")),
                    Some(token.clone()),
                )
            }
            None => (None, None, None),
        };
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(config.timeout.min(Duration::from_secs(10)))
            .timeout(config.timeout)
            .build()
            .map_err(PreviewConfigError::HttpClient)?;
        Ok(Self {
            inner: Arc::new(Inner {
                endpoint,
                metrics_endpoint,
                token,
                http,
                timeout: config.timeout,
                max_bytes: config.max_bytes,
                directory: config.directory,
                attachments: config.attachments,
                registry: Mutex::new(Registry {
                    accepting: true,
                    next_generation: 0,
                    flights: HashMap::new(),
                }),
                convert_permits: Arc::new(Semaphore::new(MAX_PREVIEW_CONCURRENCY)),
                tasks: TaskTracker::new(),
                cancellation: CancellationToken::new(),
            }),
        })
    }

    /// Whether an Office preview Worker URL and token are configured.
    pub fn is_worker_configured(&self) -> bool {
        self.inner.endpoint.is_some()
    }

    pub fn max_bytes(&self) -> usize {
        self.inner.max_bytes
    }

    pub fn directory(&self) -> &Path {
        &self.inner.directory
    }

    /// `sha256(original_sha256 + "\0" + CONVERTER_VERSION)` as lowercase hex.
    pub fn cache_key(&self, original_sha256: &str) -> String {
        preview_cache_key(original_sha256)
    }

    /// Derived PDF cache path for an already computed key.
    pub fn cache_path(&self, key: &str) -> PathBuf {
        cache_path(&self.inner.directory, key)
    }

    /// Non-blocking poll: returns cached PDF, reports an in-flight conversion as
    /// `Converting`, or starts one bounded tracked conversion and returns
    /// `Converting`. A completed failure is surfaced once and removed so a later
    /// explicit request can retry; no background retry loop is created.
    pub async fn office_preview(
        &self,
        original_sha256: &str,
        extension: &str,
    ) -> Result<OfficePreview, PreviewError> {
        if !is_supported_office_extension(extension) || !is_hex_64(original_sha256) {
            return Err(PreviewError::Failed);
        }
        if !self.is_worker_configured() {
            return Err(PreviewError::WorkerNotConfigured);
        }
        let key = self.cache_key(original_sha256);
        let target = self.cache_path(&key);

        match read_cached_pdf(&target, self.inner.max_bytes).await? {
            CacheLookup::Hit(bytes) => {
                return Ok(OfficePreview::Ready { bytes, key });
            }
            CacheLookup::Corrupt => {
                // Best-effort removal of invalid bytes; conversion replaces atomically.
                let _ = tokio::fs::remove_file(&target).await;
            }
            CacheLookup::Miss => {}
        }

        // Bounded rechecks under the registry lock prevent racing a just-completed
        // flight into a duplicate conversion.
        for _ in 0..2 {
            enum Action {
                Return(Result<OfficePreview, PreviewError>),
                ReadyFile,
                Converting,
            }

            let action = {
                let mut registry = lock_registry(&self.inner.registry);
                if registry.flights.len() >= MAX_PREVIEW_FLIGHTS {
                    let ttl = FAILED_FLIGHT_TTL;
                    registry.flights.retain(|_, entry| {
                        !matches!(
                            entry.status,
                            FlightStatus::Failed { failed_at, .. } if failed_at.elapsed() >= ttl
                        )
                    });
                }
                if let Some(entry) = registry.flights.get(&key) {
                    match entry.status {
                        FlightStatus::Running => Action::Converting,
                        FlightStatus::Failed { error, .. } => {
                            registry.flights.remove(&key);
                            Action::Return(Err(error))
                        }
                    }
                } else if cached_file_present_sync(&target, self.inner.max_bytes)? {
                    Action::ReadyFile
                } else if !registry.accepting || registry.flights.len() >= MAX_PREVIEW_FLIGHTS {
                    Action::Return(Err(PreviewError::Unavailable))
                } else {
                    registry.next_generation = registry.next_generation.wrapping_add(1);
                    let generation = registry.next_generation;
                    registry.flights.insert(
                        key.clone(),
                        FlightEntry {
                            generation,
                            status: FlightStatus::Running,
                        },
                    );
                    self.inner.tasks.spawn(run_conversion(
                        self.inner.clone(),
                        key.clone(),
                        original_sha256.to_owned(),
                        extension.to_owned(),
                        target.clone(),
                        generation,
                    ));
                    Action::Converting
                }
            };

            match action {
                Action::Return(result) => return result,
                Action::Converting => return Ok(OfficePreview::Converting),
                Action::ReadyFile => match read_cached_pdf(&target, self.inner.max_bytes).await? {
                    CacheLookup::Hit(bytes) => {
                        return Ok(OfficePreview::Ready { bytes, key });
                    }
                    CacheLookup::Corrupt => {
                        let _ = tokio::fs::remove_file(&target).await;
                    }
                    CacheLookup::Miss => {}
                },
            }
        }

        // Cache vanished twice between metadata check and read: treat as retryable.
        Err(PreviewError::Unavailable)
    }

    /// Cancels queued/running conversions, stops new flight admission, and waits
    /// for tracked tasks to finish.
    pub async fn shutdown(&self) {
        {
            let mut registry = lock_registry(&self.inner.registry);
            registry.accepting = false;
            self.inner.cancellation.cancel();
            self.inner.tasks.close();
        }
        self.inner.tasks.wait().await;
    }
}

#[async_trait]
impl PreviewWorkerMetricsSource for PreviewService {
    async fn load_preview_worker_metrics(
        &self,
    ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable> {
        let (Some(endpoint), Some(token)) = (
            self.inner.metrics_endpoint.as_deref(),
            self.inner.token.as_ref(),
        ) else {
            return Ok(PreviewWorkerMetricsOutcome::NotConfigured);
        };
        let fetch = fetch_worker_metrics(&self.inner.http, endpoint, token.expose_secret());
        // Outer monotonic deadline covers DNS/connect plus body streaming; the
        // reqwest per-request timeout also caps header wait at 2 seconds.
        tokio::time::timeout(METRICS_REQUEST_TIMEOUT, fetch)
            .await
            .map_err(|_| PreviewWorkerMetricsUnavailable)?
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum UpstreamPreviewWorkerMetricsStatus {
    Ok,
    WarmingUp,
}

/// Private forward-compatible mirror of Worker `GET /internal/metrics`.
///
/// Intentionally allows unknown fields so future Workers can add optional
/// metrics without breaking this Server; never re-exported or serialized to Admin.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamPreviewWorkerMetrics {
    status: UpstreamPreviewWorkerMetricsStatus,
    worker_version: String,
    sampled_at: String,
    process_started_at: String,
    uptime_seconds: u64,
    cpu_usage_percent: Option<f32>,
    logical_cpu_count: usize,
    memory_rss_bytes: u64,
    thread_count: Option<u64>,
    sample_window_ms: Option<u64>,
    active_jobs: u64,
    queued_jobs: u64,
    max_concurrency: u64,
}

impl UpstreamPreviewWorkerMetrics {
    fn into_snapshot(
        self,
    ) -> Result<PreviewWorkerMetricsSnapshot, PreviewWorkerMetricsUnavailable> {
        let worker_version = self.worker_version.trim();
        if worker_version.is_empty()
            || worker_version.chars().count() > MAX_WORKER_VERSION_LEN
            || worker_version.chars().any(char::is_control)
        {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        let sampled_at = OffsetDateTime::parse(&self.sampled_at, &Rfc3339)
            .map_err(|_| PreviewWorkerMetricsUnavailable)?;
        let process_started_at = OffsetDateTime::parse(&self.process_started_at, &Rfc3339)
            .map_err(|_| PreviewWorkerMetricsUnavailable)?;
        let process = ProcessMetricsSnapshot {
            sampled_at,
            process_started_at,
            cpu_usage_percent: self.cpu_usage_percent,
            logical_cpu_count: self.logical_cpu_count,
            memory_rss_bytes: self.memory_rss_bytes,
            thread_count: self.thread_count,
            sample_window_ms: self.sample_window_ms,
        };
        if !process.is_consistent() {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        let upstream_warming_up =
            matches!(self.status, UpstreamPreviewWorkerMetricsStatus::WarmingUp);
        if upstream_warming_up != process.is_warming_up() {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        // Uptime is derived from timestamps on output; cross-check the upstream
        // field against the Rfc3339 round-trip (allowing 1s truncation slack).
        if process.uptime_seconds().abs_diff(self.uptime_seconds) > 1 {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        if self.max_concurrency == 0 || self.active_jobs > self.max_concurrency {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        Ok(PreviewWorkerMetricsSnapshot {
            process,
            worker_version: worker_version.to_owned(),
            active_jobs: self.active_jobs,
            queued_jobs: self.queued_jobs,
            max_concurrency: self.max_concurrency,
        })
    }
}

async fn fetch_worker_metrics(
    http: &reqwest::Client,
    endpoint: &str,
    token: &str,
) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable> {
    let mut response = http
        .get(endpoint)
        .bearer_auth(token)
        .timeout(METRICS_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| PreviewWorkerMetricsUnavailable)?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(PreviewWorkerMetricsOutcome::Unsupported);
    }
    if status != reqwest::StatusCode::OK {
        // Never pass upstream 401/403/5xx (or redirect statuses) through to Admin.
        return Err(PreviewWorkerMetricsUnavailable);
    }
    if let Some(length) = response.content_length()
        && length > MAX_METRICS_RESPONSE_BYTES as u64
    {
        return Err(PreviewWorkerMetricsUnavailable);
    }
    let mut data = Vec::new();
    loop {
        let chunk = response
            .chunk()
            .await
            .map_err(|_| PreviewWorkerMetricsUnavailable)?;
        let Some(chunk) = chunk else {
            break;
        };
        if data.len().saturating_add(chunk.len()) > MAX_METRICS_RESPONSE_BYTES {
            return Err(PreviewWorkerMetricsUnavailable);
        }
        data.extend_from_slice(&chunk);
    }
    let upstream: UpstreamPreviewWorkerMetrics =
        serde_json::from_slice(&data).map_err(|_| PreviewWorkerMetricsUnavailable)?;
    let snapshot = upstream.into_snapshot()?;
    Ok(PreviewWorkerMetricsOutcome::Available(snapshot))
}

fn lock_registry(registry: &Mutex<Registry>) -> MutexGuard<'_, Registry> {
    registry.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Computes the shared preview cache key from the original digest and converter version.
pub fn preview_cache_key(original_sha256: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(original_sha256.as_bytes());
    hasher.update([0_u8]);
    hasher.update(CONVERTER_VERSION.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn is_supported_office_extension(extension: &str) -> bool {
    OFFICE_EXTENSIONS.contains(&extension)
}

fn is_hex_64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_pdf(bytes: &[u8], max_bytes: usize) -> bool {
    !bytes.is_empty() && bytes.len() <= max_bytes && bytes.starts_with(b"%PDF-")
}

fn cache_path(directory: &Path, key: &str) -> PathBuf {
    let prefix = key.get(..2).unwrap_or("00");
    directory
        .join("previews")
        .join(prefix)
        .join(format!("{key}.pdf"))
}

enum CacheLookup {
    Hit(Vec<u8>),
    Miss,
    Corrupt,
}

async fn read_cached_pdf(path: &Path, max_bytes: usize) -> Result<CacheLookup, PreviewError> {
    let metadata = match tokio::fs::metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(CacheLookup::Miss),
        Err(_) => return Err(PreviewError::Internal),
    };
    if !metadata.is_file() {
        return Ok(CacheLookup::Corrupt);
    }
    if metadata.len() > max_bytes as u64 {
        return Err(PreviewError::TooLarge);
    }
    if metadata.len() == 0 {
        return Ok(CacheLookup::Corrupt);
    }
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| PreviewError::Internal)?;
    if bytes.len() > max_bytes {
        return Err(PreviewError::TooLarge);
    }
    if !valid_pdf(&bytes, max_bytes) {
        return Ok(CacheLookup::Corrupt);
    }
    Ok(CacheLookup::Hit(bytes))
}

/// Sync metadata-only recheck used strictly inside the registry mutex (no `.await`).
fn cached_file_present_sync(path: &Path, max_bytes: usize) -> Result<bool, PreviewError> {
    match std::fs::metadata(path) {
        Ok(metadata) => {
            Ok(metadata.is_file() && metadata.len() > 0 && metadata.len() <= max_bytes as u64)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(PreviewError::Internal),
    }
}

struct FlightGuard {
    inner: Arc<Inner>,
    key: String,
    generation: u64,
    armed: bool,
}

impl FlightGuard {
    fn finish(mut self, outcome: Result<(), PreviewError>) {
        self.armed = false;
        let mut registry = lock_registry(&self.inner.registry);
        let matches_flight = registry
            .flights
            .get(&self.key)
            .is_some_and(|entry| entry.generation == self.generation);
        if !matches_flight {
            return;
        }
        match outcome {
            Ok(()) => {
                registry.flights.remove(&self.key);
            }
            Err(PreviewError::Unavailable) if !registry.accepting => {
                registry.flights.remove(&self.key);
            }
            Err(error) => {
                if let Some(entry) = registry.flights.get_mut(&self.key) {
                    entry.status = FlightStatus::Failed {
                        error,
                        failed_at: Instant::now(),
                    };
                }
            }
        }
    }
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut registry = lock_registry(&self.inner.registry);
        let matches_flight = registry
            .flights
            .get(&self.key)
            .is_some_and(|entry| entry.generation == self.generation);
        if matches_flight {
            registry.flights.remove(&self.key);
        }
    }
}

async fn run_conversion(
    inner: Arc<Inner>,
    key: String,
    original_sha256: String,
    extension: String,
    target: PathBuf,
    generation: u64,
) {
    let guard = FlightGuard {
        inner: inner.clone(),
        key,
        generation,
        armed: true,
    };
    let work = async {
        let _permit = inner
            .convert_permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| PreviewError::Unavailable)?;
        // Skip duplicate network work if another process already published this key.
        if cached_file_present_sync(&target, inner.max_bytes).unwrap_or(false)
            && let CacheLookup::Hit(_) = read_cached_pdf(&target, inner.max_bytes).await?
        {
            return Ok(());
        }
        let source = read_source_blob(&inner, &original_sha256).await?;
        let pdf = request_worker_conversion(&inner, &extension, source).await?;
        write_cache_atomic(&target, &pdf)
            .await
            .map_err(|_| PreviewError::Failed)?;
        if let Some(attachments) = &inner.attachments {
            attachments
                .touch_blob(&original_sha256, time::OffsetDateTime::now_utc())
                .await
                .ok();
        }
        Ok(())
    };
    let outcome = tokio::select! {
        _ = inner.cancellation.cancelled() => Err(PreviewError::Unavailable),
        result = tokio::time::timeout(inner.timeout, work) => match result {
            Ok(result) => result,
            Err(_) => Err(PreviewError::Failed),
        },
    };
    guard.finish(outcome);
}

async fn read_source_blob(inner: &Inner, sha256: &str) -> Result<Vec<u8>, PreviewError> {
    if !is_hex_64(sha256) {
        return Err(PreviewError::Failed);
    }
    let normalized_sha = sha256.to_ascii_lowercase();
    let path = inner
        .directory
        .join(&normalized_sha[..2])
        .join(&normalized_sha);
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|_| PreviewError::Failed)?;
    if !metadata.is_file() {
        return Err(PreviewError::Failed);
    }
    if metadata.len() > inner.max_bytes as u64 {
        return Err(PreviewError::TooLarge);
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| PreviewError::Failed)?;
    if bytes.len() > inner.max_bytes {
        return Err(PreviewError::TooLarge);
    }
    if hex::encode(Sha256::digest(&bytes)) != normalized_sha {
        return Err(PreviewError::Failed);
    }
    Ok(bytes)
}

async fn request_worker_conversion(
    inner: &Inner,
    extension: &str,
    source: Vec<u8>,
) -> Result<Vec<u8>, PreviewError> {
    if !is_supported_office_extension(extension) {
        return Err(PreviewError::Failed);
    }
    let endpoint = inner
        .endpoint
        .as_deref()
        .ok_or(PreviewError::WorkerNotConfigured)?;
    let token = inner
        .token
        .as_ref()
        .ok_or(PreviewError::WorkerNotConfigured)?;

    let mut response = inner
        .http
        .post(endpoint)
        .bearer_auth(token.expose_secret())
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .header(EXTENSION_HEADER, extension)
        .body(source)
        .send()
        .await
        .map_err(|_| PreviewError::Failed)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(PreviewError::Failed);
    }
    if let Some(length) = response.content_length()
        && length > inner.max_bytes as u64
    {
        return Err(PreviewError::TooLarge);
    }
    let mut data = Vec::new();
    loop {
        let chunk = response.chunk().await.map_err(|_| PreviewError::Failed)?;
        let Some(chunk) = chunk else {
            break;
        };
        if data.len().saturating_add(chunk.len()) > inner.max_bytes {
            return Err(PreviewError::TooLarge);
        }
        data.extend_from_slice(&chunk);
    }
    if !valid_pdf(&data, inner.max_bytes) {
        return Err(PreviewError::Failed);
    }
    Ok(data)
}

async fn write_cache_atomic(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let directory = target.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "cache target has no parent",
        )
    })?;
    tokio::fs::create_dir_all(directory).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700)).await?;
    }

    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let mut opened = None;
    for _ in 0..8 {
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let candidate = directory.join(format!(".preview-{}-{sequence}", std::process::id()));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        match options.open(&candidate).await {
            Ok(file) => {
                opened = Some((candidate, file));
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    let (temporary, mut file) = opened.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate preview temporary file",
        )
    })?;

    let result = async {
        use tokio::io::AsyncWriteExt;
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&temporary, target).await
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_matches_go_formula() {
        let original = "ab".repeat(32);
        let expected = {
            let mut hasher = Sha256::new();
            hasher.update(format!("{original}\x00libreoffice-pdf-v1").as_bytes());
            hex::encode(hasher.finalize())
        };
        assert_eq!(preview_cache_key(&original), expected);
        assert_eq!(preview_cache_key(&original).len(), 64);
    }

    #[test]
    fn config_validation_and_redaction() {
        let token = SecretString::from("super-secret-preview-token".to_owned());
        assert!(matches!(
            PreviewService::new(PreviewConfig::new(
                Some("ftp://127.0.0.1:8788".to_owned()),
                Some(token.clone()),
                Duration::from_secs(1),
                1024,
                PathBuf::from("/tmp/preview-test"),
            )),
            Err(PreviewConfigError::InvalidWorkerUrl)
        ));
        assert!(matches!(
            PreviewService::new(PreviewConfig::new(
                Some("http://u:p@127.0.0.1:8788".to_owned()),
                Some(token.clone()),
                Duration::from_secs(1),
                1024,
                PathBuf::from("/tmp/preview-test"),
            )),
            Err(PreviewConfigError::InvalidWorkerUrl)
        ));
        assert!(matches!(
            PreviewService::new(PreviewConfig::new(
                Some("http://127.0.0.1:8788?x=1".to_owned()),
                Some(token.clone()),
                Duration::from_secs(1),
                1024,
                PathBuf::from("/tmp/preview-test"),
            )),
            Err(PreviewConfigError::InvalidWorkerUrl)
        ));
        assert!(matches!(
            PreviewService::new(PreviewConfig::new(
                Some("http://127.0.0.1:8788".to_owned()),
                None,
                Duration::from_secs(1),
                1024,
                PathBuf::from("/tmp/preview-test"),
            )),
            Err(PreviewConfigError::InvalidWorkerToken)
        ));
        assert!(matches!(
            PreviewService::new(PreviewConfig::new(
                None,
                None,
                Duration::ZERO,
                1024,
                PathBuf::from("/tmp/preview-test"),
            )),
            Err(PreviewConfigError::InvalidLimits)
        ));
        let config = PreviewConfig::new(
            Some("http://127.0.0.1:8788".to_owned()),
            Some(token),
            Duration::from_secs(1),
            1024,
            PathBuf::from("/tmp/preview-test"),
        );
        assert!(!format!("{config:?}").contains("super-secret-preview-token"));
        let service = PreviewService::new(config).expect("valid config");
        assert!(service.is_worker_configured());
    }

    #[test]
    fn derive_convert_and_metrics_endpoints_from_same_validated_base() {
        let token = SecretString::from("secret-token".to_owned());
        let service = PreviewService::new(PreviewConfig::new(
            Some("http://127.0.0.1:8788/preview/".to_owned()),
            Some(token.clone()),
            Duration::from_secs(90),
            1024,
            PathBuf::from("/tmp/preview-test"),
        ))
        .expect("valid service");
        assert_eq!(
            service.inner.endpoint.as_deref(),
            Some("http://127.0.0.1:8788/preview/convert")
        );
        assert_eq!(
            service.inner.metrics_endpoint.as_deref(),
            Some("http://127.0.0.1:8788/preview/internal/metrics")
        );

        let unconfigured = PreviewService::new(PreviewConfig::new(
            None,
            Some(token),
            Duration::from_secs(90),
            1024,
            PathBuf::from("/tmp/preview-test"),
        ))
        .expect("unconfigured service");
        assert!(unconfigured.inner.endpoint.is_none());
        assert!(unconfigured.inner.metrics_endpoint.is_none());
    }
}
