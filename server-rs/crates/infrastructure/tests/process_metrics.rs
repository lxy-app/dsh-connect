//! Cross-layer HTTP integration for `GET /v1/admin/system-metrics`.
//!
//! Runs without PostgreSQL: real background sampler + watch state + adapter router.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use dsh_connect_adapter::admin_system_metrics::admin_system_metrics_router;
use dsh_connect_app::{
    AdminError, AdminService, AdminStore, AdminUser, ApprovalPolicy, AuditEntry, AuditOverview,
    AuditPage, AuditQuery, CreateUserInput, ProcessMetricsSource, UpdateUserInput,
    UserUpdateOutcome,
};
use dsh_connect_domain::{DeviceId, Role, UserId};
use dsh_connect_infrastructure::process_metrics::spawn_process_metrics_sampler;
use secrecy::SecretString;
use serde_json::Value;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const BOOTSTRAP: &str = "metrics-it-bootstrap";
const AUDITOR_SESSION: &str = "metrics-it-auditor-session";

struct StaticAdminStore;

#[async_trait]
impl AdminStore for StaticAdminStore {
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
        let auditor_hash = hex::encode(Sha256::digest(AUDITOR_SESSION.as_bytes()));
        if token_hash != auditor_hash {
            return Ok(None);
        }
        Ok(Some(AdminUser {
            id: UserId::new("usr_auditor").expect("user id"),
            email: "auditor@example.test".to_owned(),
            display_name: "Auditor".to_owned(),
            role: Role::Auditor,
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
    async fn create_user(&self, _: &UserId, _: CreateUserInput) -> Result<AdminUser, AdminError> {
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

fn assert_metrics_schema_and_invariants(value: &Value) {
    let object = value.as_object().expect("metrics object");
    assert_eq!(object.len(), 9, "all and only 9 wire fields: {value}");
    for key in [
        "status",
        "sampledAt",
        "sampleWindowMs",
        "processStartedAt",
        "uptimeSeconds",
        "cpuUsagePercent",
        "logicalCpuCount",
        "memoryRssBytes",
        "threadCount",
    ] {
        assert!(object.contains_key(key), "missing required key {key}");
    }

    let status = value["status"].as_str().expect("status string");
    assert!(matches!(status, "ok" | "warming_up"));
    assert!(value["sampledAt"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(
        value["processStartedAt"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(value["uptimeSeconds"].as_u64().is_some());
    assert!(value["logicalCpuCount"].as_u64().is_some_and(|n| n >= 1));
    assert!(value["memoryRssBytes"].as_u64().is_some());
    if !value["threadCount"].is_null() {
        assert!(value["threadCount"].as_u64().is_some());
    }

    if status == "warming_up" {
        assert!(value["cpuUsagePercent"].is_null(), "{value}");
        assert!(value["sampleWindowMs"].is_null(), "{value}");
    } else {
        let cpu = value["cpuUsagePercent"]
            .as_f64()
            .expect("cpu percent number");
        assert!((0.0..=100.0).contains(&cpu), "{value}");
        assert!(value["sampleWindowMs"].as_u64().is_some_and(|ms| ms >= 1));
    }
}

#[tokio::test]
async fn real_sampler_serves_cached_snapshots_and_503_after_shutdown_over_http() {
    let shutdown = CancellationToken::new();
    let handle = spawn_process_metrics_sampler(shutdown.clone());
    let admin =
        AdminService::new_with_bootstrap(Arc::new(StaticAdminStore), SecretString::from(BOOTSTRAP));
    let app = admin_system_metrics_router(admin, handle.reader());
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("http server");
    });

    let http = reqwest::Client::new();
    let url = format!("http://{address}/v1/admin/system-metrics");

    // Unauthenticated, unknown token (like mobile/device tokens) and Auditor role.
    let missing = http.get(&url).send().await.expect("missing auth");
    assert_eq!(missing.status(), 401);
    assert_eq!(missing.headers()["cache-control"], "no-store");

    let wrong = http
        .get(&url)
        .bearer_auth("wrong-token")
        .send()
        .await
        .expect("wrong token");
    assert_eq!(wrong.status(), 401);

    let mobile_like = http
        .get(&url)
        .bearer_auth("mobile-access-token-value")
        .send()
        .await
        .expect("mobile token");
    assert_eq!(mobile_like.status(), 401);

    let forbidden = http
        .get(&url)
        .bearer_auth(AUDITOR_SESSION)
        .send()
        .await
        .expect("auditor token");
    assert_eq!(forbidden.status(), 403);
    assert_eq!(forbidden.headers()["cache-control"], "no-store");

    // Wait until the sampler publishes its first snapshot (warming_up or ok).
    let first_body = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let response = http
                .get(&url)
                .bearer_auth(BOOTSTRAP)
                .send()
                .await
                .expect("first poll");
            if response.status() == reqwest::StatusCode::OK {
                assert_eq!(response.headers()["cache-control"], "no-store");
                break response.json::<Value>().await.expect("json body");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("snapshot available over HTTP");
    assert_metrics_schema_and_invariants(&first_body);

    // Rapid second request must return the cached snapshot, not a freshly rewritten sampledAt.
    let second_response = http
        .get(&url)
        .bearer_auth(BOOTSTRAP)
        .send()
        .await
        .expect("second poll");
    assert_eq!(second_response.status(), 200);
    let second_body = second_response.json::<Value>().await.expect("second json");
    assert_metrics_schema_and_invariants(&second_body);
    assert_eq!(first_body["sampledAt"], second_body["sampledAt"]);
    assert!(matches!(
        handle.current_metrics(),
        dsh_connect_app::ProcessMetricsReading::Available(_)
    ));

    // Shutting down the sampler maps to 503 metrics_unavailable with retryable=true.
    tokio::time::timeout(Duration::from_secs(2), handle.shutdown())
        .await
        .expect("bounded sampler shutdown");
    let stopped = http
        .get(&url)
        .bearer_auth(BOOTSTRAP)
        .send()
        .await
        .expect("request after sampler shutdown");
    assert_eq!(stopped.status(), 503);
    assert_eq!(stopped.headers()["cache-control"], "no-store");
    let error_body = stopped.json::<Value>().await.expect("error json");
    assert_eq!(error_body["v"], 1);
    assert_eq!(error_body["error"]["code"], "metrics_unavailable");
    assert_eq!(error_body["error"]["retryable"], true);
    assert!(error_body.get("data").is_none());

    server.abort();
    shutdown.cancel();
}
