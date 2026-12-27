use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AdminService, AuditEntry, CommandActor, CommandAuthorization, CommandEnvelope, CommandIdentity,
    CommandRequest, CommandServiceError, CommandTransport, DeviceStore, DurableCommandService,
    IdempotencyKey, PromptRevocationGate, StoredCommandError, request_hash,
};
use dsh_connect_domain::{
    CommandMethod, DeviceId, DurableMethod, RequestId, SessionId, WorkspaceId,
};
use dsh_connect_protocol::{
    ApiError, ApiErrorResponse, SessionCancelRequest, SessionCreateRequest, SessionPromptRequest,
};
use secrecy::{ExposeSecret, SecretString};
use serde::Serialize;
use serde_json::{Value, value::RawValue};

use crate::source_ip::ClientIp;
use crate::{bootstrap_auth::BootstrapAuthorization, connector::ConnectorHub};

#[derive(Clone)]
struct BootstrapSessionState {
    hub: ConnectorHub,
    commands: DurableCommandService,
    catalog: Arc<dyn DeviceStore>,
    gate: PromptRevocationGate,
    token: SecretString,
    audit: Option<AdminService>,
}

impl BootstrapSessionState {
    fn authorization(
        &self,
        device_id: DeviceId,
        workspace_id: Option<WorkspaceId>,
        scope: &'static str,
    ) -> BootstrapAuthorization {
        BootstrapAuthorization::new(
            self.catalog.clone(),
            device_id,
            workspace_id,
            scope,
            self.gate.clone(),
        )
    }
}

pub fn bootstrap_rest_router(
    hub: ConnectorHub,
    commands: DurableCommandService,
    catalog: Arc<dyn DeviceStore>,
    gate: PromptRevocationGate,
    token: SecretString,
) -> Router {
    bootstrap_rest_router_inner(hub, commands, catalog, gate, token, None)
}

pub fn bootstrap_rest_router_with_audit(
    hub: ConnectorHub,
    commands: DurableCommandService,
    catalog: Arc<dyn DeviceStore>,
    gate: PromptRevocationGate,
    token: SecretString,
    admin: AdminService,
) -> Router {
    bootstrap_rest_router_inner(hub, commands, catalog, gate, token, Some(admin))
}

fn bootstrap_rest_router_inner(
    hub: ConnectorHub,
    commands: DurableCommandService,
    catalog: Arc<dyn DeviceStore>,
    gate: PromptRevocationGate,
    token: SecretString,
    audit: Option<AdminService>,
) -> Router {
    Router::new()
        .route("/v1/sessions", get(list_sessions).post(create_session))
        .route("/v1/sessions/{sessionId}/page", get(page_session))
        .route("/v1/sessions/{sessionId}/prompt", post(prompt_session))
        .route("/v1/sessions/{sessionId}/cancel", post(cancel_session))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(BootstrapSessionState {
            hub,
            commands,
            catalog,
            gate,
            token,
            audit,
        })
}

async fn list_sessions(
    State(state): State<BootstrapSessionState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    if let Err(response) = authenticate(&state, &headers) {
        return response;
    }
    let query = BootstrapQuery::parse(raw.as_deref());
    let Ok(device_id) = DeviceId::new(query.device_id.clone()) else {
        return invalid_request("valid deviceId and workspaceId required");
    };
    let workspace_id = if query.workspace_id.is_empty() {
        None
    } else {
        match WorkspaceId::new(&query.workspace_id) {
            Ok(workspace_id) => Some(workspace_id),
            Err(_) => return invalid_request("valid deviceId and workspaceId required"),
        }
    };
    let timeout = match query.timeout() {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let mut fields = BTreeMap::new();
    if !query.workspace_id.is_empty() {
        fields.insert("workspaceId", Value::String(query.workspace_id));
    }
    let params = match encode_values(fields) {
        Ok(params) => params,
        Err(error) => return command_error_response(error),
    };
    let authorization = state.authorization(device_id.clone(), workspace_id, "read");
    execute_read(
        state,
        device_id,
        CommandMethod::SessionList,
        params,
        timeout,
        None,
        None,
        authorization,
        client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
    )
    .await
}

async fn create_session(
    State(state): State<BootstrapSessionState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(response) = authenticate(&state, &headers) {
        return response;
    }
    let request: SessionCreateRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let (Ok(request_id), Ok(device_id), Ok(workspace_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
    ) else {
        return invalid_request("requestId, deviceId, and workspaceId are required");
    };
    let timeout = match body_timeout(request.timeout_ms) {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let params = match encode_values(BTreeMap::from([(
        "workspaceId",
        Value::String(workspace_id.as_str().to_owned()),
    )])) {
        Ok(params) => params,
        Err(error) => return command_error_response(error),
    };
    execute_durable(
        state,
        DurableMethod::SessionCreate,
        request_id,
        device_id,
        params,
        timeout,
        Some(workspace_id),
        None,
        client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
    )
    .await
}

async fn page_session(
    State(state): State<BootstrapSessionState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    if let Err(response) = authenticate(&state, &headers) {
        return response;
    }
    let query = BootstrapQuery::parse(raw.as_deref());
    let (Ok(device_id), Ok(session_id)) = (
        DeviceId::new(query.device_id.clone()),
        SessionId::new(session_id),
    ) else {
        return invalid_request("valid deviceId, sessionId, and cursor required");
    };
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 4096)
    {
        return invalid_request("valid deviceId, sessionId, and cursor required");
    }
    let limit = match query.limit(50, 200) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let timeout = match query.timeout() {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let mut fields = BTreeMap::from([
        ("limit", Value::from(limit)),
        ("sessionId", Value::String(session_id.as_str().to_owned())),
    ]);
    if let Some(cursor) = query.cursor.filter(|cursor| !cursor.is_empty()) {
        fields.insert("cursor", Value::String(cursor));
    }
    let params = match encode_values(fields) {
        Ok(params) => params,
        Err(error) => return command_error_response(error),
    };
    let authorization = state.authorization(device_id.clone(), None, "read");
    execute_read(
        state,
        device_id,
        CommandMethod::SessionPage,
        params,
        timeout,
        None,
        Some(session_id.as_str().to_owned()),
        authorization,
        client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
    )
    .await
}

async fn prompt_session(
    State(state): State<BootstrapSessionState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    body: Bytes,
) -> Response {
    if let Err(response) = authenticate(&state, &headers) {
        return response;
    }
    let request: SessionPromptRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let (Ok(request_id), Ok(device_id), Ok(session_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        SessionId::new(session_id),
    ) else {
        return invalid_request("requestId, deviceId, sessionId, mode, and content are required");
    };
    if !matches!(request.mode.as_str(), "queue" | "steer")
        || request.content.is_empty()
        || request.client_time_zone.len() > 128
    {
        return invalid_request("requestId, deviceId, sessionId, mode, and content are required");
    }
    if request
        .content
        .iter()
        .any(|part| part.kind != "text" || part.text.is_empty())
    {
        return invalid_request("only non-empty text content parts are supported");
    }
    let timeout = match body_timeout(request.timeout_ms) {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let content = match RawValue::from_string(
        serde_json::to_string(&request.content).expect("content parts serialize"),
    ) {
        Ok(content) => content,
        Err(_) => {
            return command_error_response(internal_error("could not encode request"));
        }
    };
    let mode = match json_raw(request.mode.clone()) {
        Ok(mode) => mode,
        Err(error) => return command_error_response(error),
    };
    let session_id_for_audit = session_id.as_str().to_owned();
    let session_id = match json_raw(session_id.as_str().to_owned()) {
        Ok(session_id) => session_id,
        Err(error) => return command_error_response(error),
    };
    let client_time_zone = if request.client_time_zone.is_empty() {
        None
    } else {
        Some(match json_raw(request.client_time_zone) {
            Ok(value) => value,
            Err(error) => return command_error_response(error),
        })
    };
    let mut fields = BTreeMap::from([
        ("content", content),
        ("mode", mode),
        ("sessionId", session_id),
    ]);
    if let Some(client_time_zone) = client_time_zone {
        fields.insert("clientTimeZone", client_time_zone);
    }
    let params = match encode_raw_fields(fields) {
        Ok(params) => params,
        Err(error) => return command_error_response(error),
    };
    execute_durable(
        state,
        DurableMethod::SessionPrompt,
        request_id,
        device_id,
        params,
        timeout,
        None,
        Some(session_id_for_audit),
        client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
    )
    .await
}

async fn cancel_session(
    State(state): State<BootstrapSessionState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    body: Bytes,
) -> Response {
    if let Err(response) = authenticate(&state, &headers) {
        return response;
    }
    let request: SessionCancelRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_request("invalid JSON request body"),
    };
    let (Ok(request_id), Ok(device_id), Ok(session_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        SessionId::new(session_id),
    ) else {
        return invalid_request("requestId, deviceId, and sessionId are required");
    };
    let timeout = match body_timeout(request.timeout_ms) {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let params = match encode_values(BTreeMap::from([(
        "sessionId",
        Value::String(session_id.as_str().to_owned()),
    )])) {
        Ok(params) => params,
        Err(error) => return command_error_response(error),
    };
    let authorization = state.authorization(device_id.clone(), None, "cancel");
    execute_read(
        state,
        device_id,
        CommandMethod::SessionCancel,
        params,
        timeout,
        Some(request_id),
        Some(session_id.as_str().to_owned()),
        authorization,
        client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_read(
    state: BootstrapSessionState,
    device_id: DeviceId,
    method: CommandMethod,
    params: Vec<u8>,
    timeout: Duration,
    request_id: Option<RequestId>,
    session_id: Option<String>,
    authorization: BootstrapAuthorization,
    source_ip: String,
) -> Response {
    let request_id = match request_id {
        Some(request_id) => request_id,
        None => match random_request_id() {
            Ok(request_id) => request_id,
            Err(error) => return command_error_response(error),
        },
    };
    let audit_action = method.as_str();
    let audit_device_id = device_id.as_str().to_owned();
    let audit_request_id = request_id.as_str().to_owned();
    if let Err(error) = authorization.authorize().await {
        record_bootstrap_audit(
            &state.audit,
            audit_action,
            &audit_request_id,
            &audit_device_id,
            session_id.as_deref(),
            &source_ip,
            Some(&error.code),
        )
        .await;
        return command_error_response(error);
    }
    let Some(transport) = state.hub.get(&device_id) else {
        let error = StoredCommandError {
            code: "device_offline".to_owned(),
            message: "desktop Connector is offline".to_owned(),
            retryable: true,
            details: Some(br#"{"submitted":false}"#.to_vec()),
        };
        record_bootstrap_audit(
            &state.audit,
            audit_action,
            &audit_request_id,
            &audit_device_id,
            session_id.as_deref(),
            &source_ip,
            Some(&error.code),
        )
        .await;
        return command_error_response(error);
    };
    match transport
        .execute(CommandEnvelope {
            wire_request_id: request_id.as_str().to_owned(),
            method,
            device_id: device_id.clone(),
            params,
            timeout,
            submission_fence: None,
        })
        .await
    {
        Ok(result) => {
            record_bootstrap_audit(
                &state.audit,
                audit_action,
                &audit_request_id,
                &audit_device_id,
                session_id.as_deref(),
                &source_ip,
                None,
            )
            .await;
            raw_response(result)
        }
        Err(failure) => {
            record_bootstrap_audit(
                &state.audit,
                audit_action,
                &audit_request_id,
                &audit_device_id,
                session_id.as_deref(),
                &source_ip,
                Some(&failure.error.code),
            )
            .await;
            command_error_response(failure.error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_durable(
    state: BootstrapSessionState,
    method: DurableMethod,
    request_id: RequestId,
    device_id: DeviceId,
    params: Vec<u8>,
    timeout: Duration,
    workspace_id: Option<WorkspaceId>,
    session_id: Option<String>,
    source_ip: String,
) -> Response {
    let identity = CommandIdentity {
        method,
        device_id: device_id.clone(),
        request_hash: request_hash(method, &device_id, &params),
    };
    let authorization = Arc::new(state.authorization(device_id.clone(), workspace_id, "prompt"));
    let audit_request_id = request_id.as_str().to_owned();
    let audit_device_id = device_id.as_str().to_owned();
    let result = state
        .commands
        .execute(CommandRequest {
            key: IdempotencyKey {
                actor: CommandActor::Bootstrap,
                request_id,
            },
            identity,
            params,
            timeout,
            authorization: Some(authorization.clone()),
            submission_fence: Some(authorization),
        })
        .await;
    let error_code = match &result {
        Ok(inner) => match inner.as_ref() {
            Ok(_) => None,
            Err(error) => Some(error.code.clone()),
        },
        Err(CommandServiceError::Overloaded) => Some("rate_limited".to_owned()),
        Err(CommandServiceError::ShuttingDown) => Some("device_offline".to_owned()),
    };
    record_bootstrap_audit(
        &state.audit,
        method.as_str(),
        &audit_request_id,
        &audit_device_id,
        session_id.as_deref(),
        &source_ip,
        error_code.as_deref(),
    )
    .await;
    match result {
        Ok(result) => match result.as_ref() {
            Ok(result) => raw_response(result.clone()),
            Err(error) => command_error_response(error.clone()),
        },
        Err(CommandServiceError::Overloaded) => command_error_response(StoredCommandError {
            code: "rate_limited".to_owned(),
            message: "too many commands are in flight".to_owned(),
            retryable: true,
            details: None,
        }),
        Err(CommandServiceError::ShuttingDown) => command_error_response(StoredCommandError {
            code: "device_offline".to_owned(),
            message: "server is shutting down".to_owned(),
            retryable: true,
            details: None,
        }),
    }
}

#[allow(clippy::too_many_arguments)]
async fn record_bootstrap_audit(
    admin: &Option<AdminService>,
    action: &str,
    request_id: &str,
    device_id: &str,
    session_id: Option<&str>,
    source_ip: &str,
    error_code: Option<&str>,
) {
    let Some(admin) = admin else {
        return;
    };
    let mut entry = AuditEntry::new(
        action,
        "bootstrap",
        if error_code.is_some() {
            "error"
        } else {
            "success"
        },
    )
    .request_id(request_id)
    .device_id(device_id)
    .source_ip(source_ip);
    if let Some(session_id) = session_id {
        entry = entry.session_id(session_id);
    }
    if let Some(code) = error_code {
        entry = entry.error_code(code);
    }
    admin.record_audit(entry).await;
}

#[derive(Default)]
struct BootstrapQuery {
    device_id: String,
    workspace_id: String,
    cursor: Option<String>,
    limit: Option<String>,
    timeout_ms: Option<String>,
}

impl BootstrapQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            cursor: query_value(raw, "cursor"),
            limit: query_value(raw, "limit"),
            timeout_ms: query_value(raw, "timeoutMs"),
        }
    }

    fn timeout(&self) -> Result<Duration, Response> {
        parse_timeout(self.timeout_ms.as_deref())
    }

    fn limit(&self, default: u32, maximum: u32) -> Result<u32, Response> {
        let Some(raw) = self.limit.as_deref().filter(|raw| !raw.is_empty()) else {
            return Ok(default);
        };
        raw.parse::<u32>()
            .ok()
            .filter(|limit| (1..=maximum).contains(limit))
            .ok_or_else(|| invalid_request(&format!("limit must be between 1 and {maximum}")))
    }
}

fn query_value(raw: Option<&str>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn parse_timeout(raw: Option<&str>) -> Result<Duration, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(Duration::from_secs(15));
    };
    raw.parse::<u64>()
        .ok()
        .filter(|timeout| (1..=120_000).contains(timeout))
        .map(Duration::from_millis)
        .ok_or_else(|| invalid_request("timeoutMs must be between 1 and 120000"))
}

fn body_timeout(timeout_ms: Option<u64>) -> Result<Duration, Response> {
    match timeout_ms.unwrap_or(15_000) {
        0 => Ok(Duration::from_secs(15)),
        value if value <= 120_000 => Ok(Duration::from_millis(value)),
        _ => Err(invalid_request("timeoutMs must be between 1 and 120000")),
    }
}

fn encode_values(fields: BTreeMap<&str, Value>) -> Result<Vec<u8>, StoredCommandError> {
    let fields = fields
        .into_iter()
        .map(|(key, value)| json_raw(value).map(|value| (key, value)))
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    encode_raw_fields(fields)
}

fn json_raw(value: impl Serialize) -> Result<Box<RawValue>, StoredCommandError> {
    let value =
        serde_json::to_string(&value).map_err(|_| internal_error("could not encode request"))?;
    RawValue::from_string(value).map_err(|_| internal_error("could not encode request"))
}

fn encode_raw_fields(fields: BTreeMap<&str, Box<RawValue>>) -> Result<Vec<u8>, StoredCommandError> {
    serde_json::to_string(&fields)
        .map(|json| {
            json.replace('&', "\\u0026")
                .replace('<', "\\u003c")
                .replace('>', "\\u003e")
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029")
                .into_bytes()
        })
        .map_err(|_| internal_error("could not encode request"))
}

fn authenticate(state: &BootstrapSessionState, headers: &HeaderMap) -> Result<(), Response> {
    if bearer_token(headers) == Some(state.token.expose_secret()) {
        Ok(())
    } else {
        Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bootstrap token required",
        ))
    }
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get("Authorization")?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn random_request_id() -> Result<RequestId, StoredCommandError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| internal_error("could not generate requestId"))?;
    RequestId::new(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes)))
        .map_err(|_| internal_error("could not generate requestId"))
}

fn invalid_request(message: &str) -> Response {
    error_response(StatusCode::BAD_REQUEST, "invalid_request", message)
}

fn internal_error(message: &str) -> StoredCommandError {
    StoredCommandError {
        code: "internal_error".to_owned(),
        message: message.to_owned(),
        retryable: true,
        details: None,
    }
}

fn command_error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" => StatusCode::BAD_REQUEST,
        "not_found" => StatusCode::NOT_FOUND,
        "idempotency_conflict" | "conflict" => StatusCode::CONFLICT,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut response = (
        status,
        axum::Json(ApiErrorResponse {
            v: 1,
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
        }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    let mut response = (
        status,
        axum::Json(ApiErrorResponse::new(code, message, false)),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

fn raw_response(body: Vec<u8>) -> Response {
    let mut response = (StatusCode::OK, body).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response.headers_mut().insert(
        "Content-Type",
        "application/json; charset=utf-8".parse().expect("header"),
    );
    response
}
