use std::{net::SocketAddr, path::PathBuf, str::FromStr, sync::Arc, time::Duration};

use axum::{
    Router,
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    middleware,
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use dsh_connect_adapter::{
    admin::{admin_device_router, admin_mobile_device_router, admin_router},
    attachments::AttachmentService,
    bootstrap::bootstrap_pairing_router_with_audit,
    bootstrap_sessions::bootstrap_rest_router_with_audit,
    connector::{
        ConnectorDeviceRevoker, ConnectorHub, connector_router_with_interactions_and_audit,
    },
    event_hub::EventHub,
    interactions::InteractionService,
    mobile::mobile_router_with_attachments_and_audit,
    mobile_feedback::MobileFeedbackService,
    mobile_session_controls::MobileSessionControlsService,
    sessions::MobileSessionService,
    source_ip::insert_source_ip_resolver,
    speech::SpeechService,
};
use dsh_connect_app::{
    AdminService, CommandTransportProvider, DesktopGrantService, DurableCommandService,
    MobileAuthService, PromptService, RevocationRegistry, device_token_hash,
};
use dsh_connect_domain::{IpCidr, SourceIpResolver};
use dsh_connect_infrastructure::{
    admin::PgAdminStore,
    attachments::PgAttachmentStore,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    pairing::PgPairingStore,
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use futures_util::{SinkExt, StreamExt};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, task::JoinHandle};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use tower::ServiceExt;

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const BOOTSTRAP_TOKEN: &str = "bootstrap-audit-test-token";
const OWNER_PASSWORD: &str = "owner-password";
const MEMBER_PASSWORD: &str = "member-password";
const DISABLED_PASSWORD: &str = "disabled-password";
const DESKTOP_TOKEN: &str = "dct_audit_device_token";

struct AuditEnv {
    test: TestDatabase,
    database: PgDatabase,
    base_url: String,
    address: SocketAddr,
    router: Router,
    server: JoinHandle<()>,
    hub: ConnectorHub,
    interactions: InteractionService,
    prompts: PromptService,
    attachments: AttachmentService,
    speech: SpeechService,
    http: reqwest::Client,
    attachment_dir: PathBuf,
}

impl AuditEnv {
    async fn start(resolver: SourceIpResolver, attachments_mode: &str) -> Option<Self> {
        Self::start_with_users(resolver, attachments_mode).await
    }

    async fn start_with_users(resolver: SourceIpResolver, attachments_mode: &str) -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate");

        let admin_store = PgAdminStore::new(database.clone());
        admin_store
            .ensure_approval_policy()
            .await
            .expect("approval policy");
        admin_store
            .ensure_owner("owner@example.test", "Owner", OWNER_PASSWORD)
            .await
            .expect("owner bootstrap");
        for (id, email, password, status) in [
            (
                "usr_member",
                "member@example.test",
                MEMBER_PASSWORD,
                "active",
            ),
            (
                "usr_disabled",
                "disabled@example.test",
                DISABLED_PASSWORD,
                "disabled",
            ),
        ] {
            let hash = bcrypt::hash(password, bcrypt::DEFAULT_COST).expect("hash");
            sqlx::query(
                "INSERT INTO users
                 (id,email,display_name,password_hash,role,status,created_at,updated_at)
                 VALUES ($1,$2,'User',$3,'member',$4,now(),now())",
            )
            .bind(id)
            .bind(email)
            .bind(hash)
            .bind(status)
            .execute(database.pool())
            .await
            .expect("seed user");
        }
        sqlx::query(
            r#"INSERT INTO devices
             (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
              device_token_hash,created_at,updated_at)
             VALUES ('dev_1','Desktop','fp-dev-1','0.4.0','usr_owner','offline',
                     '[{"id":"ws_1","name":"Workspace","path":"/workspace/canary-path"}]'::jsonb,
                     '["read","prompt","cancel","approve","speech"]'::jsonb,$1,now(),now())"#,
        )
        .bind(device_token_hash(DESKTOP_TOKEN))
        .execute(database.pool())
        .await
        .expect("seed desktop");

        let admin = AdminService::new_with_bootstrap(
            Arc::new(PgAdminStore::new(database.clone())),
            SecretString::from(BOOTSTRAP_TOKEN),
        );
        let device_store = Arc::new(PgDeviceStore::new(database.clone()));
        let hub = ConnectorHub::new();
        let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
        let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
        let commands =
            DurableCommandService::with_provider(idempotency.clone(), transports.clone());
        let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
        let prompts = PromptService::new(commands.clone(), access.clone());
        let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
        let auth = MobileAuthService::new(mobile_store.clone());
        let interactions = InteractionService::new(
            commands.clone(),
            access.clone(),
            device_store.clone(),
            mobile_store.clone(),
            prompts.revocation_gate(),
        )
        .with_audit(admin.clone());
        interactions.set_policy(true, 600).await;
        let events = RevocationRegistry::new();
        let visibility = Arc::new(PgPromptRevoker::new(
            database.clone(),
            prompts.revocation_gate(),
            events.clone(),
        ));
        let grants = DesktopGrantService::new(visibility);
        let speech = SpeechService::new(
            transports.clone(),
            access.clone(),
            events.clone(),
            prompts.revocation_gate(),
        )
        .with_audit(admin.clone());
        let device_revoker = ConnectorDeviceRevoker::new(
            device_store.clone(),
            hub.clone(),
            events.clone(),
            prompts.revocation_gate(),
        );
        let event_hub = EventHub::new();
        let attachment_store = Arc::new(PgAttachmentStore::new(database.clone()));
        let attachment_dir = std::env::temp_dir().join(format!(
            "dsh-audit-attachments-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let attachments = AttachmentService::new(
            attachment_store,
            access.clone(),
            access.clone(),
            device_store.clone(),
            transports.clone(),
            event_hub,
            attachment_dir.clone(),
            attachments_mode,
        )
        .with_audit(admin.clone());
        attachments
            .recover_fetches()
            .await
            .expect("recover fetches");
        let feedback =
            MobileFeedbackService::new(hub.clone(), access.clone(), prompts.revocation_gate())
                .with_audit_store(Arc::new(PgAdminStore::new(database.clone())));
        let sessions = MobileSessionService::new(
            hub.clone(),
            device_store.clone(),
            access.clone(),
            prompts.clone(),
            attachments.clone(),
            idempotency,
        )
        .with_audit(admin.clone());
        let session_controls = MobileSessionControlsService::new(
            hub.clone(),
            device_store.clone(),
            access.clone(),
            access.clone(),
        )
        .with_revocation_gate(prompts.revocation_gate())
        .with_audit(admin.clone());
        let pairing =
            dsh_connect_app::PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
        let revoker = Arc::new(PgMobileSessionRevoker::new(
            mobile_store.as_ref().clone(),
            prompts.revocation_gate(),
            events.clone(),
        ));

        let router = Router::new()
            .merge(bootstrap_pairing_router_with_audit(
                pairing.clone(),
                SecretString::from(BOOTSTRAP_TOKEN),
                "http://127.0.0.1:8787".to_owned(),
                admin.clone(),
            ))
            .merge(bootstrap_rest_router_with_audit(
                hub.clone(),
                commands,
                device_store.clone(),
                prompts.revocation_gate(),
                SecretString::from(BOOTSTRAP_TOKEN),
                admin.clone(),
            ))
            .merge(connector_router_with_interactions_and_audit(
                device_store.clone(),
                hub.clone(),
                EventHub::new(),
                pairing.clone(),
                interactions.clone(),
                grants,
                admin.clone(),
            ))
            .merge(interactions.router(auth.clone()))
            .merge(speech.router(auth.clone()))
            .merge(admin_router(admin.clone(), interactions.clone()))
            .merge(admin_mobile_device_router(
                admin.clone(),
                auth.clone(),
                revoker.clone(),
            ))
            .merge(admin_device_router(
                admin.clone(),
                device_store,
                pairing,
                device_revoker,
                "http://127.0.0.1:8787".to_owned(),
            ))
            .merge(sessions.router(auth.clone()))
            .merge(session_controls.router(auth.clone()))
            .merge(feedback.router(auth.clone()))
            .merge(attachments.router(auth.clone()))
            .merge(mobile_router_with_attachments_and_audit(
                auth,
                prompts.clone(),
                revoker,
                attachments.clone(),
                admin.clone(),
            ))
            .layer(middleware::from_fn_with_state(
                resolver,
                insert_source_ip_resolver,
            ));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let serve_router = router.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                serve_router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .expect("serve");
        });
        Some(Self {
            test,
            database,
            base_url: format!("http://{address}"),
            address,
            router,
            server,
            hub,
            interactions,
            prompts,
            attachments,
            speech,
            http: reqwest::Client::new(),
            attachment_dir,
        })
    }

    async fn cleanup(self) {
        self.server.abort();
        drop(self.server);
        let _ = tokio::time::timeout(Duration::from_secs(3), self.prompts.shutdown()).await;
        let _ = tokio::time::timeout(Duration::from_secs(3), self.speech.shutdown()).await;
        let _ = tokio::time::timeout(Duration::from_secs(3), self.interactions.shutdown()).await;
        let _ = tokio::time::timeout(Duration::from_secs(3), self.attachments.shutdown()).await;
        let _ = tokio::time::timeout(Duration::from_secs(3), self.hub.close_all()).await;
        self.database.close().await;
        self.test.cleanup().await;
        let _ = std::fs::remove_dir_all(&self.attachment_dir);
    }

    async fn admin_login(&self) -> String {
        let response = self
            .http
            .post(format!("{}/v1/admin/auth/login", self.base_url))
            .json(&json!({"email":"owner@example.test","password":OWNER_PASSWORD}))
            .send()
            .await
            .expect("admin login");
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = response.json().await.expect("admin login json");
        body["token"].as_str().expect("admin token").to_owned()
    }

    async fn mobile_login(&self) -> Value {
        let response = self
            .http
            .post(format!("{}/v1/mobile/auth/login", self.base_url))
            .json(&json!({
                "email":"owner@example.test",
                "password":OWNER_PASSWORD,
                "deviceName":"Audit Phone",
                "platform":"ios",
                "appVersion":"1.0.0"
            }))
            .send()
            .await
            .expect("mobile login");
        assert_eq!(response.status(), StatusCode::OK);
        response.json().await.expect("mobile login json")
    }

    async fn audit_query(&self, query: &str) -> Value {
        let response = self
            .http
            .get(format!("{}/v1/admin/audit?{query}", self.base_url))
            .bearer_auth(BOOTSTRAP_TOKEN)
            .send()
            .await
            .expect("audit query");
        assert_eq!(response.status(), StatusCode::OK);
        response.json().await.expect("audit json")
    }

    async fn connect_device(&self) -> Client {
        connect_ws(self.address, Some(DESKTOP_TOKEN)).await
    }

    async fn assert_no_audit_substring(&self, needles: &[&str]) {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT actor || '|' || action || '|' || COALESCE(request_id,'') || '|' ||
                    COALESCE(device_id,'') || '|' || COALESCE(session_id,'') || '|' ||
                    COALESCE(result,'') || '|' || COALESCE(error_code,'') || '|' ||
                    COALESCE(source_ip,'') || '|' || COALESCE(encode(details,'escape'),'')
             FROM audit_entries",
        )
        .fetch_all(self.database.pool())
        .await
        .expect("audit dump");
        for row in rows {
            for needle in needles {
                assert!(
                    !row.contains(needle),
                    "audit row leaked secret canary {needle:?}: {row}"
                );
            }
        }
    }

    async fn no_placeholder_http_audit(&self) {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM audit_entries WHERE action LIKE 'http.%' OR actor = 'http'",
        )
        .fetch_one(self.database.pool())
        .await
        .expect("placeholder audit count");
        assert_eq!(count, 0, "generic http.* audit placeholder still present");
    }
}

async fn seed_user_id(database: &PgDatabase) -> Option<String> {
    sqlx::query_scalar("SELECT id FROM users WHERE email = 'owner@example.test'")
        .fetch_one(database.pool())
        .await
        .expect("owner id")
}

async fn connect_ws(address: SocketAddr, token: Option<&str>) -> Client {
    let url = format!("ws://{address}/v1/connector/ws");
    let mut request = url.into_client_request().expect("request");
    if let Some(token) = token {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}").parse().expect("authorization"),
        );
    }
    let (client, _) = connect_async(request).await.expect("ws connect");
    client
}

async fn next_json(client: &mut Client) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(5), client.next())
        .await
        .expect("frame timeout")
        .expect("stream open")
        .expect("frame ok");
    let Message::Text(text) = message else {
        panic!("expected text frame, got {message:?}");
    };
    serde_json::from_str(text.as_str()).expect("json frame")
}

async fn respond_result(connector: &mut Client, command: &Value, result: Value) {
    let wire = command["requestId"].as_str().expect("wire requestId");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": wire,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send result");
}

async fn respond_error(connector: &mut Client, command: &Value, code: &str, message: &str) {
    let wire = command["requestId"].as_str().expect("wire requestId");
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": wire,
                "error": {"code": code, "message": message, "retryable": true},
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send error");
}

async fn wait_for_audit_count(database: &PgDatabase, action: &str, result: &str, expected: i64) {
    for _ in 0..100 {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM audit_entries WHERE action = $1 AND result = $2",
        )
        .bind(action)
        .bind(result)
        .fetch_one(database.pool())
        .await
        .expect("audit count");
        if count == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("audit {action}/{result} did not reach count {expected}");
}

fn find_entry(page: &Value, predicate: impl Fn(&Value) -> bool) -> Option<&Value> {
    page["entries"]
        .as_array()
        .expect("entries array")
        .iter()
        .find(|entry| predicate(entry))
}

#[tokio::test]
async fn auth_domain_audit_records_login_failures_refresh_logout_and_secrets_excluded() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "readwrite").await else {
        return;
    };
    let owner_id = seed_user_id(&env.database).await.expect("owner id");

    // Admin login failure: unknown/wrong password and disabled account.
    let bad_admin = env
        .http
        .post(format!("{}/v1/admin/auth/login", env.base_url))
        .json(&json!({"email":"owner@example.test","password":"ADMIN_WRONG_CANARY_PW"}))
        .send()
        .await
        .expect("bad admin login");
    assert_eq!(bad_admin.status(), StatusCode::UNAUTHORIZED);
    let disabled_admin = env
        .http
        .post(format!("{}/v1/admin/auth/login", env.base_url))
        .json(&json!({"email":"disabled@example.test","password":DISABLED_PASSWORD}))
        .send()
        .await
        .expect("disabled admin login");
    assert_eq!(disabled_admin.status(), StatusCode::FORBIDDEN);

    // Mobile wrong password, disabled user, then success.
    let bad_mobile = env
        .http
        .post(format!("{}/v1/mobile/auth/login", env.base_url))
        .json(&json!({
            "email":"owner@example.test","password":"MOBILE_WRONG_CANARY_PW",
            "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
        }))
        .send()
        .await
        .expect("bad mobile login");
    assert_eq!(bad_mobile.status(), StatusCode::UNAUTHORIZED);
    let disabled_mobile = env
        .http
        .post(format!("{}/v1/mobile/auth/login", env.base_url))
        .json(&json!({
            "email":"disabled@example.test","password":DISABLED_PASSWORD,
            "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
        }))
        .send()
        .await
        .expect("disabled mobile login");
    assert_eq!(disabled_mobile.status(), StatusCode::FORBIDDEN);

    let admin_token = env.admin_login().await;
    let mobile = env.mobile_login().await;
    let access_token = mobile["accessToken"].as_str().expect("access").to_owned();
    let refresh_token = mobile["refreshToken"].as_str().expect("refresh").to_owned();
    let mobile_device_id = mobile["mobileDeviceID"]
        .as_str()
        .or_else(|| mobile["mobileDeviceId"].as_str())
        .expect("mobile device id")
        .to_owned();

    // Refresh success + invalid refresh failure.
    let refreshed = env
        .http
        .post(format!("{}/v1/mobile/auth/refresh", env.base_url))
        .json(&json!({"refreshToken": refresh_token}))
        .send()
        .await
        .expect("refresh");
    assert_eq!(refreshed.status(), StatusCode::OK);
    let refreshed_body: Value = refreshed.json().await.expect("refresh json");
    let rotated_access = refreshed_body["accessToken"]
        .as_str()
        .expect("rotated access")
        .to_owned();

    let bad_refresh = env
        .http
        .post(format!("{}/v1/mobile/auth/refresh", env.base_url))
        .json(&json!({"refreshToken": "BAD_REFRESH_TOKEN_CANARY"}))
        .send()
        .await
        .expect("bad refresh");
    assert_eq!(bad_refresh.status(), StatusCode::UNAUTHORIZED);

    // Mobile logout (revokes mobile credentials) and admin logout.
    let mobile_logout = env
        .http
        .post(format!("{}/v1/mobile/auth/logout", env.base_url))
        .bearer_auth(&rotated_access)
        .send()
        .await
        .expect("mobile logout");
    assert_eq!(mobile_logout.status(), StatusCode::NO_CONTENT);

    let admin_logout = env
        .http
        .post(format!("{}/v1/admin/auth/logout", env.base_url))
        .bearer_auth(&admin_token)
        .send()
        .await
        .expect("admin logout");
    assert_eq!(admin_logout.status(), StatusCode::NO_CONTENT);

    // Old tokens immediately invalid after logout.
    let old_me = env
        .http
        .get(format!("{}/v1/admin/auth/me", env.base_url))
        .bearer_auth(&admin_token)
        .send()
        .await
        .expect("old admin me");
    assert_eq!(old_me.status(), StatusCode::UNAUTHORIZED);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&[
        "ADMIN_WRONG_CANARY_PW",
        "MOBILE_WRONG_CANARY_PW",
        DISABLED_PASSWORD,
        OWNER_PASSWORD,
        "BAD_REFRESH_TOKEN_CANARY",
        &access_token,
        &refresh_token,
        &admin_token,
        BOOTSTRAP_TOKEN,
    ])
    .await;

    // Filter by action and result.
    let admin_failures = env.audit_query("action=admin.login&result=error").await;
    assert_eq!(admin_failures["total"], 2);
    let unknown = find_entry(&admin_failures, |e| e["errorCode"] == "unauthorized")
        .expect("unauthorized admin login audit");
    assert_eq!(unknown["actor"], "anonymous:owner@example.test");
    assert_eq!(unknown["sourceIp"], "127.0.0.1");
    assert!(unknown.get("details").is_none());
    let disabled = find_entry(&admin_failures, |e| e["errorCode"] == "forbidden")
        .expect("forbidden admin login audit");
    assert_eq!(disabled["actor"], "user:usr_disabled");
    assert!(unknown.get("deviceId").is_none());

    let mobile_failures = env.audit_query("action=mobile.login&result=error").await;
    assert_eq!(mobile_failures["total"], 2);
    assert!(
        find_entry(&mobile_failures, |e| {
            e["actor"] == "anonymous" && e["errorCode"] == "unauthorized"
        })
        .is_some()
    );
    assert!(
        find_entry(&mobile_failures, |e| {
            e["actor"] == "user:usr_disabled" && e["errorCode"] == "forbidden"
        })
        .is_some()
    );

    let refresh_entries = env.audit_query("action=mobile.token.refresh").await;
    assert_eq!(refresh_entries["total"], 2);
    assert!(
        find_entry(&refresh_entries, |e| {
            e["result"] == "success"
                && e["deviceId"] == mobile_device_id
                && e["actor"] == format!("user:{owner_id}")
        })
        .is_some()
    );
    assert!(
        find_entry(&refresh_entries, |e| {
            e["result"] == "error" && e["errorCode"] == "unauthorized" && e["actor"] == "anonymous"
        })
        .is_some()
    );

    // deviceId + action filter combined; deviceId filter alone finds login/refresh/logout.
    let filtered = env
        .audit_query(&format!("action=mobile.logout&deviceId={mobile_device_id}"))
        .await;
    assert_eq!(filtered["total"], 1);
    assert_eq!(filtered["entries"][0]["result"], "success");
    assert_eq!(filtered["entries"][0]["actor"], format!("user:{owner_id}"));
    let by_device = env
        .audit_query(&format!("deviceId={mobile_device_id}"))
        .await;
    assert!(by_device["total"].as_i64().expect("total") >= 3);

    let admin_logouts = env.audit_query("action=admin.logout").await;
    assert_eq!(admin_logouts["total"], 1);
    assert_eq!(
        admin_logouts["entries"][0]["actor"],
        format!("user:{owner_id}")
    );

    // Empty filter strings are ignored (no filter applied).
    let empty_filters = env.audit_query("action=&deviceId=").await;
    assert!(empty_filters["total"].as_i64().expect("total") > 5);

    env.cleanup().await;
}

#[tokio::test]
async fn session_model_queue_cancel_domain_audit_success_failure_and_replay() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "readwrite").await else {
        return;
    };
    let mut connector = env.connect_device().await;
    let mobile = env.mobile_login().await;
    let access = mobile["accessToken"].as_str().expect("access").to_owned();

    // 1. Mobile session create success.
    let create_http = {
        let http = env.http.clone();
        let base = env.base_url.clone();
        let access = access.clone();
        tokio::spawn(async move {
            http.post(format!("{base}/v1/mobile/sessions"))
                .bearer_auth(access)
                .json(&json!({"requestId":"req-create-1","deviceId":"dev_1","workspaceId":"ws_1"}))
                .send()
                .await
                .expect("create response")
        })
    };
    let cmd = next_json(&mut connector).await;
    assert_eq!(cmd["method"], "session.create");
    respond_result(
        &mut connector,
        &cmd,
        json!({"sessionId":"ses_new_1","workspaceId":"ws_1"}),
    )
    .await;
    assert_eq!(
        create_http.await.expect("join").status(),
        StatusCode::CREATED
    );

    // 2. Mobile prompt success with secret text; Connector failure; idempotency conflict.
    let prompt_ok = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/prompt",
        json!({
            "requestId":"req-prompt-ok","deviceId":"dev_1","workspaceId":"ws_1",
            "mode":"queue","text":"CANARY_PROMPT_SECRET_TEXT_42"
        }),
        "session.prompt",
        |cmd, wire| {
            assert!(
                cmd["params"]
                    .to_string()
                    .contains("CANARY_PROMPT_SECRET_TEXT_42")
            );
            json!({"requestId": wire, "status":"accepted"})
        },
        None,
    )
    .await;
    assert_eq!(prompt_ok, StatusCode::OK);

    let prompt_fail = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/prompt",
        json!({
            "requestId":"req-prompt-fail","deviceId":"dev_1","workspaceId":"ws_1",
            "mode":"queue","text":"second text"
        }),
        "session.prompt",
        |_, _| Value::Null,
        Some((
            "session-not-found",
            "SESSION_ERR_MESSAGE_CANARY secret detail",
        )),
    )
    .await;
    assert_ne!(prompt_fail, StatusCode::OK);

    // Idempotency conflict: same requestId with different text -> 409 and audited.
    let conflict_resp = env
        .http
        .post(format!("{}/v1/mobile/sessions/ses_1/prompt", env.base_url))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-prompt-ok","deviceId":"dev_1","workspaceId":"ws_1",
            "mode":"queue","text":"different input"
        }))
        .send()
        .await
        .expect("conflict response");
    assert_eq!(conflict_resp.status(), StatusCode::CONFLICT);

    // 3. Model select success + protocol error failure.
    let model_ok = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/model",
        json!({
            "requestId":"req-model-ok","deviceId":"dev_1","workspaceId":"ws_1",
            "provider":"deepseek","model":"deepseek-chat"
        }),
        "session.model.select",
        |_, wire| {
            json!({
                "requestId": wire,
                "sessionId": "ses_1",
                "selected": {"provider":"deepseek","model":"deepseek-chat"}
            })
        },
        None,
    )
    .await;
    assert_eq!(model_ok, StatusCode::OK);

    let model_fail = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/model",
        json!({
            "requestId":"req-model-fail","deviceId":"dev_1","workspaceId":"ws_1",
            "provider":"deepseek","model":"missing-model"
        }),
        "session.model.select",
        |_, _| Value::Null,
        Some(("model_unavailable", "model missing")),
    )
    .await;
    assert_eq!(model_fail, StatusCode::CONFLICT);

    // 4. Queue remove success + queue steer desktop-not-confirmed failure.
    let queue_ok = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/queue",
        json!({
            "requestId":"req-q-remove","deviceId":"dev_1","workspaceId":"ws_1",
            "itemId":"item_1","action":"remove"
        }),
        "session.queue.update",
        |_, _| json!({"accepted": true}),
        None,
    )
    .await;
    assert_eq!(queue_ok, StatusCode::OK);

    let queue_fail = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/queue",
        json!({
            "requestId":"req-q-steer","deviceId":"dev_1","workspaceId":"ws_1",
            "itemId":"item_1","action":"steer"
        }),
        "session.queue.update",
        |_, _| json!({"accepted": false}),
        None,
    )
    .await;
    assert_eq!(queue_fail, StatusCode::INTERNAL_SERVER_ERROR);

    // 5. Cancel success.
    let cancel_ok = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/cancel",
        json!({
            "requestId":"req-cancel-ok","deviceId":"dev_1","workspaceId":"ws_1"
        }),
        "session.cancel",
        |_, _| json!({"cancelled": true}),
        None,
    )
    .await;
    assert_eq!(cancel_ok, StatusCode::OK);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&[
        "CANARY_PROMPT_SECRET_TEXT_42",
        "SESSION_ERR_MESSAGE_CANARY",
        "different input",
        &access,
    ])
    .await;

    // Field-level assertions on specific requestIds and deviceId filters.
    let create_audit = env
        .audit_query("action=mobile.session.create&deviceId=dev_1")
        .await;
    assert_eq!(create_audit["total"], 1);
    assert_eq!(create_audit["entries"][0]["requestId"], "req-create-1");
    assert_eq!(create_audit["entries"][0]["sessionId"], "ses_new_1");
    assert_eq!(create_audit["entries"][0]["result"], "success");

    let prompt_errors = env
        .audit_query("action=mobile.session.prompt&result=error&deviceId=dev_1")
        .await;
    assert_eq!(prompt_errors["total"], 2);
    assert!(
        find_entry(&prompt_errors, |e| {
            e["requestId"] == "req-prompt-fail" && e["errorCode"] == "session-not-found"
        })
        .is_some()
    );
    assert!(
        find_entry(&prompt_errors, |e| {
            e["requestId"] == "req-prompt-ok" && e["errorCode"] == "idempotency_conflict"
        })
        .is_some()
    );

    for (action, req, result, code) in [
        (
            "mobile.session.model.select",
            "req-model-ok",
            "success",
            None,
        ),
        (
            "mobile.session.model.select",
            "req-model-fail",
            "error",
            Some("model_unavailable"),
        ),
        (
            "mobile.session.queue.remove",
            "req-q-remove",
            "success",
            None,
        ),
        (
            "mobile.session.queue.steer",
            "req-q-steer",
            "error",
            Some("internal_error"),
        ),
        ("mobile.session.cancel", "req-cancel-ok", "success", None),
    ] {
        let page = env
            .audit_query(&format!("action={action}&deviceId=dev_1"))
            .await;
        let entry = find_entry(&page, |e| e["requestId"] == req)
            .unwrap_or_else(|| panic!("missing audit for {action} {req}: {page}"));
        assert_eq!(entry["result"], result, "for {action} {req}");
        assert_eq!(entry["errorCode"].as_str(), code, "for {action} {req}");
        assert_eq!(entry["sessionId"], "ses_1");
        assert!(entry.get("details").is_none());
    }

    connector.close(None).await.ok();
    env.cleanup().await;
}

#[allow(clippy::too_many_arguments)]
async fn post_and_respond(
    env: &AuditEnv,
    connector: &mut Client,
    access: &str,
    path: &str,
    body: Value,
    expected_method: &str,
    build_result: impl FnOnce(&Value, &str) -> Value,
    error: Option<(&str, &str)>,
) -> StatusCode {
    let url = format!("{}{path}", env.base_url);
    let http = env.http.clone();
    let access = access.to_owned();
    let task = tokio::spawn(async move {
        http.post(url)
            .bearer_auth(access)
            .json(&body)
            .send()
            .await
            .expect("http response")
    });
    let cmd = next_json(connector).await;
    assert_eq!(cmd["method"], expected_method, "connector command");
    if let Some((code, message)) = error {
        respond_error(connector, &cmd, code, message).await;
    } else {
        let wire = cmd["requestId"].as_str().expect("wire").to_owned();
        let result = build_result(&cmd, &wire);
        respond_result(connector, &cmd, result).await;
    }
    task.await.expect("join").status()
}

#[tokio::test]
async fn revocation_grants_update_and_denied_operations_leave_audit_traces() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "readwrite").await else {
        return;
    };
    let mut connector = env.connect_device().await;
    let admin_token = env.admin_login().await;
    let mobile = env.mobile_login().await;
    let access = mobile["accessToken"].as_str().expect("access").to_owned();
    let mobile_device_id = mobile["mobileDeviceId"]
        .as_str()
        .expect("mobile device id")
        .to_owned();

    // Before narrowing, owner prompt is authorized and reaches Connector WS.
    let before_narrow = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/sessions/ses_1/prompt",
        json!({
            "requestId":"req-before-narrow","deviceId":"dev_1","workspaceId":"ws_1",
            "mode":"queue","text":"pre-narrow prompt"
        }),
        "session.prompt",
        |_, wire| json!({"requestId": wire, "status":"accepted"}),
        None,
    )
    .await;
    assert_eq!(before_narrow, StatusCode::OK);

    // Narrow desktop grants via Connector pair.updateGrants to read-only.
    connector
        .send(Message::Text(
            json!({
                "v":1,"type":"request","requestId":"req-grants-narrow",
                "method":"pair.updateGrants",
                "params": {
                    "workspaces":[{"id":"ws_1","name":"Workspace","path":"/workspace/canary-grants-path"}],
                    "scopes":["read"]
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send pair.updateGrants");
    let narrowed = next_json(&mut connector).await;
    assert_eq!(narrowed["type"], "result");

    // Invalid pair.updateGrants failure (empty scopes).
    connector
        .send(Message::Text(
            json!({
                "v":1,"type":"request","requestId":"req-grants-bad",
                "method":"pair.updateGrants",
                "params": {"workspaces":[{"id":"ws_1","name":"Workspace","path":"/w"}], "scopes":[]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send bad pair.updateGrants");
    let invalid = next_json(&mut connector).await;
    assert_eq!(invalid["type"], "error");

    // Operations after prompt/cancel revocation fail with forbidden and are audited.
    let denied_prompt = env
        .http
        .post(format!("{}/v1/mobile/sessions/ses_1/prompt", env.base_url))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-after-revoke-prompt","deviceId":"dev_1","workspaceId":"ws_1",
            "mode":"queue","text":"should not reach connector"
        }))
        .send()
        .await
        .expect("denied prompt");
    assert_eq!(denied_prompt.status(), StatusCode::FORBIDDEN);

    let denied_cancel = env
        .http
        .post(format!("{}/v1/mobile/sessions/ses_1/cancel", env.base_url))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-after-revoke-cancel","deviceId":"dev_1","workspaceId":"ws_1"
        }))
        .send()
        .await
        .expect("denied cancel");
    assert_eq!(denied_cancel.status(), StatusCode::FORBIDDEN);

    // Revocation of the mobile device itself is audited and filterable by deviceId.
    let revoke_mobile = env
        .http
        .post(format!(
            "{}/v1/admin/mobile-devices/{mobile_device_id}/revoke",
            env.base_url
        ))
        .bearer_auth(&admin_token)
        .send()
        .await
        .expect("admin revoke mobile");
    assert_eq!(revoke_mobile.status(), StatusCode::OK);

    // Revocation of desktop device is audited.
    let revoke_desktop = env
        .http
        .post(format!("{}/v1/admin/devices/dev_1/revoke", env.base_url))
        .bearer_auth(&admin_token)
        .send()
        .await
        .expect("admin revoke desktop");
    assert_eq!(revoke_desktop.status(), StatusCode::OK);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&["canary-grants-path"]).await;

    let grants_audits = env.audit_query("action=pair.grants.update").await;
    assert_eq!(grants_audits["total"], 2);
    assert_eq!(
        grants_audits["entries"].as_array().expect("entries").len(),
        2
    );
    let success_grant = find_entry(&grants_audits, |e| e["result"] == "success")
        .expect("success pair.grants.update");
    assert_eq!(success_grant["actor"], "connector");
    assert_eq!(success_grant["deviceId"], "dev_1");
    assert!(success_grant.get("errorCode").is_none());
    assert!(success_grant.get("details").is_none());
    let error_grant =
        find_entry(&grants_audits, |e| e["result"] == "error").expect("error pair.grants.update");
    assert_eq!(error_grant["errorCode"], "invalid_request");
    assert_eq!(error_grant["deviceId"], "dev_1");

    let prompt_errors = env
        .audit_query("action=mobile.session.prompt&result=error&deviceId=dev_1")
        .await;
    assert_eq!(prompt_errors["total"], 1);
    assert_eq!(prompt_errors["entries"][0]["errorCode"], "forbidden");
    assert_eq!(
        prompt_errors["entries"][0]["requestId"],
        "req-after-revoke-prompt"
    );

    let cancel_errors = env
        .audit_query("action=mobile.session.cancel&result=error&deviceId=dev_1")
        .await;
    assert_eq!(cancel_errors["total"], 1);
    assert_eq!(cancel_errors["entries"][0]["errorCode"], "forbidden");

    let mobile_revoke_audit = env
        .audit_query(&format!(
            "action=admin.mobile_device.revoke&deviceId={mobile_device_id}"
        ))
        .await;
    assert_eq!(mobile_revoke_audit["total"], 1);
    assert_eq!(mobile_revoke_audit["entries"][0]["actor"], "user:usr_owner");

    let device_revoke_audit = env
        .audit_query("action=admin.device.revoke&result=success")
        .await;
    assert_eq!(device_revoke_audit["total"], 1);

    connector.close(None).await.ok();
    env.cleanup().await;
}

#[tokio::test]
async fn pairing_and_bootstrap_session_domain_audit_cover_success_and_failures() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "read").await else {
        return;
    };

    // Bootstrap pairing code HTTP audit.
    let code_resp = env
        .http
        .post(format!("{}/v1/pairing/desktop-codes", env.base_url))
        .bearer_auth(BOOTSTRAP_TOKEN)
        .send()
        .await
        .expect("create pairing code");
    assert_eq!(code_resp.status(), StatusCode::CREATED);
    let code_body: Value = code_resp.json().await.expect("pairing code json");
    let code = code_body["code"].as_str().expect("code").to_owned();

    // WS A: pair.start ok, pair.authorize wrong token -> error audit.
    let mut ws_a = connect_ws(env.address, None).await;
    ws_a.send(Message::Text(
        json!({
            "v":1,"type":"pair.start","requestId":"req-pair-start-1",
            "pairingCode": code, "deviceName":"Pair Desk","connectorVersion":"0.4.0"
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("pair.start");
    let challenge = next_json(&mut ws_a).await;
    assert_eq!(challenge["type"], "pair.challenge");
    let paired_device_id = challenge["deviceId"].as_str().expect("deviceId").to_owned();
    ws_a.send(Message::Text(
        json!({
            "v":1,"type":"pair.authorize","requestId":"req-pair-auth-bad",
            "pairingToken":"WRONG_PAIRING_TOKEN_CANARY",
            "workspaces":[{"id":"ws_a","name":"A","path":"/a"}],
            "scopes":["read"]
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("pair.authorize bad");
    let bad_auth_err = next_json(&mut ws_a).await;
    assert_eq!(bad_auth_err["type"], "error");
    ws_a.close(None).await.ok();

    // WS B: reuse consumed pairing code -> pair.start error audit.
    let mut ws_b = connect_ws(env.address, None).await;
    ws_b.send(Message::Text(
        json!({
            "v":1,"type":"pair.start","requestId":"req-pair-start-reuse",
            "pairingCode": code, "deviceName":"Pair Desk","connectorVersion":"0.4.0"
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("pair.start reuse");
    let reuse_err = next_json(&mut ws_b).await;
    assert_eq!(reuse_err["type"], "error");
    ws_b.close(None).await.ok();

    // WS C: fresh code -> full pair.start -> pair.authorize -> pair.complete success.
    let code2_resp = env
        .http
        .post(format!("{}/v1/pairing/desktop-codes", env.base_url))
        .bearer_auth(BOOTSTRAP_TOKEN)
        .send()
        .await
        .expect("create code2");
    let code2_body: Value = code2_resp.json().await.expect("code2 json");
    let code2 = code2_body["code"].as_str().expect("code2").to_owned();
    let mut ws_c = connect_ws(env.address, None).await;
    ws_c.send(Message::Text(
        json!({
            "v":1,"type":"pair.start","requestId":"req-pair-start-2",
            "pairingCode": code2, "deviceName":"Pair Desk 2","connectorVersion":"0.4.0"
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("pair.start 2");
    let challenge2 = next_json(&mut ws_c).await;
    assert_eq!(challenge2["type"], "pair.challenge");
    let pairing_token = challenge2["pairingToken"]
        .as_str()
        .expect("pairing token")
        .to_owned();
    ws_c.send(Message::Text(
        json!({
            "v":1,"type":"pair.authorize","requestId":"req-pair-auth-ok",
            "pairingToken": pairing_token,
            "workspaces":[{"id":"ws_ok","name":"OK","path":"/ok"}],
            "scopes":["read","prompt"]
        })
        .to_string()
        .into(),
    ))
    .await
    .expect("pair.authorize ok");
    let complete = next_json(&mut ws_c).await;
    assert_eq!(complete["type"], "pair.complete", "{complete}");
    let complete_device_id = complete["deviceId"].as_str().expect("deviceId").to_owned();
    let device_token = complete["deviceToken"]
        .as_str()
        .expect("device token")
        .to_owned();

    // Bootstrap REST /v1/sessions* domain audit on dev_1.
    let mut dev_ws = env.connect_device().await;

    let bs_create = post_bootstrap_and_respond(
        &env,
        &mut dev_ws,
        "POST",
        "/v1/sessions",
        Some(json!({
            "requestId":"req-bs-create","deviceId":"dev_1","workspaceId":"ws_1"
        })),
        "session.create",
        Some(json!({"sessionId":"ses_bs_1","workspaceId":"ws_1"})),
    )
    .await;
    assert_eq!(bs_create, StatusCode::OK);

    let bs_prompt = post_bootstrap_and_respond(
        &env,
        &mut dev_ws,
        "POST",
        "/v1/sessions/ses_bs_1/prompt",
        Some(json!({
            "requestId":"req-bs-prompt","deviceId":"dev_1",
            "mode":"queue","content":[{"type":"text","text":"bootstrap prompt canary text"}]
        })),
        "session.prompt",
        None, // respond with error
    )
    .await;
    assert_ne!(bs_prompt, StatusCode::OK);

    let bs_cancel = post_bootstrap_and_respond(
        &env,
        &mut dev_ws,
        "POST",
        "/v1/sessions/ses_bs_1/cancel",
        Some(json!({
            "requestId":"req-bs-cancel","deviceId":"dev_1"
        })),
        "session.cancel",
        Some(json!({"cancelled": true})),
    )
    .await;
    assert_eq!(bs_cancel, StatusCode::OK);

    let bs_page = post_bootstrap_and_respond(
        &env,
        &mut dev_ws,
        "GET",
        "/v1/sessions/ses_bs_1/page?deviceId=dev_1",
        None,
        "session.page",
        Some(json!({"messages":[],"hasMore":false})),
    )
    .await;
    assert_eq!(bs_page, StatusCode::OK);

    let bs_list = post_bootstrap_and_respond(
        &env,
        &mut dev_ws,
        "GET",
        "/v1/sessions?deviceId=dev_1",
        None,
        "session.list",
        Some(json!({"sessions":[],"hasMore":false})),
    )
    .await;
    assert_eq!(bs_list, StatusCode::OK);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&[
        &code,
        &code2,
        "WRONG_PAIRING_TOKEN_CANARY",
        &pairing_token,
        &device_token,
        "bootstrap prompt canary text",
        "BOOTSTRAP_ERR_DETAIL_CANARY",
    ])
    .await;

    let start_audits = env.audit_query("action=pair.start").await;
    assert_eq!(start_audits["total"], 3);
    assert!(
        find_entry(&start_audits, |e| {
            e["requestId"] == "req-pair-start-1"
                && e["result"] == "waiting_desktop_authorization"
                && e["deviceId"] == paired_device_id
                && e["actor"] == "connector"
        })
        .is_some()
    );
    assert!(
        find_entry(&start_audits, |e| {
            e["requestId"] == "req-pair-start-reuse"
                && e["result"] == "error"
                && e["errorCode"] == "pairing_code_used"
        })
        .is_some()
    );

    let auth_audits = env.audit_query("action=pair.authorize").await;
    assert_eq!(auth_audits["total"], 2);
    assert!(
        find_entry(&auth_audits, |e| {
            e["requestId"] == "req-pair-auth-ok"
                && e["result"] == "success"
                && e["deviceId"] == complete_device_id
        })
        .is_some()
    );
    assert!(
        find_entry(&auth_audits, |e| {
            e["requestId"] == "req-pair-auth-bad"
                && e["result"] == "error"
                && e["errorCode"] == "pairing_challenge_invalid"
        })
        .is_some()
    );

    let code_audits = env.audit_query("action=pairing_code.create").await;
    assert_eq!(code_audits["total"], 2);
    assert_eq!(code_audits["entries"][0]["actor"], "bootstrap");

    for (action, result, session_id) in [
        ("session.create", "success", None),
        ("session.prompt", "error", Some("ses_bs_1")),
        ("session.cancel", "success", Some("ses_bs_1")),
        ("session.page", "success", Some("ses_bs_1")),
    ] {
        let page = env
            .audit_query(&format!("action={action}&deviceId=dev_1"))
            .await;
        assert_eq!(page["total"], 1, "expected 1 audit for {action}: {page}");
        let entry = &page["entries"][0];
        assert_eq!(entry["actor"], "bootstrap");
        assert_eq!(entry["result"], result, "for {action}");
        if let Some(sid) = session_id {
            assert_eq!(entry["sessionId"], sid);
        } else {
            assert!(entry.get("sessionId").is_none());
        }
        if result == "error" {
            assert_eq!(entry["errorCode"], "invalid_request");
        }
    }

    let list_audits = env.audit_query("action=session.list&deviceId=dev_1").await;
    assert_eq!(list_audits["total"], 1);
    assert_eq!(list_audits["entries"][0]["actor"], "bootstrap");

    ws_c.close(None).await.ok();
    dev_ws.close(None).await.ok();
    env.cleanup().await;
}

async fn post_bootstrap_and_respond(
    env: &AuditEnv,
    connector: &mut Client,
    method: &str,
    path: &str,
    body: Option<Value>,
    expected_method: &str,
    result: Option<Value>,
) -> StatusCode {
    let url = format!("{}{path}", env.base_url);
    let http = env.http.clone();
    let method_clone = method.to_owned();
    let task = tokio::spawn(async move {
        let mut req = match method_clone.as_str() {
            "GET" => http.get(url),
            _ => http.post(url),
        };
        req = req.bearer_auth(BOOTSTRAP_TOKEN);
        if let Some(body) = body {
            req = req.json(&body);
        }
        req.send().await.expect("bootstrap http")
    });
    let cmd = next_json(connector).await;
    assert_eq!(cmd["method"], expected_method, "bootstrap command");
    match result {
        Some(value) => respond_result(connector, &cmd, value).await,
        None => {
            respond_error(
                connector,
                &cmd,
                "invalid_request",
                "BOOTSTRAP_ERR_DETAIL_CANARY",
            )
            .await;
        }
    }
    task.await.expect("join").status()
}

fn approval_event(event_id: &str, interaction_id: &str) -> dsh_connect_protocol::EventFrame {
    let now = time::OffsetDateTime::now_utc();
    let expires_at = now + time::Duration::minutes(10);
    let rfc = time::format_description::well_known::Rfc3339;
    dsh_connect_protocol::EventFrame {
        v: 1,
        kind_envelope: "event".to_owned(),
        event_id: event_id.to_owned(),
        device_id: "dev_1".to_owned(),
        session_id: "ses_1".to_owned(),
        workspace_id: None,
        seq: None,
        kind: "interaction.request".to_owned(),
        occurred_at: now.format(&rfc).expect("time"),
        data: serde_json::value::RawValue::from_string(
            json!({
                "interactionId": interaction_id,
                "kind": "approval",
                "deviceId": "dev_1",
                "sessionId": "ses_1",
                "workspaceId": "ws_1",
                "title": "TITLE_CONTENT_CANARY_771",
                "reason": "REASON_CONTENT_CANARY_772",
                "createdAt": now.format(&rfc).expect("time"),
                "expiresAt": expires_at.format(&rfc).expect("time"),
            })
            .to_string(),
        )
        .expect("raw data"),
    }
}

#[tokio::test]
async fn interaction_decision_domain_audit_records_success_and_failure_without_content() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "read").await else {
        return;
    };
    let mut connector = env.connect_device().await;
    let mobile = env.mobile_login().await;
    let access = mobile["accessToken"].as_str().expect("access").to_owned();

    env.interactions
        .ingest(&approval_event("evt_int_ok", "int_dec_ok"));
    let ok_status = post_and_respond_decision(
        &env,
        &mut connector,
        &access,
        "int_dec_ok",
        json!({"requestId":"req-dec-ok","decision":"allow-once","answers":[]}),
        None,
    )
    .await;
    assert_eq!(ok_status, StatusCode::OK);

    env.interactions
        .ingest(&approval_event("evt_int_err", "int_dec_err"));
    let err_status = post_and_respond_decision(
        &env,
        &mut connector,
        &access,
        "int_dec_err",
        json!({"requestId":"req-dec-fail","decision":"reject","answers":[]}),
        Some(("interaction_expired", "DECISION_ERR_DETAIL_CANARY")),
    )
    .await;
    assert_ne!(err_status, StatusCode::OK);

    // Local decision validation failure after reservation is audited and never reaches WS.
    env.interactions
        .ingest(&approval_event("evt_int_bad", "int_dec_bad"));
    let invalid_status = env
        .http
        .post(format!(
            "{}/v1/mobile/interactions/int_dec_bad/decision",
            env.base_url
        ))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-dec-invalid","decision":"DECISION_SECRET_CANARY_BAD","answers":[]
        }))
        .send()
        .await
        .expect("invalid decision")
        .status();
    assert_ne!(invalid_status, StatusCode::OK);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&[
        "TITLE_CONTENT_CANARY_771",
        "REASON_CONTENT_CANARY_772",
        "DECISION_SECRET_CANARY_BAD",
        "DECISION_ERR_DETAIL_CANARY",
        &access,
    ])
    .await;

    let decisions = env
        .audit_query("action=mobile.interaction.decide&deviceId=dev_1")
        .await;
    assert_eq!(decisions["total"], 3, "{decisions}");
    assert!(
        find_entry(&decisions, |e| {
            e["requestId"] == "req-dec-ok"
                && e["result"] == "success"
                && e["sessionId"] == "ses_1"
                && e["actor"] == "user:usr_owner"
                && e.get("details").is_none()
                && e.get("errorCode").is_none()
        })
        .is_some()
    );
    assert!(
        find_entry(&decisions, |e| {
            e["requestId"] == "req-dec-fail"
                && e["result"] == "error"
                && e["errorCode"] == "interaction_expired"
        })
        .is_some()
    );
    assert!(
        find_entry(&decisions, |e| {
            e["requestId"] == "req-dec-invalid"
                && e["result"] == "error"
                && e["errorCode"] == "interaction_invalid"
                && e["sessionId"] == "ses_1"
        })
        .is_some()
    );

    connector.close(None).await.ok();
    env.cleanup().await;
}

async fn post_and_respond_decision(
    env: &AuditEnv,
    connector: &mut Client,
    access: &str,
    interaction_id: &str,
    body: Value,
    error: Option<(&str, &str)>,
) -> StatusCode {
    let url = format!(
        "{}/v1/mobile/interactions/{interaction_id}/decision",
        env.base_url
    );
    let http = env.http.clone();
    let access = access.to_owned();
    let task = tokio::spawn(async move {
        http.post(url)
            .bearer_auth(access)
            .json(&body)
            .send()
            .await
            .expect("decision http")
    });
    let cmd = next_json(connector).await;
    assert_eq!(cmd["method"], "interaction.respond");
    match error {
        Some((code, message)) => respond_error(connector, &cmd, code, message).await,
        None => respond_result(connector, &cmd, json!({"ok": true})).await,
    }
    task.await.expect("join").status()
}

#[tokio::test]
async fn attachment_and_speech_domain_audit_cover_lifecycle_and_exclude_secrets() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "readwrite").await else {
        return;
    };
    let mut connector = env.connect_device().await;
    let mobile = env.mobile_login().await;
    let access = mobile["accessToken"].as_str().expect("access").to_owned();
    let owner_id = seed_user_id(&env.database).await.expect("owner id");

    // 1. Attachment upload success + failure.
    let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR_secret_bytes";
    let upload_ok = env
        .http
        .post(format!(
            "{}/v1/mobile/sessions/ses_1/attachments?deviceId=dev_1&workspaceId=ws_1",
            env.base_url
        ))
        .bearer_auth(&access)
        .header("X-DSH-Attachment-Name", "SECRET_FILENAME_CANARY.png")
        .body(png.as_slice())
        .send()
        .await
        .expect("upload ok");
    assert_eq!(upload_ok.status(), StatusCode::CREATED);

    let upload_empty = env
        .http
        .post(format!(
            "{}/v1/mobile/sessions/ses_1/attachments?deviceId=dev_1&workspaceId=ws_1",
            env.base_url
        ))
        .bearer_auth(&access)
        .header("Content-Length", "0")
        .body(Vec::new())
        .send()
        .await
        .expect("upload empty");
    assert_eq!(upload_empty.status(), StatusCode::BAD_REQUEST);

    // 2. attachment.fetch started + ready via real Connector HTTP upload.
    sqlx::query(
        "INSERT INTO session_attachments
         (id,device_id,mobile_device_id,session_id,workspace_id,source,source_seq,source_index,
          kind,display_name,mime,bytes,state,created_at,updated_at,expires_at)
         VALUES ('att_fetch_ok_1','dev_1',NULL,'ses_1','ws_1','message',1,0,
                 'file','blob.bin','application/octet-stream',12,'known',now(),now(),now() + interval '1 day')",
    )
    .execute(env.database.pool())
    .await
    .expect("seed attachment row");

    let pending = env
        .http
        .get(format!(
            "{}/v1/mobile/attachments/att_fetch_ok_1",
            env.base_url
        ))
        .bearer_auth(&access)
        .send()
        .await
        .expect("download pending");
    assert_eq!(pending.status(), StatusCode::ACCEPTED);
    let fetch_cmd = next_json(&mut connector).await;
    assert_eq!(fetch_cmd["method"], "session.attachment.fetch");
    let fetch_wire_id = fetch_cmd["requestId"]
        .as_str()
        .expect("fetch wire id")
        .to_owned();

    let blob_bytes = b"READY-BLOB-BYTES-12!";
    let blob_sha = hex::encode(Sha256::digest(blob_bytes));
    let upload_back = env
        .http
        .post(format!(
            "{}/v1/connector/attachments/att_fetch_ok_1",
            env.base_url
        ))
        .bearer_auth(DESKTOP_TOKEN)
        .header("X-DSH-Attachment-Session", "ses_1")
        .header("X-DSH-Attachment-Bytes", blob_bytes.len().to_string())
        .header("X-DSH-Attachment-Sha256", &blob_sha)
        .body(blob_bytes.as_slice())
        .send()
        .await
        .expect("connector upload");
    assert_eq!(upload_back.status(), StatusCode::OK);
    respond_result(&mut connector, &fetch_cmd, json!({"ok": true})).await;

    // 3. attachment.fetch failed via Connector command error.
    sqlx::query(
        "INSERT INTO session_attachments
         (id,device_id,mobile_device_id,session_id,workspace_id,source,source_seq,source_index,
          kind,display_name,mime,bytes,state,created_at,updated_at,expires_at)
         VALUES ('att_fetch_fail_1','dev_1',NULL,'ses_1','ws_1','message',2,0,
                 'file','blob2.bin','application/octet-stream',12,'known',now(),now(),now() + interval '1 day')",
    )
    .execute(env.database.pool())
    .await
    .expect("seed failed attachment row");
    let pending_fail = env
        .http
        .get(format!(
            "{}/v1/mobile/attachments/att_fetch_fail_1",
            env.base_url
        ))
        .bearer_auth(&access)
        .send()
        .await
        .expect("download pending fail");
    assert_eq!(pending_fail.status(), StatusCode::ACCEPTED);
    let fail_cmd = next_json(&mut connector).await;
    let fail_wire_id = fail_cmd["requestId"]
        .as_str()
        .expect("fail wire id")
        .to_owned();
    respond_error(
        &mut connector,
        &fail_cmd,
        "attachment_expired",
        "FETCH_ERR_DETAIL_CANARY",
    )
    .await;
    wait_for_audit_count(&env.database, "attachment.fetch", "failed", 1).await;

    // 4. Speech ASR start -> chunk -> finish (secret transcript) and TTS start failure.
    let asr_start_status = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/speech/asr/start",
        json!({
            "deviceId":"dev_1","workspaceId":"ws_1","requestId":"req-asr-start-1","language":"zh-CN"
        }),
        "speech.asr.start",
        |_, _| {
            json!({
                "uploadId":"upl_audit_1","maxChunkBytes":16384,
                "maxPcmBytes":960000,"maxDurationSeconds":60
            })
        },
        None,
    )
    .await;
    assert_eq!(asr_start_status, StatusCode::OK);

    let pcm_bytes = b"0123456789abcdefCANARY";
    let audio_b64 = BASE64.encode(pcm_bytes);
    let chunk_status = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/speech/asr/chunk",
        json!({
            "deviceId":"dev_1","workspaceId":"ws_1","uploadId":"upl_audit_1",
            "seq":0,"audioBase64": audio_b64
        }),
        "speech.asr.chunk",
        |_, _| json!({"accepted":true,"nextSeq":1,"bufferedBytes":pcm_bytes.len()}),
        None,
    )
    .await;
    assert_eq!(chunk_status, StatusCode::OK);

    let asr_finish_status = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/speech/asr/finish",
        json!({
            "deviceId":"dev_1","workspaceId":"ws_1","uploadId":"upl_audit_1",
            "requestId":"req-asr-finish-1"
        }),
        "speech.asr.finish",
        |_, _| {
            json!({
                "uploadId":"upl_audit_1",
                "text":"TRANSCRIPT_SECRET_CANARY_998877",
                "audioSeconds":1.5,
                "inferenceSeconds":0.2
            })
        },
        None,
    )
    .await;
    assert_eq!(asr_finish_status, StatusCode::OK);

    let tts_fail_status = post_and_respond(
        &env,
        &mut connector,
        &access,
        "/v1/mobile/speech/tts/start",
        json!({
            "deviceId":"dev_1","workspaceId":"ws_1","sessionId":"ses_1",
            "messageId":"msg_1","requestId":"req-tts-fail-1"
        }),
        "speech.tts.start",
        |_, _| Value::Null,
        Some(("tts_engine_failed", "TTS_PCM_OR_ERR_CANARY")),
    )
    .await;
    assert_ne!(tts_fail_status, StatusCode::OK);

    env.no_placeholder_http_audit().await;
    env.assert_no_audit_substring(&[
        "SECRET_FILENAME_CANARY",
        "FETCH_ERR_DETAIL_CANARY",
        &audio_b64,
        "0123456789abcdefCANARY",
        "TRANSCRIPT_SECRET_CANARY_998877",
        "TTS_PCM_OR_ERR_CANARY",
        &access,
    ])
    .await;

    let upload_audits = env
        .audit_query("action=attachment.upload&deviceId=dev_1")
        .await;
    assert_eq!(upload_audits["total"], 2);
    assert!(
        find_entry(&upload_audits, |e| {
            e["result"] == "success"
                && e["actor"] == "mobile"
                && e["sessionId"] == "ses_1"
                && e.get("details").is_none()
        })
        .is_some()
    );
    assert!(
        find_entry(&upload_audits, |e| {
            e["result"] == "error" && e["errorCode"] == "invalid_request"
        })
        .is_some()
    );

    let fetch_audits = env
        .audit_query("action=attachment.fetch&deviceId=dev_1")
        .await;
    assert_eq!(fetch_audits["total"], 3, "{fetch_audits}");
    assert!(
        find_entry(&fetch_audits, |e| {
            e["result"] == "started"
                && e["requestId"] == fetch_wire_id
                && e["actor"] == format!("mobile:{owner_id}")
        })
        .is_some()
    );
    assert!(
        find_entry(&fetch_audits, |e| {
            e["result"] == "failed"
                && e["requestId"] == fail_wire_id
                && e["errorCode"] == "attachment_expired"
                && e["sessionId"] == "ses_1"
        })
        .is_some()
    );

    let ready_audits = env
        .audit_query("action=attachment.ready&deviceId=dev_1")
        .await;
    assert_eq!(ready_audits["total"], 1);
    assert_eq!(ready_audits["entries"][0]["actor"], "connector:dev_1");
    assert_eq!(ready_audits["entries"][0]["result"], "success");

    let asr_start_audits = env
        .audit_query("action=mobile.speech.asr.start&deviceId=dev_1")
        .await;
    assert_eq!(asr_start_audits["total"], 1);
    assert_eq!(
        asr_start_audits["entries"][0]["requestId"],
        "req-asr-start-1"
    );
    assert_eq!(asr_start_audits["entries"][0]["result"], "success");
    assert!(asr_start_audits["entries"][0].get("sessionId").is_none());
    assert!(asr_start_audits["entries"][0].get("details").is_none());

    let asr_finish_audits = env.audit_query("action=mobile.speech.asr.finish").await;
    assert_eq!(asr_finish_audits["total"], 1);
    assert_eq!(
        asr_finish_audits["entries"][0]["requestId"],
        "req-asr-finish-1"
    );
    assert_eq!(asr_finish_audits["entries"][0]["result"], "success");

    let tts_audits = env
        .audit_query("action=mobile.speech.tts.start&result=error")
        .await;
    assert_eq!(tts_audits["total"], 1);
    assert_eq!(tts_audits["entries"][0]["errorCode"], "tts_engine_failed");
    assert_eq!(tts_audits["entries"][0]["sessionId"], "ses_1");
    assert_eq!(tts_audits["entries"][0]["deviceId"], "dev_1");

    // High-frequency chunk events must not create audit rows.
    let chunk_audits = env.audit_query("action=mobile.speech.asr.chunk").await;
    assert_eq!(chunk_audits["total"], 0);

    connector.close(None).await.ok();
    env.cleanup().await;
}

#[tokio::test]
async fn source_ip_trusted_proxy_and_direct_default_share_limiter_and_audit_resolution() {
    // 1. Default direct mode ignores XFF for both limiter and audit.
    let Some(direct) = AuditEnv::start(SourceIpResolver::default(), "read").await else {
        return;
    };
    for index in 0..5 {
        let response = direct
            .http
            .post(format!("{}/v1/mobile/auth/login", direct.base_url))
            .header("X-Forwarded-For", format!("203.0.113.{}", index + 1))
            .json(&json!({
                "email":"owner@example.test","password":"wrong-pw",
                "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
            }))
            .send()
            .await
            .expect("login attempt");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let sixth = direct
        .http
        .post(format!("{}/v1/mobile/auth/login", direct.base_url))
        .header("X-Forwarded-For", "198.51.100.250")
        .json(&json!({
            "email":"owner@example.test","password":"wrong-pw",
            "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
        }))
        .send()
        .await
        .expect("sixth login");
    assert_eq!(sixth.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        sixth.json::<Value>().await.expect("json")["error"]["code"],
        "rate_limited"
    );
    let direct_audits = direct.audit_query("action=mobile.login").await;
    assert_eq!(direct_audits["total"], 6);
    for entry in direct_audits["entries"].as_array().expect("entries") {
        assert_eq!(
            entry["sourceIp"], "127.0.0.1",
            "XFF spoofed direct audit: {entry}"
        );
    }
    assert_eq!(direct_audits["entries"][0]["errorCode"], "rate_limited");
    direct.cleanup().await;

    // 2. Trusted proxy mode: XFF drives both limiter and audit consistently.
    let resolver = SourceIpResolver::new(vec![
        IpCidr::from_str("127.0.0.1/32").expect("cidr"),
        IpCidr::from_str("10.0.0.0/8").expect("cidr"),
    ]);
    let Some(proxied) = AuditEnv::start(resolver, "read").await else {
        return;
    };
    let attempt = |xff: &str, email: &str| {
        let http = proxied.http.clone();
        let url = format!("{}/v1/mobile/auth/login", proxied.base_url);
        let xff = xff.to_owned();
        let email = email.to_owned();
        async move {
            http.post(url)
                .header("X-Forwarded-For", xff)
                .json(&json!({
                    "email": email, "password":"wrong-pw",
                    "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
                }))
                .send()
                .await
                .expect("proxied login")
                .status()
        }
    };
    for _ in 0..5 {
        assert_eq!(
            attempt("203.0.113.11", "owner@example.test").await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        attempt("203.0.113.11", "owner@example.test").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        attempt("203.0.113.12", "owner@example.test").await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        attempt("1.1.1.1, 203.0.113.11", "owner@example.test").await,
        StatusCode::TOO_MANY_REQUESTS
    );

    let admin_ok = proxied
        .http
        .post(format!("{}/v1/admin/auth/login", proxied.base_url))
        .header("X-Forwarded-For", "6.6.6.6, 198.51.100.77, 10.1.1.2")
        .json(&json!({"email":"owner@example.test","password":OWNER_PASSWORD}))
        .send()
        .await
        .expect("proxied admin login");
    assert_eq!(admin_ok.status(), StatusCode::OK);
    let session_ip: String =
        sqlx::query_scalar("SELECT source_ip FROM admin_sessions ORDER BY created_at DESC LIMIT 1")
            .fetch_one(proxied.database.pool())
            .await
            .expect("admin session source_ip");
    assert_eq!(session_ip, "198.51.100.77");

    let malformed_admin = proxied
        .http
        .post(format!("{}/v1/admin/auth/login", proxied.base_url))
        .header("X-Forwarded-For", "garbage-xff-canary")
        .json(&json!({"email":"owner@example.test","password":"wrong-pw"}))
        .send()
        .await
        .expect("malformed xff admin login");
    assert_eq!(malformed_admin.status(), StatusCode::UNAUTHORIZED);

    // Untrusted socket peer via oneshot cannot spoof XFF even with proxies configured.
    for _ in 0..5 {
        let mut request = Request::builder()
            .method("POST")
            .uri("/v1/mobile/auth/login")
            .header("content-type", "application/json")
            .header("x-forwarded-for", "10.99.99.99")
            .body(Body::from(
                json!({
                    "email":"member@example.test","password":"wrong-untrusted-peer",
                    "deviceName":"Phone","platform":"ios","appVersion":"1.0.0"
                })
                .to_string(),
            ))
            .expect("request");
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([198, 51, 100, 200], 4321))));
        let response = proxied
            .router
            .clone()
            .oneshot(request)
            .await
            .expect("oneshot response");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    let mobile_errors = proxied
        .audit_query("action=mobile.login&result=error")
        .await;
    assert_eq!(mobile_errors["total"], 13, "{mobile_errors}");

    let error_rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT error_code, source_ip FROM audit_entries WHERE action = 'mobile.login' AND result = 'error'",
    )
    .fetch_all(proxied.database.pool())
    .await
    .expect("login error rows");
    let rate_limited_for_11 = error_rows
        .iter()
        .filter(|(code, ip)| code == "rate_limited" && ip.as_deref() == Some("203.0.113.11"))
        .count();
    assert_eq!(rate_limited_for_11, 2, "{error_rows:?}");
    let unauthorized_for_11 = error_rows
        .iter()
        .filter(|(code, ip)| code == "unauthorized" && ip.as_deref() == Some("203.0.113.11"))
        .count();
    assert_eq!(unauthorized_for_11, 5, "{error_rows:?}");
    assert!(
        error_rows
            .iter()
            .all(|(_, ip)| ip.as_deref() != Some("10.99.99.99"))
    );
    assert_eq!(
        error_rows
            .iter()
            .filter(|(_, ip)| ip.as_deref() == Some("198.51.100.200"))
            .count(),
        5,
        "untrusted peer spoof must fall back to direct peer IP"
    );

    let admin_login_errors = proxied.audit_query("action=admin.login&result=error").await;
    assert_eq!(admin_login_errors["total"], 1);
    assert_eq!(admin_login_errors["entries"][0]["sourceIp"], "127.0.0.1");
    let admin_login_success = proxied
        .audit_query("action=admin.login&result=success")
        .await;
    assert_eq!(admin_login_success["total"], 1);
    assert_eq!(
        admin_login_success["entries"][0]["sourceIp"],
        "198.51.100.77"
    );
    assert!(!format!("{admin_login_errors:?}").contains("garbage-xff-canary"));

    proxied.cleanup().await;
}

#[tokio::test]
async fn audit_insert_failures_on_real_pg_are_best_effort_and_never_break_business() {
    let Some(env) = AuditEnv::start(SourceIpResolver::default(), "read").await else {
        return;
    };
    sqlx::query(
        "CREATE FUNCTION dsh_test_fail_audit_insert() RETURNS trigger AS $$
         BEGIN
             RAISE EXCEPTION 'injected audit storage outage';
         END;
         $$ LANGUAGE plpgsql",
    )
    .execute(env.database.pool())
    .await
    .expect("create trigger fn");
    sqlx::query(
        "CREATE TRIGGER dsh_test_fail_audit_insert BEFORE INSERT ON audit_entries
         FOR EACH ROW EXECUTE FUNCTION dsh_test_fail_audit_insert()",
    )
    .execute(env.database.pool())
    .await
    .expect("create trigger");

    let admin_resp = env
        .http
        .post(format!("{}/v1/admin/auth/login", env.base_url))
        .json(&json!({"email":"owner@example.test","password":OWNER_PASSWORD}))
        .send()
        .await
        .expect("admin login during audit outage");
    assert_eq!(admin_resp.status(), StatusCode::OK);
    let admin_body: Value = admin_resp.json().await.expect("json");
    let admin_token = admin_body["token"].as_str().expect("token").to_owned();
    let me = env
        .http
        .get(format!("{}/v1/admin/auth/me", env.base_url))
        .bearer_auth(&admin_token)
        .send()
        .await
        .expect("me");
    assert_eq!(me.status(), StatusCode::OK);

    let mobile = env.mobile_login().await;
    assert!(mobile["accessToken"].is_string());
    assert!(mobile["mobileDeviceId"].is_string());

    let cancel = env
        .http
        .post(format!("{}/v1/mobile/sessions/ses_1/cancel", env.base_url))
        .bearer_auth(mobile["accessToken"].as_str().expect("access"))
        .json(&json!({
            "requestId":"req-offline-cancel","deviceId":"dev_1","workspaceId":"ws_1"
        }))
        .send()
        .await
        .expect("offline cancel");
    assert_eq!(cancel.status(), StatusCode::SERVICE_UNAVAILABLE);
    let cancel_err: Value = cancel.json().await.expect("cancel error json");
    assert_eq!(cancel_err["error"]["code"], "device_offline");

    let during: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries")
        .fetch_one(env.database.pool())
        .await
        .expect("count during outage");
    assert_eq!(
        during, 0,
        "audit trigger must block every insert during outage"
    );

    sqlx::query("DROP TRIGGER dsh_test_fail_audit_insert ON audit_entries")
        .execute(env.database.pool())
        .await
        .expect("drop trigger");
    sqlx::query("DROP FUNCTION dsh_test_fail_audit_insert()")
        .execute(env.database.pool())
        .await
        .expect("drop trigger fn");

    let admin_after = env.admin_login().await;
    assert!(admin_after.starts_with("adm_"));
    let _mobile_after = env.mobile_login().await;
    let admin_audits = env.audit_query("action=admin.login&result=success").await;
    assert_eq!(admin_audits["total"], 1);
    let mobile_audits = env.audit_query("action=mobile.login&result=success").await;
    assert_eq!(
        mobile_audits["total"], 1,
        "audit recovered after trigger drop"
    );

    env.cleanup().await;
}
