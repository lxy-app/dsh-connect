use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError},
    time::Duration,
};

use axum::{
    Router,
    extract::{DefaultBodyLimit, Path, RawQuery, Request, State},
    http::{
        HeaderMap, Method, StatusCode,
        header::{
            AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, ETAG,
        },
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AdminService, AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentPart,
    AttachmentRecord, AttachmentStore, AuditEntry, CommandActor, CommandEnvelope,
    CommandTransportProvider, DeviceStore, EventAuthorizer, MobileActor, MobileAuthService,
    PromptAuthorizer, StoredCommandError, device_token_hash,
};
use dsh_connect_domain::{CommandMethod, DeviceId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiErrorResponse, EventFrame, MobileAttachment, MobileAttachmentUploadResult, MobileMessage,
    MobilePromptAttachment, VERSION_V1,
};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::attachment_http::serve_bytes;
use crate::attachment_upload::{
    DisplayNameDecodeError, decode_display_name, sniff_mime, upload_mime,
};
use crate::event_hub::EventHub;

const DEFAULT_MAX_ATTACHMENT_BYTES: usize = 20 << 20;
const DEFAULT_ATTACHMENT_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const MAX_ATTACHMENT_FETCHES: usize = 64;
const ATTACHMENT_FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const ATTACHMENT_ROW_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Copy)]
enum DownloadProfile {
    Mobile,
    ConnectorUpload,
}

#[derive(Clone)]
pub struct AttachmentService {
    inner: Arc<Inner>,
}

struct Inner {
    store: Arc<dyn AttachmentStore>,
    prompts: Arc<dyn PromptAuthorizer>,
    reads: Arc<dyn EventAuthorizer>,
    devices: Arc<dyn DeviceStore>,
    transports: Arc<dyn CommandTransportProvider>,
    events: EventHub,
    directory: PathBuf,
    enabled: bool,
    writable: bool,
    max_attachment_bytes: usize,
    attachment_ttl: Duration,
    fetch_permits: Arc<Semaphore>,
    tasks: TaskTracker,
    cancellation: CancellationToken,
    admission: Mutex<bool>,
    audit: OnceLock<AdminService>,
}

impl AttachmentService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: Arc<dyn AttachmentStore>,
        prompts: Arc<dyn PromptAuthorizer>,
        reads: Arc<dyn EventAuthorizer>,
        devices: Arc<dyn DeviceStore>,
        transports: Arc<dyn CommandTransportProvider>,
        events: EventHub,
        directory: PathBuf,
        mode: &str,
    ) -> Self {
        Self::new_with_limits(
            store,
            prompts,
            reads,
            devices,
            transports,
            events,
            directory,
            mode,
            DEFAULT_MAX_ATTACHMENT_BYTES,
            DEFAULT_ATTACHMENT_TTL,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_with_limits(
        store: Arc<dyn AttachmentStore>,
        prompts: Arc<dyn PromptAuthorizer>,
        reads: Arc<dyn EventAuthorizer>,
        devices: Arc<dyn DeviceStore>,
        transports: Arc<dyn CommandTransportProvider>,
        events: EventHub,
        directory: PathBuf,
        mode: &str,
        max_attachment_bytes: usize,
        attachment_ttl: Duration,
    ) -> Self {
        assert!(max_attachment_bytes > 0, "max_attachment_bytes must be > 0");
        assert!(!attachment_ttl.is_zero(), "attachment_ttl must be > 0");
        assert!(
            time::Duration::try_from(attachment_ttl).is_ok(),
            "attachment_ttl must fit time::Duration"
        );
        Self {
            inner: Arc::new(Inner {
                store,
                prompts,
                reads,
                devices,
                transports,
                events,
                directory,
                enabled: mode != "off",
                writable: mode == "readwrite",
                max_attachment_bytes,
                attachment_ttl,
                fetch_permits: Arc::new(Semaphore::new(MAX_ATTACHMENT_FETCHES)),
                tasks: TaskTracker::new(),
                cancellation: CancellationToken::new(),
                admission: Mutex::new(true),
                audit: OnceLock::new(),
            }),
        }
    }

    pub fn with_audit(self, admin: AdminService) -> Self {
        let _ = self.inner.audit.set(admin);
        self
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/sessions/{sessionId}/attachments", post(upload))
            .route("/v1/mobile/attachments/{attachmentId}", get(download))
            .route(
                "/v1/connector/uploads/{attachmentId}",
                get(connector_download),
            )
            .route(
                "/v1/connector/attachments/{attachmentId}",
                post(connector_upload),
            )
            .layer(DefaultBodyLimit::max(
                self.inner.max_attachment_bytes.saturating_add(1),
            ))
            .with_state((self.clone(), auth))
    }

    pub fn max_attachment_bytes(&self) -> usize {
        self.inner.max_attachment_bytes
    }

    pub fn attachment_ttl(&self) -> Duration {
        self.inner.attachment_ttl
    }

    fn upload_expires_at(&self, now: OffsetDateTime) -> OffsetDateTime {
        time::Duration::try_from(self.inner.attachment_ttl)
            .ok()
            .and_then(|ttl| now.checked_add(ttl))
            .unwrap_or(now)
    }

    pub async fn shutdown(&self) {
        {
            let mut accepting = lock_admission(&self.inner.admission);
            *accepting = false;
            self.inner.cancellation.cancel();
            self.inner.tasks.close();
        }
        self.inner.tasks.wait().await;
    }

    pub async fn recover_fetches(&self) -> Result<(), AttachmentError> {
        self.inner.store.recover_fetches(now_utc_millis()).await
    }

    /// Shared fail-closed mobile attachment gate used by both byte download and
    /// PDF/Office preview: enabled flag, mobile bearer auth, opaque id syntax,
    /// row lookup by id (never phone-supplied ownership), workspace read grant,
    /// and sticky/oversize attachment error verdicts.
    pub(crate) async fn authorize_mobile_attachment(
        &self,
        auth: &MobileAuthService,
        headers: &HeaderMap,
        attachment_id: &str,
    ) -> Result<(AttachmentRecord, MobileActor), Response> {
        let Some(actor) = authenticate(auth, headers).await else {
            let message = if bearer_token(headers).is_some() {
                "mobile access token is invalid or expired"
            } else {
                "mobile access token required"
            };
            return Err(api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                message,
                false,
            ));
        };
        if !self.inner.enabled {
            return Err(api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "attachments are disabled",
                false,
            ));
        }
        if !valid_attachment_id(attachment_id, true) {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid attachmentId",
                false,
            ));
        }
        let record = match self.inner.store.get(attachment_id).await {
            Ok(Some(record)) => record,
            Ok(None) => {
                return Err(api_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "attachment not found",
                    false,
                ));
            }
            Err(_) => {
                return Err(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not load attachment",
                    true,
                ));
            }
        };
        let command_actor = CommandActor::Mobile(actor.user.id.clone());
        match self
            .inner
            .reads
            .allow_read(&command_actor, &record.device_id, &record.workspace_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "the user access policy does not include this desktop, workspace, and action",
                    false,
                ));
            }
            Err(_) => {
                return Err(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not resolve user desktop access",
                    true,
                ));
            }
        }
        if record.error_code.as_deref() == Some("attachment_too_large") {
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "attachment exceeds the configured size limit",
                false,
            ));
        }
        if record
            .error_code
            .as_deref()
            .is_some_and(non_retryable_attachment_error)
        {
            return Err(attachment_failure(
                &record.state,
                record.error_code.as_deref().unwrap_or_default(),
            ));
        }
        Ok((record, actor))
    }

    /// Shared `known → fetching → ready` transition. `Ok(record)` only when ready;
    /// otherwise returns the pending or failure response without exposing blob bytes.
    pub(crate) async fn ensure_mobile_attachment_ready(
        &self,
        record: AttachmentRecord,
        actor_user_id: &str,
        pending: fn() -> Response,
    ) -> Result<AttachmentRecord, Response> {
        match record.state.as_str() {
            "ready" => return Ok(record),
            "fetching" => return Err(pending()),
            "known" | "failed" | "unavailable" => {}
            _ => {
                return Err(attachment_failure(
                    &record.state,
                    record.error_code.as_deref().unwrap_or_default(),
                ));
            }
        }
        if record.bytes > i64::try_from(self.inner.max_attachment_bytes).unwrap_or(i64::MAX) {
            self.inner
                .store
                .fail_fetch(&record.id, "attachment_too_large", now_utc_millis())
                .await
                .ok();
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "attachment exceeds the configured size limit",
                false,
            ));
        }
        let permit = match self.inner.fetch_permits.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                return Err(api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "internal_error",
                    "attachment fetch capacity is exhausted",
                    true,
                ));
            }
        };
        let won = match self
            .inner
            .store
            .begin_fetch(&record.id, now_utc_millis())
            .await
        {
            Ok(won) => won,
            Err(_) => {
                return Err(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not start attachment fetch",
                    true,
                ));
            }
        };
        if won {
            let attachment_id = record.id.clone();
            if !self.spawn_fetch(record, permit, actor_user_id.to_owned()) {
                self.inner
                    .store
                    .fail_fetch_if_fetching(&attachment_id, "attachment_failed", now_utc_millis())
                    .await
                    .ok();
                return Err(api_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "internal_error",
                    "attachment fetch service is shutting down",
                    true,
                ));
            }
        }
        Err(pending())
    }

    pub(crate) async fn read_blob_bytes(&self, sha256: &str) -> std::io::Result<Vec<u8>> {
        if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid blob digest",
            ));
        }
        tokio::fs::read(self.inner.directory.join(&sha256[..2]).join(sha256)).await
    }

    pub(crate) async fn mark_blob_expired(&self, attachment_id: &str) {
        self.inner
            .store
            .fail_fetch(attachment_id, "attachment_expired", now_utc_millis())
            .await
            .ok();
    }

    pub(crate) async fn touch_blob(&self, sha256: &str) {
        self.inner
            .store
            .touch_blob(sha256, now_utc_millis())
            .await
            .ok();
    }

    pub async fn learn_transcript(
        &self,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        messages: &mut [MobileMessage],
    ) {
        if !self.inner.enabled {
            return;
        }
        let now = now_utc_millis();
        let mut declarations = Vec::new();
        for message in messages.iter() {
            let Ok(source_seq) = i64::try_from(message.seq) else {
                continue;
            };
            for (source_index, attachment) in message.attachments.iter().enumerate() {
                if !valid_attachment_id(&attachment.attachment_id, false) {
                    continue;
                }
                declarations.push(AttachmentDeclaration {
                    id: attachment.attachment_id.clone(),
                    device_id: device_id.clone(),
                    session_id: session_id.clone(),
                    workspace_id: workspace_id.clone(),
                    source: attachment.source.clone(),
                    source_seq,
                    source_index: source_index as i64,
                    kind: attachment.kind.clone(),
                    display_name: attachment.name.clone(),
                    mime: attachment.mime.clone(),
                    bytes: attachment.bytes,
                    description: nonempty_string(&attachment.description),
                    state: attachment.state.clone(),
                    error_code: nonempty_string(&attachment.error_code),
                    expires_at: now + ATTACHMENT_ROW_TTL,
                });
            }
        }
        if !declarations.is_empty()
            && let Err(error) = self
                .inner
                .store
                .learn_declarations(&declarations, now)
                .await
        {
            tracing::warn!(%error, "could not learn transcript attachments");
            return;
        }
        for message in messages {
            self.project(&mut message.attachments).await;
        }
    }

    pub async fn prompt_parts(
        &self,
        mobile_device_id: &dsh_connect_domain::MobileDeviceId,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        attachments: &[MobilePromptAttachment],
    ) -> Result<Vec<AttachmentPart>, StoredCommandError> {
        if attachments.is_empty() {
            return Ok(Vec::new());
        }
        if !self.inner.enabled {
            return Err(attachment_error(
                "not_found",
                "attachments are disabled",
                false,
            ));
        }
        if attachments.len() > 6 {
            return Err(attachment_error(
                "invalid_request",
                "a prompt accepts at most 6 attachments",
                false,
            ));
        }
        let mut seen = HashSet::new();
        let mut parts = Vec::new();
        for attachment in attachments {
            if attachment.attachment_id.is_empty() || !seen.insert(&attachment.attachment_id) {
                return Err(attachment_error(
                    "invalid_request",
                    "attachmentId is missing or duplicated",
                    false,
                ));
            }
            let record = self
                .inner
                .store
                .get(&attachment.attachment_id)
                .await
                .map_err(|_| attachment_error("internal_error", "could not load attachment", true))?
                .ok_or_else(|| attachment_error("not_found", "attachment not found", false))?;
            if record.source != "upload"
                || record.mobile_device_id.as_ref() != Some(mobile_device_id)
                || &record.device_id != device_id
                || &record.workspace_id != workspace_id
                || &record.session_id != session_id
            {
                return Err(attachment_error(
                    "forbidden",
                    "attachment belongs to another session",
                    false,
                ));
            }
            if record.state != "ready" || record.sha256.is_none() {
                return Err(attachment_error(
                    "conflict",
                    "attachment is not ready yet",
                    true,
                ));
            }
            parts.push(AttachmentPart {
                attachment_id: record.id,
                kind: record.kind,
                name: record.display_name,
                mime: record.mime,
            });
        }
        Ok(parts)
    }

    pub async fn project(&self, attachments: &mut [MobileAttachment]) {
        for attachment in attachments {
            if let Ok(Some(record)) = self.inner.store.get(&attachment.attachment_id).await {
                attachment.state = record.state;
                attachment.error_code = record.error_code.unwrap_or_default();
                attachment.sha256 = record.sha256.unwrap_or_default();
                if !record.kind.is_empty() {
                    attachment.kind = record.kind;
                }
                if !record.mime.is_empty() {
                    attachment.mime = record.mime;
                }
                if !attachment.sha256.is_empty() || record.bytes > 0 {
                    attachment.bytes = record.bytes;
                }
            }
        }
    }

    fn spawn_fetch(
        &self,
        record: AttachmentRecord,
        permit: OwnedSemaphorePermit,
        actor_user_id: String,
    ) -> bool {
        let accepting = lock_admission(&self.inner.admission);
        if !*accepting {
            return false;
        }
        self.inner
            .tasks
            .spawn(self.inner.clone().run_fetch(record, permit, actor_user_id));
        true
    }
}

impl Inner {
    async fn audit_fetch(
        &self,
        actor_user_id: &str,
        request_id: &str,
        record: &AttachmentRecord,
        result: &str,
        error_code: Option<&str>,
    ) {
        let Some(admin) = self.audit.get() else {
            return;
        };
        let mut entry = AuditEntry::new(
            "attachment.fetch",
            format!("mobile:{actor_user_id}"),
            result,
        )
        .request_id(request_id)
        .device_id(record.device_id.as_str())
        .session_id(record.session_id.as_str());
        if let Some(code) = error_code {
            entry = entry.error_code(code);
        }
        admin.record_audit(entry).await;
    }

    async fn run_fetch(
        self: Arc<Self>,
        record: AttachmentRecord,
        _permit: OwnedSemaphorePermit,
        actor_user_id: String,
    ) {
        let Some(request_id) = random_token("req_") else {
            self.store
                .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                .await
                .ok();
            return;
        };
        self.audit_fetch(&actor_user_id, &request_id, &record, "started", None)
            .await;
        let params = match serde_json::to_vec(&serde_json::json!({
            "sessionId": record.session_id.as_str(),
            "workspaceId": record.workspace_id.as_str(),
            "attachmentId": record.id.as_str(),
        })) {
            Ok(params) => params,
            Err(_) => {
                self.store
                    .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                    .await
                    .ok();
                return;
            }
        };
        let result = match self.transports.transport_for(&record.device_id) {
            Some(transport) => {
                let command = CommandEnvelope {
                    wire_request_id: request_id.clone(),
                    method: CommandMethod::SessionAttachmentFetch,
                    device_id: record.device_id.clone(),
                    params,
                    timeout: ATTACHMENT_FETCH_TIMEOUT,
                    submission_fence: None,
                };
                tokio::select! {
                    () = self.cancellation.cancelled() => None,
                    result = transport.execute(command) => Some(result),
                }
            }
            None => None,
        };
        match result {
            Some(Ok(_)) => {
                let ready = matches!(
                    self.store.get(&record.id).await,
                    Ok(Some(current)) if current.state == "ready"
                );
                if !ready {
                    self.store
                        .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                        .await
                        .ok();
                }
            }
            Some(Err(failure)) => {
                let code = if failure.error.code.starts_with("attachment_") {
                    failure.error.code
                } else {
                    "attachment_failed".to_owned()
                };
                self.store
                    .fail_fetch_if_fetching(&record.id, &code, now_utc_millis())
                    .await
                    .ok();
                self.audit_fetch(&actor_user_id, &request_id, &record, "failed", Some(&code))
                    .await;
            }
            None => {
                self.store
                    .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                    .await
                    .ok();
                if !self.cancellation.is_cancelled() {
                    self.audit_fetch(
                        &actor_user_id,
                        &request_id,
                        &record,
                        "failed",
                        Some("attachment_failed"),
                    )
                    .await;
                }
            }
        }
    }
}

async fn upload(
    State((service, auth)): State<(AttachmentService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
    request: Request,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Some(actor) => actor,
        None => {
            let message = if bearer_token(&headers).is_some() {
                "mobile access token is invalid or expired"
            } else {
                "mobile access token required"
            };
            return api_error(StatusCode::UNAUTHORIZED, "unauthorized", message, false);
        }
    };
    let query = QueryIds::parse(raw.as_deref());
    let audit_target = match (SessionId::new(&session_id), DeviceId::new(&query.device_id)) {
        (Ok(session_id), Ok(device_id)) => Some((session_id, device_id)),
        _ => None,
    };
    let response =
        upload_authenticated(service.clone(), actor, session_id, raw, headers, request).await;
    if let Some((session_id, device_id)) = audit_target {
        let (response, error_code) = audit_response_parts(response).await;
        if let Some(admin) = service.inner.audit.get() {
            let mut entry = AuditEntry::new(
                "attachment.upload",
                "mobile",
                if error_code.is_some() {
                    "error"
                } else {
                    "success"
                },
            )
            .device_id(device_id.as_str())
            .session_id(session_id.as_str());
            if let Some(code) = error_code {
                entry = entry.error_code(code);
            }
            admin.record_audit(entry).await;
        }
        return response;
    }
    response
}

async fn upload_authenticated(
    service: AttachmentService,
    actor: MobileActor,
    session_id: String,
    raw: Option<String>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    if !service.inner.writable {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment upload is disabled",
            false,
        );
    }
    let query = QueryIds::parse(raw.as_deref());
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(&session_id),
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "deviceId, workspaceId and sessionId are required",
            false,
        );
    };
    let actor_command = CommandActor::Mobile(actor.user.id.clone());
    match service
        .inner
        .prompts
        .allow_prompt(&actor_command, &device_id, &workspace_id)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "the user access policy does not include this desktop, workspace, and action",
                false,
            );
        }
        Err(_) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve user desktop access",
                true,
            );
        }
    }
    let name = match attachment_name(&headers) {
        Ok(name) => name,
        Err(response) => return response,
    };
    let declared = headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    let Some(declared) = declared else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Content-Length is required",
            false,
        );
    };
    if declared == 0 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Content-Length is required",
            false,
        );
    }
    if declared > service.inner.max_attachment_bytes {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured size limit",
            false,
        );
    }
    let body = match read_upload_body(request, service.inner.max_attachment_bytes).await {
        Ok(body) => body,
        Err(BodyReadError::TooLarge) => {
            return api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "attachment exceeds the configured size limit",
                false,
            );
        }
        Err(BodyReadError::Read) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "could not read request body",
                false,
            );
        }
    };
    if declared != body.len() {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment size does not match Content-Length",
            false,
        );
    }
    let mime = upload_mime(&body, &name);
    let kind = if matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    ) {
        "image"
    } else {
        "file"
    };
    let digest = Sha256::digest(&body);
    let sha256 = hex::encode(digest);
    let target = service.inner.directory.join(&sha256[..2]).join(&sha256);
    if let Err(error) = write_blob(&target, &body).await {
        tracing::warn!(%error, "could not store attachment blob");
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not store attachment bytes",
            true,
        );
    }
    let now = now_utc_millis();
    let blob = AttachmentBlob {
        sha256: sha256.clone(),
        mime: mime.clone(),
        bytes: body.len() as i64,
        storage_path: target.to_string_lossy().into_owned(),
        created_at: now,
    };
    if service.inner.store.put_blob(&blob).await.is_err() {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not index attachment bytes",
            true,
        );
    }
    let Some(id) = random_token("atu_") else {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not allocate attachment id",
            true,
        );
    };
    let record = AttachmentRecord {
        id: id.clone(),
        device_id,
        mobile_device_id: Some(actor.device.id),
        session_id,
        workspace_id,
        source: "upload".to_owned(),
        kind: kind.to_owned(),
        display_name: name.clone(),
        mime: mime.clone(),
        bytes: body.len() as i64,
        sha256: Some(sha256),
        description: None,
        state: "ready".to_owned(),
        error_code: None,
        expires_at: service.upload_expires_at(now),
    };
    if service
        .inner
        .store
        .create_upload(&record, now)
        .await
        .is_err()
    {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not record attachment",
            true,
        );
    }
    json_response(
        StatusCode::CREATED,
        &MobileAttachmentUploadResult {
            attachment_id: id,
            kind: kind.to_owned(),
            name,
            mime,
            bytes: body.len() as i64,
        },
    )
}

async fn audit_response_parts(response: Response) -> (Response, Option<String>) {
    if response.status().is_success() {
        return (response, None);
    }
    let (parts, body) = response.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024)
        .await
        .unwrap_or_default();
    let code = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|value| value.get("error")?.get("code")?.as_str().map(str::to_owned))
        .filter(|code| !code.is_empty())
        .unwrap_or_else(|| "internal_error".to_owned());
    let rebuilt = Response::from_parts(parts, axum::body::Body::from(bytes));
    (rebuilt, Some(code))
}

async fn download(
    State((service, auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let (record, actor) = match service
        .authorize_mobile_attachment(&auth, &headers, &attachment_id)
        .await
    {
        Ok(record) => record,
        Err(response) => return response,
    };
    match service
        .ensure_mobile_attachment_ready(record, actor.user.id.as_str(), attachment_pending)
        .await
    {
        Ok(record) => serve_blob(service, record, method, headers, DownloadProfile::Mobile).await,
        Err(response) => response,
    }
}

async fn connector_download(
    State((service, _auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    if !service.inner.enabled {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachments are disabled",
            false,
        );
    }
    if attachment_id.is_empty()
        || attachment_id.len() > 128
        || attachment_id.contains(['\0', '\r', '\n'])
    {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid attachmentId",
            false,
        );
    }
    let Some(token) = bearer_token(&headers) else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "device token required",
            false,
        );
    };
    let identity = match service
        .inner
        .devices
        .authenticate(device_token_hash(token).as_str(), now_utc_millis())
        .await
    {
        Ok(Some(identity)) => identity,
        _ => {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "device token is invalid",
                false,
            );
        }
    };
    let record = match service.inner.store.get(&attachment_id).await {
        Ok(Some(record)) => record,
        Ok(None) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "attachment not found",
                false,
            );
        }
        Err(_) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load attachment",
                true,
            );
        }
    };
    if record.device_id != identity.device_id {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "attachment belongs to another device",
            false,
        );
    }
    if record.source != "upload"
        || record.state != "ready"
        || record.sha256.as_deref().is_none_or(str::is_empty)
    {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment is not a staged upload",
            false,
        );
    }
    serve_blob(
        service,
        record,
        method,
        headers,
        DownloadProfile::ConnectorUpload,
    )
    .await
}

async fn connector_upload(
    State((service, _auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    if !service.inner.enabled {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachments are disabled",
            false,
        );
    }
    if !valid_attachment_id(&attachment_id, false) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid attachmentId",
            false,
        );
    }
    let Some(token) = bearer_token(&headers) else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "device token required",
            false,
        );
    };
    let identity = match service
        .inner
        .devices
        .authenticate(device_token_hash(token).as_str(), now_utc_millis())
        .await
    {
        Ok(Some(identity)) => identity,
        _ => {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "device token is invalid",
                false,
            );
        }
    };
    let record = match service.inner.store.get(&attachment_id).await {
        Ok(Some(record)) => record,
        Ok(None) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "attachment not found",
                false,
            );
        }
        Err(_) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load attachment",
                true,
            );
        }
    };
    if record.device_id != identity.device_id {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "attachment belongs to another device",
            false,
        );
    }
    if record.source == "upload" {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment is not a declared message attachment",
            false,
        );
    }
    if headers
        .get("X-DSH-Attachment-Session")
        .and_then(|value| value.to_str().ok())
        != Some(record.session_id.as_str())
    {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment session does not match",
            false,
        );
    }
    let declared_bytes = headers
        .get("X-DSH-Attachment-Bytes")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok());
    let Some(declared_bytes) = declared_bytes.filter(|bytes| *bytes >= 0) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "X-DSH-Attachment-Bytes is required",
            false,
        );
    };
    let declared_sha = headers
        .get("X-DSH-Attachment-Sha256")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let Some(declared_sha) = declared_sha else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "X-DSH-Attachment-Sha256 must be a hex digest",
            false,
        );
    };
    if declared_bytes > i64::try_from(service.inner.max_attachment_bytes).unwrap_or(i64::MAX) {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured size limit",
            false,
        );
    }
    let body = match read_upload_body(request, service.inner.max_attachment_bytes).await {
        Ok(body) => body,
        Err(BodyReadError::TooLarge) => {
            return api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "attachment exceeds the configured size limit",
                false,
            );
        }
        Err(BodyReadError::Read) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "could not read request body",
                false,
            );
        }
    };
    if declared_bytes != body.len() as i64 {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment size does not match the declared value",
            false,
        );
    }
    let sha256 = hex::encode(Sha256::digest(&body));
    if sha256 != declared_sha {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment digest does not match the body",
            false,
        );
    }
    let target = service.inner.directory.join(&sha256[..2]).join(&sha256);
    if let Err(error) = write_blob(&target, &body).await {
        tracing::warn!(%error, "could not store attachment blob");
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not store attachment bytes",
            true,
        );
    }
    let now = now_utc_millis();
    let mime = if record.mime.is_empty() {
        sniff_mime(&body).to_owned()
    } else {
        record.mime.clone()
    };
    let blob = AttachmentBlob {
        sha256: sha256.clone(),
        mime,
        bytes: body.len() as i64,
        storage_path: target.to_string_lossy().into_owned(),
        created_at: now,
    };
    if service.inner.store.put_blob(&blob).await.is_err() {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not index attachment bytes",
            true,
        );
    }
    if service
        .inner
        .store
        .complete_fetch(&record.id, &sha256, body.len() as i64, now)
        .await
        .is_err()
    {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not mark attachment ready",
            true,
        );
    }
    if let Some(admin) = service.inner.audit.get() {
        admin
            .record_audit(
                AuditEntry::new(
                    "attachment.ready",
                    format!("connector:{}", identity.device_id.as_str()),
                    "success",
                )
                .device_id(record.device_id.as_str())
                .session_id(record.session_id.as_str()),
            )
            .await;
    }
    if let Ok(data) = serde_json::to_string(&serde_json::json!({
        "attachmentId": record.id.as_str(),
        "bytes": body.len(),
        "sha256": sha256.as_str(),
    }))
    .and_then(serde_json::value::RawValue::from_string)
    {
        service.inner.events.broadcast(EventFrame {
            v: VERSION_V1,
            kind_envelope: "event".to_owned(),
            event_id: format!("evt_{}", &sha256[..16]),
            device_id: record.device_id.as_str().to_owned(),
            session_id: record.session_id.as_str().to_owned(),
            workspace_id: None,
            seq: None,
            kind: "attachment.ready".to_owned(),
            occurred_at: now.format(&Rfc3339).unwrap_or_default(),
            data,
        });
    }
    json_response(
        StatusCode::OK,
        &serde_json::json!({
            "state": "ready",
            "bytes": body.len(),
            "sha256": sha256,
        }),
    )
}

async fn serve_blob(
    service: AttachmentService,
    record: AttachmentRecord,
    method: Method,
    request_headers: HeaderMap,
    profile: DownloadProfile,
) -> Response {
    if record.state != "ready" {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment is not ready yet",
            true,
        );
    }
    let Some(sha256) = record
        .sha256
        .as_deref()
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
    else {
        return missing_blob(service, &record.id, profile).await;
    };
    let path = service.inner.directory.join(&sha256[..2]).join(sha256);
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(_) => {
            return missing_blob(service, &record.id, profile).await;
        }
    };
    let modified = match file.metadata().await {
        Ok(metadata) => metadata.modified().ok(),
        Err(_) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not read attachment",
                true,
            );
        }
    };
    let mut bytes = Vec::new();
    if let Err(error) = tokio::io::AsyncReadExt::read_to_end(&mut file, &mut bytes).await {
        tracing::warn!(%error, "could not read attachment blob");
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not read attachment",
            true,
        );
    }
    if hex::encode(Sha256::digest(&bytes)) != sha256 {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "attachment digest mismatch",
            false,
        );
    }
    if matches!(profile, DownloadProfile::Mobile) {
        service.touch_blob(sha256).await;
    }
    let mut headers = HeaderMap::new();
    let content_type = if matches!(profile, DownloadProfile::Mobile) && record.mime.is_empty() {
        if bytes.is_empty() {
            "application/octet-stream".to_owned()
        } else {
            sniff_mime(&bytes).to_owned()
        }
    } else {
        record.mime.clone()
    };
    headers.insert(
        CONTENT_TYPE,
        content_type
            .parse()
            .unwrap_or_else(|_| "application/octet-stream".parse().expect("mime")),
    );
    headers.insert("X-Content-Type-Options", "nosniff".parse().expect("header"));
    headers.insert(ETAG, format!("\"{sha256}\"").parse().expect("ETag"));
    if matches!(profile, DownloadProfile::Mobile) {
        headers.insert(
            CACHE_CONTROL,
            "private, max-age=300".parse().expect("header"),
        );
        if !matches!(
            content_type.as_str(),
            "image/png"
                | "image/jpeg"
                | "image/webp"
                | "image/gif"
                | "text/plain"
                | "text/markdown"
        ) {
            let disposition = format!("attachment; filename={:?}", record.display_name);
            if let Ok(value) = axum::http::HeaderValue::from_bytes(disposition.as_bytes()) {
                headers.insert(CONTENT_DISPOSITION, value);
            }
        }
    }
    serve_bytes(&method, &request_headers, bytes, modified, headers)
}

async fn missing_blob(
    service: AttachmentService,
    attachment_id: &str,
    profile: DownloadProfile,
) -> Response {
    if matches!(profile, DownloadProfile::Mobile) {
        service.mark_blob_expired(attachment_id).await;
        return attachment_failure("unavailable", "attachment_expired");
    }
    api_error(
        StatusCode::NOT_FOUND,
        "not_found",
        "attachment bytes are gone",
        false,
    )
}

#[derive(Clone, Copy)]
enum BodyReadError {
    TooLarge,
    Read,
}

async fn read_upload_body(request: Request, max_bytes: usize) -> Result<Vec<u8>, BodyReadError> {
    let limit = max_bytes.saturating_add(1);
    let mut stream = request.into_body().into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| BodyReadError::Read)?;
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(BodyReadError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn write_blob(target: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    if tokio::fs::try_exists(target).await? {
        return Ok(());
    }
    let directory = target.parent().expect("blob parent");
    tokio::fs::create_dir_all(directory).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700)).await?;
    }
    let temporary = directory.join(format!(".upload-{}", random_token("").unwrap_or_default()));
    let result = async {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temporary).await?;
        tokio::io::AsyncWriteExt::write_all(&mut file, bytes).await?;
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

fn attachment_name(headers: &HeaderMap) -> Result<String, Response> {
    let raw = headers
        .get("X-DSH-Attachment-Name")
        .map(|value| {
            std::str::from_utf8(value.as_bytes()).map_err(|_| {
                api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not record attachment",
                    true,
                )
            })
        })
        .transpose()?
        .unwrap_or_default()
        .trim();
    if raw.is_empty() {
        return Ok("attachment".to_owned());
    }
    let decoded = if headers
        .get("X-DSH-Attachment-Name-Encoding")
        .is_some_and(|value| value.as_bytes() == b"url")
    {
        decode_display_name(raw).map_err(|error| match error {
            DisplayNameDecodeError::InvalidEscape => api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "attachment name is not valid UTF-8 percent encoding",
                false,
            ),
            DisplayNameDecodeError::InvalidUtf8 => {
                // PostgreSQL text columns reject invalid UTF-8 bytes. Return the
                // observable error without first writing an orphaned local blob.
                api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not record attachment",
                    true,
                )
            }
        })?
    } else {
        raw.to_owned()
    };
    let name = decoded.trim();
    if name.is_empty() {
        return Ok("attachment".to_owned());
    }
    if name.len() > 256 || name.contains(['/', '\\', '\0']) || matches!(name, "." | "..") {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "attachment name must be a plain file name",
            false,
        ));
    }
    Ok(name.to_owned())
}

struct QueryIds {
    device_id: String,
    workspace_id: String,
}

impl QueryIds {
    fn parse(raw: Option<&str>) -> Self {
        let value = |key: &str| {
            url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        };
        Self {
            device_id: value("deviceId"),
            workspace_id: value("workspaceId"),
        }
    }
}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Option<dsh_connect_app::MobileActor> {
    let token = bearer_token(headers)?;
    auth.authenticate(token).await.ok()
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn random_token(prefix: &str) -> Option<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

fn attachment_pending() -> Response {
    let mut response = json_response(
        StatusCode::ACCEPTED,
        &serde_json::json!({"state": "fetching", "retryAfterMs": 800}),
    );
    response
        .headers_mut()
        .insert("Retry-After", "1".parse().expect("header"));
    response
}

pub(crate) fn attachment_failure(state: &str, error_code: &str) -> Response {
    let status = if error_code.is_empty() || error_code == "attachment_expired" {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::CONFLICT
    };
    json_response(
        status,
        &serde_json::json!({
            "state": if state.is_empty() { "failed" } else { state },
            "errorCode": error_code,
        }),
    )
}

fn non_retryable_attachment_error(code: &str) -> bool {
    matches!(
        code,
        "attachment_unavailable"
            | "attachment_changed"
            | "attachment_too_large"
            | "attachment_denied"
    )
}

fn valid_attachment_id(value: &str, allow_upload: bool) -> bool {
    let suffix = value.strip_prefix("att_").or_else(|| {
        if allow_upload {
            value.strip_prefix("atu_")
        } else {
            None
        }
    });
    suffix.is_some_and(|suffix| {
        (8..=64).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

fn nonempty_string(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_owned())
}

fn lock_admission(admission: &Mutex<bool>) -> MutexGuard<'_, bool> {
    admission.lock().unwrap_or_else(PoisonError::into_inner)
}

fn attachment_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

pub(crate) fn api_error(
    status: StatusCode,
    code: &str,
    message: &str,
    retryable: bool,
) -> Response {
    let mut response = (
        status,
        axum::Json(ApiErrorResponse::new(code, message, retryable)),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

pub(crate) fn json_response(status: StatusCode, value: &impl serde::Serialize) -> Response {
    let body = serde_json::to_vec(value).expect("JSON");
    let mut response = (status, body).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response.headers_mut().insert(
        CONTENT_TYPE,
        "application/json; charset=utf-8".parse().expect("header"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::non_retryable_attachment_error;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use async_trait::async_trait;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode, header::AUTHORIZATION},
    };
    use dsh_connect_app::{
        AdminDevice, AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentRecord,
        AttachmentStore, CommandActor, CommandTransport, CommandTransportProvider, DeviceIdentity,
        DeviceStore, DeviceStoreError, EventAuthorizer, MobileActor, MobileAuthService,
        MobileAuthStore, MobileCredential, MobileDevice, MobileLoginUser, MobilePlatform,
        MobileStoreError, MobileUser, PromptAccessError, PromptAuthorizer, RefreshRotation,
    };
    use dsh_connect_domain::{DeviceId, MobileDeviceId, Role, Scope, UserId, WorkspaceId};
    use sha2::{Digest, Sha256};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    use super::{ATTACHMENT_ROW_TTL, AttachmentService, DEFAULT_MAX_ATTACHMENT_BYTES, EventHub};

    struct MemoryAttachmentStore {
        records: Mutex<HashMap<String, AttachmentRecord>>,
        uploads: Mutex<Vec<AttachmentRecord>>,
        declarations: Mutex<Vec<AttachmentDeclaration>>,
    }

    impl MemoryAttachmentStore {
        fn new() -> Self {
            Self {
                records: Mutex::new(HashMap::new()),
                uploads: Mutex::new(Vec::new()),
                declarations: Mutex::new(Vec::new()),
            }
        }

        fn insert_declared_record(&self, record: AttachmentRecord) {
            self.records
                .lock()
                .expect("records")
                .insert(record.id.clone(), record);
        }
    }

    #[async_trait]
    impl AttachmentStore for MemoryAttachmentStore {
        async fn put_blob(&self, _: &AttachmentBlob) -> Result<(), AttachmentError> {
            Ok(())
        }
        async fn touch_blob(&self, _: &str, _: OffsetDateTime) -> Result<(), AttachmentError> {
            Ok(())
        }
        async fn create_upload(
            &self,
            record: &AttachmentRecord,
            _: OffsetDateTime,
        ) -> Result<(), AttachmentError> {
            self.records
                .lock()
                .expect("records")
                .insert(record.id.clone(), record.clone());
            self.uploads.lock().expect("uploads").push(record.clone());
            Ok(())
        }
        async fn get(
            &self,
            attachment_id: &str,
        ) -> Result<Option<AttachmentRecord>, AttachmentError> {
            Ok(self
                .records
                .lock()
                .expect("records")
                .get(attachment_id)
                .cloned())
        }
        async fn learn_declarations(
            &self,
            declarations: &[AttachmentDeclaration],
            _: OffsetDateTime,
        ) -> Result<(), AttachmentError> {
            self.declarations
                .lock()
                .expect("declarations")
                .extend_from_slice(declarations);
            Ok(())
        }
        async fn begin_fetch(&self, _: &str, _: OffsetDateTime) -> Result<bool, AttachmentError> {
            Ok(false)
        }
        async fn complete_fetch(
            &self,
            _: &str,
            _: &str,
            _: i64,
            _: OffsetDateTime,
        ) -> Result<(), AttachmentError> {
            Ok(())
        }
        async fn fail_fetch(
            &self,
            _: &str,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<(), AttachmentError> {
            Ok(())
        }
        async fn fail_fetch_if_fetching(
            &self,
            _: &str,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<(), AttachmentError> {
            Ok(())
        }
        async fn recover_fetches(&self, _: OffsetDateTime) -> Result<(), AttachmentError> {
            Ok(())
        }
    }

    struct AllowAll;

    #[async_trait]
    impl PromptAuthorizer for AllowAll {
        async fn allow_prompt(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(true)
        }
    }

    #[async_trait]
    impl EventAuthorizer for AllowAll {
        async fn allow_read(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(true)
        }
        async fn effective_scopes(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Vec<Scope>, PromptAccessError> {
            Ok(Vec::new())
        }
        async fn allow_approve(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(false)
        }
    }

    struct FakeDeviceStore {
        device_id: DeviceId,
    }

    #[async_trait]
    impl DeviceStore for FakeDeviceStore {
        async fn authenticate(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(Some(DeviceIdentity {
                device_id: self.device_id.clone(),
            }))
        }
        async fn revalidate(
            &self,
            _: &DeviceId,
            _: &str,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(None)
        }
        async fn mark_offline(
            &self,
            _: &DeviceId,
            _: OffsetDateTime,
        ) -> Result<(), DeviceStoreError> {
            Ok(())
        }
        async fn revoke(&self, _: &DeviceId, _: OffsetDateTime) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn revoke_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: OffsetDateTime,
        ) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
            Ok(Vec::new())
        }
        async fn rename(
            &self,
            _: &DeviceId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }
        async fn rename_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }
        async fn delete(&self, _: &DeviceId) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn workspace_names(
            &self,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Option<(String, String)>, DeviceStoreError> {
            Ok(None)
        }
    }

    struct NoTransports;

    impl CommandTransportProvider for NoTransports {
        fn transport_for(&self, _: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
            None
        }
    }

    struct FakeMobileAuthStore {
        actor: MobileActor,
    }

    #[async_trait]
    impl MobileAuthStore for FakeMobileAuthStore {
        async fn user_for_login(
            &self,
            _: &str,
        ) -> Result<Option<MobileLoginUser>, MobileStoreError> {
            Ok(None)
        }
        async fn register_device(
            &self,
            _: &MobileDevice,
            _: &MobileCredential,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            Ok(None)
        }
        async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(Vec::new())
        }
        async fn list_devices_for_user(
            &self,
            _: &UserId,
        ) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(Vec::new())
        }
        async fn authenticate_access(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            Ok(Some(self.actor.clone()))
        }
        async fn rotate_refresh(
            &self,
            _: &str,
            _: &MobileCredential,
            _: Duration,
            _: OffsetDateTime,
        ) -> Result<Option<RefreshRotation>, MobileStoreError> {
            Ok(None)
        }
        async fn revoke_device(
            &self,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }
        async fn revoke_device_for_user(
            &self,
            _: &UserId,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }
    }

    fn mobile_auth() -> MobileAuthService {
        let now = OffsetDateTime::now_utc();
        let user_id = UserId::new("user_test").expect("user id");
        let actor = MobileActor {
            device: MobileDevice {
                id: MobileDeviceId::new("mob_test").expect("mobile device id"),
                user_id: user_id.clone(),
                device_name: "phone".to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "1.0.0".to_owned(),
                status: "active".to_owned(),
                created_at: now,
                updated_at: now,
                last_seen_at: None,
                revoked_at: None,
            },
            user: MobileUser {
                id: user_id,
                email: "user@example.test".to_owned(),
                display_name: "User".to_owned(),
                role: Role::Member,
            },
        };
        MobileAuthService::new(Arc::new(FakeMobileAuthStore { actor }))
    }

    struct Harness {
        service: AttachmentService,
        store: Arc<MemoryAttachmentStore>,
        directory: std::path::PathBuf,
    }

    impl Harness {
        fn new(
            service_builder: impl FnOnce(
                Arc<MemoryAttachmentStore>,
                std::path::PathBuf,
            ) -> AttachmentService,
        ) -> Self {
            let directory = std::env::temp_dir().join(format!(
                "dsh-adapter-attachment-test-{}-{}",
                std::process::id(),
                OffsetDateTime::now_utc().unix_timestamp_nanos()
            ));
            let store = Arc::new(MemoryAttachmentStore::new());
            let service = service_builder(store.clone(), directory.clone());
            Self {
                service,
                store,
                directory,
            }
        }

        fn router(&self) -> Router {
            self.service.router(mobile_auth())
        }

        async fn cleanup(self) {
            self.service.shutdown().await;
            let _ = tokio::fs::remove_dir_all(&self.directory).await;
        }
    }

    async fn send(router: Router, request: Request<Body>) -> (StatusCode, serde_json::Value) {
        let response = router.oneshot(request).await.expect("router response");
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024)
            .await
            .expect("response body");
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, json)
    }

    fn mobile_upload_request(content_length: usize, body: Vec<u8>) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri("/v1/mobile/sessions/ses_test/attachments?deviceId=dev_test&workspaceId=ws_test")
            .header(AUTHORIZATION, "Bearer mobile-token")
            .header(
                axum::http::header::CONTENT_LENGTH,
                content_length.to_string(),
            )
            .header("X-DSH-Attachment-Name", "note.txt")
            .body(Body::from(body))
            .expect("upload request")
    }

    #[test]
    fn default_attachment_limits_match_go_and_row_ttl_is_thirty_days() {
        let harness = Harness::new(|store, directory| {
            AttachmentService::new(
                store,
                Arc::new(AllowAll),
                Arc::new(AllowAll),
                Arc::new(FakeDeviceStore {
                    device_id: DeviceId::new("dev_test").expect("device id"),
                }),
                Arc::new(NoTransports),
                EventHub::new(),
                directory,
                "readwrite",
            )
        });
        assert_eq!(
            harness.service.max_attachment_bytes(),
            DEFAULT_MAX_ATTACHMENT_BYTES
        );
        assert_eq!(harness.service.max_attachment_bytes(), 20 * 1024 * 1024);
        assert_eq!(
            harness.service.attachment_ttl(),
            Duration::from_secs(7 * 24 * 60 * 60)
        );
        assert_eq!(ATTACHMENT_ROW_TTL, Duration::from_secs(30 * 24 * 60 * 60));
    }

    #[tokio::test]
    async fn configured_max_bytes_and_upload_ttl_bound_mobile_upload() {
        let max_bytes = 64_usize;
        let ttl = Duration::from_secs(120);
        let harness = Harness::new(|store, directory| {
            AttachmentService::new_with_limits(
                store,
                Arc::new(AllowAll),
                Arc::new(AllowAll),
                Arc::new(FakeDeviceStore {
                    device_id: DeviceId::new("dev_test").expect("device id"),
                }),
                Arc::new(NoTransports),
                EventHub::new(),
                directory,
                "readwrite",
                max_bytes,
                ttl,
            )
        });
        assert_eq!(harness.service.max_attachment_bytes(), max_bytes);
        assert_eq!(harness.service.attachment_ttl(), ttl);

        // Exact limit succeeds and persists the configured upload TTL, not the 7d default.
        let before = OffsetDateTime::now_utc();
        let (status, body) = send(
            harness.router(),
            mobile_upload_request(max_bytes, vec![b'a'; max_bytes]),
        )
        .await;
        let after = OffsetDateTime::now_utc();
        assert_eq!(status, StatusCode::CREATED, "body: {body}");
        {
            let uploads = harness.store.uploads.lock().expect("uploads");
            assert_eq!(uploads.len(), 1);
            assert_eq!(uploads[0].bytes, max_bytes as i64);
            assert_eq!(uploads[0].source, "upload");
            assert!(uploads[0].expires_at >= before + time::Duration::seconds(120));
            assert!(uploads[0].expires_at <= after + time::Duration::seconds(120));
        }

        // Content-Length above configured max is rejected with 413 before storing.
        let (status, body) = send(
            harness.router(),
            mobile_upload_request(max_bytes + 1, vec![b'a'; max_bytes + 1]),
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "body: {body}");
        assert_eq!(body["error"]["code"], "payload_too_large");

        // Actual streamed body larger than max+1 (despite smaller Content-Length) is rejected.
        let (status, body) = send(
            harness.router(),
            mobile_upload_request(max_bytes, vec![b'a'; max_bytes + 2]),
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "body: {body}");
        assert_eq!(body["error"]["code"], "payload_too_large");
        assert_eq!(harness.store.uploads.lock().expect("uploads").len(), 1);

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn default_attachment_service_still_accepts_default_20mib_boundary() {
        let harness = Harness::new(|store, directory| {
            AttachmentService::new(
                store,
                Arc::new(AllowAll),
                Arc::new(AllowAll),
                Arc::new(FakeDeviceStore {
                    device_id: DeviceId::new("dev_test").expect("device id"),
                }),
                Arc::new(NoTransports),
                EventHub::new(),
                directory,
                "readwrite",
            )
        });
        // Small body succeeds with default constructor and gets ~7d upload TTL.
        let before = OffsetDateTime::now_utc();
        let (status, body) =
            send(harness.router(), mobile_upload_request(4, b"test".to_vec())).await;
        let after = OffsetDateTime::now_utc();
        assert_eq!(status, StatusCode::CREATED, "body: {body}");
        {
            let uploads = harness.store.uploads.lock().expect("uploads");
            let default_ttl = time::Duration::seconds(7 * 24 * 60 * 60);
            assert!(uploads[0].expires_at >= before + default_ttl);
            assert!(uploads[0].expires_at <= after + default_ttl);
        }

        // Declared Content-Length above default 20 MiB is rejected with 413.
        let (status, _) = send(
            harness.router(),
            mobile_upload_request(20 * 1024 * 1024 + 1, Vec::new()),
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn configured_max_bytes_bounds_connector_upload_and_keeps_row_ttl_at_30_days() {
        let max_bytes = 64_usize;
        let ttl = Duration::from_secs(90);
        let device_id = DeviceId::new("dev_test").expect("device id");
        let session_id = dsh_connect_domain::SessionId::new("ses_test").expect("session id");
        let workspace_id = WorkspaceId::new("ws_test").expect("workspace id");
        let harness = Harness::new(|store, directory| {
            AttachmentService::new_with_limits(
                store,
                Arc::new(AllowAll),
                Arc::new(AllowAll),
                Arc::new(FakeDeviceStore {
                    device_id: device_id.clone(),
                }),
                Arc::new(NoTransports),
                EventHub::new(),
                directory,
                "readwrite",
                max_bytes,
                ttl,
            )
        });

        // Declared transcript rows keep the fixed 30-day TTL regardless of upload TTL config.
        let mut message: dsh_connect_protocol::MobileMessage =
            serde_json::from_value(serde_json::json!({
                "id": "m1",
                "seq": 1,
                "attachments": [{"attachmentId": "att_12345678", "bytes": 10, "state": "known"}],
            }))
            .expect("mobile message");
        harness
            .service
            .learn_transcript(
                &device_id,
                &workspace_id,
                &session_id,
                std::slice::from_mut(&mut message),
            )
            .await;
        {
            let declarations = harness.store.declarations.lock().expect("declarations");
            assert_eq!(declarations.len(), 1);
            let now = OffsetDateTime::now_utc();
            let row_ttl = time::Duration::seconds(30 * 24 * 60 * 60);
            assert!(declarations[0].expires_at <= now + row_ttl);
            assert!(declarations[0].expires_at > now + row_ttl - time::Duration::minutes(1));
        }

        // Connector upload for a declared record enforces configured max bytes.
        let record = AttachmentRecord {
            id: "att_12345678".to_owned(),
            device_id: device_id.clone(),
            mobile_device_id: None,
            session_id: session_id.clone(),
            workspace_id: workspace_id.clone(),
            source: "message".to_owned(),
            kind: "file".to_owned(),
            display_name: "note.txt".to_owned(),
            mime: "text/plain".to_owned(),
            bytes: 65,
            sha256: None,
            description: None,
            state: "known".to_owned(),
            error_code: None,
            expires_at: OffsetDateTime::now_utc() + time::Duration::hours(1),
        };
        harness.store.insert_declared_record(record);

        let connector_request = |declared: i64, body: Vec<u8>| {
            let digest = hex::encode(Sha256::digest(&body));
            Request::builder()
                .method("POST")
                .uri("/v1/connector/attachments/att_12345678")
                .header(AUTHORIZATION, "Bearer device-token")
                .header("X-DSH-Attachment-Session", "ses_test")
                .header("X-DSH-Attachment-Bytes", declared.to_string())
                .header("X-DSH-Attachment-Sha256", digest)
                .body(Body::from(body))
                .expect("connector upload request")
        };

        let (status, body) = send(harness.router(), connector_request(65, vec![b'x'; 65])).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "body: {body}");

        let (status, body) = send(harness.router(), connector_request(64, vec![b'x'; 66])).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "body: {body}");

        let exact = vec![b'x'; max_bytes];
        let (status, body) = send(
            harness.router(),
            connector_request(max_bytes as i64, exact.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["state"], "ready");

        harness.cleanup().await;
    }

    #[test]
    fn unknown_attachment_verdicts_can_be_retried_after_connector_recovery() {
        assert!(!non_retryable_attachment_error("attachment_unknown"));
        assert!(non_retryable_attachment_error("attachment_unavailable"));
        assert!(non_retryable_attachment_error("attachment_changed"));
        assert!(non_retryable_attachment_error("attachment_denied"));
    }
}
