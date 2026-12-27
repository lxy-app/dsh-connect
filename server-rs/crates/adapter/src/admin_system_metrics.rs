use std::sync::Arc;

use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{AdminService, ProcessMetricsReading, ProcessMetricsSource};
use dsh_connect_protocol::{AdminSystemMetrics, AdminSystemMetricsStatus};
use time::format_description::well_known::Rfc3339;

use crate::admin::{authenticate_write, error_response};

pub const ADMIN_SYSTEM_METRICS_PATH: &str = "/v1/admin/system-metrics";

const UNAVAILABLE_MESSAGE: &str = "process metrics are temporarily unavailable";

#[derive(Clone)]
struct AdminSystemMetricsState {
    admin: AdminService,
    source: Arc<dyn ProcessMetricsSource>,
}

/// `GET /v1/admin/system-metrics` router (Rust Server extension).
///
/// `source` is a narrow cached-state port; handlers never trigger sampling or
/// probe PostgreSQL. Pass `handle.reader()` from `ProcessMetricsSamplerHandle`.
pub fn admin_system_metrics_router(
    admin: AdminService,
    source: impl ProcessMetricsSource + 'static,
) -> Router {
    Router::new()
        .route(ADMIN_SYSTEM_METRICS_PATH, get(admin_system_metrics))
        .with_state(AdminSystemMetricsState {
            admin,
            source: Arc::new(source),
        })
}

fn metrics_unavailable_response() -> Response {
    error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "metrics_unavailable",
        UNAVAILABLE_MESSAGE,
        true,
    )
}

async fn admin_system_metrics(
    State(state): State<AdminSystemMetricsState>,
    headers: HeaderMap,
) -> Response {
    // Reuse write-level RBAC: Owner/Admin and bootstrap token; Auditor/Member get 403.
    if let Err(response) = authenticate_write(&state.admin, &headers).await {
        return response;
    }
    let ProcessMetricsReading::Available(snapshot) = state.source.current_metrics() else {
        return metrics_unavailable_response();
    };
    if !snapshot.is_consistent() {
        return metrics_unavailable_response();
    }
    let (Ok(sampled_at), Ok(process_started_at)) = (
        snapshot.sampled_at.format(&Rfc3339),
        snapshot.process_started_at.format(&Rfc3339),
    ) else {
        return metrics_unavailable_response();
    };
    let status = if snapshot.is_warming_up() {
        AdminSystemMetricsStatus::WarmingUp
    } else {
        AdminSystemMetricsStatus::Ok
    };
    let dto = AdminSystemMetrics {
        status,
        sampled_at,
        sample_window_ms: snapshot.sample_window_ms,
        process_started_at,
        uptime_seconds: snapshot.uptime_seconds(),
        cpu_usage_percent: snapshot.cpu_usage_percent,
        logical_cpu_count: snapshot.logical_cpu_count,
        memory_rss_bytes: snapshot.memory_rss_bytes,
        thread_count: snapshot.thread_count,
    };
    // Serialize the DTO directly (instead of via serde_json::Value) so f32 CPU values
    // keep their compact shortest representation rather than widening to f64.
    // Same 200 bare JSON + `Cache-Control: no-store` behavior as `json_response`.
    let mut response = (StatusCode::OK, axum::Json(dto)).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use async_trait::async_trait;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode, header},
    };
    use dsh_connect_app::{
        AdminError, AdminService, AdminStore, AdminUser, ApprovalPolicy, AuditEntry, AuditOverview,
        AuditPage, AuditQuery, CreateUserInput, ProcessMetricsReading, ProcessMetricsSnapshot,
        ProcessMetricsSource, UpdateUserInput, UserUpdateOutcome,
    };
    use dsh_connect_domain::{DeviceId, Role, UserId};
    use secrecy::SecretString;
    use serde_json::{Value, json};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    use super::admin_system_metrics_router;

    const BOOTSTRAP: &str = "metrics-bootstrap";
    const SESSION_TOKEN: &str = "adm-session-token";

    struct RoleStore {
        role: Option<Role>,
    }

    #[async_trait]
    impl AdminStore for RoleStore {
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
            token_hash: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminUser>, AdminError> {
            let Some(role) = self.role else {
                return Ok(None);
            };
            let expected_hash = hash_for_test(SESSION_TOKEN);
            if token_hash != expected_hash {
                return Ok(None);
            }
            Ok(Some(AdminUser {
                id: UserId::new("usr_metrics").expect("user id"),
                email: "metrics@example.test".to_owned(),
                display_name: "Metrics User".to_owned(),
                role,
                status: "active".to_owned(),
                last_login_at: None,
                created_at: OffsetDateTime::UNIX_EPOCH,
                updated_at: OffsetDateTime::UNIX_EPOCH,
            }))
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

    // Same SHA-256 lowercase hex digest as `AdminService::hash_token`.
    fn hash_for_test(token: &str) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(token.as_bytes()))
    }

    struct FakeMetricsSource {
        reading: Mutex<ProcessMetricsReading>,
        reads: AtomicUsize,
    }

    impl FakeMetricsSource {
        fn new(reading: ProcessMetricsReading) -> Self {
            Self {
                reading: Mutex::new(reading),
                reads: AtomicUsize::new(0),
            }
        }

        fn set(&self, reading: ProcessMetricsReading) {
            *self.reading.lock().expect("reading lock") = reading;
        }
    }

    impl ProcessMetricsSource for FakeMetricsSource {
        fn current_metrics(&self) -> ProcessMetricsReading {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.reading.lock().expect("reading lock").clone()
        }
    }

    fn ok_snapshot() -> ProcessMetricsSnapshot {
        let started = OffsetDateTime::parse(
            "2026-12-21T00:16:42Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("started");
        let sampled = OffsetDateTime::parse(
            "2026-12-27T04:34:08Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("sampled");
        ProcessMetricsSnapshot {
            sampled_at: sampled,
            process_started_at: started,
            cpu_usage_percent: Some(3.8),
            logical_cpu_count: 8,
            memory_rss_bytes: 90_602_291,
            thread_count: Some(16),
            sample_window_ms: Some(5_003),
        }
    }

    fn warming_up_snapshot() -> ProcessMetricsSnapshot {
        ProcessMetricsSnapshot {
            sampled_at: OffsetDateTime::parse(
                "2026-12-27T04:34:08Z",
                &time::format_description::well_known::Rfc3339,
            )
            .expect("sampled"),
            process_started_at: OffsetDateTime::parse(
                "2026-12-27T04:34:03Z",
                &time::format_description::well_known::Rfc3339,
            )
            .expect("started"),
            cpu_usage_percent: None,
            logical_cpu_count: 8,
            memory_rss_bytes: 90_177_536,
            thread_count: Some(16),
            sample_window_ms: None,
        }
    }

    fn router_with_role(role: Option<Role>, source: Arc<FakeMetricsSource>) -> Router {
        let admin = AdminService::new_with_bootstrap(
            Arc::new(RoleStore { role }),
            SecretString::from(BOOTSTRAP),
        );
        admin_system_metrics_router(admin, source)
    }

    struct RawResponse {
        status: StatusCode,
        cache_control: Option<String>,
        content_type: Option<String>,
        body_text: String,
        json: Value,
    }

    async fn get_metrics(router: Router, token: Option<&str>) -> RawResponse {
        let mut builder = Request::builder()
            .method("GET")
            .uri("/v1/admin/system-metrics");
        if let Some(token) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let response = router
            .oneshot(builder.body(Body::empty()).expect("request"))
            .await
            .expect("router response");
        let status = response.status();
        let cache_control = response
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let bytes = to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("body bytes");
        let body_text = String::from_utf8(bytes.to_vec()).expect("utf8 body");
        let json = serde_json::from_str(&body_text).unwrap_or(Value::Null);
        RawResponse {
            status,
            cache_control,
            content_type,
            body_text,
            json,
        }
    }

    #[tokio::test]
    async fn returns_bare_ok_json_with_no_store_for_owner_admin_and_bootstrap() {
        let source = Arc::new(FakeMetricsSource::new(ProcessMetricsReading::Available(
            ok_snapshot(),
        )));
        for token in [BOOTSTRAP, SESSION_TOKEN] {
            let router = router_with_role(Some(Role::Owner), source.clone());
            let response = get_metrics(router, Some(token)).await;
            assert_eq!(response.status, StatusCode::OK, "{}", response.body_text);
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
            assert_eq!(response.content_type.as_deref(), Some("application/json"));
            assert_eq!(
                response.json,
                json!({
                    "status": "ok",
                    "sampledAt": "2026-12-27T04:34:08Z",
                    "sampleWindowMs": 5003,
                    "processStartedAt": "2026-12-21T00:16:42Z",
                    "uptimeSeconds": 533846,
                    "cpuUsagePercent": 3.8,
                    "logicalCpuCount": 8,
                    "memoryRssBytes": 90602291,
                    "threadCount": 16,
                })
            );
        }
        for role in [Role::Admin] {
            let router = router_with_role(Some(role), source.clone());
            let response = get_metrics(router, Some(SESSION_TOKEN)).await;
            assert_eq!(response.status, StatusCode::OK, "{}", response.body_text);
            assert_eq!(response.json["status"], "ok");
        }
    }

    #[tokio::test]
    async fn warming_up_and_null_thread_count_preserve_status_invariants() {
        let mut warming = warming_up_snapshot();
        warming.thread_count = None;
        let source = Arc::new(FakeMetricsSource::new(ProcessMetricsReading::Available(
            warming,
        )));
        let response = get_metrics(
            router_with_role(Some(Role::Owner), source.clone()),
            Some(SESSION_TOKEN),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.json["status"], "warming_up");
        assert_eq!(response.json["cpuUsagePercent"], Value::Null);
        assert_eq!(response.json["sampleWindowMs"], Value::Null);
        assert_eq!(response.json["threadCount"], Value::Null);
        assert_eq!(response.json["memoryRssBytes"], 90_177_536);
        assert_eq!(response.json["uptimeSeconds"], 5);

        let mut ok_null_threads = ok_snapshot();
        ok_null_threads.thread_count = None;
        source.set(ProcessMetricsReading::Available(ok_null_threads));
        let response = get_metrics(
            router_with_role(Some(Role::Owner), source.clone()),
            Some(SESSION_TOKEN),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.json["status"], "ok");
        assert_eq!(response.json["threadCount"], Value::Null);
        assert_eq!(response.json["cpuUsagePercent"], 3.8);
    }

    #[tokio::test]
    async fn enforces_401_for_missing_wrong_mobile_device_tokens_and_403_for_auditor_member() {
        let source = Arc::new(FakeMetricsSource::new(ProcessMetricsReading::Available(
            ok_snapshot(),
        )));
        let owner_router = router_with_role(Some(Role::Owner), source.clone());

        for token in [
            None,
            Some("wrong-token"),
            Some("mobile-access-token"),
            Some("connector-device-token"),
        ] {
            let response = get_metrics(owner_router.clone(), token).await;
            // Owner router has a known session_user only for SESSION_TOKEN; any other
            // non-bootstrap token is absent from admin_sessions -> 401.
            assert_eq!(
                response.status,
                StatusCode::UNAUTHORIZED,
                "{}",
                response.body_text
            );
            assert_eq!(response.json["v"], 1);
            assert_eq!(response.json["error"]["code"], "unauthorized");
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        }

        // Simulate tokens that are valid mobile/connector credentials but unknown to
        // admin_sessions (store lookup returns None).
        let no_admin_session = router_with_role(None, source.clone());
        for token in [
            "wrong-token",
            "mobile-access-token",
            "connector-device-token",
        ] {
            let response = get_metrics(no_admin_session.clone(), Some(token)).await;
            assert_eq!(response.status, StatusCode::UNAUTHORIZED);
            assert_eq!(response.json["error"]["code"], "unauthorized");
        }

        for role in [Role::Auditor, Role::Member] {
            let router = router_with_role(Some(role), source.clone());
            let response = get_metrics(router, Some(SESSION_TOKEN)).await;
            assert_eq!(response.status, StatusCode::FORBIDDEN);
            assert_eq!(response.json["error"]["code"], "forbidden");
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        }

        assert_eq!(
            source.reads.load(Ordering::SeqCst),
            0,
            "unauthorized/forbidden requests must not read metrics source"
        );
    }

    #[tokio::test]
    async fn maps_unavailable_and_inconsistent_snapshots_to_503_without_internal_details() {
        let source = Arc::new(FakeMetricsSource::new(ProcessMetricsReading::Unavailable));
        let router = router_with_role(Some(Role::Owner), source.clone());
        let response = get_metrics(router, Some(BOOTSTRAP)).await;
        assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.json["v"], 1);
        assert_eq!(response.json["error"]["code"], "metrics_unavailable");
        assert_eq!(response.json["error"]["retryable"], true);
        assert_eq!(
            response.json["error"]["message"],
            "process metrics are temporarily unavailable"
        );
        assert!(response.json["error"].get("details").is_none());
        assert_eq!(
            response
                .json
                .as_object()
                .expect("error envelope object")
                .len(),
            2
        );

        let base = ok_snapshot();
        let mut variants = Vec::new();
        let mut v = base.clone();
        v.cpu_usage_percent = Some(f32::NAN);
        variants.push(v);
        let mut v = base.clone();
        v.cpu_usage_percent = Some(f32::INFINITY);
        variants.push(v);
        let mut v = base.clone();
        v.cpu_usage_percent = None;
        variants.push(v);
        let mut v = base.clone();
        v.sample_window_ms = None;
        variants.push(v);
        let mut v = base.clone();
        v.sample_window_ms = Some(0);
        variants.push(v);
        let mut v = base;
        v.logical_cpu_count = 0;
        variants.push(v);

        for snapshot in variants {
            source.set(ProcessMetricsReading::Available(snapshot));
            let response = get_metrics(
                router_with_role(Some(Role::Owner), source.clone()),
                Some(SESSION_TOKEN),
            )
            .await;
            assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(response.json["error"]["code"], "metrics_unavailable");
            assert!(!response.body_text.contains("NaN"));
        }
    }

    #[tokio::test]
    async fn concurrent_readers_share_cached_snapshot_without_waiting() {
        let source = Arc::new(FakeMetricsSource::new(ProcessMetricsReading::Available(
            ok_snapshot(),
        )));
        let router = router_with_role(Some(Role::Owner), source.clone());
        let handles = (0..16)
            .map(|_| {
                let router = router.clone();
                tokio::spawn(async move { get_metrics(router, Some(SESSION_TOKEN)).await.status })
            })
            .collect::<Vec<_>>();
        for handle in handles {
            assert_eq!(handle.await.expect("join"), StatusCode::OK);
        }
        assert_eq!(source.reads.load(Ordering::SeqCst), 16);
    }
}
