//! Mobile `GET /v1/mobile/attachments/{attachmentId}/preview` HTTP adapter.
//!
//! Reuses `AttachmentService`'s exact authorization and fetch lifecycle. PDFs are
//! served directly from stored blobs; Office formats are delegated through the
//! injected [`OfficePreviewPort`] to the infrastructure `PreviewService` so this
//! crate never depends on infrastructure and never executes an office suite.

use std::{fmt, future::Future, pin::Pin, sync::Arc};

use axum::{
    Router,
    extract::{Path, State},
    http::{
        HeaderMap, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, ETAG, IF_NONE_MATCH, RETRY_AFTER,
        },
    },
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{AttachmentRecord, MobileAuthService};
use sha2::{Digest, Sha256};

use crate::attachments::{AttachmentService, api_error, attachment_failure, json_response};

const DEFAULT_MAX_PREVIEW_BYTES: usize = 50 << 20;
const PREVIEW_RETRY_AFTER_MS: u64 = 1000;

/// Outcome returned by an injected Office preview port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OfficePreviewOutcome {
    Converting,
    Ready { bytes: Vec<u8>, key: String },
}

/// Error returned by an injected Office preview port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfficePreviewError {
    WorkerNotConfigured,
    Unavailable,
    TooLarge,
    Failed,
    Internal,
}

type BoxedPreviewFuture = Pin<
    Box<dyn Future<Output = Result<OfficePreviewOutcome, OfficePreviewError>> + Send + 'static>,
>;
type BoxedPreviewFn = dyn Fn(String, String) -> BoxedPreviewFuture + Send + Sync + 'static;

/// Narrow port bridging this HTTP adapter to the composed Office preview backend.
///
/// Construction from the main binary wraps `infrastructure::preview::PreviewService`
/// in a closure, keeping the `adapter` and `infrastructure` crates decoupled.
#[derive(Clone)]
pub struct OfficePreviewPort {
    configured: bool,
    max_bytes: usize,
    convert: Arc<BoxedPreviewFn>,
}

impl OfficePreviewPort {
    pub fn new<F, Fut>(configured: bool, max_bytes: usize, convert: F) -> Self
    where
        F: Fn(String, String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<OfficePreviewOutcome, OfficePreviewError>> + Send + 'static,
    {
        Self {
            configured,
            max_bytes,
            convert: Arc::new(move |sha256, extension| Box::pin(convert(sha256, extension))),
        }
    }

    pub fn is_configured(&self) -> bool {
        self.configured && self.max_bytes > 0
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    async fn preview(
        &self,
        original_sha256: String,
        extension: String,
    ) -> Result<OfficePreviewOutcome, OfficePreviewError> {
        (self.convert)(original_sha256, extension).await
    }
}

impl fmt::Debug for OfficePreviewPort {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OfficePreviewPort")
            .field("configured", &self.configured)
            .field("max_bytes", &self.max_bytes)
            .finish()
    }
}

/// Mobile preview HTTP service. Compose with `PreviewService::router(auth)`.
#[derive(Clone)]
pub struct PreviewService {
    attachments: AttachmentService,
    office: Option<OfficePreviewPort>,
}

impl fmt::Debug for PreviewService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PreviewService")
            .field("office", &self.office)
            .finish()
    }
}

impl PreviewService {
    /// `office` should be `Some` with `configured = false` (and the configured
    /// `max_bytes`) when no Worker is configured, so `max_bytes` still caps PDF
    /// previews; passing `None` applies the 50 MiB default cap to PDFs.
    pub fn new(attachments: AttachmentService, office: Option<OfficePreviewPort>) -> Self {
        Self {
            attachments,
            office,
        }
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route(
                "/v1/mobile/attachments/{attachmentId}/preview",
                get(preview_attachment),
            )
            .with_state((self.clone(), auth))
    }

    fn max_preview_bytes(&self) -> usize {
        self.office
            .as_ref()
            .map_or(DEFAULT_MAX_PREVIEW_BYTES, OfficePreviewPort::max_bytes)
    }
}

/// Standalone helper mirroring other route constructors in this crate.
pub fn attachment_preview_router(
    attachments: AttachmentService,
    auth: MobileAuthService,
    office: Option<OfficePreviewPort>,
) -> Router {
    PreviewService::new(attachments, office).router(auth)
}

async fn preview_attachment(
    State((service, auth)): State<(PreviewService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    // 1. Identical enabled/auth/id/row lookup/read authorization gates as download.
    let (record, actor) = match service
        .attachments
        .authorize_mobile_attachment(&auth, &headers, &attachment_id)
        .await
    {
        Ok(value) => value,
        Err(response) => return response,
    };

    // 2. Format strategy is decided before fetching or touching row state.
    let pdf = is_pdf(&record.display_name, &record.mime);
    let extension = office_extension(&record.display_name, &record.mime);
    if !pdf && extension.is_none() {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "preview_unsupported",
            "attachment format does not support PDF preview",
            false,
        );
    }
    let office_port = service.office.as_ref().filter(|port| port.is_configured());
    if !pdf && office_port.is_none() {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "preview_unavailable",
            "Office preview Worker is not configured",
            false,
        );
    }
    let max_preview_bytes = service.max_preview_bytes();
    if record.bytes > i64::try_from(max_preview_bytes).unwrap_or(i64::MAX) {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured preview size limit",
            false,
        );
    }

    // 3. Shared known→fetching→ready state machine (pending uses preview shape).
    let record = match service
        .attachments
        .ensure_mobile_attachment_ready(record, actor.user.id.as_str(), preview_fetching)
        .await
    {
        Ok(record) => record,
        Err(response) => return response,
    };

    if pdf {
        return serve_original_pdf(&service.attachments, record, max_preview_bytes, &headers).await;
    }

    let (Some(port), Some(extension)) = (office_port, extension) else {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "preview_unavailable",
            "Office preview Worker is not configured",
            false,
        );
    };
    let Some(sha256) = record.sha256.as_deref().filter(|value| is_hex_64(value)) else {
        service.attachments.mark_blob_expired(&record.id).await;
        return attachment_failure("unavailable", "attachment_expired");
    };

    match port.preview(sha256.to_owned(), extension.to_owned()).await {
        Ok(OfficePreviewOutcome::Converting) => preview_pending("converting"),
        Ok(OfficePreviewOutcome::Ready { bytes, key }) => {
            if !is_lower_hex_64(&key) {
                return api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "invalid preview cache key",
                    true,
                );
            }
            if bytes.len() > max_preview_bytes {
                return api_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "payload_too_large",
                    "preview exceeds the configured size limit",
                    false,
                );
            }
            if !bytes.starts_with(b"%PDF-") {
                return preview_failed();
            }
            serve_inline_pdf(bytes, &key, &headers)
        }
        Err(OfficePreviewError::WorkerNotConfigured) => api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "preview_unavailable",
            "Office preview Worker is not configured",
            false,
        ),
        Err(OfficePreviewError::Unavailable) => {
            let mut response = api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "preview_unavailable",
                "Office preview service is temporarily unavailable",
                true,
            );
            response
                .headers_mut()
                .insert(RETRY_AFTER, "1".parse().expect("Retry-After header"));
            response
        }
        Err(OfficePreviewError::TooLarge) => api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment or generated preview exceeds the configured size limit",
            false,
        ),
        Err(OfficePreviewError::Failed) => preview_failed(),
        Err(OfficePreviewError::Internal) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not read cached preview",
            true,
        ),
    }
}

async fn serve_original_pdf(
    attachments: &AttachmentService,
    record: AttachmentRecord,
    max_preview_bytes: usize,
    headers: &HeaderMap,
) -> Response {
    let Some(sha256) = record.sha256.as_deref().filter(|value| is_hex_64(value)) else {
        attachments.mark_blob_expired(&record.id).await;
        return attachment_failure("unavailable", "attachment_expired");
    };
    let bytes = match attachments.read_blob_bytes(sha256).await {
        Ok(bytes) => bytes,
        Err(_) => {
            attachments.mark_blob_expired(&record.id).await;
            return attachment_failure("unavailable", "attachment_expired");
        }
    };
    if hex::encode(Sha256::digest(&bytes)) != sha256.to_ascii_lowercase() {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "attachment digest mismatch",
            false,
        );
    }
    if bytes.len() > max_preview_bytes {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured preview size limit",
            false,
        );
    }
    attachments.touch_blob(sha256).await;
    serve_inline_pdf(bytes, &sha256.to_ascii_lowercase(), headers)
}

fn serve_inline_pdf(bytes: Vec<u8>, etag_tag: &str, headers: &HeaderMap) -> Response {
    let etag = format!("\"{etag_tag}\"");
    if if_none_match_matches(headers, &etag) {
        let mut response = (StatusCode::NOT_MODIFIED, axum::body::Body::empty()).into_response();
        let out = response.headers_mut();
        if let Ok(value) = etag.parse() {
            out.insert(ETAG, value);
        }
        insert_preview_cache_headers(out);
        return response;
    }
    let Ok(etag_value) = etag.parse() else {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "invalid preview ETag",
            false,
        );
    };
    let mut response = (StatusCode::OK, bytes).into_response();
    let out = response.headers_mut();
    out.insert(
        CONTENT_TYPE,
        "application/pdf".parse().expect("Content-Type header"),
    );
    out.insert(
        CONTENT_DISPOSITION,
        "inline".parse().expect("Content-Disposition header"),
    );
    out.insert(ETAG, etag_value);
    insert_preview_cache_headers(out);
    response
}

fn insert_preview_cache_headers(headers: &mut HeaderMap) {
    headers.insert(
        "X-Content-Type-Options",
        "nosniff".parse().expect("header name"),
    );
    headers.insert(
        CACHE_CONTROL,
        "private, max-age=300"
            .parse()
            .expect("Cache-Control header"),
    );
}

fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|part| {
        let candidate = part.trim();
        if candidate == "*" {
            return true;
        }
        let candidate = candidate.strip_prefix("W/").unwrap_or(candidate).trim();
        candidate == etag
    })
}

fn preview_failed() -> Response {
    api_error(
        StatusCode::CONFLICT,
        "preview_failed",
        "Office preview conversion failed",
        true,
    )
}

fn preview_fetching() -> Response {
    preview_pending("fetching")
}

fn preview_pending(state: &str) -> Response {
    let mut response = json_response(
        StatusCode::ACCEPTED,
        &serde_json::json!({
            "state": state,
            "retryAfterMs": PREVIEW_RETRY_AFTER_MS,
        }),
    );
    response
        .headers_mut()
        .insert(RETRY_AFTER, "1".parse().expect("Retry-After header"));
    response.headers_mut().insert(
        CACHE_CONTROL,
        "no-store".parse().expect("Cache-Control header"),
    );
    response
}

/// Returns true for `.pdf` suffix or `application/pdf` MIME (MIME parameters ignored).
pub fn is_pdf(name: &str, mime: &str) -> bool {
    file_extension(name).eq_ignore_ascii_case(".pdf") || normalize_mime(mime) == "application/pdf"
}

/// Returns the allowlisted Office extension for conversion: an allowlisted
/// filename extension wins and a non-allowlisted one returns `None`; Office
/// MIME is only consulted when the name has no extension.
pub fn office_extension(name: &str, mime: &str) -> Option<String> {
    let raw_ext = file_extension(name);
    let candidate = raw_ext
        .strip_prefix('.')
        .unwrap_or(raw_ext)
        .to_ascii_lowercase();
    if matches!(
        candidate.as_str(),
        "doc" | "docx" | "ppt" | "pptx" | "xls" | "xlsx"
    ) {
        return Some(candidate);
    }
    if !raw_ext.is_empty() {
        return None;
    }
    match normalize_mime(mime).as_str() {
        "application/msword" => Some("doc".to_owned()),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            Some("docx".to_owned())
        }
        "application/vnd.ms-powerpoint" => Some("ppt".to_owned()),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => {
            Some("pptx".to_owned())
        }
        "application/vnd.ms-excel" => Some("xls".to_owned()),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => {
            Some("xlsx".to_owned())
        }
        _ => None,
    }
}

fn file_extension(name: &str) -> &str {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rfind('.') {
        Some(index) => &base[index..],
        None => "",
    }
}

fn normalize_mime(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn is_hex_64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_lower_hex_64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
