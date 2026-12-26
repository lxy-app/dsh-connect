use std::sync::Arc;

use axum::{
    Router,
    extract::State,
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{AdminDevice, DeviceStore, PairingService};
use dsh_connect_protocol::DesktopCodeResponse;
use secrecy::{ExposeSecret, SecretString};
use serde_json::{Value, json};
use time::format_description::well_known::Rfc3339;

use crate::admin::{error_response, json_response};

#[derive(Clone)]
struct BootstrapState {
    pairing: PairingService,
    token: SecretString,
    server_url: String,
}

#[derive(Clone)]
struct BootstrapDeviceState {
    devices: Arc<dyn DeviceStore>,
    token: SecretString,
}

pub fn bootstrap_pairing_router(
    pairing: PairingService,
    token: SecretString,
    server_url: String,
) -> Router {
    Router::new()
        .route("/v1/pairing/desktop-codes", post(create_pairing_code))
        .with_state(BootstrapState {
            pairing,
            token,
            server_url,
        })
}

pub fn bootstrap_device_router(devices: Arc<dyn DeviceStore>, token: SecretString) -> Router {
    Router::new()
        .route("/v1/devices", get(list_devices))
        .with_state(BootstrapDeviceState { devices, token })
}

async fn create_pairing_code(State(state): State<BootstrapState>, headers: HeaderMap) -> Response {
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return bootstrap_unauthorized();
    }
    match state.pairing.create_code().await {
        Ok(code) => {
            let expires_at = code.expires_at.format(&Rfc3339).expect("timestamp");
            let response = DesktopCodeResponse {
                code: code.code,
                expires_at,
                server_url: state.server_url,
            };
            let mut response = (StatusCode::CREATED, axum::Json(response)).into_response();
            response
                .headers_mut()
                .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
            response
        }
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not create pairing code",
            true,
        ),
    }
}

async fn list_devices(State(state): State<BootstrapDeviceState>, headers: HeaderMap) -> Response {
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return bootstrap_unauthorized();
    }
    match state.devices.list().await {
        Ok(devices) => json_response(json!({
            "devices": devices.iter().map(bootstrap_device_json).collect::<Vec<_>>()
        })),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load devices",
            true,
        ),
    }
}

pub(crate) fn bootstrap_device_json(device: &AdminDevice) -> Value {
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
                value["mobileVisible"] = Value::Bool(visible);
            }
            value
        }).collect::<Vec<_>>(),
        "scopes": device.scopes,
        "createdAt": device.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": device.updated_at.format(&Rfc3339).expect("timestamp"),
    });
    if let Some(owner_user_id) = device.owner_user_id.as_ref().filter(|id| !id.is_empty()) {
        value["ownerUserId"] = Value::String(owner_user_id.clone());
    }
    if let Some(last_seen_at) = device.last_seen_at {
        value["lastSeenAt"] = json!(last_seen_at.format(&Rfc3339).expect("timestamp"));
    }
    value
}

fn bootstrap_unauthorized() -> Response {
    error_response(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "valid bootstrap bearer token required",
        false,
    )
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
