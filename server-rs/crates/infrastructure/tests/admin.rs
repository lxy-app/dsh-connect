use std::{net::SocketAddr, sync::Arc};

use dsh_connect_adapter::{
    admin::{admin_router, audit_requests},
    admin_interactions::admin_interaction_router,
    admin_operations::{AdminOperationsParts, AdminOperationsService},
    interactions::InteractionService,
};
use dsh_connect_app::{
    AdminService, AdminStore, CommandTransportProvider, DurableCommandService, MobileAuthService,
    MobileLoginInput, MobilePlatform, SubmissionFence,
};
use dsh_connect_infrastructure::{
    admin::PgAdminStore, admin_operations::PgAdminOperationsStore, devices::PgDeviceStore,
    idempotency::PgIdempotencyStore, mobile_auth::PgMobileAuthStore, prompt::PgPromptAuthorizer,
};
use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::net::TcpListener;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn owner_admin_settings_and_audit_form_a_closed_loop() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let store = PgAdminStore::new(database.clone());
    store.ensure_approval_policy().await.expect("policy");
    store
        .ensure_owner("owner@example.test", "Owner", "owner-password")
        .await
        .expect("owner bootstrap");
    store
        .ensure_owner("owner@example.test", "Changed", "different-password")
        .await
        .expect("idempotent owner");
    let admin = AdminService::new_with_bootstrap(
        Arc::new(store),
        secrecy::SecretString::from("bootstrap-admin"),
    );
    let device_store = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = dsh_connect_adapter::connector::ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let commands = DurableCommandService::with_provider(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        transports,
    );
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let interactions = InteractionService::new(
        commands,
        access,
        device_store.clone(),
        mobile_store.clone(),
        dsh_connect_app::PromptRevocationGate::new(),
    );
    let mobile_auth = MobileAuthService::new(mobile_store);
    let app = admin_router(admin.clone(), interactions.clone())
        .merge(admin_interaction_router(
            admin.clone(),
            interactions.clone(),
            device_store.clone(),
        ))
        .merge(
            AdminOperationsService::new(AdminOperationsParts {
                admin: admin.clone(),
                devices: device_store,
                transports: Arc::new(hub),
                interactions: interactions.clone(),
                operations: Arc::new(PgAdminOperationsStore::new(database.clone())),
                bootstrap_token: SecretString::from("unused-bootstrap"),
            })
            .router(),
        )
        .merge(interactions.router(mobile_auth.clone()))
        .layer(axum::middleware::from_fn_with_state(
            admin.clone(),
            audit_requests,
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
    let login = http
        .post(format!("http://{address}/v1/admin/auth/login"))
        .json(&json!({"email":"owner@example.test","password":"owner-password"}))
        .send()
        .await
        .expect("admin login");
    assert_eq!(login.status(), 200);
    let login: Value = login.json().await.expect("login JSON");
    let token = login["token"].as_str().expect("token");
    let me = http
        .get(format!("http://{address}/v1/admin/auth/me"))
        .bearer_auth(token)
        .send()
        .await
        .expect("admin me");
    assert_eq!(me.status(), 200);
    assert_eq!(me.json::<Value>().await.expect("me JSON")["role"], "owner");
    let bootstrap = http
        .get(format!("http://{address}/v1/admin/auth/me"))
        .bearer_auth("bootstrap-admin")
        .send()
        .await
        .expect("bootstrap admin me");
    assert_eq!(bootstrap.status(), 200);
    let bootstrap = bootstrap.json::<Value>().await.expect("bootstrap JSON");
    assert_eq!(bootstrap["id"], "bootstrap");
    assert_eq!(bootstrap["email"], "bootstrap@local");
    assert_eq!(bootstrap["displayName"], "Bootstrap Token");
    assert_eq!(bootstrap["role"], "owner");
    let bootstrap_users = http
        .get(format!("http://{address}/v1/admin/users"))
        .bearer_auth("bootstrap-admin")
        .send()
        .await
        .expect("bootstrap users");
    assert_eq!(bootstrap_users.status(), 200);
    let wrong_bootstrap = http
        .get(format!("http://{address}/v1/admin/auth/me"))
        .bearer_auth("not-the-bootstrap-token")
        .send()
        .await
        .expect("wrong bootstrap");
    assert_eq!(wrong_bootstrap.status(), 401);
    let wrong = http
        .post(format!("http://{address}/v1/admin/auth/login"))
        .json(&json!({"email":"owner@example.test","password":"different-password"}))
        .send()
        .await
        .expect("wrong password");
    assert_eq!(wrong.status(), 401);

    send_interaction(&interactions);
    assert_eq!(interactions.pending_count(), 1);
    let pending = http
        .get(format!("http://{address}/v1/admin/interactions"))
        .bearer_auth(token)
        .send()
        .await
        .expect("admin pending interactions");
    assert_eq!(pending.status(), 200);
    let pending = pending.json::<Value>().await.expect("pending JSON");
    assert_eq!(
        pending["interactions"]
            .as_array()
            .expect("interactions")
            .len(),
        1
    );
    assert_eq!(pending["interactions"][0]["interactionId"], "int-settings");
    assert_eq!(pending["interactions"][0]["kind"], "approval");
    assert_eq!(pending["interactions"][0]["deviceId"], "dev-settings");
    assert!(pending["interactions"][0].get("deviceName").is_some());
    assert_eq!(pending["interactions"][0]["questions"], json!([]));
    assert!(pending["interactions"][0].get("answers").is_none());
    let updated = http
        .patch(format!("http://{address}/v1/admin/approval-policy"))
        .bearer_auth(token)
        .json(&json!({"remoteEnabled":true,"ttlSeconds":30,"revision":1}))
        .send()
        .await
        .expect("update settings");
    assert_eq!(updated.status(), 200);
    let policy: Value = updated.json().await.expect("policy JSON");
    assert_eq!(policy["ttlSeconds"], 30);
    assert_eq!(policy["revision"], 2);
    let conflict = http
        .patch(format!("http://{address}/v1/admin/approval-policy"))
        .bearer_auth(token)
        .json(&json!({"remoteEnabled":true,"ttlSeconds":30,"revision":1}))
        .send()
        .await
        .expect("revision conflict");
    assert_eq!(conflict.status(), 409);
    let disabled = http
        .patch(format!("http://{address}/v1/admin/approval-policy"))
        .bearer_auth(token)
        .json(&json!({"remoteEnabled":false,"revision":2}))
        .send()
        .await
        .expect("disable interactions");
    assert_eq!(disabled.status(), 200);
    assert_eq!(interactions.pending_count(), 0);
    let fence = interactions.test_fence("int-settings");
    let fence_error = match fence.acquire().await {
        Ok(_) => panic!("disabled fence passed"),
        Err(error) => error,
    };
    assert_eq!(fence_error.code, "forbidden");
    let mobile = mobile_auth
        .login(MobileLoginInput {
            email: "owner@example.test".to_owned(),
            password: "owner-password".to_owned(),
            device_name: "Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login");
    let decision = http
        .post(format!(
            "http://{address}/v1/mobile/interactions/int-settings/decision"
        ))
        .bearer_auth(&mobile.access_token)
        .json(&json!({"requestId":"req-disabled","decision":"allow-once","answers":[]}))
        .send()
        .await
        .expect("disabled decision");
    let decision_status = decision.status();
    let decision_body = decision.text().await.expect("decision error");
    assert_eq!(decision_status, 403, "{decision_body}");
    let enabled = http
        .patch(format!("http://{address}/v1/admin/approval-policy"))
        .bearer_auth(token)
        .json(&json!({"remoteEnabled":true,"ttlSeconds":600,"revision":3}))
        .send()
        .await
        .expect("enable interactions");
    assert_eq!(enabled.status(), 200);
    let overview = http
        .get(format!("http://{address}/v1/admin/overview"))
        .bearer_auth(token)
        .send()
        .await
        .expect("overview");
    assert_eq!(overview.status(), 200);
    let overview: Value = overview.json().await.expect("overview JSON");
    assert!(overview["auditEntries"].as_i64().expect("audit entries") >= 2);
    assert!(
        !overview["recentActivity"]
            .as_array()
            .expect("recent")
            .is_empty()
    );

    server.abort();
    database.close().await;
    test.cleanup().await;
}

fn send_interaction(interactions: &InteractionService) {
    let now = time::OffsetDateTime::now_utc();
    let created_at = now
        .format(&time::format_description::well_known::Rfc3339)
        .expect("time");
    let expires_at = (now + std::time::Duration::from_secs(600))
        .format(&time::format_description::well_known::Rfc3339)
        .expect("time");
    interactions.ingest(&dsh_connect_protocol::EventFrame {
        v: 1,
        kind_envelope: "event".to_owned(),
        event_id: "event-settings".to_owned(),
        device_id: "dev-settings".to_owned(),
        session_id: "ses-settings".to_owned(),
        seq: None,
        kind: "interaction.request".to_owned(),
        occurred_at: created_at.clone(),
        data: serde_json::value::RawValue::from_string(
            json!({
                "interactionId":"int-settings",
                "kind":"approval",
                "deviceId":"dev-settings",
                "sessionId":"ses-settings",
                "workspaceId":"ws-1",
                "title":"bash",
                "createdAt":created_at,
                "expiresAt":expires_at,
            })
            .to_string(),
        )
        .expect("interaction data"),
    });
}

#[tokio::test]
async fn concurrent_first_policy_updates_have_one_revision_winner() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let store = Arc::new(PgAdminStore::new(database.clone()));
    store.ensure_approval_policy().await.expect("policy");
    let first = {
        let store = store.clone();
        tokio::spawn(async move { store.update_approval_policy(1, Some(false), None).await })
    };
    let second = {
        let store = store.clone();
        tokio::spawn(async move { store.update_approval_policy(1, None, Some(30)).await })
    };
    let first = first.await.expect("first task");
    let second = second.await.expect("second task");
    assert_ne!(first.is_ok(), second.is_ok());
    assert!(
        matches!(first, Err(dsh_connect_app::AdminError::Conflict))
            || matches!(second, Err(dsh_connect_app::AdminError::Conflict))
    );
    let policy = store.approval_policy().await.expect("policy").expect("row");
    assert_eq!(policy.revision, 2);
    if policy.remote_enabled {
        assert_eq!(policy.ttl_seconds, 30);
    } else {
        assert_eq!(policy.ttl_seconds, 600);
    }
    database.close().await;
    test.cleanup().await;
}
