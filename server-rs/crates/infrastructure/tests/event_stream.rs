use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_events},
    event_hub::EventHub,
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
async fn mobile_follow_receives_opening_filtered_events_revocation_and_unfollow() {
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
            email: "events@example.test".to_owned(),
            password: "correct-password".to_owned(),
            device_name: "Phone".to_owned(),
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
    let mut connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-events".parse().expect("authorization"),
    );
    let (mut connector, _) = connect_async(connector_request).await.expect("connector");
    let url = format!(
        "ws://{address}/v1/mobile/events/ws?deviceId=dev-events&workspaceId=ws-1&sessionId=ses-1&cursor=cursor-7&accessToken={}",
        session.access_token
    );
    let (mut mobile, _) = connect_async(url.as_str()).await.expect("mobile events");
    let follow_command = next_json(&mut connector).await;
    let mut follow_id = follow_command["params"]["followId"]
        .as_str()
        .expect("follow id")
        .to_owned();
    assert!(!follow_id.is_empty());
    assert_eq!(follow_command["method"], "session.follow");
    assert_eq!(follow_command["params"]["stream"], true);
    assert_eq!(follow_command["params"]["compact"], true);
    assert_eq!(follow_command["params"]["cursor"], "cursor-7");
    let wire = follow_command["requestId"].as_str().expect("wire id");
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{wire}","result":{{"sessionId":"ses-1","events":[],"messages":[]}}}}"#
            )
            .into(),
        ))
        .await
        .expect("opening result");
    let opening = next_json(&mut mobile).await;
    assert_eq!(opening["type"], "follow.result");
    assert_eq!(opening["result"]["sessionId"], "ses-1");
    assert_ne!(opening["requestId"], wire);

    send_event(&mut connector, "assistant.stream", json!({"text": "hello"})).await;
    let stream = next_json(&mut mobile).await;
    assert_eq!(stream["kind"], "assistant.stream");
    send_event(
        &mut connector,
        "session.event",
        json!({"type": "tool/start", "name": "secret"}),
    )
    .await;
    send_event(
        &mut connector,
        "session.event",
        json!({"type": "user/message", "text": "visible"}),
    )
    .await;
    let message = next_json(&mut mobile).await;
    assert_eq!(message["data"]["type"], "user/message");

    let mut replacement_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    replacement_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-events".parse().expect("authorization"),
    );
    let (replacement, _) = connect_async(replacement_request)
        .await
        .expect("replacement connector");
    let replaced = next_json(&mut mobile).await;
    assert_eq!(replaced["type"], "error");
    assert_eq!(replaced["error"]["code"], "device_offline");
    connector = replacement;
    mobile = connect_async(url.as_str())
        .await
        .expect("mobile after replacement")
        .0;
    let replacement_follow = next_json(&mut connector).await;
    follow_id = replacement_follow["params"]["followId"]
        .as_str()
        .expect("replacement follow id")
        .to_owned();
    let replacement_wire = replacement_follow["requestId"]
        .as_str()
        .expect("replacement wire");
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{replacement_wire}","result":{{"sessionId":"ses-1","events":[],"messages":[]}}}}"#
            )
            .into(),
        ))
        .await
        .expect("replacement opening");
    let opening = next_json(&mut mobile).await;
    assert_eq!(opening["type"], "follow.result");

    let revoker = PgPromptRevoker::new(database.clone(), PromptRevocationGate::new(), revocations);
    revoker
        .set_workspace_visibility(
            "usr-events",
            &DeviceId::new("dev-events").expect("device"),
            &WorkspaceId::new("ws-1").expect("workspace"),
            false,
        )
        .await
        .expect("revoke read access");
    let revoked = next_json(&mut mobile).await;
    assert_eq!(revoked["type"], "error");
    assert_eq!(revoked["error"]["code"], "unauthorized");
    let unfollow = next_json(&mut connector).await;
    assert_eq!(unfollow["method"], "session.unfollow");
    assert_eq!(unfollow["params"]["followId"], follow_id);
    let unfollow_wire = unfollow["requestId"].as_str().expect("unfollow wire");
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{unfollow_wire}","result":{{"unfollowed":true}}}}"#
            )
            .into(),
        ))
        .await
        .expect("unfollow result");
    follow.shutdown().await;
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn send_event(connector: &mut Client, kind: &str, data: Value) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": format!("event-{kind}"),
                "deviceId": "dev-events",
                "sessionId": "ses-1",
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
    let message = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text frame");
    };
    serde_json::from_str(text.as_str()).expect("JSON frame")
}

async fn seed(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-events','events@example.test','Events',$1,'member','active',now(),now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("user");
    sqlx::query(
        r#"INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-events','Events','fingerprint','0.3.3','usr-events','offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt"]'::jsonb,$1,now(),now())"#,
    )
    .bind(device_token_hash("dct-events"))
    .execute(database.pool())
    .await
    .expect("device");
}
