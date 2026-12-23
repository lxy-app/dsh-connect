use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    bootstrap::{bootstrap_device_router, bootstrap_pairing_router},
    connector::{ConnectorHub, connector_router_with_pairing},
    event_hub::EventHub,
};
use dsh_connect_app::{PairingService, device_token_hash};
use dsh_connect_infrastructure::{devices::PgDeviceStore, pairing::PgPairingStore};
use futures_util::{SinkExt, StreamExt};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn bootstrap_pairing_registers_real_connector_and_consumes_code_once() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let hub = ConnectorHub::new();
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let app = bootstrap_pairing_router(
        pairing.clone(),
        SecretString::from("bootstrap-pairing"),
        "http://connector.example.test".to_owned(),
    )
    .merge(bootstrap_device_router(
        devices.clone(),
        SecretString::from("bootstrap-pairing"),
    ))
    .merge(connector_router_with_pairing(
        devices,
        hub.clone(),
        EventHub::new(),
        pairing,
    ));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });
    let http = reqwest::Client::new();
    let unauthorized = http
        .post(format!("http://{address}/v1/pairing/desktop-codes"))
        .send()
        .await
        .expect("unauthorized code");
    assert_eq!(unauthorized.status(), 401);
    let created = http
        .post(format!("http://{address}/v1/pairing/desktop-codes"))
        .bearer_auth("bootstrap-pairing")
        .send()
        .await
        .expect("pairing code");
    assert_eq!(created.status(), 201);
    let created: Value = created.json().await.expect("code JSON");
    let code = created["code"].as_str().expect("code");
    assert_eq!(created["serverUrl"], "http://connector.example.test");
    assert!(code.contains('-'));

    let url = format!("ws://{address}/v1/connector/ws");
    let (mut connector, _) = connect_async(&url).await.expect("pairing websocket");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.start",
                "requestId": "req-start",
                "pairingCode": code,
                "deviceName": "Paired Desktop",
                "connectorVersion": "0.3.3"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("pair.start");
    let challenge = next_json(&mut connector).await;
    assert_eq!(challenge["type"], "pair.challenge");
    assert_eq!(challenge["requestId"], "req-start");
    let device_id = challenge["deviceId"].as_str().expect("device id");
    assert!(device_id.starts_with("dev_"));
    let pairing_token = challenge["pairingToken"].as_str().expect("pairing token");
    assert!(pairing_token.starts_with("dpt_"));
    connector
        .send(Message::Ping(vec![1].into()))
        .await
        .expect("pairing ping");
    let pong = connector.next().await.expect("pong").expect("pong frame");
    assert!(matches!(pong, Message::Pong(_)));
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": "req-control",
                "method": "interaction.audience",
                "params": {}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("unauthenticated control");
    let control = next_json(&mut connector).await;
    assert_eq!(control["type"], "error");
    assert_eq!(control["error"]["code"], "unauthorized");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.authorize",
                "requestId": "req-authorize",
                "pairingToken": pairing_token,
                "workspaces": [{
                    "id": "ws-paired",
                    "name": "Paired",
                    "path": "/paired",
                    "mobileVisible": true
                }],
                "scopes": ["read", "prompt"]
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("pair.authorize");
    let complete = next_json(&mut connector).await;
    assert_eq!(complete["type"], "pair.complete");
    assert_eq!(complete["requestId"], "req-authorize");
    assert_eq!(complete["deviceId"], device_id);
    let device_token = complete["deviceToken"].as_str().expect("device token");
    assert!(device_token.starts_with("dct_"));
    assert_eq!(hub.len(), 1, "pair.complete must follow Hub registration");
    wait_for(|| hub.len() == 1).await;

    let status: String = sqlx::query_scalar("SELECT status FROM devices WHERE id = $1")
        .bind(device_id)
        .fetch_one(database.pool())
        .await
        .expect("device status");
    assert_eq!(status, "online");
    let token_hash: String =
        sqlx::query_scalar("SELECT device_token_hash FROM devices WHERE id = $1")
            .bind(device_id)
            .fetch_one(database.pool())
            .await
            .expect("device token hash");
    assert_eq!(token_hash, device_token_hash(device_token));
    let used: bool =
        sqlx::query_scalar("SELECT used_at IS NOT NULL FROM pairing_codes WHERE code_hash = $1")
            .bind(hex::encode(Sha256::digest(code.as_bytes())))
            .fetch_one(database.pool())
            .await
            .expect("used code");
    assert!(used);

    let unauthorized = http
        .get(format!("http://{address}/v1/devices"))
        .bearer_auth("not-the-bootstrap-token")
        .send()
        .await
        .expect("unauthorized devices");
    assert_eq!(unauthorized.status(), 401);
    let unauthorized = unauthorized.json::<Value>().await.expect("error JSON");
    assert_eq!(unauthorized["error"]["code"], "unauthorized");

    let listed = http
        .get(format!("http://{address}/v1/devices"))
        .bearer_auth("bootstrap-pairing")
        .send()
        .await
        .expect("list devices");
    assert_eq!(listed.status(), 200);
    let listed = listed.json::<Value>().await.expect("devices JSON");
    let rows = listed["devices"].as_array().expect("devices");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["deviceId"], device_id);
    assert_eq!(rows[0]["deviceName"], "Paired Desktop");
    assert_eq!(rows[0]["connectorVersion"], "0.3.3");
    assert_eq!(rows[0]["status"], "online");
    assert_eq!(rows[0]["scopes"], json!(["read", "prompt"]));
    assert_eq!(
        rows[0]["workspaces"],
        json!([{
            "id": "ws-paired",
            "name": "Paired",
            "path": "/paired",
            "mobileVisible": true
        }])
    );
    assert!(
        rows[0]["fingerprint"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    assert!(rows[0]["createdAt"].is_string());
    assert!(rows[0]["updatedAt"].is_string());
    assert!(rows[0]["lastSeenAt"].is_string());
    assert!(rows[0].get("hasToken").is_none());
    assert!(!listed.to_string().contains("tokenHash"));

    let mut reconnect = url.into_client_request().expect("reconnect request");
    reconnect.headers_mut().insert(
        "Authorization",
        format!("Bearer {device_token}")
            .parse()
            .expect("authorization"),
    );
    let (_replacement, _) = connect_async(reconnect)
        .await
        .expect("device token reconnect");
    wait_for(|| hub.len() == 1).await;

    let (mut reused, _) = connect_async(format!("ws://{address}/v1/connector/ws"))
        .await
        .expect("reuse websocket");
    reused
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.start",
                "requestId": "req-reuse",
                "pairingCode": code,
                "deviceName": "Reuse",
                "connectorVersion": "0.3.3"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("reuse pair.start");
    let error = next_json(&mut reused).await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["error"]["code"], "pairing_code_used");

    let created = http
        .post(format!("http://{address}/v1/pairing/desktop-codes"))
        .bearer_auth("bootstrap-pairing")
        .send()
        .await
        .expect("shutdown code");
    let created: Value = created.json().await.expect("shutdown code JSON");
    let (mut shutdown_pair, _) = connect_async(format!("ws://{address}/v1/connector/ws"))
        .await
        .expect("shutdown pairing websocket");
    shutdown_pair
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.start",
                "requestId": "req-shutdown",
                "pairingCode": created["code"],
                "deviceName": "Shutdown",
                "connectorVersion": "0.3.3"
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("shutdown pair.start");
    let shutdown_challenge = next_json(&mut shutdown_pair).await;
    hub.close_all().await;
    shutdown_pair
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "pair.authorize",
                "requestId": "req-shutdown",
                "pairingToken": shutdown_challenge["pairingToken"],
                "workspaces": [{"id":"ws-shutdown","name":"Shutdown","path":"/shutdown"}],
                "scopes": ["read"]
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("shutdown pair.authorize");
    let shutdown_error = next_json(&mut shutdown_pair).await;
    assert_eq!(shutdown_error["type"], "error");
    assert_eq!(shutdown_error["error"]["code"], "internal_error");
    let status: String = sqlx::query_scalar("SELECT status FROM devices WHERE id = $1")
        .bind(
            shutdown_challenge["deviceId"]
                .as_str()
                .expect("shutdown device"),
        )
        .fetch_one(database.pool())
        .await
        .expect("shutdown device status");
    assert_eq!(status, "offline");

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn next_json(client: &mut Client) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text");
    };
    serde_json::from_str(text.as_str()).expect("JSON")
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
