use dsh_connect_app::{DeviceStore, device_token_hash};
use dsh_connect_domain::DeviceId;
use dsh_connect_infrastructure::{devices::PgDeviceStore, postgres::PgDatabase};
use time::OffsetDateTime;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn device_token_authentication_updates_and_clears_presence() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    seed_device(database.pool(), "dev-1", "offline", "dct-secret").await;
    let store = PgDeviceStore::new(database.clone());
    let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("time");
    assert_eq!(
        store.authenticate("wrong", now).await.expect("wrong token"),
        None
    );
    let identity = store
        .authenticate(&device_token_hash("dct-secret"), now)
        .await
        .expect("authenticate")
        .expect("device");
    assert_eq!(identity.device_id, DeviceId::new("dev-1").expect("id"));
    assert_eq!(status(database.pool(), "dev-1").await, "online");
    let seen: bool = sqlx::query_scalar(
        "SELECT last_seen_at IS NOT NULL AND last_seen_at = updated_at FROM devices WHERE id = 'dev-1'",
    )
    .fetch_one(database.pool())
    .await
    .expect("presence timestamps");
    assert!(seen);
    assert!(
        store
            .revalidate(&identity.device_id, &device_token_hash("dct-secret"))
            .await
            .expect("revalidate")
            .is_some()
    );
    store
        .mark_offline(&identity.device_id, now)
        .await
        .expect("offline");
    assert_eq!(status(database.pool(), "dev-1").await, "offline");
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn revoked_waiting_and_changed_credentials_fail_closed() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    seed_device(database.pool(), "dev-revoked", "revoked", "dct-revoked").await;
    seed_device(
        database.pool(),
        "dev-waiting",
        "waiting_desktop_authorization",
        "dct-waiting",
    )
    .await;
    let store = PgDeviceStore::new(database.clone());
    let now = OffsetDateTime::now_utc();
    for (token, device_id) in [
        ("dct-revoked", "dev-revoked"),
        ("dct-waiting", "dev-waiting"),
    ] {
        assert_eq!(
            store
                .authenticate(&device_token_hash(token), now)
                .await
                .expect("invalid credential"),
            None,
            "{device_id}"
        );
    }
    store
        .mark_offline(&DeviceId::new("dev-revoked").expect("id"), now)
        .await
        .expect("revoked remains terminal");
    assert_eq!(status(database.pool(), "dev-revoked").await, "revoked");

    seed_device(database.pool(), "dev-rotation", "offline", "dct-old").await;
    let device_id = DeviceId::new("dev-rotation").expect("id");
    store
        .authenticate(&device_token_hash("dct-old"), now)
        .await
        .expect("old token")
        .expect("old device");
    sqlx::query("UPDATE devices SET device_token_hash = $1 WHERE id = 'dev-rotation'")
        .bind(device_token_hash("dct-new"))
        .execute(database.pool())
        .await
        .expect("rotate token");
    assert_eq!(
        store
            .revalidate(&device_id, &device_token_hash("dct-old"))
            .await
            .expect("old token revalidation"),
        None
    );
    assert!(
        store
            .revalidate(&device_id, &device_token_hash("dct-new"))
            .await
            .expect("new token revalidation")
            .is_some()
    );
    database.close().await;
    test.cleanup().await;
}

async fn migrated_database(test: &TestDatabase) -> PgDatabase {
    let database = test.connect().await;
    database.migrate().await.expect("migrate device schema");
    database
}

async fn seed_device(pool: &sqlx::PgPool, id: &str, status: &str, token: &str) {
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, status, workspaces, scopes,
          device_token_hash, created_at, updated_at)
         VALUES ($1, 'Test', 'fingerprint', '0.3.3', $2, '[]'::jsonb, '[]'::jsonb,
                 $3, now(), now())",
    )
    .bind(id)
    .bind(status)
    .bind(device_token_hash(token))
    .execute(pool)
    .await
    .expect("seed device");
}

async fn status(pool: &sqlx::PgPool, id: &str) -> String {
    sqlx::query_scalar("SELECT status FROM devices WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("device status")
}
