use std::{net::SocketAddr, sync::Arc};

use axum::{Router, body::Body, http::StatusCode};
use dsh_connect_adapter::invitation::invitation_router;
use dsh_connect_app::{AdminService, InvitationService};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, invitation::PgInvitationStore, postgres::PgDatabase,
};
use secrecy::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::Row;
use tokio::net::TcpListener;
use tower::ServiceExt;

mod support;
use support::{TestDatabase, configured_postgres};

const BOOTSTRAP_TOKEN: &str = "inv-test-bootstrap-token-0123456789";

struct InvitationEnv {
    test: TestDatabase,
    database: PgDatabase,
    app: Router,
    base_url: String,
    server: tokio::task::JoinHandle<()>,
    http: reqwest::Client,
}

impl InvitationEnv {
    async fn start() -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate baseline");
        seed_users_and_sessions(&database).await;

        let admin_store = PgAdminStore::new(database.clone());
        let admin = AdminService::new_with_bootstrap(
            Arc::new(admin_store),
            SecretString::from(BOOTSTRAP_TOKEN),
        );
        let service = InvitationService::new(Arc::new(PgInvitationStore::new(database.clone())));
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
            .expect("serve invitations");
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

    async fn cleanup(self) {
        self.server.abort();
        let _ = self.server.await;
        self.database.close().await;
        self.test.cleanup().await;
    }

    async fn post(&self, path: &str, token: Option<&str>, body: &[u8]) -> (StatusCode, Value) {
        let mut request = self.http.post(format!("{}{}", self.base_url, path));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        let response = request
            .header("Content-Type", "application/json")
            .body(body.to_vec())
            .send()
            .await
            .expect("HTTP request");
        let status = response.status();
        let bytes = response.bytes().await.expect("response bytes");
        let value = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            panic!("expected JSON (status {status}, err {error}): {bytes:?}")
        });
        (status, value)
    }

    async fn get(&self, path: &str, token: Option<&str>) -> (StatusCode, Value) {
        let mut request = self.http.get(format!("{}{}", self.base_url, path));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.expect("HTTP GET");
        let status = response.status();
        (status, response.json().await.expect("JSON body"))
    }

    async fn create_invitation(&self, token: &str, payload: Value) -> Value {
        let (status, body) = self
            .post(
                "/v1/admin/invitations",
                Some(token),
                payload.to_string().as_bytes(),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "create body={body}");
        assert!(body.get("codeHash").is_none());
        assert!(body["invitation"].get("codeHash").is_none());
        assert!(body["invitation"].get("code").is_none());
        assert_eq!(body.as_object().expect("object").len(), 2);
        body
    }
}

async fn seed_users_and_sessions(database: &PgDatabase) {
    let password_hash =
        bcrypt::hash("invitation-password-1", bcrypt::DEFAULT_COST).expect("bcrypt hash");
    for (id, email, name, role, status) in [
        (
            "usr_owner",
            "owner@example.test",
            "Owner",
            "owner",
            "active",
        ),
        (
            "usr_admin",
            "admin@example.test",
            "Admin",
            "admin",
            "active",
        ),
        (
            "usr_auditor",
            "auditor@example.test",
            "Auditor",
            "auditor",
            "active",
        ),
        (
            "usr_member",
            "member@example.test",
            "Member",
            "member",
            "active",
        ),
        (
            "usr_disabled",
            "disabled@example.test",
            "Disabled",
            "admin",
            "disabled",
        ),
    ] {
        sqlx::query(
            "INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,now(),now())",
        )
        .bind(id)
        .bind(email)
        .bind(name)
        .bind(&password_hash)
        .bind(role)
        .bind(status)
        .execute(database.pool())
        .await
        .expect("seed user");
    }
    for (token, user_id) in [
        ("owner-session-token", "usr_owner"),
        ("admin-session-token", "usr_admin"),
        ("auditor-session-token", "usr_auditor"),
        ("member-session-token", "usr_member"),
        ("disabled-session-token", "usr_disabled"),
    ] {
        sqlx::query(
            "INSERT INTO admin_sessions (id, token_hash, user_id, created_at, expires_at)
             VALUES ($1, $2, $3, now() - interval '1 minute', now() + interval '1 hour')",
        )
        .bind(format!("ses_{user_id}"))
        .bind(token_hash(token))
        .bind(user_id)
        .execute(database.pool())
        .await
        .expect("seed session");
    }
    // Revoked session must not authenticate.
    sqlx::query(
        "INSERT INTO admin_sessions (id, token_hash, user_id, created_at, expires_at, revoked_at)
         VALUES ('ses_revoked', $1, 'usr_owner', now() - interval '1 minute', now() + interval '1 hour', now())",
    )
    .bind(token_hash("revoked-session-token"))
    .execute(database.pool())
    .await
    .expect("seed revoked session");
}

async fn call_oneshot(
    app: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<&[u8]>,
    source_ip: &str,
) -> (StatusCode, Value) {
    let mut builder = axum::http::Request::builder()
        .method(method)
        .uri(uri)
        .header("Content-Type", "application/json");
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    let mut request = builder
        .body(Body::from(body.unwrap_or(&[]).to_vec()))
        .expect("request");
    let socket: SocketAddr = format!("{source_ip}:45678").parse().expect("socket addr");
    request
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(socket));
    let response = app
        .clone()
        .oneshot(request)
        .await
        .expect("oneshot response");
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .expect("body bytes");
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|error| panic!("JSON expected (status {status}, {error}): {bytes:?}"));
    (status, value)
}

fn assert_api_error(body: &Value, code: &str, message: &str, retryable: bool) {
    assert_eq!(body["v"], 1, "envelope version: {body}");
    assert_eq!(body["error"]["code"], code, "code in {body}");
    assert_eq!(body["error"]["message"], message, "message in {body}");
    assert_eq!(body["error"]["retryable"], retryable, "retryable in {body}");
    let keys: Vec<_> = body["error"]
        .as_object()
        .expect("error object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys.len(), 3, "unexpected error fields: {body}");
}

fn assert_valid_dshc_code(code: &str) -> String {
    assert!(code.starts_with("DSHC-"), "prefix: {code}");
    assert_eq!(code.len(), 34, "code length: {code}");
    let groups: Vec<&str> = code.split('-').collect();
    assert_eq!(groups.len(), 7, "groups: {code}");
    assert_eq!(groups[0], "DSHC");
    for group in &groups[1..] {
        assert_eq!(group.len(), 4, "group: {code}");
        assert!(
            group
                .bytes()
                .all(|b| b.is_ascii_uppercase() || (b'2'..=b'7').contains(&b)),
            "charset: {code}"
        );
    }
    code[code.len() - 4..].to_owned()
}

fn token_hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

#[tokio::test]
async fn invitation_admin_rbac_strict_json_created_by_and_audit() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    // Unauthenticated callers are rejected before body or ID validation.
    let (status, body) = env.get("/v1/admin/invitations", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_api_error(&body, "unauthorized", "bearer token required", false);
    let (status, body) = env
        .post("/v1/admin/invitations", None, b"{\"unknown\":1}")
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_api_error(&body, "unauthorized", "bearer token required", false);
    let (status, body) = env
        .post("/v1/admin/invitations/bad%00id/revoke", None, b"")
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"]["code"], "unauthorized");
    assert_eq!(body["error"]["code"], "unauthorized");
    let (status, body) = env
        .post(
            "/v1/admin/invitations/inv_any/revoke",
            Some("revoked-session-token"),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"]["code"], "unauthorized");
    for token in [
        "wrong-token",
        "disabled-session-token",
        "revoked-session-token",
        "",
    ] {
        let token = if token.is_empty() { None } else { Some(token) };
        assert_eq!(
            env.get("/v1/admin/invitations", token).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            env.post("/v1/admin/invitations", token, b"{}").await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    // Auditor and member role boundaries.
    assert_eq!(
        env.get("/v1/admin/invitations", Some("auditor-session-token"))
            .await
            .0,
        StatusCode::OK
    );
    for (method, path, body) in [
        ("POST", "/v1/admin/invitations", Some(b"{}" as &[u8])),
        (
            "POST",
            "/v1/admin/invitations/inv_any/revoke",
            Some(&[][..]),
        ),
    ] {
        for token in ["auditor-session-token", "member-session-token"] {
            let (status, error) = if method == "POST" {
                env.post(path, Some(token), body.unwrap_or(&[])).await
            } else {
                unreachable!()
            };
            assert_eq!(status, StatusCode::FORBIDDEN, "token={token} path={path}");
            assert_eq!(error["error"]["code"], "forbidden");
        }
    }
    assert_eq!(
        env.get("/v1/admin/invitations", Some("member-session-token"))
            .await
            .0,
        StatusCode::FORBIDDEN
    );

    // Strict JSON decoding and field validation.
    for invalid_body in [
        b"".as_slice(),
        b"   ",
        b"{",
        b"[]",
        b"123",
        b"true",
        b"{\"expiresInHours\":1.5}",
        b"{\"expiresInHours\":\"24\"}",
        b"{\"expiresInHours\":true}",
        b"{\"expiresInHours\":999999999999999999999999}",
        b"{\"internalNote\":123}",
        b"{\"unknown\":1}",
        b"{\"role\":\"owner\"}",
        b"{\"code\":\"x\"}",
    ] {
        let (status, body) = env
            .post("/v1/admin/invitations", Some(BOOTSTRAP_TOKEN), invalid_body)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body={invalid_body:?}");
        assert_api_error(&body, "invalid_request", "invalid JSON request body", false);
    }
    for (raw, expected_message) in [
        (
            b"{} {}".as_slice(),
            "request body must contain one JSON value",
        ),
        (
            b"{} null".as_slice(),
            "request body must contain one JSON value",
        ),
        (b"{} xyz".as_slice(), "invalid trailing JSON data"),
        (b"{} {".as_slice(), "invalid trailing JSON data"),
    ] {
        let (status, body) = env
            .post("/v1/admin/invitations", Some(BOOTSTRAP_TOKEN), raw)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_api_error(&body, "invalid_request", expected_message, false);
    }

    let range_message = "expiresInHours must be between 1 and 720 and internalNote must be at most 256 safe characters";
    for payload in [
        json!({"expiresInHours": -1}),
        json!({"expiresInHours": 721}),
        json!({"expiresInHours": 2562048}),
        json!({"internalNote": "line1\nline2"}),
        json!({"internalNote": "line1\rline2"}),
        json!({"internalNote": "nul\u{0}char"}),
        json!({"internalNote": "界".repeat(257)}),
        json!({"internalNote": format!("{} ", "a".repeat(256))}),
    ] {
        let (status, body) = env
            .post(
                "/v1/admin/invitations",
                Some(BOOTSTRAP_TOKEN),
                payload.to_string().as_bytes(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "payload={payload}");
        assert_api_error(&body, "invalid_request", range_message, false);
    }

    // 64 KiB body limit -> 413 payload_too_large.
    let oversized = format!("{{\"internalNote\":\"{}\"}}", "a".repeat(70_000));
    let (status, body) = env
        .post(
            "/v1/admin/invitations",
            Some(BOOTSTRAP_TOKEN),
            oversized.as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_api_error(
        &body,
        "payload_too_large",
        "request payload exceeds limit",
        false,
    );

    // Defaults and trimming semantics.
    let default_created = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    let code = default_created["code"].as_str().expect("code");
    let suffix = assert_valid_dshc_code(code);
    assert_eq!(default_created["invitation"]["codeSuffix"], suffix);
    assert_eq!(default_created["invitation"]["createdBy"], "bootstrap");
    assert_eq!(default_created["invitation"]["status"], "active");
    assert!(default_created["invitation"].get("internalNote").is_none());
    assert!(default_created["invitation"].get("revokedBy").is_none());
    assert!(default_created["invitation"].get("revokedAt").is_none());
    assert!(default_created["invitation"].get("redeemedAt").is_none());
    assert!(default_created["invitation"].get("redeemedBy").is_none());
    let created_at = time::OffsetDateTime::parse(
        default_created["invitation"]["createdAt"].as_str().unwrap(),
        &time::format_description::well_known::Rfc3339,
    )
    .expect("createdAt");
    let expires_at = time::OffsetDateTime::parse(
        default_created["invitation"]["expiresAt"].as_str().unwrap(),
        &time::format_description::well_known::Rfc3339,
    )
    .expect("expiresAt");
    assert_eq!(expires_at - created_at, time::Duration::hours(168));

    for null_or_zero in [
        json!({"expiresInHours": 0}),
        json!({"expiresInHours": null}),
        Value::Null,
    ] {
        let created = env.create_invitation(BOOTSTRAP_TOKEN, null_or_zero).await;
        let created_at = time::OffsetDateTime::parse(
            created["invitation"]["createdAt"].as_str().unwrap(),
            &time::format_description::well_known::Rfc3339,
        )
        .unwrap();
        let expires_at = time::OffsetDateTime::parse(
            created["invitation"]["expiresAt"].as_str().unwrap(),
            &time::format_description::well_known::Rfc3339,
        )
        .unwrap();
        assert_eq!(expires_at - created_at, time::Duration::hours(168));
    }

    let trimmed = env
        .create_invitation(
            BOOTSTRAP_TOKEN,
            json!({"expiresInHours": 24, "internalNote": "  渠道 beta  "}),
        )
        .await;
    assert_eq!(trimmed["invitation"]["internalNote"], "渠道 beta");
    let whitespace = env
        .create_invitation(BOOTSTRAP_TOKEN, json!({"internalNote": " \t  "}))
        .await;
    assert!(whitespace["invitation"].get("internalNote").is_none());
    let unicode_256 = env
        .create_invitation(BOOTSTRAP_TOKEN, json!({"internalNote": "界".repeat(256)}))
        .await;
    assert_eq!(
        unicode_256["invitation"]["internalNote"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        256
    );

    // Role-based createdBy and successful create audit.
    let admin_created = env
        .create_invitation("admin-session-token", json!({"expiresInHours": 1}))
        .await;
    assert_eq!(admin_created["invitation"]["createdBy"], "usr_admin");
    let owner_created = env
        .create_invitation("owner-session-token", json!({}))
        .await;
    assert_eq!(owner_created["invitation"]["createdBy"], "usr_owner");

    // Revoke RBAC and audit for session owner vs bootstrap.
    let target_id = admin_created["invitation"]["invitationId"]
        .as_str()
        .unwrap();
    assert_eq!(
        env.post(
            &format!("/v1/admin/invitations/{target_id}/revoke"),
            Some("auditor-session-token"),
            b"not-json",
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, revoked) = env
        .post(
            &format!("/v1/admin/invitations/{target_id}/revoke"),
            Some("owner-session-token"),
            b"not-json-at-all",
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["status"], "revoked");
    assert_eq!(revoked["revokedBy"], "usr_owner");
    assert!(revoked["revokedAt"].is_string());
    assert!(revoked.get("code").is_none());
    assert!(revoked.get("codeHash").is_none());

    let boot_id = default_created["invitation"]["invitationId"]
        .as_str()
        .unwrap();
    let (status, boot_revoked) = env
        .post(
            &format!("/v1/admin/invitations/{boot_id}/revoke"),
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(boot_revoked["revokedBy"], "bootstrap");

    // Audit rows: success only, actor labels, invitationId details, never plaintext or hash.
    let rows = sqlx::query(
        "SELECT actor, result, error_code, source_ip, details, request_id
         FROM audit_entries WHERE action = 'admin.invitation.create' ORDER BY id",
    )
    .fetch_all(env.database.pool())
    .await
    .expect("audit create rows");
    assert_eq!(
        rows.len(),
        9,
        "expected 9 successful creates, got {}",
        rows.len()
    );
    for row in &rows {
        let result: String = row.get(1);
        let error_code: Option<String> = row.get(2);
        let details: Vec<u8> = row.get(4);
        assert_eq!(result, "success");
        assert!(error_code.is_none());
        assert_eq!(
            row.get::<Option<String>, _>(3).as_deref(),
            Some("127.0.0.1")
        );
        assert!(row.get::<Option<String>, _>(5).is_none());
        let details_json: Value = serde_json::from_slice(&details).expect("details JSON");
        assert_eq!(details_json.as_object().unwrap().len(), 1);
        assert!(details_json["invitationId"].is_string());
        let raw = String::from_utf8(details).unwrap();
        assert!(!raw.contains("DSHC-"), "audit leaked code: {raw}");
    }
    let create_actors: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
    assert!(create_actors.contains(&"bootstrap".to_owned()));
    assert!(create_actors.contains(&"user:usr_admin".to_owned()));
    assert!(create_actors.contains(&"user:usr_owner".to_owned()));

    let revoke_rows = sqlx::query(
        "SELECT actor, result, details FROM audit_entries WHERE action = 'admin.invitation.revoke' ORDER BY id",
    )
    .fetch_all(env.database.pool())
    .await
    .expect("audit revoke rows");
    assert_eq!(revoke_rows.len(), 2);
    assert_eq!(revoke_rows[0].get::<String, _>(0), "user:usr_owner");
    assert_eq!(revoke_rows[1].get::<String, _>(0), "bootstrap");
    for row in &revoke_rows {
        let details: Vec<u8> = row.get(2);
        let value: Value = serde_json::from_slice(&details).unwrap();
        assert_eq!(value.as_object().unwrap().len(), 1);
    }

    // Hash-only persistence verified against SHA-256 of normalized plaintext code.
    let expected_hash = token_hash(code);
    let stored_hash: String = sqlx::query_scalar("SELECT code_hash FROM invitations WHERE id = $1")
        .bind(boot_id)
        .fetch_one(env.database.pool())
        .await
        .expect("stored hash");
    assert_eq!(stored_hash, expected_hash);
    assert_ne!(stored_hash, code);

    // Public validate never writes admin invitation audit rows.
    let (status, validated) = env
        .post(
            "/v1/invitations/validate",
            None,
            json!({"code": owner_created["code"]})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "validate body={validated}");
    assert_eq!(
        validated["invitationId"],
        owner_created["invitation"]["invitationId"]
    );
    let audit_total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_entries WHERE action LIKE 'admin.invitation.%'",
    )
    .fetch_one(env.database.pool())
    .await
    .expect("audit total");
    assert_eq!(audit_total, 11);

    env.cleanup().await;
}

#[tokio::test]
async fn invitation_list_limit_order_omitempty_and_redeemed_by_projection() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    // Empty list returns [] (never null).
    let (status, empty) = env
        .get("/v1/admin/invitations", Some("auditor-session-token"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty, json!({"invitations": []}));

    // Insert 205 rows with controlled distinct created_at, null/empty notes and redeemers.
    for index in 0..205 {
        let id = format!("inv_seed_{index:03}");
        let note: Option<&str> = if index == 0 {
            None
        } else if index % 2 == 0 {
            Some("")
        } else {
            Some("campaign note")
        };
        sqlx::query(
            "INSERT INTO invitations (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at)
             VALUES ($1, $2, 'ABCD', 'usr_owner', $3, now() - ($4::int * interval '1 minute'), now() + interval '48 hour')",
        )
        .bind(&id)
        .bind(token_hash(&format!("seed-code-{index}")))
        .bind(note)
        .bind(10_000 - index)
        .execute(env.database.pool())
        .await
        .expect("seed list invitation");
    }

    // Create newest via API.
    let newest = env
        .create_invitation("owner-session-token", json!({"internalNote": "newest"}))
        .await;
    let newest_id = newest["invitation"]["invitationId"].as_str().unwrap();

    // Redeemed row with existing user, missing user, and null user id; revoked row; expired row.
    sqlx::query(
        "UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_owner' WHERE id = 'inv_seed_204'",
    )
    .execute(env.database.pool())
    .await
    .expect("mark redeemed");
    sqlx::query(
        "UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_deleted_missing' WHERE id = 'inv_seed_203'",
    )
    .execute(env.database.pool())
    .await
    .expect("mark redeemed missing user");
    sqlx::query(
        "UPDATE invitations SET redeemed_at = now(), revoked_at = now(), revoked_by = 'usr_owner' WHERE id = 'inv_seed_202'",
    )
    .execute(env.database.pool())
    .await
    .expect("mark redeemed+revoked");
    sqlx::query(
        "UPDATE invitations SET revoked_at = now(), revoked_by = 'bootstrap', internal_note = '' WHERE id = 'inv_seed_201'",
    )
    .execute(env.database.pool())
    .await
    .expect("mark revoked");
    sqlx::query(
        "UPDATE invitations SET expires_at = now() - interval '1 second', internal_note = NULL WHERE id = 'inv_seed_200'",
    )
    .execute(env.database.pool())
    .await
    .expect("mark expired");

    for token in [
        "owner-session-token",
        "admin-session-token",
        "auditor-session-token",
        BOOTSTRAP_TOKEN,
    ] {
        let (status, body) = env.get("/v1/admin/invitations", Some(token)).await;
        assert_eq!(status, StatusCode::OK);
        let list = body["invitations"].as_array().expect("array");
        assert_eq!(list.len(), 200, "limit 200 enforced");
        assert_eq!(list[0]["invitationId"], newest_id);
        assert_eq!(list[0]["internalNote"], "newest");
        // Remaining 199 newest from SQL are seed_204 down to seed_006 (index 204 is newest among seeds).
        assert_eq!(list[1]["invitationId"], "inv_seed_204");
        assert_eq!(list[1]["status"], "redeemed", "redeemed takes precedence");
        assert_eq!(
            list[1]["redeemedBy"],
            json!({
                "id": "usr_owner",
                "email": "owner@example.test",
                "displayName": "Owner"
            })
        );
        assert!(list[1]["redeemedAt"].is_string());
        assert!(list[1].get("revokedAt").is_none());
        assert!(list[1].get("internalNote").is_none(), "empty note omitted");

        assert_eq!(list[2]["invitationId"], "inv_seed_203");
        assert_eq!(list[2]["status"], "redeemed");
        assert!(
            list[2].get("redeemedBy").is_none(),
            "missing user omits redeemedBy"
        );

        assert_eq!(list[3]["invitationId"], "inv_seed_202");
        assert_eq!(list[3]["status"], "redeemed");
        assert_eq!(list[3]["revokedBy"], "usr_owner");
        assert!(list[3]["revokedAt"].is_string());
        assert!(list[3].get("redeemedBy").is_none());

        assert_eq!(list[4]["invitationId"], "inv_seed_201");
        assert_eq!(list[4]["status"], "revoked");
        assert_eq!(list[4]["revokedBy"], "bootstrap");
        assert!(list[4].get("internalNote").is_none());

        assert_eq!(list[5]["invitationId"], "inv_seed_200");
        assert_eq!(list[5]["status"], "expired");
        assert!(list[5].get("revokedAt").is_none());

        assert_eq!(list[199]["invitationId"], "inv_seed_006");
        for item in list {
            let object = item.as_object().expect("object");
            for key in object.keys() {
                assert!(
                    matches!(
                        key.as_str(),
                        "invitationId"
                            | "codeSuffix"
                            | "status"
                            | "createdBy"
                            | "internalNote"
                            | "createdAt"
                            | "expiresAt"
                            | "redeemedAt"
                            | "redeemedBy"
                            | "revokedBy"
                            | "revokedAt"
                    ),
                    "unexpected field {key}"
                );
            }
            for required in [
                "invitationId",
                "codeSuffix",
                "status",
                "createdBy",
                "createdAt",
                "expiresAt",
            ] {
                assert!(item.get(required).is_some(), "missing {required} in {item}");
            }
            let raw = item.to_string();
            assert!(!raw.contains("codeHash"), "hash leaked: {raw}");
        }
    }

    env.cleanup().await;
}

#[tokio::test]
async fn invitation_revoke_conflicts_not_found_invalid_id_and_concurrency() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    let active = env
        .create_invitation(BOOTSTRAP_TOKEN, json!({"internalNote": "keep-me"}))
        .await;
    let active_id = active["invitation"]["invitationId"].as_str().unwrap();

    // Invalid IDs -> 400 invalid_request (128-byte boundary).
    for path in [
        format!("/v1/admin/invitations/{}/revoke", "x".repeat(129)),
        "/v1/admin/invitations/bad%00id/revoke".to_owned(),
        "/v1/admin/invitations/bad%0Aid/revoke".to_owned(),
        "/v1/admin/invitations/bad%0Did/revoke".to_owned(),
    ] {
        let (status, body) = env.post(&path, Some(BOOTSTRAP_TOKEN), b"").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "path={path} body={body}");
        assert_api_error(
            &body,
            "invalid_request",
            "valid invitationId required",
            false,
        );
    }
    assert_eq!(
        env.post(
            &format!("/v1/admin/invitations/{}/revoke", "x".repeat(128)),
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    let (status, not_found) = env
        .post(
            "/v1/admin/invitations/inv_missing/revoke",
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_api_error(&not_found, "not_found", "invitation not found", false);

    // Active revoke returns bare AdminInvitation view and persists fields.
    let (status, revoked) = env
        .post(
            &format!("/v1/admin/invitations/{active_id}/revoke"),
            Some("admin-session-token"),
            b"ignored body",
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["invitationId"], active_id);
    assert_eq!(revoked["status"], "revoked");
    assert_eq!(revoked["revokedBy"], "usr_admin");
    assert_eq!(revoked["internalNote"], "keep-me");
    assert!(revoked.get("code").is_none());
    assert!(revoked.get("codeHash").is_none());

    // Re-revoke -> 409 invitation_revoked.
    let (status, again) = env
        .post(
            &format!("/v1/admin/invitations/{active_id}/revoke"),
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &again,
        "invitation_revoked",
        "invitation has been revoked",
        false,
    );

    // Expired invitation revoke -> 409 invitation_expired, does not mark revoked in DB.
    sqlx::query(
        "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at)
         VALUES ('inv_expired_row', $1, 'ZZZZ', 'usr_owner', now() - interval '2 hours', now() - interval '1 minute')",
    )
    .bind(token_hash("expired-row-code"))
    .execute(env.database.pool())
    .await
    .unwrap();
    let (status, expired) = env
        .post(
            "/v1/admin/invitations/inv_expired_row/revoke",
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &expired,
        "invitation_expired",
        "invitation has expired",
        false,
    );
    let expired_revoked_at: Option<time::OffsetDateTime> =
        sqlx::query_scalar("SELECT revoked_at FROM invitations WHERE id = 'inv_expired_row'")
            .fetch_one(env.database.pool())
            .await
            .unwrap();
    assert!(expired_revoked_at.is_none(), "failed revoke mutated row");

    // Redeemed invitation revoke -> 409 invitation_used.
    sqlx::query(
        "INSERT INTO invitations (id, code_hash, code_suffix, created_by, created_at, expires_at, redeemed_at, redeemed_by_user_id)
         VALUES ('inv_used_row', $1, 'ZZZY', 'usr_owner', now() - interval '1 hour', now() + interval '1 hour', now(), 'usr_owner')",
    )
    .bind(token_hash("used-row-code"))
    .execute(env.database.pool())
    .await
    .unwrap();
    let (status, used) = env
        .post(
            "/v1/admin/invitations/inv_used_row/revoke",
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &used,
        "invitation_used",
        "invitation has already been used",
        false,
    );

    // Concurrent revokes on a fresh invitation: exactly one succeeds.
    let race = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    let race_id = race["invitation"]["invitationId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let client = env.http.clone();
        let url = format!("{}/v1/admin/invitations/{race_id}/revoke", env.base_url);
        tasks.push(tokio::spawn(async move {
            let response = client
                .post(url)
                .bearer_auth(BOOTSTRAP_TOKEN)
                .send()
                .await
                .expect("concurrent revoke");
            let status = response.status();
            let body: Value = response.json().await.expect("JSON");
            (status, body)
        }));
    }
    let mut successes = 0;
    let mut conflicts = 0;
    for task in tasks {
        let (status, body) = task.await.expect("join");
        if status == StatusCode::OK {
            successes += 1;
            assert_eq!(body["status"], "revoked");
        } else if status == StatusCode::CONFLICT {
            conflicts += 1;
            assert_api_error(
                &body,
                "invitation_revoked",
                "invitation has been revoked",
                false,
            );
        } else {
            panic!("unexpected concurrent status {status} {body}");
        }
    }
    assert_eq!(successes, 1, "exactly one concurrent revoke succeeds");
    assert_eq!(conflicts, 7);

    env.cleanup().await;
}

#[tokio::test]
async fn invitation_validate_public_normalization_and_exact_statuses() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    let created = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    let code = created["code"].as_str().unwrap();
    let id = created["invitation"]["invitationId"].as_str().unwrap();

    // Public endpoint needs no auth; ignores bogus Authorization header too.
    let (status, ok) = env
        .post(
            "/v1/invitations/validate",
            None,
            json!({"code": code}).to_string().as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ok.as_object().unwrap().len(), 2);
    assert_eq!(ok["invitationId"], id);
    assert_eq!(ok["expiresAt"], created["invitation"]["expiresAt"]);

    let (status, with_bogus_bearer) = env
        .post(
            "/v1/invitations/validate",
            Some("completely-invalid-token"),
            json!({"code": code}).to_string().as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(with_bogus_bearer, ok);

    let messy = format!(" \t{} \n ", code.to_lowercase().replace('-', ""));
    let (status, normalized) = env
        .post(
            "/v1/invitations/validate",
            None,
            json!({"code": messy}).to_string().as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(normalized, ok);

    // Non-normalizing format errors (do not hit store or rate limiter).
    for bad_code in [
        "",
        "DSHC",
        "DSHC-ABCD",
        "DSHC-0000-0000-0000-0000-0000-0000",
        "DSHC-1111-1111-1111-1111-1111-1111",
        "DSHC-8888-8888-8888-8888-8888-8888",
        "XXXX-ABCD-EFGH-JKLM-NPQR-STUV-2XYZ",
        "DSHC-ABCD-EFGH-JKLM-NPQR-STUV-WXY",
    ] {
        let (status, body) = env
            .post(
                "/v1/invitations/validate",
                None,
                json!({"code": bad_code}).to_string().as_bytes(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "code={bad_code}");
        assert_api_error(
            &body,
            "invalid_request",
            "a complete invitation code is required",
            false,
        );
    }
    for body in [b"{}" as &[u8], b"null", b"{\"code\":null}"] {
        let (status, response) = env.post("/v1/invitations/validate", None, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_api_error(
            &response,
            "invalid_request",
            "a complete invitation code is required",
            false,
        );
    }
    for body in [
        b"{\"code\":123}" as &[u8],
        b"{\"code\":true}",
        b"{\"code\":[\"a\"]}",
        b"{\"code\":\"x\",\"extra\":1}",
        b"[]",
        b"",
    ] {
        let (status, response) = env.post("/v1/invitations/validate", None, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_api_error(
            &response,
            "invalid_request",
            "invalid JSON request body",
            false,
        );
    }
    let (status, trailing) = env
        .post(
            "/v1/invitations/validate",
            None,
            format!("{{\"code\":\"{code}\"}}{{\"code\":\"{code}\"}}").as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_api_error(
        &trailing,
        "invalid_request",
        "request body must contain one JSON value",
        false,
    );

    // Unknown well-formed code -> 400 invitation_invalid (not invalid_request).
    let (status, invalid_code) = env
        .post(
            "/v1/invitations/validate",
            None,
            json!({"code": "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA"})
                .to_string()
                .as_bytes(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_api_error(
        &invalid_code,
        "invitation_invalid",
        "invitation code is invalid",
        false,
    );

    // 64 KiB body limit on validate -> 413.
    let oversized = format!("{{\"code\":\"{}\"}}", "A".repeat(70_000));
    let (status, too_large) = env
        .post("/v1/invitations/validate", None, oversized.as_bytes())
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_api_error(
        &too_large,
        "payload_too_large",
        "request payload exceeds limit",
        false,
    );

    // Revoked / expired / redeemed lifecycle errors (fresh source IP via oneshot so earlier failures don't block).
    let revoked_inv = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    let revoked_id = revoked_inv["invitation"]["invitationId"].as_str().unwrap();
    env.post(
        &format!("/v1/admin/invitations/{revoked_id}/revoke"),
        Some(BOOTSTRAP_TOKEN),
        b"",
    )
    .await;
    let (status, revoked_err) = call_oneshot(
        &env.app,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": revoked_inv["code"]}).to_string().as_bytes()),
        "198.51.100.21",
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &revoked_err,
        "invitation_revoked",
        "invitation has been revoked",
        false,
    );

    let expired_inv = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    sqlx::query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1")
        .bind(expired_inv["invitation"]["invitationId"].as_str().unwrap())
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, expired_err) = call_oneshot(
        &env.app,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": expired_inv["code"]}).to_string().as_bytes()),
        "198.51.100.22",
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &expired_err,
        "invitation_expired",
        "invitation has expired",
        false,
    );

    sqlx::query("UPDATE invitations SET redeemed_at = now(), redeemed_by_user_id = 'usr_owner' WHERE id = $1")
        .bind(created["invitation"]["invitationId"].as_str().unwrap())
        .execute(env.database.pool())
        .await
        .unwrap();
    let (status, used_err) = call_oneshot(
        &env.app,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": code}).to_string().as_bytes()),
        "198.51.100.23",
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_api_error(
        &used_err,
        "invitation_used",
        "invitation has already been used",
        false,
    );

    env.cleanup().await;
}

#[tokio::test]
async fn invitation_validate_rate_limit_per_source_ip_and_success_reset() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    let created = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    let valid_code = created["code"].as_str().unwrap();
    let expected_id = created["invitation"]["invitationId"].as_str().unwrap();
    let unknown_code = "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA";

    let validate_at = |ip: &str, code: &str| {
        let app = env.app.clone();
        let body = json!({"code": code}).to_string();
        let ip = ip.to_owned();
        async move {
            call_oneshot(
                &app,
                "POST",
                "/v1/invitations/validate",
                None,
                Some(body.as_bytes()),
                &ip,
            )
            .await
        }
    };

    let ip_a = "203.0.113.101";
    // Malformed codes never count towards 5-failure limit and do not check block.
    for _ in 0..10 {
        let (status, body) = validate_at(ip_a, "bad-format").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "invalid_request");
    }

    // 4 failures then success clears failures.
    for _ in 0..4 {
        let (status, body) = validate_at(ip_a, unknown_code).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "invitation_invalid");
    }
    let (status, ok) = validate_at(ip_a, valid_code).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ok["invitationId"], expected_id);

    // After success, another 4 failures are still below threshold; 5th fails as invitation_invalid; 6th is 429.
    for attempt in 1..=5 {
        let (status, body) = validate_at(ip_a, unknown_code).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "attempt {attempt} body={body}"
        );
        assert_eq!(body["error"]["code"], "invitation_invalid");
    }
    // Even a valid code is rejected with 429 while blocked, and store is not needed.
    let (status, blocked_valid) = validate_at(ip_a, valid_code).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_api_error(
        &blocked_valid,
        "rate_limited",
        "too many invitation attempts; try again later",
        false,
    );
    // Blocked IP with malformed code still gets format error first (validation precedes rate-limit check).
    let (status, malformed_while_blocked) = validate_at(ip_a, "still-bad").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(malformed_while_blocked["error"]["code"], "invalid_request");

    // Isolation: different source IP is not blocked by IP A's failures.
    let (status, ok) = validate_at("203.0.113.102", valid_code).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ok["invitationId"], expected_id);

    // Lifecycle conflicts (revoked/expired) also count as limiter failures.
    let revoked_inv = env.create_invitation(BOOTSTRAP_TOKEN, json!({})).await;
    env.post(
        &format!(
            "/v1/admin/invitations/{}/revoke",
            revoked_inv["invitation"]["invitationId"].as_str().unwrap()
        ),
        Some(BOOTSTRAP_TOKEN),
        b"",
    )
    .await;
    let revoked_code = revoked_inv["code"].as_str().unwrap();
    let ip_c = "203.0.113.103";
    for attempt in 1..=5 {
        let (status, body) = validate_at(ip_c, revoked_code).await;
        if attempt <= 4 {
            assert_eq!(status, StatusCode::CONFLICT, "attempt {attempt}");
            assert_eq!(body["error"]["code"], "invitation_revoked");
        } else {
            assert_eq!(
                status,
                StatusCode::CONFLICT,
                "5th failure is still underlying error"
            );
            assert_eq!(body["error"]["code"], "invitation_revoked");
        }
    }
    assert_eq!(
        validate_at(ip_c, valid_code).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );

    env.cleanup().await;
}

#[tokio::test]
async fn invitation_store_errors_map_to_exact_go_messages_and_count_validate_failure() {
    let Some(env) = InvitationEnv::start().await else {
        return;
    };

    // Break only this isolated test database's invitations table after router is ready.
    sqlx::query("DROP TABLE invitations CASCADE")
        .execute(env.database.pool())
        .await
        .expect("drop invitations table in isolated db");

    let (status, body) = env
        .post("/v1/admin/invitations", Some(BOOTSTRAP_TOKEN), b"{}")
        .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_api_error(
        &body,
        "internal_error",
        "could not persist invitation",
        true,
    );

    let (status, body) = env
        .get("/v1/admin/invitations", Some(BOOTSTRAP_TOKEN))
        .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_api_error(&body, "internal_error", "could not load invitations", true);

    let (status, body) = env
        .post(
            "/v1/admin/invitations/inv_x/revoke",
            Some(BOOTSTRAP_TOKEN),
            b"",
        )
        .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_api_error(
        &body,
        "internal_error",
        "could not process invitation",
        true,
    );

    let ip = "192.0.2.55";
    let unknown = "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA";
    for attempt in 1..=5 {
        let (status, body) = call_oneshot(
            &env.app,
            "POST",
            "/v1/invitations/validate",
            None,
            Some(json!({"code": unknown}).to_string().as_bytes()),
            ip,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "attempt {attempt} {body}"
        );
        assert_api_error(
            &body,
            "internal_error",
            "could not process invitation",
            true,
        );
    }
    // Internal storage failures also consumed rate-limit budget -> 6th is 429.
    let (status, blocked) = call_oneshot(
        &env.app,
        "POST",
        "/v1/invitations/validate",
        None,
        Some(json!({"code": unknown}).to_string().as_bytes()),
        ip,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_api_error(
        &blocked,
        "rate_limited",
        "too many invitation attempts; try again later",
        false,
    );

    env.cleanup().await;
}
