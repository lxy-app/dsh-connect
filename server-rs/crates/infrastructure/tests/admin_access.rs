use std::{collections::BTreeSet, net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    admin::admin_router,
    admin_access::admin_access_router,
    connector::{ConnectorHub, connector_router},
};
use dsh_connect_app::{
    AdminService, CommandTransportProvider, DurableCommandService, PromptRevocationGate,
    device_token_hash,
};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, devices::PgDeviceStore, idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore, postgres::PgDatabase, prompt::PgPromptAuthorizer,
};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

mod support;
use support::{TestDatabase, configured_postgres};

const BOOTSTRAP_TOKEN: &str = "bootstrap-admin-access-test-token";

struct RunningServer {
    address: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

async fn serve(app: axum::Router) -> RunningServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .expect("server");
    });
    RunningServer { address, task }
}

fn admin_access_app(database: &PgDatabase, hub: &ConnectorHub) -> axum::Router {
    let admin = AdminService::new_with_bootstrap(
        Arc::new(PgAdminStore::new(database.clone())),
        SecretString::from(BOOTSTRAP_TOKEN),
    );
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        Arc::new(hub.clone()) as Arc<dyn CommandTransportProvider>,
    );
    let interactions = dsh_connect_adapter::interactions::InteractionService::new(
        commands,
        Arc::new(PgPromptAuthorizer::new(database.clone())),
        devices,
        Arc::new(PgMobileAuthStore::new(database.clone())),
        PromptRevocationGate::new(),
    );
    let access_service = dsh_connect_app::admin_access::AdminAccessService::new(
        Arc::new(PgAdminStore::new(database.clone())),
        Arc::new(hub.clone()),
    );
    admin_router(admin.clone(), interactions).merge(admin_access_router(access_service, admin))
}

async fn seed_user(
    database: &PgDatabase,
    id: &str,
    email: &str,
    role: &str,
    status: &str,
    password: &str,
) {
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now(), now())",
    )
    .bind(id)
    .bind(email)
    .bind(id)
    .bind(bcrypt::hash(password, bcrypt::DEFAULT_COST).expect("password hash"))
    .bind(role)
    .bind(status)
    .execute(database.pool())
    .await
    .expect("seed user");
}

async fn login(http: &reqwest::Client, address: SocketAddr, email: &str, password: &str) -> String {
    let response = http
        .post(format!("http://{address}/v1/admin/auth/login"))
        .json(&json!({"email": email, "password": password}))
        .send()
        .await
        .expect("login request");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    response.json::<Value>().await.expect("login body")["token"]
        .as_str()
        .expect("token")
        .to_owned()
}

struct DeviceSeed {
    id: &'static str,
    name: &'static str,
    owner: Option<&'static str>,
    status: &'static str,
    workspaces: Value,
    scopes: Value,
    token: Option<&'static str>,
}

async fn seed_device(database: &PgDatabase, seed: DeviceSeed) {
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, created_at, updated_at)
         VALUES ($1, $2, 'fingerprint-seed', '0.4.0', $3, $4, $5::jsonb, $6::jsonb, $7, now(), now())",
    )
    .bind(seed.id)
    .bind(seed.name)
    .bind(seed.owner)
    .bind(seed.status)
    .bind(seed.workspaces.to_string())
    .bind(seed.scopes.to_string())
    .bind(seed.token.map(device_token_hash))
    .execute(database.pool())
    .await
    .expect("seed device");
}

async fn seed_policy(
    database: &PgDatabase,
    id: &str,
    enabled: bool,
    members: Value,
    rules: Value,
    created_at: &str,
) {
    sqlx::query(
        "INSERT INTO access_policies
         (id, name, description, enabled, member_ids, rules, revision, created_at, updated_at)
         VALUES ($1, $2, '', $3, $4::jsonb, $5::jsonb, 1, $6::timestamptz, $6::timestamptz)",
    )
    .bind(id)
    .bind(id)
    .bind(enabled)
    .bind(members.to_string())
    .bind(rules.to_string())
    .bind(created_at)
    .execute(database.pool())
    .await
    .expect("seed policy");
}

async fn seed_visibility(
    database: &PgDatabase,
    user_id: &str,
    device_id: &str,
    workspace_id: &str,
    visible: bool,
) {
    sqlx::query(
        "INSERT INTO mobile_workspace_preferences
         (user_id, device_id, workspace_id, visible, updated_at)
         VALUES ($1, $2, $3, $4, now())",
    )
    .bind(user_id)
    .bind(device_id)
    .bind(workspace_id)
    .bind(visible)
    .execute(database.pool())
    .await
    .expect("seed visibility");
}

async fn get_response(
    http: &reqwest::Client,
    address: SocketAddr,
    path: &str,
    token: Option<&str>,
) -> (reqwest::StatusCode, Value) {
    let mut request = http.get(format!("http://{address}{path}"));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.expect("GET request");
    let status = response.status();
    let body = response.bytes().await.expect("response bytes");
    let value: Value = serde_json::from_slice(&body)
        .unwrap_or_else(|error| panic!("expected JSON body ({status}) {body:?}: {error}"));
    (status, value)
}

async fn expect_error(
    http: &reqwest::Client,
    address: SocketAddr,
    path: &str,
    token: Option<&str>,
    expected_status: reqwest::StatusCode,
    expected_code: &str,
) {
    let (status, body) = get_response(http, address, path, token).await;
    assert_eq!(status, expected_status, "path={path} body={body}");
    assert_eq!(
        body["error"]["code"],
        json!(expected_code),
        "path={path} body={body}"
    );
    assert_eq!(body["v"], json!(1));
    assert_eq!(body["error"]["retryable"], json!(false));
}

#[tokio::test]
async fn access_preview_applies_owner_policy_grants_visibility_and_hub_presence() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");

    seed_user(
        &database,
        "usr_owner",
        "owner@example.test",
        "owner",
        "active",
        "owner-password",
    )
    .await;
    seed_user(
        &database,
        "usr_admin",
        "admin@example.test",
        "admin",
        "active",
        "admin-password",
    )
    .await;
    seed_user(
        &database,
        "usr_auditor",
        "auditor@example.test",
        "auditor",
        "active",
        "auditor-password",
    )
    .await;
    seed_user(
        &database,
        "usr_shared",
        "shared@example.test",
        "member",
        "active",
        "member-password",
    )
    .await;
    seed_user(
        &database,
        "usr_other",
        "other@example.test",
        "member",
        "active",
        "other-password",
    )
    .await;

    seed_device(
        &database,
        DeviceSeed {
            id: "dev_policy",
            name: "Shared Desktop",
            owner: Some("usr_other"),
            status: "online", // DB says online, but Hub has no connection -> online must be false.
            workspaces: json!([
                {"id": "ws_1", "name": "Alpha", "path": "/private/alpha"},
                {"id": "ws_2", "name": "Beta", "path": "/private/beta"},
                {"id": "ws_3", "name": "Gamma", "path": "/private/gamma"},
                {"id": "ws_4", "name": "DisabledOnly", "path": "/private/disabled-only"},
                {"id": "ws_5", "name": "HiddenByPref", "path": "/private/hidden-pref"},
                {"id": "ws_secret", "name": "Unassigned", "path": "/private/unassigned"}
            ]),
            scopes: json!(["read", "prompt", "cancel"]),
            token: None,
        },
    )
    .await;
    seed_device(
        &database,
        DeviceSeed {
            id: "dev_owned",
            name: "Owner Desktop",
            owner: Some("usr_owner"),
            status: "offline", // Hub will have an active connection -> online must be true.
            workspaces: json!([
                {"id": "ws_own_a", "name": "Own A", "path": "/private/own-a"},
                {"id": "ws_own_b", "name": "Own B", "path": "/private/own-b"}
            ]),
            scopes: json!(["prompt", "read"]),
            token: Some("dct-owned-live"),
        },
    )
    .await;
    seed_device(
        &database,
        DeviceSeed {
            id: "dev_revoked",
            name: "Revoked Desktop",
            owner: Some("usr_shared"),
            status: "revoked",
            workspaces: json!([{"id": "ws_1", "name": "Revoked", "path": "/private/revoked"}]),
            scopes: json!(["read"]),
            token: None,
        },
    )
    .await;
    seed_device(
        &database,
        DeviceSeed {
            id: "dev_waiting",
            name: "Waiting Desktop",
            owner: None,
            status: "waiting_desktop_authorization",
            workspaces: json!([{"id": "ws_wait", "name": "Waiting", "path": "/private/waiting"}]),
            scopes: json!(["read"]),
            token: None,
        },
    )
    .await;
    seed_device(
        &database,
        DeviceSeed {
            id: "dev_hidden_only",
            name: "Hidden Only Desktop",
            owner: None,
            status: "online",
            workspaces: json!([{"id": "ws_h", "name": "Hidden", "path": "/private/hidden"}]),
            scopes: json!(["read"]),
            token: None,
        },
    )
    .await;

    // Policy IDs intentionally sort differently from creation time order.
    seed_policy(
        &database,
        "ap_zeta",
        true,
        json!(["usr_shared"]),
        json!([
            {"deviceId": "dev_policy", "workspaceIds": ["ws_1", "ws_2", "ws_5"], "scopes": ["prompt", "read", "approve"]},
            {"deviceId": "dev_revoked", "workspaceIds": ["ws_1"], "scopes": ["read"]},
            {"deviceId": "dev_waiting", "workspaceIds": ["ws_wait"], "scopes": ["read"]},
            {"deviceId": "dev_hidden_only", "workspaceIds": ["ws_h"], "scopes": ["read"]}
        ]),
        "2026-12-20T00:00:00Z",
    )
    .await;
    seed_policy(
        &database,
        "ap_alpha",
        true,
        json!(["usr_shared"]),
        json!([
            {"deviceId": "dev_policy", "workspaceIds": ["ws_2", "ws_3"], "scopes": ["cancel", "read"]}
        ]),
        "2026-12-21T00:00:00Z",
    )
    .await;
    seed_policy(
        &database,
        "ap_disabled",
        false,
        json!(["usr_shared"]),
        json!([
            {"deviceId": "dev_policy", "workspaceIds": ["ws_4"], "scopes": ["read"]}
        ]),
        "2026-12-22T00:00:00Z",
    )
    .await;
    seed_policy(
        &database,
        "ap_other_member",
        true,
        json!(["usr_other"]),
        json!([
            {"deviceId": "dev_policy", "workspaceIds": ["ws_secret"], "scopes": ["read"]}
        ]),
        "2026-12-23T00:00:00Z",
    )
    .await;

    seed_visibility(&database, "usr_shared", "dev_policy", "ws_5", false).await;
    seed_visibility(&database, "usr_shared", "dev_hidden_only", "ws_h", false).await;
    seed_visibility(&database, "usr_other", "dev_policy", "ws_1", false).await;

    let hub = ConnectorHub::new();
    let app = admin_access_app(&database, &hub).merge(connector_router(
        Arc::new(PgDeviceStore::new(database.clone())),
        hub.clone(),
    ));
    let server = serve(app).await;
    let http = reqwest::Client::new();

    // Authenticated live Connector gives Hub presence for dev_owned only.
    let mut ws_request = format!("ws://{}/v1/connector/ws", server.address)
        .into_client_request()
        .expect("ws request");
    ws_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-owned-live".parse().expect("header"),
    );
    let (ws_client, _) = connect_async(ws_request).await.expect("connector ws");
    tokio::time::timeout(Duration::from_secs(3), async {
        while hub
            .get(&dsh_connect_domain::DeviceId::new("dev_owned").expect("device id"))
            .is_none()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("hub registration");

    let owner_token = login(
        &http,
        server.address,
        "owner@example.test",
        "owner-password",
    )
    .await;
    let admin_token = login(
        &http,
        server.address,
        "admin@example.test",
        "admin-password",
    )
    .await;
    let auditor_token = login(
        &http,
        server.address,
        "auditor@example.test",
        "auditor-password",
    )
    .await;
    let member_token = login(
        &http,
        server.address,
        "shared@example.test",
        "member-password",
    )
    .await;

    // Role and transport authentication matrix.
    expect_error(
        &http,
        server.address,
        "/v1/admin/users/usr_shared/access-preview",
        None,
        reqwest::StatusCode::UNAUTHORIZED,
        "unauthorized",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/users/usr_shared/access-preview",
        Some("invalid-token"),
        reqwest::StatusCode::UNAUTHORIZED,
        "unauthorized",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/users/usr_shared/access-preview",
        Some(&member_token),
        reqwest::StatusCode::FORBIDDEN,
        "forbidden",
    )
    .await;

    for reader_token in [&owner_token, &admin_token, &auditor_token] {
        let (status, body) = get_response(
            &http,
            server.address,
            "/v1/admin/users/usr_shared/access-preview",
            Some(reader_token),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK, "body={body}");
    }

    // Bootstrap bearer is accepted and mapped to synthetic owner.
    let (status, preview) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_shared/access-preview",
        Some(BOOTSTRAP_TOKEN),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "body={preview}");
    assert_eq!(preview["userId"], json!("usr_shared"));
    assert_eq!(preview["policyIds"], json!(["ap_alpha", "ap_zeta"]));
    let desktops = preview["desktops"].as_array().expect("desktops array");
    assert_eq!(desktops.len(), 1, "only dev_policy remains: {preview}");
    let desktop = &desktops[0];
    assert_eq!(desktop["deviceId"], json!("dev_policy"));
    assert_eq!(desktop["deviceName"], json!("Shared Desktop"));
    assert_eq!(
        desktop["online"],
        json!(false),
        "DB online without Hub is offline"
    );
    assert_eq!(
        desktop["workspaces"],
        json!([
            {"id": "ws_1", "name": "Alpha", "scopes": ["read", "prompt"]},
            {"id": "ws_2", "name": "Beta", "scopes": ["read", "prompt", "cancel"]},
            {"id": "ws_3", "name": "Gamma", "scopes": ["read", "cancel"]}
        ])
    );
    assert_eq!(desktop["scopes"], json!(["read", "prompt", "cancel"]));
    let raw_preview = serde_json::to_string(&preview).expect("preview string");
    assert!(!raw_preview.contains("/private/"));
    assert!(!raw_preview.contains("\"path\""));

    // Owner with no enabled policies gets policyIds=[] while owner-derived access remains.
    let (status, owner_preview) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_owner/access-preview",
        Some(&owner_token),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(owner_preview["policyIds"], json!([]));
    let owner_desktops = owner_preview["desktops"]
        .as_array()
        .expect("owner desktops");
    assert_eq!(owner_desktops.len(), 1);
    assert_eq!(owner_desktops[0]["deviceId"], json!("dev_owned"));
    assert_eq!(
        owner_desktops[0]["online"],
        json!(true),
        "Hub presence decides online"
    );
    assert_eq!(owner_desktops[0]["scopes"], json!(["read", "prompt"]));

    // Visibility also narrows owner-derived access (for usr_other on dev_policy).
    let (status, other_preview) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_other/access-preview",
        Some(&auditor_token),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(other_preview["policyIds"], json!(["ap_other_member"]));
    assert_eq!(
        other_preview["desktops"].as_array().map(Vec::len),
        Some(1),
        "only owned dev_policy remains: {other_preview}"
    );
    let other_workspaces = other_preview["desktops"][0]["workspaces"]
        .as_array()
        .expect("other workspaces");
    let other_ws_ids: Vec<&str> = other_workspaces
        .iter()
        .map(|ws| ws["id"].as_str().expect("workspace id"))
        .collect();
    assert!(
        !other_ws_ids.contains(&"ws_1"),
        "hidden workspace must be omitted"
    );
    assert!(other_ws_ids.contains(&"ws_2"));

    // Admin with neither policies nor owned devices gets non-null empty arrays.
    let (status, admin_empty_preview) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_admin/access-preview",
        Some(&owner_token),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(
        admin_empty_preview,
        json!({"userId": "usr_admin", "policyIds": [], "desktops": []})
    );

    // Missing user is 404; invalid userId (too long or newline) is 400.
    expect_error(
        &http,
        server.address,
        "/v1/admin/users/usr_missing/access-preview",
        Some(&owner_token),
        reqwest::StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
    expect_error(
        &http,
        server.address,
        &format!("/v1/admin/users/{}/access-preview", "u".repeat(129)),
        Some(&owner_token),
        reqwest::StatusCode::BAD_REQUEST,
        "invalid_request",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/users/bad%0Aid/access-preview",
        Some(&owner_token),
        reqwest::StatusCode::BAD_REQUEST,
        "invalid_request",
    )
    .await;

    // Live desktop grant narrowing immediately narrows effective preview scopes.
    sqlx::query("UPDATE devices SET scopes = '[\"read\"]'::jsonb WHERE id = 'dev_policy'")
        .execute(database.pool())
        .await
        .expect("narrow desktop grants");
    let (_, narrowed) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_shared/access-preview",
        Some(&owner_token),
    )
    .await;
    let narrowed_desktops = narrowed["desktops"].as_array().expect("narrowed desktops");
    assert_eq!(narrowed_desktops.len(), 1);
    assert_eq!(narrowed_desktops[0]["scopes"], json!(["read"]));
    for workspace in narrowed_desktops[0]["workspaces"]
        .as_array()
        .expect("narrowed workspaces")
    {
        assert_eq!(workspace["scopes"], json!(["read"]));
    }

    // Dropping the Hub connection flips online to false without any DB status edit.
    drop(ws_client);
    tokio::time::timeout(Duration::from_secs(3), async {
        while hub
            .get(&dsh_connect_domain::DeviceId::new("dev_owned").expect("device id"))
            .is_some()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("hub unregister");
    let (_, owner_after_ws) = get_response(
        &http,
        server.address,
        "/v1/admin/users/usr_owner/access-preview",
        Some(&owner_token),
    )
    .await;
    assert_eq!(owner_after_ws["desktops"][0]["online"], json!(false));

    server.task.abort();
    database.close().await;
    test.cleanup().await;
}

struct ReleaseSeed {
    id: &'static str,
    expert_id: &'static str,
    version: &'static str,
    status: &'static str,
    revision: i64,
    manifest_json: &'static str,
    created_at: &'static str,
    reviewed_by: Option<&'static str>,
    reviewed_at: Option<&'static str>,
    review_reason: Option<&'static str>,
    withdrawn_by: Option<&'static str>,
    withdrawn_at: Option<&'static str>,
    withdraw_reason: Option<&'static str>,
}

async fn seed_release(database: &PgDatabase, seed: &ReleaseSeed) {
    let sha256 = hex::encode(Sha256::digest(seed.manifest_json.as_bytes()));

    sqlx::query(
        "INSERT INTO expert_releases
         (id, expert_id, version, manifest_json, sha256, status, revision,
          submitted_by_device_id, submission_request_id, reviewed_by, reviewed_at,
          review_reason, withdrawn_by, withdrawn_at, withdraw_reason, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'dev_submitter', $8, $9,
                 $10::timestamptz, $11, $12, $13::timestamptz, $14,
                 $15::timestamptz, $15::timestamptz)",
    )
    .bind(seed.id)
    .bind(seed.expert_id)
    .bind(seed.version)
    .bind(seed.manifest_json)
    .bind(sha256)
    .bind(seed.status)
    .bind(seed.revision)
    .bind(format!("req_{}", seed.id))
    .bind(seed.reviewed_by)
    .bind(seed.reviewed_at)
    .bind(seed.review_reason)
    .bind(seed.withdrawn_by)
    .bind(seed.withdrawn_at)
    .bind(seed.withdraw_reason)
    .bind(seed.created_at)
    .execute(database.pool())
    .await
    .expect("seed expert release");
}

#[tokio::test]
async fn historical_expert_releases_are_read_only_and_schema_compatible() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");

    seed_user(
        &database,
        "usr_owner",
        "owner@example.test",
        "owner",
        "active",
        "owner-password",
    )
    .await;
    seed_user(
        &database,
        "usr_admin",
        "admin@example.test",
        "admin",
        "active",
        "admin-password",
    )
    .await;
    seed_user(
        &database,
        "usr_auditor",
        "auditor@example.test",
        "auditor",
        "active",
        "auditor-password",
    )
    .await;
    seed_user(
        &database,
        "usr_member",
        "member@example.test",
        "member",
        "active",
        "member-password",
    )
    .await;

    // Seed one row first to prove an empty status filter result is {"submissions": []}.
    const RAW_MANIFEST_SUBMITTED: &str =
        "{ \"version\": \"1.0.0\", \"title\": \"研发专家\", \"nested\": {\"b\":2,\"a\":1} }";
    seed_release(
        &database,
        &ReleaseSeed {
            id: "rel_sub_1",
            expert_id: "exp_a",
            version: "1.0.0",
            status: "submitted",
            revision: 1,
            manifest_json: RAW_MANIFEST_SUBMITTED,
            created_at: "2026-12-20T10:00:00Z",
            reviewed_by: None,
            reviewed_at: None,
            review_reason: None,
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        },
    )
    .await;

    let hub = ConnectorHub::new();
    let server = serve(admin_access_app(&database, &hub)).await;
    let http = reqwest::Client::new();

    let owner_token = login(
        &http,
        server.address,
        "owner@example.test",
        "owner-password",
    )
    .await;
    let admin_token = login(
        &http,
        server.address,
        "admin@example.test",
        "admin-password",
    )
    .await;
    let auditor_token = login(
        &http,
        server.address,
        "auditor@example.test",
        "auditor-password",
    )
    .await;
    let member_token = login(
        &http,
        server.address,
        "member@example.test",
        "member-password",
    )
    .await;

    for token in [&owner_token, &admin_token, &auditor_token] {
        let (status, body) = get_response(
            &http,
            server.address,
            "/v1/admin/experts/submissions?status=published",
            Some(token),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK, "body={body}");
        assert_eq!(body, json!({"submissions": []}));
        assert!(body["submissions"].is_array());
    }
    let (status, bootstrap_list) = get_response(
        &http,
        server.address,
        "/v1/admin/experts/submissions",
        Some(BOOTSTRAP_TOKEN),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(
        bootstrap_list["submissions"].as_array().map(Vec::len),
        Some(1)
    );

    expect_error(
        &http,
        server.address,
        "/v1/admin/experts/submissions",
        None,
        reqwest::StatusCode::UNAUTHORIZED,
        "unauthorized",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/experts/submissions",
        Some(&member_token),
        reqwest::StatusCode::FORBIDDEN,
        "forbidden",
    )
    .await;

    // Remaining lifecycle states plus created_at ties to verify (created_at DESC, id DESC).
    for seed in [
        ReleaseSeed {
            id: "rel_pub_1",
            expert_id: "exp_a",
            version: "2.0.0",
            status: "published",
            revision: 2,
            manifest_json: "{\"expertId\":\"exp_a\",\"exact\":[1,2,3]}",
            created_at: "2026-12-21T10:00:00Z",
            reviewed_by: Some("usr_owner"),
            reviewed_at: Some("2026-12-21T11:00:00Z"),
            review_reason: Some(""),
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        },
        ReleaseSeed {
            id: "rel_rej_1",
            expert_id: "exp_b",
            version: "1.0.0",
            status: "rejected",
            revision: 2,
            manifest_json: "{\"expertId\":\"exp_b\"}",
            created_at: "2026-12-22T10:00:00Z",
            reviewed_by: Some("usr_admin"),
            reviewed_at: Some("2026-12-22T11:00:00Z"),
            review_reason: Some("needs edits"),
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        },
        ReleaseSeed {
            id: "rel_tie_a",
            expert_id: "exp_c",
            version: "1.0.0",
            status: "submitted",
            revision: 1,
            manifest_json: "{\"tie\":\"a\"}",
            created_at: "2026-12-23T10:00:00Z",
            reviewed_by: None,
            reviewed_at: None,
            review_reason: None,
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        },
        ReleaseSeed {
            id: "rel_tie_b",
            expert_id: "exp_c",
            version: "1.0.1",
            status: "submitted",
            revision: 1,
            manifest_json: "{\"tie\":\"b\"}",
            created_at: "2026-12-23T10:00:00Z",
            reviewed_by: None,
            reviewed_at: None,
            review_reason: None,
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        },
        ReleaseSeed {
            id: "rel_wd_1",
            expert_id: "exp_b",
            version: "2.0.0",
            status: "withdrawn",
            revision: 3,
            manifest_json: "{\"withdrawn\":true}",
            created_at: "2026-12-23T10:00:00Z",
            reviewed_by: Some("usr_admin"),
            reviewed_at: Some("2026-12-23T08:00:00Z"),
            review_reason: Some("approved"),
            withdrawn_by: Some("usr_owner"),
            withdrawn_at: Some("2026-12-23T12:00:00Z"),
            withdraw_reason: Some("retired"),
        },
    ] {
        seed_release(&database, &seed).await;
    }

    let (status, all) = get_response(
        &http,
        server.address,
        "/v1/admin/experts/submissions",
        Some(&owner_token),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let all_obj = all.as_object().expect("top-level object");
    assert_eq!(
        all_obj.len(),
        1,
        "outer shape must only have submissions: {all}"
    );
    let items = all["submissions"].as_array().expect("submissions array");
    let ids: Vec<&str> = items
        .iter()
        .map(|item| item["releaseId"].as_str().expect("releaseId"))
        .collect();
    assert_eq!(
        ids,
        vec![
            "rel_wd_1",
            "rel_tie_b",
            "rel_tie_a",
            "rel_rej_1",
            "rel_pub_1",
            "rel_sub_1"
        ]
    );

    // Exact immutable manifestJson and v1 ExpertRelease field projection.
    let sub_item = items.last().expect("oldest item");
    assert_eq!(sub_item["manifestJson"], json!(RAW_MANIFEST_SUBMITTED));
    assert_eq!(
        sub_item["sha256"],
        json!(hex::encode(Sha256::digest(
            RAW_MANIFEST_SUBMITTED.as_bytes()
        )))
    );
    assert_eq!(sub_item["status"], json!("submitted"));
    assert_eq!(sub_item["revision"], json!(1));
    assert_eq!(sub_item["createdAt"], json!("2026-12-20T10:00:00Z"));
    assert_eq!(sub_item["submittedByDeviceId"], json!("dev_submitter"));
    assert_eq!(sub_item["submissionRequestId"], json!("req_rel_sub_1"));
    let sub_keys: BTreeSet<&str> = sub_item
        .as_object()
        .expect("item object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        sub_keys,
        BTreeSet::from([
            "createdAt",
            "expertId",
            "manifestJson",
            "releaseId",
            "revision",
            "sha256",
            "status",
            "submissionRequestId",
            "submittedByDeviceId",
            "updatedAt",
            "version",
        ])
    );

    let wd_item = &items[0];
    assert_eq!(wd_item["withdrawnBy"], json!("usr_owner"));
    assert_eq!(wd_item["withdrawnAt"], json!("2026-12-23T12:00:00Z"));
    assert_eq!(wd_item["withdrawReason"], json!("retired"));
    assert_eq!(wd_item["reviewedBy"], json!("usr_admin"));
    assert_eq!(wd_item["reviewReason"], json!("approved"));

    let pub_item = items
        .iter()
        .find(|item| item["releaseId"] == "rel_pub_1")
        .expect("published item");
    assert_eq!(pub_item["reviewedBy"], json!("usr_owner"));
    assert_eq!(pub_item["reviewedAt"], json!("2026-12-21T11:00:00Z"));
    assert!(
        pub_item.get("reviewReason").is_none(),
        "empty reviewReason omitted"
    );
    assert!(pub_item.get("withdrawnAt").is_none());

    // Status filters.
    for (filter, expected_ids) in [
        ("submitted", vec!["rel_tie_b", "rel_tie_a", "rel_sub_1"]),
        ("published", vec!["rel_pub_1"]),
        ("rejected", vec!["rel_rej_1"]),
        ("withdrawn", vec!["rel_wd_1"]),
        ("", ids.clone()),
    ] {
        let (status, filtered) = get_response(
            &http,
            server.address,
            &format!("/v1/admin/experts/submissions?status={filter}"),
            Some(&auditor_token),
        )
        .await;
        assert_eq!(
            status,
            reqwest::StatusCode::OK,
            "filter={filter} body={filtered}"
        );
        let got: Vec<&str> = filtered["submissions"]
            .as_array()
            .expect("submissions")
            .iter()
            .map(|item| item["releaseId"].as_str().expect("releaseId"))
            .collect();
        assert_eq!(got, expected_ids, "filter={filter}");
    }

    for bad_status in ["pending", "all", "Submitted", "archived", "published%20"] {
        expect_error(
            &http,
            server.address,
            &format!("/v1/admin/experts/submissions?status={bad_status}"),
            Some(&owner_token),
            reqwest::StatusCode::BAD_REQUEST,
            "invalid_request",
        )
        .await;
    }

    // Detail route: every lifecycle state (including rejected/withdrawn) is readable.
    for expected_id in ids {
        let (status, detail) = get_response(
            &http,
            server.address,
            &format!("/v1/admin/experts/submissions/{expected_id}"),
            Some(&admin_token),
        )
        .await;
        assert_eq!(
            status,
            reqwest::StatusCode::OK,
            "id={expected_id} body={detail}"
        );
        assert_eq!(detail["releaseId"], json!(expected_id));
        assert!(
            detail.get("submissions").is_none(),
            "detail is a flat ExpertRelease"
        );
    }

    expect_error(
        &http,
        server.address,
        "/v1/admin/experts/submissions/rel_missing",
        Some(&owner_token),
        reqwest::StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
    expect_error(
        &http,
        server.address,
        &format!("/v1/admin/experts/submissions/{}", "r".repeat(129)),
        Some(&owner_token),
        reqwest::StatusCode::BAD_REQUEST,
        "invalid_request",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/experts/submissions/bad%0Aid",
        Some(&owner_token),
        reqwest::StatusCode::BAD_REQUEST,
        "invalid_request",
    )
    .await;
    // Boundary: 128 chars is a valid identifier, so it resolves to 404 rather than 400.
    expect_error(
        &http,
        server.address,
        &format!("/v1/admin/experts/submissions/{}", "r".repeat(128)),
        Some(&owner_token),
        reqwest::StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
    expect_error(
        &http,
        server.address,
        "/v1/admin/experts/submissions/rel_wd_1",
        Some(&member_token),
        reqwest::StatusCode::FORBIDDEN,
        "forbidden",
    )
    .await;

    // Retired review writes and legacy Mobile Expert routes are NOT implemented:
    // no tombstone handlers or state mutation exist on this router.
    for endpoint in [
        "/v1/admin/experts/submissions/rel_sub_1/approve",
        "/v1/admin/experts/submissions/rel_sub_1/reject",
        "/v1/admin/experts/versions/rel_pub_1/withdraw",
    ] {
        let response = http
            .post(format!("http://{}{endpoint}", server.address))
            .bearer_auth(&owner_token)
            .json(&json!({"expectedRevision": 1, "reason": "attempt"}))
            .send()
            .await
            .expect("POST attempt");
        assert!(
            !response.status().is_success(),
            "retired endpoint {endpoint} must not succeed"
        );
    }
    let mobile_experts = http
        .get(format!(
            "http://{}/v1/mobile/devices/dev_submitter/experts",
            server.address
        ))
        .bearer_auth(&owner_token)
        .send()
        .await
        .expect("mobile experts GET");
    assert_eq!(mobile_experts.status(), reqwest::StatusCode::NOT_FOUND);
    let mobile_expert_prompt = http
        .post(format!(
            "http://{}/v1/mobile/sessions/ses_1/expert/prompt",
            server.address
        ))
        .bearer_auth(&owner_token)
        .json(&json!({}))
        .send()
        .await
        .expect("mobile expert prompt POST");
    assert_eq!(
        mobile_expert_prompt.status(),
        reqwest::StatusCode::NOT_FOUND
    );

    // Nothing was mutated by any read or retired write attempts.
    let states: Vec<(String, i64)> =
        sqlx::query_as("SELECT status, revision FROM expert_releases ORDER BY id ASC")
            .fetch_all(database.pool())
            .await
            .expect("read states");
    assert_eq!(states.len(), 6);
    assert!(states.iter().all(|(status, revision)| matches!(
        status.as_str(),
        "submitted" | "published" | "rejected" | "withdrawn"
    ) && *revision <= 3));
    let rel_sub_status: (String, i64) =
        sqlx::query_as("SELECT status, revision FROM expert_releases WHERE id = 'rel_sub_1'")
            .fetch_one(database.pool())
            .await
            .expect("rel_sub_1 state");
    assert_eq!(rel_sub_status, ("submitted".to_owned(), 1));

    server.task.abort();
    database.close().await;
    test.cleanup().await;
}
