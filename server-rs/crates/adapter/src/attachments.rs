use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentPart, AttachmentRecord,
    AttachmentStore, CommandActor, CommandEnvelope, CommandTransportProvider, DeviceStore,
    EventAuthorizer, MobileAuthService, PromptAuthorizer, StoredCommandError, device_token_hash,
};
use dsh_connect_domain::{CommandMethod, DeviceId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiErrorResponse, EventFrame, MobileAttachment, MobileAttachmentUploadResult, MobileMessage,
    MobilePromptAttachment, VERSION_V1,
};
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::event_hub::EventHub;

const MAX_ATTACHMENT_BYTES: usize = 20 << 20;
const MAX_ATTACHMENT_FETCHES: usize = 64;
const ATTACHMENT_FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const ATTACHMENT_ROW_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);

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
    fetch_permits: Arc<Semaphore>,
    tasks: TaskTracker,
    cancellation: CancellationToken,
    admission: Mutex<bool>,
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
                fetch_permits: Arc::new(Semaphore::new(MAX_ATTACHMENT_FETCHES)),
                tasks: TaskTracker::new(),
                cancellation: CancellationToken::new(),
                admission: Mutex::new(true),
            }),
        }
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
            .layer(DefaultBodyLimit::max(MAX_ATTACHMENT_BYTES + 1))
            .with_state((self.clone(), auth))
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
    ) -> Result<AttachmentRecord, Response> {
        if !self.inner.enabled {
            return Err(api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "attachments are disabled",
                false,
            ));
        }
        let Some(actor) = authenticate(auth, headers).await else {
            return Err(api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "mobile access token is invalid or expired",
                false,
            ));
        };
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
        let actor = CommandActor::Mobile(actor.user.id);
        if !matches!(
            self.inner
                .reads
                .allow_read(&actor, &record.device_id, &record.workspace_id)
                .await,
            Ok(true)
        ) {
            return Err(api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "attachment read is not authorized",
                false,
            ));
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
        Ok(record)
    }

    /// Shared `known → fetching → ready` transition. `Ok(record)` only when ready;
    /// otherwise returns the pending or failure response without exposing blob bytes.
    pub(crate) async fn ensure_mobile_attachment_ready(
        &self,
        record: AttachmentRecord,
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
        if record.bytes > MAX_ATTACHMENT_BYTES as i64 {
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
            if !self.spawn_fetch(record, permit) {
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

    fn spawn_fetch(&self, record: AttachmentRecord, permit: OwnedSemaphorePermit) -> bool {
        let accepting = lock_admission(&self.inner.admission);
        if !*accepting {
            return false;
        }
        self.inner
            .tasks
            .spawn(self.inner.clone().run_fetch(record, permit));
        true
    }
}

impl Inner {
    async fn run_fetch(self: Arc<Self>, record: AttachmentRecord, _permit: OwnedSemaphorePermit) {
        let Some(request_id) = random_token("req_") else {
            self.store
                .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                .await
                .ok();
            return;
        };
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
                    wire_request_id: request_id,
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
            }
            None => {
                self.store
                    .fail_fetch_if_fetching(&record.id, "attachment_failed", now_utc_millis())
                    .await
                    .ok();
            }
        }
    }
}

async fn upload(
    State((service, auth)): State<(AttachmentService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
    body: Bytes,
) -> Response {
    if !service.inner.writable {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment upload is disabled",
            false,
        );
    }
    let actor = match authenticate(&auth, &headers).await {
        Some(actor) => actor,
        None => {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "mobile access token is invalid or expired",
                false,
            );
        }
    };
    let query = QueryIds::parse(raw.as_deref());
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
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
    if !matches!(
        service
            .inner
            .prompts
            .allow_prompt(&actor_command, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "attachment upload is not authorized",
            false,
        );
    }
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
    if declared == 0 || declared > MAX_ATTACHMENT_BYTES {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured size limit",
            false,
        );
    }
    if declared != body.len() {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment size does not match Content-Length",
            false,
        );
    }
    let name = match attachment_name(&headers) {
        Ok(name) => name,
        Err(response) => return response,
    };
    let mime = detect_mime(&body, &name);
    let kind = if mime.starts_with("image/") {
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
        expires_at: now + Duration::from_secs(7 * 24 * 60 * 60),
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

async fn download(
    State((service, auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let record = match service
        .authorize_mobile_attachment(&auth, &headers, &attachment_id)
        .await
    {
        Ok(record) => record,
        Err(response) => return response,
    };
    match service
        .ensure_mobile_attachment_ready(record, attachment_pending)
        .await
    {
        Ok(record) => serve_blob(service, record).await,
        Err(response) => response,
    }
}

async fn connector_download(
    State((service, _auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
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
    if record.source != "upload" {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment is not a staged upload",
            false,
        );
    }
    serve_blob(service, record).await
}

async fn connector_upload(
    State((service, _auth)): State<(AttachmentService, MobileAuthService)>,
    Path(attachment_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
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
    if declared_bytes > MAX_ATTACHMENT_BYTES as i64 {
        return api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "attachment exceeds the configured size limit",
            false,
        );
    }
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
        detect_mime(&body, &record.display_name)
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

async fn serve_blob(service: AttachmentService, record: AttachmentRecord) -> Response {
    if record.state != "ready" {
        return api_error(
            StatusCode::CONFLICT,
            "conflict",
            "attachment is not ready yet",
            true,
        );
    }
    let Some(sha256) = record.sha256 else {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "attachment bytes are gone",
            false,
        );
    };
    let path = service.inner.directory.join(&sha256[..2]).join(&sha256);
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "attachment bytes are gone",
                false,
            );
        }
    };
    if hex::encode(Sha256::digest(&bytes)) != sha256 {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "attachment digest mismatch",
            false,
        );
    }
    let mut response = bytes.into_response();
    response.headers_mut().insert(
        CONTENT_TYPE,
        record
            .mime
            .parse()
            .unwrap_or_else(|_| "application/octet-stream".parse().expect("mime")),
    );
    response
        .headers_mut()
        .insert("X-Content-Type-Options", "nosniff".parse().expect("header"));
    response
        .headers_mut()
        .insert(ETAG, format!("\"{sha256}\"").parse().expect("ETag"));
    response.headers_mut().insert(
        CACHE_CONTROL,
        "private, max-age=0, must-revalidate"
            .parse()
            .expect("header"),
    );
    response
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
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim();
    if raw.is_empty() {
        return Ok("attachment".to_owned());
    }
    let decoded = if headers
        .get("X-DSH-Attachment-Name-Encoding")
        .and_then(|value| value.to_str().ok())
        == Some("url")
    {
        percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .map_err(|_| {
                api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "attachment name is not valid UTF-8 percent encoding",
                    false,
                )
            })?
            .into_owned()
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

fn detect_mime(bytes: &[u8], name: &str) -> String {
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"%PDF-") {
        "application/pdf"
    } else if std::str::from_utf8(bytes).is_ok() {
        "text/plain"
    } else {
        "application/octet-stream"
    };
    if mime == "application/octet-stream" {
        match name
            .rsplit('.')
            .next()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("md") => "text/markdown".to_owned(),
            Some("json") => "application/json".to_owned(),
            Some("pdf") => "application/pdf".to_owned(),
            _ => mime.to_owned(),
        }
    } else {
        mime.to_owned()
    }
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
        "attachment_unknown"
            | "attachment_unavailable"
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
