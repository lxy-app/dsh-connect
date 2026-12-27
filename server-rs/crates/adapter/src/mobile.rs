use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{
    AdminService, AuditEntry, CommandActor, CommandServiceError, GeneratedExpertRef, MobileActor,
    MobileAuthError, MobileAuthService, MobileLoginInput, MobilePlatform, MobileSession,
    MobileSessionRevoker, PromptError, PromptMode, PromptRequest, PromptService,
    StoredCommandError, normalize_mobile_email,
};
use dsh_connect_domain::{DeviceId, RequestId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiErrorResponse, MobileDeviceResponse, MobileLoginRequest, MobileMeResponse,
    MobilePromptRequest, MobileRefreshRequest, MobileSessionResponse, MobileUserResponse,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::attachments::AttachmentService;
use crate::source_ip::ClientIp;

const BODY_LIMIT: usize = 64 * 1024;

#[derive(Clone)]
struct MobileState {
    auth: MobileAuthService,
    prompts: PromptService,
    revoker: Option<Arc<dyn MobileSessionRevoker>>,
    attachments: Option<AttachmentService>,
    limiter: Arc<LoginRateLimiter>,
    admin: Option<AdminService>,
}

pub fn mobile_router(auth: MobileAuthService, prompts: PromptService) -> Router {
    mobile_router_inner(auth, prompts, None, None, None)
}

pub fn mobile_router_with_revoker(
    auth: MobileAuthService,
    prompts: PromptService,
    revoker: Arc<dyn MobileSessionRevoker>,
) -> Router {
    mobile_router_inner(auth, prompts, Some(revoker), None, None)
}

pub fn mobile_router_with_attachments(
    auth: MobileAuthService,
    prompts: PromptService,
    revoker: Arc<dyn MobileSessionRevoker>,
    attachments: AttachmentService,
) -> Router {
    mobile_router_inner(auth, prompts, Some(revoker), Some(attachments), None)
}

pub fn mobile_router_with_attachments_and_audit(
    auth: MobileAuthService,
    prompts: PromptService,
    revoker: Arc<dyn MobileSessionRevoker>,
    attachments: AttachmentService,
    admin: AdminService,
) -> Router {
    mobile_router_inner(auth, prompts, Some(revoker), Some(attachments), Some(admin))
}

fn mobile_router_inner(
    auth: MobileAuthService,
    prompts: PromptService,
    revoker: Option<Arc<dyn MobileSessionRevoker>>,
    attachments: Option<AttachmentService>,
    admin: Option<AdminService>,
) -> Router {
    Router::new()
        .route("/v1/mobile/auth/login", post(login))
        .route("/v1/mobile/auth/refresh", post(refresh))
        .route("/v1/mobile/auth/logout", post(logout))
        .route("/v1/mobile/me", get(me))
        .route("/v1/mobile/sessions/{sessionId}/prompt", post(prompt))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(MobileState {
            auth,
            prompts,
            revoker,
            attachments,
            limiter: Arc::new(LoginRateLimiter::default()),
            admin,
        })
}

async fn login(State(state): State<MobileState>, client_ip: ClientIp, body: Bytes) -> Response {
    let request: MobileLoginRequest = match parse_json(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let platform = match request.platform.as_str() {
        "ios" => MobilePlatform::Ios,
        "android" => MobilePlatform::Android,
        _ => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "platform must be ios or android",
                false,
                None,
            );
        }
    };
    let source_ip = client_ip.to_string();
    let key = format!("{source_ip}\0{}", normalize_mobile_email(&request.email));
    let Some(attempt) = state.limiter.acquire(&key, OffsetDateTime::now_utc()) else {
        record_mobile_audit(
            state.admin.as_ref(),
            "mobile.login",
            "anonymous",
            "error",
            Some("rate_limited"),
            None,
            &source_ip,
        )
        .await;
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many failed login attempts; try again later",
            true,
            None,
        );
    };
    match state
        .auth
        .login(MobileLoginInput {
            email: request.email,
            password: request.password,
            device_name: request.device_name,
            platform,
            app_version: request.app_version,
        })
        .await
    {
        Ok(session) => {
            attempt.success();
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.login",
                &format!("user:{}", session.actor.user.id.as_str()),
                "success",
                None,
                Some(session.actor.device.id.as_str()),
                &source_ip,
            )
            .await;
            json_response(StatusCode::OK, &session_response(session))
        }
        Err(MobileAuthError::InvalidInput) => {
            attempt.release();
            api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "email, password, deviceName, platform and appVersion are required",
                false,
                None,
            )
        }
        Err(MobileAuthError::Unauthorized) => {
            attempt.failure(OffsetDateTime::now_utc());
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.login",
                "anonymous",
                "error",
                Some("unauthorized"),
                None,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "invalid email or password",
                false,
                None,
            )
        }
        Err(MobileAuthError::DisabledAccount(user_id)) => {
            attempt.release();
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.login",
                &format!("user:{}", user_id.as_str()),
                "error",
                Some("forbidden"),
                None,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "account is disabled",
                false,
                None,
            )
        }
        Err(MobileAuthError::Forbidden) => {
            attempt.release();
            api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "account is disabled",
                false,
                None,
            )
        }
        Err(_) => {
            attempt.release();
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.login",
                "anonymous",
                "error",
                Some("internal_error"),
                None,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not complete mobile login",
                true,
                None,
            )
        }
    }
}

async fn refresh(
    State(state): State<MobileState>,
    client_ip: Option<ClientIp>,
    body: Bytes,
) -> Response {
    let request: MobileRefreshRequest = match parse_json(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let source_ip = client_ip.map(|ip| ip.to_string()).unwrap_or_default();
    match state.auth.refresh(&request.refresh_token).await {
        Ok(session) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.token.refresh",
                &format!("user:{}", session.actor.user.id.as_str()),
                "success",
                None,
                Some(session.actor.device.id.as_str()),
                &source_ip,
            )
            .await;
            json_response(StatusCode::OK, &session_response(session))
        }
        Err(MobileAuthError::InvalidInput) => api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "refreshToken is required",
            false,
            None,
        ),
        Err(MobileAuthError::Unauthorized) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.token.refresh",
                "anonymous",
                "error",
                Some("unauthorized"),
                None,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "refresh token is invalid, expired, or outside its reuse window",
                false,
                None,
            )
        }
        Err(_) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.token.refresh",
                "anonymous",
                "error",
                Some("internal_error"),
                None,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not refresh mobile session",
                true,
                None,
            )
        }
    }
}

async fn logout(
    State(state): State<MobileState>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&state, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let source_ip = client_ip.map(|ip| ip.to_string()).unwrap_or_default();
    let actor_label = format!("user:{}", actor.user.id.as_str());
    let device_label = actor.device.id.as_str();
    let result = match &state.revoker {
        Some(revoker) => revoker.revoke(&actor).await,
        None => state.auth.logout(&actor).await,
    };
    match result {
        Ok(()) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.logout",
                &actor_label,
                "success",
                None,
                Some(device_label),
                &source_ip,
            )
            .await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(MobileAuthError::Unauthorized) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.logout",
                &actor_label,
                "error",
                Some("unauthorized"),
                Some(device_label),
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "mobile session is no longer active",
                false,
                None,
            )
        }
        Err(_) => {
            record_mobile_audit(
                state.admin.as_ref(),
                "mobile.logout",
                &actor_label,
                "error",
                Some("internal_error"),
                Some(device_label),
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not revoke mobile session",
                true,
                None,
            )
        }
    }
}

async fn me(State(state): State<MobileState>, headers: HeaderMap) -> Response {
    match authenticate(&state, &headers).await {
        Ok(actor) => json_response(
            StatusCode::OK,
            &MobileMeResponse {
                mobile_device: device_response(&actor),
                user: user_response(&actor),
            },
        ),
        Err(response) => response,
    }
}

async fn prompt(
    State(state): State<MobileState>,
    Path(session_id): Path<String>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate(&state, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: MobilePromptRequest = match parse_json(&body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let ids = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
        SessionId::new(session_id),
    );
    let (Ok(request_id), Ok(device_id), Ok(workspace_id), Ok(session_id)) = ids else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "requestId, deviceId, workspaceId and sessionId are required",
            false,
            None,
        );
    };
    let mode = match request.mode.as_str() {
        "queue" => PromptMode::Queue,
        "steer" => PromptMode::Steer,
        _ => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "mode must be queue or steer",
                false,
                None,
            );
        }
    };
    let timeout_ms = request
        .timeout_ms
        .filter(|timeout| *timeout > 0)
        .unwrap_or(15_000);
    if timeout_ms == 0 || timeout_ms > 120_000 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "timeoutMs must be between 1 and 120000",
            false,
            None,
        );
    }
    let expert = match &request.expert {
        Some(raw) if raw.get().trim() == "null" => {
            return command_response(&Err(StoredCommandError {
                code: "invalid_request".to_owned(),
                message: "expert must be an object".to_owned(),
                retryable: false,
                details: None,
            }));
        }
        Some(raw) => {
            match serde_json::from_str::<dsh_connect_protocol::MobileGeneratedExpertRef>(raw.get())
            {
                Ok(reference) => Some(GeneratedExpertRef {
                    name: reference.name,
                    revision: reference.revision,
                }),
                Err(_) => {
                    return command_response(&Err(StoredCommandError {
                        code: "invalid_request".to_owned(),
                        message: "expert must be an object".to_owned(),
                        retryable: false,
                        details: None,
                    }));
                }
            }
        }
        None => None,
    };
    let attachment_parts = match &state.attachments {
        Some(service) => {
            match service
                .prompt_parts(
                    &actor.device.id,
                    &device_id,
                    &workspace_id,
                    &session_id,
                    request.attachments.as_deref().unwrap_or(&[]),
                )
                .await
            {
                Ok(parts) => parts,
                Err(error) => return command_response(&Err(error)),
            }
        }
        None if request
            .attachments
            .as_ref()
            .is_some_and(|items| !items.is_empty()) =>
        {
            return command_response(&Err(StoredCommandError {
                code: "not_found".to_owned(),
                message: "attachments are disabled".to_owned(),
                retryable: false,
                details: None,
            }));
        }
        None => Vec::new(),
    };
    let audit_actor = format!("user:{}", actor.user.id.as_str());
    let audit_request_id = request_id.as_str().to_owned();
    let audit_device_id = device_id.as_str().to_owned();
    let audit_session_id = session_id.as_str().to_owned();
    let audit_source_ip = client_ip.map(|ip| ip.to_string()).unwrap_or_default();
    let has_expert = expert.is_some();
    let result = state
        .prompts
        .execute(PromptRequest {
            actor: CommandActor::Mobile(actor.user.id),
            request_id,
            device_id,
            workspace_id,
            session_id,
            mode,
            text: request.text,
            timeout: Duration::from_millis(timeout_ms),
            attachments: attachment_parts,
            expert: expert.clone(),
        })
        .await;
    if let Some(admin) = &state.admin {
        let mut entry = AuditEntry::new(
            "mobile.session.prompt",
            &audit_actor,
            match &result {
                Ok(outcome) if outcome.is_ok() => "success",
                _ => "error",
            },
        )
        .request_id(audit_request_id)
        .device_id(audit_device_id)
        .session_id(audit_session_id)
        .source_ip(audit_source_ip);
        let error_code = match &result {
            Ok(outcome) => match outcome.as_ref() {
                Ok(_) => None,
                Err(error) => Some(if has_expert {
                    normalized_expert_error(error).code
                } else {
                    error.code.clone()
                }),
            },
            Err(PromptError::Command(CommandServiceError::Overloaded)) => {
                Some("rate_limited".to_owned())
            }
            Err(_) => Some("internal_error".to_owned()),
        };
        if let Some(code) = error_code {
            entry = entry.error_code(code);
        }
        admin.record_audit(entry).await;
    }
    match result {
        Ok(result) => expert_command_response(result.as_ref(), expert.is_some()),
        Err(PromptError::Command(CommandServiceError::Overloaded)) => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many commands in flight",
            true,
            None,
        ),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not execute mobile prompt",
            true,
            None,
        ),
    }
}

async fn authenticate(state: &MobileState, headers: &HeaderMap) -> Result<MobileActor, Response> {
    let token = bearer_token(headers).ok_or_else(|| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
            None,
        )
    })?;
    state.auth.authenticate(token).await.map_err(|_| {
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

fn parse_json<T: DeserializeOwned>(body: &Bytes) -> Result<T, Response> {
    serde_json::from_slice(body).map_err(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid JSON request body",
            false,
            None,
        )
    })
}

fn session_response(session: MobileSession) -> MobileSessionResponse {
    MobileSessionResponse {
        mobile_device_id: session.actor.device.id.as_str().to_owned(),
        user: MobileUserResponse {
            id: session.actor.user.id.as_str().to_owned(),
            email: session.actor.user.email,
            display_name: session.actor.user.display_name,
            role: session.actor.user.role.as_str().to_owned(),
        },
        access_token: session.access_token,
        access_expires_at: timestamp(session.access_expires_at),
        refresh_token: session.refresh_token,
        refresh_expires_at: timestamp(session.refresh_expires_at),
    }
}

fn user_response(actor: &MobileActor) -> MobileUserResponse {
    MobileUserResponse {
        id: actor.user.id.as_str().to_owned(),
        email: actor.user.email.clone(),
        display_name: actor.user.display_name.clone(),
        role: actor.user.role.as_str().to_owned(),
    }
}

fn device_response(actor: &MobileActor) -> MobileDeviceResponse {
    MobileDeviceResponse {
        mobile_device_id: actor.device.id.as_str().to_owned(),
        user_id: actor.device.user_id.as_str().to_owned(),
        device_name: actor.device.device_name.clone(),
        platform: actor.device.platform.as_str().to_owned(),
        app_version: actor.device.app_version.clone(),
        status: actor.device.status.clone(),
        created_at: timestamp(actor.device.created_at),
        updated_at: timestamp(actor.device.updated_at),
        last_seen_at: actor.device.last_seen_at.map(timestamp),
        revoked_at: actor.device.revoked_at.map(timestamp),
    }
}

fn timestamp(value: OffsetDateTime) -> String {
    value
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
}

fn normalized_expert_error(error: &StoredCommandError) -> StoredCommandError {
    let mut error = error.clone();
    match error.code.as_str() {
        "method_not_found" => {
            error.code = "method_not_supported".to_owned();
            error.message = "Connector does not support expert commands".to_owned();
            error.retryable = false;
            error.details = None;
        }
        "permission_denied" | "workspace_forbidden" | "workspace_mismatch" => {
            error.code = "forbidden".to_owned();
            error.message = "expert Session access is not authorized".to_owned();
            error.retryable = false;
            error.details = None;
        }
        "session-not-found" => {
            error.code = "not_found".to_owned();
            error.message = "Session not found on the authorized desktop".to_owned();
            error.retryable = false;
            error.details = None;
        }
        _ => {}
    }
    error
}

fn expert_command_response(result: &dsh_connect_app::CommandResult, expert: bool) -> Response {
    if expert && let Err(error) = result {
        return command_response(&Err(normalized_expert_error(error)));
    }
    command_response(result)
}

#[allow(clippy::too_many_arguments)]
async fn record_mobile_audit(
    admin: Option<&AdminService>,
    action: &str,
    actor: &str,
    result: &str,
    error_code: Option<&str>,
    device_id: Option<&str>,
    source_ip: &str,
) {
    let Some(admin) = admin else {
        return;
    };
    let mut entry = AuditEntry::new(action, actor, result).source_ip(source_ip);
    if let Some(code) = error_code {
        entry = entry.error_code(code);
    }
    if let Some(id) = device_id {
        entry = entry.device_id(id);
    }
    admin.record_audit(entry).await;
}

fn command_response(result: &dsh_connect_app::CommandResult) -> Response {
    match result {
        Ok(bytes) => raw_response(StatusCode::OK, bytes.clone()),
        Err(error) => {
            let status = match error.code.as_str() {
                "unauthorized" => StatusCode::UNAUTHORIZED,
                "forbidden" => StatusCode::FORBIDDEN,
                "invalid_request" => StatusCode::BAD_REQUEST,
                "expert_dependency_unsupported" | "unsupported_content" => StatusCode::BAD_REQUEST,
                "method_not_supported" => StatusCode::BAD_GATEWAY,
                "not_found" => StatusCode::NOT_FOUND,
                "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
                "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
                "conflict"
                | "idempotency_conflict"
                | "expert_version_conflict"
                | "expert_changed"
                | "expert_unavailable"
                | "model_unavailable"
                | "session_migration_required"
                | "request_in_flight" => StatusCode::CONFLICT,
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
    }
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
        Err(_) => raw_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            br#"{"v":1,"error":{"code":"internal_error","message":"could not encode response","retryable":true}}"#.to_vec(),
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

#[derive(Default)]
struct LoginRateLimiter {
    entries: Mutex<HashMap<String, LoginAttempt>>,
}

impl LoginRateLimiter {
    fn acquire(self: &Arc<Self>, key: &str, now: OffsetDateTime) -> Option<LoginPermit> {
        let mut entries = self.lock();
        cleanup(&mut entries, now);
        let entry = entries
            .entry(key.to_owned())
            .or_insert_with(|| LoginAttempt::new(now));
        if entry.blocked_until.is_some_and(|blocked| now >= blocked)
            || now - entry.window_start >= time::Duration::seconds(60)
        {
            let in_flight = entry.in_flight;
            *entry = LoginAttempt::new(now);
            entry.in_flight = in_flight;
        }
        if entry.blocked_until.is_some_and(|blocked| now < blocked)
            || entry.failures.saturating_add(entry.in_flight) >= 5
        {
            return None;
        }
        entry.in_flight += 1;
        entry.last_seen = now;
        Some(LoginPermit {
            limiter: self.clone(),
            key: key.to_owned(),
            finished: false,
        })
    }

    fn record_failure(&self, key: &str, now: OffsetDateTime) {
        let mut entries = self.lock();
        cleanup(&mut entries, now);
        if let Some(entry) = entries.get_mut(key) {
            entry.in_flight = entry.in_flight.saturating_sub(1);
            if now - entry.window_start >= time::Duration::seconds(60)
                || entry.blocked_until.is_some_and(|blocked| now >= blocked)
            {
                let in_flight = entry.in_flight;
                *entry = LoginAttempt::new(now);
                entry.in_flight = in_flight;
            }
            entry.failures += 1;
            entry.last_seen = now;
            if entry.failures >= 5 {
                entry.blocked_until = Some(now + Duration::from_secs(300));
            }
        }
    }

    fn release_in_flight(&self, key: &str) {
        let mut entries = self.lock();
        if let Some(entry) = entries.get_mut(key) {
            entry.in_flight = entry.in_flight.saturating_sub(1);
            if entry.failures == 0 && entry.in_flight == 0 {
                entries.remove(key);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, LoginAttempt>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct LoginPermit {
    limiter: Arc<LoginRateLimiter>,
    key: String,
    finished: bool,
}

impl LoginPermit {
    fn success(mut self) {
        self.limiter.lock().remove(&self.key);
        self.finished = true;
    }

    fn failure(mut self, now: OffsetDateTime) {
        self.limiter.record_failure(&self.key, now);
        self.finished = true;
    }

    fn release(mut self) {
        self.limiter.release_in_flight(&self.key);
        self.finished = true;
    }
}

impl Drop for LoginPermit {
    fn drop(&mut self) {
        if !self.finished {
            self.limiter.release_in_flight(&self.key);
        }
    }
}

#[derive(Clone, Copy)]
struct LoginAttempt {
    failures: u8,
    in_flight: u8,
    window_start: OffsetDateTime,
    blocked_until: Option<OffsetDateTime>,
    last_seen: OffsetDateTime,
}

impl LoginAttempt {
    fn new(now: OffsetDateTime) -> Self {
        Self {
            failures: 0,
            in_flight: 0,
            window_start: now,
            blocked_until: None,
            last_seen: now,
        }
    }
}

fn cleanup(entries: &mut HashMap<String, LoginAttempt>, now: OffsetDateTime) {
    if entries.len() < 4096 {
        return;
    }
    entries.retain(|_, entry| now - entry.last_seen <= time::Duration::seconds(360));
    while entries.len() >= 4096 {
        let oldest = entries
            .iter()
            .min_by_key(|(_, entry)| entry.last_seen)
            .map(|(key, _)| key.clone());
        if let Some(oldest) = oldest {
            entries.remove(&oldest);
        } else {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use time::OffsetDateTime;

    use super::LoginRateLimiter;

    #[test]
    fn login_rate_limiter_blocks_after_five_failures_and_success_clears() {
        let limiter = Arc::new(LoginRateLimiter::default());
        let now = OffsetDateTime::UNIX_EPOCH;
        for _ in 0..5 {
            limiter
                .acquire("ip\0email", now)
                .expect("attempt")
                .failure(now);
        }
        assert!(limiter.acquire("ip\0email", now).is_none());
        assert!(limiter.acquire("other\0email", now).is_some());
        limiter
            .acquire("other\0email", now)
            .expect("success attempt")
            .success();
        assert!(limiter.acquire("other\0email", now).is_some());
    }

    #[test]
    fn login_rate_limiter_counts_in_flight_attempts_atomically() {
        let limiter = Arc::new(LoginRateLimiter::default());
        let now = OffsetDateTime::UNIX_EPOCH;
        let permits: Vec<_> = (0..5)
            .map(|_| limiter.acquire("ip\0email", now).expect("permit"))
            .collect();
        assert!(limiter.acquire("ip\0email", now).is_none());
        drop(permits);
        assert!(limiter.acquire("ip\0email", now).is_some());
    }
}
