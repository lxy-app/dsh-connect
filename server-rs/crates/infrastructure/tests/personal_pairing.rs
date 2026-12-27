use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_pairing},
    event_hub::EventHub,
    personal::{personal_mobile_device_router, personal_pairing_router},
};
use dsh_connect_app::{
    AdminService, MobileAuthService, MobileEventIdentity, MobileLoginInput, MobilePlatform,
    PairingService, PromptRevocationGate, RevocationReason, RevocationRegistry,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use dsh_connect_infrastructure::{
    admin::PgAdminStore,
    devices::PgDeviceStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    pairing::PgPairingStore,
    postgres::PgDatabase,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Method, StatusCode};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const BOOTSTRAP: &str = "bootstrap-personal";

#[tokio::test]
async fn personal_pairing_codes_are_isolated_and_drive_owner_scoped_pairing() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(
        &database,
        "usr-a",
        "personal-a@example.test",
        "Member A",
        "member",
    )
    .await;
    seed_user(
        &database,
        "usr-b",
        "personal-b@example.test",
        "Member B",
        "member",
    )
    .await;

    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let admin = AdminService::new_with_bootstrap(
        Arc::new(PgAdminStore::new(database.clone())),
        SecretString::from(BOOTSTRAP),
    );
    let session_a = admin
        .login(
            "personal-a@example.test",
            "member-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("member A login");
    let session_b = admin
        .login(
            "personal-b@example.test",
            "member-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("member B login");
    let mobile = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(database.clone())))
        .login(MobileLoginInput {
            email: "personal-a@example.test".to_owned(),
            password: "member-password".to_owned(),
            device_name: "Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login");
    let app = personal_pairing_router(
        admin,
        pairing.clone(),
        "http://server.test".to_owned(),
        SecretString::from(BOOTSTRAP),
    )
    .merge(connector_router_with_pairing(
        Arc::new(PgDeviceStore::new(database.clone())),
        ConnectorHub::new(),
        EventHub::new(),
        pairing.clone(),
    ));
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
    let http = reqwest::Client::new();
    let endpoint = format!("http://{address}/v1/me/pairing-codes");

    let missing = request(&http, Method::GET, &endpoint, None, None).await;
    assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        json(missing).await["error"]["message"],
        "bearer token required"
    );
    for method in [Method::GET, Method::POST] {
        let response = request(&http, method, &endpoint, Some(BOOTSTRAP), None).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            json(response).await["error"]["message"],
            "bootstrap token cannot manage personal resources"
        );
    }
    let mobile_response = request(
        &http,
        Method::GET,
        &endpoint,
        Some(&mobile.access_token),
        None,
    )
    .await;
    assert_eq!(mobile_response.status(), StatusCode::UNAUTHORIZED);

    let code_a = request(&http, Method::POST, &endpoint, Some(&session_a.token), None).await;
    assert_eq!(code_a.status(), StatusCode::CREATED);
    assert_eq!(code_a.headers()["cache-control"], "no-store");
    let code_a = json(code_a).await;
    assert_eq!(
        code_a
            .as_object()
            .expect("created code")
            .keys()
            .collect::<Vec<_>>(),
        ["code", "expiresAt", "pairingId", "serverUrl"]
    );
    assert_eq!(code_a["serverUrl"], "http://server.test");
    assert!(code_a["code"].as_str().expect("code").len() == 29);
    assert!(code_a.get("ownerAccount").is_none());
    let pairing_id = code_a["pairingId"].as_i64().expect("pairingId");
    let plaintext = code_a["code"].as_str().expect("plaintext").to_owned();
    let row: (String, String, String) = sqlx::query_as(
        "SELECT created_by_user_id,owner_user_id,code_hash FROM pairing_codes WHERE id = $1",
    )
    .bind(pairing_id)
    .fetch_one(database.pool())
    .await
    .expect("personal code row");
    assert_eq!((row.0.as_str(), row.1.as_str()), ("usr-a", "usr-a"));
    assert_eq!(row.2, hex::encode(Sha256::digest(plaintext.as_bytes())));

    let empty_b = request(&http, Method::GET, &endpoint, Some(&session_b.token), None).await;
    assert_eq!(empty_b.status(), StatusCode::OK);
    assert_eq!(json(empty_b).await, json!({"codes": []}));
    let legacy = pairing.create_code().await.expect("legacy admin code");
    let code_b = request(&http, Method::POST, &endpoint, Some(&session_b.token), None).await;
    assert_eq!(code_b.status(), StatusCode::CREATED);
    let code_b = json(code_b).await;
    let list_a =
        json(request(&http, Method::GET, &endpoint, Some(&session_a.token), None).await).await;
    let codes = list_a["codes"].as_array().expect("A codes");
    assert_eq!(codes.len(), 1);
    assert_eq!(codes[0]["pairingId"], pairing_id);
    assert_eq!(codes[0]["state"], "active");
    assert!(!list_a.to_string().contains(&plaintext));
    assert!(!list_a.to_string().contains(legacy.code.as_str()));
    let list_b =
        json(request(&http, Method::GET, &endpoint, Some(&session_b.token), None).await).await;
    let codes_b = list_b["codes"].as_array().expect("B codes");
    assert_eq!(codes_b.len(), 1);
    assert_eq!(codes_b[0]["pairingId"], code_b["pairingId"]);

    let before_invalid: i64 = sqlx::query_scalar("SELECT count(*) FROM pairing_codes")
        .fetch_one(database.pool())
        .await
        .expect("code count");
    let invalid = request(
        &http,
        Method::POST,
        &endpoint,
        Some(&session_a.token),
        Some(br#"{"ownerUserId":"someone-else"}"#.to_vec()),
    )
    .await;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json(invalid).await["error"]["message"],
        "invalid JSON request body"
    );
    let after_invalid: i64 = sqlx::query_scalar("SELECT count(*) FROM pairing_codes")
        .fetch_one(database.pool())
        .await
        .expect("code count");
    assert_eq!(before_invalid, after_invalid);
    for body in [
        br#"{"unexpected":true}"#.to_vec(),
        b"[]".to_vec(),
        b"{".to_vec(),
    ] {
        let response = request(
            &http,
            Method::POST,
            &endpoint,
            Some(&session_a.token),
            Some(body),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    let oversized = request(
        &http,
        Method::POST,
        &endpoint,
        Some(&session_a.token),
        Some(vec![b' '; 65 * 1024 + 1]),
    )
    .await;
    assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(json(oversized).await["error"]["code"], "payload_too_large");

    let mut connector = connect(address).await;
    send(
        &mut connector,
        json!({
            "v": 1, "type": "pair.start", "requestId": "personal-start",
            "pairingCode": plaintext, "deviceName": "Personal Desktop", "connectorVersion": "1.2.3"
        }),
    )
    .await;
    let challenge = receive(&mut connector).await;
    assert_eq!(challenge["type"], "pair.challenge");
    assert_eq!(
        challenge["ownerAccount"],
        "Member A (personal-a@example.test)"
    );
    let device_id = challenge["deviceId"].as_str().expect("device id");
    let owner: String = sqlx::query_scalar(
        "SELECT owner_user_id FROM devices WHERE id = $1 AND status = 'waiting_desktop_authorization'",
    )
    .bind(device_id)
    .fetch_one(database.pool())
    .await
    .expect("waiting device owner");
    assert_eq!(owner, "usr-a");
    let waiting =
        json(request(&http, Method::GET, &endpoint, Some(&session_a.token), None).await).await;
    let waiting_code = waiting["codes"]
        .as_array()
        .expect("waiting codes")
        .iter()
        .find(|code| code["pairingId"] == pairing_id)
        .expect("waiting code")
        .clone();
    assert_eq!(waiting_code["state"], "waiting_desktop_authorization");
    assert_eq!(waiting_code["deviceId"], device_id);

    send(
        &mut connector,
        json!({
            "v": 1, "type": "pair.authorize", "requestId": "personal-authorize",
            "pairingToken": challenge["pairingToken"],
            "workspaces": [{"id": "ws-a", "name": "A", "path": "/private/a"}],
            "scopes": ["read", "prompt"]
        }),
    )
    .await;
    let complete = receive(&mut connector).await;
    assert_eq!(complete["type"], "pair.complete");
    let device_token = complete["deviceToken"].as_str().expect("device token");
    let device_response = request(&http, Method::GET, &endpoint, Some(device_token), None).await;
    assert_eq!(device_response.status(), StatusCode::UNAUTHORIZED);
    let used =
        json(request(&http, Method::GET, &endpoint, Some(&session_a.token), None).await).await;
    let used_code = used["codes"]
        .as_array()
        .expect("used codes")
        .iter()
        .find(|code| code["pairingId"] == pairing_id)
        .expect("used code")
        .clone();
    assert_eq!(used_code["state"], "used");
    assert!(used_code.get("usedAt").is_some());
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_entries WHERE action = 'me.pairing_code.create' AND actor = 'user:usr-a'",
    )
    .fetch_one(database.pool())
    .await
    .expect("audit count");
    assert!(audit_count >= 1);

    server.abort();
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn personal_mobile_devices_are_listed_and_revoked_only_by_user() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(
        &database,
        "usr-mobile-a",
        "mobile-a@example.test",
        "Mobile A",
        "member",
    )
    .await;
    seed_user(
        &database,
        "usr-mobile-b",
        "mobile-b@example.test",
        "Mobile B",
        "member",
    )
    .await;
    let admin = AdminService::new_with_bootstrap(
        Arc::new(PgAdminStore::new(database.clone())),
        SecretString::from(BOOTSTRAP),
    );
    let session_a = admin
        .login(
            "mobile-a@example.test",
            "member-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("Web A");
    let session_b = admin
        .login(
            "mobile-b@example.test",
            "member-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("Web B");
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let mobile = MobileAuthService::new(mobile_store.clone());
    let phone_a = mobile_login(&mobile, "mobile-a@example.test", "Phone A1").await;
    let phone_a2 = mobile_login(&mobile, "mobile-a@example.test", "Phone A2").await;
    let phone_b = mobile_login(&mobile, "mobile-b@example.test", "Phone B").await;
    let revocations = RevocationRegistry::new();
    let revoker = Arc::new(PgMobileSessionRevoker::new(
        mobile_store.as_ref().clone(),
        PromptRevocationGate::new(),
        revocations.clone(),
    ));
    let app = personal_mobile_device_router(
        admin,
        mobile.clone(),
        revoker,
        SecretString::from(BOOTSTRAP),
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
    let http = reqwest::Client::new();
    let endpoint = format!("http://{address}/v1/me/mobile-devices");

    let list_a =
        json(request(&http, Method::GET, &endpoint, Some(&session_a.token), None).await).await;
    let devices_a = list_a["devices"].as_array().expect("A mobile devices");
    assert_eq!(devices_a.len(), 2);
    for id in [&phone_a.actor.device.id, &phone_a2.actor.device.id] {
        assert!(list_a.to_string().contains(id.as_str()));
    }
    assert!(
        !list_a
            .to_string()
            .contains(phone_b.actor.device.id.as_str())
    );
    assert!(list_a.to_string().contains("Phone A1"));
    assert!(!list_a.to_string().contains("accessToken"));
    let list_b =
        json(request(&http, Method::GET, &endpoint, Some(&session_b.token), None).await).await;
    assert_eq!(list_b["devices"].as_array().expect("B devices").len(), 1);
    assert_eq!(
        list_b["devices"][0]["mobileDeviceId"],
        phone_b.actor.device.id.as_str()
    );
    let bootstrap = request(&http, Method::GET, &endpoint, Some(BOOTSTRAP), None).await;
    assert_eq!(bootstrap.status(), StatusCode::FORBIDDEN);

    let revoke_path = format!("{endpoint}/{}/revoke", phone_a.actor.device.id.as_str());
    let forbidden = request(
        &http,
        Method::POST,
        &revoke_path,
        Some(&session_b.token),
        None,
    )
    .await;
    assert_eq!(forbidden.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        json(forbidden).await["error"]["message"],
        "mobile device not found"
    );
    assert!(mobile.authenticate(&phone_a.access_token).await.is_ok());
    let mut subscription = revocations
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-mobile-a").expect("user"),
            mobile_device_id: MobileDeviceId::new(phone_a.actor.device.id.as_str())
                .expect("mobile"),
            device_id: DeviceId::new("dev-mobile").expect("device"),
        })
        .expect("subscription");
    let revoked = request(
        &http,
        Method::POST,
        &revoke_path,
        Some(&session_a.token),
        None,
    )
    .await;
    assert_eq!(revoked.status(), StatusCode::OK);
    assert_eq!(json(revoked).await, json!({"status": "revoked"}));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), subscription.wait_closed())
            .await
            .expect("revocation"),
        RevocationReason::MobileDeviceRevoked
    );
    assert!(mobile.authenticate(&phone_a.access_token).await.is_err());
    assert!(mobile.authenticate(&phone_a2.access_token).await.is_ok());
    let row: (String, String, String, String, bool) = sqlx::query_as(
        "SELECT status,access_token_hash,refresh_token_hash,
                COALESCE(previous_refresh_token_hash,''),revoked_at IS NOT NULL
         FROM mobile_devices WHERE id = $1",
    )
    .bind(phone_a.actor.device.id.as_str())
    .fetch_one(database.pool())
    .await
    .expect("revoked mobile row");
    assert_eq!(row.0, "revoked");
    assert!(row.1.is_empty() && row.2.is_empty() && row.3.is_empty());
    assert!(row.4);
    let repeated = request(
        &http,
        Method::POST,
        &revoke_path,
        Some(&session_a.token),
        None,
    )
    .await;
    assert_eq!(repeated.status(), StatusCode::OK);
    let audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_entries
         WHERE action = 'me.mobile_device.revoke' AND actor = 'user:usr-mobile-a'",
    )
    .fetch_one(database.pool())
    .await
    .expect("audit");
    assert!(audit >= 1);

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn mobile_login(
    mobile: &MobileAuthService,
    email: &str,
    device_name: &str,
) -> dsh_connect_app::MobileSession {
    mobile
        .login(MobileLoginInput {
            email: email.to_owned(),
            password: "member-password".to_owned(),
            device_name: device_name.to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login")
}

async fn request(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
) -> reqwest::Response {
    let mut request = http.request(method, url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.body(body);
    }
    request.send().await.expect("HTTP response")
}

async fn json(response: reqwest::Response) -> Value {
    response.json().await.expect("JSON response")
}

async fn connect(address: SocketAddr) -> Client {
    connect_async(format!("ws://{address}/v1/connector/ws").as_str())
        .await
        .expect("connector")
        .0
}

async fn send(connector: &mut Client, value: Value) {
    connector
        .send(Message::Text(value.to_string().into()))
        .await
        .expect("send frame");
}

async fn receive(connector: &mut Client) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), connector.next())
        .await
        .expect("frame timeout")
        .expect("frame")
        .expect("WebSocket frame");
    let Message::Text(text) = message else {
        panic!("expected text frame");
    };
    serde_json::from_str(text.as_str()).expect("frame JSON")
}

async fn seed_user(database: &PgDatabase, id: &str, email: &str, name: &str, role: &str) {
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'active',now(),now())",
    )
    .bind(id)
    .bind(email)
    .bind(name)
    .bind(bcrypt::hash("member-password", bcrypt::DEFAULT_COST).expect("password"))
    .bind(role)
    .execute(database.pool())
    .await
    .expect("seed user");
}
