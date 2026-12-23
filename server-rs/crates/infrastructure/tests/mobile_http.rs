use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router},
    mobile::mobile_router_with_revoker,
};
use dsh_connect_app::{
    CommandTransportProvider, DurableCommandService, MobileAuthService, MobileEventIdentity,
    PromptService, RevocationReason, RevocationRegistry, device_token_hash, mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, RequestId, UserId};
use dsh_connect_infrastructure::{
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
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let prompts = PromptService::new(
        DurableCommandService::with_provider(
            Arc::new(PgIdempotencyStore::new(database.clone())),
            transports,
        ),
        Arc::new(PgPromptAuthorizer::new(database.clone())),
    );
    let revoker =
        PgMobileSessionRevoker::new(mobile_store, prompts.revocation_gate(), events.clone());
    let app = connector_router(Arc::new(PgDeviceStore::new(database.clone())), hub.clone()).merge(
        mobile_router_with_revoker(auth, prompts.clone(), Arc::new(revoker)),
    );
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
