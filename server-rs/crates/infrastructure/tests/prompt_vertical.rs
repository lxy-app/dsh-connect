use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::connector::{ConnectorHub, connector_router};
use dsh_connect_app::{
    CommandActor, CommandResult, CommandTransportProvider, DurableCommandService, PromptMode,
    PromptRequest, PromptService, RevocationRegistry, device_token_hash, mobile_wire_request_id,
    request_hash,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, SessionId, UserId, WorkspaceId};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn prompt_runs_through_pg_hub_and_real_connector_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_device(&database).await;

    let hub = ConnectorHub::new();
    let device_store = Arc::new(PgDeviceStore::new(database.clone()));
    let app = connector_router(device_store, hub.clone());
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
        "Bearer dct-vertical".parse().expect("authorization"),
    );
    let (mut client, _) = connect_async(request).await.expect("connector");
    wait_for(|| hub.len() == 1).await;

    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let prompts = PromptService::new(
        commands,
        Arc::new(PgPromptAuthorizer::new(database.clone())),
    );
    let prompt = prompt_request("req-vertical", "ws-1", CommandActor::Bootstrap);
    let executing = tokio::spawn({
        let prompts = prompts.clone();
        let prompt = prompt.clone();
        async move { prompts.execute(prompt).await }
    });
    let command = next_command(&mut client).await;
    assert_eq!(command.request_id, "req-vertical");
    assert_eq!(command.method, "session.prompt");
    assert_eq!(command.timeout_ms, 2000);
    let expected_params = r#"{"clientTimeZone":"UTC","content":[{"type":"text","text":"fix \u003ctests\u003e"}],"mode":"queue","sessionId":"ses-1"}"#;
    assert_eq!(command.params.get(), expected_params);
    client
        .send(Message::Text(
            r#"{"v":1,"type":"result","requestId":"req-vertical","result":{"requestId":"req-vertical","status":"accepted"}}"#.into(),
        ))
        .await
        .expect("send result");
    let accepted = executing
        .await
        .expect("prompt task")
        .expect("prompt service");
    assert_eq!(
        ok(accepted),
        br#"{"requestId":"req-vertical","status":"accepted"}"#
    );
    let stored_hash: String = sqlx::query_scalar(
        "SELECT request_hash FROM idempotency_records WHERE actor_user_id = '' AND request_id = 'req-vertical'",
    )
    .fetch_one(database.pool())
    .await
    .expect("stored hash");
    assert_eq!(
        stored_hash,
        request_hash(
            DurableMethod::SessionPrompt,
            &DeviceId::new("dev-vertical").expect("device"),
            expected_params.as_bytes(),
        )
    );

    let replay = prompts.execute(prompt).await.expect("replay");
    assert_eq!(
        ok(replay),
        br#"{"requestId":"req-vertical","status":"accepted"}"#
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), client.next())
            .await
            .is_err()
    );

    let denied = prompts
        .execute(prompt_request(
            "req-denied",
            "ws-denied",
            CommandActor::Bootstrap,
        ))
        .await
        .expect("denied");
    assert_eq!(error(denied).code, "forbidden");
    let mobile_request = prompt_request(
        "req-mobile",
        "ws-1",
        CommandActor::Mobile(UserId::new("usr-mobile").expect("user")),
    );
    let mobile_wire = mobile_wire_request_id(
        Some(&UserId::new("usr-mobile").expect("user")),
        &RequestId::new("req-mobile").expect("request"),
    );
    let executing_mobile = tokio::spawn({
        let prompts = prompts.clone();
        let mobile_request = mobile_request.clone();
        async move { prompts.execute(mobile_request).await }
    });
    let mobile_command = next_command(&mut client).await;
    assert_eq!(mobile_command.request_id, mobile_wire);
    client
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{mobile_wire}","result":{{"requestId":"{mobile_wire}","status":"accepted"}}}}"#
            )
            .into(),
        ))
        .await
        .expect("send mobile result");
    let mobile = executing_mobile
        .await
        .expect("mobile task")
        .expect("mobile prompt");
    assert_eq!(
        ok(mobile),
        br#"{"requestId":"req-mobile","status":"accepted"}"#
    );
    let events = RevocationRegistry::new();
    let revoker = PgPromptRevoker::new(database.clone(), prompts.revocation_gate(), events);
    revoker
        .set_workspace_visibility(
            "usr-mobile",
            &DeviceId::new("dev-vertical").expect("device"),
            &WorkspaceId::new("ws-1").expect("workspace"),
            false,
        )
        .await
        .expect("revoke mobile visibility");
    let revoked_replay = prompts
        .execute(mobile_request)
        .await
        .expect("revoked replay");
    assert_eq!(error(revoked_replay).code, "forbidden");
    assert!(
        tokio::time::timeout(Duration::from_millis(100), client.next())
            .await
            .is_err()
    );

    drop(client);
    wait_for(|| hub.is_empty()).await;
    let offline = prompts
        .execute(prompt_request(
            "req-offline",
            "ws-1",
            CommandActor::Bootstrap,
        ))
        .await
        .expect("offline");
    assert_eq!(error(offline).code, "device_offline");
    let offline_records: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM idempotency_records WHERE request_id = 'req-offline'",
    )
    .fetch_one(database.pool())
    .await
    .expect("offline is not durable");
    assert_eq!(offline_records, 0);

    prompts.shutdown().await;
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn seed_device(database: &PgDatabase) {
    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, status, workspaces, scopes,
          device_token_hash, created_at, updated_at)
         VALUES ('dev-vertical', 'Vertical', 'fingerprint', '0.3.3', 'offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt","cancel"]'::jsonb, $1, now(), now())"#,
    )
    .bind(device_token_hash("dct-vertical"))
    .execute(database.pool())
    .await
    .expect("seed device");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ('usr-mobile', 'mobile@example.test', 'Mobile', 'hash', 'member', 'active', now(), now())",
    )
    .execute(database.pool())
    .await
    .expect("seed mobile user");
    sqlx::query(
        r#"INSERT INTO access_policies
         (id, name, enabled, member_ids, rules, revision, created_at, updated_at)
         VALUES ('ap-mobile', 'Mobile', true, '["usr-mobile"]'::jsonb,
                 '[{"deviceId":"dev-vertical","workspaceIds":["ws-1"],"scopes":["prompt"]}]'::jsonb,
                 1, now(), now())"#,
    )
    .execute(database.pool())
    .await
    .expect("seed mobile policy");
}

fn prompt_request(request_id: &str, workspace_id: &str, actor: CommandActor) -> PromptRequest {
    PromptRequest {
        actor,
        request_id: RequestId::new(request_id).expect("request"),
        device_id: DeviceId::new("dev-vertical").expect("device"),
        workspace_id: WorkspaceId::new(workspace_id).expect("workspace"),
        session_id: SessionId::new("ses-1").expect("session"),
        mode: PromptMode::Queue,
        text: "fix <tests>".to_owned(),
        timeout: Duration::from_secs(2),
        attachments: Vec::new(),
        expert: None,
    }
}

#[derive(Deserialize)]
struct TestCommand {
    #[serde(rename = "requestId")]
    request_id: String,
    method: String,
    params: Box<RawValue>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: u64,
}

async fn next_command(client: &mut Client) -> TestCommand {
    let message = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("command timeout")
        .expect("command")
        .expect("command websocket");
    let Message::Text(text) = message else {
        panic!("expected text command");
    };
    serde_json::from_str(text.as_str()).expect("command JSON")
}

fn ok(result: Arc<CommandResult>) -> Vec<u8> {
    result.as_ref().as_ref().expect("success").clone()
}

fn error(result: Arc<CommandResult>) -> dsh_connect_app::StoredCommandError {
    result.as_ref().as_ref().expect_err("error").clone()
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
