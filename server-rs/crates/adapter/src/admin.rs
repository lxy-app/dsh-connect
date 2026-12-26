use std::{net::SocketAddr, sync::Arc};

use axum::{
    Router,
    body::Bytes,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{
    AdminDevice, AdminError, AdminService, AdminUser, ApprovalPolicy, AuditEntry, AuditQuery,
    DeviceStore, DeviceStoreError, MobileAuthService, MobileDevice, MobileSessionRevoker,
    PairingService,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, Role};
use dsh_connect_protocol::ApiErrorResponse;
use serde::Deserialize;
use serde_json::{Value, json};
use time::format_description::well_known::Rfc3339;

use crate::{connector::ConnectorDeviceRevoker, interactions::InteractionService};

#[derive(Clone)]
struct AdminDeviceState {
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    pairing: PairingService,
    revoker: ConnectorDeviceRevoker,
    server_url: String,
}

#[derive(Clone)]
struct AdminMobileDeviceState {
    admin: AdminService,
    mobile: MobileAuthService,
    revoker: Arc<dyn MobileSessionRevoker>,
}

pub fn admin_router(service: AdminService, interactions: InteractionService) -> Router {
    Router::new()
        .route("/v1/admin/auth/login", post(login))
        .route("/v1/admin/auth/logout", post(logout))
        .route("/v1/admin/auth/me", get(me))
        .route("/v1/admin/me", get(me))
        .route("/v1/admin/overview", get(overview))
        .route("/v1/admin/audit", get(audit))
        .route("/v1/admin/users", get(list_users))
        .route(
            "/v1/admin/approval-policy",
            get(approval_policy).patch(update_approval_policy),
        )
        .route(
            "/v1/admin/interactions/settings",
            get(approval_policy).put(update_approval_policy),
        )
        .with_state((service, interactions))
}

pub fn admin_device_router(
    service: AdminService,
    devices: Arc<dyn DeviceStore>,
    pairing: PairingService,
    revoker: ConnectorDeviceRevoker,
    server_url: String,
) -> Router {
    Router::new()
        .route("/v1/admin/devices", get(list_devices))
        .route(
            "/v1/admin/devices/{device_id}",
            axum::routing::patch(rename_device).delete(delete_device),
        )
        .route("/v1/admin/devices/{device_id}/revoke", post(revoke_device))
        .route(
            "/v1/admin/pairing-codes",
            get(list_pairing_codes).post(create_pairing_code),
        )
        .with_state(AdminDeviceState {
            admin: service,
            devices,
            pairing,
            revoker,
            server_url,
        })
}

pub fn admin_mobile_device_router(
    service: AdminService,
    mobile: MobileAuthService,
    revoker: Arc<dyn MobileSessionRevoker>,
) -> Router {
    Router::new()
        .route("/v1/admin/mobile-devices", get(list_mobile_devices))
        .route(
            "/v1/admin/mobile-devices/{mobile_device_id}/revoke",
            post(revoke_mobile_device),
        )
        .with_state(AdminMobileDeviceState {
            admin: service,
            mobile,
            revoker,
        })
}

pub async fn audit_requests(
    State(service): State<AdminService>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method().as_str().to_owned();
    let audited = matches!(method.as_str(), "POST" | "PUT")
        && (path.starts_with("/v1/mobile/sessions/")
            || path == "/v1/mobile/auth/login"
            || path == "/v1/pairing/desktop-codes"
            || path == "/v1/admin/interactions/settings");
    if !audited {
        return next.run(request).await;
    }
    let response = next.run(request).await;
    let status = response.status();
    let result = if status.is_success() {
        "success"
    } else {
        "error"
    };
    let error_code = if status.is_success() {
        None
    } else {
        Some(status.as_str())
    };
    let _ = service
        .audit(
            &format!("http.{method}.{path}"),
            "http",
            result,
            error_code,
            &address.ip().to_string(),
        )
        .await;
    response
}

async fn login(
    State((service, _)): State<(AdminService, InteractionService)>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct LoginRequest {
        email: String,
        password: String,
    }
    let request: LoginRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    };
    let user_agent = headers
        .get("User-Agent")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    match service
        .login(
            &request.email,
            &request.password,
            &address.ip().to_string(),
            user_agent,
        )
        .await
    {
        Ok(session) => json_response(json!({
            "token": session.token,
            "expiresAt": session.expires_at.format(&Rfc3339).expect("timestamp"),
            "user": user_json(&session.user),
        })),
        Err(error) => admin_error(error),
    }
}

async fn logout(
    State((service, _)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bearer token required",
            false,
        );
    };
    match service.logout(token).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => admin_error(error),
    }
}

async fn me(
    State((service, _)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
) -> Response {
    match authenticate(&service, &headers).await {
        Ok(user) => json_response(user_json(&user)),
        Err(response) => response,
    }
}

async fn overview(
    State((service, interactions)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&service, &headers).await {
        return response;
    }
    match service.overview().await {
        Ok(overview) => {
            let recent: Vec<Value> = overview
                .recent_activity
                .into_iter()
                .map(audit_json)
                .collect();
            json_response(json!({
                "devices": {
                    "total": overview.devices_total,
                    "online": overview.devices_online,
                    "offline": overview.devices_offline,
                    "waiting": overview.devices_waiting,
                    "revoked": overview.devices_revoked,
                },
                "users": {
                    "total": overview.users_total,
                    "active": overview.users_active,
                    "disabled": overview.users_disabled,
                },
                "auditEntries": overview.audit_entries,
                "recentActivity": recent,
                "pendingInteractions": interactions.pending_count(),
                "activeSessions": 0,
                "todayPrompts": 0,
                "promptTrend": [],
                "sessions": [],
                "pendingRequests": [],
                "warnings": [],
            }))
        }
        Err(error) => admin_error(error),
    }
}

async fn approval_policy(
    State((service, _)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&service, &headers).await {
        return response;
    }
    match service.approval_policy().await {
        Ok(policy) => {
            let now = time::OffsetDateTime::now_utc();
            json_response(policy_json(policy.unwrap_or(ApprovalPolicy {
                remote_enabled: true,
                ttl_seconds: 600,
                revision: 0,
                created_at: now,
                updated_at: now,
            })))
        }
        Err(error) => admin_error(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateApprovalPolicyRequest {
    #[serde(rename = "remoteEnabled")]
    remote_enabled: Option<bool>,
    #[serde(rename = "ttlSeconds")]
    ttl_seconds: Option<i32>,
    revision: i64,
}

async fn update_approval_policy(
    State((service, interactions)): State<(AdminService, InteractionService)>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let user = match authenticate_write(&service, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let request: UpdateApprovalPolicyRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    };
    match service
        .update_approval_policy(
            request.revision,
            request.remote_enabled,
            request.ttl_seconds,
        )
        .await
    {
        Ok(policy) => {
            interactions
                .set_policy(policy.remote_enabled, policy.ttl_seconds)
                .await;
            let _ = service
                .audit(
                    "admin.approval_policy.update",
                    &format!("user:{}", user.id.as_str()),
                    "success",
                    None,
                    &address.ip().to_string(),
                )
                .await;
            json_response(policy_json(policy))
        }
        Err(error) => admin_error(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditRequest {
    actor: Option<String>,
    action: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    result: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn audit(
    State((service, _)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
    query: Result<Query<AuditRequest>, axum::extract::rejection::QueryRejection>,
) -> Response {
    if let Err(response) = authenticate_read(&service, &headers).await {
        return response;
    }
    let Query(query) = match query {
        Ok(query) => query,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid audit query",
                false,
            );
        }
    };
    let limit = query.limit.unwrap_or(100);
    let offset = query.offset.unwrap_or(0);
    if !(1..=500).contains(&limit) || offset < 0 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "limit must be between 1 and 500 and offset must be non-negative",
            false,
        );
    }
    let from = match parse_optional_time(query.from) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let to = match parse_optional_time(query.to) {
        Ok(value) => value,
        Err(response) => return response,
    };
    match service
        .audit_page(&AuditQuery {
            actor: query.actor,
            action: query.action,
            device_id: query.device_id,
            result: query.result,
            from,
            to,
            limit,
            offset,
        })
        .await
    {
        Ok(page) => json_response(json!({
            "entries": page.entries.into_iter().map(audit_json).collect::<Vec<_>>(),
            "total": page.total,
            "limit": page.limit,
            "offset": page.offset,
        })),
        Err(error) => admin_error(error),
    }
}

fn parse_optional_time(value: Option<String>) -> Result<Option<time::OffsetDateTime>, Response> {
    value
        .map(|value| {
            time::OffsetDateTime::parse(&value, &Rfc3339).map_err(|_| {
                error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "from and to must be RFC3339 timestamps",
                    false,
                )
            })
        })
        .transpose()
}

async fn list_devices(State(state): State<AdminDeviceState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    match state.devices.list().await {
        Ok(devices) => json_response(json!({
            "devices": devices.iter().map(device_json).collect::<Vec<_>>(),
        })),
        Err(error) => device_error(error),
    }
}

async fn list_users(
    State((service, _)): State<(AdminService, InteractionService)>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&service, &headers).await {
        return response;
    }
    match service.users().await {
        Ok(users) => json_response(json!({
            "users": users.iter().map(user_json).collect::<Vec<_>>(),
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load users",
            true,
        ),
    }
}

async fn list_mobile_devices(
    State(state): State<AdminMobileDeviceState>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    match state.mobile.list_devices().await {
        Ok(devices) => json_response(json!({
            "devices": devices.iter().map(mobile_device_json).collect::<Vec<_>>(),
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load mobile devices",
            true,
        ),
    }
}

async fn revoke_mobile_device(
    State(state): State<AdminMobileDeviceState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(mobile_device_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(mobile_device_id) = MobileDeviceId::new(mobile_device_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid mobileDeviceId required",
            false,
        );
    };
    match state.revoker.revoke_device(&mobile_device_id).await {
        Ok(true) => {
            audit_management(
                &state.admin,
                &user,
                "admin.mobile_device.revoke",
                &address.ip().to_string(),
            )
            .await;
            json_response(json!({"status":"revoked"}))
        }
        Ok(false) => error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            "mobile device not found",
            false,
        ),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not revoke mobile device",
            true,
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameDeviceRequest {
    #[serde(rename = "deviceName")]
    device_name: Option<String>,
}

async fn rename_device(
    State(state): State<AdminDeviceState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(device_id) = DeviceId::new(device_id) else {
        return invalid_device_id();
    };
    let request: RenameDeviceRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_json(),
    };
    if !request
        .device_name
        .as_deref()
        .is_some_and(valid_device_name)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "deviceName is required",
            false,
        );
    }
    match state
        .devices
        .rename(
            &device_id,
            request.device_name.as_deref().expect("validated name"),
            time::OffsetDateTime::now_utc(),
        )
        .await
    {
        Ok(Some(device)) => {
            audit_management(
                &state.admin,
                &user,
                "admin.device.update",
                &address.ip().to_string(),
            )
            .await;
            json_response(device_json(&device))
        }
        Ok(None) => device_not_found(),
        Err(error) => device_error(error),
    }
}

async fn revoke_device(
    State(state): State<AdminDeviceState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(device_id) = DeviceId::new(device_id) else {
        return invalid_device_id();
    };
    match state.revoker.revoke(&device_id).await {
        Ok(true) => {
            audit_management(
                &state.admin,
                &user,
                "admin.device.revoke",
                &address.ip().to_string(),
            )
            .await;
            json_response(json!({"status":"revoked"}))
        }
        Ok(false) => device_not_found(),
        Err(error) => device_error(error),
    }
}

async fn delete_device(
    State(state): State<AdminDeviceState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(device_id) = DeviceId::new(device_id) else {
        return invalid_device_id();
    };
    match state.revoker.delete(&device_id).await {
        Ok(true) => {
            audit_management(
                &state.admin,
                &user,
                "admin.device.delete",
                &address.ip().to_string(),
            )
            .await;
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => device_not_found(),
        Err(error) => device_error(error),
    }
}

async fn create_pairing_code(
    State(state): State<AdminDeviceState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    match state.pairing.create_code().await {
        Ok(code) => {
            audit_management(
                &state.admin,
                &user,
                "admin.pairing_code.create",
                &address.ip().to_string(),
            )
            .await;
            let mut response = (
                StatusCode::CREATED,
                axum::Json(json!({
                    "pairingId": code.pairing_id,
                    "code": code.code,
                    "expiresAt": code.expires_at.format(&Rfc3339).expect("timestamp"),
                    "serverUrl": state.server_url,
                })),
            )
                .into_response();
            response
                .headers_mut()
                .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
            response
        }
        Err(_) => {
            let _ = state
                .admin
                .audit(
                    "admin.pairing_code.create",
                    &format!("user:{}", user.id.as_str()),
                    "error",
                    Some("internal_error"),
                    &address.ip().to_string(),
                )
                .await;
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not create pairing code",
                true,
            )
        }
    }
}

async fn list_pairing_codes(State(state): State<AdminDeviceState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    match state.pairing.list_codes().await {
        Ok(codes) => json_response(json!({
            "codes": codes.into_iter().map(|code| {
                let mut value = json!({
                    "pairingId": code.pairing_id,
                    "state": code.state,
                    "createdAt": code.created_at.format(&Rfc3339).expect("timestamp"),
                    "expiresAt": code.expires_at.format(&Rfc3339).expect("timestamp"),
                });
                if let Some(used_at) = code.used_at {
                    insert_string(&mut value, "usedAt", used_at.format(&Rfc3339).expect("timestamp"));
                }
                if let Some(device_id) = code.device_id {
                    insert_string(&mut value, "deviceId", device_id);
                }
                value
            }).collect::<Vec<_>>(),
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load pairing codes",
            true,
        ),
    }
}

pub(crate) async fn audit_management(
    service: &AdminService,
    user: &AdminUser,
    action: &str,
    source_ip: &str,
) {
    let _ = service
        .audit(
            action,
            &if user.id.as_str() == "bootstrap" {
                "bootstrap".to_owned()
            } else {
                format!("user:{}", user.id.as_str())
            },
            "success",
            None,
            source_ip,
        )
        .await;
}

fn device_json(device: &AdminDevice) -> Value {
    let mut value = json!({
        "deviceId": device.device_id.as_str(),
        "deviceName": device.device_name,
        "fingerprint": device.fingerprint,
        "connectorVersion": device.connector_version,
        "status": device.status,
        "workspaces": device.workspaces.iter().map(|workspace| {
            let mut value = json!({
                "id": workspace.id.as_str(),
                "name": workspace.name,
                "path": workspace.path,
            });
            if let Some(visible) = workspace.mobile_visible {
                value.as_object_mut().expect("object").insert("mobileVisible".to_owned(), Value::Bool(visible));
            }
            value
        }).collect::<Vec<_>>(),
        "scopes": device.scopes,
        "createdAt": device.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": device.updated_at.format(&Rfc3339).expect("timestamp"),
        "hasToken": device.has_token,
    });
    if let Some(owner_user_id) = &device.owner_user_id {
        insert_string(&mut value, "ownerUserId", owner_user_id.clone());
    }
    if let Some(last_seen_at) = device.last_seen_at {
        value.as_object_mut().expect("object").insert(
            "lastSeenAt".to_owned(),
            json!(last_seen_at.format(&Rfc3339).expect("timestamp")),
        );
    }
    value
}

fn mobile_device_json(device: &MobileDevice) -> Value {
    let mut value = json!({
        "mobileDeviceId": device.id.as_str(),
        "userId": device.user_id.as_str(),
        "deviceName": device.device_name,
        "platform": device.platform.as_str(),
        "appVersion": device.app_version,
        "status": device.status,
        "createdAt": device.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": device.updated_at.format(&Rfc3339).expect("timestamp"),
    });
    if let Some(last_seen_at) = device.last_seen_at {
        insert_string(
            &mut value,
            "lastSeenAt",
            last_seen_at.format(&Rfc3339).expect("timestamp"),
        );
    }
    if let Some(revoked_at) = device.revoked_at {
        insert_string(
            &mut value,
            "revokedAt",
            revoked_at.format(&Rfc3339).expect("timestamp"),
        );
    }
    value
}

fn audit_json(entry: AuditEntry) -> Value {
    let mut value = json!({
        "occurredAt": entry.occurred_at.format(&Rfc3339).expect("timestamp"),
        "actor": entry.actor,
        "action": entry.action,
        "result": entry.result,
    });
    for (key, item) in [
        ("requestId", entry.request_id),
        ("deviceId", entry.device_id),
        ("sessionId", entry.session_id),
        ("errorCode", entry.error_code),
        ("sourceIp", entry.source_ip),
    ] {
        if let Some(item) = item {
            insert_string(&mut value, key, item);
        }
    }
    if let Some(details) = entry
        .details
        .and_then(|details| String::from_utf8(details).ok())
        .and_then(|details| serde_json::from_str::<Value>(&details).ok())
        .filter(Value::is_object)
    {
        value
            .as_object_mut()
            .expect("object")
            .insert("details".to_owned(), details);
    }
    value
}

fn insert_string(value: &mut Value, key: &str, item: String) {
    if !item.is_empty() {
        value
            .as_object_mut()
            .expect("object")
            .insert(key.to_owned(), Value::String(item));
    }
}

fn valid_device_name(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.contains(['\0', '\r', '\n'])
}

fn invalid_device_id() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "valid deviceId required",
        false,
    )
}

fn device_not_found() -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "not_found",
        "device not found",
        false,
    )
}

fn device_error(_error: DeviceStoreError) -> Response {
    error_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "device storage failed",
        true,
    )
}

fn invalid_json() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "invalid JSON request body",
        false,
    )
}

async fn authenticate(service: &AdminService, headers: &HeaderMap) -> Result<AdminUser, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bearer token required",
            false,
        ));
    };
    service
        .authenticate(token)
        .await
        .map_err(|error| match error {
            AdminError::Unauthorized => error_response(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "admin session is invalid or expired",
                false,
            ),
            _ => error_response(
                StatusCode::FORBIDDEN,
                "forbidden",
                "admin access is required",
                false,
            ),
        })
}

pub(crate) async fn authenticate_read(
    service: &AdminService,
    headers: &HeaderMap,
) -> Result<AdminUser, Response> {
    let user = authenticate(service, headers).await?;
    if matches!(user.role, Role::Owner | Role::Admin | Role::Auditor) {
        Ok(user)
    } else {
        Err(forbidden())
    }
}

pub(crate) async fn authenticate_write(
    service: &AdminService,
    headers: &HeaderMap,
) -> Result<AdminUser, Response> {
    let user = authenticate(service, headers).await?;
    if matches!(user.role, Role::Owner | Role::Admin) {
        Ok(user)
    } else {
        Err(forbidden())
    }
}

pub(crate) async fn authenticate_owner(
    service: &AdminService,
    headers: &HeaderMap,
) -> Result<AdminUser, Response> {
    let user = authenticate(service, headers).await?;
    if user.role == Role::Owner {
        Ok(user)
    } else {
        Err(forbidden())
    }
}

fn forbidden() -> Response {
    error_response(
        StatusCode::FORBIDDEN,
        "forbidden",
        "role cannot perform this action",
        false,
    )
}

pub(crate) fn user_json(user: &AdminUser) -> Value {
    let mut value = json!({
        "id": user.id.as_str(),
        "email": user.email,
        "displayName": user.display_name,
        "role": user.role.as_str(),
        "status": user.status,
        "createdAt": user.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": user.updated_at.format(&Rfc3339).expect("timestamp"),
    });
    if let Some(last_login_at) = user.last_login_at {
        insert_string(
            &mut value,
            "lastLoginAt",
            last_login_at.format(&Rfc3339).expect("timestamp"),
        );
    }
    value
}

fn policy_json(policy: ApprovalPolicy) -> Value {
    json!({
        "remoteEnabled": policy.remote_enabled,
        "ttlSeconds": policy.ttl_seconds,
        "revision": policy.revision,
        "createdAt": policy.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": policy.updated_at.format(&Rfc3339).expect("timestamp"),
    })
}

pub(crate) fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get("Authorization")?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

pub(crate) fn admin_error(error: AdminError) -> Response {
    let (status, code, message, retryable) = match error {
        AdminError::Unauthorized => (
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "invalid email or password",
            false,
        ),
        AdminError::Forbidden => (
            StatusCode::FORBIDDEN,
            "forbidden",
            "account is disabled or lacks admin access",
            false,
        ),
        AdminError::Conflict => (
            StatusCode::CONFLICT,
            "conflict",
            "approval policy revision conflict",
            false,
        ),
        AdminError::InvalidRequest => (
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid request",
            false,
        ),
        AdminError::InvalidUserInput(message) => {
            return error_response(StatusCode::BAD_REQUEST, "invalid_request", &message, false);
        }
        AdminError::EmailTaken => (
            StatusCode::CONFLICT,
            "conflict",
            "email is already registered",
            false,
        ),
        AdminError::NotFound => (StatusCode::NOT_FOUND, "not_found", "user not found", false),
        AdminError::LastActiveOwner => (
            StatusCode::CONFLICT,
            "conflict",
            "the last active owner cannot be removed",
            false,
        ),
        AdminError::OwnerUpdateForbidden => (
            StatusCode::FORBIDDEN,
            "forbidden",
            "only an owner can update an owner",
            false,
        ),
        AdminError::Internal => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "admin internal error",
            true,
        ),
        AdminError::Storage(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "admin storage failed",
            true,
        ),
    };
    error_response(status, code, message, retryable)
}

pub(crate) fn error_response(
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

pub(crate) fn json_response(value: Value) -> Response {
    let mut response = (StatusCode::OK, axum::Json(value)).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}
