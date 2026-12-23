use std::time::Duration;

use dsh_connect_app::{
    MobileAuthConfig, MobileAuthError, MobileAuthService, MobileAuthStore, MobileCredential,
    MobileLoginInput, MobilePlatform, device_token_hash,
};
use dsh_connect_infrastructure::{mobile_auth::PgMobileAuthStore, postgres::PgDatabase};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn login_refresh_reuse_and_logout_preserve_go_credential_semantics() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-mobile", "active").await;
    let store = std::sync::Arc::new(PgMobileAuthStore::new(database.clone()));
    let auth = MobileAuthService::new(store.clone());
    let session = auth.login(login_input()).await.expect("login");
    assert!(session.access_token.starts_with("mat_"));
    assert!(session.refresh_token.starts_with("mrt_"));
    let hashes: (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT access_token_hash, refresh_token_hash FROM mobile_devices WHERE id = $1",
    )
    .bind(session.actor.device.id.as_str())
    .fetch_one(database.pool())
    .await
    .expect("credential hashes");
    assert_ne!(hashes.0.as_deref(), Some(session.access_token.as_str()));
    assert_ne!(hashes.1.as_deref(), Some(session.refresh_token.as_str()));
    let actor = auth
        .authenticate(&session.access_token)
        .await
        .expect("access token");
    assert_eq!(actor.user.id, session.actor.user.id);

    let rotated = auth.refresh(&session.refresh_token).await.expect("refresh");
    assert_ne!(rotated.refresh_token, session.refresh_token);
    assert!(auth.authenticate(&session.access_token).await.is_err());
    let retried = auth
        .refresh(&session.refresh_token)
        .await
        .expect("retired token retry");
    assert_eq!(retried.refresh_token, session.refresh_token);
    assert!(auth.authenticate(&retried.access_token).await.is_ok());
    auth.logout(&retried.actor).await.expect("logout");
    assert!(auth.authenticate(&retried.access_token).await.is_err());
    let status: String = sqlx::query_scalar("SELECT status FROM mobile_devices WHERE id = $1")
        .bind(retried.actor.device.id.as_str())
        .fetch_one(database.pool())
        .await
        .expect("revoked status");
    assert_eq!(status, "revoked");
    assert!(matches!(
        auth.refresh(&retried.refresh_token).await,
        Err(MobileAuthError::Unauthorized)
    ));
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn zero_grace_concurrent_refresh_has_one_winner() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-concurrent", "active").await;
    let auth = MobileAuthService::with_config(
        std::sync::Arc::new(PgMobileAuthStore::new(database.clone())),
        MobileAuthConfig {
            refresh_reuse_grace: Duration::ZERO,
            ..MobileAuthConfig::default()
        },
    );
    let session = auth.login(login_input()).await.expect("login");
    let (first, second) = tokio::join!(
        auth.refresh(&session.refresh_token),
        auth.refresh(&session.refresh_token)
    );
    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn zero_grace_ignores_a_stale_waiter_timestamp() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-stale", "active").await;
    let store = std::sync::Arc::new(PgMobileAuthStore::new(database.clone()));
    let auth = MobileAuthService::new(store.clone());
    let session = auth.login(login_input()).await.expect("login");
    let later = time::OffsetDateTime::now_utc() + Duration::from_secs(2);
    let first = store
        .rotate_refresh(
            &device_token_hash(&session.refresh_token),
            &credential("first", later),
            Duration::ZERO,
            later,
        )
        .await
        .expect("first rotation");
    assert!(first.is_some());
    let stale = store
        .rotate_refresh(
            &device_token_hash(&session.refresh_token),
            &credential("stale", later),
            Duration::ZERO,
            later - Duration::from_secs(1),
        )
        .await
        .expect("stale retry rejected");
    assert!(stale.is_none());
    database.close().await;
    test.cleanup().await;
}

fn credential(label: &str, now: time::OffsetDateTime) -> MobileCredential {
    MobileCredential {
        access_token_hash: format!("access-{label}"),
        refresh_token_hash: format!("refresh-{label}"),
        access_expires_at: now + Duration::from_secs(900),
        refresh_expires_at: now + Duration::from_secs(3600),
    }
}

fn login_input() -> MobileLoginInput {
    MobileLoginInput {
        email: "  MOBILE@EXAMPLE.TEST ".to_owned(),
        password: "correct-password".to_owned(),
        device_name: "Phone".to_owned(),
        platform: MobilePlatform::Ios,
        app_version: "1.0.0".to_owned(),
    }
}

async fn seed_user(database: &PgDatabase, id: &str, status: &str) {
    let hash = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password hash");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, 'mobile@example.test', 'Mobile', $2, 'member', $3, now(), now())",
    )
    .bind(id)
    .bind(hash)
    .bind(status)
    .execute(database.pool())
    .await
    .expect("seed user");
}
