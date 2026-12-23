use dsh_connect_app::{
    CommandActor, MobileEventIdentity, PromptAuthorizer, PromptRevocationGate, RevocationReason,
    RevocationRegistry, RevocationState,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId, WorkspaceId};
use dsh_connect_infrastructure::{
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn mobile_owner_policy_visibility_and_revocation_match_effective_access() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_user(&database, "usr-owner", "active").await;
    seed_user(&database, "usr-shared", "active").await;
    seed_user(&database, "usr-disabled", "disabled").await;
    seed_device(
        &database,
        "dev-owner",
        Some("usr-owner"),
        &["prompt"],
        &["ws-1"],
    )
    .await;
    seed_device(
        &database,
        "dev-shared",
        Some("usr-other"),
        &["prompt"],
        &["ws-1", "ws-2"],
    )
    .await;
    seed_device(
        &database,
        "dev-disabled",
        Some("usr-disabled"),
        &["prompt"],
        &["ws-1"],
    )
    .await;
    seed_policy(
        &database,
        "ap-shared",
        "usr-shared",
        "dev-shared",
        &["ws-1"],
        &["prompt"],
    )
    .await;

    let authorizer = PgPromptAuthorizer::new(database.clone());
    let gate = PromptRevocationGate::new();
    let events = RevocationRegistry::new();
    let revoker = PgPromptRevoker::new(database.clone(), gate, events.clone());
    let owner = DeviceId::new("dev-owner").expect("device");
    let shared = DeviceId::new("dev-shared").expect("device");
    let ws1 = WorkspaceId::new("ws-1").expect("workspace");
    let ws2 = WorkspaceId::new("ws-2").expect("workspace");

    assert!(allows(&authorizer, "usr-owner", &owner, &ws1).await);
    let owner_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-owner").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-owner").expect("mobile"),
            device_id: owner.clone(),
        })
        .expect("owner subscription");
    revoker
        .set_workspace_visibility("usr-owner", &owner, &ws1, false)
        .await
        .expect("hide owner workspace");
    assert_eq!(
        owner_subscription.state(),
        RevocationState::Closed(RevocationReason::UserAccessChanged)
    );
    assert!(!allows(&authorizer, "usr-owner", &owner, &ws1).await);
    revoker
        .set_workspace_visibility("usr-owner", &owner, &ws1, true)
        .await
        .expect("restore owner workspace");
    assert!(allows(&authorizer, "usr-owner", &owner, &ws1).await);

    assert!(allows(&authorizer, "usr-shared", &shared, &ws1).await);
    assert!(!allows(&authorizer, "usr-shared", &shared, &ws2).await);
    revoker
        .set_workspace_visibility("usr-shared", &shared, &ws1, false)
        .await
        .expect("hide shared workspace");
    assert!(!allows(&authorizer, "usr-shared", &shared, &ws1).await);
    revoker
        .set_workspace_visibility("usr-shared", &shared, &ws1, true)
        .await
        .expect("restore shared workspace");
    let policy_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-shared").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-policy").expect("mobile"),
            device_id: shared.clone(),
        })
        .expect("policy subscription");
    assert!(
        revoker
            .disable_policy("ap-shared", 1)
            .await
            .expect("disable policy")
    );
    assert_eq!(
        policy_subscription.state(),
        RevocationState::Closed(RevocationReason::UserAccessChanged)
    );
    assert!(!allows(&authorizer, "usr-shared", &shared, &ws1).await);
    assert!(
        !revoker
            .disable_policy("ap-shared", 1)
            .await
            .expect("stale policy revision")
    );

    sqlx::query("UPDATE access_policies SET enabled = true WHERE id = 'ap-shared'")
        .execute(database.pool())
        .await
        .expect("re-enable policy");
    assert!(allows(&authorizer, "usr-shared", &shared, &ws1).await);
    let scope_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-shared").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-scope").expect("mobile"),
            device_id: shared.clone(),
        })
        .expect("scope subscription");
    assert!(
        revoker
            .remove_prompt_scope(&shared)
            .await
            .expect("remove desktop prompt")
    );
    assert_eq!(
        scope_subscription.state(),
        RevocationState::Closed(RevocationReason::DesktopGrantsChanged)
    );
    assert!(!allows(&authorizer, "usr-shared", &shared, &ws1).await);
    assert!(
        !allows(
            &authorizer,
            "usr-disabled",
            &DeviceId::new("dev-disabled").expect("device"),
            &ws1,
        )
        .await
    );
    assert!(
        authorizer
            .allow_prompt(&CommandActor::Bootstrap, &owner, &ws1)
            .await
            .expect("bootstrap")
    );
    database.close().await;
    test.cleanup().await;
}

async fn allows(
    authorizer: &PgPromptAuthorizer,
    user_id: &str,
    device_id: &DeviceId,
    workspace_id: &WorkspaceId,
) -> bool {
    authorizer
        .allow_prompt(
            &CommandActor::Mobile(UserId::new(user_id).expect("user")),
            device_id,
            workspace_id,
        )
        .await
        .expect("authorization")
}

async fn seed_user(database: &PgDatabase, id: &str, status: &str) {
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, $2, 'User', 'hash', 'member', $3, now(), now())",
    )
    .bind(id)
    .bind(format!("{id}@example.test"))
    .bind(status)
    .execute(database.pool())
    .await
    .expect("seed user");
}

async fn seed_device(
    database: &PgDatabase,
    id: &str,
    owner: Option<&str>,
    scopes: &[&str],
    workspaces: &[&str],
) {
    let scopes = serde_json::to_string(scopes).expect("scopes");
    let workspaces: Vec<_> = workspaces
        .iter()
        .map(|id| serde_json::json!({"id": id, "name": "Workspace", "path": "/workspace"}))
        .collect();
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, created_at, updated_at)
         VALUES ($1, 'Device', 'fingerprint', '0.3.3', $2, 'offline',
                 $3::jsonb, $4::jsonb, now(), now())",
    )
    .bind(id)
    .bind(owner)
    .bind(serde_json::to_string(&workspaces).expect("workspaces"))
    .bind(scopes)
    .execute(database.pool())
    .await
    .expect("seed device");
}

async fn seed_policy(
    database: &PgDatabase,
    id: &str,
    member: &str,
    device_id: &str,
    workspaces: &[&str],
    scopes: &[&str],
) {
    let rules = serde_json::json!([{
        "deviceId": device_id,
        "workspaceIds": workspaces,
        "scopes": scopes,
    }]);
    sqlx::query(
        "INSERT INTO access_policies
         (id, name, enabled, member_ids, rules, revision, created_at, updated_at)
         VALUES ($1, $1, true, $2::jsonb, $3::jsonb, 1, now(), now())",
    )
    .bind(id)
    .bind(serde_json::to_string(&[member]).expect("members"))
    .bind(rules.to_string())
    .execute(database.pool())
    .await
    .expect("seed policy");
}
