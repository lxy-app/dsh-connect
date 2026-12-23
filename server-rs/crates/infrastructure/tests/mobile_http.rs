use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    attachments::AttachmentService,
    connector::{ConnectorHub, connector_router},
    mobile::mobile_router_with_revoker,
    sessions::MobileSessionService,
};
use dsh_connect_app::{
    CommandTransportProvider, DurableCommandService, MobileAuthService, MobileEventIdentity,
    PromptService, RevocationReason, RevocationRegistry, device_token_hash, mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, RequestId, UserId};
use dsh_connect_infrastructure::{
    attachments::PgAttachmentStore,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    postgres::PgDatabase,
    prompt::PgPromptAuthorizer,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn mobile_login_http_prompt_refresh_and_logout_form_a_real_closed_loop() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_fixtures(&database).await;
    let hub = ConnectorHub::new();
    let events = RevocationRegistry::new();
    let mobile_store = PgMobileAuthStore::new(database.clone());
    let auth = MobileAuthService::new(Arc::new(mobile_store.clone()));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let prompts = PromptService::new(
        DurableCommandService::with_provider(idempotency.clone(), transports),
        access.clone(),
    );
    let revoker =
        PgMobileSessionRevoker::new(mobile_store, prompts.revocation_gate(), events.clone());
    let attachments = AttachmentService::new(
        Arc::new(PgAttachmentStore::new(database.clone())),
        access.clone(),
        access.clone(),
        devices.clone(),
        PathBuf::from("/unused-mobile-http-attachments"),
        "off",
    );
    let sessions = MobileSessionService::new(
        hub.clone(),
        devices.clone(),
        access,
        prompts.clone(),
        attachments,
        idempotency,
    );
    let app = connector_router(devices, hub.clone())
        .merge(mobile_router_with_revoker(
            auth.clone(),
            prompts.clone(),
            Arc::new(revoker),
        ))
        .merge(sessions.router(auth));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .expect("server");
    });
    let mut connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-http".parse().expect("authorization"),
    );
    let (mut connector, _) = connect_async(connector_request).await.expect("connector");
    let http = reqwest::Client::new();
    let base_url = format!("http://{address}");

    let login = http
        .post(format!("{base_url}/v1/mobile/auth/login"))
        .json(&json!({
            "email": "mobile@example.test",
            "password": "correct-password",
            "deviceName": "Phone",
            "platform": "ios",
            "appVersion": "1.0.0"
        }))
        .send()
        .await
        .expect("login response");
    assert_eq!(login.status(), 200);
    let login: Value = login.json().await.expect("login JSON");
    let access = login["accessToken"].as_str().expect("access").to_owned();
    let refresh = login["refreshToken"].as_str().expect("refresh").to_owned();
    let me = http
        .get(format!("{base_url}/v1/mobile/me"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("me");
    assert_eq!(me.status(), 200);
    let query_token = http
        .get(format!("{base_url}/v1/mobile/me?accessToken={access}"))
        .send()
        .await
        .expect("query token rejected");
    assert_eq!(query_token.status(), 401);

    let prompt_body = json!({
        "requestId": "req-http",
        "deviceId": "dev-http",
        "workspaceId": "ws-1",
        "mode": "queue",
        "text": "continue",
        "timeoutMs": 2000
    });
    let executing = tokio::spawn({
        let http = http.clone();
        let url = format!("{base_url}/v1/mobile/sessions/ses-1/prompt");
        let access = access.clone();
        let prompt_body = prompt_body.clone();
        async move {
            http.post(url)
                .bearer_auth(access)
                .json(&prompt_body)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    let wire = mobile_wire_request_id(
        Some(&UserId::new("usr-mobile").expect("user")),
        &RequestId::new("req-http").expect("request"),
    );
    assert_eq!(command["requestId"], wire);
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{wire}","result":{{"requestId":"{wire}","status":"accepted"}}}}"#
            )
            .into(),
        ))
        .await
        .expect("send prompt result");
    let response = executing
        .await
        .expect("prompt task")
        .expect("prompt response");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.bytes().await.expect("prompt bytes"),
        br#"{"requestId":"req-http","status":"accepted"}"#[..]
    );
    let replay = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&access)
        .json(&prompt_body)
        .send()
        .await
        .expect("replay");
    assert_eq!(replay.status(), 200);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err()
    );

    let queue_path = "/v1/mobile/sessions/ses-1/queue";
    let unauthenticated = http
        .get(format!(
            "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&offset=bad"
        ))
        .send()
        .await
        .expect("unauthenticated queue request");
    assert_eq!(unauthenticated.status(), 401);
    let invalid_cursor = http
        .get(format!(
            "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&itemId=item-1&offset=0"
        ))
        .bearer_auth(&access)
        .send()
        .await
        .expect("invalid queue cursor");
    assert_eq!(invalid_cursor.status(), 400);

    let reading = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!(
                "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1"
            ))
            .bearer_auth(access)
            .send()
            .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.list");
    assert_eq!(
        command["params"],
        json!({"sessionId":"ses-1","workspaceId":"ws-1"})
    );
    assert_eq!(command["timeoutMs"], 15_000);
    let queue_read_wire = command["requestId"].as_str().expect("queue wire id");
    assert_ne!(queue_read_wire, wire);
    let other_wire = mobile_wire_request_id(
        Some(&UserId::new("usr-other").expect("other user")),
        &RequestId::new("req-http").expect("request"),
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": queue_read_wire,
                "result": {
                    "items": [
                        {"id":"item-1","requestId":wire.clone(),"text":"continue"},
                        {"id":"item-2","requestId":other_wire.clone(),"text":"other"}
                    ],
                    "next": {"itemId":"item-2","offset":2,"revision":"rev-1"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("queue result");
    let page = reading
        .await
        .expect("queue read task")
        .expect("queue read response");
    assert_eq!(page.status(), 200);
    let page: Value = page.json().await.expect("queue page");
    assert_eq!(page["items"][0]["requestId"], "req-http");
    assert_eq!(page["items"][1]["requestId"], other_wire);
    assert_eq!(page["next"]["offset"], 2);

    let reading = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!(
                "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&itemId=item-2&offset=2&revision=rev-1"
            ))
            .bearer_auth(access)
            .send()
            .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.list");
    assert_eq!(
        command["params"],
        json!({
            "itemId":"item-2",
            "offset":2,
            "revision":"rev-1",
            "sessionId":"ses-1",
            "workspaceId":"ws-1"
        })
    );
    connector
        .send(Message::Text(
            json!({
                "v":1,
                "type":"result",
                "requestId":command["requestId"],
                "result":{"items":[]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("empty queue result");
    let empty = reading
        .await
        .expect("empty queue task")
        .expect("empty queue response");
    assert_eq!(empty.status(), 200);
    assert_eq!(
        empty.bytes().await.expect("empty queue body"),
        br#"{"items":[]}"#[..]
    );

    let invalid_action = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-queue-invalid",
            "deviceId":"dev-http",
            "workspaceId":"ws-1",
            "itemId":"item-1",
            "action":"cancel"
        }))
        .send()
        .await
        .expect("invalid queue action");
    assert_eq!(invalid_action.status(), 400);
    let strict = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-queue-strict",
            "deviceId":"dev-http",
            "workspaceId":"ws-1",
            "itemId":"item-1",
            "action":"steer",
            "text":"not allowed"
        }))
        .send()
        .await
        .expect("strict queue body");
    assert_eq!(strict.status(), 400);

    let update = json!({
        "requestId":"req-queue-steer",
        "deviceId":"dev-http",
        "workspaceId":"ws-1",
        "itemId":"item-1",
        "action":"steer"
    });
    let updating = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let update = update.clone();
        let base_url = base_url.clone();
        async move {
            http.post(format!("{base_url}{queue_path}"))
                .bearer_auth(access)
                .json(&update)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.update");
    assert_eq!(
        command["params"],
        json!({
            "action":"steer",
            "itemId":"item-1",
            "sessionId":"ses-1",
            "workspaceId":"ws-1"
        })
    );
    assert_eq!(
        command["requestId"],
        mobile_wire_request_id(
            Some(&UserId::new("usr-mobile").expect("user")),
            &RequestId::new("req-queue-steer").expect("request"),
        )
    );
    connector
        .send(Message::Text(
            json!({
                "v":1,
                "type":"result",
                "requestId":command["requestId"],
                "result":{"accepted":true}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("queue update result");
    let updated = updating
        .await
        .expect("queue update task")
        .expect("queue update response");
    assert_eq!(updated.status(), 200);
    assert_eq!(
        updated.bytes().await.expect("update body"),
        br#"{"accepted":true}"#[..]
    );

    let replay = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&update)
        .send()
        .await
        .expect("queue update replay");
    assert_eq!(replay.status(), 200);
    assert_eq!(
        replay.bytes().await.expect("replay body"),
        br#"{"accepted":true}"#[..]
    );
    let mut changed = update.clone();
    changed["itemId"] = Value::String("item-2".to_owned());
    let conflict = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&changed)
        .send()
        .await
        .expect("queue update conflict");
    assert_eq!(conflict.status(), 409);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err(),
        "queue replay and conflict must not send another command"
    );

    let strict = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId": "req-strict",
            "deviceId": "dev-http",
            "workspaceId": "ws-1",
            "mode": "queue",
            "text": "continue",
            "shell": "not-allowed"
        }))
        .send()
        .await
        .expect("strict JSON");
    assert_eq!(strict.status(), 400);

    let rotated = http
        .post(format!("{base_url}/v1/mobile/auth/refresh"))
        .json(&json!({"refreshToken": &refresh}))
        .send()
        .await
        .expect("refresh")
        .json::<Value>()
        .await
        .expect("refresh JSON");
    let old_refresh_retry = http
        .post(format!("{base_url}/v1/mobile/auth/refresh"))
        .json(&json!({"refreshToken": &refresh}))
        .send()
        .await
        .expect("refresh retry")
        .json::<Value>()
        .await
        .expect("retry JSON");
    assert_eq!(
        old_refresh_retry["refreshToken"].as_str(),
        Some(refresh.as_str())
    );
    let latest_access = old_refresh_retry["accessToken"]
        .as_str()
        .expect("latest access")
        .to_owned();
    let old_access = http
        .get(format!("{base_url}/v1/mobile/me"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("old access rejected");
    assert_eq!(old_access.status(), 401);
    assert_ne!(
        rotated["accessToken"].as_str(),
        Some(latest_access.as_str())
    );

    let mut revocation_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-mobile").expect("user"),
            mobile_device_id: MobileDeviceId::new(
                login["mobileDeviceId"].as_str().expect("mobile device id"),
            )
            .expect("mobile device"),
            device_id: DeviceId::new("dev-http").expect("desktop"),
        })
        .expect("revocation subscription");
    let logout = http
        .post(format!("{base_url}/v1/mobile/auth/logout"))
        .bearer_auth(&latest_access)
        .send()
        .await
        .expect("logout");
    assert_eq!(logout.status(), 204);
    assert_eq!(
        tokio::time::timeout(
            Duration::from_secs(2),
            revocation_subscription.wait_closed(),
        )
        .await
        .expect("revocation notification"),
        RevocationReason::MobileDeviceRevoked
    );
    let logged_out = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&latest_access)
        .json(&prompt_body)
        .send()
        .await
        .expect("logged out prompt");
    assert_eq!(logged_out.status(), 401);

    let attempts = (0..20).map(|_| {
        http.post(format!("{base_url}/v1/mobile/auth/login"))
            .json(&json!({
                "email": "mobile@example.test",
                "password": "wrong-password",
                "deviceName": "Phone",
                "platform": "ios",
                "appVersion": "1.0.0"
            }))
            .send()
    });
    let responses = futures_util::future::join_all(attempts).await;
    assert!(
        responses
            .iter()
            .any(|response| { response.as_ref().expect("rate limit response").status() == 429 })
    );

    drop(connector);
    prompts.shutdown().await;
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn next_value(
    connector: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), connector.next())
        .await
        .expect("command timeout")
        .expect("command")
        .expect("command websocket");
    let Message::Text(text) = message else {
        panic!("expected text command");
    };
    serde_json::from_str(text.as_str()).expect("command JSON")
}

async fn seed_fixtures(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ('usr-mobile', 'mobile@example.test', 'Mobile', $1, 'member', 'active', now(), now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("seed user");
    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, created_at, updated_at)
         VALUES ('dev-http', 'HTTP', 'fingerprint', '0.3.3', 'usr-mobile', 'offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt","cancel"]'::jsonb, $1, now(), now())"#,
    )
    .bind(device_token_hash("dct-http"))
    .execute(database.pool())
    .await
    .expect("seed device");
}
