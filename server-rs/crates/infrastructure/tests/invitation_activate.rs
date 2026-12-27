use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{Router, body::Body};
use dsh_connect_adapter::invitation::invitation_router;
use dsh_connect_app::{
    AdminService, InvitationEmailSendError, InvitationEmailSender, InvitationService,
};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, invitation::PgInvitationStore, postgres::PgDatabase,
};
use secrecy::SecretString;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;
use time::OffsetDateTime;
use tokio::net::TcpListener;
use tower::ServiceExt;

mod support;
use support::{TestDatabase, configured_postgres};

const BOOTSTRAP_TOKEN: &str = "act-pg-bootstrap-secret-token-0123456789";

#[derive(Default)]
struct RecordingSender {
    sent: Mutex<Vec<(String, String, OffsetDateTime)>>,
}

#[async_trait::async_trait]
impl InvitationEmailSender for RecordingSender {
    async fn send_invitation_verification(
        &self,
        email: &str,
        code: &str,
        expires_at: OffsetDateTime,
    ) -> Result<(), InvitationEmailSendError> {
        self.sent
            .lock()
            .expect("sent")
            .push((email.to_owned(), code.to_owned(), expires_at));
        Ok(())
    }
}

struct ActEnv {
    test: TestDatabase,
    database: PgDatabase,
    admin: AdminService,
    sender: Arc<RecordingSender>,
    app: Router,
    base_url: String,
    server: tokio::task::JoinHandle<()>,
    http: reqwest::Client,
}

impl ActEnv {
    async fn start() -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate baseline");
        sqlx::query(
            "INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ('usr_owner','owner@example.test','Owner',$1,'owner','active',now(),now())",
        )
        .bind(bcrypt::hash("owner-password-1", bcrypt::DEFAULT_COST).unwrap())
        .execute(database.pool())
        .await
        .expect("seed owner");

        let admin = AdminService::new_with_bootstrap(
            Arc::new(PgAdminStore::new(database.clone())),
            SecretString::from(BOOTSTRAP_TOKEN),
        );
        let sender = Arc::new(RecordingSender::default());
        let sender_trait: Arc<dyn InvitationEmailSender> = sender.clone();
        let service = InvitationService::new(Arc::new(PgInvitationStore::new(database.clone())))
            .with_email_delivery(
                SecretString::from(BOOTSTRAP_TOKEN),
                Some(sender_trait),
                time::Duration::minutes(15),
                time::Duration::minutes(15),
            );
        let app = invitation_router(service, admin.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let serve_app = app.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                serve_app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .expect("serve");
        });
        Some(Self {
            test,
            database,
            admin,
            sender,
            app,
            base_url: format!("http://{address}"),
            server,
            http: reqwest::Client::new(),
        })
    }

    async fn cleanup(self) {
        self.server.abort();
        let _ = self.server.await;
        self.database.close().await;
        self.test.cleanup().await;
    }

    async fn create_invite(&self) -> String {
        let response = self
            .http
            .post(format!("{}/v1/admin/invitations", self.base_url))
            .bearer_auth(BOOTSTRAP_TOKEN)
            .json(&json!({}))
            .send()
            .await
            .expect("create invitation");
        assert_eq!(response.status(), 201);
        let body: Value = response.json().await.unwrap();
        body["invitation"]["invitationId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn post_activate_real(&self, body: &[u8], ua: &str) -> (u16, Value) {
        let response = self
            .http
            .post(format!("{}/v1/invitations/activate", self.base_url))
            .header("User-Agent", ua)
            .header("Content-Type", "application/json")
            .body(body.to_vec())
            .send()
            .await
            .expect("activate http");
        let status = response.status().as_u16();
        let cache = response
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        assert_eq!(cache, "no-store");
        (status, response.json().await.expect("activate JSON"))
    }

    async fn send_oneshot(
        &self,
        path: &str,
        body: &[u8],
        ip: &str,
        bearer: Option<&str>,
    ) -> (u16, Value) {
        let mut builder = axum::http::Request::builder()
            .method("POST")
            .uri(path)
            .header("Content-Type", "application/json")
            .header("User-Agent", "oneshot-agent/2.0");
        if let Some(b) = bearer {
            builder = builder.header("Authorization", format!("Bearer {b}"));
        }
        let mut req = builder.body(Body::from(body.to_vec())).expect("req");
        req.extensions_mut().insert(axum::extract::ConnectInfo(
            format!("{ip}:34567").parse::<SocketAddr>().unwrap(),
        ));
        let response = self.app.clone().oneshot(req).await.expect("oneshot");
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("JSON err {e}: {bytes:?}")),
        )
    }

    async fn seed_verified(&self, inv_id: &str, email: &str, vid: &str, act_token: &str) {
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at)
             VALUES ($1, $2, 'ABCD', 'usr_owner', now() - interval '1 hour', now() + interval '48 hours')
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(inv_id)
        .bind(sha256_hex(&format!("code-hash-{inv_id}")))
        .execute(self.database.pool())
        .await
        .expect("seed invitation");
        sqlx::query(
            "INSERT INTO invitation_verifications
             (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts,
              activation_token_hash, activation_expires_at, verified_at, created_at, updated_at)
             VALUES ($1, $2, $3, $4, now() + interval '15 minutes', now() - interval '2 minutes', 0,
                     $5, now() + interval '20 minutes', now(), now(), now())",
        )
        .bind(vid)
        .bind(inv_id)
        .bind(email)
        .bind(sha256_hex(&format!("email-code-{vid}")))
        .bind(sha256_hex(act_token))
        .execute(self.database.pool())
        .await
        .expect("seed verified verification");
    }
}

fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn assert_error(body: &Value, code: &str, message: &str, retryable: bool) {
    assert_eq!(body["v"], 1);
    assert_eq!(body["error"]["code"], code, "code in {body}");
    assert_eq!(body["error"]["message"], message, "message in {body}");
    assert_eq!(body["error"]["retryable"], retryable, "retryable in {body}");
    assert_eq!(body["error"].as_object().unwrap().len(), 3);
}

fn valid_body(vid: &str, token: &str, name: &str, pw: &str, req_id: &str) -> Value {
    json!({
        "requestId": req_id,
        "verificationId": vid,
        "activationToken": token,
        "displayName": name,
        "password": pw,
        "acceptedTerms": true,
        "acceptedPrivacy": true,
    })
}

async fn users_with_email(db: &PgDatabase, email: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = $1")
        .bind(email)
        .fetch_one(db.pool())
        .await
        .unwrap()
}

async fn session_count_for(db: &PgDatabase, user_id: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1")
        .bind(user_id)
        .fetch_one(db.pool())
        .await
        .unwrap()
}

#[tokio::test]
async fn full_flow_201_replay_200_session_auth_and_audit() {
    let Some(env) = ActEnv::start().await else {
        return;
    };

    // Full path: create invitation -> email-verifications -> confirm -> activate.
    let inv_id = env.create_invite().await;
    let (status, email_body) = {
        let response = env
            .http
            .post(format!(
                "{}/v1/invitations/email-verifications",
                env.base_url
            ))
            .json(&json!({"invitationId": inv_id, "email": " E2E-Guest@Example.test "}))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json::<Value>().await.unwrap())
    };
    assert_eq!(status, 201, "{email_body}");
    assert_eq!(email_body["email"], "e2e-guest@example.test");
    let vid = email_body["verificationId"].as_str().unwrap().to_owned();
    let email_code = env
        .sender
        .sent
        .lock()
        .expect("sent")
        .last()
        .expect("email sent")
        .1
        .clone();

    let confirm_resp = env
        .http
        .post(format!(
            "{}/v1/invitations/email-verifications/{vid}/confirm",
            env.base_url
        ))
        .json(&json!({"code": email_code}))
        .send()
        .await
        .unwrap();
    assert_eq!(confirm_resp.status(), 200);
    let confirm_json: Value = confirm_resp.json().await.unwrap();
    let act_token = confirm_json["activationToken"].as_str().unwrap().to_owned();
    assert!(act_token.starts_with("iva_"));

    let body = valid_body(
        &vid,
        &act_token,
        "  受邀 Guest  ",
        "pass-界-12345",
        "req-e2e-act-1",
    );
    let first_req = serde_json::to_vec(&body).unwrap();
    let (status, first) = env.post_activate_real(&first_req, "test-agent/1.0").await;
    assert_eq!(status, 201, "first activate {first}");
    assert_eq!(first.as_object().unwrap().len(), 3);
    let token1 = first["token"].as_str().unwrap().to_owned();
    assert!(token1.starts_with("adm_") && token1.len() == 47);
    assert!(first.get("tokenHash").is_none());
    assert!(first["user"].get("passwordHash").is_none());
    assert!(
        first["user"].get("lastLoginAt").is_none(),
        "first 201 user omits lastLoginAt like Go (loaded before session update)"
    );
    assert_eq!(first["user"]["email"], "e2e-guest@example.test");
    assert_eq!(first["user"]["displayName"], "受邀 Guest");
    assert_eq!(first["user"]["role"], "member");
    assert_eq!(first["user"]["status"], "active");
    assert_eq!(first["user"].as_object().unwrap().len(), 7);

    let new_user_id = first["user"]["id"].as_str().unwrap().to_owned();
    let exp = OffsetDateTime::parse(
        first["expiresAt"].as_str().unwrap(),
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    let diff = (exp - OffsetDateTime::now_utc()).abs();
    assert!(
        (diff - time::Duration::hours(12)).abs() < time::Duration::seconds(5),
        "session expires ~12h: {diff}"
    );

    // Existing AdminService authenticates new session and accepts login with new password.
    let admin_user = env
        .admin
        .authenticate(&token1)
        .await
        .expect("AdminService authenticates new session");
    assert_eq!(admin_user.id.as_str(), new_user_id);
    assert_eq!(admin_user.role.as_str(), "member");
    let login_session = env
        .admin
        .login("e2e-guest@example.test", "pass-界-12345", "127.0.0.1", "ua")
        .await
        .expect("login works with activated password");
    assert_eq!(login_session.user.id.as_str(), new_user_id);

    // DB transaction atomicity + session persistence.
    let inv_row =
        sqlx::query("SELECT redeemed_by_user_id, redeemed_at FROM invitations WHERE id = $1")
            .bind(&inv_id)
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert_eq!(
        inv_row.get::<Option<String>, _>(0).as_deref(),
        Some(new_user_id.as_str())
    );
    assert!(inv_row.get::<Option<OffsetDateTime>, _>(1).is_some());

    let ver_row = sqlx::query("SELECT consumed_at, activation_request_id, activation_request_hash, activated_user_id, activation_token_hash, activation_expires_at FROM invitation_verifications WHERE id = $1")
        .bind(&vid).fetch_one(env.database.pool()).await.unwrap();
    assert!(
        ver_row.get::<Option<OffsetDateTime>, _>(0).is_some(),
        "consumed_at set"
    );
    assert_eq!(
        ver_row.get::<Option<String>, _>(1).as_deref(),
        Some("req-e2e-act-1")
    );
    let act_hash: Option<String> = ver_row.get(2);
    assert_eq!(act_hash.as_deref().map(str::len), Some(64));
    assert_eq!(
        ver_row.get::<Option<String>, _>(3).as_deref(),
        Some(new_user_id.as_str())
    );
    assert_eq!(
        ver_row.get::<Option<String>, _>(4).as_deref(),
        Some(sha256_hex(&act_token).as_str()),
        "activation_token_hash kept for replay window"
    );
    assert!(
        ver_row.get::<Option<OffsetDateTime>, _>(5).is_some(),
        "activation_expires_at kept"
    );

    let sess_row = sqlx::query("SELECT token_hash, user_agent, revoked_at, expires_at FROM admin_sessions WHERE user_id = $1")
        .bind(&new_user_id).fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(sess_row.get::<String, _>(0), sha256_hex(&token1));
    assert_eq!(
        sess_row.get::<Option<String>, _>(1).as_deref(),
        Some("test-agent/1.0")
    );
    assert!(sess_row.get::<Option<OffsetDateTime>, _>(2).is_none());

    // Audit success row: actor user:<id>, requestId set, result success, details NULL, no secrets.
    let audit_rows = sqlx::query("SELECT actor, request_id, result, error_code, details, source_ip FROM audit_entries WHERE action = 'invitation.activate'")
        .fetch_all(env.database.pool()).await.unwrap();
    assert_eq!(audit_rows.len(), 1);
    assert_eq!(
        audit_rows[0].get::<String, _>(0),
        format!("user:{new_user_id}")
    );
    assert_eq!(
        audit_rows[0].get::<Option<String>, _>(1).as_deref(),
        Some("req-e2e-act-1")
    );
    assert_eq!(audit_rows[0].get::<String, _>(2), "success");
    assert!(audit_rows[0].get::<Option<String>, _>(3).is_none());
    assert!(
        audit_rows[0].get::<Option<Vec<u8>>, _>(4).is_none(),
        "activation audit details is NULL"
    );
    assert!(audit_rows[0].get::<Option<String>, _>(5).is_some());

    // Replay with same logical input (outer whitespace trimmed -> same hash, same requestId) -> 200 and includes lastLoginAt.
    let replay_body = valid_body(
        &vid,
        &act_token,
        "受邀 Guest",
        "pass-界-12345",
        "req-e2e-act-1",
    );
    let (status, replay) = env
        .post_activate_real(&serde_json::to_vec(&replay_body).unwrap(), "test-agent/1.0")
        .await;
    assert_eq!(status, 200, "replay returns 200: {replay}");
    assert_eq!(replay["user"]["id"], new_user_id);
    assert!(
        replay["user"].get("lastLoginAt").is_some(),
        "replay loads user from DB after first session set last_login_at"
    );
    let token2 = replay["token"].as_str().unwrap().to_owned();
    assert_ne!(token1, token2, "replay creates a fresh Web session token");
    assert!(env.admin.authenticate(&token2).await.is_ok());
    assert_eq!(
        users_with_email(&env.database, "e2e-guest@example.test").await,
        1,
        "replay creates no second user"
    );
    let agent_sessions: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1 AND user_agent = 'test-agent/1.0'",
    )
    .bind(&new_user_id)
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(
        agent_sessions, 2,
        "each activate/replay mints one session like Go (excludes admin.login session)"
    );

    let success_audits: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'success' AND request_id = 'req-e2e-act-1'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(success_audits, 2);

    // Public endpoint ignores bogus Authorization header too (call with bearer garbage via oneshot -> replay works).
    let (status, with_bearer) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "203.0.113.80",
            Some("garbage-bearer"),
        )
        .await;
    assert_eq!(
        status, 200,
        "public activate ignores Authorization header: {with_bearer}"
    );

    env.cleanup().await;
}

#[tokio::test]
async fn strict_seven_fields_rune_byte_boundaries_and_64k_limit() {
    let Some(env) = ActEnv::start().await else {
        return;
    };
    env.seed_verified(
        "inv_strict",
        "strict@example.test",
        "ivf_strict",
        "iva_strict_token",
    )
    .await;

    const MSG: &str = "requestId, verificationId, activationToken, displayName, an 8-72 byte password, and accepted terms/privacy are required";
    let base = valid_body(
        "ivf_strict",
        "iva_strict_token",
        "Guest",
        "password-123",
        "req-strict-1",
    );
    let mut invalid_cases: Vec<Vec<u8>> = Vec::new();

    // Each of the 7 fields missing or null -> exact 400 message.
    let keys = [
        "requestId",
        "verificationId",
        "activationToken",
        "displayName",
        "password",
        "acceptedTerms",
        "acceptedPrivacy",
    ];
    for key in keys {
        let mut m = base.as_object().unwrap().clone();
        m.remove(key);
        invalid_cases.push(serde_json::to_vec(&Value::Object(m)).unwrap());
        let mut m2 = base.as_object().unwrap().clone();
        m2.insert(key.to_owned(), Value::Null);
        invalid_cases.push(serde_json::to_vec(&Value::Object(m2)).unwrap());
    }
    for custom in [
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "   ",
            "password-123",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "A\nB",
            "password-123",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "A\rB",
            "password-123",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "A\u{0}B",
            "password-123",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            &"界".repeat(129),
            "password-123",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "Guest",
            "1234567",
            "req-strict-1",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "Guest",
            &("密".repeat(24) + "x"),
            "req-strict-1",
        ), // 73 bytes
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "Guest",
            "password-123",
            "",
        ),
        valid_body(
            "ivf_strict",
            "iva_strict_token",
            "Guest",
            "password-123",
            "req\nid",
        ),
        valid_body("ivf_strict", "", "Guest", "password-123", "req-strict-1"),
        valid_body(
            "",
            "iva_strict_token",
            "Guest",
            "password-123",
            "req-strict-1",
        ),
    ] {
        invalid_cases.push(serde_json::to_vec(&custom).unwrap());
    }
    let mut terms_false = base.clone();
    terms_false["acceptedTerms"] = json!(false);
    invalid_cases.push(serde_json::to_vec(&terms_false).unwrap());
    let mut privacy_false = base.clone();
    privacy_false["acceptedPrivacy"] = json!(false);
    invalid_cases.push(serde_json::to_vec(&privacy_false).unwrap());

    for body_bytes in invalid_cases {
        let (status, body) = env
            .send_oneshot(
                "/v1/invitations/activate",
                &body_bytes,
                "203.0.113.90",
                None,
            )
            .await;
        assert_eq!(
            status,
            400,
            "expected 400 for {}, got {status} {body}",
            String::from_utf8_lossy(&body_bytes)
        );
        assert_eq!(
            body["error"]["message"],
            MSG,
            "for input {}",
            String::from_utf8_lossy(&body_bytes)
        );
    }

    // Non-object types / bad types / unknown fields / trailing / empty body -> exact JSON decode errors.
    let mut unknown_field_bodies: Vec<Vec<u8>> = Vec::new();
    for extra_key in ["role", "invitationId", "email", "admin", "code"] {
        let mut m: Map<String, Value> = base.as_object().unwrap().clone();
        m.insert(extra_key.to_owned(), json!("owner"));
        unknown_field_bodies.push(serde_json::to_vec(&Value::Object(m)).unwrap());
    }
    for (raw, msg) in unknown_field_bodies
        .into_iter()
        .map(|b| (b, "invalid JSON request body"))
        .chain(
            [
                (b"null".to_vec(), MSG),
                (b"{}".to_vec(), MSG),
                (b"[]".to_vec(), "invalid JSON request body"),
                (b"".to_vec(), "invalid JSON request body"),
                (b"{".to_vec(), "invalid JSON request body"),
                (b"{\"requestId\":123}".to_vec(), "invalid JSON request body"),
                (
                    b"{\"password\":12345678}".to_vec(),
                    "invalid JSON request body",
                ),
                (
                    b"{\"acceptedTerms\":\"true\"}".to_vec(),
                    "invalid JSON request body",
                ),
                (
                    b"{\"acceptedPrivacy\":1}".to_vec(),
                    "invalid JSON request body",
                ),
                (
                    b"{} {}".to_vec(),
                    "request body must contain one JSON value",
                ),
                (
                    b"{} null".to_vec(),
                    "request body must contain one JSON value",
                ),
                (b"{} xyz".to_vec(), "invalid trailing JSON data"),
            ]
            .into_iter(),
        )
    {
        let (status, body) = env
            .send_oneshot("/v1/invitations/activate", &raw, "203.0.113.91", None)
            .await;
        assert_eq!(status, 400);
        assert_error(&body, "invalid_request", msg, false);
    }

    // >64 KiB -> 413 payload_too_large.
    let mut big = base.clone();
    big["password"] = json!("a".repeat(70_000));
    let (status, body) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&big).unwrap(),
            "203.0.113.91",
            None,
        )
        .await;
    assert_eq!(status, 413);
    assert_error(
        &body,
        "payload_too_large",
        "request payload exceeds limit",
        false,
    );

    // Boundary positives: 128 runes, 8 bytes, 72 bytes (24 CJK runes = 72 bytes) all pass input validation -> store error email_verification_invalid (nonexistent verificationId).
    for ok_payload in [
        valid_body(
            "ivf_nonexistent_boundary",
            "iva_tok",
            &"界".repeat(128),
            "12345678",
            "req-boundary-1",
        ),
        valid_body(
            "ivf_nonexistent_boundary",
            "iva_tok",
            "Guest",
            &"密".repeat(24),
            "req-boundary-2",
        ),
        valid_body(
            "ivf_nonexistent_boundary",
            "iva_tok",
            "Guest",
            "12345678",
            "req-boundary-3",
        ),
    ] {
        let (status, body) = env
            .send_oneshot(
                "/v1/invitations/activate",
                &serde_json::to_vec(&ok_payload).unwrap(),
                "203.0.113.92",
                None,
            )
            .await;
        assert_eq!(
            status, 400,
            "boundary value should pass input check: {body}"
        );
        assert_error(
            &body,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        );
    }

    // Validation failures neither create users nor write audits nor consume limiter budget (already many above from same IP).
    assert_eq!(
        users_with_email(&env.database, "strict@example.test").await,
        0
    );
    // Only the 3 boundary positives reached the store (which writes error audits on store errors); input 400s wrote zero audits.
    let success_audits: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'success'")
        .fetch_one(env.database.pool()).await.unwrap();
    let error_audits: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'error' AND error_code = 'email_verification_invalid'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(success_audits, 0);
    assert_eq!(
        error_audits, 3,
        "only store-reaching requests write error audits"
    );

    env.cleanup().await;
}

#[tokio::test]
async fn replay_conflicts_request_hash_and_cross_verification_request_id_reuse() {
    let Some(env) = ActEnv::start().await else {
        return;
    };
    env.seed_verified("inv_c1", "c1@example.test", "ivf_c1", "iva_tok_c1")
        .await;
    env.seed_verified("inv_c2", "c2@example.test", "ivf_c2", "iva_tok_c2")
        .await;

    let original = valid_body(
        "ivf_c1",
        "iva_tok_c1",
        "Shared Name",
        "password-123",
        "shared-req-001",
    );
    let (status, first) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&original).unwrap(),
            "10.1.0.1",
            None,
        )
        .await;
    assert_eq!(status, 201);
    let first_uid = first["user"]["id"].as_str().unwrap().to_owned();

    // Different requestId -> 409 invitation_activation_conflict with error audit, no session or user added.
    let mut diff_req_id = original.clone();
    diff_req_id["requestId"] = json!("different-req-id");
    let (status, body) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&diff_req_id).unwrap(),
            "10.1.0.2",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &body,
        "invitation_activation_conflict",
        "requestId was already used with different activation input",
        false,
    );

    // Same requestId different displayName -> hash mismatch -> 409 conflict.
    let mut diff_name = original.clone();
    diff_name["displayName"] = json!("Changed Name");
    assert_eq!(
        env.send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&diff_name).unwrap(),
            "10.1.0.3",
            None
        )
        .await
        .0,
        409
    );

    // Same requestId different password -> hash mismatch -> 409 conflict.
    let mut diff_pw = original.clone();
    diff_pw["password"] = json!("different-password-456");
    assert_eq!(
        env.send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&diff_pw).unwrap(),
            "10.1.0.4",
            None
        )
        .await
        .0,
        409
    );

    // Wrong activationToken with matching requestId hits token-hash check first -> invitation_activation_invalid.
    let mut wrong_token = original.clone();
    wrong_token["activationToken"] = json!("iva_wrong_token_value");
    let (status, body) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&wrong_token).unwrap(),
            "10.1.0.5",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &body,
        "invitation_activation_invalid",
        "activation token is invalid or expired",
        false,
    );

    // Error audit row has actor anonymous, requestId, errorCode, details NULL; no extra users/sessions.
    let error_audit = sqlx::query("SELECT actor, request_id, result, error_code, details FROM audit_entries WHERE action = 'invitation.activate' AND result = 'error' AND request_id = 'different-req-id'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(error_audit.get::<String, _>(0), "anonymous");
    assert_eq!(error_audit.get::<String, _>(2), "error");
    assert_eq!(
        error_audit.get::<Option<String>, _>(3).as_deref(),
        Some("invitation_activation_conflict")
    );
    assert!(error_audit.get::<Option<Vec<u8>>, _>(4).is_none());
    assert_eq!(
        session_count_for(&env.database, &first_uid).await,
        1,
        "conflict attempts create no sessions"
    );
    assert_eq!(users_with_email(&env.database, "c1@example.test").await, 1);

    // Different verification reuses exact same requestId -> 201 and distinct user.
    let other_ver_req = valid_body(
        "ivf_c2",
        "iva_tok_c2",
        "Other Person",
        "password-123",
        "shared-req-001",
    );
    let (status, other) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&other_ver_req).unwrap(),
            "10.1.0.6",
            None,
        )
        .await;
    assert_eq!(
        status, 201,
        "different verification reuses requestId: {other}"
    );
    assert_ne!(other["user"]["id"].as_str().unwrap(), first_uid);
    assert_eq!(users_with_email(&env.database, "c2@example.test").await, 1);

    env.cleanup().await;
}

#[tokio::test]
async fn token_expiry_order_lifecycle_and_email_taken_do_not_consume() {
    let Some(env) = ActEnv::start().await else {
        return;
    };

    // Token expiry before replay: activate then expire activation token.
    env.seed_verified(
        "inv_exp_replay",
        "exp-replay@example.test",
        "ivf_exp_replay",
        "iva_tok_er",
    )
    .await;
    let body = valid_body(
        "ivf_exp_replay",
        "iva_tok_er",
        "Guest",
        "password-123",
        "req-exp-replay",
    );
    assert_eq!(
        env.send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.2.0.1",
            None
        )
        .await
        .0,
        201
    );
    sqlx::query("UPDATE invitation_verifications SET activation_expires_at = now() - interval '1 second' WHERE id = 'ivf_exp_replay'")
        .execute(env.database.pool()).await.unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.2.0.2",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &err,
        "invitation_activation_invalid",
        "activation token is invalid or expired",
        false,
    );

    // consumed_at without activation_request_id beats revoked invitation status -> invitation_activation_invalid (line 382 before 385).
    env.seed_verified(
        "inv_consumed_no_req",
        "cons-nr@example.test",
        "ivf_cnr",
        "iva_tok_cnr",
    )
    .await;
    sqlx::query("UPDATE invitation_verifications SET consumed_at = now() WHERE id = 'ivf_cnr'")
        .execute(env.database.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE invitations SET revoked_at = now(), revoked_by = 'usr_owner' WHERE id = 'inv_consumed_no_req'")
        .execute(env.database.pool()).await.unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_cnr",
                "iva_tok_cnr",
                "Guest",
                "password-123",
                "req-cnr",
            ))
            .unwrap(),
            "10.2.0.3",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &err,
        "invitation_activation_invalid",
        "activation token is invalid or expired",
        false,
    );

    // Unconfirmed (verified_at NULL) with wrong token -> token check beats verified_at check (both activation_invalid anyway), and verified_at NULL with right token -> activation_invalid.
    sqlx::query("INSERT INTO invitation_verifications (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts, created_at, updated_at) VALUES ('ivf_unver', 'inv_exp_replay', 'unver@example.test', 'h', now() + interval '15 minutes', now(), 0, now(), now())")
        .execute(env.database.pool()).await.unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_unver",
                "iva_any",
                "Guest",
                "password-123",
                "req-unver",
            ))
            .unwrap(),
            "10.2.0.4",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &err,
        "invitation_activation_invalid",
        "activation token is invalid or expired",
        false,
    );

    // Invitation lifecycle errors on unconsumed verified verifications (revoked/expired/redeemed by others).
    env.seed_verified(
        "inv_st_rev",
        "st-rev@example.test",
        "ivf_st_rev",
        "iva_st_rev",
    )
    .await;
    env.seed_verified(
        "inv_st_exp",
        "st-exp@example.test",
        "ivf_st_exp",
        "iva_st_exp",
    )
    .await;
    env.seed_verified(
        "inv_st_used",
        "st-used@example.test",
        "ivf_st_used",
        "iva_st_used",
    )
    .await;
    sqlx::query("UPDATE invitations SET revoked_at = now(), revoked_by = 'usr_owner' WHERE id = 'inv_st_rev'").execute(env.database.pool()).await.unwrap();
    sqlx::query(
        "UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = 'inv_st_exp'",
    )
    .execute(env.database.pool())
    .await
    .unwrap();
    sqlx::query("UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_owner' WHERE id = 'inv_st_used'").execute(env.database.pool()).await.unwrap();

    for (vid, tok, email, code, msg) in [
        (
            "ivf_st_rev",
            "iva_st_rev",
            "st-rev@example.test",
            "invitation_revoked",
            "invitation has been revoked",
        ),
        (
            "ivf_st_exp",
            "iva_st_exp",
            "st-exp@example.test",
            "invitation_expired",
            "invitation has expired",
        ),
        (
            "ivf_st_used",
            "iva_st_used",
            "st-used@example.test",
            "invitation_used",
            "invitation has already been used",
        ),
    ] {
        let (status, err) = env
            .send_oneshot(
                "/v1/invitations/activate",
                &serde_json::to_vec(&valid_body(
                    vid,
                    tok,
                    "Guest",
                    "password-123",
                    &format!("req-{vid}"),
                ))
                .unwrap(),
                "10.2.0.5",
                None,
            )
            .await;
        assert_eq!(status, 409, "{err}");
        assert_error(&err, code, msg, false);
        assert_eq!(
            users_with_email(&env.database, email).await,
            0,
            "failed activation created no user"
        );
    }
    // Revoked/expired rows were not marked redeemed.
    let redeemed_on_rev: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invitations WHERE id IN ('inv_st_rev', 'inv_st_exp') AND redeemed_at IS NOT NULL")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(redeemed_on_rev, 0);

    // Missing verification -> 400 email_verification_invalid; missing parent invitation on verification -> 400 invitation_invalid.
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_missing_parent_x",
                "iva_tok_x",
                "Guest",
                "password-123",
                "req-missing-v",
            ))
            .unwrap(),
            "10.2.0.6",
            None,
        )
        .await;
    assert_eq!(status, 400);
    assert_error(
        &err,
        "email_verification_invalid",
        "email verification code is invalid",
        false,
    );

    sqlx::query("INSERT INTO invitation_verifications (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts, activation_token_hash, activation_expires_at, verified_at, created_at, updated_at) VALUES ('ivf_orphan_parent', 'inv_no_parent_db_row', 'orphan@example.test', 'h', now() + interval '15 minutes', now(), 0, $1, now() + interval '15 minutes', now(), now(), now())")
        .bind(sha256_hex("iva_tok_orphan")).execute(env.database.pool()).await.unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_orphan_parent",
                "iva_tok_orphan",
                "Guest",
                "password-123",
                "req-orphan",
            ))
            .unwrap(),
            "10.2.0.7",
            None,
        )
        .await;
    assert_eq!(status, 400);
    assert_error(
        &err,
        "invitation_invalid",
        "invitation code is invalid",
        false,
    );

    // Email taken between verification and activation -> 409 conflict, invitation NOT consumed, verification fields unchanged.
    env.seed_verified(
        "inv_email_taken",
        "already-registered@example.test",
        "ivf_email_taken",
        "iva_tok_et",
    )
    .await;
    sqlx::query("INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at) VALUES ('usr_existing_taken','already-registered@example.test','Existing',$1,'member','active',now(),now())")
        .bind(bcrypt::hash("existing-password", bcrypt::DEFAULT_COST).unwrap())
        .execute(env.database.pool()).await.unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_email_taken",
                "iva_tok_et",
                "New Name",
                "password-123",
                "req-email-taken",
            ))
            .unwrap(),
            "10.2.0.8",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(&err, "conflict", "email is already registered", false);

    let ver_row = sqlx::query("SELECT consumed_at, activation_request_id, activated_user_id FROM invitation_verifications WHERE id = 'ivf_email_taken'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert!(ver_row.get::<Option<OffsetDateTime>, _>(0).is_none());
    assert!(ver_row.get::<Option<String>, _>(1).is_none());
    assert!(ver_row.get::<Option<String>, _>(2).is_none());
    let inv_red: Option<OffsetDateTime> =
        sqlx::query_scalar("SELECT redeemed_at FROM invitations WHERE id = 'inv_email_taken'")
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert!(
        inv_red.is_none(),
        "email conflict did not consume invitation"
    );
    assert_eq!(
        users_with_email(&env.database, "already-registered@example.test").await,
        1
    );
    let conflict_err_code: Option<String> = sqlx::query_scalar("SELECT error_code FROM audit_entries WHERE action = 'invitation.activate' AND request_id = 'req-email-taken'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(conflict_err_code.as_deref(), Some("conflict"));

    env.cleanup().await;
}

#[tokio::test]
async fn concurrent_first_activation_serializes_to_one_user_and_concurrent_replay_all_200() {
    let Some(env) = ActEnv::start().await else {
        return;
    };
    env.seed_verified("inv_conc", "conc@example.test", "ivf_conc", "iva_tok_conc")
        .await;

    let body = serde_json::to_vec(&valid_body(
        "ivf_conc",
        "iva_tok_conc",
        "Concurrent",
        "password-123",
        "req-conc-1",
    ))
    .unwrap();

    // 8 simultaneous first activations -> serialize on row lock, exactly 1 user, 1x201 + 7x200.
    let mut handles = Vec::new();
    for _ in 0..8 {
        let client = env.http.clone();
        let url = format!("{}/v1/invitations/activate", env.base_url);
        let b = body.clone();
        handles.push(tokio::spawn(async move {
            let response = client
                .post(url)
                .header("Content-Type", "application/json")
                .body(b)
                .send()
                .await
                .expect("concurrent activate");
            let status = response.status().as_u16();
            let json: Value = response.json().await.expect("JSON");
            (status, json)
        }));
    }
    let mut user_ids = Vec::new();
    let mut created_201 = 0;
    let mut replay_200 = 0;
    let mut tokens = Vec::new();
    for handle in handles {
        let (status, json) = handle.await.expect("join");
        if status == 201 {
            created_201 += 1;
        } else if status == 200 {
            replay_200 += 1;
        }
        assert!(
            status == 201 || status == 200,
            "unexpected status {status}: {json}"
        );
        user_ids.push(json["user"]["id"].as_str().unwrap().to_owned());
        tokens.push(json["token"].as_str().unwrap().to_owned());
    }
    assert_eq!(created_201, 1, "exactly one first 201");
    assert_eq!(replay_200, 7, "remaining 7 concurrent winners replay 200");
    assert!(
        user_ids.windows(2).all(|w| w[0] == w[1]),
        "all concurrent callers share same user"
    );
    assert_eq!(
        users_with_email(&env.database, "conc@example.test").await,
        1
    );
    assert_eq!(
        session_count_for(&env.database, &user_ids[0]).await,
        8,
        "each concurrent caller gets its own session"
    );

    // 8 concurrent replays after first activation -> all 200, same user, 8 more distinct sessions.
    let mut handles2 = Vec::new();
    for _ in 0..8 {
        let client = env.http.clone();
        let url = format!("{}/v1/invitations/activate", env.base_url);
        let b = body.clone();
        handles2.push(tokio::spawn(async move {
            let response = client
                .post(url)
                .header("Content-Type", "application/json")
                .body(b)
                .send()
                .await
                .expect("replay");
            (
                response.status().as_u16(),
                response.json::<Value>().await.unwrap(),
            )
        }));
    }
    let mut replay_tokens = Vec::new();
    for h in handles2 {
        let (status, json) = h.await.unwrap();
        assert_eq!(status, 200, "{json}");
        assert_eq!(json["user"]["id"], user_ids[0]);
        replay_tokens.push(json["token"].as_str().unwrap().to_owned());
    }
    tokens.extend(replay_tokens);
    tokens.sort();
    tokens.dedup();
    assert_eq!(tokens.len(), 16, "16 distinct session tokens issued");
    assert_eq!(
        users_with_email(&env.database, "conc@example.test").await,
        1
    );
    assert_eq!(session_count_for(&env.database, &user_ids[0]).await, 16);

    env.cleanup().await;
}

#[tokio::test]
async fn password_reset_disable_and_session_failure_then_same_input_recovery() {
    let Some(env) = ActEnv::start().await else {
        return;
    };
    env.seed_verified("inv_pw", "pw-change@example.test", "ivf_pw", "iva_tok_pw")
        .await;

    let body = valid_body(
        "ivf_pw",
        "iva_tok_pw",
        "PW User",
        "original-password-1",
        "req-pw-1",
    );
    let (status, first) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.3.0.1",
            None,
        )
        .await;
    assert_eq!(status, 201);
    let uid = first["user"]["id"].as_str().unwrap().to_owned();
    let original_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(&uid)
        .fetch_one(env.database.pool())
        .await
        .unwrap();

    // 1. Password changed -> replay with original password passes requestHash but fails session password check (409 invitation_activation_invalid).
    let new_hash = bcrypt::hash("changed-password-2", bcrypt::DEFAULT_COST).unwrap();
    sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
        .bind(&uid)
        .bind(&new_hash)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.3.0.2",
            None,
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &err,
        "invitation_activation_invalid",
        "activation token is invalid or expired",
        false,
    );
    assert_eq!(
        session_count_for(&env.database, &uid).await,
        1,
        "failed password-bound session created no session"
    );
    sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
        .bind(&uid)
        .bind(&original_hash)
        .execute(env.database.pool())
        .await
        .unwrap();
    // Restoring password lets identical replay succeed again.
    assert_eq!(
        env.send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.3.0.3",
            None
        )
        .await
        .0,
        200
    );

    // 2. Disabled user -> 403 forbidden "account is disabled"; re-enable -> 200.
    sqlx::query("UPDATE users SET status = 'disabled' WHERE id = $1")
        .bind(&uid)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.3.0.4",
            None,
        )
        .await;
    assert_eq!(status, 403);
    assert_error(&err, "forbidden", "account is disabled", false);
    sqlx::query("UPDATE users SET status = 'active' WHERE id = $1")
        .bind(&uid)
        .execute(env.database.pool())
        .await
        .unwrap();
    assert_eq!(
        env.send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&body).unwrap(),
            "10.3.0.5",
            None
        )
        .await
        .0,
        200
    );

    // 3. Session INSERT failure after activation commit via PG trigger -> 500 "could not persist session"; drop trigger -> same input replays 200.
    env.seed_verified("inv_trig", "trig@example.test", "ivf_trig", "iva_tok_trig")
        .await;
    sqlx::query("CREATE OR REPLACE FUNCTION inv_test_fail_session() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected session outage'; END $$ LANGUAGE plpgsql")
        .execute(env.database.pool()).await.unwrap();
    sqlx::query("CREATE TRIGGER inv_test_fail_session BEFORE INSERT ON admin_sessions FOR EACH ROW EXECUTE FUNCTION inv_test_fail_session()")
        .execute(env.database.pool()).await.unwrap();

    let trig_body = valid_body(
        "ivf_trig",
        "iva_tok_trig",
        "Trigger User",
        "password-123",
        "req-trig-1",
    );
    let (status, err) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&trig_body).unwrap(),
            "10.3.0.6",
            None,
        )
        .await;
    assert_eq!(status, 500, "trigger failure: {err}");
    assert_error(&err, "internal_error", "could not persist session", true);

    // Activation already committed (user + consumed invitation), no session row, NO audit row for this requestId yet.
    assert_eq!(
        users_with_email(&env.database, "trig@example.test").await,
        1,
        "user committed before session failure"
    );
    let trig_uid: String =
        sqlx::query_scalar("SELECT id FROM users WHERE email = 'trig@example.test'")
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert_eq!(session_count_for(&env.database, &trig_uid).await, 0);
    let inv_redeemed: Option<OffsetDateTime> =
        sqlx::query_scalar("SELECT redeemed_at FROM invitations WHERE id = 'inv_trig'")
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert!(
        inv_redeemed.is_some(),
        "invitation consumption committed despite session failure"
    );
    let pre_audit_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND request_id = 'req-trig-1'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(
        pre_audit_count, 0,
        "session failure writes no activation audit"
    );

    sqlx::query("DROP TRIGGER inv_test_fail_session ON admin_sessions")
        .execute(env.database.pool())
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION inv_test_fail_session()")
        .execute(env.database.pool())
        .await
        .unwrap();

    let (status, recovered) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&trig_body).unwrap(),
            "10.3.0.6",
            None,
        )
        .await;
    assert_eq!(
        status, 200,
        "same input retry after session outage replays 200: {recovered}"
    );
    assert_eq!(recovered["user"]["id"], trig_uid);
    assert!(
        env.admin
            .authenticate(recovered["token"].as_str().unwrap())
            .await
            .is_ok()
    );
    assert_eq!(session_count_for(&env.database, &trig_uid).await, 1);
    let post_audit_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.activate' AND result = 'success' AND request_id = 'req-trig-1'")
        .fetch_one(env.database.pool()).await.unwrap();
    assert_eq!(post_audit_count, 1);

    env.cleanup().await;
}

#[tokio::test]
async fn activate_ip_limiter_failure_count_and_success_reset() {
    let Some(env) = ActEnv::start().await else {
        return;
    };
    env.seed_verified("inv_lim1", "lim1@example.test", "ivf_lim1", "iva_tok_lim1")
        .await;
    env.seed_verified("inv_lim2", "lim2@example.test", "ivf_lim2", "iva_tok_lim2")
        .await;

    // IP A: 5 wrong activationTokens -> 5x 409 invitation_activation_invalid; 6th correct input -> 429 rate_limited.
    let ip_a = "192.0.2.70";
    for attempt in 1..=5 {
        let body = valid_body(
            "ivf_lim1",
            "wrong-token-aaaa",
            "Guest",
            "password-123",
            &format!("req-lim-a-{attempt}"),
        );
        let (status, err) = env
            .send_oneshot(
                "/v1/invitations/activate",
                &serde_json::to_vec(&body).unwrap(),
                ip_a,
                None,
            )
            .await;
        assert_eq!(status, 409, "attempt {attempt}: {err}");
        assert_error(
            &err,
            "invitation_activation_invalid",
            "activation token is invalid or expired",
            false,
        );
    }
    let (status, blocked) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_lim1",
                "iva_tok_lim1",
                "Guest",
                "password-123",
                "req-lim-a-good",
            ))
            .unwrap(),
            ip_a,
            None,
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &blocked,
        "rate_limited",
        "too many activation attempts; try again later",
        false,
    );

    // IP B unaffected (IP isolation).
    let (status, _) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_lim1",
                "iva_tok_lim1",
                "Guest",
                "password-123",
                "req-lim-b-good",
            ))
            .unwrap(),
            "192.0.2.71",
            None,
        )
        .await;
    assert_eq!(status, 201);

    // IP C: 4 wrong then success (clears) then 4 wrong still 409 and 5th still 409, 6th 429.
    let ip_c = "192.0.2.72";
    for attempt in 0..4 {
        let body = valid_body(
            "ivf_lim2",
            "wrong-token-bbbb",
            "Guest",
            "password-123",
            &format!("req-lim-c1-{attempt}"),
        );
        assert_eq!(
            env.send_oneshot(
                "/v1/invitations/activate",
                &serde_json::to_vec(&body).unwrap(),
                ip_c,
                None
            )
            .await
            .0,
            409
        );
    }
    let (status, ok) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_lim2",
                "iva_tok_lim2",
                "Guest",
                "password-123",
                "req-lim-c-good",
            ))
            .unwrap(),
            ip_c,
            None,
        )
        .await;
    assert_eq!(status, 201, "{ok}");
    for attempt in 0..5 {
        let body = valid_body(
            "ivf_lim2",
            "wrong-token-bbbb",
            "Guest",
            "password-123",
            &format!("req-lim-c2-{attempt}"),
        );
        let (status, _) = env
            .send_oneshot(
                "/v1/invitations/activate",
                &serde_json::to_vec(&body).unwrap(),
                ip_c,
                None,
            )
            .await;
        assert_eq!(
            status, 409,
            "post-success failure counter must be reset (attempt {attempt})"
        );
    }
    let (status, blocked2) = env
        .send_oneshot(
            "/v1/invitations/activate",
            &serde_json::to_vec(&valid_body(
                "ivf_lim2",
                "iva_tok_lim2",
                "Guest",
                "password-123",
                "req-lim-c-last",
            ))
            .unwrap(),
            ip_c,
            None,
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &blocked2,
        "rate_limited",
        "too many activation attempts; try again later",
        false,
    );

    env.cleanup().await;
}
