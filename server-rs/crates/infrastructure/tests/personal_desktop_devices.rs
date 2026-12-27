use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorDeviceRevoker, ConnectorHub, connector_router},
    personal::personal_desktop_device_router,
};
use dsh_connect_app::{
    AdminService, MobileEventIdentity, PromptRevocationGate, RevocationReason, RevocationRegistry,
    admin_access::AdminAccessService, device_token_hash,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, devices::PgDeviceStore, postgres::PgDatabase, prompt::PgPromptRevoker,
};
use futures_util::StreamExt;
use reqwest::{Method, StatusCode};
use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message};

mod support;
use support::{TestDatabase, configured_postgres};

const BOOTSTRAP: &str = "bootstrap-personal-desktop";

#[tokio::test]
async fn personal_desktop_devices_project_access_and_enforce_owner_writes() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-a", "desktop-a@example.test", "Member A").await;
    seed_user(&database, "usr-b", "desktop-b@example.test", "Member B").await;
    seed_device(
        &database,
        "dev-z",
        Some("usr-a"),
        "Owned Z",
        "offline",
        "dct-owned",
        json!([
            {"id":"ws-z","name":"Z","path":"/private/z"},
            {"id":"ws-a","name":"A","path":""}
        ]),
        json!(["prompt", "read", "cancel"]),
    )
    .await;
    seed_device(
        &database,
        "dev-c",
        Some("usr-a"),
        "Owned Revoked",
        "revoked",
        "",
        json!([{"id":"ws-r","name":"Revoked","path":"/private/r"}]),
        json!(["read"]),
    )
    .await;
    seed_device(
        &database,
        "dev-b",
        Some("usr-b"),
        "Shared B",
        "offline",
        "dct-shared",
        json!([
            {"id":"ws-1","name":"One","path":"/private/one"},
            {"id":"ws-2","name":"Two","path":"/private/two"}
        ]),
        json!(["prompt", "approve", "read", "cancel"]),
    )
    .await;
    sqlx::query(
        "INSERT INTO access_policies
         (id,name,enabled,member_ids,rules,revision,created_at,updated_at)
         VALUES ('pol-a','Shared with A',true,$1::jsonb,$2::jsonb,1,now(),now())",
    )
    .bind(json!(["usr-a"]).to_string())
    .bind(
        json!([
            {"deviceId":"dev-b","workspaceIds":["ws-1"],"scopes":["cancel","read"]},
            {"deviceId":"dev-b","workspaceIds":["ws-2"],"scopes":["speech"]}
        ])
        .to_string(),
    )
    .execute(database.pool())
    .await
    .expect("shared policy");
    for (device, workspace) in [("dev-z", "ws-a"), ("dev-b", "ws-1")] {
        sqlx::query(
            "INSERT INTO mobile_workspace_preferences
             (user_id,device_id,workspace_id,visible,updated_at)
             VALUES ('usr-a',$1,$2,false,now())",
        )
        .bind(device)
        .bind(workspace)
        .execute(database.pool())
        .await
        .expect("hidden workspace");
    }

    let admin_store = Arc::new(PgAdminStore::new(database.clone()));
    let admin =
        AdminService::new_with_bootstrap(admin_store.clone(), SecretString::from(BOOTSTRAP));
    let session_a = login(&admin, "desktop-a@example.test").await;
    let session_b = login(&admin, "desktop-b@example.test").await;
    let hub = ConnectorHub::new();
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let revocations = RevocationRegistry::new();
    let gate = PromptRevocationGate::new();
    let revoker = ConnectorDeviceRevoker::new(
        devices.clone(),
        hub.clone(),
        revocations.clone(),
        gate.clone(),
    );
    let access = AdminAccessService::new(admin_store, Arc::new(hub.clone()));
    let app = personal_desktop_device_router(
        admin,
        devices.clone(),
        access,
        Arc::new(PgPromptRevoker::new(
            database.clone(),
            gate,
            revocations.clone(),
        )),
        revoker,
        SecretString::from(BOOTSTRAP),
    )
    .merge(connector_router(devices.clone(), hub.clone()));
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
    let collection = format!("http://{address}/v1/me/desktop-devices");

    let empty = request(&http, Method::GET, &collection, None, None).await;
    assert_eq!(empty.status(), StatusCode::UNAUTHORIZED);
    let bootstrap = request(&http, Method::GET, &collection, Some(BOOTSTRAP), None).await;
    assert_eq!(bootstrap.status(), StatusCode::FORBIDDEN);
    let list_a = json(
        request(
            &http,
            Method::GET,
            &collection,
            Some(&session_a.token),
            None,
        )
        .await,
    )
    .await;
    let devices_a = list_a["devices"].as_array().expect("devices A");
    assert_eq!(devices_a.len(), 3);
    assert_eq!(devices_a[0]["deviceId"], "dev-c");
    assert_eq!(devices_a[0]["status"], "revoked");
    assert_eq!(devices_a[0]["hasToken"], false);
    assert_eq!(devices_a[1]["deviceId"], "dev-z");
    assert_eq!(devices_a[1]["ownership"], "owned");
    assert_eq!(devices_a[1]["scopes"], json!(["prompt", "read", "cancel"]));
    assert_eq!(devices_a[1]["workspaces"][0]["path"], "/private/z");
    assert_eq!(devices_a[1]["workspaces"][0]["mobileVisible"], true);
    assert!(devices_a[1]["workspaces"][1].get("path").is_none());
    assert_eq!(devices_a[1]["workspaces"][1]["mobileVisible"], false);
    assert_eq!(devices_a[2]["deviceId"], "dev-b");
    assert_eq!(devices_a[2]["ownership"], "shared");
    assert_eq!(devices_a[2]["ownerUserId"], "usr-b");
    assert_eq!(devices_a[2]["scopes"], json!(["read", "cancel"]));
    assert!(devices_a[2].get("fingerprint").is_none());
    assert!(devices_a[2].get("hasToken").is_none());
    assert_eq!(
        devices_a[2]["workspaces"]
            .as_array()
            .expect("shared workspaces")
            .len(),
        1
    );
    assert_eq!(devices_a[2]["workspaces"][0]["mobileVisible"], false);
    assert!(devices_a[2]["workspaces"][0].get("path").is_none());
    assert!(!list_a.to_string().contains("/private/one"));
    let list_b = json(
        request(
            &http,
            Method::GET,
            &collection,
            Some(&session_b.token),
            None,
        )
        .await,
    )
    .await;
    assert_eq!(list_b["devices"].as_array().expect("devices B").len(), 1);
    assert_eq!(list_b["devices"][0]["deviceId"], "dev-b");

    let visibility_path = format!("{collection}/dev-b/workspaces/ws-1/mobile-visibility");
    let mut restore_subscription = revocations
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-a").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-a").expect("mobile"),
            device_id: DeviceId::new("dev-b").expect("device"),
        })
        .expect("restore subscription");
    let restored = request(
        &http,
        Method::PUT,
        &visibility_path,
        Some(&session_a.token),
        Some(br#"{"visible":true}"#.to_vec()),
    )
    .await;
    assert_eq!(restored.status(), StatusCode::OK);
    let restored_body = json(restored).await;
    assert_eq!(restored_body["visible"], true);
    assert_eq!(restored_body["deviceId"], "dev-b");
    assert_eq!(restored_body["workspaceId"], "ws-1");
    assert!(restored_body.get("updatedAt").is_some());
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), restore_subscription.wait_closed())
            .await
            .expect("restore closes stale subscriptions"),
        RevocationReason::UserAccessChanged
    );
    let restored_list = json(
        request(
            &http,
            Method::GET,
            &collection,
            Some(&session_a.token),
            None,
        )
        .await,
    )
    .await;
    let restored_shared = restored_list["devices"]
        .as_array()
        .expect("restored devices")
        .iter()
        .find(|device| device["deviceId"] == "dev-b")
        .expect("shared device");
    assert_eq!(restored_shared["workspaces"][0]["mobileVisible"], true);
    let missing_visible = request(
        &http,
        Method::PUT,
        &visibility_path,
        Some(&session_a.token),
        Some(b"{}".to_vec()),
    )
    .await;
    assert_eq!(missing_visible.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json(missing_visible).await["error"]["message"],
        "visible boolean is required"
    );
    let no_access = request(
        &http,
        Method::PUT,
        &format!("{collection}/dev-z/workspaces/ws-z/mobile-visibility"),
        Some(&session_b.token),
        Some(br#"{"visible":false}"#.to_vec()),
    )
    .await;
    assert_eq!(no_access.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        json(no_access).await["error"]["message"],
        "no current access to this desktop workspace"
    );

    let patch_path = format!("{collection}/dev-z");
    let invalid = request(
        &http,
        Method::PATCH,
        &patch_path,
        Some(&session_a.token),
        Some(br#"{"deviceName":"bad","extra":true}"#.to_vec()),
    )
    .await;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json(invalid).await["error"]["message"],
        "invalid JSON request body"
    );
    let renamed = request(
        &http,
        Method::PATCH,
        &patch_path,
        Some(&session_a.token),
        Some(br#"{"deviceName":" Renamed "}"#.to_vec()),
    )
    .await;
    assert_eq!(renamed.status(), StatusCode::OK);
    let renamed = json(renamed).await;
    assert_eq!(renamed["deviceName"], " Renamed ");
    assert_eq!(renamed["hasToken"], true);
    assert!(renamed.get("ownership").is_none());
    assert_eq!(renamed["workspaces"][0]["path"], "/private/z");
    let forbidden = request(
        &http,
        Method::PATCH,
        &patch_path,
        Some(&session_b.token),
        Some(br#"{"deviceName":"Stolen"}"#.to_vec()),
    )
    .await;
    assert_eq!(forbidden.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        json(forbidden).await["error"]["message"],
        "desktop device not found"
    );
    let invalid_id = request(
        &http,
        Method::PATCH,
        &format!("{collection}/{}", "x".repeat(129)),
        Some(&session_a.token),
        Some(br#"{"deviceName":"Invalid"}"#.to_vec()),
    )
    .await;
    assert_eq!(invalid_id.status(), StatusCode::BAD_REQUEST);

    let revoke_path = format!("{collection}/dev-z/revoke");
    let forbidden = request(
        &http,
        Method::POST,
        &revoke_path,
        Some(&session_b.token),
        None,
    )
    .await;
    assert_eq!(forbidden.status(), StatusCode::NOT_FOUND);
    let mut connector = connect_connector(address, "dct-owned").await;
    wait_hub(&hub, "dev-z").await;
    let mut subscription = revocations
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-a").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-a").expect("mobile"),
            device_id: DeviceId::new("dev-z").expect("device"),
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
    assert_eq!(json(revoked).await, json!({"status":"revoked"}));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), subscription.wait_closed())
            .await
            .expect("revocation notification"),
        RevocationReason::DesktopGrantsChanged
    );
    let closed = tokio::time::timeout(Duration::from_secs(2), connector.next())
        .await
        .expect("Connector close");
    assert!(matches!(
        closed,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));
    let row: (String, String) =
        sqlx::query_as("SELECT status,device_token_hash FROM devices WHERE id = 'dev-z'")
            .fetch_one(database.pool())
            .await
            .expect("revoked row");
    assert_eq!(row, ("revoked".to_owned(), String::new()));
    let reconnect = {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut request = format!("ws://{address}/v1/connector/ws")
            .into_client_request()
            .expect("request");
        request.headers_mut().insert(
            "Authorization",
            "Bearer dct-owned".parse().expect("authorization"),
        );
        connect_async(request).await
    };
    assert!(reconnect.is_err());

    let repeated = request(
        &http,
        Method::POST,
        &revoke_path,
        Some(&session_a.token),
        None,
    )
    .await;
    assert_eq!(repeated.status(), StatusCode::OK);
    let revoke_shared = format!("{collection}/dev-b/revoke");
    let revoked_shared = request(
        &http,
        Method::POST,
        &revoke_shared,
        Some(&session_b.token),
        None,
    )
    .await;
    assert_eq!(revoked_shared.status(), StatusCode::OK);
    let list_after = json(
        request(
            &http,
            Method::GET,
            &collection,
            Some(&session_a.token),
            None,
        )
        .await,
    )
    .await;
    assert_eq!(list_after["devices"].as_array().expect("after").len(), 2);
    assert!(list_after.to_string().contains("Renamed"));
    assert!(!list_after.to_string().contains("dev-b"));

    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn login(admin: &AdminService, email: &str) -> dsh_connect_app::AdminSession {
    admin
        .login(email, "member-password", "127.0.0.1", "test")
        .await
        .expect("Web login")
}

async fn request(
    http: &reqwest::Client,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<Vec<u8>>,
) -> reqwest::Response {
    let mut request = http.request(method, path);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.body(body);
    }
    request.send().await.expect("HTTP response")
}

async fn json(response: reqwest::Response) -> Value {
    response.json().await.expect("JSON")
}

async fn connect_connector(
    address: SocketAddr,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    connect_async(request).await.expect("Connector").0
}

async fn wait_hub(hub: &ConnectorHub, id: &str) {
    let id = DeviceId::new(id).expect("device");
    tokio::time::timeout(Duration::from_secs(2), async {
        while hub.get(&id).is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Hub registration");
}

async fn seed_user(database: &PgDatabase, id: &str, email: &str, name: &str) {
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'member','active',now(),now())",
    )
    .bind(id)
    .bind(email)
    .bind(name)
    .bind(bcrypt::hash("member-password", bcrypt::DEFAULT_COST).expect("password"))
    .execute(database.pool())
    .await
    .expect("user");
}

#[allow(clippy::too_many_arguments)]
async fn seed_device(
    database: &PgDatabase,
    id: &str,
    owner: Option<&str>,
    name: &str,
    status: &str,
    token: &str,
    workspaces: Value,
    scopes: Value,
) {
    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ($1,$2,'fingerprint','1.0.0',$3,$4,$5::jsonb,$6::jsonb,$7,now(),now())",
    )
    .bind(id)
    .bind(name)
    .bind(owner)
    .bind(status)
    .bind(workspaces.to_string())
    .bind(scopes.to_string())
    .bind(if token.is_empty() {
        None
    } else {
        Some(device_token_hash(token))
    })
    .execute(database.pool())
    .await
    .expect("device");
}
