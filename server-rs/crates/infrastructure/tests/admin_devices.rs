use std::{net::SocketAddr, sync::Arc};

use dsh_connect_adapter::{
    admin::{admin_device_router, admin_router},
    connector::{ConnectorDeviceRevoker, ConnectorHub},
    interactions::InteractionService,
};
use dsh_connect_app::{
    AdminService, CommandTransportProvider, DurableCommandService, MobileAuthService,
    PairingService, PromptRevocationGate, RevocationRegistry, Workspace,
};
use dsh_connect_domain::{Scope, WorkspaceId};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, devices::PgDeviceStore, idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore, pairing::PgPairingStore, prompt::PgPromptAuthorizer,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn admin_device_and_pairing_lifecycle_matches_the_web_contract() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let admin_store = PgAdminStore::new(database.clone());
    admin_store.ensure_approval_policy().await.expect("policy");
    admin_store
        .ensure_owner("owner@example.test", "Owner", "owner-password")
        .await
        .expect("owner");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr_auditor','auditor@example.test','Auditor',$1,'auditor','active',now(),now())",
    )
    .bind(bcrypt::hash("auditor-password", bcrypt::DEFAULT_COST).expect("password hash"))
    .execute(database.pool())
    .await
    .expect("auditor");

    let admin = AdminService::new(Arc::new(admin_store));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let revocation_gate = PromptRevocationGate::new();
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let interactions = InteractionService::new(
        commands,
        access,
        devices.clone(),
        mobile_store.clone(),
        revocation_gate.clone(),
    );
    let mobile_auth = MobileAuthService::new(mobile_store);
    let events = RevocationRegistry::new();
    let revoker = ConnectorDeviceRevoker::new(devices.clone(), hub, events, revocation_gate);
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let app = admin_router(admin.clone(), interactions.clone())
        .merge(interactions.router(mobile_auth))
        .merge(admin_device_router(
            admin,
            devices,
            pairing.clone(),
            revoker,
            "https://connect.example.test".to_owned(),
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
    let token = login(&http, address, "owner@example.test", "owner-password").await;
    let auditor_token = login(&http, address, "auditor@example.test", "auditor-password").await;

    let empty = get_json(
        &http,
        address,
        "/v1/admin/devices",
        &token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(empty["devices"], json!([]));
    let created = http
        .post(format!("http://{address}/v1/admin/pairing-codes"))
        .bearer_auth(&token)
        .send()
        .await
        .expect("create code");
    assert_eq!(created.status(), reqwest::StatusCode::CREATED);
    assert_eq!(created.headers()["cache-control"], "no-store");
    let created: Value = created.json().await.expect("created code JSON");
    let pairing_id = created["pairingId"].as_i64().expect("pairingId");
    assert!(pairing_id > 0);
    assert_eq!(created["serverUrl"], "https://connect.example.test");
    let plaintext = created["code"].as_str().expect("code").to_owned();
    let stored_hash: String =
        sqlx::query_scalar("SELECT code_hash FROM pairing_codes WHERE id = $1")
            .bind(pairing_id)
            .fetch_one(database.pool())
            .await
            .expect("stored hash");
    assert_ne!(stored_hash, plaintext);
    let active = get_json(
        &http,
        address,
        "/v1/admin/pairing-codes",
        &token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(active["codes"][0]["state"], "active");
    assert!(active["codes"][0].get("usedAt").is_none());
    assert!(active["codes"][0].get("deviceId").is_none());

    let challenge = pairing
        .start(&plaintext, "Test Desktop", "0.4.0")
        .await
        .expect("start pairing");
    let waiting = get_json(
        &http,
        address,
        "/v1/admin/pairing-codes",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(waiting["codes"][0]["pairingId"], json!(pairing_id));
    assert_eq!(
        waiting["codes"][0]["state"],
        "waiting_desktop_authorization"
    );
    assert!(waiting["codes"][0]["usedAt"].is_string());
    assert!(!waiting.to_string().contains(&plaintext));

    let complete = pairing
        .authorize(
            &challenge.device_id,
            &challenge.pairing_token,
            vec![Workspace {
                id: WorkspaceId::new("ws_admin").expect("workspace"),
                name: "Admin Project".to_owned(),
                path: "/tmp/admin-project".to_owned(),
                mobile_visible: Some(true),
            }],
            vec![Scope::Read],
        )
        .await
        .expect("authorize pairing");
    let listed = get_json(
        &http,
        address,
        "/v1/admin/devices",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(
        listed["devices"][0]["deviceId"],
        json!(complete.device_id.as_str())
    );
    assert_eq!(listed["devices"][0]["deviceName"], "Test Desktop");
    assert_eq!(listed["devices"][0]["status"], "online");
    assert_eq!(listed["devices"][0]["hasToken"], true);
    assert_eq!(listed["devices"][0]["workspaces"][0]["id"], "ws_admin");
    assert_eq!(listed["devices"][0]["workspaces"][0]["mobileVisible"], true);
    assert_eq!(listed["devices"][0]["scopes"], json!(["read"]));
    assert!(listed["devices"][0].get("deviceTokenHash").is_none());
    let used = get_json(
        &http,
        address,
        "/v1/admin/pairing-codes",
        &token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(used["codes"][0]["state"], "used");

    let forbidden = http
        .post(format!("http://{address}/v1/admin/pairing-codes"))
        .bearer_auth(&auditor_token)
        .send()
        .await
        .expect("auditor create code");
    assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN);
    let device_path = format!("/v1/admin/devices/{}", complete.device_id.as_str());
    let renamed = http
        .patch(format!("http://{address}{device_path}"))
        .bearer_auth(&token)
        .json(&json!({"deviceName":"Renamed Desktop"}))
        .send()
        .await
        .expect("rename");
    assert_eq!(renamed.status(), reqwest::StatusCode::OK);
    assert_eq!(
        renamed.json::<Value>().await.expect("rename JSON")["deviceName"],
        "Renamed Desktop"
    );
    let unknown = http
        .patch(format!("http://{address}{device_path}"))
        .bearer_auth(&token)
        .json(&json!({"deviceName":"Bad","unexpected":true}))
        .send()
        .await
        .expect("unknown rename field");
    assert_eq!(unknown.status(), reqwest::StatusCode::BAD_REQUEST);

    let revoked = http
        .post(format!("http://{address}{device_path}/revoke"))
        .bearer_auth(&token)
        .send()
        .await
        .expect("revoke");
    assert_eq!(revoked.status(), reqwest::StatusCode::OK);
    let revoked_devices = get_json(
        &http,
        address,
        "/v1/admin/devices",
        &token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(revoked_devices["devices"][0]["status"], "revoked");
    assert_eq!(revoked_devices["devices"][0]["hasToken"], false);
    let deleted = http
        .delete(format!("http://{address}{device_path}"))
        .bearer_auth(&token)
        .send()
        .await
        .expect("delete");
    assert_eq!(deleted.status(), reqwest::StatusCode::NO_CONTENT);
    let empty = get_json(
        &http,
        address,
        "/v1/admin/devices",
        &token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(empty["devices"], json!([]));

    let audit = get_json(
        &http,
        address,
        "/v1/admin/audit?action=admin.device.update&limit=10&offset=0",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(audit["total"], 1);
    assert_eq!(audit["limit"], 10);
    assert_eq!(audit["entries"][0]["actor"], "user:usr_owner");
    assert_eq!(audit["entries"][0]["action"], "admin.device.update");
    assert_eq!(audit["entries"][0]["sourceIp"], "127.0.0.1");
    assert!(audit["entries"][0].get("deviceId").is_none());
    assert!(audit["entries"][0].get("requestId").is_none());
    assert!(audit["entries"][0].get("details").is_none());
    let malformed_query = http
        .get(format!("http://{address}/v1/admin/audit?limit=abc"))
        .bearer_auth(&token)
        .send()
        .await
        .expect("malformed audit query");
    assert_eq!(malformed_query.status(), reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(
        malformed_query.json::<Value>().await.expect("error JSON")["error"]["code"],
        "invalid_request"
    );

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn login(http: &reqwest::Client, address: SocketAddr, email: &str, password: &str) -> String {
    let response = http
        .post(format!("http://{address}/v1/admin/auth/login"))
        .json(&json!({"email":email,"password":password}))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: Value = response.json().await.expect("login JSON");
    assert!(body["user"]["createdAt"].is_string());
    assert!(body["user"]["updatedAt"].is_string());
    body["token"].as_str().expect("token").to_owned()
}

async fn get_json(
    http: &reqwest::Client,
    address: SocketAddr,
    path: &str,
    token: &str,
    expected: reqwest::StatusCode,
) -> Value {
    let response = http
        .get(format!("http://{address}{path}"))
        .bearer_auth(token)
        .send()
        .await
        .expect("GET");
    assert_eq!(response.status(), expected);
    response.json().await.expect("JSON")
}
