use std::{collections::HashSet, sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, RawQuery, State, rejection::BytesRejection},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::Response,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AdminService, AuditEntry, CancelAuthorizer, CommandActor, CommandEnvelope, CommandTransport,
    DeviceStore, EventAuthorizer, MobileActor, MobileAuthService, PromptRevocationGate,
    StoredCommandError, SubmissionFence, SubmissionPermit, mobile_wire_request_id,
    restore_mobile_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, RequestId, Scope, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiErrorResponse, MobileCancelRequest, MobileSessionPresetResponse,
    MobileWorkspaceListResponse, MobileWorkspaceSummary, MobileWorkspaceView,
    SessionPresetGetParams, to_go_json,
};
use serde::Serialize;
use serde_json::{json, value::RawValue};

use crate::connector::ConnectorHub;
use crate::source_ip::ClientIp;

const BODY_LIMIT: usize = 64 * 1024;
const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_COMMAND_TIMEOUT_MS: i64 = 120_000;

#[derive(Clone)]
pub struct MobileSessionControlsService {
    hub: ConnectorHub,
    catalog: Arc<dyn DeviceStore>,
    authorizer: Arc<dyn EventAuthorizer>,
    cancel_authorizer: Arc<dyn CancelAuthorizer>,
    gate: PromptRevocationGate,
    command_timeout: Duration,
    audit: Option<AdminService>,
}

impl MobileSessionControlsService {
    pub fn new(
        hub: ConnectorHub,
        catalog: Arc<dyn DeviceStore>,
        authorizer: Arc<dyn EventAuthorizer>,
        cancel_authorizer: Arc<dyn CancelAuthorizer>,
    ) -> Self {
        Self {
            hub,
            catalog,
            authorizer,
            cancel_authorizer,
            gate: PromptRevocationGate::new(),
            command_timeout: DEFAULT_COMMAND_TIMEOUT,
            audit: None,
        }
    }

    pub fn with_audit(mut self, admin: AdminService) -> Self {
        self.audit = Some(admin);
        self
    }

    /// Uses the shared revocation gate (`PromptService::revocation_gate()`), so scope,
    /// policy and device revocations serialize against cancel socket submission.
    pub fn with_revocation_gate(mut self, gate: PromptRevocationGate) -> Self {
        self.gate = gate;
        self
    }

    pub fn with_command_timeout(mut self, command_timeout: Duration) -> Self {
        self.command_timeout = if command_timeout.is_zero() || command_timeout > MAX_COMMAND_TIMEOUT
        {
            DEFAULT_COMMAND_TIMEOUT
        } else {
            command_timeout
        };
        self
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/workspaces", get(list_workspaces))
            .route(
                "/v1/mobile/sessions/{sessionId}/cancel",
                post(cancel_session),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/preset",
                get(get_session_preset),
            )
            .layer(DefaultBodyLimit::max(BODY_LIMIT))
            .with_state(MobileSessionControlsState {
                service: self.clone(),
                auth,
            })
    }

    pub async fn list_workspaces(
        &self,
        actor: &MobileActor,
    ) -> Result<MobileWorkspaceListResponse, StoredCommandError> {
        let command_actor = CommandActor::Mobile(actor.user.id.clone());
        let devices = self
            .catalog
            .list()
            .await
            .map_err(|_| internal_error("could not resolve user desktop access"))?;
        let mut workspaces = Vec::new();
        for device in devices.into_iter().filter(|device| {
            device.status != "revoked" && device.status != "waiting_desktop_authorization"
        }) {
            let mut seen = HashSet::new();
            let mut device_workspaces = Vec::new();
            for workspace in &device.workspaces {
                if !seen.insert(workspace.id.as_str().to_owned()) {
                    continue;
                }
                let scopes = self
                    .authorizer
                    .effective_scopes(&command_actor, &device.device_id, &workspace.id)
                    .await
                    .map_err(|_| internal_error("could not resolve user desktop access"))?;
                if scopes.is_empty() {
                    continue;
                }
                let name = if workspace.name.is_empty() {
                    workspace.id.as_str().to_owned()
                } else {
                    workspace.name.clone()
                };
                device_workspaces.push((
                    name,
                    workspace.id.as_str().to_owned(),
                    canonical_scope_names(&scopes),
                ));
            }
            let online = self.hub.get(&device.device_id).is_some();
            for (name, workspace_id, scopes) in device_workspaces {
                workspaces.push(MobileWorkspaceView {
                    device_id: device.device_id.as_str().to_owned(),
                    device_name: device.device_name.clone(),
                    workspace: MobileWorkspaceSummary {
                        id: workspace_id,
                        name,
                        scopes: Vec::new(),
                    },
                    scopes,
                    online,
                });
            }
        }
        workspaces.sort_by(|left, right| {
            left.device_id
                .cmp(&right.device_id)
                .then_with(|| left.workspace.name.cmp(&right.workspace.name))
                .then_with(|| left.workspace.id.cmp(&right.workspace.id))
        });
        Ok(MobileWorkspaceListResponse { workspaces })
    }

    async fn cancel(
        &self,
        actor: &MobileActor,
        request_id: &RequestId,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        timeout: Duration,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let command_actor = CommandActor::Mobile(actor.user.id.clone());
        match self
            .cancel_authorizer
            .allow_cancel(&command_actor, device_id, workspace_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => return Err(forbidden_error()),
            Err(_) => {
                return Err(internal_error("could not resolve user desktop access"));
            }
        }
        let params = to_go_json(&json!({"sessionId": session_id.as_str()}))
            .map(String::into_bytes)
            .map_err(|_| controls_encode_error("could not encode session.cancel params"))?;
        let transport = self.hub.get(device_id).ok_or_else(device_offline_error)?;
        let fence = Arc::new(CancelSubmissionFence {
            gate: self.gate.clone(),
            authorizer: self.cancel_authorizer.clone(),
            actor: command_actor,
            device_id: device_id.clone(),
            workspace_id: workspace_id.clone(),
        });
        let raw = transport
            .execute(CommandEnvelope {
                wire_request_id: mobile_wire_request_id(Some(&actor.user.id), request_id),
                method: CommandMethod::SessionCancel,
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

    async fn preset(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let command_actor = CommandActor::Mobile(actor.user.id.clone());
        match self
            .authorizer
            .allow_read(&command_actor, device_id, workspace_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => return Err(forbidden_error()),
            Err(_) => {
                return Err(internal_error("could not resolve user desktop access"));
            }
        }
        let params = SessionPresetGetParams {
            session_id: session_id.as_str().to_owned(),
            workspace_id: workspace_id.as_str().to_owned(),
        };
        let params = serde_json::to_value(params)
            .map_err(|_| controls_encode_error("could not encode session.preset.get"))?;
        let params = to_go_json(&params)
            .map(String::into_bytes)
            .map_err(|_| controls_encode_error("could not encode session.preset.get"))?;
        let request_id = random_request_id()?;
        let transport = self.hub.get(device_id).ok_or_else(device_offline_error)?;
        let result = transport
            .execute(CommandEnvelope {
                wire_request_id: mobile_wire_request_id(Some(&actor.user.id), &request_id),
                method: CommandMethod::SessionPresetGet,
                device_id: device_id.clone(),
                params,
                timeout: self.command_timeout,
                submission_fence: None,
            })
            .await
            .map_err(|failure| failure.error)?;
        match self
            .authorizer
            .allow_read(&command_actor, device_id, workspace_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                return Err(StoredCommandError {
                    code: "forbidden".to_owned(),
                    message: "mobile read permission changed before response".to_owned(),
                    retryable: false,
                    details: None,
                });
            }
            Err(_) => {
                return Err(internal_error(
                    "could not recheck mobile read authorization",
                ));
            }
        }
        let preset: MobileSessionPresetResponse =
            serde_json::from_slice(&result).map_err(|_| StoredCommandError {
                code: "internal_error".to_owned(),
                message: "desktop returned an invalid session preset".to_owned(),
                retryable: false,
                details: None,
            })?;
        if !preset.is_valid_for(session_id.as_str(), workspace_id.as_str()) {
            return Err(StoredCommandError {
                code: "internal_error".to_owned(),
                message: "desktop returned an inconsistent session preset".to_owned(),
                retryable: false,
                details: None,
            });
        }
        serde_json::to_vec(&preset)
            .map_err(|_| controls_encode_error("could not encode session preset response"))
    }
}

pub fn mobile_session_controls_router(
    auth: MobileAuthService,
    hub: ConnectorHub,
    catalog: Arc<dyn DeviceStore>,
    authorizer: Arc<dyn EventAuthorizer>,
    cancel_authorizer: Arc<dyn CancelAuthorizer>,
) -> Router {
    MobileSessionControlsService::new(hub, catalog, authorizer, cancel_authorizer).router(auth)
}

#[derive(Clone)]
struct MobileSessionControlsState {
    service: MobileSessionControlsService,
    auth: MobileAuthService,
}

async fn list_workspaces(
    State(state): State<MobileSessionControlsState>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&state.auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    match state.service.list_workspaces(&actor).await {
        Ok(response) => json_response(StatusCode::OK, &response),
        Err(error) => command_error_response(error),
    }
}

async fn cancel_session(
    State(state): State<MobileSessionControlsState>,
    Path(session_id): Path<String>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let actor = match authenticate(&state.auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let body = match body {
        Ok(body) => body,
        Err(_) => {
            return api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "request payload exceeds limit",
                false,
                None,
            );
        }
    };
    let request: MobileCancelRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let (Ok(request_id), Ok(device_id), Ok(workspace_id), Ok(session_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
        SessionId::new(session_id),
    ) else {
        return invalid_request("requestId, deviceId, workspaceId and sessionId are required");
    };
    let timeout_ms = request.timeout_ms.unwrap_or(15_000);
    if !(0..=MAX_COMMAND_TIMEOUT_MS).contains(&timeout_ms) {
        return invalid_request("timeoutMs must be between 1 and 120000");
    }
    let Ok(timeout_ms) = u64::try_from(timeout_ms) else {
        return invalid_request("timeoutMs must be between 1 and 120000");
    };
    let timeout = if timeout_ms == 0 {
        DEFAULT_COMMAND_TIMEOUT
    } else {
        Duration::from_millis(timeout_ms)
    };
    let outcome = state
        .service
        .cancel(
            &actor,
            &request_id,
            &device_id,
            &workspace_id,
            &session_id,
            timeout,
        )
        .await;
    if let Some(admin) = &state.service.audit {
        let invalid_json = matches!(&outcome, Ok(raw) if raw.is_empty() || serde_json::from_slice::<&RawValue>(raw).is_err());
        let error_code = match &outcome {
            Ok(_) if invalid_json => Some("internal_error".to_owned()),
            Ok(_) => None,
            Err(error) => Some(error.code.clone()),
        };
        let mut entry = AuditEntry::new(
            "mobile.session.cancel",
            format!("user:{}", actor.user.id.as_str()),
            if error_code.is_some() {
                "error"
            } else {
                "success"
            },
        )
        .request_id(request_id.as_str())
        .device_id(device_id.as_str())
        .session_id(session_id.as_str())
        .source_ip(client_ip.map(|ip| ip.to_string()).unwrap_or_default());
        if let Some(code) = error_code {
            entry = entry.error_code(code);
        }
        admin.record_audit(entry).await;
    }
    match outcome {
        Ok(raw) => {
            if raw.is_empty() || serde_json::from_slice::<&RawValue>(&raw).is_err() {
                return command_error_response(StoredCommandError {
                    code: "internal_error".to_owned(),
                    message: "Connector returned an invalid JSON result".to_owned(),
                    retryable: false,
                    details: None,
                });
            }
            raw_response(StatusCode::OK, raw)
        }
        Err(error) => command_error_response(error),
    }
}

async fn get_session_preset(
    State(state): State<MobileSessionControlsState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let actor = match authenticate(&state.auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
        DeviceId::new(query_value(raw.as_deref(), "deviceId").unwrap_or_default()),
        WorkspaceId::new(query_value(raw.as_deref(), "workspaceId").unwrap_or_default()),
    ) else {
        return invalid_request("sessionId, deviceId and workspaceId are required");
    };
    match state
        .service
        .preset(&actor, &device_id, &workspace_id, &session_id)
        .await
    {
        Ok(raw) => raw_response(StatusCode::OK, raw),
        Err(error) => command_error_response(error),
    }
}

struct CancelSubmissionFence {
    gate: PromptRevocationGate,
    authorizer: Arc<dyn CancelAuthorizer>,
    actor: CommandActor,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
}

#[async_trait::async_trait]
impl SubmissionFence for CancelSubmissionFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.gate.lock_submission().await;
        let allowed = self
            .authorizer
            .allow_cancel(&self.actor, &self.device_id, &self.workspace_id)
            .await
            .map_err(|_| StoredCommandError {
                code: "internal_error".to_owned(),
                message: "could not recheck cancel authorization before submission".to_owned(),
                retryable: true,
                details: None,
            })?;
        if !allowed {
            return Err(StoredCommandError {
                code: "forbidden".to_owned(),
                message: "cancel permission changed before command submission".to_owned(),
                retryable: false,
                details: None,
            });
        }
        Ok(Box::new(CancelSubmissionPermit { _guard: guard }))
    }
}

struct CancelSubmissionPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for CancelSubmissionPermit {}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Result<MobileActor, Response> {
    let token = bearer_token(headers).ok_or_else(|| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
            None,
        )
    })?;
    auth.authenticate(token).await.map_err(|_| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token is invalid or expired",
            false,
            None,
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

fn query_value(raw: Option<&str>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn canonical_scope_names(scopes: &[Scope]) -> Vec<String> {
    [
        Scope::Read,
        Scope::Prompt,
        Scope::Approve,
        Scope::Cancel,
        Scope::Speech,
    ]
    .into_iter()
    .filter(|scope| scopes.contains(scope))
    .map(|scope| scope.as_str().to_owned())
    .collect()
}

fn random_request_id() -> Result<RequestId, StoredCommandError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| internal_error("could not generate requestId"))?;
    RequestId::new(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes)))
        .map_err(|_| internal_error("could not generate requestId"))
}

fn internal_error(message: &str) -> StoredCommandError {
    StoredCommandError {
        code: "internal_error".to_owned(),
        message: message.to_owned(),
        retryable: true,
        details: None,
    }
}

fn forbidden_error() -> StoredCommandError {
    StoredCommandError {
        code: "forbidden".to_owned(),
        message: "the user access policy does not include this desktop, workspace, and action"
            .to_owned(),
        retryable: false,
        details: None,
    }
}

fn device_offline_error() -> StoredCommandError {
    StoredCommandError {
        code: "device_offline".to_owned(),
        message: "desktop Connector is offline".to_owned(),
        retryable: true,
        details: Some(br#"{"submitted":false}"#.to_vec()),
    }
}

fn controls_encode_error(message: &str) -> StoredCommandError {
    StoredCommandError {
        code: "internal_error".to_owned(),
        message: message.to_owned(),
        retryable: false,
        details: None,
    }
}

fn invalid_request(message: &str) -> Response {
    api_error(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        message,
        false,
        None,
    )
}

fn command_error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" | "unsupported_content" | "expert_dependency_unsupported" => {
            StatusCode::BAD_REQUEST
        }
        "not_found" => StatusCode::NOT_FOUND,
        "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "conflict"
        | "idempotency_conflict"
        | "request_in_flight"
        | "model_unavailable"
        | "session_migration_required"
        | "expert_version_conflict"
        | "expert_changed"
        | "expert_unavailable" => StatusCode::CONFLICT,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    let details = error.details.as_ref().and_then(|details| {
        String::from_utf8(details.clone())
            .ok()
            .and_then(|details| RawValue::from_string(details).ok())
    });
    api_error(
        status,
        &error.code,
        &error.message,
        error.retryable,
        details,
    )
}

fn api_error(
    status: StatusCode,
    code: &str,
    message: &str,
    retryable: bool,
    details: Option<Box<RawValue>>,
) -> Response {
    let mut body = ApiErrorResponse::new(code, message, retryable);
    if let Some(details) = details {
        body = body.with_details(details);
    }
    json_response(status, &body)
}

fn json_response<T: Serialize>(status: StatusCode, value: &T) -> Response {
    match serde_json::to_vec(value) {
        Ok(bytes) => raw_response(status, bytes),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not encode response",
            true,
            None,
        ),
    }
}

fn raw_response(status: StatusCode, bytes: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
