use std::{net::SocketAddr, sync::Arc};

use dsh_connect_adapter::{
    access_policy::admin_access_policy_router,
    admin::{admin_device_router, admin_router},
    connector::{ConnectorDeviceRevoker, ConnectorHub},
    interactions::InteractionService,
};
use dsh_connect_app::{
    AccessPolicyService, AdminService, CommandTransportProvider, DurableCommandService,
    MobileEventIdentity, PairingService, PromptRevocationGate, RevocationRegistry, RevocationState,
    Workspace,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, Scope, UserId, WorkspaceId};
use dsh_connect_infrastructure::{
    access_policy::PgAccessPolicyStore, admin::PgAdminStore, devices::PgDeviceStore,
    idempotency::PgIdempotencyStore, mobile_auth::PgMobileAuthStore, pairing::PgPairingStore,
    prompt::PgPromptAuthorizer,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn admin_access_policies_support_the_policy_editor_and_revoke_streams() {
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
    for (id, email, name, role) in [
        ("usr_member", "member@example.test", "Member", "member"),
        ("usr_auditor", "auditor@example.test", "Auditor", "auditor"),
    ] {
        sqlx::query(
            "INSERT INTO users
             (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ($1,$2,$3,$4,$5,'active',now(),now())",
        )
        .bind(id)
        .bind(email)
        .bind(name)
        .bind(bcrypt::hash("test-password", bcrypt::DEFAULT_COST).expect("password hash"))
        .bind(role)
        .execute(database.pool())
        .await
        .expect("user");
    }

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
        mobile_store,
        revocation_gate.clone(),
    );
    let events = RevocationRegistry::new();
    let revoker = ConnectorDeviceRevoker::new(
        devices.clone(),
        hub,
        events.clone(),
        revocation_gate.clone(),
    );
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let policies = AccessPolicyService::new(
        Arc::new(PgAccessPolicyStore::new(database.clone())),
        admin.clone(),
        devices.clone(),
        revocation_gate,
        events.clone(),
    );
    let app = admin_router(admin.clone(), interactions)
        .merge(admin_access_policy_router(policies, admin.clone()))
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
    let owner_token = login(&http, address, "owner@example.test", "owner-password").await;
    let auditor_token = login(&http, address, "auditor@example.test", "test-password").await;

    let code = pairing.create_code().await.expect("pairing code");
    let challenge = pairing
        .start(&code.code, "Policy Desktop", "0.4.0")
        .await
        .expect("start pairing");
    let desktop = pairing
        .authorize(
            &challenge.device_id,
            &challenge.pairing_token,
            vec![
                workspace("ws_one", "First Project"),
                workspace("ws_two", "Second Project"),
            ],
            vec![Scope::Read, Scope::Prompt],
        )
        .await
        .expect("authorize desktop");

    let empty = get_json(
        &http,
        address,
        "/v1/admin/policies",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(empty["policies"], json!([]));
    let users = get_json(
        &http,
        address,
        "/v1/admin/users",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(users["users"].as_array().expect("users").len(), 3);
    let device_list = get_json(
        &http,
        address,
        "/v1/admin/devices",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(
        device_list["devices"][0]["workspaces"][0]["id"],
        json!("ws_one")
    );

    let forbidden = http
        .post(format!("http://{address}/v1/admin/policies"))
        .bearer_auth(&auditor_token)
        .json(&json!({"name":"Forbidden"}))
        .send()
        .await
        .expect("auditor create");
    assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN);

    let created = http
        .post(format!("http://{address}/v1/admin/policies"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "name":"Mobile team",
            "description":"Initial description",
            "memberIds":["usr_member","usr_member"],
            "rules":[{
                "deviceId":desktop.device_id.as_str(),
                "workspaceIds":["ws_one","ws_one"],
                "scopes":["prompt","read","prompt"]
            }]
        }))
        .send()
        .await
        .expect("create policy");
    assert_eq!(created.status(), reqwest::StatusCode::CREATED);
    assert_eq!(created.headers()["cache-control"], "no-store");
    let created: Value = created.json().await.expect("created policy JSON");
    let policy_id = created["policyId"].as_str().expect("policyId").to_owned();
    assert!(policy_id.starts_with("ap_"));
    assert_eq!(created["revision"], 1);
    assert_eq!(created["enabled"], true);
    assert_eq!(created["memberIds"], json!(["usr_member"]));
    assert_eq!(created["rules"][0]["workspaceIds"], json!(["ws_one"]));
    assert_eq!(created["rules"][0]["scopes"], json!(["read", "prompt"]));
    let policy_path = format!("/v1/admin/policies/{policy_id}");

    for (name, payload) in [
        ("unknown field", json!({"name":"Invalid","unexpected":true})),
        (
            "unknown member",
            json!({"name":"Invalid","memberIds":["usr_missing"]}),
        ),
        (
            "unknown workspace",
            json!({"name":"Invalid","rules":[{
                "deviceId":desktop.device_id.as_str(),"workspaceIds":["ws_missing"],"scopes":["read"]
            }]}),
        ),
        (
            "scope not granted by desktop",
            json!({"name":"Invalid","rules":[{
                "deviceId":desktop.device_id.as_str(),"workspaceIds":["ws_one"],"scopes":["approve"]
            }]}),
        ),
        (
            "duplicate desktop rule",
            json!({"name":"Invalid","rules":[
                {"deviceId":desktop.device_id.as_str(),"workspaceIds":["ws_one"],"scopes":["read"]},
                {"deviceId":desktop.device_id.as_str(),"workspaceIds":["ws_two"],"scopes":["read"]}
            ]}),
        ),
        (
            "unknown rule field",
            json!({"name":"Invalid","rules":[{
                "deviceId":desktop.device_id.as_str(),"workspaceIds":["ws_one"],"scopes":["read"],
                "unexpected":true
            }]}),
        ),
    ] {
        let response = http
            .post(format!("http://{address}/v1/admin/policies"))
            .bearer_auth(&owner_token)
            .json(&payload)
            .send()
            .await
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(
            response.status(),
            reqwest::StatusCode::BAD_REQUEST,
            "{name}"
        );
        assert_eq!(
            response.json::<Value>().await.expect("error JSON")["error"]["code"],
            "invalid_request"
        );
    }
    let duplicate_name = http
        .post(format!("http://{address}/v1/admin/policies"))
        .bearer_auth(&owner_token)
        .json(&json!({"name":"Mobile team"}))
        .send()
        .await
        .expect("duplicate name");
    assert_eq!(duplicate_name.status(), reqwest::StatusCode::CONFLICT);

    let member_subscription = subscribe(&events, "usr_member", &desktop.device_id);
    let unrelated_subscription = subscribe(&events, "usr_auditor", &desktop.device_id);
    let renamed = http
        .patch(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .json(&json!({"revision":1,"name":"Renamed team","description":"Updated"}))
        .send()
        .await
        .expect("rename policy");
    assert_eq!(renamed.status(), reqwest::StatusCode::OK);
    let renamed: Value = renamed.json().await.expect("renamed JSON");
    assert_eq!(renamed["revision"], 2);
    assert_eq!(renamed["memberIds"], json!(["usr_member"]));
    assert_eq!(member_subscription.state(), RevocationState::Open);

    let stale = http
        .patch(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .json(&json!({"revision":1,"enabled":false}))
        .send()
        .await
        .expect("stale revision");
    assert_eq!(stale.status(), reqwest::StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<Value>().await.expect("conflict JSON")["error"]["message"],
        "access policy revision conflict"
    );

    let owner_subscription = subscribe(&events, "usr_owner", &desktop.device_id);
    let changed = http
        .patch(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .json(&json!({
            "revision":2,
            "memberIds":["usr_owner"],
            "rules":[{
                "deviceId":desktop.device_id.as_str(),
                "workspaceIds":["ws_one","ws_two"],
                "scopes":["read"]
            }]
        }))
        .send()
        .await
        .expect("change access");
    assert_eq!(changed.status(), reqwest::StatusCode::OK);
    assert_eq!(
        changed.json::<Value>().await.expect("change JSON")["revision"],
        3
    );
    assert!(matches!(
        member_subscription.state(),
        RevocationState::Closed(_)
    ));
    assert!(matches!(
        owner_subscription.state(),
        RevocationState::Closed(_)
    ));
    assert_eq!(unrelated_subscription.state(), RevocationState::Open);

    let owner_subscription = subscribe(&events, "usr_owner", &desktop.device_id);
    let disabled = http
        .patch(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .json(&json!({"revision":3,"enabled":false}))
        .send()
        .await
        .expect("disable policy");
    assert_eq!(disabled.status(), reqwest::StatusCode::OK);
    assert_eq!(
        disabled.json::<Value>().await.expect("disable JSON")["enabled"],
        false
    );
    assert!(matches!(
        owner_subscription.state(),
        RevocationState::Closed(_)
    ));

    let missing_revision = http
        .delete(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("missing delete revision");
    assert_eq!(missing_revision.status(), reqwest::StatusCode::BAD_REQUEST);
    let owner_subscription = subscribe(&events, "usr_owner", &desktop.device_id);
    let deleted = http
        .delete(format!("http://{address}{policy_path}?revision=4"))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("delete policy");
    assert_eq!(deleted.status(), reqwest::StatusCode::NO_CONTENT);
    assert!(matches!(
        owner_subscription.state(),
        RevocationState::Closed(_)
    ));
    let missing = http
        .patch(format!("http://{address}{policy_path}"))
        .bearer_auth(&owner_token)
        .json(&json!({"revision":4,"name":"Missing"}))
        .send()
        .await
        .expect("update missing");
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);

    let audit = get_json(
        &http,
        address,
        "/v1/admin/audit?action=admin.policy.update",
        &auditor_token,
        reqwest::StatusCode::OK,
    )
    .await;
    assert_eq!(audit["total"], 3);
    assert!(audit["entries"][0]["details"]["before"]["revision"].is_number());
    assert!(audit["entries"][0]["details"]["after"]["revision"].is_number());
    assert!(!audit.to_string().contains("owner-password"));

    server.abort();
    database.close().await;
    test.cleanup().await;
}

fn workspace(id: &str, name: &str) -> Workspace {
    Workspace {
        id: WorkspaceId::new(id).expect("workspace id"),
        name: name.to_owned(),
        path: format!("/private/{id}"),
        mobile_visible: Some(true),
    }
}

fn subscribe(
    events: &RevocationRegistry,
    user_id: &str,
    device_id: &DeviceId,
) -> dsh_connect_app::RevocationSubscription {
    events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new(user_id).expect("user id"),
            mobile_device_id: MobileDeviceId::new(format!("mob_{user_id}")).expect("mobile id"),
            device_id: device_id.clone(),
        })
        .expect("subscription")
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
