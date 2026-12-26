use std::sync::Arc;

use axum::{
    Router,
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{AdminService, AdminSettingsStore};
use dsh_connect_protocol::AdminRuntimeSettings;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::admin::{authenticate_write, error_response, json_response};

#[derive(Clone)]
pub struct AdminSettingsConfig {
    pub server_url: String,
    pub attachments_mode: String,
}

#[derive(Clone)]
struct AdminSettingsState {
    admin: AdminService,
    config: AdminSettingsConfig,
    store: Arc<dyn AdminSettingsStore>,
}

pub fn admin_settings_router(
    admin: AdminService,
    config: AdminSettingsConfig,
    store: Arc<dyn AdminSettingsStore>,
) -> Router {
    Router::new()
        .route("/v1/admin/settings", get(admin_settings))
        .with_state(AdminSettingsState {
            admin,
            config,
            store,
        })
}

async fn admin_settings(State(state): State<AdminSettingsState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate_write(&state.admin, &headers).await {
        return response;
    }
    let database_connected = state.store.database_connected().await;
    let generated_at = match OffsetDateTime::now_utc().format(&Rfc3339) {
        Ok(value) => value,
        Err(_) => {
            return error_response(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not format settings timestamp",
                true,
            );
        }
    };
    json_response(
        serde_json::to_value(AdminRuntimeSettings {
            server_url: state.config.server_url,
            pairing_code_ttl_seconds: 600,
            mobile_access_token_ttl_seconds: 900,
            admin_session_ttl_seconds: 43_200,
            command_timeout_seconds: 15,
            attachments_mode: state.config.attachments_mode,
            max_attachment_bytes: 20 * 1024 * 1024,
            attachment_ttl_seconds: 7 * 24 * 60 * 60,
            go_version: "rustc 1.100.1".to_owned(),
            database_dialect: "postgres".to_owned(),
            database_connected,
            generated_at,
        })
        .expect("runtime settings serialize"),
    )
    .into_response()
}
