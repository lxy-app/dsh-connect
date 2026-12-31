use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_interactions},
    event_hub::EventHub,
    interactions::InteractionService,
};
use dsh_connect_app::{
    CommandTransportProvider, DesktopGrantService, DurableCommandService, MobileEventIdentity,
    PairingService, PromptRevocationGate, RevocationReason, RevocationRegistry, device_token_hash,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore,
    pairing::PgPairingStore,
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn connector_control_updates_grants_and_computes_real_audience() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-owner", "owner", "active").await;
    seed_user(&database, "usr-shared", "member", "active").await;
    seed_desktop(&database).await;
    // Newest phone is revoked; the older active phone has never polled or been seen.
    seed_mobile(&database, "mob-owner-active", "usr-owner", "active", 1).await;
    seed_mobile(&database, "mob-owner-revoked", "usr-owner", "revoked", 0).await;

    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let gate = PromptRevocationGate::new();
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let interactions = InteractionService::new(
        commands,
        access,
        devices.clone(),
        mobile_store,
        gate.clone(),
    );
    let events = RevocationRegistry::new();
    let grants = DesktopGrantService::new(Arc::new(PgPromptRevoker::new(
        database.clone(),
        gate.clone(),
        events.clone(),
    )));
    let app = connector_router_with_interactions(
        devices,
        hub,
        EventHub::new(),
        PairingService::new(Arc::new(PgPairingStore::new(database.clone()))),
        interactions,
        grants,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });
    let mut connector = connect(address, "dct-control").await;

    let response = request(
        &mut connector,
        "req-audience-active",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(response["type"], "result");
    assert_eq!(response["requestId"], "req-audience-active");
    assert_eq!(
        response["result"],
        json!({"watching": true, "ttlMs": 600000, "fixedApproval": true})
    );

    sqlx::query(
        "INSERT INTO mobile_workspace_preferences
         (user_id,device_id,workspace_id,visible,updated_at)
         VALUES ('usr-owner','dev-control','ws-1',false,now())",
    )
    .execute(database.pool())
    .await
    .expect("hide workspace");
    let hidden = request(
        &mut connector,
        "req-audience-hidden",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(
        hidden["result"],
        json!({"watching": false, "ttlMs": 600000, "fixedApproval": true})
    );
    sqlx::query("DELETE FROM mobile_workspace_preferences WHERE user_id = 'usr-owner'")
        .execute(database.pool())
        .await
        .expect("restore workspace");

    let mut revocation = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-owner").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-owner-active").expect("mobile"),
            device_id: DeviceId::new("dev-control").expect("desktop"),
        })
        .expect("revocation subscription");
    let updated = request(
        &mut connector,
        "req-grants-update",
        "pair.updateGrants",
        grant_params(&["read", "prompt", "approve", "speech"]),
    )
    .await;
    assert_eq!(updated["type"], "result");
    assert_eq!(updated["result"]["deviceId"], "dev-control");
    assert_eq!(
        updated["result"]["scopes"],
        json!(["read", "prompt", "approve", "speech"])
    );
    assert!(updated["result"].get("hasToken").is_none());
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), revocation.wait_closed())
            .await
            .expect("revocation notification"),
        RevocationReason::DesktopGrantsChanged
    );

    let invalid = request(
        &mut connector,
        "req-grants-unknown-field",
        "pair.updateGrants",
        json!({
            "workspaces": [{
                "id": "ws-1", "name": "Workspace", "path": "/workspace",
                "unexpected": true
            }],
            "scopes": ["read"]
        }),
    )
    .await;
    assert_eq!(invalid["type"], "error");
    assert_eq!(invalid["error"]["code"], "invalid_request");
    assert!(invalid["error"].get("details").is_none());

    let unsupported = request(
        &mut connector,
        "req-unsupported",
        "desktop.unknown",
        Value::Null,
    )
    .await;
    assert_eq!(unsupported["error"]["code"], "method_not_supported");

    sqlx::query("UPDATE mobile_devices SET status = 'revoked' WHERE user_id = 'usr-owner'")
        .execute(database.pool())
        .await
        .expect("revoke owner phones");
    seed_mobile(&database, "mob-shared", "usr-shared", "active", 0).await;
    sqlx::query(
        "INSERT INTO access_policies
         (id,name,enabled,member_ids,rules,revision,created_at,updated_at)
         VALUES ('pol-shared','Shared',true,'[\"usr-shared\"]'::jsonb,
                 '[{\"deviceId\":\"dev-control\",\"workspaceIds\":[\"ws-1\"],\"scopes\":[\"approve\"]}]'::jsonb,
                 1,now(),now())",
    )
    .execute(database.pool())
    .await
    .expect("shared approval policy");
    let shared = request(
        &mut connector,
        "req-audience-shared",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(
        shared["result"],
        json!({"watching": true, "ttlMs": 600000, "fixedApproval": true})
    );

    sqlx::query("UPDATE users SET status = 'disabled' WHERE id = 'usr-shared'")
        .execute(database.pool())
        .await
        .expect("disable shared user");
    let disabled = request(
        &mut connector,
        "req-audience-disabled",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(
        disabled["result"],
        json!({"watching": false, "ttlMs": 600000, "fixedApproval": true})
    );

    sqlx::query("UPDATE users SET status = 'active' WHERE id = 'usr-shared'")
        .execute(database.pool())
        .await
        .expect("enable shared user");
    let narrowed = request(
        &mut connector,
        "req-grants-narrow",
        "pair.updateGrants",
        grant_params(&["read", "prompt"]),
    )
    .await;
    assert_eq!(narrowed["type"], "result");
    let no_approve = request(
        &mut connector,
        "req-audience-no-approve",
        "interaction.audience",
        json!({"workspaceId": "ws-1"}),
    )
    .await;
    assert_eq!(
        no_approve["result"],
        json!({"watching": false, "fixedApproval": true})
    );

    let revocation_guard = gate.lock_revocation().await;
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": "req-disconnected-update",
                "method": "pair.updateGrants",
                "params": grant_params(&["read", "prompt", "approve"])
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send blocked grant update");
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(connector);
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(revocation_guard);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let scopes: String =
        sqlx::query_scalar("SELECT scopes::text FROM devices WHERE id = 'dev-control'")
            .fetch_one(database.pool())
            .await
            .expect("unchanged scopes");
    assert_eq!(
        serde_json::from_str::<Value>(&scopes).expect("scopes JSON"),
        json!(["read", "prompt"])
    );

    server.abort();
    database.close().await;
    test.cleanup().await;
}

fn grant_params(scopes: &[&str]) -> Value {
    json!({
        "workspaces": [{"id": "ws-1", "name": "Workspace", "path": "/workspace"}],
        "scopes": scopes
    })
}

async fn request(client: &mut Client, request_id: &str, method: &str, params: Value) -> Value {
    client
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": request_id,
                "method": method,
                "params": params
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("control request");
    next_json(client).await
}

async fn connect(address: SocketAddr, token: &str) -> Client {
    let url = format!("ws://{address}/v1/connector/ws");
    let mut request = url.into_client_request().expect("request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    let (client, _) = connect_async(request).await.expect("connector");
    client
}

async fn next_json(client: &mut Client) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(3), client.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text frame");
    };
    serde_json::from_str(text.as_str()).expect("JSON frame")
}

async fn seed_user(database: &PgDatabase, id: &str, role: &str, status: &str) {
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ($1,$2,'User','hash',$3,$4,now(),now())",
    )
    .bind(id)
    .bind(format!("{id}@example.test"))
    .bind(role)
    .bind(status)
    .execute(database.pool())
    .await
    .expect("seed user");
}

async fn seed_mobile(database: &PgDatabase, id: &str, user_id: &str, status: &str, age_days: i64) {
    let created_at = time::OffsetDateTime::now_utc() - time::Duration::days(age_days);
    sqlx::query(
        "INSERT INTO mobile_devices
         (id,user_id,device_name,platform,app_version,status,created_at,updated_at,last_seen_at)
         VALUES ($1,$2,'Phone','ios','1.0.0',$3,$4,$4,NULL)",
    )
    .bind(id)
    .bind(user_id)
    .bind(status)
    .bind(created_at)
    .execute(database.pool())
    .await
    .expect("seed mobile");
}

async fn seed_desktop(database: &PgDatabase) {
    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-control','Desktop','fingerprint','0.3.3','usr-owner','offline',
                 '[{\"id\":\"ws-1\",\"name\":\"Workspace\",\"path\":\"/workspace\"}]'::jsonb,
                 '[\"read\",\"prompt\",\"approve\"]'::jsonb,$1,now(),now())",
    )
    .bind(device_token_hash("dct-control"))
    .execute(database.pool())
    .await
    .expect("seed desktop");
}
