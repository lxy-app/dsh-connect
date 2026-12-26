use std::net::SocketAddr;

use axum::{
    Router,
    body::Bytes,
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::{patch, post},
};
use dsh_connect_app::{
    AdminService, CreateUserInput, PromptRevocationGate, RevocationRegistry, UpdateUserInput,
};
use dsh_connect_domain::{DeviceId, Role, UserId};
use serde::Deserialize;

use crate::{
    admin::{
        admin_error, audit_management, authenticate_owner, authenticate_write, error_response,
        json_response, user_json,
    },
    connector::ConnectorHub,
    event_hub::EventHub,
    speech::SpeechService,
};

#[derive(Clone)]
struct AdminUserState {
    admin: AdminService,
    events: RevocationRegistry,
    speech: SpeechService,
    follow_events: EventHub,
    hub: ConnectorHub,
    gate: PromptRevocationGate,
}

pub fn admin_user_router(
    admin: AdminService,
    events: RevocationRegistry,
    speech: SpeechService,
    follow_events: EventHub,
    hub: ConnectorHub,
    gate: PromptRevocationGate,
) -> Router {
    Router::new()
        .route("/v1/admin/users", post(create_user))
        .route(
            "/v1/admin/users/{user_id}",
            patch(update_user).delete(delete_user),
        )
        .with_state(AdminUserState {
            admin,
            events,
            speech,
            follow_events,
            hub,
            gate,
        })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateUserRequest {
    email: String,
    display_name: String,
    password: String,
    role: Option<String>,
}

async fn create_user(
    State(state): State<AdminUserState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate_write(&state.admin, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: CreateUserRequest = match serde_json::from_slice(&body) {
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
    let role = match request
        .role
        .as_deref()
        .filter(|role| !role.is_empty())
        .unwrap_or("member")
        .parse::<Role>()
    {
        Ok(role) => role,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "unknown role",
                false,
            );
        }
    };
    match state
        .admin
        .create_user(
            &actor,
            CreateUserInput {
                email: request.email,
                display_name: request.display_name,
                password: request.password,
                role,
            },
        )
        .await
    {
        Ok(user) => {
            audit_management(
                &state.admin,
                &actor,
                "admin.user.create",
                &address.ip().to_string(),
            )
            .await;
            let mut response = (StatusCode::CREATED, axum::Json(user_json(&user))).into_response();
            response
                .headers_mut()
                .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
            response
        }
        Err(error) => admin_error(error),
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateUserRequest {
    display_name: Option<String>,
    role: Option<String>,
    status: Option<String>,
    password: Option<String>,
}

async fn update_user(
    State(state): State<AdminUserState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate_write(&state.admin, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let Ok(user_id) = UserId::new(user_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid userId required",
            false,
        );
    };
    let request: UpdateUserRequest = match serde_json::from_slice(&body) {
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
    let role = match request.role.as_deref().map(str::parse::<Role>).transpose() {
        Ok(role) => role,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "unknown role",
                false,
            );
        }
    };
    let disabling = request.status.as_deref() == Some("disabled");
    let revocation_guard = if disabling {
        Some(state.gate.lock_revocation().await)
    } else {
        None
    };
    match state
        .admin
        .update_user(
            &actor,
            &user_id,
            UpdateUserInput {
                display_name: request.display_name,
                role,
                status: request.status,
                password: request.password,
            },
        )
        .await
    {
        Ok(outcome) => {
            if disabling {
                revoke_user_resources(
                    &state,
                    &user_id,
                    outcome.owned_device_ids,
                    revocation_guard.expect("revocation guard"),
                )
                .await;
            }
            audit_management(
                &state.admin,
                &actor,
                "admin.user.update",
                &address.ip().to_string(),
            )
            .await;
            json_response(user_json(&outcome.user))
        }
        Err(error) => {
            drop(revocation_guard);
            admin_error(error)
        }
    }
}

async fn delete_user(
    State(state): State<AdminUserState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate_owner(&state.admin, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let Ok(user_id) = UserId::new(user_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid userId required",
            false,
        );
    };
    let revocation_guard = state.gate.lock_revocation().await;
    match state.admin.delete_user(&user_id).await {
        Ok(device_ids) => {
            revoke_user_resources(&state, &user_id, device_ids, revocation_guard).await;
            audit_management(
                &state.admin,
                &actor,
                "admin.user.delete",
                &address.ip().to_string(),
            )
            .await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(error) => {
            drop(revocation_guard);
            admin_error(error)
        }
    }
}

async fn revoke_user_resources(
    state: &AdminUserState,
    user_id: &UserId,
    device_ids: Vec<DeviceId>,
    revocation_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
) {
    drop(revocation_guard);
    state.speech.revoke_user(user_id).await;
    for device_id in &device_ids {
        state.speech.revoke_device(device_id).await;
    }
    state.events.close_user(user_id);
    for device_id in &device_ids {
        state.events.close_desktop(device_id);
        state.follow_events.close_device(device_id);
    }
    for device_id in device_ids {
        if let Some(transport) = state.hub.get(&device_id) {
            transport.close().await;
        }
    }
}
