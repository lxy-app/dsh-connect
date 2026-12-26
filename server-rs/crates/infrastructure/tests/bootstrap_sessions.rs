use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    bootstrap_sessions::bootstrap_rest_router,
    connector::{ConnectorHub, connector_router},
};
use dsh_connect_app::{
    CommandTransportProvider, DurableCommandService, PromptRevocationGate, device_token_hash,
};
use dsh_connect_infrastructure::{devices::PgDeviceStore, idempotency::PgIdempotencyStore};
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
async fn bootstrap_sessions_cover_reads_durable_replay_and_cancel() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-bootstrap','Desktop','fingerprint','0.3.3','offline',
                 '[{\"id\":\"ws-1\",\"name\":\"Workspace\",\"path\":\"/workspace\"}]'::jsonb,
                 '[\"read\",\"prompt\",\"cancel\"]'::jsonb,$1,now(),now())",
    )
    .bind(device_token_hash("dct-bootstrap"))
    .execute(database.pool())
    .await
    .expect("seed desktop");

    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let app = bootstrap_rest_router(
        hub.clone(),
        commands,
        devices.clone(),
        PromptRevocationGate::new(),
        secrecy::SecretString::from("bootstrap-secret"),
    )
    .merge(connector_router(devices, hub));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });
    let http = reqwest::Client::new();
    let mut connector = connect(address, "dct-bootstrap").await;

    let unauthorized = http
        .get(format!(
            "http://{address}/v1/sessions?deviceId=dev-bootstrap"
        ))
        .send()
        .await
        .expect("unauthorized");
    assert_eq!(unauthorized.status(), 401);
    assert_eq!(
        unauthorized.json::<Value>().await.expect("error")["error"]["code"],
        "unauthorized"
    );

    let listed = tokio::spawn(
        http.get(format!(
            "http://{address}/v1/sessions?deviceId=dev-bootstrap&workspaceId=ws-1&timeoutMs=2000"
        ))
        .bearer_auth("bootstrap-secret")
        .send(),
    );
    let command = next_json(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(command["params"], json!({"workspaceId": "ws-1"}));
    assert_eq!(command["timeoutMs"], 2000);
    respond(&mut connector, &command, json!({"sessions": []})).await;
    let listed = listed.await.expect("list task").expect("list");
    let listed_status = listed.status();
    let listed_body = listed.text().await.expect("list body");
    assert_eq!(listed_status, 200, "{listed_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&listed_body).expect("list JSON"),
        json!({"sessions": []})
    );

    let create_body = json!({
        "requestId": "req-bootstrap-create",
        "deviceId": "dev-bootstrap",
        "workspaceId": "ws-1",
        "timeoutMs": 2000
    });
    let created = tokio::spawn(
        http.post(format!("http://{address}/v1/sessions"))
            .bearer_auth("bootstrap-secret")
            .json(&create_body)
            .send(),
    );
    let command = next_json(&mut connector).await;
    assert_eq!(command["method"], "session.create");
    assert_eq!(command["requestId"], "req-bootstrap-create");
    assert_eq!(command["params"], json!({"workspaceId": "ws-1"}));
    respond(
        &mut connector,
        &command,
        json!({"sessionId": "ses-bootstrap", "workspaceId": "ws-1"}),
    )
    .await;
    let created = created.await.expect("create task").expect("create");
    assert_eq!(created.status(), 200);
    let created_body = created.json::<Value>().await.expect("create JSON");
    assert_eq!(created_body["sessionId"], "ses-bootstrap");

    let replay = http
        .post(format!("http://{address}/v1/sessions"))
        .bearer_auth("bootstrap-secret")
        .json(&create_body)
        .send()
        .await
        .expect("create replay");
    assert_eq!(replay.status(), 200);
    assert_eq!(
        replay.json::<Value>().await.expect("replay JSON"),
        created_body
    );
    assert_no_frame(&mut connector).await;

    let page = tokio::spawn(http
        .get(format!(
            "http://{address}/v1/sessions/ses-bootstrap/page?deviceId=dev-bootstrap&cursor=42&limit=50&timeoutMs=2000"
        ))
        .bearer_auth("bootstrap-secret")
        .send());
    let command = next_json(&mut connector).await;
    assert_eq!(command["method"], "session.page");
    assert_eq!(
        command["params"],
        json!({"cursor": "42", "limit": 50, "sessionId": "ses-bootstrap"})
    );
    respond(
        &mut connector,
        &command,
        json!({"items": [], "nextCursor": "41"}),
    )
    .await;
    let page = page.await.expect("page task").expect("page");
    assert_eq!(page.status(), 200);
    assert_eq!(
        page.json::<Value>().await.expect("page JSON")["nextCursor"],
        "41"
    );

    let prompt_body = json!({
        "requestId": "req-bootstrap-prompt",
        "deviceId": "dev-bootstrap",
        "mode": "queue",
        "content": [{"type": "text", "text": "<hello>"}],
        "clientTimeZone": "UTC",
        "timeoutMs": 2000
    });
    let prompted = tokio::spawn(
        http.post(format!("http://{address}/v1/sessions/ses-bootstrap/prompt"))
            .bearer_auth("bootstrap-secret")
            .json(&prompt_body)
            .send(),
    );
    let (raw_command, command) = next_json_raw(&mut connector).await;
    assert_eq!(command["method"], "session.prompt");
    assert_eq!(command["requestId"], "req-bootstrap-prompt");
    assert_eq!(
        command["params"],
        json!({
            "clientTimeZone": "UTC",
            "content": [{"type": "text", "text": "<hello>"}],
            "mode": "queue",
            "sessionId": "ses-bootstrap"
        })
    );
    assert!(
        raw_command.contains(r#"\u003chello\u003e"#),
        "{raw_command}"
    );
    respond(
        &mut connector,
        &command,
        json!({
            "sessionId": "ses-bootstrap",
            "requestId": "req-bootstrap-prompt",
            "status": "accepted"
        }),
    )
    .await;
    let prompted = prompted.await.expect("prompt task").expect("prompt");
    assert_eq!(prompted.status(), 200);
    let prompt_result = prompted.json::<Value>().await.expect("prompt JSON");

    let prompt_replay = http
        .post(format!("http://{address}/v1/sessions/ses-bootstrap/prompt"))
        .bearer_auth("bootstrap-secret")
        .json(&prompt_body)
        .send()
        .await
        .expect("prompt replay");
    assert_eq!(prompt_replay.status(), 200);
    assert_eq!(
        prompt_replay
            .json::<Value>()
            .await
            .expect("prompt replay JSON"),
        prompt_result
    );
    assert_no_frame(&mut connector).await;

    let mut conflict_body = prompt_body.clone();
    conflict_body["content"][0]["text"] = Value::String("changed".to_owned());
    let conflict = http
        .post(format!("http://{address}/v1/sessions/ses-bootstrap/prompt"))
        .bearer_auth("bootstrap-secret")
        .json(&conflict_body)
        .send()
        .await
        .expect("idempotency conflict");
    assert_eq!(conflict.status(), 409);
    assert_eq!(
        conflict.json::<Value>().await.expect("conflict JSON")["error"]["code"],
        "idempotency_conflict"
    );
    assert_no_frame(&mut connector).await;

    let cancelled = tokio::spawn(
        http.post(format!("http://{address}/v1/sessions/ses-bootstrap/cancel"))
            .bearer_auth("bootstrap-secret")
            .json(&json!({
                "requestId": "req-bootstrap-cancel",
                "deviceId": "dev-bootstrap",
                "timeoutMs": 2000
            }))
            .send(),
    );
    let command = next_json(&mut connector).await;
    assert_eq!(command["method"], "session.cancel");
    assert_eq!(command["requestId"], "req-bootstrap-cancel");
    assert_eq!(command["params"], json!({"sessionId": "ses-bootstrap"}));
    respond(&mut connector, &command, json!({"accepted": true})).await;
    let cancelled = cancelled.await.expect("cancel task").expect("cancel");
    assert_eq!(cancelled.status(), 200);
    assert_eq!(
        cancelled.json::<Value>().await.expect("cancel JSON"),
        json!({"accepted": true})
    );

    let invalid = http
        .post(format!("http://{address}/v1/sessions"))
        .bearer_auth("bootstrap-secret")
        .json(&json!({
            "requestId": "req-unknown-field",
            "deviceId": "dev-bootstrap",
            "workspaceId": "ws-1",
            "unknown": true
        }))
        .send()
        .await
        .expect("strict body");
    assert_eq!(invalid.status(), 400);
    assert_no_frame(&mut connector).await;

    sqlx::query("UPDATE devices SET scopes = '[\"read\"]'::jsonb WHERE id = 'dev-bootstrap'")
        .execute(database.pool())
        .await
        .expect("remove prompt and cancel grants");
    let denied_cancel = http
        .post(format!("http://{address}/v1/sessions/ses-bootstrap/cancel"))
        .bearer_auth("bootstrap-secret")
        .json(&json!({
            "requestId": "req-cancel-denied",
            "deviceId": "dev-bootstrap"
        }))
        .send()
        .await
        .expect("denied cancel");
    assert_eq!(denied_cancel.status(), 403);
    assert_no_frame(&mut connector).await;

    let denied_prompt = json!({
        "requestId": "req-prompt-denied",
        "deviceId": "dev-bootstrap",
        "mode": "queue",
        "content": [{"type": "text", "text": "must not execute"}]
    });
    for _ in 0..2 {
        let denied = http
            .post(format!("http://{address}/v1/sessions/ses-bootstrap/prompt"))
            .bearer_auth("bootstrap-secret")
            .json(&denied_prompt)
            .send()
            .await
            .expect("denied prompt");
        assert_eq!(denied.status(), 403);
        assert_eq!(
            denied.json::<Value>().await.expect("denied prompt JSON")["error"]["code"],
            "forbidden"
        );
        assert_no_frame(&mut connector).await;
    }
    let denied_records: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM idempotency_records WHERE request_id = 'req-prompt-denied'",
    )
    .fetch_one(database.pool())
    .await
    .expect("durable denied outcome");
    assert_eq!(denied_records, 1);

    sqlx::query(
        "UPDATE devices SET scopes = '[\"prompt\"]'::jsonb, workspaces = '[]'::jsonb
         WHERE id = 'dev-bootstrap'",
    )
    .execute(database.pool())
    .await
    .expect("remove workspace grant");
    let denied_workspace = http
        .post(format!("http://{address}/v1/sessions"))
        .bearer_auth("bootstrap-secret")
        .json(&json!({
            "requestId": "req-workspace-denied",
            "deviceId": "dev-bootstrap",
            "workspaceId": "ws-1"
        }))
        .send()
        .await
        .expect("denied workspace");
    assert_eq!(denied_workspace.status(), 403);
    assert_no_frame(&mut connector).await;

    sqlx::query("UPDATE devices SET scopes = '[]'::jsonb WHERE id = 'dev-bootstrap'")
        .execute(database.pool())
        .await
        .expect("remove read grant");
    let denied_list = http
        .get(format!(
            "http://{address}/v1/sessions?deviceId=dev-bootstrap"
        ))
        .bearer_auth("bootstrap-secret")
        .send()
        .await
        .expect("denied list");
    assert_eq!(denied_list.status(), 403);
    assert_no_frame(&mut connector).await;
    let missing = http
        .get(format!("http://{address}/v1/sessions?deviceId=dev-missing"))
        .bearer_auth("bootstrap-secret")
        .send()
        .await
        .expect("missing device");
    assert_eq!(missing.status(), 404);
    assert_no_frame(&mut connector).await;

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn connect(address: std::net::SocketAddr, token: &str) -> Client {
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
    next_json_raw(client).await.1
}

async fn next_json_raw(client: &mut Client) -> (String, Value) {
    let message = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text frame");
    };
    let value = serde_json::from_str(text.as_str()).expect("JSON frame");
    (text.to_string(), value)
}

async fn respond(client: &mut Client, command: &Value, result: Value) {
    let response = json!({
        "v": 1,
        "type": "result",
        "requestId": command["requestId"],
        "result": result
    });
    client
        .send(Message::Text(response.to_string().into()))
        .await
        .expect("result");
}

async fn assert_no_frame(client: &mut Client) {
    let frame = tokio::time::timeout(Duration::from_millis(100), client.next()).await;
    assert!(frame.is_err(), "unexpected Connector frame: {frame:?}");
}
