use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    admin::{admin_router, audit_requests},
    admin_users::admin_user_router,
    connector::{ConnectorHub, connector_router},
    event_hub::EventHub,
    interactions::InteractionService,
    speech::SpeechService,
};
use dsh_connect_app::{
    AdminService, CommandTransportProvider, DurableCommandService, MobileAuthService,
    MobileEventIdentity, MobileLoginInput, MobilePlatform, PromptRevocationGate, RevocationReason,
    RevocationRegistry, device_token_hash,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, devices::PgDeviceStore, idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore, prompt::PgPromptAuthorizer,
};
use reqwest::Client;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async, tungstenite::client::IntoClientRequest,
};

mod support;
use support::{TestDatabase, configured_postgres};

type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn admin_user_lifecycle_enforces_roles_and_revokes_all_credentials() {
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
         VALUES ('usr-admin','admin@example.test','Admin',$1,'admin','active',now(),now())",
    )
    .bind(bcrypt::hash("admin-password", bcrypt::DEFAULT_COST).expect("admin hash"))
    .execute(database.pool())
    .await
    .expect("admin user");

    let admin = AdminService::new(Arc::new(admin_store));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports.clone(),
    );
    let gate = PromptRevocationGate::new();
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let mobile_auth = MobileAuthService::new(mobile_store.clone());
    let interactions = InteractionService::new(
        commands,
        Arc::new(PgPromptAuthorizer::new(database.clone())),
        devices.clone(),
        mobile_store,
        gate.clone(),
    );
    let events = RevocationRegistry::new();
    let speech = SpeechService::new(
        transports,
        Arc::new(PgPromptAuthorizer::new(database.clone())),
        events.clone(),
        gate.clone(),
    );
    let app = admin_router(admin.clone(), interactions)
        .merge(admin_user_router(
            admin.clone(),
            events.clone(),
            speech,
            EventHub::new(),
            hub.clone(),
            gate,
        ))
        .merge(connector_router(devices, hub.clone()))
        .layer(axum::middleware::from_fn_with_state(admin, audit_requests));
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
    let http = Client::new();
    let base_url = format!("http://{address}");
    let owner_token = login(&http, &base_url, "owner@example.test", "owner-password").await;
    let admin_token = login(&http, &base_url, "admin@example.test", "admin-password").await;

    let create = http
        .post(format!("{base_url}/v1/admin/users"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "email": " MEMBER@example.test ",
            "displayName": "Member",
            "password": "member-password"
        }))
        .send()
        .await
        .expect("create member");
    assert_eq!(create.status(), 201);
    let member = create.json::<Value>().await.expect("member JSON");
    assert_eq!(member["email"], "member@example.test");
    assert_eq!(member["role"], "member");
    assert!(member.get("passwordHash").is_none());
    assert!(member.get("password").is_none());
    let member_id = member["id"].as_str().expect("member id").to_owned();

    let duplicate = http
        .post(format!("{base_url}/v1/admin/users"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "email": "member@example.test",
            "displayName": "Duplicate",
            "password": "duplicate-password"
        }))
        .send()
        .await
        .expect("duplicate email");
    assert_eq!(duplicate.status(), 409);
    let empty_role = http
        .post(format!("{base_url}/v1/admin/users"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "email": "empty-role@example.test",
            "displayName": "Empty Role",
            "password": "member-password",
            "role": ""
        }))
        .send()
        .await
        .expect("empty role defaults to member");
    assert_eq!(empty_role.status(), 201);
    assert_eq!(
        empty_role.json::<Value>().await.expect("empty role JSON")["role"],
        "member"
    );
    let empty_role_id: String =
        sqlx::query_scalar("SELECT id FROM users WHERE email = 'empty-role@example.test'")
            .fetch_one(database.pool())
            .await
            .expect("empty role id");
    let deleted_empty_role = http
        .delete(format!("{base_url}/v1/admin/users/{empty_role_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("delete empty role user");
    assert_eq!(deleted_empty_role.status(), 204);
    let owner_by_admin = http
        .post(format!("{base_url}/v1/admin/users"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "email": "other-owner@example.test",
            "displayName": "Other Owner",
            "password": "owner-password-2",
            "role": "owner"
        }))
        .send()
        .await
        .expect("admin creates owner");
    assert_eq!(owner_by_admin.status(), 403);

    let member_token = login(&http, &base_url, "member@example.test", "member-password").await;
    let forbidden = http
        .get(format!("{base_url}/v1/admin/users"))
        .bearer_auth(&member_token)
        .send()
        .await
        .expect("member reads global users");
    assert_eq!(forbidden.status(), 403);
    let member_me = http
        .get(format!("{base_url}/v1/admin/auth/me"))
        .bearer_auth(&member_token)
        .send()
        .await
        .expect("member me");
    assert_eq!(member_me.status(), 200);
    assert_eq!(
        member_me.json::<Value>().await.expect("member me JSON")["role"],
        "member"
    );

    let role_change = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&admin_token)
        .json(&json!({"role": "admin"}))
        .send()
        .await
        .expect("admin changes role");
    assert_eq!(role_change.status(), 403);
    let invalid_status = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&admin_token)
        .json(&json!({"status": "bogus"}))
        .send()
        .await
        .expect("invalid status precedes role authorization");
    assert_eq!(invalid_status.status(), 400);
    let mixed_role_status = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&admin_token)
        .json(&json!({"role": "member", "status": "bogus"}))
        .send()
        .await
        .expect("role authorization precedes status validation");
    assert_eq!(mixed_role_status.status(), 403);
    let owner_id: String =
        sqlx::query_scalar("SELECT id FROM users WHERE email = 'owner@example.test'")
            .fetch_one(database.pool())
            .await
            .expect("owner id");
    let owner_profile = http
        .patch(format!("{base_url}/v1/admin/users/{owner_id}"))
        .bearer_auth(&admin_token)
        .json(&json!({"displayName": "Admin Controlled"}))
        .send()
        .await
        .expect("admin changes owner profile");
    assert_eq!(owner_profile.status(), 403);
    let renamed = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&admin_token)
        .json(&json!({"displayName": "Renamed"}))
        .send()
        .await
        .expect("admin renames member");
    assert_eq!(renamed.status(), 200);
    assert_eq!(
        renamed.json::<Value>().await.expect("renamed JSON")["displayName"],
        "Renamed"
    );

    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-member','Member Desktop','fingerprint','0.3.3',$1,'offline',
                 '[{\"id\":\"ws-1\",\"name\":\"Workspace\",\"path\":\"/workspace\"}]'::jsonb,
                 '[\"read\",\"prompt\"]'::jsonb,$2,now(),now())",
    )
    .bind(&member_id)
    .bind(device_token_hash("dct-member"))
    .execute(database.pool())
    .await
    .expect("owned desktop");
    let mobile = mobile_auth
        .login(MobileLoginInput {
            email: "member@example.test".to_owned(),
            password: "member-password".to_owned(),
            device_name: "Member Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("member mobile login");
    let _connector = connect_ws(address, "dct-member").await;
    let mobile_device_id = mobile.actor.device.id.as_str().to_owned();
    let mut revocation = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new(&member_id).expect("member user id"),
            mobile_device_id: MobileDeviceId::new(&mobile_device_id).expect("mobile id"),
            device_id: DeviceId::new("dev-member").expect("desktop id"),
        })
        .expect("revocation subscription");
    sqlx::query(
        "INSERT INTO pairing_codes
         (code_hash,created_by_user_id,owner_user_id,created_at,expires_at)
         VALUES ('member-pairing-hash',$1,$1,now(),now() + interval '1 hour')",
    )
    .bind(&member_id)
    .execute(database.pool())
    .await
    .expect("member pairing code");
    sqlx::query(
        "INSERT INTO mobile_workspace_preferences
         (user_id,device_id,workspace_id,visible,updated_at)
         VALUES ($1,'dev-member','ws-1',false,now())",
    )
    .bind(&member_id)
    .execute(database.pool())
    .await
    .expect("member visibility");

    let disabled = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&owner_token)
        .json(&json!({"status": "disabled"}))
        .send()
        .await
        .expect("disable member");
    assert_eq!(disabled.status(), 200);
    assert_eq!(
        revocation.wait_closed().await,
        RevocationReason::UserAccessChanged
    );
    let stale_web = http
        .get(format!("{base_url}/v1/admin/auth/me"))
        .bearer_auth(&member_token)
        .send()
        .await
        .expect("stale web token");
    assert_eq!(stale_web.status(), 401);
    let disabled_wrong_password = http
        .post(format!("{base_url}/v1/admin/auth/login"))
        .json(&json!({"email": "member@example.test", "password": "wrong-password"}))
        .send()
        .await
        .expect("disabled user with wrong password");
    assert_eq!(disabled_wrong_password.status(), 401);
    let disabled_correct_password = http
        .post(format!("{base_url}/v1/admin/auth/login"))
        .json(&json!({"email": "member@example.test", "password": "member-password"}))
        .send()
        .await
        .expect("disabled user with correct password");
    assert_eq!(disabled_correct_password.status(), 403);
    assert!(
        mobile_auth
            .authenticate(&mobile.access_token)
            .await
            .is_err()
    );
    wait_for_hub_empty(&hub).await;
    let desktop_status: String =
        sqlx::query_scalar("SELECT status FROM devices WHERE id = 'dev-member'")
            .fetch_one(database.pool())
            .await
            .expect("desktop status");
    assert_eq!(desktop_status, "revoked");
    let token_hash: String =
        sqlx::query_scalar("SELECT device_token_hash FROM devices WHERE id = 'dev-member'")
            .fetch_one(database.pool())
            .await
            .expect("desktop token");
    assert!(token_hash.is_empty());
    assert_eq!(
        count_where(
            database.clone(),
            "pairing_codes",
            "created_by_user_id",
            &member_id
        )
        .await,
        0
    );
    assert_eq!(
        count_where(
            database.clone(),
            "mobile_workspace_preferences",
            "user_id",
            &member_id
        )
        .await,
        1
    );
    let demote = http
        .patch(format!("{base_url}/v1/admin/users/{owner_id}"))
        .bearer_auth(&owner_token)
        .json(&json!({"role": "member"}))
        .send()
        .await
        .expect("demote last owner");
    assert_eq!(demote.status(), 409);
    let delete_last = http
        .delete(format!("{base_url}/v1/admin/users/{owner_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("delete last owner");
    assert_eq!(delete_last.status(), 409);

    let deleted = http
        .delete(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("delete member");
    assert_eq!(deleted.status(), 204);
    assert_eq!(
        count_where(
            database.clone(),
            "mobile_workspace_preferences",
            "user_id",
            &member_id
        )
        .await,
        0
    );
    assert_eq!(
        count_where(database.clone(), "mobile_devices", "user_id", &member_id).await,
        0
    );
    assert_eq!(
        count_where(database.clone(), "admin_sessions", "user_id", &member_id).await,
        0
    );
    let missing = http
        .patch(format!("{base_url}/v1/admin/users/{member_id}"))
        .bearer_auth(&owner_token)
        .json(&json!({"displayName": "Missing"}))
        .send()
        .await
        .expect("update deleted member");
    assert_eq!(missing.status(), 404);

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn login(http: &Client, base_url: &str, email: &str, password: &str) -> String {
    let response = http
        .post(format!("{base_url}/v1/admin/auth/login"))
        .json(&json!({"email": email, "password": password}))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200);
    response.json::<Value>().await.expect("login JSON")["token"]
        .as_str()
        .expect("token")
        .to_owned()
}

async fn connect_ws(address: SocketAddr, token: &str) -> WsClient {
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("WS request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    connect_async(request).await.expect("connector").0
}

async fn wait_for_hub_empty(hub: &ConnectorHub) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while !hub.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("hub empty");
}

async fn count_where(
    database: dsh_connect_infrastructure::postgres::PgDatabase,
    table: &str,
    column: &str,
    user_id: &str,
) -> i64 {
    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE {column} = $1"))
        .bind(user_id)
        .fetch_one(database.pool())
        .await
        .expect("count")
}
