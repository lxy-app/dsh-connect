use std::{collections::HashMap, sync::Arc};

use axum::{
    Router,
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{AdminService, DeviceStore};
use dsh_connect_protocol::{
    AdminInteractionDetail, AdminInteractionListResponse, InteractionRequestData,
};

use crate::{
    admin::{authenticate_read, error_response, json_response},
    interactions::InteractionService,
};

#[derive(Clone)]
struct AdminInteractionState {
    admin: AdminService,
    interactions: InteractionService,
    devices: Arc<dyn DeviceStore>,
}

pub fn admin_interaction_router(
    admin: AdminService,
    interactions: InteractionService,
    devices: Arc<dyn DeviceStore>,
) -> Router {
    Router::new()
        .route("/v1/admin/interactions", get(list_admin_interactions))
        .with_state(AdminInteractionState {
            admin,
            interactions,
            devices,
        })
}

async fn list_admin_interactions(
    State(state): State<AdminInteractionState>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    let devices = match state.devices.list().await {
        Ok(devices) => devices,
        Err(_) => {
            return error_response(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load devices",
                true,
            );
        }
    };
    let device_names: HashMap<String, String> = devices
        .into_iter()
        .map(|device| (device.device_id.as_str().to_owned(), device.device_name))
        .collect();
    let interactions = state
        .interactions
        .admin_list()
        .into_iter()
        .map(|data| {
            let device_name = device_names
                .get(&data.device_id)
                .cloned()
                .unwrap_or_default();
            interaction_json(data, device_name)
        })
        .collect::<Vec<_>>();
    json_response(
        serde_json::to_value(AdminInteractionListResponse { interactions })
            .expect("admin interactions serialize"),
    )
    .into_response()
}

fn interaction_json(data: InteractionRequestData, device_name: String) -> AdminInteractionDetail {
    AdminInteractionDetail {
        interaction_id: data.interaction_id,
        kind: data.kind,
        title: data.title,
        tool_name: data.tool_name,
        reason: data.reason,
        call_id: data.call_id,
        questions: data.questions,
        device_id: data.device_id,
        device_name,
        session_id: data.session_id,
        workspace_id: data.workspace_id,
        workspace_name: data.workspace_name,
        created_at: data.created_at,
        expires_at: data.expires_at,
    }
}
