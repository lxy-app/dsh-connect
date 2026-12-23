use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::connector::{ConnectorDeviceRevoker, ConnectorHub, connector_router};
use dsh_connect_app::{
    MobileEventIdentity, RevocationReason, RevocationRegistry, RevocationState, device_token_hash,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use dsh_connect_infrastructure::{devices::PgDeviceStore, postgres::PgDatabase};
use futures_util::StreamExt;
use tokio::net::TcpListener;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{self, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn desktop_revocation_closes_current_ws_and_matching_subscription() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_device(&database).await;
    let hub = ConnectorHub::new();
    let store = Arc::new(PgDeviceStore::new(database.clone()));
    let events = RevocationRegistry::new();
    let app = connector_router(store.clone(), hub.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    request.headers_mut().insert(
        "Authorization",
        "Bearer dct-revoke".parse().expect("authorization"),
    );
    let (mut client, _) = connect_async(request).await.expect("connector");
    wait_for(|| hub.len() == 1).await;
    let subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-1").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-1").expect("mobile"),
            device_id: DeviceId::new("dev-revoke").expect("device"),
        })
        .expect("subscription");
    let revoker = ConnectorDeviceRevoker::new(
        store,
        hub.clone(),
        events.clone(),
        dsh_connect_app::PromptRevocationGate::new(),
    );
    assert!(
        revoker
            .revoke(&DeviceId::new("dev-revoke").expect("device"))
            .await
            .expect("revoke")
    );
    let _ = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("connection close");
    assert_eq!(
        subscription.state(),
        RevocationState::Closed(RevocationReason::DesktopGrantsChanged)
    );
    wait_for(|| hub.is_empty()).await;
    let status: String = sqlx::query_scalar("SELECT status FROM devices WHERE id = 'dev-revoke'")
        .fetch_one(database.pool())
        .await
        .expect("revoked status");
    assert_eq!(status, "revoked");

    let repeated_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-1").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-1").expect("mobile"),
            device_id: DeviceId::new("dev-revoke").expect("device"),
        })
        .expect("repeated subscription");
    assert!(
        revoker
            .revoke(&DeviceId::new("dev-revoke").expect("device"))
            .await
            .expect("idempotent revoke")
    );
    assert_eq!(
        repeated_subscription.state(),
        RevocationState::Closed(RevocationReason::DesktopGrantsChanged)
    );

    let mut retry = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    retry.headers_mut().insert(
        "Authorization",
        "Bearer dct-revoke".parse().expect("authorization"),
    );
    match connect_async(retry).await {
        Err(tungstenite::Error::Http(response)) => assert_eq!(response.status(), 401),
        Ok(_) => panic!("revoked device reconnected"),
        Err(other) => panic!("unexpected reconnect error: {other}"),
    }
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn seed_device(database: &PgDatabase) {
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, status, workspaces, scopes,
          device_token_hash, created_at, updated_at)
         VALUES ('dev-revoke', 'Revoke', 'fingerprint', '0.3.3', 'offline',
                 '[]'::jsonb, '[\"read\"]'::jsonb, $1, now(), now())",
    )
    .bind(device_token_hash("dct-revoke"))
    .execute(database.pool())
    .await
    .expect("seed device");
}

async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("condition");
}
