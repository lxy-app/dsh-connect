use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State, rejection::BytesRejection},
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{get, put},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AdminStore, AuditEntry, CommandActor, CommandEnvelope, CommandTransportProvider, MobileActor,
    MobileAuthService, PromptAuthorizer, PromptRevocationGate, StoredCommandError, SubmissionFence,
    SubmissionPermit, mobile_wire_request_id, restore_mobile_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, RequestId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, ApiErrorResponse, MobileMessageFeedback, MobileMessageFeedbackDeleteRequest,
    MobileMessageFeedbackDeleteResponse, MobileMessageFeedbackListResponse,
    MobileMessageFeedbackPutRequest, SessionFeedbackDeleteParams, SessionFeedbackListParams,
    SessionFeedbackPutParams, VERSION_V1, is_mobile_feedback_category,
};
use serde::Serialize;
use serde_json::value::RawValue;
use time::OffsetDateTime;

use crate::connector::ConnectorHub;

/// Feedback bodies never carry audio; match Go's default `MaxPayloadBytes` (64 KiB).
pub const MOBILE_FEEDBACK_BODY_LIMIT: usize = 64 * 1024;
pub const MOBILE_FEEDBACK_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const PUT_INVALID_MESSAGE: &str = "valid requestId, sessionId, messageId, deviceId, workspaceId, rating and ifVersion are required";

struct Inner {
    transports: Arc<dyn CommandTransportProvider>,
    authorizer: Arc<dyn PromptAuthorizer>,
    gate: PromptRevocationGate,
}

/// Non-durable Mobile message feedback relay backed by `ConnectorHub` and Host CAS.
///
/// Feedback lives only in the Host Session Log. This service never touches the
/// durable idempotency store; retries reuse the actor-scoped wire `requestId` so
/// Connector's in-memory dedup and Host CAS protect creation/replacement/deletion.
#[derive(Clone)]
pub struct MobileFeedbackService {
    inner: Arc<Inner>,
    command_timeout: Duration,
    audit_store: Option<Arc<dyn AdminStore>>,
}

impl MobileFeedbackService {
    pub fn new(
        hub: ConnectorHub,
        authorizer: Arc<dyn PromptAuthorizer>,
        gate: PromptRevocationGate,
    ) -> Self {
        Self::with_transport_provider(Arc::new(hub), authorizer, gate)
    }

    pub fn with_transport_provider(
        transports: Arc<dyn CommandTransportProvider>,
        authorizer: Arc<dyn PromptAuthorizer>,
        gate: PromptRevocationGate,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                transports,
                authorizer,
                gate,
            }),
            command_timeout: MOBILE_FEEDBACK_COMMAND_TIMEOUT,
            audit_store: None,
        }
    }

    pub fn with_command_timeout(mut self, timeout: Duration) -> Self {
        self.command_timeout = timeout;
        self
    }

    /// Optional Go-style session mutation audit (`mobile.session.feedback.put/delete`).
    /// Only action/session/result and the original client `requestId` are recorded,
    /// never `note` or other feedback content.
    pub fn with_audit_store(mut self, store: Arc<dyn AdminStore>) -> Self {
        self.audit_store = Some(store);
        self
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        mobile_feedback_service_router(self.clone(), auth)
    }

    pub async fn list(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Result<MobileMessageFeedbackListResponse, StoredCommandError> {
        self.inner.authorize(actor, device_id, workspace_id).await?;
        let request_id = random_request_id()?;
        let params = encode_params(&SessionFeedbackListParams {
            session_id: session_id.as_str().to_owned(),
            workspace_id: workspace_id.as_str().to_owned(),
        })?;
        let raw = self
            .inner
            .execute(
                actor,
                device_id,
                workspace_id,
                CommandMethod::SessionFeedbackList,
                &request_id,
                params,
                self.command_timeout,
            )
            .await
            .map_err(normalize_mobile_feedback_error)?;
        let response: MobileMessageFeedbackListResponse = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned an invalid message feedback list"))?;
        if response
            .items
            .iter()
            .any(|item| !valid_mobile_message_feedback(item, None))
        {
            return Err(internal_error(
                "desktop returned an invalid message feedback item",
            ));
        }
        Ok(response)
    }

    pub async fn put(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        request_id: &RequestId,
        params: &SessionFeedbackPutParams,
    ) -> Result<MobileMessageFeedback, StoredCommandError> {
        let workspace_id = WorkspaceId::new(&params.workspace_id)
            .map_err(|_| stored_error("invalid_request", "workspaceId is invalid", false))?;
        self.inner
            .authorize(actor, device_id, &workspace_id)
            .await?;
        let outcome = self
            .put_authorized(actor, device_id, &workspace_id, request_id, params)
            .await;
        self.audit(
            "mobile.session.feedback.put",
            actor,
            device_id,
            &params.session_id,
            request_id,
            outcome.as_ref().err(),
        )
        .await;
        outcome
    }

    async fn put_authorized(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        request_id: &RequestId,
        params: &SessionFeedbackPutParams,
    ) -> Result<MobileMessageFeedback, StoredCommandError> {
        let encoded = encode_params(params)?;
        let raw = self
            .inner
            .execute(
                actor,
                device_id,
                workspace_id,
                CommandMethod::SessionFeedbackPut,
                request_id,
                encoded,
                self.command_timeout,
            )
            .await
            .map_err(normalize_mobile_feedback_error)?;
        let item: MobileMessageFeedback = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned an invalid message feedback response"))?;
        if !valid_mobile_message_feedback(&item, Some(&params.message_id))
            || item.rating != params.rating
            || !optional_matches(&item.note, &params.note)
            || !optional_matches(&item.category, &params.category)
        {
            return Err(internal_error(
                "desktop returned an inconsistent message feedback item",
            ));
        }
        Ok(item)
    }

    pub async fn delete(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        request_id: &RequestId,
        params: &SessionFeedbackDeleteParams,
    ) -> Result<MobileMessageFeedbackDeleteResponse, StoredCommandError> {
        let workspace_id = WorkspaceId::new(&params.workspace_id)
            .map_err(|_| stored_error("invalid_request", "workspaceId is invalid", false))?;
        self.inner
            .authorize(actor, device_id, &workspace_id)
            .await?;
        let outcome = self
            .delete_authorized(actor, device_id, &workspace_id, request_id, params)
            .await;
        self.audit(
            "mobile.session.feedback.delete",
            actor,
            device_id,
            &params.session_id,
            request_id,
            outcome.as_ref().err(),
        )
        .await;
        outcome
    }

    async fn delete_authorized(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        request_id: &RequestId,
        params: &SessionFeedbackDeleteParams,
    ) -> Result<MobileMessageFeedbackDeleteResponse, StoredCommandError> {
        let encoded = encode_params(params)?;
        let raw = self
            .inner
            .execute(
                actor,
                device_id,
                workspace_id,
                CommandMethod::SessionFeedbackDelete,
                request_id,
                encoded,
                self.command_timeout,
            )
            .await
            .map_err(normalize_mobile_feedback_error)?;
        let response: MobileMessageFeedbackDeleteResponse = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned an invalid message feedback response"))?;
        if !response.absent {
            return Err(internal_error(
                "desktop did not confirm message feedback deletion",
            ));
        }
        Ok(response)
    }

    async fn audit(
        &self,
        action: &str,
        actor: &MobileActor,
        device_id: &DeviceId,
        session_id: &str,
        request_id: &RequestId,
        error: Option<&StoredCommandError>,
    ) {
        let Some(store) = &self.audit_store else {
            return;
        };
        let entry = AuditEntry {
            id: None,
            occurred_at: OffsetDateTime::now_utc(),
            actor: format!("user:{}", actor.user.id.as_str()),
            action: action.to_owned(),
            request_id: Some(request_id.as_str().to_owned()),
            device_id: Some(device_id.as_str().to_owned()),
            session_id: Some(session_id.to_owned()),
            result: if error.is_some() { "error" } else { "success" }.to_owned(),
            error_code: error.map(|error| error.code.clone()),
            source_ip: None,
            details: None,
        };
        let _ = store.append_audit(&entry).await;
    }
}

/// One-call router constructor for mainline assembly.
pub fn mobile_feedback_router(
    hub: ConnectorHub,
    authorizer: Arc<dyn PromptAuthorizer>,
    gate: PromptRevocationGate,
    auth: MobileAuthService,
) -> Router {
    MobileFeedbackService::new(hub, authorizer, gate).router(auth)
}

fn mobile_feedback_service_router(
    service: MobileFeedbackService,
    auth: MobileAuthService,
) -> Router {
    Router::new()
        .route(
            "/v1/mobile/sessions/{sessionId}/feedback",
            get(list_feedback),
        )
        .route(
            "/v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback",
            put(put_feedback).delete(delete_feedback),
        )
        .layer(DefaultBodyLimit::max(MOBILE_FEEDBACK_BODY_LIMIT))
        .with_state((service, auth))
}

impl Inner {
    async fn authorize(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<(), StoredCommandError> {
        match self
            .authorizer
            .allow_prompt(
                &CommandActor::Mobile(actor.user.id.clone()),
                device_id,
                workspace_id,
            )
            .await
        {
            Ok(true) => Ok(()),
            Ok(false) => Err(stored_error(
                "forbidden",
                "the user access policy does not include this desktop, workspace, and action",
                false,
            )),
            Err(_) => Err(stored_error(
                "internal_error",
                "could not resolve user desktop access",
                true,
            )),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        method: CommandMethod,
        request_id: &RequestId,
        params: Vec<u8>,
        timeout: Duration,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let transport = self
            .transports
            .transport_for(device_id)
            .ok_or_else(offline_error)?;
        let fence = Arc::new(FeedbackSubmissionFence {
            gate: self.gate.clone(),
            authorizer: self.authorizer.clone(),
            actor: CommandActor::Mobile(actor.user.id.clone()),
            device_id: device_id.clone(),
            workspace_id: workspace_id.clone(),
        });
        let raw = transport
            .execute(CommandEnvelope {
                wire_request_id: mobile_wire_request_id(Some(&actor.user.id), request_id),
                method,
                device_id: device_id.clone(),
                params,
                timeout,
                submission_fence: Some(fence),
            })
            .await
            .map_err(|failure| failure.error)?;
        Ok(restore_mobile_request_id(
            raw,
            Some(&actor.user.id),
            request_id,
        ))
    }
}

struct FeedbackSubmissionFence {
    gate: PromptRevocationGate,
    authorizer: Arc<dyn PromptAuthorizer>,
    actor: CommandActor,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
}

#[async_trait]
impl SubmissionFence for FeedbackSubmissionFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.gate.lock_submission().await;
        let allowed = self
            .authorizer
            .allow_prompt(&self.actor, &self.device_id, &self.workspace_id)
            .await
            .map_err(|_| {
                stored_error(
                    "internal_error",
                    "could not recheck mobile command authorization",
                    true,
                )
            })?;
        if !allowed {
            return Err(stored_error(
                "forbidden",
                "mobile permission changed before command submission",
                false,
            ));
        }
        Ok(Box::new(FeedbackSubmissionPermit { _guard: guard }))
    }
}

struct FeedbackSubmissionPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for FeedbackSubmissionPermit {}

async fn list_feedback(
    State((service, auth)): State<(MobileFeedbackService, MobileAuthService)>,
    Path(session_id): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
        DeviceId::new(query_value(raw.as_deref(), "deviceId")),
        WorkspaceId::new(query_value(raw.as_deref(), "workspaceId")),
    ) else {
        return invalid_request("sessionId, deviceId and workspaceId are required");
    };
    match service
        .list(&actor, &device_id, &workspace_id, &session_id)
        .await
    {
        Ok(list) => json_response(StatusCode::OK, &list),
        Err(error) => command_error_response(error),
    }
}

async fn put_feedback(
    State((service, auth)): State<(MobileFeedbackService, MobileAuthService)>,
    Path((session_id, message_id)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let body = match decode_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let request: MobileMessageFeedbackPutRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let device_id_query = query_value(raw.as_deref(), "deviceId");
    let workspace_id_query = query_value(raw.as_deref(), "workspaceId");
    let (Ok(request_id), Ok(device_id)) = (
        RequestId::new(request.request_id.as_str()),
        DeviceId::new(device_id_query.as_str()),
    ) else {
        return invalid_request(PUT_INVALID_MESSAGE);
    };
    let Ok(params) = put_params(&session_id, &workspace_id_query, &message_id, &request) else {
        return invalid_request(PUT_INVALID_MESSAGE);
    };
    match service.put(&actor, &device_id, &request_id, &params).await {
        Ok(item) => json_response(StatusCode::OK, &item),
        Err(error) => command_error_response(error),
    }
}

async fn delete_feedback(
    State((service, auth)): State<(MobileFeedbackService, MobileAuthService)>,
    Path((session_id, message_id)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let body = match decode_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let request: MobileMessageFeedbackDeleteRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let (Ok(request_id), Ok(session_id_typed), Ok(device_id), Ok(workspace_id)) = (
        RequestId::new(request.request_id.as_str()),
        SessionId::new(session_id.as_str()),
        DeviceId::new(query_value(raw.as_deref(), "deviceId")),
        WorkspaceId::new(query_value(raw.as_deref(), "workspaceId")),
    ) else {
        return invalid_request(
            "requestId, sessionId, messageId, deviceId and workspaceId are required",
        );
    };
    if !valid_id(&message_id) {
        return invalid_request(
            "requestId, sessionId, messageId, deviceId and workspaceId are required",
        );
    }
    let if_version = match mobile_feedback_version(request.if_version, false) {
        Ok(Some(version)) => version,
        Ok(None) => return invalid_request("ifVersion must be an opaque version string"),
        Err(message) => return invalid_request(&message),
    };
    let params = SessionFeedbackDeleteParams {
        session_id: session_id_typed.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
        message_id,
        if_version,
    };
    match service
        .delete(&actor, &device_id, &request_id, &params)
        .await
    {
        Ok(response) => json_response(StatusCode::OK, &response),
        Err(error) => command_error_response(error),
    }
}

fn put_params(
    session_id: &str,
    workspace_id: &str,
    message_id: &str,
    request: &MobileMessageFeedbackPutRequest,
) -> Result<SessionFeedbackPutParams, ()> {
    if !valid_id(request.request_id.as_str())
        || !valid_id(session_id)
        || !valid_id(workspace_id)
        || !valid_id(message_id)
        || !matches!(request.rating.as_str(), "positive" | "negative")
    {
        return Err(());
    }
    let category = optional_string(request.category.clone(), "category").map_err(|_| ())?;
    if category
        .as_deref()
        .is_some_and(|category| !is_mobile_feedback_category(category))
    {
        return Err(());
    }
    let note = optional_string(request.note.clone(), "note").map_err(|_| ())?;
    if note.as_deref().is_some_and(|note| note.trim().is_empty()) {
        return Err(());
    }
    let if_version = mobile_feedback_version(request.if_version.clone(), true).map_err(|_| ())?;
    Ok(SessionFeedbackPutParams {
        session_id: session_id.to_owned(),
        workspace_id: workspace_id.to_owned(),
        message_id: message_id.to_owned(),
        rating: request.rating.clone(),
        category,
        note,
        if_version,
    })
}

fn optional_string(raw: Option<Box<RawValue>>, field: &str) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.get().trim() == "null" {
        return Err(format!("{field} must be a string"));
    }
    serde_json::from_str::<String>(raw.get())
        .map(Some)
        .map_err(|_| format!("{field} must be a string"))
}

fn mobile_feedback_version(
    raw: Option<Box<RawValue>>,
    nullable: bool,
) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Err("ifVersion is required".to_owned());
    };
    if nullable && raw.get().trim() == "null" {
        return Ok(None);
    }
    if let Ok(value) = serde_json::from_str::<String>(raw.get())
        && !value.is_empty()
        && value.len() <= 512
        && !value.contains('\0')
    {
        return Ok(Some(value));
    }
    let suffix = if nullable { " or null" } else { "" };
    Err(format!(
        "ifVersion must be an opaque version string{suffix}"
    ))
}

fn valid_mobile_message_feedback(
    item: &MobileMessageFeedback,
    expected_message_id: Option<&str>,
) -> bool {
    valid_id(&item.message_id)
        && expected_message_id.is_none_or(|expected| item.message_id == expected)
        && matches!(item.rating.as_str(), "positive" | "negative")
        && !item.version.is_empty()
        && item.version.len() <= 512
        && item.created_at >= 0
        && item.updated_at >= item.created_at
        && (item.note.is_empty() || !item.note.trim().is_empty())
        && (item.category.is_empty() || is_mobile_feedback_category(&item.category))
}

fn optional_matches(actual: &str, expected: &Option<String>) -> bool {
    match expected {
        None => actual.is_empty(),
        Some(expected) => actual == expected,
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

fn normalize_mobile_feedback_error(error: StoredCommandError) -> StoredCommandError {
    match error.code.as_str() {
        "method_not_found" => stored_error(
            "method_not_supported",
            "Connector does not support message feedback",
            false,
        ),
        "method_not_supported" => error,
        "permission_denied" | "workspace_forbidden" | "workspace_mismatch" => stored_error(
            "forbidden",
            "message feedback access is not authorized for this Session",
            false,
        ),
        "version-conflict" => stored_error("conflict", "message feedback version conflict", false),
        "session-not-found" | "target-not-found" => stored_error(
            "not_found",
            "message feedback Session or target was not found",
            false,
        ),
        "note-blank" => stored_error("invalid_request", "feedback note must not be blank", false),
        "note-too-large" => stored_error(
            "payload_too_large",
            "feedback note exceeds the Host size limit",
            false,
        ),
        _ => error,
    }
}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Result<MobileActor, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
        ));
    };
    auth.authenticate(token).await.map_err(|_| {
        error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token is invalid or expired",
            false,
        )
    })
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

fn query_value(raw: Option<&str>, key: &str) -> String {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
        .unwrap_or_default()
}

fn decode_body(body: Result<Bytes, BytesRejection>) -> Result<Bytes, Response> {
    match body {
        Ok(bytes) if bytes.len() <= MOBILE_FEEDBACK_BODY_LIMIT => Ok(bytes),
        Ok(_) | Err(_) => Err(error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "request payload exceeds limit",
            false,
        )),
    }
}

fn random_request_id() -> Result<RequestId, StoredCommandError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| stored_error("internal_error", "could not generate requestId", true))?;
    RequestId::new(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes)))
        .map_err(|_| stored_error("internal_error", "could not generate requestId", true))
}

fn encode_params(value: &impl Serialize) -> Result<Vec<u8>, StoredCommandError> {
    serde_json::to_vec(value).map_err(|_| {
        stored_error(
            "invalid_request",
            "command params are not JSON serializable",
            false,
        )
    })
}

fn offline_error() -> StoredCommandError {
    let mut error = stored_error("device_offline", "desktop Connector is offline", true);
    error.details = Some(br#"{"submitted":false}"#.to_vec());
    error
}

fn stored_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

fn internal_error(message: &str) -> StoredCommandError {
    stored_error("internal_error", message, false)
}

fn invalid_request(message: &str) -> Response {
    error_response(StatusCode::BAD_REQUEST, "invalid_request", message, false)
}

fn command_error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" | "pairing_code_invalid" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" | "expert_dependency_unsupported" | "unsupported_content" => {
            StatusCode::BAD_REQUEST
        }
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "not_found" => StatusCode::NOT_FOUND,
        "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "conflict"
        | "idempotency_conflict"
        | "request_in_flight"
        | "pairing_code_used"
        | "pairing_code_expired"
        | "pairing_challenge_expired"
        | "pairing_already_completed"
        | "model_unavailable"
        | "session_migration_required"
        | "expert_version_conflict"
        | "expert_changed"
        | "expert_unavailable" => StatusCode::CONFLICT,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" | "persistence_unavailable" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    raw_response(
        status,
        serde_json::to_vec(&ApiErrorResponse {
            v: VERSION_V1,
            error: ApiError {
                code: error.code,
                message: error.message,
                retryable: error.retryable,
                details: error.details.and_then(|details| {
                    String::from_utf8(details)
                        .ok()
                        .and_then(|details| RawValue::from_string(details).ok())
                }),
            },
        })
        .unwrap_or_default(),
    )
}

fn error_response(status: StatusCode, code: &str, message: &str, retryable: bool) -> Response {
    json_response(status, &ApiErrorResponse::new(code, message, retryable))
}

fn json_response(status: StatusCode, value: &impl Serialize) -> Response {
    let encoded = serde_json::to_string(value)
        .map(|json| {
            let mut json = json
                .replace('&', "\\u0026")
                .replace('<', "\\u003c")
                .replace('>', "\\u003e")
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029");
            json.push('\n');
            json.into_bytes()
        })
        .unwrap_or_default();
    raw_response(status, encoded)
}

fn raw_response(status: StatusCode, body: Vec<u8>) -> Response {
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
