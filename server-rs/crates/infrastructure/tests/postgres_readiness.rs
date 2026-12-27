//! PostgreSQL 18 readiness integration tests for `PgDatabase::check_readiness`
//! and the `/healthz` liveness / `/readyz` readiness HTTP contract.
//!
//! These tests require a real PostgreSQL 18 (`DSH_CONNECT_TEST_DATABASE_URL`).
//! Without that variable they skip via `support::configured_postgres()` unless
//! `DSH_CONNECT_REQUIRE_PG=1` is set. Do not point them at a production database.

use std::time::Duration;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use dsh_connect_adapter::http::{self, ReadinessState};
use dsh_connect_app::HealthService;
use dsh_connect_infrastructure::postgres::{
    DEFAULT_READINESS_TIMEOUT, DatabaseError, PgDatabase, PgPoolConfig,
};
use secrecy::SecretString;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

mod support;
use support::{TestDatabase, configured_postgres};

fn database_router(database: &PgDatabase, shutdown: CancellationToken) -> axum::Router {
    let readiness_db = database.clone();
    http::router_with_readiness(
        HealthService::new(),
        ReadinessState::with_check(
            move || {
                let db = readiness_db.clone();
                async move { db.check_readiness(http::READINESS_TIMEOUT).await.is_ok() }
            },
            shutdown,
        ),
    )
}

async fn request(router: &axum::Router, path: &str) -> (StatusCode, Vec<u8>, Option<String>) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(path)
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("router response");
    let status = response.status();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("response body")
        .to_vec();
    (status, body, content_type)
}

#[tokio::test]
async fn readiness_select_1_and_http_endpoints_track_live_pg_and_pool_close() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    // `SELECT 1` readiness deliberately works on a fresh database before any
    // migration (startup schema gating is handled separately at boot).
    let database = test.connect().await;
    assert_eq!(DEFAULT_READINESS_TIMEOUT, Duration::from_secs(2));
    database
        .check_readiness(Duration::from_secs(2))
        .await
        .expect("live PostgreSQL SELECT 1");
    database
        .check_readiness(Duration::ZERO)
        .await
        .expect("zero timeout uses default 2s readiness timeout");

    let router = database_router(&database, CancellationToken::new());
    let (status, body, content_type) = request(&router, "/healthz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, br#"{"status":"ok"}"#);
    assert_eq!(content_type.as_deref(), Some("application/json"));

    let (status, body, content_type) = request(&router, "/readyz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, br#"{"status":"ready"}"#);
    assert_eq!(content_type.as_deref(), Some("application/json"));

    // Closing the pool makes readiness fail closed without affecting liveness.
    database.close().await;
    assert!(matches!(
        database.check_readiness(Duration::from_secs(2)).await,
        Err(DatabaseError::Readiness(_))
    ));

    let (status, body, _) = request(&router, "/readyz").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body, br#"{"status":"not_ready"}"#);

    let (status, body, _) = request(&router, "/healthz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, br#"{"status":"ok"}"#);

    test.cleanup().await;
}

#[tokio::test]
async fn readiness_enforces_two_second_bound_and_shutdown_short_circuit() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    // Keep the pool checkout timeout above the 2s readiness budget; otherwise
    // the pool correctly fails fast before the HTTP readiness deadline.
    let pool_config = PgPoolConfig::new(1, Duration::from_secs(10)).expect("pool config");
    let database =
        PgDatabase::connect_with_pool(&SecretString::from(test.database_url()), pool_config)
            .await
            .expect("connect single-connection pool");

    // Occupy the only pool connection so SELECT 1 cannot check out a connection.
    let held = database
        .pool()
        .acquire()
        .await
        .expect("acquire sole pooled connection");

    let started = std::time::Instant::now();
    let result = database.check_readiness(Duration::from_millis(150)).await;
    assert!(matches!(result, Err(DatabaseError::ReadinessTimeout)));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "150ms timeout took {:?}",
        started.elapsed()
    );

    let router = database_router(&database, CancellationToken::new());
    // `/healthz` never checks out a connection and returns immediately.
    let started = std::time::Instant::now();
    let (status, body, _) = request(&router, "/healthz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, br#"{"status":"ok"}"#);
    assert!(started.elapsed() < Duration::from_millis(500));

    // `/readyz` uses the 2s budget and returns minimal JSON 503 on timeout.
    let started = std::time::Instant::now();
    let (status, body, _) = request(&router, "/readyz").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body, br#"{"status":"not_ready"}"#);
    assert!(
        started.elapsed() >= Duration::from_millis(1800)
            && started.elapsed() < Duration::from_secs(4),
        "2s readiness budget took {:?}",
        started.elapsed()
    );

    // Cancelling shutdown makes /readyz fail immediately without waiting on the
    // still-exhausted pool, while /healthz remains 200.
    let shutdown = CancellationToken::new();
    let shutdown_router = database_router(&database, shutdown.clone());
    shutdown.cancel();
    let started = std::time::Instant::now();
    let (status, body, _) = request(&shutdown_router, "/readyz").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body, br#"{"status":"not_ready"}"#);
    assert!(started.elapsed() < Duration::from_millis(200));
    assert_eq!(
        request(&shutdown_router, "/healthz").await.0,
        StatusCode::OK
    );

    // Releasing the held connection restores readiness immediately.
    drop(held);
    database
        .check_readiness(Duration::from_secs(2))
        .await
        .expect("readiness recovers once pool connection is released");
    let (status, body, _) = request(&router, "/readyz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, br#"{"status":"ready"}"#);

    database.close().await;
    test.cleanup().await;
}
