use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_interactions},
    event_hub::EventHub,
    interactions::InteractionService,
};
use dsh_connect_app::{
    CommandTransportProvider, DesktopGrantService, DurableCommandService, MobileAuthService,
    MobileLoginInput, MobilePlatform, PairingService, PromptRevocationGate, RevocationRegistry,
    device_token_hash,
};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore,
    pairing::PgPairingStore,
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn mobile_interaction_filters_match_scope_and_validation_contract() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed(&database).await;

    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let gate = PromptRevocationGate::new();
    let interactions = InteractionService::new(
        commands,
        Arc::new(PgPromptAuthorizer::new(database.clone())),
        devices.clone(),
        mobile_store.clone(),
        gate.clone(),
    );
    let auth = MobileAuthService::new(mobile_store);
    let session = auth
        .login(MobileLoginInput {
            email: "interactions@example.test".to_owned(),
            password: "correct-password".to_owned(),
            device_name: "Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login");
    let grants = DesktopGrantService::new(Arc::new(PgPromptRevoker::new(
        database.clone(),
        gate,
        RevocationRegistry::new(),
    )));
    let app = connector_router_with_interactions(
        devices,
        hub,
        EventHub::new(),
        PairingService::new(Arc::new(PgPairingStore::new(database.clone()))),
        interactions.clone(),
        grants,
    )
    .merge(interactions.router(auth));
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
    let mut connector = connect(address, "dct-interactions").await;
    let http = reqwest::Client::new();
    let base = format!("http://{address}");

    send_interaction(&mut connector, "int-a", "ses-a", 0).await;
    send_interaction(&mut connector, "int-b", "ses-b", 1).await;
    let all = wait_for_interactions(&http, &base, &session.access_token, 2).await;
    assert_eq!(interaction_ids(&all), ["int-a", "int-b"]);

    let cases: [(&str, &[&str]); 10] = [
        ("deviceId=dev-interactions", &["int-a", "int-b"]),
        ("deviceId=dev-other", &[]),
        ("sessionId=ses-a", &["int-a"]),
        ("sessionId=ses-b", &["int-b"]),
        ("deviceId=dev-interactions&sessionId=ses-b", &["int-b"]),
        ("deviceId=dev-other&sessionId=ses-a", &[]),
        ("deviceId=&sessionId=", &["int-a", "int-b"]),
        ("deviceId=dev-other&deviceId=dev-interactions", &[]),
        (
            "unknown=value&deviceId=dev-interactions",
            &["int-a", "int-b"],
        ),
        (
            "deviceId=dev-interactions&sessionId=ses-a&sessionId=ses-b",
            &["int-a"],
        ),
    ];
    for (query, expected) in cases {
        let (status, body) = list(&http, &base, &session.access_token, query).await;
        assert_eq!(status, StatusCode::OK, "query {query}: {body}");
        assert_eq!(interaction_ids(&body), expected, "query {query}");
    }
    let valid_boundary = "x".repeat(128);
    let (status, body) = list(
        &http,
        &base,
        &session.access_token,
        &format!("deviceId={valid_boundary}"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["interactions"].as_array().expect("items").is_empty());

    let long_id = "x".repeat(129);
    for (query, message) in [
        (format!("deviceId={long_id}"), "valid deviceId required"),
        ("deviceId=dev%00bad".to_owned(), "valid deviceId required"),
        ("deviceId=dev%0Abad".to_owned(), "valid deviceId required"),
        (format!("sessionId={long_id}"), "valid sessionId required"),
        ("sessionId=ses%0Dbad".to_owned(), "valid sessionId required"),
        (
            "deviceId=%00&sessionId=%00".to_owned(),
            "valid deviceId required",
        ),
    ] {
        let (status, body) = list(&http, &base, &session.access_token, &query).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "query {query}");
        assert_eq!(body["v"], 1);
        assert_eq!(body["error"]["code"], "invalid_request");
        assert_eq!(body["error"]["message"], message);
        assert_eq!(body["error"]["retryable"], false);
    }

    let unauthenticated = http
        .get(format!("{base}/v1/mobile/interactions?deviceId=%00"))
        .send()
        .await
        .expect("unauthenticated response");
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err(),
        "read-only filtering produced a Connector command"
    );

    interactions.set_policy(false, 600).await;
    let (status, body) = list(&http, &base, &session.access_token, "deviceId=%00").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"interactions": []}));

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn list(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    query: &str,
) -> (StatusCode, Value) {
    let response = http
        .get(format!("{base}/v1/mobile/interactions?{query}"))
        .bearer_auth(access)
        .send()
        .await
        .expect("list interactions");
    let status = response.status();
    let body = response.json().await.expect("interaction JSON");
    (status, body)
}

async fn wait_for_interactions(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    wanted: usize,
) -> Value {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let (status, body) = list(http, base, access, "").await;
            assert_eq!(status, StatusCode::OK);
            if body["interactions"].as_array().expect("items").len() == wanted {
                return body;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("pending interaction count")
}

fn interaction_ids(body: &Value) -> Vec<&str> {
    body["interactions"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| item["interactionId"].as_str().expect("interactionId"))
        .collect()
}

async fn send_interaction(
    connector: &mut Client,
    interaction_id: &str,
    session_id: &str,
    created_offset_seconds: u64,
) {
    let now = OffsetDateTime::now_utc();
    let created_at = (now + Duration::from_secs(created_offset_seconds))
        .format(&Rfc3339)
        .expect("createdAt");
    let expires_at = (now + Duration::from_secs(600))
        .format(&Rfc3339)
        .expect("expiresAt");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": format!("event-{interaction_id}"),
                "deviceId": "dev-interactions",
                "sessionId": session_id,
                "kind": "interaction.request",
                "occurredAt": created_at,
                "data": {
                    "interactionId": interaction_id,
                    "kind": "approval",
                    "deviceId": "dev-interactions",
                    "sessionId": session_id,
                    "workspaceId": "ws-1",
                    "workspaceName": "Workspace",
                    "title": "Approval",
                    "createdAt": created_at,
                    "expiresAt": expires_at,
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("interaction event");
}

async fn connect(address: SocketAddr, token: &str) -> Client {
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    let (client, _) = connect_async(request).await.expect("connector");
    client
}

async fn seed(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-interactions','interactions@example.test','Interactions',$1,
                 'member','active',now(),now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("user");
    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-interactions','Desktop','fingerprint','0.4.0','usr-interactions','offline',
                 '[{\"id\":\"ws-1\",\"name\":\"Workspace\",\"path\":\"/workspace\"}]'::jsonb,
                 '[\"read\",\"approve\"]'::jsonb,$1,now(),now())",
    )
    .bind(device_token_hash("dct-interactions"))
    .execute(database.pool())
    .await
    .expect("desktop");
}
