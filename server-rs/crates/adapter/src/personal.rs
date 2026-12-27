use std::{collections::HashSet, sync::Arc};

use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State, rejection::BytesRejection},
    http::{
        HeaderMap, StatusCode,
        header::{CACHE_CONTROL, CONTENT_LENGTH, TRANSFER_ENCODING},
    },
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{
    AdminDevice, AdminService, AdminUser, DeviceStore, MobileAuthService, MobileSessionRevoker,
    MobileVisibilityRevoker, PairingError, PairingService, admin_access::AdminAccessService,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId, WorkspaceId};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::json;
use subtle::ConstantTimeEq;
use time::format_description::well_known::Rfc3339;

use crate::admin::{
    audit_management, bearer_token, device_json, error_response, json_response, mobile_device_json,
    pairing_code_view_json,
};
use crate::connector::ConnectorDeviceRevoker;
use crate::source_ip::ClientIp;

#[derive(Clone)]
struct PersonalPairingState {
    admin: AdminService,
    pairing: PairingService,
    server_url: String,
    bootstrap_token: SecretString,
}

pub fn personal_pairing_router(
    admin: AdminService,
    pairing: PairingService,
    server_url: String,
    bootstrap_token: SecretString,
) -> Router {
    Router::new()
        .route(
            "/v1/me/pairing-codes",
            get(list_pairing_codes).post(create_pairing_code),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(PersonalPairingState {
            admin,
            pairing,
            server_url,
            bootstrap_token,
        })
}

async fn authenticate_personal(
    admin: &AdminService,
    bootstrap_token: &SecretString,
    headers: &HeaderMap,
) -> Result<AdminUser, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bearer token required",
            false,
        ));
    };
    if !bootstrap_token.expose_secret().is_empty()
        && bool::from(
            token
                .as_bytes()
                .ct_eq(bootstrap_token.expose_secret().as_bytes()),
        )
    {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "bootstrap token cannot manage personal resources",
            false,
        ));
    }
    let user = admin.authenticate(token).await.map_err(|_| {
        error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "session token is invalid or expired",
            false,
        )
    })?;
    if user.id.as_str() == "bootstrap" {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "bootstrap token cannot manage personal resources",
            false,
        ));
    }
    Ok(user)
}

async fn create_pairing_code(
    State(state): State<PersonalPairingState>,
    client_ip: ClientIp,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "request payload exceeds limit",
                false,
            );
        }
    };
    let content_length_zero = headers
        .get(CONTENT_LENGTH)
        .is_some_and(|value| value.as_bytes() == b"0");
    let no_body_framing =
        !headers.contains_key(CONTENT_LENGTH) && !headers.contains_key(TRANSFER_ENCODING);
    if !content_length_zero && !no_body_framing {
        let valid = serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .is_some_and(|value| {
                value.is_null() || value.as_object().is_some_and(|object| object.is_empty())
            });
        if !valid {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    }
    match state.pairing.create_code_for_user(&user.id).await {
        Ok(code) => {
            audit_pairing(&state, &user.id, &client_ip.to_string(), "success", None).await;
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
        Err(error) => {
            let forbidden = matches!(error, PairingError::AccountDisabled);
            audit_pairing(
                &state,
                &user.id,
                &client_ip.to_string(),
                "error",
                Some(if forbidden {
                    "forbidden"
                } else {
                    "internal_error"
                }),
            )
            .await;
            if forbidden {
                error_response(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "account is disabled",
                    false,
                )
            } else {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    if matches!(error, PairingError::Internal) {
                        "could not generate pairing code"
                    } else {
                        "could not persist pairing code"
                    },
                    true,
                )
            }
        }
    }
}

async fn list_pairing_codes(
    State(state): State<PersonalPairingState>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    match state.pairing.list_codes_for_creator(&user.id).await {
        Ok(codes) => json_response(json!({
            "codes": codes.into_iter().map(pairing_code_view_json).collect::<Vec<_>>(),
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load personal pairing codes",
            true,
        ),
    }
}

async fn audit_pairing(
    state: &PersonalPairingState,
    user_id: &UserId,
    source_ip: &str,
    result: &str,
    error_code: Option<&str>,
) {
    let _ = state
        .admin
        .audit(
            "me.pairing_code.create",
            &format!("user:{}", user_id.as_str()),
            result,
            error_code,
            source_ip,
        )
        .await;
}

#[derive(Clone)]
struct PersonalDesktopState {
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    access: AdminAccessService,
    visibility: Arc<dyn MobileVisibilityRevoker>,
    revoker: ConnectorDeviceRevoker,
    bootstrap_token: SecretString,
}

pub fn personal_desktop_device_router(
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    access: AdminAccessService,
    visibility: Arc<dyn MobileVisibilityRevoker>,
    revoker: ConnectorDeviceRevoker,
    bootstrap_token: SecretString,
) -> Router {
    Router::new()
        .route("/v1/me/desktop-devices", get(list_desktop_devices))
        .route(
            "/v1/me/desktop-devices/{device_id}",
            axum::routing::patch(rename_desktop_device),
        )
        .route(
            "/v1/me/desktop-devices/{device_id}/revoke",
            axum::routing::post(revoke_desktop_device),
        )
        .route(
            "/v1/me/desktop-devices/{device_id}/workspaces/{workspace_id}/mobile-visibility",
            axum::routing::put(set_mobile_visibility),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(PersonalDesktopState {
            admin,
            devices,
            access,
            visibility,
            revoker,
            bootstrap_token,
        })
}

async fn list_desktop_devices(
    State(state): State<PersonalDesktopState>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let devices = match state.devices.list().await {
        Ok(devices) => devices,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load personal desktop devices",
                true,
            );
        }
    };
    let shared = match state.access.accessible_desktops(&user.id, false).await {
        Ok(desktops) => desktops,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load shared desktop access",
                true,
            );
        }
    };
    let hidden: HashSet<(String, String)> = match state.access.hidden_workspaces(&user.id).await {
        Ok(hidden) => hidden.into_iter().collect(),
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load mobile workspace visibility",
                true,
            );
        }
    };
    let owned_ids: HashSet<DeviceId> = devices
        .iter()
        .filter(|device| device.owner_user_id.as_deref() == Some(user.id.as_str()))
        .map(|device| device.device_id.clone())
        .collect();
    let mut output = Vec::new();
    for device in devices
        .iter()
        .filter(|device| owned_ids.contains(&device.device_id))
    {
        let workspaces = device
            .workspaces
            .iter()
            .map(|workspace| {
                let visible = !hidden.contains(&(
                    device.device_id.as_str().to_owned(),
                    workspace.id.as_str().to_owned(),
                ));
                let mut value = json!({
                    "id": workspace.id.as_str(),
                    "name": workspace.name,
                    "mobileVisible": visible,
                });
                if !workspace.path.is_empty() {
                    value
                        .as_object_mut()
                        .expect("object")
                        .insert("path".to_owned(), json!(workspace.path));
                }
                value
            })
            .collect();
        output.push(personal_device_json(
            device,
            "owned",
            workspaces,
            device.scopes.clone(),
            true,
        ));
    }
    for desktop in shared {
        if owned_ids.contains(&desktop.device.device_id) {
            continue;
        }
        let workspaces = desktop
            .workspaces
            .iter()
            .map(|workspace| {
                json!({
                    "id": workspace.id,
                    "name": workspace.name,
                    "mobileVisible": !hidden.contains(&(
                        desktop.device.device_id.as_str().to_owned(),
                        workspace.id.clone(),
                    )),
                })
            })
            .collect();
        output.push(personal_device_json(
            &desktop.device,
            "shared",
            workspaces,
            desktop.scopes,
            false,
        ));
    }
    json_response(json!({"devices": output}))
}

fn personal_device_json(
    device: &AdminDevice,
    ownership: &str,
    workspaces: Vec<serde_json::Value>,
    scopes: Vec<String>,
    include_private_fields: bool,
) -> serde_json::Value {
    let mut value = json!({
        "deviceId": device.device_id.as_str(),
        "deviceName": device.device_name,
        "connectorVersion": device.connector_version,
        "status": device.status,
        "workspaces": workspaces,
        "scopes": scopes,
        "createdAt": device.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": device.updated_at.format(&Rfc3339).expect("timestamp"),
        "ownership": ownership,
    });
    if let Some(owner) = device
        .owner_user_id
        .as_ref()
        .filter(|owner| !owner.is_empty())
    {
        value
            .as_object_mut()
            .expect("object")
            .insert("ownerUserId".to_owned(), json!(owner));
    }
    if let Some(last_seen_at) = device.last_seen_at {
        value.as_object_mut().expect("object").insert(
            "lastSeenAt".to_owned(),
            json!(last_seen_at.format(&Rfc3339).expect("timestamp")),
        );
    }
    if include_private_fields {
        if !device.fingerprint.is_empty() {
            value
                .as_object_mut()
                .expect("object")
                .insert("fingerprint".to_owned(), json!(device.fingerprint));
        }
        value
            .as_object_mut()
            .expect("object")
            .insert("hasToken".to_owned(), json!(device.has_token));
    }
    value
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameDeviceRequest {
    #[serde(rename = "deviceName")]
    device_name: Option<String>,
}

async fn rename_desktop_device(
    State(state): State<PersonalDesktopState>,
    Path(raw_device_id): Path<String>,
    client_ip: ClientIp,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(device_id) = DeviceId::new(raw_device_id) else {
        return invalid_device_id();
    };
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "request payload exceeds limit",
                false,
            );
        }
    };
    let request = match decode_rename_body(&bytes) {
        Ok(request) => request,
        Err(response) => return response,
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
    let name = request.device_name.expect("validated deviceName");
    match state
        .devices
        .rename_for_owner(&device_id, &user.id, &name, time::OffsetDateTime::now_utc())
        .await
    {
        Ok(Some(device)) => {
            audit_management(
                &state.admin,
                &user,
                "me.desktop_device.update",
                &client_ip.to_string(),
            )
            .await;
            json_response(device_json(&device))
        }
        Ok(None) => personal_device_not_found(),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not update personal desktop device",
            true,
        ),
    }
}

fn decode_rename_body(bytes: &[u8]) -> Result<RenameDeviceRequest, Response> {
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let request = RenameDeviceRequest::deserialize(&mut deserializer).map_err(|_| {
        error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid JSON request body",
            false,
        )
    })?;
    if deserializer.end().is_err() {
        let message = if serde_json::Value::deserialize(&mut deserializer).is_ok() {
            "request body must contain one JSON value"
        } else {
            "invalid trailing JSON data"
        };
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            message,
            false,
        ));
    }
    Ok(request)
}

async fn revoke_desktop_device(
    State(state): State<PersonalDesktopState>,
    Path(raw_device_id): Path<String>,
    client_ip: ClientIp,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(device_id) = DeviceId::new(raw_device_id) else {
        return invalid_device_id();
    };
    match state.revoker.revoke_for_owner(&device_id, &user.id).await {
        Ok(true) => {
            audit_management(
                &state.admin,
                &user,
                "me.desktop_device.revoke",
                &client_ip.to_string(),
            )
            .await;
            json_response(json!({"status": "revoked"}))
        }
        Ok(false) => personal_device_not_found(),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not revoke personal desktop device",
            true,
        ),
    }
}

fn invalid_device_id() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "valid deviceId required",
        false,
    )
}

fn personal_device_not_found() -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "not_found",
        "desktop device not found",
        false,
    )
}

fn valid_device_name(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.contains(['\0', '\r', '\n'])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VisibilityRequest {
    visible: Option<bool>,
}

async fn set_mobile_visibility(
    State(state): State<PersonalDesktopState>,
    Path((raw_device_id, raw_workspace_id)): Path<(String, String)>,
    client_ip: ClientIp,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let (Ok(device_id), Ok(workspace_id)) = (
        DeviceId::new(raw_device_id),
        WorkspaceId::new(raw_workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid deviceId and workspaceId required",
            false,
        );
    };
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "request payload exceeds limit",
                false,
            );
        }
    };
    let request: VisibilityRequest = match serde_json::from_slice(&bytes) {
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
    let Some(visible) = request.visible else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "visible boolean is required",
            false,
        );
    };
    let desktops = match state.access.accessible_desktops(&user.id, false).await {
        Ok(desktops) => desktops,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve personal desktop access",
                true,
            );
        }
    };
    let allowed = desktops.iter().any(|desktop| {
        desktop.device.device_id == device_id
            && desktop.workspaces.iter().any(|workspace| {
                workspace.id == workspace_id.as_str() && !workspace.scopes.is_empty()
            })
    });
    if !allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "no current access to this desktop workspace",
            false,
        );
    }
    let hidden = match state.access.hidden_workspaces(&user.id).await {
        Ok(hidden) => hidden,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load mobile workspace visibility",
                true,
            );
        }
    };
    let before = !hidden.contains(&(
        device_id.as_str().to_owned(),
        workspace_id.as_str().to_owned(),
    ));
    let now = time::OffsetDateTime::now_utc();
    if state
        .visibility
        .set_workspace_visibility(&user.id, &device_id, &workspace_id, visible, now)
        .await
        .is_err()
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not save mobile workspace visibility",
            true,
        );
    }
    let details = serde_json::to_vec(&json!({
        "deviceId": device_id.as_str(),
        "workspaceId": workspace_id.as_str(),
        "before": {"visible": before},
        "after": {"visible": visible},
    }))
    .expect("visibility audit JSON");
    let _ = state
        .admin
        .audit_with_details(
            "me.mobile_visibility.update",
            &format!("user:{}", user.id.as_str()),
            "success",
            None,
            &client_ip.to_string(),
            Some(details),
        )
        .await;
    json_response(json!({
        "deviceId": device_id.as_str(),
        "workspaceId": workspace_id.as_str(),
        "visible": visible,
        "updatedAt": now.format(&Rfc3339).expect("timestamp"),
    }))
}

#[derive(Clone)]
struct PersonalMobileState {
    admin: AdminService,
    mobile: MobileAuthService,
    revoker: Arc<dyn MobileSessionRevoker>,
    bootstrap_token: SecretString,
}

pub fn personal_mobile_device_router(
    admin: AdminService,
    mobile: MobileAuthService,
    revoker: Arc<dyn MobileSessionRevoker>,
    bootstrap_token: SecretString,
) -> Router {
    Router::new()
        .route("/v1/me/mobile-devices", get(list_mobile_devices))
        .route(
            "/v1/me/mobile-devices/{mobile_device_id}/revoke",
            axum::routing::post(revoke_mobile_device),
        )
        .with_state(PersonalMobileState {
            admin,
            mobile,
            revoker,
            bootstrap_token,
        })
}

async fn list_mobile_devices(
    State(state): State<PersonalMobileState>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    match state.mobile.list_devices_for_user(&user.id).await {
        Ok(devices) => json_response(json!({
            "devices": devices.iter().map(mobile_device_json).collect::<Vec<_>>(),
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load personal mobile devices",
            true,
        ),
    }
}

async fn revoke_mobile_device(
    State(state): State<PersonalMobileState>,
    Path(raw_mobile_device_id): Path<String>,
    client_ip: ClientIp,
    headers: HeaderMap,
) -> Response {
    let user = match authenticate_personal(&state.admin, &state.bootstrap_token, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Ok(mobile_device_id) = MobileDeviceId::new(raw_mobile_device_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid mobileDeviceId required",
            false,
        );
    };
    match state
        .revoker
        .revoke_device_for_user(&user.id, &mobile_device_id)
        .await
    {
        Ok(true) => {
            audit_management(
                &state.admin,
                &user,
                "me.mobile_device.revoke",
                &client_ip.to_string(),
            )
            .await;
            json_response(json!({"status": "revoked"}))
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
            "could not revoke personal mobile device",
            true,
        ),
    }
}
