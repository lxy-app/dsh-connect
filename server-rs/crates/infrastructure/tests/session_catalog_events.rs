use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_events},
    event_hub::{CATALOG_SESSION_ID, EventHub},
    events::FollowService,
};
use dsh_connect_app::{
    MobileAuthService, MobileLoginInput, MobilePlatform, PromptRevocationGate, RevocationRegistry,
    device_token_hash,
};
use dsh_connect_domain::{DeviceId, WorkspaceId};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore,
    mobile_auth::PgMobileAuthStore,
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
async fn catalog_ws_relays_summaries_without_host_follow_and_closes_on_pg_revocation() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed(&database).await;

    let hub = ConnectorHub::new();
    let revocations = RevocationRegistry::new();
    let follow = FollowService::new(
        hub.clone(),
        EventHub::new(),
        Arc::new(PgPromptAuthorizer::new(database.clone())),
        revocations.clone(),
    );
    let auth = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(database.clone())));
    let session = auth
        .login(MobileLoginInput {
            email: "catalog-pg@example.test".to_owned(),
            password: "correct-password".to_owned(),
            device_name: "Catalog Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login");
    let app = connector_router_with_events(
        Arc::new(PgDeviceStore::new(database.clone())),
        hub.clone(),
        follow.event_hub(),
    )
    .merge(follow.router(auth));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });

    let http = reqwest::Client::new();
    let catalog_url = format!(
        "http://{address}/v1/mobile/session-catalog/ws?deviceId=dev-cat-pg&workspaceId=ws-1"
    );
    let missing_token = http
        .get(&catalog_url)
        .send()
        .await
        .expect("missing token response");
    assert_eq!(missing_token.status().as_u16(), 401);
    let invalid_query = http
        .get(format!(
            "http://{address}/v1/mobile/session-catalog/ws?deviceId=dev-cat-pg&workspaceId="
        ))
        .bearer_auth(&session.access_token)
        .send()
        .await
        .expect("invalid query response");
    assert_eq!(invalid_query.status().as_u16(), 400);
    let bad_workspace = http
        .get(
            format!(
                "http://{address}/v1/mobile/session-catalog/ws?deviceId=dev-cat-pg&workspaceId=ws-ungranted"
            ),
        )
        .bearer_auth(&session.access_token)
        .send()
        .await
        .expect("ungranted workspace response");
    assert_eq!(bad_workspace.status().as_u16(), 403);

    let mut connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("connector request");
    connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-cat-pg".parse().expect("authorization"),
    );
    let (mut connector, _) = connect_async(connector_request).await.expect("connector");

    // Open a regular session follow first: it owns the only Host session.follow.
    let session_url = format!(
        "ws://{address}/v1/mobile/events/ws?deviceId=dev-cat-pg&workspaceId=ws-1&sessionId=ses-1&accessToken={}",
        session.access_token
    );
    let (mut session_client, _) = connect_async(session_url.as_str())
        .await
        .expect("session ws");
    let follow_command = next_json(&mut connector).await;
    assert_eq!(follow_command["method"], "session.follow");
    let follow_id = follow_command["params"]["followId"]
        .as_str()
        .expect("follow id")
        .to_owned();
    let wire = follow_command["requestId"]
        .as_str()
        .expect("wire id")
        .to_owned();
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": wire,
                "result": {"sessionId": "ses-1", "events": [], "messages": []},
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("follow result");
    assert_eq!(
        next_json(&mut session_client).await["type"],
        "follow.result"
    );

    // Catalog WS upgrades with header Bearer token and query accessToken alike.
    let mut header_catalog = connect_catalog(
        address,
        "deviceId=dev-cat-pg&workspaceId=ws-1",
        Some(&session.access_token),
    )
    .await;
    let mut query_catalog = connect_catalog(
        address,
        &format!(
            "deviceId=dev-cat-pg&workspaceId=ws-1&accessToken={}",
            session.access_token
        ),
        None,
    )
    .await;
    let mut ws2_catalog = connect_catalog(
        address,
        "deviceId=dev-cat-pg&workspaceId=ws-2",
        Some(&session.access_token),
    )
    .await;

    // No additional Host session.follow is executed for catalog subscriptions.
    assert_no_connector_frame(&mut connector, Duration::from_millis(200)).await;

    send_event(
        &mut connector,
        "session.event",
        json!({"type": "user/message", "payload": {"text": "hello"}}),
    )
    .await;
    send_event(
        &mut connector,
        "session.event",
        json!({"type": "tool/start", "name": "secret"}),
    )
    .await;
    send_event(&mut connector, "assistant.stream", json!({"text": "delta"})).await;

    // Original session client keeps its exact mobile filter and original kinds.
    let original = next_json(&mut session_client).await;
    assert_eq!(original["kind"], "session.event");
    assert_eq!(original["sessionId"], "ses-1");
    assert_eq!(original["data"]["type"], "user/message");
    let stream = next_json(&mut session_client).await;
    assert_eq!(stream["kind"], "assistant.stream");
    assert_no_client_frame(&mut session_client, Duration::from_millis(150)).await;

    // Catalog clients receive only a type hint, never message payload or tool arguments.
    for catalog in [&mut header_catalog, &mut query_catalog] {
        let first = next_json(catalog).await;
        assert_eq!(first["kind"], "session.summary");
        assert_eq!(first["sessionId"], CATALOG_SESSION_ID);
        assert_eq!(first["data"], json!({"type": "user/message"}));
        assert!(first["data"].get("payload").is_none());
        assert_no_client_frame(catalog, Duration::from_millis(100)).await;
    }
    assert_no_client_frame(&mut ws2_catalog, Duration::from_millis(100)).await;

    // Real PG visibility revocation closes live subscriptions via RevocationRegistry.
    let revoker = PgPromptRevoker::new(
        database.clone(),
        PromptRevocationGate::new(),
        revocations.clone(),
    );
    revoker
        .set_workspace_visibility(
            "usr-cat-pg",
            &DeviceId::new("dev-cat-pg").expect("device"),
            &WorkspaceId::new("ws-1").expect("workspace"),
            false,
        )
        .await
        .expect("revoke ws-1 visibility");

    for client in [
        &mut session_client,
        &mut header_catalog,
        &mut query_catalog,
        &mut ws2_catalog,
    ] {
        expect_unauthorized_close(client).await;
    }

    // Only the real session follow emits session.unfollow, with its own followId.
    let unfollow = next_json(&mut connector).await;
    assert_eq!(unfollow["method"], "session.unfollow");
    assert_eq!(unfollow["params"]["sessionId"], "ses-1");
    assert_eq!(unfollow["params"]["followId"], follow_id);
    let unfollow_wire = unfollow["requestId"].as_str().expect("unfollow wire");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": unfollow_wire,
                "result": {"unfollowed": true},
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("unfollow result");
    assert_no_connector_frame(&mut connector, Duration::from_millis(200)).await;

    // Workspace read is re-evaluated from PG on new catalog connections: ws-1
    // is now hidden (403), while ws-2 remains readable.
    let denied = http
        .get(&catalog_url)
        .bearer_auth(&session.access_token)
        .send()
        .await
        .expect("denied response");
    assert_eq!(denied.status().as_u16(), 403);
    let denied_body: Value = denied.json().await.expect("denied JSON");
    assert_eq!(denied_body["error"]["code"], "forbidden");
    let mut ws2_reconnect = connect_catalog(
        address,
        "deviceId=dev-cat-pg&workspaceId=ws-2",
        Some(&session.access_token),
    )
    .await;
    ws2_reconnect.close(None).await.ok();

    follow.shutdown().await;
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn connect_catalog(
    address: std::net::SocketAddr,
    query: &str,
    bearer: Option<&str>,
) -> Client {
    let mut request = format!("ws://{address}/v1/mobile/session-catalog/ws?{query}")
        .into_client_request()
        .expect("catalog request");
    if let Some(bearer) = bearer {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {bearer}").parse().expect("authorization"),
        );
    }
    connect_async(request).await.expect("catalog ws").0
}

async fn expect_unauthorized_close(client: &mut Client) {
    let error = next_json(client).await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["error"]["code"], "unauthorized");
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match client.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .expect("close frame");
}

async fn send_event(connector: &mut Client, kind: &str, data: Value) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": format!("event-{kind}-{}", data["type"].as_str().unwrap_or("stream")),
                "deviceId": "dev-cat-pg",
                "sessionId": "ses-1",
                "workspaceId": "ws-1",
                "kind": kind,
                "occurredAt": "2026-01-01T00:00:00Z",
                "data": data,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("event");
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

async fn assert_no_client_frame(client: &mut Client, wait: Duration) {
    assert!(
        tokio::time::timeout(wait, client.next()).await.is_err(),
        "unexpected client frame"
    );
}

async fn assert_no_connector_frame(connector: &mut Client, wait: Duration) {
    assert!(
        tokio::time::timeout(wait, connector.next()).await.is_err(),
        "unexpected connector command frame"
    );
}

async fn seed(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-cat-pg','catalog-pg@example.test','Catalog PG',$1,'member','active',now(),now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("user");
    sqlx::query(
        r#"INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-cat-pg','Catalog PG','fingerprint-cat-pg','0.4.0','usr-cat-pg','offline',
                 '[{"id":"ws-1","name":"Workspace 1","path":"/workspace/1"},{"id":"ws-2","name":"Workspace 2","path":"/workspace/2"}]'::jsonb,
                 '["read","prompt"]'::jsonb,$1,now(),now())"#,
    )
    .bind(device_token_hash("dct-cat-pg"))
    .execute(database.pool())
    .await
    .expect("device");
}
