use std::sync::Arc;

use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{
    AdminService, PreviewWorkerMetricsOutcome, PreviewWorkerMetricsSnapshot,
    PreviewWorkerMetricsSource,
};
use dsh_connect_protocol::{PreviewWorkerMetrics, PreviewWorkerMetricsStatus};
use serde_json::json;
use time::format_description::well_known::Rfc3339;

use crate::admin::{authenticate_write, error_response, json_response};

pub const ADMIN_PREVIEW_WORKER_METRICS_PATH: &str = "/v1/admin/preview-worker/metrics";

const UNAVAILABLE_MESSAGE: &str = "preview Worker metrics are temporarily unavailable";
const MAX_WORKER_VERSION_LEN: usize = 64;

#[derive(Clone)]
struct AdminPreviewWorkerMetricsState {
    admin: AdminService,
    source: Arc<dyn PreviewWorkerMetricsSource>,
}

/// `GET /v1/admin/preview-worker/metrics` router (Rust Server extension).
///
/// `source` is a narrow application port implemented by infrastructure's
/// `PreviewService`; handlers never build reqwest clients or import infrastructure.
pub fn admin_preview_worker_metrics_router(
    admin: AdminService,
    source: Arc<dyn PreviewWorkerMetricsSource>,
) -> Router {
    Router::new()
        .route(
            ADMIN_PREVIEW_WORKER_METRICS_PATH,
            get(admin_preview_worker_metrics),
        )
        .with_state(AdminPreviewWorkerMetricsState { admin, source })
}

fn metrics_unavailable_response() -> Response {
    error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "preview_worker_metrics_unavailable",
        UNAVAILABLE_MESSAGE,
        true,
    )
}

async fn admin_preview_worker_metrics(
    State(state): State<AdminPreviewWorkerMetricsState>,
    headers: HeaderMap,
) -> Response {
    // Owner/Admin and bootstrap token pass; Auditor/Member get 403. Must run before
    // touching the upstream Worker so bad Admin tokens never reach it.
    if let Err(response) = authenticate_write(&state.admin, &headers).await {
        return response;
    }
    match state.source.load_preview_worker_metrics().await {
        Ok(PreviewWorkerMetricsOutcome::Available(snapshot)) => available_response(snapshot),
        Ok(PreviewWorkerMetricsOutcome::NotConfigured) => {
            json_response(json!({ "status": "not_configured" }))
        }
        Ok(PreviewWorkerMetricsOutcome::Unsupported) => {
            json_response(json!({ "status": "unsupported" }))
        }
        Err(_) => metrics_unavailable_response(),
    }
}

fn available_response(snapshot: PreviewWorkerMetricsSnapshot) -> Response {
    if snapshot.max_concurrency == 0
        || snapshot.active_jobs > snapshot.max_concurrency
        || !snapshot.process.is_consistent()
        || snapshot.worker_version.trim().is_empty()
        || snapshot.worker_version.chars().count() > MAX_WORKER_VERSION_LEN
        || snapshot.worker_version.chars().any(char::is_control)
    {
        return metrics_unavailable_response();
    }
    let (Ok(sampled_at), Ok(process_started_at)) = (
        snapshot.process.sampled_at.format(&Rfc3339),
        snapshot.process.process_started_at.format(&Rfc3339),
    ) else {
        return metrics_unavailable_response();
    };
    let status = if snapshot.process.is_warming_up() {
        PreviewWorkerMetricsStatus::WarmingUp
    } else {
        PreviewWorkerMetricsStatus::Ok
    };
    let dto = PreviewWorkerMetrics {
        status,
        worker_version: snapshot.worker_version,
        sampled_at,
        process_started_at,
        uptime_seconds: snapshot.process.uptime_seconds(),
        cpu_usage_percent: snapshot.process.cpu_usage_percent,
        logical_cpu_count: snapshot.process.logical_cpu_count,
        memory_rss_bytes: snapshot.process.memory_rss_bytes,
        thread_count: snapshot.process.thread_count,
        sample_window_ms: snapshot.process.sample_window_ms,
        active_jobs: snapshot.active_jobs,
        queued_jobs: snapshot.queued_jobs,
        max_concurrency: snapshot.max_concurrency,
    };
    // Serialize the DTO struct directly (never a plain enum with external tags,
    // never a serde_json::Value widening f32 to f64).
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
        AuditPage, AuditQuery, CreateUserInput, PreviewWorkerMetricsOutcome,
        PreviewWorkerMetricsSnapshot, PreviewWorkerMetricsSource, PreviewWorkerMetricsUnavailable,
        ProcessMetricsSnapshot, UpdateUserInput, UserUpdateOutcome,
    };
    use dsh_connect_domain::{DeviceId, Role, UserId};
    use secrecy::SecretString;
    use serde_json::{Value, json};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    use super::{ADMIN_PREVIEW_WORKER_METRICS_PATH, admin_preview_worker_metrics_router};

    const BOOTSTRAP: &str = "preview-metrics-bootstrap";
    const SESSION_TOKEN: &str = "adm-preview-session-token";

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
            if token_hash != hash_for_test(SESSION_TOKEN) {
                return Ok(None);
            }
            Ok(Some(AdminUser {
                id: UserId::new("usr_preview_metrics").expect("user id"),
                email: "preview-metrics@example.test".to_owned(),
                display_name: "Preview Metrics User".to_owned(),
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

    fn hash_for_test(token: &str) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(token.as_bytes()))
    }

    struct FakeWorkerSource {
        outcome: Mutex<Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable>>,
        calls: AtomicUsize,
    }

    impl FakeWorkerSource {
        fn ok(outcome: PreviewWorkerMetricsOutcome) -> Arc<Self> {
            Arc::new(Self {
                outcome: Mutex::new(Ok(outcome)),
                calls: AtomicUsize::new(0),
            })
        }

        fn unavailable() -> Arc<Self> {
            Arc::new(Self {
                outcome: Mutex::new(Err(PreviewWorkerMetricsUnavailable)),
                calls: AtomicUsize::new(0),
            })
        }

        fn set(
            &self,
            outcome: Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable>,
        ) {
            *self.outcome.lock().expect("outcome lock") = outcome;
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl PreviewWorkerMetricsSource for FakeWorkerSource {
        async fn load_preview_worker_metrics(
            &self,
        ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.outcome.lock().expect("outcome lock").clone()
        }
    }

    fn ok_process() -> ProcessMetricsSnapshot {
        ProcessMetricsSnapshot {
            sampled_at: OffsetDateTime::parse(
                "2026-12-27T04:34:08Z",
                &time::format_description::well_known::Rfc3339,
            )
            .expect("sampled"),
            process_started_at: OffsetDateTime::parse(
                "2026-12-24T20:16:42Z",
                &time::format_description::well_known::Rfc3339,
            )
            .expect("started"),
            cpu_usage_percent: Some(6.4),
            logical_cpu_count: 8,
            memory_rss_bytes: 134_846_669,
            thread_count: Some(18),
            sample_window_ms: Some(5_002),
        }
    }

    fn ok_snapshot() -> PreviewWorkerMetricsSnapshot {
        PreviewWorkerMetricsSnapshot {
            process: ok_process(),
            worker_version: "0.4.1".to_owned(),
            active_jobs: 1,
            queued_jobs: 0,
            max_concurrency: 2,
        }
    }

    fn router_with_role(role: Option<Role>, source: Arc<FakeWorkerSource>) -> Router {
        let admin = AdminService::new_with_bootstrap(
            Arc::new(RoleStore { role }),
            SecretString::from(BOOTSTRAP),
        );
        admin_preview_worker_metrics_router(admin, source)
    }

    struct RawResponse {
        status: StatusCode,
        cache_control: Option<String>,
        content_type: Option<String>,
        body_text: String,
        json: Value,
    }

    async fn request(router: Router, method: &str, path: &str, token: Option<&str>) -> RawResponse {
        let mut builder = Request::builder().method(method).uri(path);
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

    async fn get(router: Router, token: Option<&str>) -> RawResponse {
        request(router, "GET", ADMIN_PREVIEW_WORKER_METRICS_PATH, token).await
    }

    #[tokio::test]
    async fn returns_full_bare_ok_json_derived_from_process_for_owner_admin_and_bootstrap() {
        for token in [BOOTSTRAP.to_owned(), SESSION_TOKEN.to_owned()] {
            let source =
                FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::Available(ok_snapshot()));
            let role = if token == BOOTSTRAP {
                None
            } else {
                Some(Role::Owner)
            };
            let response = get(router_with_role(role, source.clone()), Some(&token)).await;
            assert_eq!(response.status, StatusCode::OK, "{}", response.body_text);
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
            assert_eq!(response.content_type.as_deref(), Some("application/json"));
            assert_eq!(
                response.json,
                json!({
                    "status": "ok",
                    "workerVersion": "0.4.1",
                    "sampledAt": "2026-12-27T04:34:08Z",
                    "processStartedAt": "2026-12-24T20:16:42Z",
                    "uptimeSeconds": 202646,
                    "cpuUsagePercent": 6.4,
                    "logicalCpuCount": 8,
                    "memoryRssBytes": 134846669,
                    "threadCount": 18,
                    "sampleWindowMs": 5002,
                    "activeJobs": 1,
                    "queuedJobs": 0,
                    "maxConcurrency": 2,
                })
            );
            assert!(response.body_text.contains("\"cpuUsagePercent\":6.4"));
        }

        let source = FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::Available(ok_snapshot()));
        let response = get(
            router_with_role(Some(Role::Admin), source),
            Some(SESSION_TOKEN),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.json["status"], "ok");
    }

    #[tokio::test]
    async fn warming_up_derives_status_and_preserves_null_fields() {
        let mut snapshot = ok_snapshot();
        snapshot.process.cpu_usage_percent = None;
        snapshot.process.sample_window_ms = None;
        snapshot.process.thread_count = None;
        snapshot.process.process_started_at =
            snapshot.process.sampled_at - time::Duration::seconds(5);
        let source = FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::Available(snapshot));
        let response = get(
            router_with_role(Some(Role::Owner), source),
            Some(SESSION_TOKEN),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.json["status"], "warming_up");
        assert_eq!(response.json["cpuUsagePercent"], Value::Null);
        assert_eq!(response.json["sampleWindowMs"], Value::Null);
        assert_eq!(response.json["threadCount"], Value::Null);
        assert_eq!(response.json["uptimeSeconds"], 5);
        assert_eq!(response.json["activeJobs"], 1);
        assert_eq!(response.json.as_object().expect("object").len(), 13);
    }

    #[tokio::test]
    async fn maps_not_configured_and_unsupported_to_status_only_bare_json() {
        let source = FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::NotConfigured);
        let router = router_with_role(Some(Role::Owner), source.clone());
        let response = get(router.clone(), Some(SESSION_TOKEN)).await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.json, json!({"status": "not_configured"}));
        assert_eq!(response.json.as_object().expect("object").len(), 1);
        assert!(!response.body_text.contains("NotConfigured"));
        assert_eq!(source.calls(), 1);

        source.set(Ok(PreviewWorkerMetricsOutcome::Unsupported));
        let response = get(router, Some(SESSION_TOKEN)).await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.json, json!({"status": "unsupported"}));
        assert_eq!(response.json.as_object().expect("object").len(), 1);
        assert!(!response.body_text.contains("Unsupported"));
        assert_eq!(source.calls(), 2);
    }

    #[tokio::test]
    async fn enforces_401_and_403_without_calling_worker_source() {
        let source = FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::Available(ok_snapshot()));
        for token in [
            None,
            Some("wrong-token"),
            Some("mobile-access-token"),
            Some("connector-device-token"),
        ] {
            let router = router_with_role(Some(Role::Owner), source.clone());
            let response = get(router, token).await;
            assert_eq!(response.status, StatusCode::UNAUTHORIZED);
            assert_eq!(response.json["v"], 1);
            assert_eq!(response.json["error"]["code"], "unauthorized");
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        }

        for role in [Role::Auditor, Role::Member] {
            let router = router_with_role(Some(role), source.clone());
            let response = get(router, Some(SESSION_TOKEN)).await;
            assert_eq!(response.status, StatusCode::FORBIDDEN);
            assert_eq!(response.json["error"]["code"], "forbidden");
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        }

        assert_eq!(
            source.calls(),
            0,
            "unauthorized callers must not hit Worker"
        );
    }

    #[tokio::test]
    async fn maps_unavailable_and_inconsistent_dto_invariants_to_503() {
        let source = FakeWorkerSource::unavailable();
        let router = router_with_role(Some(Role::Owner), source.clone());
        let response = get(router, Some(BOOTSTRAP)).await;
        assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.cache_control.as_deref(), Some("no-store"));
        assert_eq!(response.content_type.as_deref(), Some("application/json"));
        assert_eq!(
            response.json,
            json!({
                "v": 1,
                "error": {
                    "code": "preview_worker_metrics_unavailable",
                    "message": "preview Worker metrics are temporarily unavailable",
                    "retryable": true,
                }
            })
        );
        assert_eq!(
            response
                .json
                .get("error")
                .and_then(Value::as_object)
                .map(serde_json::Map::len),
            Some(3)
        );

        let base = ok_snapshot();
        let mut variants = Vec::new();
        let mut v = base.clone();
        v.active_jobs = 3;
        variants.push(v);
        let mut v = base.clone();
        v.max_concurrency = 0;
        variants.push(v);
        let mut v = base.clone();
        v.process.cpu_usage_percent = Some(f32::NAN);
        variants.push(v);
        let mut v = base.clone();
        v.process.cpu_usage_percent = Some(101.0);
        variants.push(v);
        let mut v = base.clone();
        v.process.cpu_usage_percent = None;
        variants.push(v);
        let mut v = base.clone();
        v.process.sample_window_ms = None;
        variants.push(v);
        let mut v = base.clone();
        v.process.logical_cpu_count = 0;
        variants.push(v);
        let mut v = base;
        v.worker_version = "   ".to_owned();
        variants.push(v);

        for snapshot in variants {
            source.set(Ok(PreviewWorkerMetricsOutcome::Available(snapshot)));
            let response = get(
                router_with_role(Some(Role::Owner), source.clone()),
                Some(SESSION_TOKEN),
            )
            .await;
            assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(response.cache_control.as_deref(), Some("no-store"));
            assert_eq!(
                response.json["error"]["code"],
                "preview_worker_metrics_unavailable"
            );
            assert!(!response.body_text.contains("NaN"));
        }
    }

    #[tokio::test]
    async fn only_get_is_routed_and_path_does_not_collide_with_system_metrics() {
        let source = FakeWorkerSource::ok(PreviewWorkerMetricsOutcome::NotConfigured);
        let router = router_with_role(Some(Role::Owner), source);
        let post = request(
            router.clone(),
            "POST",
            ADMIN_PREVIEW_WORKER_METRICS_PATH,
            None,
        )
        .await;
        assert_eq!(post.status, StatusCode::METHOD_NOT_ALLOWED);
        let other = request(
            router,
            "GET",
            "/v1/admin/preview-worker/metrics/extra",
            None,
        )
        .await;
        assert_eq!(other.status, StatusCode::NOT_FOUND);
    }
}
