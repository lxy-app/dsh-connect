use std::{net::SocketAddr, sync::Arc};

use dsh_connect_adapter::{
    admin::{admin_mobile_device_router, admin_router},
    connector::ConnectorHub,
    interactions::InteractionService,
};
use dsh_connect_app::{
    AdminService, CommandTransportProvider, DurableCommandService, MobileAuthError,
    MobileAuthService, MobileEventIdentity, MobileLoginInput, MobilePlatform, PromptRevocationGate,
    RevocationReason, RevocationRegistry,
};
use dsh_connect_domain::DeviceId;
use dsh_connect_infrastructure::{
    admin::PgAdminStore,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    prompt::PgPromptAuthorizer,
};
use serde_json::{Value, json};
use sqlx::Row;
use tokio::net::TcpListener;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn admin_mobile_device_page_lists_users_and_revokes_credentials() {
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
    let desktop_devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub);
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
        desktop_devices,
        mobile_store.clone(),
        revocation_gate.clone(),
    );
    let mobile_auth = MobileAuthService::new(mobile_store.clone());
    let events = RevocationRegistry::new();
    let mobile_revoker = Arc::new(PgMobileSessionRevoker::new(
        mobile_store.as_ref().clone(),
        revocation_gate,
        events.clone(),
    ));
    let app = admin_router(admin.clone(), interactions).merge(admin_mobile_device_router(
        admin,
        mobile_auth.clone(),
        mobile_revoker,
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
    let owner_token = login(&http, address, "owner@example.test", "owner-password").await;
    let auditor_token = login(&http, address, "auditor@example.test", "auditor-password").await;

    let users = get_json(
        &http,
        address,
        "/v1/admin/users",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(users["users"].as_array().expect("users").len(), 2);
    assert_eq!(users["users"][0]["id"], "usr_owner");
    assert_eq!(users["users"][1]["id"], "usr_auditor");
    assert!(users["users"][0].get("passwordHash").is_none());
    let empty = get_json(
        &http,
        address,
        "/v1/admin/mobile-devices",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(empty["devices"], json!([]));

    let mobile = mobile_auth
        .login(MobileLoginInput {
            email: "owner@example.test".to_owned(),
            password: "owner-password".to_owned(),
            device_name: "Owner iPhone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.2.3".to_owned(),
        })
        .await
        .expect("mobile login");
    let mobile_device_id = mobile.actor.device.id.clone();
    let mut subscription = events
        .subscribe(MobileEventIdentity {
            user_id: mobile.actor.user.id.clone(),
            mobile_device_id: mobile_device_id.clone(),
            device_id: DeviceId::new("dev_admin_mobile").expect("desktop id"),
        })
        .expect("event subscription");
    let listed = get_json(
        &http,
        address,
        "/v1/admin/mobile-devices",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    let device = &listed["devices"][0];
    assert_eq!(device["mobileDeviceId"], json!(mobile_device_id.as_str()));
    assert_eq!(device["userId"], "usr_owner");
    assert_eq!(device["deviceName"], "Owner iPhone");
    assert_eq!(device["platform"], "ios");
    assert_eq!(device["appVersion"], "1.2.3");
    assert_eq!(device["status"], "active");
    assert!(device["createdAt"].is_string());
    assert!(device["updatedAt"].is_string());
    assert!(device["lastSeenAt"].is_string());
    assert!(device.get("revokedAt").is_none());
    assert!(device.get("accessTokenHash").is_none());
    assert!(device.get("refreshTokenHash").is_none());

    let unauthenticated = http
        .get(format!("http://{address}/v1/admin/mobile-devices"))
        .send()
        .await
        .expect("unauthenticated list");
    assert_eq!(unauthenticated.status(), reqwest::StatusCode::UNAUTHORIZED);
    let revoke_path = format!(
        "/v1/admin/mobile-devices/{}/revoke",
        mobile_device_id.as_str()
    );
    let auditor_revoke = http
        .post(format!("http://{address}{revoke_path}"))
        .bearer_auth(&auditor_token)
        .send()
        .await
        .expect("auditor revoke");
    assert_eq!(auditor_revoke.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(mobile_auth.authenticate(&mobile.access_token).await.is_ok());
    let missing = http
        .post(format!(
            "http://{address}/v1/admin/mobile-devices/mob_missing/revoke"
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("missing revoke");
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
    let invalid = http
        .post(format!(
            "http://{address}/v1/admin/mobile-devices/{}/revoke",
            "x".repeat(129)
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("invalid revoke");
    assert_eq!(invalid.status(), reqwest::StatusCode::BAD_REQUEST);

    let revoked = http
        .post(format!("http://{address}{revoke_path}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("owner revoke");
    assert_eq!(revoked.status(), reqwest::StatusCode::OK);
    assert_eq!(
        revoked.json::<Value>().await.expect("revoke JSON")["status"],
        "revoked"
    );
    assert_eq!(
        subscription.wait_closed().await,
        RevocationReason::MobileDeviceRevoked
    );
    assert!(matches!(
        mobile_auth.authenticate(&mobile.access_token).await,
        Err(MobileAuthError::Unauthorized)
    ));
    let stored = sqlx::query(
        "SELECT status, access_token_hash, refresh_token_hash, previous_refresh_token_hash,
                access_expires_at, refresh_expires_at, previous_refresh_expires_at, revoked_at
         FROM mobile_devices WHERE id = $1",
    )
    .bind(mobile_device_id.as_str())
    .fetch_one(database.pool())
    .await
    .expect("stored mobile device");
    assert_eq!(stored.get::<String, _>("status"), "revoked");
    assert_eq!(stored.get::<String, _>("access_token_hash"), "");
    assert_eq!(stored.get::<String, _>("refresh_token_hash"), "");
    assert_eq!(
        stored.get::<Option<String>, _>("previous_refresh_token_hash"),
        Some(String::new())
    );
    assert!(
        stored
            .get::<Option<time::OffsetDateTime>, _>("access_expires_at")
            .is_none()
    );
    assert!(
        stored
            .get::<Option<time::OffsetDateTime>, _>("refresh_expires_at")
            .is_none()
    );
    assert!(
        stored
            .get::<Option<time::OffsetDateTime>, _>("previous_refresh_expires_at")
            .is_none()
    );
    assert!(
        stored
            .get::<Option<time::OffsetDateTime>, _>("revoked_at")
            .is_some()
    );

    let revoked_list = get_json(
        &http,
        address,
        "/v1/admin/mobile-devices",
        &owner_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(revoked_list["devices"][0]["status"], "revoked");
    assert!(revoked_list["devices"][0]["revokedAt"].is_string());
    let audit = get_json(
        &http,
        address,
        "/v1/admin/audit?action=admin.mobile_device.revoke&limit=10&offset=0",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(audit["total"], 1);
    assert_eq!(audit["entries"][0]["actor"], "user:usr_owner");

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
    response.json::<Value>().await.expect("login JSON")["token"]
        .as_str()
        .expect("token")
        .to_owned()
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
