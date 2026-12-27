use std::{
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use axum::{Router, body::Body};
use dsh_connect_adapter::invitation::invitation_router;
use dsh_connect_app::{
    AdminService, InvitationEmailSendError, InvitationEmailSender, InvitationService,
};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, invitation::PgInvitationStore,
    invitation_email::SmtpInvitationEmailSender, postgres::PgDatabase,
};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;
use time::OffsetDateTime;
use tokio::net::{TcpListener, TcpStream};

#[path = "support/fake_smtp.rs"]
mod fake_smtp;

use fake_smtp::{
    FakeSmtpBehavior, FakeSmtpServer, decode_message_body, extract_six_digit_code, test_cert_der,
};

mod support;
use support::{TestDatabase, configured_postgres};
use tower::ServiceExt;

const BOOTSTRAP_TOKEN: &str = "inv-email-bootstrap-token-0123456789";
const CODE_TTL: time::Duration = time::Duration::minutes(15);
const ACTIVATION_TTL: time::Duration = time::Duration::minutes(20);

#[derive(Default)]
struct RecordingSender {
    sent: Mutex<Vec<(String, String, OffsetDateTime)>>,
    fail: AtomicBool,
}

#[async_trait::async_trait]
impl InvitationEmailSender for RecordingSender {
    async fn send_invitation_verification(
        &self,
        email: &str,
        code: &str,
        expires_at: OffsetDateTime,
    ) -> Result<(), InvitationEmailSendError> {
        if self.fail.load(Ordering::SeqCst) {
            return Err(InvitationEmailSendError);
        }
        self.sent
            .lock()
            .expect("sent")
            .push((email.to_owned(), code.to_owned(), expires_at));
        Ok(())
    }
}

struct EmailEnv {
    test: TestDatabase,
    database: PgDatabase,
    app: Router,
    base_url: String,
    server: tokio::task::JoinHandle<()>,
    http: reqwest::Client,
}

impl EmailEnv {
    async fn start_with(
        build: impl FnOnce(PgDatabase, AdminService) -> InvitationService,
    ) -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate baseline");
        let password_hash = bcrypt::hash("owner-password-123", bcrypt::DEFAULT_COST).unwrap();
        sqlx::query(
            "INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ('usr_owner','owner@example.test','Owner',$1,'owner','active',now(),now())",
        )
        .bind(password_hash)
        .execute(database.pool())
        .await
        .expect("seed owner");

        let admin = AdminService::new_with_bootstrap(
            Arc::new(PgAdminStore::new(database.clone())),
            SecretString::from(BOOTSTRAP_TOKEN),
        );
        let service = build(database.clone(), admin.clone());
        let app = invitation_router(service, admin);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("local addr");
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
            app,
            base_url: format!("http://{address}"),
            server,
            http: reqwest::Client::new(),
        })
    }

    async fn start_recording() -> Option<(Self, Arc<RecordingSender>)> {
        let sender = Arc::new(RecordingSender::default());
        let sender_for_build = sender.clone();
        let env = Self::start_with(move |db, _| {
            InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
                SecretString::from(BOOTSTRAP_TOKEN),
                Some(sender_for_build),
                CODE_TTL,
                ACTIVATION_TTL,
            )
        })
        .await?;
        Some((env, sender))
    }

    async fn cleanup(self) {
        self.server.abort();
        let _ = self.server.await;
        self.database.close().await;
        self.test.cleanup().await;
    }

    async fn create_invite(&self, token: &str) -> Value {
        let response = self
            .http
            .post(format!("{}/v1/admin/invitations", self.base_url))
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await
            .expect("create invite");
        assert_eq!(response.status(), 201);
        response.json().await.expect("create invite JSON")
    }

    async fn post_real(
        &self,
        path: &str,
        bearer: Option<&str>,
        body: &[u8],
    ) -> (u16, Value, String) {
        let mut request = self.http.post(format!("{}{}", self.base_url, path));
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        let response = request
            .header("Content-Type", "application/json")
            .body(body.to_vec())
            .send()
            .await
            .expect("HTTP post");
        let status = response.status().as_u16();
        let cache = response
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let value: Value = response.json().await.expect("JSON response");
        (status, value, cache)
    }

    async fn send_oneshot(
        &self,
        method: &str,
        path: &str,
        bearer: Option<&str>,
        body: &[u8],
        ip: &str,
    ) -> (u16, Value) {
        let mut builder = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header("Content-Type", "application/json");
        if let Some(bearer) = bearer {
            builder = builder.header("Authorization", format!("Bearer {bearer}"));
        }
        let mut request = builder
            .body(Body::from(body.to_vec()))
            .expect("build request");
        let socket: SocketAddr = format!("{ip}:23456").parse().expect("socket addr");
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(socket));
        let response = self.app.clone().oneshot(request).await.expect("oneshot");
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "all v1 responses carry Cache-Control: no-store"
        );
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .expect("body bytes");
        let value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|e| panic!("JSON expected (status {status}, {e}): {bytes:?}"));
        (status, value)
    }
}

fn assert_error(body: &Value, code: &str, message: &str, retryable: bool) {
    assert_eq!(body["v"], 1, "envelope {body}");
    assert_eq!(body["error"]["code"], code, "code in {body}");
    assert_eq!(body["error"]["message"], message, "message in {body}");
    assert_eq!(body["error"]["retryable"], retryable, "retryable in {body}");
    assert_eq!(
        body["error"].as_object().unwrap().len(),
        3,
        "extra error fields: {body}"
    );
}

fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn assert_ivf_id(id: &str) {
    assert!(id.starts_with("ivf_"), "verificationId prefix: {id}");
    assert_eq!(id.len(), 4 + 64, "verificationId length: {id}");
    assert!(
        id[4..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
}

#[tokio::test]
async fn email_disabled_503_precedence_and_consume_counting() {
    let Some(env) = EmailEnv::start_with(|db, _| {
        InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
            SecretString::from(BOOTSTRAP_TOKEN),
            None,
            CODE_TTL,
            ACTIVATION_TTL,
        )
    })
    .await
    else {
        return;
    };

    let active = env.create_invite(BOOTSTRAP_TOKEN).await;
    let active_id = active["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Disabled returns exact 503 without committing any row or audit.
    let (status, body, cache) = env
        .post_real(
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": active_id, "email": " Guest@Example.com "})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 503);
    assert_eq!(cache, "no-store");
    assert_error(
        &body,
        "invitation_email_unavailable",
        "invitation email delivery is not configured",
        true,
    );

    let rows_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invitation_verifications")
        .fetch_one(env.database.pool())
        .await
        .unwrap();
    assert_eq!(
        rows_count, 0,
        "disabled 503 must not commit verification rows"
    );
    let audits: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_entries WHERE action = 'invitation.email.send'",
    )
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(audits, 0);

    // Status/input errors take precedence over disabled 503.
    for (body_bytes, expected_status, expected_code, expected_message, retryable) in [
        (
            b"{\"invitationId\":\"x\",\"email\":\"bad\"}".to_vec(),
            400,
            "invalid_request",
            "valid invitationId and email are required",
            false,
        ),
        (
            b"{}".to_vec(),
            400,
            "invalid_request",
            "valid invitationId and email are required",
            false,
        ),
        (
            b"null".to_vec(),
            400,
            "invalid_request",
            "valid invitationId and email are required",
            false,
        ),
        (
            b"{\"invitationId\":\"x\",\"email\":null}".to_vec(),
            400,
            "invalid_request",
            "valid invitationId and email are required",
            false,
        ),
        (
            b"{\"invitationId\":\"x\",\"email\":123}".to_vec(),
            400,
            "invalid_request",
            "invalid JSON request body",
            false,
        ),
        (
            b"{\"invitationId\":\"x\",\"email\":\"a@b.co\",\"extra\":1}".to_vec(),
            400,
            "invalid_request",
            "invalid JSON request body",
            false,
        ),
        (
            format!("{{\"invitationId\":\"{active_id}\",\"email\":\"a@b.co\"}} {{\"x\":1}}")
                .into_bytes(),
            400,
            "invalid_request",
            "request body must contain one JSON value",
            false,
        ),
        (
            format!("{{\"invitationId\":\"{active_id}\",\"email\":\"a@b.co\"}} junk").into_bytes(),
            400,
            "invalid_request",
            "invalid trailing JSON data",
            false,
        ),
        (
            json!({"invitationId": "inv_missing_xyz", "email": "a@b.co"})
                .to_string()
                .into_bytes(),
            400,
            "invitation_invalid",
            "invitation code is invalid",
            false,
        ),
    ] {
        let (status, body) = env
            .send_oneshot(
                "POST",
                "/v1/invitations/email-verifications",
                None,
                &body_bytes,
                "203.0.113.10",
            )
            .await;
        assert_eq!(status, expected_status, "body={body}");
        assert_error(&body, expected_code, expected_message, retryable);
    }

    let oversized = format!(
        "{{\"invitationId\":\"{active_id}\",\"email\":\"{}@b.co\"}}",
        "a".repeat(70_000)
    );
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            oversized.as_bytes(),
            "203.0.113.10",
        )
        .await;
    assert_eq!(status, 413);
    assert_error(
        &body,
        "payload_too_large",
        "request payload exceeds limit",
        false,
    );

    // Lifecycle status errors before 503.
    for (id, extra_sql, code, msg) in [
        (
            "inv_dis_rev",
            "revoked_at = now(), revoked_by = 'usr_owner'",
            "invitation_revoked",
            "invitation has been revoked",
        ),
        (
            "inv_dis_exp",
            "expires_at = now() - interval '1 minute'",
            "invitation_expired",
            "invitation has expired",
        ),
        (
            "inv_dis_used",
            "redeemed_at = now(), redeemed_by_user_id = 'usr_owner'",
            "invitation_used",
            "invitation has already been used",
        ),
    ] {
        sqlx::query(&format!(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at)
             VALUES ('{id}', $1, 'ABCD', 'usr_owner', now() - interval '1 hour', now() + interval '2 hour')"
        ))
        .bind(sha256_hex(&format!("hash-{id}")))
        .execute(env.database.pool())
        .await
        .unwrap();
        sqlx::query(&format!(
            "UPDATE invitations SET {extra_sql} WHERE id = '{id}'"
        ))
        .execute(env.database.pool())
        .await
        .unwrap();
        let (status, body) = env
            .send_oneshot(
                "POST",
                "/v1/invitations/email-verifications",
                None,
                json!({"invitationId": id, "email": "a@b.co"})
                    .to_string()
                    .as_bytes(),
                "203.0.113.11",
            )
            .await;
        assert_eq!(status, 409, "body={body}");
        assert_error(&body, code, msg, false);
    }

    // Consume limiter: 5 requests with 5 distinct emails from same IP all pass -> 6th is 429 (not 503).
    let ip_a = "198.51.100.201";
    for i in 1..=5 {
        let (status, body) = env
            .send_oneshot(
                "POST",
                "/v1/invitations/email-verifications",
                None,
                json!({"invitationId": active_id, "email": format!("count-{i}@example.com")})
                    .to_string()
                    .as_bytes(),
                ip_a,
            )
            .await;
        assert_eq!(status, 503, "attempt {i}: {body}");
        assert_eq!(body["error"]["code"], "invitation_email_unavailable");
    }
    // 6th request from ip_a with a previously-once-used email also proves short-circuit later.
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": active_id, "email": "count-1@example.com"})
                .to_string()
                .as_bytes(),
            ip_a,
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "rate_limited",
        "too many verification emails; try again later",
        false,
    );

    // Per-email consume limit works across different source IPs; blocked IP above did not consume email key on 6th.
    for i in 1..=4 {
        let ip = format!("198.51.100.20{}", i + 1);
        let (status, _) = env
            .send_oneshot(
                "POST",
                "/v1/invitations/email-verifications",
                None,
                json!({"invitationId": active_id, "email": "count-1@example.com"})
                    .to_string()
                    .as_bytes(),
                &ip,
            )
            .await;
        assert_eq!(
            status, 503,
            "cross-IP email consume attempt {i} should pass consume"
        );
    }
    // email key now has 5 failures -> next request from another fresh IP gets 429.
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": active_id, "email": "count-1@example.com"})
                .to_string()
                .as_bytes(),
            "198.51.100.220",
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "rate_limited",
        "too many verification emails; try again later",
        false,
    );

    env.cleanup().await;
}

#[tokio::test]
async fn email_fake_sender_persistence_happy_path_resend_and_audit() {
    let Some((env, sender)) = EmailEnv::start_recording().await else {
        return;
    };

    let created = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv_id = created["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Send with an Authorization header present: public route ignores it and audit actor is anonymous.
    let (status, body, cache) = env
        .post_real(
            "/v1/invitations/email-verifications",
            Some(BOOTSTRAP_TOKEN),
            json!({"invitationId": inv_id, "email": "  Guest@Example.COM "})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(cache, "no-store");
    let obj = body.as_object().unwrap();
    assert_eq!(obj.len(), 4, "create email response keys: {body}");
    let vid = body["verificationId"].as_str().unwrap().to_owned();
    assert_ivf_id(&vid);
    assert_eq!(body["email"], "guest@example.com");
    assert_eq!(body["resendAfterSeconds"], 60);
    let expires_at_text = body["expiresAt"].as_str().unwrap();

    assert_eq!(sender.sent.lock().unwrap().len(), 1);
    let (sent_email, sent_code, sent_expiry) = sender.sent.lock().unwrap()[0].clone();
    assert_eq!(sent_email, "guest@example.com");
    assert_eq!(sent_code.len(), 6);
    assert!(sent_code.bytes().all(|b| b.is_ascii_digit()));

    // DB persistence: code_hash is HMAC hex (not raw SHA-256), fresh NULL columns, expiry matches TTL.
    let row = sqlx::query(
        "SELECT code_hash, code_expires_at, last_sent_at, failed_attempts, activation_token_hash,
                activation_expires_at, verified_at, consumed_at, activation_request_id,
                activation_request_hash, activated_user_id
         FROM invitation_verifications WHERE id = $1",
    )
    .bind(&vid)
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    let code_hash: String = row.get(0);
    assert_eq!(code_hash.len(), 64);
    assert_ne!(
        code_hash,
        sha256_hex(&sent_code),
        "code_hash must be HMAC-keyed, not bare SHA-256"
    );
    let db_expires: OffsetDateTime = row.get(1);
    let db_last_sent: OffsetDateTime = row.get(2);
    assert_eq!(db_expires - db_last_sent, CODE_TTL);
    let parsed_expiry = time::OffsetDateTime::parse(
        expires_at_text,
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    assert_eq!(
        parsed_expiry, db_expires,
        "response expiresAt equals DB code_expires_at"
    );
    assert_eq!(sent_expiry, db_expires);
    let failed_attempts: i64 = row.get(3);
    assert_eq!(failed_attempts, 0);
    // Explicit column NULL checks with typed reads (Option<String> / Option<OffsetDateTime>).
    assert!(
        row.get::<Option<String>, _>(4).is_none(),
        "activation_token_hash NULL on create"
    );
    assert!(row.get::<Option<OffsetDateTime>, _>(5).is_none());
    assert!(row.get::<Option<OffsetDateTime>, _>(6).is_none());
    assert!(row.get::<Option<OffsetDateTime>, _>(7).is_none());
    assert!(row.get::<Option<String>, _>(8).is_none());
    assert!(
        row.get::<Option<String>, _>(9).is_none(),
        "activation_request_hash NULL on insert (Go omits unset field)"
    );
    assert!(
        row.get::<Option<String>, _>(10).is_none(),
        "activated_user_id NULL on insert"
    );

    // Audit row for success: anonymous actor, details only invitationId, no code.
    let audit_rows = sqlx::query(
        "SELECT actor, result, error_code, request_id, source_ip, details FROM audit_entries WHERE action = 'invitation.email.send'",
    )
    .fetch_all(env.database.pool())
    .await
    .unwrap();
    assert_eq!(audit_rows.len(), 1);
    assert_eq!(audit_rows[0].get::<String, _>(0), "anonymous");
    assert_eq!(audit_rows[0].get::<String, _>(1), "success");
    assert!(audit_rows[0].get::<Option<String>, _>(2).is_none());
    assert!(audit_rows[0].get::<Option<String>, _>(3).is_none());
    assert!(audit_rows[0].get::<Option<String>, _>(4).is_some());
    let details_raw = String::from_utf8(audit_rows[0].get::<Vec<u8>, _>(5)).unwrap();
    assert!(!details_raw.contains(&sent_code));
    assert_eq!(
        serde_json::from_str::<Value>(&details_raw).unwrap(),
        json!({"invitationId": inv_id})
    );

    // Cooldown resend within 60s -> exact 429 "too many verification attempts; try again later" (fresh IP to avoid consume budget).
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "guest@example.com"})
                .to_string()
                .as_bytes(),
            "203.0.113.30",
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "rate_limited",
        "too many verification attempts; try again later",
        false,
    );
    assert_eq!(sender.sent.lock().unwrap().len(), 1);

    // Existing user email -> 409 conflict, no row and no email sent.
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": " OWNER@example.test "})
                .to_string()
                .as_bytes(),
            "203.0.113.31",
        )
        .await;
    assert_eq!(status, 409);
    assert_error(&body, "conflict", "email is already registered", false);
    assert_eq!(sender.sent.lock().unwrap().len(), 1);
    let owner_rows: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM invitation_verifications WHERE email = 'owner@example.test'",
    )
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(owner_rows, 0);

    // Confirm once to populate activation_token_hash/verified_at, then age last_sent_at and resend:
    // same verificationId, failed_attempts=0, activation fields cleared, new code replaces old code hash.
    let confirm_ok = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": sent_code}).to_string().as_bytes(),
            "203.0.113.32",
        )
        .await;
    assert_eq!(confirm_ok.0, 200, "confirm body={}", confirm_ok.1);

    sqlx::query("UPDATE invitation_verifications SET failed_attempts = 4, last_sent_at = now() - interval '61 seconds' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();

    let (status, resent) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "GUEST@example.com"})
                .to_string()
                .as_bytes(),
            "203.0.113.33",
        )
        .await;
    assert_eq!(status, 201, "resend body={resent}");
    assert_eq!(
        resent["verificationId"], vid,
        "same (inv, email) resend keeps fixed HMAC id"
    );
    assert_eq!(resent["email"], "guest@example.com");

    let row_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invitation_verifications WHERE invitation_id = $1 AND email = 'guest@example.com'")
        .bind(&inv_id)
        .fetch_one(env.database.pool())
        .await
        .unwrap();
    assert_eq!(row_count, 1, "resend updates single row per (inv,email)");

    let row = sqlx::query(
        "SELECT failed_attempts, activation_token_hash, verified_at, activation_expires_at, activation_request_id, code_expires_at
         FROM invitation_verifications WHERE id = $1",
    )
    .bind(&vid)
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(row.get::<i64, _>(0), 0, "resend resets failed_attempts");
    assert!(
        row.get::<Option<String>, _>(1).is_none(),
        "resend clears activation_token_hash"
    );
    assert!(
        row.get::<Option<OffsetDateTime>, _>(2).is_none(),
        "resend clears verified_at"
    );
    assert!(
        row.get::<Option<OffsetDateTime>, _>(3).is_none(),
        "resend clears activation_expires_at"
    );
    assert!(
        row.get::<Option<String>, _>(4).is_none(),
        "resend clears activation_request_id"
    );
    let _ = row.get::<OffsetDateTime, _>(5);

    let sent_now = sender.sent.lock().unwrap().clone();
    assert_eq!(sent_now.len(), 2);
    let new_code = sent_now[1].1.clone();
    // Confirm with NEW code succeeds (old token already cleared, new code_hash persisted).
    let (status, confirm_body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": new_code}).to_string().as_bytes(),
            "203.0.113.34",
        )
        .await;
    assert_eq!(status, 200, "new code confirm body={confirm_body}");

    // Resend clears prior verified/activation token so activate-like DB precondition (verified_at) is reset.
    sqlx::query("UPDATE invitation_verifications SET last_sent_at = now() - interval '61 seconds' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();
    // Verify new code still works after clearing activation token by a subsequent confirm when not consumed.
    // (Invite not redeemed, so new confirm with same new_code succeeds and rotates token.)

    // Verify plaintext secrets never persisted anywhere in audit_entries or invitation_verifications.
    let all_audits: String = sqlx::query_scalar::<_, String>(
        "SELECT COALESCE(string_agg(COALESCE(details::text, '') || actor || action || COALESCE(error_code, ''), ' '), '') FROM audit_entries",
    )
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert!(!all_audits.contains(&sent_code));
    assert!(!all_audits.contains(&new_code));
    assert!(!all_audits.contains(&confirm_body["activationToken"].as_str().unwrap().to_owned()));

    env.cleanup().await;
}

#[tokio::test]
async fn confirm_status_order_attempts_committed_lock_rotation_and_ip_limiter() {
    let Some((env, sender)) = EmailEnv::start_recording().await else {
        return;
    };

    let created = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv_id = created["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (_, sent_body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "conf@example.com"})
                .to_string()
                .as_bytes(),
            "10.20.0.1",
        )
        .await;
    let vid = sent_body["verificationId"].as_str().unwrap().to_owned();
    let code = sender.sent.lock().unwrap().last().unwrap().1.clone();
    let wrong = if code == "000000" {
        "111111".to_owned()
    } else {
        "000000".to_owned()
    };

    // Format validation precedes limiter and store: 7 bad attempts from one IP never block.
    for _ in 0..7 {
        let (status, body) = env
            .send_oneshot(
                "POST",
                &format!("/v1/invitations/email-verifications/{vid}/confirm"),
                None,
                json!({"code": "12345"}).to_string().as_bytes(),
                "10.20.1.1",
            )
            .await;
        assert_eq!(status, 400);
        assert_error(
            &body,
            "invalid_request",
            "valid verificationId and six-digit code are required",
            false,
        );
    }
    for bad_body in [
        b"{}".to_vec(),
        b"null".to_vec(),
        b"{\"code\":null}".to_vec(),
    ] {
        let (status, body) = env
            .send_oneshot(
                "POST",
                &format!("/v1/invitations/email-verifications/{vid}/confirm"),
                None,
                &bad_body,
                "10.20.1.1",
            )
            .await;
        assert_eq!(status, 400);
        assert_error(
            &body,
            "invalid_request",
            "valid verificationId and six-digit code are required",
            false,
        );
    }
    for bad_body in [
        b"{\"code\":123456}".to_vec(),
        b"{\"code\":true}".to_vec(),
        b"{".to_vec(),
        b"{\"code\":\"123456\",\"extra\":1}".to_vec(),
    ] {
        let (status, body) = env
            .send_oneshot(
                "POST",
                &format!("/v1/invitations/email-verifications/{vid}/confirm"),
                None,
                &bad_body,
                "10.20.1.1",
            )
            .await;
        assert_eq!(status, 400);
        assert_error(&body, "invalid_request", "invalid JSON request body", false);
    }
    // Invalid path verificationId: malformed JSON wins first, valid JSON gives path/code message.
    let long_id = "x".repeat(129);
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{long_id}/confirm"),
            None,
            b"{",
            "10.20.1.2",
        )
        .await;
    assert_eq!(status, 400);
    assert_error(&body, "invalid_request", "invalid JSON request body", false);
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{long_id}/confirm"),
            None,
            b"{\"code\":\"123456\"}",
            "10.20.1.2",
        )
        .await;
    assert_eq!(status, 400);
    assert_error(
        &body,
        "invalid_request",
        "valid verificationId and six-digit code are required",
        false,
    );

    // Unknown verificationId -> email_verification_invalid (not invitation_invalid); 5 from one IP block 6th with rate_limited.
    for attempt in 1..=5 {
        let (status, body) = env
            .send_oneshot(
                "POST",
                "/v1/invitations/email-verifications/ivf_unknown_xyz/confirm",
                None,
                b"{\"code\":\"123456\"}",
                "10.20.9.9",
            )
            .await;
        assert_eq!(status, 400, "attempt {attempt} {body}");
        assert_error(
            &body,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        );
    }
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": code}).to_string().as_bytes(),
            "10.20.9.9",
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "rate_limited",
        "too many verification attempts; try again later",
        false,
    );

    // Wrong attempts persist in DB across separate transactions and source IPs.
    for attempt in 1..=5 {
        let ip = format!("10.20.2.{attempt}");
        let (status, body) = env
            .send_oneshot(
                "POST",
                &format!("/v1/invitations/email-verifications/{vid}/confirm"),
                None,
                json!({"code": wrong}).to_string().as_bytes(),
                &ip,
            )
            .await;
        assert_eq!(status, 400, "wrong attempt {attempt} {body}");
        assert_error(
            &body,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        );
        let db_attempts: i64 = sqlx::query_scalar(
            "SELECT failed_attempts FROM invitation_verifications WHERE id = $1",
        )
        .bind(&vid)
        .fetch_one(env.database.pool())
        .await
        .unwrap();
        assert_eq!(
            db_attempts, attempt as i64,
            "failed_attempts committed at step {attempt}"
        );
    }

    // 6th from fresh IP with CORRECT code hits failed_attempts >= 5 lock -> email_verification_attempts_exceeded.
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": code}).to_string().as_bytes(),
            "10.20.2.99",
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "email_verification_attempts_exceeded",
        "too many verification attempts; request a new code",
        false,
    );

    // Check order: attempts lock (>=5) beats code expiry -> set code_expires_at past and confirm still returns attempts lock.
    sqlx::query("UPDATE invitation_verifications SET code_expires_at = now() - interval '1 minute' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": wrong}).to_string().as_bytes(),
            "10.20.2.100",
        )
        .await;
    assert_eq!(status, 429);
    assert_error(
        &body,
        "email_verification_attempts_exceeded",
        "too many verification attempts; request a new code",
        false,
    );

    // Resend after cooldown resets failed_attempts; now expiry beats wrong code without incrementing attempts.
    sqlx::query("UPDATE invitation_verifications SET last_sent_at = now() - interval '61 seconds', code_expires_at = now() + interval '15 minutes' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, resent) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "conf@example.com"})
                .to_string()
                .as_bytes(),
            "10.20.3.1",
        )
        .await;
    assert_eq!(status, 201, "resend {resent}");
    let code2 = sender.sent.lock().unwrap().last().unwrap().1.clone();

    // Set code expired with failed_attempts=0 and wrong code -> email_verification_expired, failed_attempts stays 0.
    sqlx::query("UPDATE invitation_verifications SET code_expires_at = now() - interval '1 second' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": wrong}).to_string().as_bytes(),
            "10.20.3.2",
        )
        .await;
    assert_eq!(status, 409);
    assert_error(
        &body,
        "email_verification_expired",
        "email verification code has expired",
        false,
    );
    let db_attempts: i64 =
        sqlx::query_scalar("SELECT failed_attempts FROM invitation_verifications WHERE id = $1")
            .bind(&vid)
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert_eq!(
        db_attempts, 0,
        "expired rejection must not increment failed_attempts"
    );

    // Resend again for clean active code; verify rotation and single-IP confirm success reset.
    sqlx::query("UPDATE invitation_verifications SET last_sent_at = now() - interval '61 seconds', code_expires_at = now() + interval '15 minutes' WHERE id = $1")
        .bind(&vid)
        .execute(env.database.pool())
        .await
        .unwrap();
    env.send_oneshot(
        "POST",
        "/v1/invitations/email-verifications",
        None,
        json!({"invitationId": inv_id, "email": "conf@example.com"})
            .to_string()
            .as_bytes(),
        "10.20.3.3",
    )
    .await;
    let good_code = sender.sent.lock().unwrap().last().unwrap().1.clone();
    let _ = code2;

    let ip = "10.20.4.1";
    // 2 wrong then success clears both DB attempts and IP confirm failures.
    for _ in 0..2 {
        env.send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": wrong}).to_string().as_bytes(),
            ip,
        )
        .await;
    }
    let (status, first_ok) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": good_code}).to_string().as_bytes(),
            ip,
        )
        .await;
    assert_eq!(status, 200, "confirm {first_ok}");
    assert_eq!(first_ok.as_object().unwrap().len(), 4);
    assert_eq!(first_ok["invitationId"], inv_id);
    assert_eq!(first_ok["email"], "conf@example.com");
    let token1 = first_ok["activationToken"].as_str().unwrap().to_owned();
    assert!(token1.starts_with("iva_") && token1.len() == 47);
    let expires_str = first_ok["expiresAt"].as_str().unwrap();

    let row = sqlx::query("SELECT activation_token_hash, activation_expires_at, failed_attempts, verified_at, last_sent_at, code_expires_at FROM invitation_verifications WHERE id = $1")
        .bind(&vid)
        .fetch_one(env.database.pool())
        .await
        .unwrap();
    assert_eq!(
        row.get::<Option<String>, _>(0).unwrap(),
        sha256_hex(&token1)
    );
    let db_act_exp: OffsetDateTime = row.get(1);
    let parsed_act_exp =
        OffsetDateTime::parse(expires_str, &time::format_description::well_known::Rfc3339).unwrap();
    assert_eq!(
        db_act_exp, parsed_act_exp,
        "confirm response expiresAt is activation token expiry, not code expiry"
    );
    assert_eq!(
        row.get::<i64, _>(2),
        0,
        "successful confirm resets failed_attempts"
    );
    assert!(
        row.get::<Option<OffsetDateTime>, _>(3).is_some(),
        "verified_at set"
    );
    assert_ne!(
        db_act_exp - row.get::<OffsetDateTime, _>(4),
        CODE_TTL,
        "activation expiry uses activation TTL (20m), distinct from code TTL (15m)"
    );

    // 4 wrong from same IP after success -> all 400 (proves IP confirm failures were reset by success).
    for _ in 0..4 {
        let (status, body) = env
            .send_oneshot(
                "POST",
                &format!("/v1/invitations/email-verifications/{vid}/confirm"),
                None,
                json!({"code": wrong}).to_string().as_bytes(),
                ip,
            )
            .await;
        assert_eq!(
            status, 400,
            "post-success wrong attempt should be 400, got {status} {body}"
        );
        assert_error(
            &body,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        );
    }

    // Re-confirm with correct code rotates token and replaces activation_token_hash.
    let (status, second_ok) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": good_code}).to_string().as_bytes(),
            ip,
        )
        .await;
    assert_eq!(status, 200, "re-confirm {second_ok}");
    let token2 = second_ok["activationToken"].as_str().unwrap().to_owned();
    assert_ne!(token1, token2, "confirm rotates activationToken");
    let db_hash: String = sqlx::query_scalar(
        "SELECT activation_token_hash FROM invitation_verifications WHERE id = $1",
    )
    .bind(&vid)
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(db_hash, sha256_hex(&token2));
    assert_ne!(db_hash, sha256_hex(&token1));
    // Old token hash removed (unique index not holding stale token).
    let old_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM invitation_verifications WHERE activation_token_hash = $1",
    )
    .bind(sha256_hex(&token1))
    .fetch_one(env.database.pool())
    .await
    .unwrap();
    assert_eq!(old_count, 0);

    // Invitation lifecycle precedence on confirm: revoked > expired, redeemed > revoked.
    let inv2 = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv2_id = inv2["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (_, body2) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv2_id, "email": "life@example.com"})
                .to_string()
                .as_bytes(),
            "10.20.5.1",
        )
        .await;
    let vid2 = body2["verificationId"].as_str().unwrap().to_owned();
    sqlx::query("UPDATE invitations SET expires_at = now() - interval '2 minute', revoked_at = now(), revoked_by = 'usr_owner' WHERE id = $1")
        .bind(&inv2_id)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid2}/confirm"),
            None,
            b"{\"code\":\"999999\"}",
            "10.20.5.2",
        )
        .await;
    assert_eq!(status, 409, "revoked beats expired on confirm: {body}");
    assert_error(
        &body,
        "invitation_revoked",
        "invitation has been revoked",
        false,
    );

    sqlx::query("UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_owner' WHERE id = $1")
        .bind(&inv2_id)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid2}/confirm"),
            None,
            b"{\"code\":\"999999\"}",
            "10.20.5.3",
        )
        .await;
    assert_eq!(status, 409, "redeemed beats revoked on confirm: {body}");
    assert_error(
        &body,
        "invitation_used",
        "invitation has already been used",
        false,
    );

    // consumed_at on verification (invitation active) beats wrong code with invitation_used.
    let inv3 = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv3_id = inv3["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (_, body3) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv3_id, "email": "cons@example.com"})
                .to_string()
                .as_bytes(),
            "10.20.6.1",
        )
        .await;
    let vid3 = body3["verificationId"].as_str().unwrap().to_owned();
    sqlx::query("UPDATE invitation_verifications SET consumed_at = now() WHERE id = $1")
        .bind(&vid3)
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, body) = env
        .send_oneshot(
            "POST",
            &format!("/v1/invitations/email-verifications/{vid3}/confirm"),
            None,
            b"{\"code\":\"999999\"}",
            "10.20.6.2",
        )
        .await;
    assert_eq!(status, 409, "consumed_at beats wrong code: {body}");
    assert_error(
        &body,
        "invitation_used",
        "invitation has already been used",
        false,
    );

    env.cleanup().await;
}

#[tokio::test]
async fn real_smtp_sender_failure_503_commits_db_and_triggers_cooldown_and_error_audit() {
    // Reserve an unused port then close it so TCP connect is refused immediately.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_addr = listener.local_addr().unwrap();
    drop(listener);
    // Ensure truly closed.
    let _ = TcpStream::connect(closed_addr).await;

    let sender = SmtpInvitationEmailSender::new(
        dsh_connect_infrastructure::invitation_email::SmtpEmailConfig {
            address: closed_addr.to_string(),
            username: "smtp-user".to_owned(),
            password: SecretString::from("smtp-password-secret"),
            from: "invitations@example.com".to_owned(),
            tls_mode: "off".to_owned(),
            timeout: std::time::Duration::from_secs(2),
        },
    )
    .unwrap();
    let sender_arc: Arc<dyn InvitationEmailSender> = Arc::new(sender);

    let Some(env) = EmailEnv::start_with(move |db, _| {
        InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
            SecretString::from(BOOTSTRAP_TOKEN),
            Some(sender_arc),
            CODE_TTL,
            ACTIVATION_TTL,
        )
    })
    .await
    else {
        return;
    };

    let created = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv_id = created["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();

    let (status, body, cache) = env
        .post_real(
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": " FailCase@Example.com "})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(cache, "no-store");
    assert_error(
        &body,
        "invitation_email_failed",
        "could not deliver verification email; try again",
        true,
    );
    assert!(!body.to_string().contains("smtp-password-secret"));

    // DB row was committed even though SMTP delivery failed.
    let row = sqlx::query("SELECT id, email, code_hash, failed_attempts FROM invitation_verifications WHERE invitation_id = $1 AND email = 'failcase@example.com'")
        .bind(&inv_id)
        .fetch_one(env.database.pool())
        .await
        .expect("committed verification row after SMTP failure");
    let vid: String = row.get(0);
    assert_ivf_id(&vid);
    let stored_hash: String = row.get(2);
    assert_eq!(stored_hash.len(), 64);

    // Immediate resend hits 60s DB cooldown (proving committed last_sent_at) from a fresh IP (avoid consume budget).
    let (status, body) = env
        .send_oneshot(
            "POST",
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "failcase@example.com"})
                .to_string()
                .as_bytes(),
            "192.0.2.50",
        )
        .await;
    assert_eq!(
        status, 429,
        "immediate resend after failed SMTP should hit DB cooldown: {body}"
    );
    assert_error(
        &body,
        "rate_limited",
        "too many verification attempts; try again later",
        false,
    );

    // Error audit written with code invitation_email_failed and no secrets.
    let audit_rows = sqlx::query("SELECT actor, result, error_code, details FROM audit_entries WHERE action = 'invitation.email.send'")
        .fetch_all(env.database.pool())
        .await
        .unwrap();
    assert_eq!(audit_rows.len(), 1);
    assert_eq!(audit_rows[0].get::<String, _>(0), "anonymous");
    assert_eq!(audit_rows[0].get::<String, _>(1), "error");
    assert_eq!(
        audit_rows[0].get::<Option<String>, _>(2).as_deref(),
        Some("invitation_email_failed")
    );
    let details: Value = serde_json::from_slice(&audit_rows[0].get::<Vec<u8>, _>(3)).unwrap();
    assert_eq!(details, json!({"invitationId": inv_id}));

    // Also verify SMTP-level rejection (550 MAIL) through real SmtpInvitationEmailSender yields same 503 + DB commit + error audit.
    let mut behavior = FakeSmtpBehavior::plain();
    behavior.fail_on = Some("MAIL".to_owned());
    let smtp_server = FakeSmtpServer::start(behavior).await;
    let smtp_sender = SmtpInvitationEmailSender::new(
        dsh_connect_infrastructure::invitation_email::SmtpEmailConfig {
            address: smtp_server.address.clone(),
            username: String::new(),
            password: SecretString::from(""),
            from: "invitations@example.com".to_owned(),
            tls_mode: "off".to_owned(),
            timeout: std::time::Duration::from_secs(3),
        },
    )
    .unwrap();
    let smtp_arc: Arc<dyn InvitationEmailSender> = Arc::new(smtp_sender);

    let Some(env2) = EmailEnv::start_with(move |db, _| {
        InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
            SecretString::from(BOOTSTRAP_TOKEN),
            Some(smtp_arc),
            CODE_TTL,
            ACTIVATION_TTL,
        )
    })
    .await
    else {
        env.cleanup().await;
        return;
    };
    let created2 = env2.create_invite(BOOTSTRAP_TOKEN).await;
    let inv2_id = created2["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body, _) = env2
        .post_real(
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv2_id, "email": "smtp550@example.com"})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 503);
    assert_error(
        &body,
        "invitation_email_failed",
        "could not deliver verification email; try again",
        true,
    );
    let count2: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM invitation_verifications WHERE invitation_id = $1",
    )
    .bind(&inv2_id)
    .fetch_one(env2.database.pool())
    .await
    .unwrap();
    assert_eq!(count2, 1, "SMTP 550 failure also commits row");

    env.cleanup().await;
    env2.cleanup().await;
}

#[tokio::test]
async fn end_to_end_http_with_real_smtp_off_and_starttls_delivers_and_confirms() {
    // Plain SMTP mode with real SmtpInvitationEmailSender against fake server.
    let smtp_plain = FakeSmtpServer::start(FakeSmtpBehavior::plain()).await;
    let sender_plain = SmtpInvitationEmailSender::new(
        dsh_connect_infrastructure::invitation_email::SmtpEmailConfig {
            address: smtp_plain.address.clone(),
            username: String::new(),
            password: SecretString::from(""),
            from: "invitations@example.com".to_owned(),
            tls_mode: "off".to_owned(),
            timeout: std::time::Duration::from_secs(5),
        },
    )
    .unwrap();
    let arc_plain: Arc<dyn InvitationEmailSender> = Arc::new(sender_plain);

    let Some(env) = EmailEnv::start_with(move |db, _| {
        InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
            SecretString::from(BOOTSTRAP_TOKEN),
            Some(arc_plain),
            CODE_TTL,
            ACTIVATION_TTL,
        )
    })
    .await
    else {
        return;
    };
    let created = env.create_invite(BOOTSTRAP_TOKEN).await;
    let inv_id = created["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body, _) = env
        .post_real(
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_id, "email": "E2E@Example.com"})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["email"], "e2e@example.com");
    let vid = body["verificationId"].as_str().unwrap().to_owned();
    let mail = smtp_plain.last_email().unwrap();
    assert_eq!(mail.recipient, "e2e@example.com");
    let code = extract_six_digit_code(&mail.raw);
    assert!(decode_message_body(&mail.raw).contains("邀请验证码"));

    // Confirm with code delivered over real SMTP -> 200 + activation token.
    let (status, confirmed, _) = env
        .post_real(
            &format!("/v1/invitations/email-verifications/{vid}/confirm"),
            None,
            json!({"code": code}).to_string().as_bytes(),
        )
        .await;
    assert_eq!(status, 200, "confirm body={confirmed}");
    assert_eq!(confirmed["invitationId"], inv_id);
    assert_eq!(confirmed["email"], "e2e@example.com");
    assert!(
        confirmed["activationToken"]
            .as_str()
            .unwrap()
            .starts_with("iva_")
    );

    env.cleanup().await;

    // Now STARTTLS + AUTH end-to-end through HTTP and PG.
    let mut behavior = FakeSmtpBehavior::starttls();
    behavior.username = "smtp-user".to_owned();
    behavior.password = "smtp-password".to_owned();
    behavior.require_auth = true;
    let smtp_tls = FakeSmtpServer::start(behavior).await;
    let smtp_cfg = dsh_connect_infrastructure::invitation_email::SmtpEmailConfig {
        address: smtp_tls.address.clone(),
        username: "smtp-user".to_owned(),
        password: SecretString::from("smtp-password"),
        from: "invitations@example.com".to_owned(),
        tls_mode: "starttls".to_owned(),
        timeout: std::time::Duration::from_secs(5),
    };
    let sender_tls =
        SmtpInvitationEmailSender::with_extra_root_certificates(smtp_cfg, &[test_cert_der()])
            .unwrap();
    let arc_tls: Arc<dyn InvitationEmailSender> = Arc::new(sender_tls);
    let Some(env_tls) = EmailEnv::start_with(move |db, _| {
        InvitationService::new(Arc::new(PgInvitationStore::new(db))).with_email_delivery(
            SecretString::from(BOOTSTRAP_TOKEN),
            Some(arc_tls),
            CODE_TTL,
            ACTIVATION_TTL,
        )
    })
    .await
    else {
        return;
    };
    let created_tls = env_tls.create_invite(BOOTSTRAP_TOKEN).await;
    let inv_tls_id = created_tls["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body, _) = env_tls
        .post_real(
            "/v1/invitations/email-verifications",
            None,
            json!({"invitationId": inv_tls_id, "email": "tlsuser@example.com"})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, 201, "STARTTLS send through HTTP: {body}");
    let mail_tls = smtp_tls.last_email().unwrap();
    assert!(mail_tls.tls_active && mail_tls.authenticated);
    let code_tls = extract_six_digit_code(&mail_tls.raw);
    let vid_tls = body["verificationId"].as_str().unwrap();
    let (status, confirmed_tls, _) = env_tls
        .post_real(
            &format!("/v1/invitations/email-verifications/{vid_tls}/confirm"),
            None,
            json!({"code": code_tls}).to_string().as_bytes(),
        )
        .await;
    assert_eq!(status, 200, "confirm after STARTTLS send: {confirmed_tls}");
    assert!(smtp_tls.protocol_error_log().is_empty());

    env_tls.cleanup().await;
}
