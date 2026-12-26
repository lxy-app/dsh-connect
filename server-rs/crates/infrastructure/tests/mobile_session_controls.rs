use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router},
    mobile_session_controls::MobileSessionControlsService,
};
use dsh_connect_app::{
    CancelAuthorizer, CommandActor, DeviceStore, MobileAuthService, MobileLoginInput,
    MobilePlatform, MobileSession, PromptAccessError, PromptRevocationGate, device_token_hash,
    mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, RequestId, WorkspaceId};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore, mobile_auth::PgMobileAuthStore, postgres::PgDatabase,
    prompt::PgPromptAuthorizer,
};
use dsh_connect_protocol::MobileWorkspaceListResponse;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type ConnectorSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

const PASSWORD: &str = "correct-password";

struct DeviceSpec<'a> {
    id: &'a str,
    name: &'a str,
    owner: Option<&'a str>,
    status: &'a str,
    workspaces: Value,
    scopes: Value,
    token: &'a str,
}

struct TestServer {
    base_url: String,
    hub: ConnectorHub,
    auth: MobileAuthService,
    http: reqwest::Client,
    task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    async fn spawn(
        hub: ConnectorHub,
        auth: MobileAuthService,
        devices: Arc<dyn DeviceStore>,
        service: MobileSessionControlsService,
    ) -> Self {
        let app = connector_router(devices, hub.clone()).merge(service.router(auth.clone()));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("local address");
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .expect("HTTP server");
        });
        Self {
            base_url: format!("http://{address}"),
            hub,
            auth,
            http: reqwest::Client::new(),
            task,
        }
    }

    async fn get(&self, path: &str, token: Option<&str>) -> reqwest::Response {
        let request = self.http.get(format!("{}{path}", self.base_url));
        let request = match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        };
        request.send().await.expect("GET response")
    }

    async fn post_json(&self, path: &str, token: Option<&str>, body: Value) -> reqwest::Response {
        self.post_raw(
            path,
            token,
            serde_json::to_vec(&body).expect("serialize JSON body"),
        )
        .await
    }

    async fn post_raw(&self, path: &str, token: Option<&str>, body: Vec<u8>) -> reqwest::Response {
        let request = self
            .http
            .post(format!("{}{path}", self.base_url))
            .header("content-type", "application/json")
            .body(body);
        let request = match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        };
        request.send().await.expect("POST response")
    }

    async fn login(&self, email: &str) -> MobileSession {
        self.auth
            .login(MobileLoginInput {
                email: email.to_owned(),
                password: PASSWORD.to_owned(),
                device_name: "Test Phone".to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "1.0.0".to_owned(),
            })
            .await
            .expect("mobile login")
    }

    async fn connect_connector(&self, token: &str) -> ConnectorSocket {
        let ws_base = self.base_url.replacen("http://", "ws://", 1);
        let mut request = format!("{ws_base}/v1/connector/ws")
            .into_client_request()
            .expect("connector request");
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}")
                .parse()
                .expect("authorization header"),
        );
        let (socket, _) = connect_async(request).await.expect("connector websocket");
        socket
    }

    async fn wait_online(&self, device_id: &str) {
        let id = DeviceId::new(device_id.to_owned()).expect("device id");
        tokio::time::timeout(Duration::from_secs(3), async {
            while self.hub.get(&id).is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("connector registered in hub");
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Env {
    test: TestDatabase,
    db: PgDatabase,
    hub: ConnectorHub,
    auth: MobileAuthService,
    devices: Arc<PgDeviceStore>,
    access: Arc<PgPromptAuthorizer>,
    gate: PromptRevocationGate,
}

async fn setup_env() -> Option<Env> {
    let base = configured_postgres()?;
    let test = TestDatabase::create(&base).await;
    let db = test.connect().await;
    db.migrate().await.expect("migrate PostgreSQL");
    let hub = ConnectorHub::new();
    let auth = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(db.clone())));
    let devices = Arc::new(PgDeviceStore::new(db.clone()));
    let access = Arc::new(PgPromptAuthorizer::new(db.clone()));
    let gate = PromptRevocationGate::new();
    Some(Env {
        test,
        db,
        hub,
        auth,
        devices,
        access,
        gate,
    })
}

impl Env {
    async fn server_with_service(&self, service: MobileSessionControlsService) -> TestServer {
        TestServer::spawn(
            self.hub.clone(),
            self.auth.clone(),
            self.devices.clone(),
            service,
        )
        .await
    }

    async fn server(&self) -> TestServer {
        let service = MobileSessionControlsService::new(
            self.hub.clone(),
            self.devices.clone(),
            self.access.clone(),
            self.access.clone(),
        )
        .with_revocation_gate(self.gate.clone());
        self.server_with_service(service).await
    }

    async fn cleanup(self) {
        self.db.pool().close().await;
        self.test.cleanup().await;
    }
}

async fn seed_user(db: &PgDatabase, id: &str, email: &str) {
    let password = bcrypt::hash(PASSWORD, bcrypt::DEFAULT_COST).expect("hash password");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, $2, 'User', $3, 'member', 'active', now(), now())",
    )
    .bind(id)
    .bind(email)
    .bind(password)
    .execute(db.pool())
    .await
    .expect("seed user");
}

async fn seed_device(db: &PgDatabase, spec: DeviceSpec<'_>) {
    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, created_at, updated_at)
         VALUES ($1, $2, $3, '0.3.3', $4, $5, $6::jsonb, $7::jsonb, $8, now(), now())"#,
    )
    .bind(spec.id)
    .bind(spec.name)
    .bind(format!("fp-{}", spec.id))
    .bind(spec.owner)
    .bind(spec.status)
    .bind(spec.workspaces.to_string())
    .bind(spec.scopes.to_string())
    .bind(device_token_hash(spec.token))
    .execute(db.pool())
    .await
    .expect("seed device");
}

async fn seed_policy(db: &PgDatabase, id: &str, members: &[&str], rules: Value) {
    sqlx::query(
        r#"INSERT INTO access_policies
         (id, name, enabled, member_ids, rules, revision, created_at, updated_at)
         VALUES ($1, $1, true, $2::jsonb, $3::jsonb, 1, now(), now())"#,
    )
    .bind(id)
    .bind(serde_json::to_string(members).expect("members JSON"))
    .bind(rules.to_string())
    .execute(db.pool())
    .await
    .expect("seed policy");
}

async fn hide_workspace(db: &PgDatabase, user_id: &str, device_id: &str, workspace_id: &str) {
    sqlx::query(
        "INSERT INTO mobile_workspace_preferences
         (user_id, device_id, workspace_id, visible, updated_at)
         VALUES ($1, $2, $3, false, now())",
    )
    .bind(user_id)
    .bind(device_id)
    .bind(workspace_id)
    .execute(db.pool())
    .await
    .expect("hide workspace preference");
}

async fn next_command(socket: &mut ConnectorSocket) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .expect("timed out waiting for connector command")
        .expect("connector stream ended")
        .expect("connector websocket message");
    let Message::Text(text) = message else {
        panic!("expected text command frame, got {message:?}");
    };
    serde_json::from_str(text.as_str()).expect("command frame JSON")
}

async fn assert_no_command(socket: &mut ConnectorSocket, wait: Duration) {
    let next = tokio::time::timeout(wait, socket.next()).await;
    assert!(next.is_err(), "expected no WS frame, got {next:?}");
}

async fn reply_result(socket: &mut ConnectorSocket, request_id: &Value, result: Value) {
    socket
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": request_id,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send result frame");
}

async fn reply_error(socket: &mut ConnectorSocket, request_id: &Value, code: &str) {
    socket
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": request_id,
                "error": {"code": code, "message": "connector rejected command", "retryable": false},
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send error frame");
}

async fn assert_api_error(response: reqwest::Response, status: u16, code: &str) -> Value {
    assert_eq!(response.status().as_u16(), status, "unexpected HTTP status");
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let body: Value = response.json().await.expect("error JSON body");
    assert_eq!(body["v"], 1, "v1 error envelope: {body}");
    assert_eq!(body["error"]["code"], code, "v1 error code: {body}");
    assert!(
        body["error"]["message"].is_string(),
        "error message: {body}"
    );
    assert!(body["error"]["retryable"].is_boolean(), "retryable: {body}");
    body
}

async fn idempotency_row_count(db: &PgDatabase) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM idempotency_records")
        .fetch_one(db.pool())
        .await
        .expect("count idempotency rows")
}

#[tokio::test]
async fn workspaces_list_effective_scopes_order_online_and_never_paths() {
    let Some(env) = setup_env().await else {
        return;
    };
    seed_user(&env.db, "usr-owner", "owner@example.test").await;
    seed_user(&env.db, "usr-member", "member@example.test").await;
    seed_user(&env.db, "usr-empty", "empty@example.test").await;

    // dev-a desktop grant deliberately lacks `prompt` and `speech` to test upper-bound intersection.
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-a",
            name: "Alpha Desktop",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([
                {"id": "ws-z", "name": "Zeta", "path": "/secret/zeta"},
                {"id": "ws-b", "name": "Beta", "path": "/secret/beta"},
                {"id": "ws-a", "name": "", "path": "/secret/empty-name"},
                {"id": "ws-hidden", "name": "Hidden", "path": "/secret/hidden"},
                {"id": "ws-z", "name": "Duplicate Ignored", "path": "/secret/dup"}
            ]),
            scopes: json!(["read", "cancel"]),
            token: "dct-a",
        },
    )
    .await;
    // Offline but policy-accessible desktop: sorts after dev-a, reports online=false.
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-b",
            name: "Beta Desktop",
            owner: None,
            status: "offline",
            workspaces: json!([
                {"id": "ws-first", "name": "AAA First By Name", "path": "/secret/b-first"}
            ]),
            scopes: json!(["read", "prompt"]),
            token: "dct-b",
        },
    )
    .await;
    for (id, status, token) in [
        ("dev-revoked", "revoked", "dct-revoked"),
        (
            "dev-waiting",
            "waiting_desktop_authorization",
            "dct-waiting",
        ),
    ] {
        seed_device(
            &env.db,
            DeviceSpec {
                id,
                name: "Excluded Desktop",
                owner: Some("usr-owner"),
                status,
                workspaces: json!([{"id": "ws-x", "name": "Excluded", "path": "/secret/x"}]),
                scopes: json!(["read"]),
                token,
            },
        )
        .await;
    }

    seed_policy(
        &env.db,
        "pol-member",
        &["usr-member"],
        json!([
            {"deviceId": "dev-a", "workspaceIds": ["ws-z", "ws-b"], "scopes": ["cancel", "read", "prompt", "speech"]},
            {"deviceId": "dev-a", "workspaceIds": ["ws-hidden"], "scopes": ["read"]},
            {"deviceId": "dev-b", "workspaceIds": ["ws-first"], "scopes": ["read", "prompt"]},
            {"deviceId": "dev-revoked", "workspaceIds": ["ws-x"], "scopes": ["read"]},
            {"deviceId": "dev-waiting", "workspaceIds": ["ws-x"], "scopes": ["read"]}
        ]),
    )
    .await;
    hide_workspace(&env.db, "usr-member", "dev-a", "ws-hidden").await;

    let server = env.server().await;
    let member = server.login("member@example.test").await;
    let owner = server.login("owner@example.test").await;
    let empty = server.login("empty@example.test").await;

    let mut connector_a = server.connect_connector("dct-a").await;
    server.wait_online("dev-a").await;

    // Unauthenticated, query-token and bad token requests never read workspace metadata.
    assert_api_error(
        server.get("/v1/mobile/workspaces", None).await,
        401,
        "unauthorized",
    )
    .await;
    assert_api_error(
        server
            .get(
                &format!("/v1/mobile/workspaces?accessToken={}", member.access_token),
                None,
            )
            .await,
        401,
        "unauthorized",
    )
    .await;
    assert_api_error(
        server
            .get("/v1/mobile/workspaces", Some("invalid-token"))
            .await,
        401,
        "unauthorized",
    )
    .await;

    let response = server
        .get("/v1/mobile/workspaces", Some(&member.access_token))
        .await;
    assert_eq!(response.status(), 200);
    let text = response.text().await.expect("workspaces body text");
    assert!(!text.contains("path"), "filesystem path leaked: {text}");
    assert!(!text.contains("/secret"), "filesystem path leaked: {text}");
    assert!(
        !text.contains("Duplicate Ignored"),
        "duplicate id not deduped: {text}"
    );
    let raw: Value = serde_json::from_str(&text).expect("workspaces JSON");
    let expected = json!({"workspaces": [
        {
            "deviceId": "dev-a",
            "deviceName": "Alpha Desktop",
            "workspace": {"id": "ws-b", "name": "Beta"},
            "scopes": ["read", "cancel"],
            "online": true
        },
        {
            "deviceId": "dev-a",
            "deviceName": "Alpha Desktop",
            "workspace": {"id": "ws-z", "name": "Zeta"},
            "scopes": ["read", "cancel"],
            "online": true
        },
        {
            "deviceId": "dev-b",
            "deviceName": "Beta Desktop",
            "workspace": {"id": "ws-first", "name": "AAA First By Name"},
            "scopes": ["read", "prompt"],
            "online": false
        }
    ]});
    assert_eq!(raw, expected);
    // Typed protocol DTO also deserializes cleanly; view scopes stay required arrays.
    let typed: MobileWorkspaceListResponse = serde_json::from_str(&text).expect("typed list");
    assert_eq!(typed.workspaces.len(), 3);
    assert_eq!(typed.workspaces[0].scopes, vec!["read", "cancel"]);
    assert!(typed.workspaces[0].workspace.scopes.is_empty());

    // Name fallback when workspace name is empty -> workspace id, plus visibility & online filtering.
    sqlx::query("DELETE FROM access_policies WHERE id = 'pol-member'")
        .execute(env.db.pool())
        .await
        .expect("remove policy to grant owner desktop visibility");
    sqlx::query("UPDATE devices SET owner_user_id = 'usr-owner' WHERE id = 'dev-b'")
        .execute(env.db.pool())
        .await
        .expect("assign dev-b owner");
    let owner_list = server
        .get("/v1/mobile/workspaces", Some(&owner.access_token))
        .await
        .json::<Value>()
        .await
        .expect("owner workspaces JSON");
    let owner_ws: Vec<(String, String, String, Value)> = owner_list["workspaces"]
        .as_array()
        .expect("owner workspaces array")
        .iter()
        .map(|item| {
            (
                item["deviceId"].as_str().expect("deviceId").to_owned(),
                item["workspace"]["id"].as_str().expect("ws id").to_owned(),
                item["workspace"]["name"]
                    .as_str()
                    .expect("ws name")
                    .to_owned(),
                item["scopes"].clone(),
            )
        })
        .collect();
    assert_eq!(
        owner_ws,
        vec![
            (
                "dev-a".to_owned(),
                "ws-b".to_owned(),
                "Beta".to_owned(),
                json!(["read", "cancel"])
            ),
            (
                "dev-a".to_owned(),
                "ws-hidden".to_owned(),
                "Hidden".to_owned(),
                json!(["read", "cancel"])
            ),
            (
                "dev-a".to_owned(),
                "ws-z".to_owned(),
                "Zeta".to_owned(),
                json!(["read", "cancel"])
            ),
            (
                "dev-a".to_owned(),
                "ws-a".to_owned(),
                "ws-a".to_owned(),
                json!(["read", "cancel"])
            ),
            (
                "dev-b".to_owned(),
                "ws-first".to_owned(),
                "AAA First By Name".to_owned(),
                json!(["read", "prompt"])
            ),
        ]
    );

    let empty_list = server
        .get("/v1/mobile/workspaces", Some(&empty.access_token))
        .await
        .json::<Value>()
        .await
        .expect("empty workspaces JSON");
    assert_eq!(empty_list, json!({"workspaces": []}));

    connector_a.close(None).await.ok();
    drop(server);
    env.cleanup().await;
}

#[tokio::test]
async fn cancel_enforces_scopes_strict_body_direct_transport_and_request_id_restore() {
    let Some(env) = setup_env().await else {
        return;
    };
    seed_user(&env.db, "usr-owner", "owner@example.test").await;
    seed_user(&env.db, "usr-member", "member@example.test").await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-cancel",
            name: "Cancel Desktop",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([
                {"id": "ws-1", "name": "One", "path": "/p/1"},
                {"id": "ws-2", "name": "Two", "path": "/p/2"},
                {"id": "ws-readonly", "name": "ReadOnly", "path": "/p/3"}
            ]),
            scopes: json!(["read", "prompt", "cancel"]),
            token: "dct-cancel",
        },
    )
    .await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-offline",
            name: "Offline Desktop",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([{"id": "ws-1", "name": "One", "path": "/p/off"}]),
            scopes: json!(["read", "cancel"]),
            token: "dct-offline",
        },
    )
    .await;
    seed_policy(
        &env.db,
        "pol-member-cancel",
        &["usr-member"],
        json!([
            {"deviceId": "dev-cancel", "workspaceIds": ["ws-1"], "scopes": ["cancel"]},
            {"deviceId": "dev-cancel", "workspaceIds": ["ws-readonly"], "scopes": ["read"]},
            {"deviceId": "dev-offline", "workspaceIds": ["ws-1"], "scopes": ["cancel"]}
        ]),
    )
    .await;

    let server = env.server().await;
    let member = server.login("member@example.test").await;
    let owner = server.login("owner@example.test").await;
    let member_uid = member.actor.user.id.clone();
    let mut connector = server.connect_connector("dct-cancel").await;
    server.wait_online("dev-cancel").await;

    let cancel_path = "/v1/mobile/sessions/ses-1/cancel";
    let valid_body =
        json!({"requestId": "cancel-1", "deviceId": "dev-cancel", "workspaceId": "ws-1"});

    // Scope separation: cancel scope is required, read alone is denied before transport.
    assert_api_error(
        server
            .post_json(cancel_path, None, valid_body.clone())
            .await,
        401,
        "unauthorized",
    )
    .await;
    let mut read_only_body = valid_body.clone();
    read_only_body["workspaceId"] = json!("ws-readonly");
    assert_api_error(
        server
            .post_json(cancel_path, Some(&member.access_token), read_only_body)
            .await,
        403,
        "forbidden",
    )
    .await;
    let mut other_ws_body = valid_body.clone();
    other_ws_body["workspaceId"] = json!("ws-2");
    assert_api_error(
        server
            .post_json(cancel_path, Some(&member.access_token), other_ws_body)
            .await,
        403,
        "forbidden",
    )
    .await;
    assert_api_error(
        server
            .post_json(
                cancel_path,
                Some(&member.access_token),
                json!({"requestId": "cancel-unknown-dev", "deviceId": "dev-missing", "workspaceId": "ws-1"}),
            )
            .await,
        403,
        "forbidden",
    )
    .await;
    assert_no_command(&mut connector, Duration::from_millis(150)).await;

    // Offline desktop with cancel scope: v1 device_offline 503 with submitted=false, no PG idempotency.
    let offline = server
        .post_json(
            cancel_path,
            Some(&member.access_token),
            json!({"requestId": "cancel-offline", "deviceId": "dev-offline", "workspaceId": "ws-1"}),
        )
        .await;
    let offline_error = assert_api_error(offline, 503, "device_offline").await;
    assert_eq!(offline_error["error"]["retryable"], true);
    assert_eq!(
        offline_error["error"]["details"],
        json!({"submitted": false})
    );

    // Strict JSON body and timeoutMs bounds -> 400 v1 invalid_request (413 for oversized body).
    let long_id = "x".repeat(129);
    let invalid_bodies: Vec<Value> = vec![
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "extra": 1}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "mode": "steer"}),
        json!({"deviceId": "dev-cancel", "workspaceId": "ws-1"}),
        json!({"requestId": null, "deviceId": "dev-cancel", "workspaceId": "ws-1"}),
        json!({"requestId": "", "deviceId": "dev-cancel", "workspaceId": "ws-1"}),
        json!({"requestId": long_id, "deviceId": "dev-cancel", "workspaceId": "ws-1"}),
        json!({"requestId": "r1", "deviceId": null, "workspaceId": "ws-1"}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": ""}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "timeoutMs": -1}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "timeoutMs": 120001}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "timeoutMs": 1.5}),
        json!({"requestId": "r1", "deviceId": "dev-cancel", "workspaceId": "ws-1", "timeoutMs": "100"}),
    ];
    for body in invalid_bodies {
        assert_api_error(
            server
                .post_json(cancel_path, Some(&member.access_token), body)
                .await,
            400,
            "invalid_request",
        )
        .await;
    }
    for raw in [
        b"{not json".to_vec(),
        br#"{"requestId":"r","deviceId":"dev-cancel","workspaceId":"ws-1"} {}"#.to_vec(),
        br#"[]"#.to_vec(),
    ] {
        assert_api_error(
            server
                .post_raw(cancel_path, Some(&member.access_token), raw)
                .await,
            400,
            "invalid_request",
        )
        .await;
    }
    assert_api_error(
        server
            .post_raw(
                cancel_path,
                Some(&member.access_token),
                vec![b' '; 70 * 1024],
            )
            .await,
        413,
        "payload_too_large",
    )
    .await;
    assert_api_error(
        server
            .post_json(
                "/v1/mobile/sessions/bad%0Aid/cancel",
                Some(&member.access_token),
                valid_body.clone(),
            )
            .await,
        400,
        "invalid_request",
    )
    .await;
    assert_no_command(&mut connector, Duration::from_millis(150)).await;

    // Successful cancel by policy member: exact method, params, timeoutMs, wire requestId and restored requestId.
    let expected_wire = mobile_wire_request_id(
        Some(&member_uid),
        &RequestId::new("cancel-member-1".to_owned()).expect("request id"),
    );
    let first = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{cancel_path}", server.base_url);
        let token = member.access_token.clone();
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({
                    "requestId": "cancel-member-1",
                    "deviceId": "dev-cancel",
                    "workspaceId": "ws-1",
                    "timeoutMs": 45_000
                }))
                .send()
                .await
        }
    });
    let command = next_command(&mut connector).await;
    assert_eq!(command["v"], 1);
    assert_eq!(command["type"], "command");
    assert_eq!(command["method"], "session.cancel");
    assert_eq!(command["params"], json!({"sessionId": "ses-1"}));
    assert_eq!(command["timeoutMs"], 45_000);
    assert_eq!(command["requestId"], expected_wire);
    reply_result(
        &mut connector,
        &command["requestId"],
        json!({"accepted": true, "requestId": command["requestId"], "sessionId": "ses-1"}),
    )
    .await;
    let response = first
        .await
        .expect("join cancel task")
        .expect("cancel HTTP response");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("application/json; charset=utf-8")
    );
    let body: Value = response.json().await.expect("cancel response JSON");
    assert_eq!(body["accepted"], true);
    assert_eq!(body["requestId"], "cancel-member-1");
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    // Same requestId replay is NOT served from PG idempotency: it goes to transport again.
    let replay = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{cancel_path}", server.base_url);
        let token = member.access_token.clone();
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({
                    "requestId": "cancel-member-1",
                    "deviceId": "dev-cancel",
                    "workspaceId": "ws-1"
                }))
                .send()
                .await
        }
    });
    let replay_command = next_command(&mut connector).await;
    assert_eq!(replay_command["method"], "session.cancel");
    assert_eq!(
        replay_command["timeoutMs"], 15_000,
        "default timeoutMs is 15s"
    );
    assert_eq!(replay_command["requestId"], expected_wire);
    reply_result(
        &mut connector,
        &replay_command["requestId"],
        json!({"accepted": true, "requestId": expected_wire}),
    )
    .await;
    let replay_response = replay
        .await
        .expect("join replay task")
        .expect("replay HTTP response");
    assert_eq!(replay_response.status(), 200);
    assert_eq!(
        replay_response.json::<Value>().await.expect("replay JSON")["requestId"],
        "cancel-member-1"
    );
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    // timeoutMs=0 behaves like omitted (15s default), and connector error codes map to v1 HTTP status.
    let zero_timeout = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{cancel_path}", server.base_url);
        let token = owner.access_token.clone();
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({
                    "requestId": "cancel-zero-timeout",
                    "deviceId": "dev-cancel",
                    "workspaceId": "ws-2",
                    "timeoutMs": 0
                }))
                .send()
                .await
        }
    });
    let zero_cmd = next_command(&mut connector).await;
    assert_eq!(zero_cmd["timeoutMs"], 15_000);
    reply_error(&mut connector, &zero_cmd["requestId"], "command_timeout").await;
    assert_api_error(
        zero_timeout
            .await
            .expect("join zero timeout")
            .expect("zero timeout response"),
        504,
        "command_timeout",
    )
    .await;

    // Server-enforced transport timeout when connector never responds -> 504 v1 command_timeout.
    let started = std::time::Instant::now();
    assert_api_error(
        server
            .post_json(
                cancel_path,
                Some(&owner.access_token),
                json!({"requestId": "cancel-timeout-200ms", "deviceId": "dev-cancel", "workspaceId": "ws-1", "timeoutMs": 200}),
            )
            .await,
        504,
        "command_timeout",
    )
    .await;
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "timeout took too long"
    );
    let timed_out_cmd = next_command(&mut connector).await;
    assert_eq!(timed_out_cmd["timeoutMs"], 200);
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    connector.close(None).await.ok();
    drop(server);
    env.cleanup().await;
}

struct CountingCancelAuthorizer {
    inner: Arc<PgPromptAuthorizer>,
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl CancelAuthorizer for CountingCancelAuthorizer {
    async fn allow_cancel(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        let allowed = self
            .inner
            .allow_cancel(actor, device_id, workspace_id)
            .await?;
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(allowed)
    }
}

#[tokio::test]
async fn cancel_fence_uses_shared_revocation_gate_and_rechecks_before_socket_write() {
    let Some(env) = setup_env().await else {
        return;
    };
    seed_user(&env.db, "usr-owner", "owner@example.test").await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-fence",
            name: "Fence Desktop",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([{"id": "ws-1", "name": "One", "path": "/p/1"}]),
            scopes: json!(["read", "cancel"]),
            token: "dct-fence",
        },
    )
    .await;
    let calls = Arc::new(AtomicUsize::new(0));
    let counting_cancel = Arc::new(CountingCancelAuthorizer {
        inner: env.access.clone(),
        calls: calls.clone(),
    });
    let cancel_only: Arc<dyn CancelAuthorizer> = counting_cancel.clone();
    let service = MobileSessionControlsService::new(
        env.hub.clone(),
        env.devices.clone(),
        env.access.clone(),
        cancel_only,
    )
    .with_revocation_gate(env.gate.clone());
    let server = env.server_with_service(service).await;
    let owner = server.login("owner@example.test").await;
    let mut connector = server.connect_connector("dct-fence").await;
    server.wait_online("dev-fence").await;

    let path = "/v1/mobile/sessions/ses-fence/cancel";
    let body = json!({"requestId": "fence-allow", "deviceId": "dev-fence", "workspaceId": "ws-1"});

    // Case 1: holding the shared revocation write guard blocks submission before socket write;
    // once released (no revocation), fence acquires read permit and the command writes.
    let write_guard = env.gate.lock_revocation().await;
    let pending_allow = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{path}", server.base_url);
        let token = owner.access_token.clone();
        let body = body.clone();
        async move { http.post(url).bearer_auth(token).json(&body).send().await }
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        while calls.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("HTTP pre-check allow_cancel completed");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_no_command(&mut connector, Duration::from_millis(150)).await;
    drop(write_guard);

    let command = next_command(&mut connector).await;
    assert_eq!(command["method"], "session.cancel");
    reply_result(
        &mut connector,
        &command["requestId"],
        json!({"accepted": true}),
    )
    .await;
    assert_eq!(
        pending_allow
            .await
            .expect("join pending allow")
            .expect("response")
            .status(),
        200
    );
    let baseline_calls = calls.load(Ordering::SeqCst);
    assert!(baseline_calls >= 2, "pre-check + fence re-check expected");

    // Case 2: revocation lands while fence waits on the shared gate -> fence rejects at write time,
    // after HTTP pre-check already passed, and zero frames reach the socket.
    let write_guard = env.gate.lock_revocation().await;
    let pending_revoked = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{path}", server.base_url);
        let token = owner.access_token.clone();
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({
                    "requestId": "fence-denied",
                    "deviceId": "dev-fence",
                    "workspaceId": "ws-1"
                }))
                .send()
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        while calls.load(Ordering::SeqCst) < baseline_calls + 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("second HTTP pre-check completed");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_no_command(&mut connector, Duration::from_millis(150)).await;
    sqlx::query("UPDATE devices SET scopes = '[\"read\"]'::jsonb WHERE id = 'dev-fence'")
        .execute(env.db.pool())
        .await
        .expect("narrow cancel scope under gate write lock");
    drop(write_guard);

    let response = pending_revoked
        .await
        .expect("join pending revoked")
        .expect("revoked response");
    let error_body = assert_api_error(response, 403, "forbidden").await;
    assert_eq!(
        error_body["error"]["message"],
        "cancel permission changed before command submission"
    );
    assert!(calls.load(Ordering::SeqCst) >= baseline_calls + 2);
    assert_no_command(&mut connector, Duration::from_millis(200)).await;
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    connector.close(None).await.ok();
    drop(server);
    env.cleanup().await;
}

#[tokio::test]
async fn preset_enforces_read_scope_method_params_and_strict_ready_unknown_shapes() {
    let Some(env) = setup_env().await else {
        return;
    };
    seed_user(&env.db, "usr-owner", "owner@example.test").await;
    seed_user(&env.db, "usr-reader", "reader@example.test").await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-preset",
            name: "Preset Desktop",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([
                {"id": "ws-read", "name": "Readable", "path": "/secret/read"},
                {"id": "ws-deny", "name": "Denied", "path": "/secret/deny"},
                {"id": "ws-hidden", "name": "Hidden", "path": "/secret/hidden"}
            ]),
            scopes: json!(["read", "cancel"]),
            token: "dct-preset",
        },
    )
    .await;
    seed_policy(
        &env.db,
        "pol-preset-reader",
        &["usr-reader"],
        json!([
            {"deviceId": "dev-preset", "workspaceIds": ["ws-read", "ws-hidden"], "scopes": ["read"]}
        ]),
    )
    .await;
    hide_workspace(&env.db, "usr-reader", "dev-preset", "ws-hidden").await;

    let server = env.server().await;
    let reader = server.login("reader@example.test").await;
    let mut connector = server.connect_connector("dct-preset").await;
    server.wait_online("dev-preset").await;

    // Missing/invalid query or path ids -> 400 v1 invalid_request; read denial -> 403 v1 forbidden.
    assert_api_error(
        server.get("/v1/mobile/sessions/ses-1/preset", None).await,
        401,
        "unauthorized",
    )
    .await;
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?workspaceId=ws-read",
                Some(&reader.access_token),
            )
            .await,
        400,
        "invalid_request",
    )
    .await;
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?deviceId=dev-preset",
                Some(&reader.access_token),
            )
            .await,
        400,
        "invalid_request",
    )
    .await;
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/bad%0Aid/preset?deviceId=dev-preset&workspaceId=ws-read",
                Some(&reader.access_token),
            )
            .await,
        400,
        "invalid_request",
    )
    .await;
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?deviceId=dev-preset&workspaceId=ws-deny",
                Some(&reader.access_token),
            )
            .await,
        403,
        "forbidden",
    )
    .await;
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?deviceId=dev-preset&workspaceId=ws-hidden",
                Some(&reader.access_token),
            )
            .await,
        403,
        "forbidden",
    )
    .await;
    assert_no_command(&mut connector, Duration::from_millis(150)).await;

    let preset_url = "/v1/mobile/sessions/ses-1/preset?deviceId=dev-preset&workspaceId=ws-read";
    for (connector_result, expected_json) in [
        (
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "agentPreset": "standard", "status": "ready"}),
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "agentPreset": "standard", "status": "ready"}),
        ),
        (
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "agentPreset": "cordis", "status": "ready"}),
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "agentPreset": "cordis", "status": "ready"}),
        ),
        (
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown"}),
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown"}),
        ),
        (
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown", "agentPreset": null}),
            json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown"}),
        ),
    ] {
        let pending = tokio::spawn({
            let http = server.http.clone();
            let url = format!("{}{preset_url}", server.base_url);
            let token = reader.access_token.clone();
            async move { http.get(url).bearer_auth(token).send().await }
        });
        let command = next_command(&mut connector).await;
        assert_eq!(command["method"], "session.preset.get");
        assert_eq!(
            command["params"],
            json!({"sessionId": "ses-1", "workspaceId": "ws-read"})
        );
        assert_eq!(command["timeoutMs"], 15_000);
        let wire_id = command["requestId"].as_str().expect("wire requestId");
        assert!(
            wire_id.starts_with("mob_"),
            "mobile wire requestId: {wire_id}"
        );
        reply_result(&mut connector, &command["requestId"], connector_result).await;
        let response = pending
            .await
            .expect("join preset task")
            .expect("preset response");
        assert_eq!(response.status(), 200);
        let body: Value = response.json().await.expect("preset response JSON");
        assert_eq!(body, expected_json);
        assert_no_command(&mut connector, Duration::from_millis(80)).await;
    }
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    // Strict ready/unknown and echo validation: invalid shapes or mismatches -> 500 internal_error.
    let invalid_presets: Vec<Value> = vec![
        json!([]),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "ready"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "ready", "agentPreset": "default"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown", "agentPreset": "standard"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown", "agentPreset": "cordis"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "migration-required"}),
        json!({"sessionId": "other-session", "workspaceId": "ws-read", "status": "ready", "agentPreset": "standard"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-deny", "status": "unknown"}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": "unknown", "extra": true}),
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "status": 123}),
    ];
    for invalid in invalid_presets {
        let pending = tokio::spawn({
            let http = server.http.clone();
            let url = format!("{}{preset_url}", server.base_url);
            let token = reader.access_token.clone();
            async move { http.get(url).bearer_auth(token).send().await }
        });
        let command = next_command(&mut connector).await;
        assert_eq!(command["method"], "session.preset.get");
        reply_result(&mut connector, &command["requestId"], invalid).await;
        let response = pending
            .await
            .expect("join invalid preset")
            .expect("response");
        assert_api_error(response, 500, "internal_error").await;
    }

    // Connector error frame (e.g. not_found when Host projection is null) maps to v1 status.
    let not_found = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{preset_url}", server.base_url);
        let token = reader.access_token.clone();
        async move { http.get(url).bearer_auth(token).send().await }
    });
    let command = next_command(&mut connector).await;
    reply_error(&mut connector, &command["requestId"], "not_found").await;
    assert_api_error(
        not_found
            .await
            .expect("join not_found")
            .expect("not_found response"),
        404,
        "not_found",
    )
    .await;

    // Read permission revoked during RPC -> response suppressed with 403 forbidden.
    let revoked_inflight = tokio::spawn({
        let http = server.http.clone();
        let url = format!("{}{preset_url}", server.base_url);
        let token = reader.access_token.clone();
        async move { http.get(url).bearer_auth(token).send().await }
    });
    let command = next_command(&mut connector).await;
    hide_workspace(&env.db, "usr-reader", "dev-preset", "ws-read").await;
    reply_result(
        &mut connector,
        &command["requestId"],
        json!({"sessionId": "ses-1", "workspaceId": "ws-read", "agentPreset": "standard", "status": "ready"}),
    )
    .await;
    assert_api_error(
        revoked_inflight
            .await
            .expect("join inflight revoke")
            .expect("inflight revoke response"),
        403,
        "forbidden",
    )
    .await;
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    connector.close(None).await.ok();
    drop(server);
    env.cleanup().await;
}

#[tokio::test]
async fn preset_offline_and_command_timeout_map_to_v1_errors() {
    let Some(env) = setup_env().await else {
        return;
    };
    seed_user(&env.db, "usr-owner", "owner@example.test").await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-offline-preset",
            name: "Offline Preset",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([{"id": "ws-1", "name": "One", "path": "/p/1"}]),
            scopes: json!(["read"]),
            token: "dct-off-preset",
        },
    )
    .await;
    seed_device(
        &env.db,
        DeviceSpec {
            id: "dev-slow-preset",
            name: "Slow Preset",
            owner: Some("usr-owner"),
            status: "offline",
            workspaces: json!([{"id": "ws-1", "name": "One", "path": "/p/1"}]),
            scopes: json!(["read"]),
            token: "dct-slow-preset",
        },
    )
    .await;

    let service = MobileSessionControlsService::new(
        env.hub.clone(),
        env.devices.clone(),
        env.access.clone(),
        env.access.clone(),
    )
    .with_revocation_gate(env.gate.clone())
    .with_command_timeout(Duration::from_millis(250));
    let server = env.server_with_service(service).await;
    let owner = server.login("owner@example.test").await;

    // Offline desktop -> 503 device_offline with submitted=false details.
    let offline = assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?deviceId=dev-offline-preset&workspaceId=ws-1",
                Some(&owner.access_token),
            )
            .await,
        503,
        "device_offline",
    )
    .await;
    assert_eq!(offline["error"]["retryable"], true);
    assert_eq!(offline["error"]["details"], json!({"submitted": false}));

    // Online connector that never replies -> configured preset command_timeout -> 504 command_timeout.
    let mut slow_connector = server.connect_connector("dct-slow-preset").await;
    server.wait_online("dev-slow-preset").await;
    let started = std::time::Instant::now();
    assert_api_error(
        server
            .get(
                "/v1/mobile/sessions/ses-1/preset?deviceId=dev-slow-preset&workspaceId=ws-1",
                Some(&owner.access_token),
            )
            .await,
        504,
        "command_timeout",
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(3));
    let command = next_command(&mut slow_connector).await;
    assert_eq!(command["method"], "session.preset.get");
    assert_eq!(command["timeoutMs"], 250);
    assert_eq!(idempotency_row_count(&env.db).await, 0);

    slow_connector.close(None).await.ok();
    drop(server);
    env.cleanup().await;
}
