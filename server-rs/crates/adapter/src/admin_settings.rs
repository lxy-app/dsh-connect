use std::{sync::Arc, time::Duration};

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
    /// Build-time Rust toolchain version injected by `main` from
    /// `DSH_CONNECT_BUILD_RUSTC` (for example `"rustc 1.100.1"`).
    /// Reported in the legacy wire slot `goVersion` for compatibility.
    pub rust_version: String,
}

/// Effective runtime limits reported by `GET /v1/admin/settings`.
///
/// Defaults match Go and the default `AttachmentService` / `MobileAuthService`
/// configuration so callers using `admin_settings_router` keep prior output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdminSettingsLimits {
    pub mobile_access_token_ttl: Duration,
    pub max_attachment_bytes: usize,
    pub attachment_ttl: Duration,
}

impl Default for AdminSettingsLimits {
    fn default() -> Self {
        Self {
            mobile_access_token_ttl: Duration::from_secs(15 * 60),
            max_attachment_bytes: 20 * 1024 * 1024,
            attachment_ttl: Duration::from_secs(7 * 24 * 60 * 60),
        }
    }
}

#[derive(Clone)]
struct AdminSettingsState {
    admin: AdminService,
    config: AdminSettingsConfig,
    limits: AdminSettingsLimits,
    store: Arc<dyn AdminSettingsStore>,
}

pub fn admin_settings_router(
    admin: AdminService,
    config: AdminSettingsConfig,
    store: Arc<dyn AdminSettingsStore>,
) -> Router {
    admin_settings_router_with_limits(admin, config, AdminSettingsLimits::default(), store)
}

pub fn admin_settings_router_with_limits(
    admin: AdminService,
    config: AdminSettingsConfig,
    limits: AdminSettingsLimits,
    store: Arc<dyn AdminSettingsStore>,
) -> Router {
    Router::new()
        .route("/v1/admin/settings", get(admin_settings))
        .with_state(AdminSettingsState {
            admin,
            config,
            limits,
            store,
        })
}

fn duration_seconds(value: Duration) -> i64 {
    i64::try_from(value.as_secs()).unwrap_or(i64::MAX)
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
            mobile_access_token_ttl_seconds: duration_seconds(state.limits.mobile_access_token_ttl),
            admin_session_ttl_seconds: 43_200,
            command_timeout_seconds: 15,
            attachments_mode: state.config.attachments_mode,
            max_attachment_bytes: state.limits.max_attachment_bytes,
            attachment_ttl_seconds: duration_seconds(state.limits.attachment_ttl),
            go_version: state.config.rust_version.clone(),
            database_dialect: "postgres".to_owned(),
            database_connected,
            generated_at,
        })
        .expect("runtime settings serialize"),
    )
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::{
        AdminSettingsConfig, AdminSettingsLimits, admin_settings_router,
        admin_settings_router_with_limits,
    };
    use async_trait::async_trait;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode, header::AUTHORIZATION},
    };
    use dsh_connect_app::{
        AdminError, AdminService, AdminSettingsStore, AdminStore, AdminUser, ApprovalPolicy,
        AuditEntry, AuditOverview, AuditPage, AuditQuery, CreateUserInput, UpdateUserInput,
        UserUpdateOutcome,
    };
    use dsh_connect_domain::{DeviceId, UserId};
    use secrecy::SecretString;
    use serde_json::Value;
    use std::{sync::Arc, time::Duration};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    struct UnusedAdminStore;

    #[async_trait]
    impl AdminStore for UnusedAdminStore {
        async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError> {
            Err(AdminError::Internal)
        }
        async fn user_for_login(&self, _: &str) -> Result<Option<(AdminUser, String)>, AdminError> {
            Err(AdminError::Internal)
        }
        async fn create_session(
            &self,
            _: &str,
            _: &str,
            _: &UserId,
            _: OffsetDateTime,
            _: &str,
            _: &str,
        ) -> Result<(), AdminError> {
            Err(AdminError::Internal)
        }
        async fn session_user(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminUser>, AdminError> {
            Ok(None)
        }
        async fn revoke_session(&self, _: &str, _: OffsetDateTime) -> Result<bool, AdminError> {
            Ok(false)
        }
        async fn append_audit(&self, _: &AuditEntry) -> Result<(), AdminError> {
            Ok(())
        }
        async fn audit_page(&self, _: &AuditQuery) -> Result<AuditPage, AdminError> {
            Err(AdminError::Internal)
        }
        async fn audit_overview(&self) -> Result<AuditOverview, AdminError> {
            Err(AdminError::Internal)
        }
        async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
            Ok(None)
        }
        async fn update_approval_policy(
            &self,
            _: i64,
            _: Option<bool>,
            _: Option<i32>,
        ) -> Result<ApprovalPolicy, AdminError> {
            Err(AdminError::Internal)
        }
        async fn create_user(
            &self,
            _: &UserId,
            _: CreateUserInput,
        ) -> Result<AdminUser, AdminError> {
            Err(AdminError::Internal)
        }
        async fn update_user(
            &self,
            _: &UserId,
            _: UpdateUserInput,
            _: bool,
        ) -> Result<UserUpdateOutcome, AdminError> {
            Err(AdminError::Internal)
        }
        async fn delete_user(&self, _: &UserId) -> Result<Vec<DeviceId>, AdminError> {
            Err(AdminError::Internal)
        }
    }

    struct FakeSettingsStore(bool);

    #[async_trait]
    impl AdminSettingsStore for FakeSettingsStore {
        async fn database_connected(&self) -> bool {
            self.0
        }
    }

    fn config() -> AdminSettingsConfig {
        AdminSettingsConfig {
            server_url: "https://connect.example.test".to_owned(),
            attachments_mode: "readwrite".to_owned(),
            rust_version: "rustc 1.99.0".to_owned(),
        }
    }

    fn router_with_default_limits() -> Router {
        admin_settings_router(
            AdminService::new_with_bootstrap(
                Arc::new(UnusedAdminStore),
                SecretString::from("settings-bootstrap"),
            ),
            config(),
            Arc::new(FakeSettingsStore(true)),
        )
    }

    async fn get_settings(router: Router, token: &str) -> (StatusCode, Value) {
        let response = router
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/admin/settings")
                    .header(AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("response body");
        let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json)
    }

    #[tokio::test]
    async fn default_router_keeps_existing_go_compatible_values() {
        let (status, settings) =
            get_settings(router_with_default_limits(), "settings-bootstrap").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(settings["serverUrl"], "https://connect.example.test");
        assert_eq!(settings["pairingCodeTTLSeconds"], 600);
        assert_eq!(settings["mobileAccessTokenTTLSeconds"], 900);
        assert_eq!(settings["adminSessionTTLSeconds"], 43200);
        assert_eq!(settings["commandTimeoutSeconds"], 15);
        assert_eq!(settings["attachmentsMode"], "readwrite");
        assert_eq!(settings["maxAttachmentBytes"], 20 * 1024 * 1024);
        assert_eq!(settings["attachmentTTLSeconds"], 604_800);
        assert_eq!(settings["goVersion"], "rustc 1.99.0");
        assert_eq!(settings["databaseConnected"], true);

        let (unauthorized, _) = get_settings(router_with_default_limits(), "wrong").await;
        assert_eq!(unauthorized, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn configured_limits_are_reported_instead_of_hardcoded_values() {
        let router = admin_settings_router_with_limits(
            AdminService::new_with_bootstrap(
                Arc::new(UnusedAdminStore),
                SecretString::from("settings-bootstrap"),
            ),
            config(),
            AdminSettingsLimits {
                mobile_access_token_ttl: Duration::from_secs(17 * 60),
                max_attachment_bytes: 123_456,
                attachment_ttl: Duration::from_secs(49 * 60 * 60),
            },
            Arc::new(FakeSettingsStore(false)),
        );
        let (status, settings) = get_settings(router, "settings-bootstrap").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(settings["mobileAccessTokenTTLSeconds"], 17 * 60);
        assert_eq!(settings["maxAttachmentBytes"], 123_456);
        assert_eq!(settings["attachmentTTLSeconds"], 49 * 60 * 60);
        assert_eq!(settings["databaseConnected"], false);
    }
}
