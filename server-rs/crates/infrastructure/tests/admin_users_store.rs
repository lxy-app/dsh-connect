use std::sync::Arc;

use dsh_connect_app::{
    AdminError, AdminService, AdminStore, AdminUser, CreateUserInput, UpdateUserInput,
};
use dsh_connect_domain::{DeviceId, Role, UserId};
use dsh_connect_infrastructure::{admin::PgAdminStore, postgres::PgDatabase};
use sqlx::{PgPool, Row};
use time::{Duration, OffsetDateTime};
use tokio::sync::Barrier;

mod support;
use support::{TestDatabase, configured_postgres};

struct TestContext {
    test: TestDatabase,
    database: PgDatabase,
    store: PgAdminStore,
}

impl TestContext {
    async fn new() -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate baseline");
        let store = PgAdminStore::new(database.clone());
        Some(Self {
            test,
            database,
            store,
        })
    }

    fn pool(&self) -> &PgPool {
        self.database.pool()
    }

    async fn finish(self) {
        self.database.close().await;
        self.test.cleanup().await;
    }
}

fn uid(value: &str) -> UserId {
    UserId::new(value).expect("valid user id")
}

fn device_id(value: &str) -> DeviceId {
    DeviceId::new(value).expect("valid device id")
}

fn create_input(email: &str, display_name: &str, password: &str, role: Role) -> CreateUserInput {
    CreateUserInput {
        email: email.to_owned(),
        display_name: display_name.to_owned(),
        password: password.to_owned(),
        role,
    }
}

fn admin_actor() -> AdminUser {
    let now = OffsetDateTime::now_utc();
    AdminUser {
        id: uid("usr_admin_actor"),
        email: "admin-actor@example.com".to_owned(),
        display_name: "Admin Actor".to_owned(),
        role: Role::Admin,
        status: "active".to_owned(),
        last_login_at: None,
        created_at: now,
        updated_at: now,
    }
}

async fn stored_password_hash(pool: &PgPool, user_id: &UserId) -> String {
    sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(user_id.as_str())
        .fetch_one(pool)
        .await
        .expect("password hash row")
}

async fn count_user_rows(pool: &PgPool, sql: &str, user_id: &UserId) -> i64 {
    sqlx::query_scalar(sql)
        .bind(user_id.as_str())
        .fetch_one(pool)
        .await
        .expect("count query")
}

async fn count_email_rows(pool: &PgPool, email: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = $1")
        .bind(email)
        .fetch_one(pool)
        .await
        .expect("email count query")
}

async fn active_owner_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'owner' AND status = 'active'")
        .fetch_one(pool)
        .await
        .expect("active owner count")
}

async fn seed_desktop(pool: &PgPool, id: &str, owner_id: Option<&str>, status: &str) {
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, pairing_token_hash, pairing_expires_at,
          created_at, updated_at)
         VALUES ($1, $2, $3, '0.4.0', $4, $5, '[]'::jsonb, '[]'::jsonb,
                 $6, $7, now() + interval '1 hour', now() - interval '1 day', now() - interval '1 day')",
    )
    .bind(id)
    .bind(format!("Desktop {id}"))
    .bind(format!("fp-{id}"))
    .bind(owner_id)
    .bind(status)
    .bind(format!("device-token-{id}"))
    .bind(format!("pairing-token-{id}"))
    .execute(pool)
    .await
    .expect("seed desktop");
}

async fn seed_mobile_device(pool: &PgPool, id: &str, user_id: &UserId) {
    sqlx::query(
        "INSERT INTO mobile_devices
         (id, user_id, device_name, platform, app_version, status,
          access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at,
          previous_refresh_token_hash, previous_refresh_expires_at,
          created_at, updated_at, last_seen_at)
         VALUES ($1, $2, 'Phone', 'ios', '1.0.0', 'active',
                 $3, $4, now() + interval '1 hour', now() + interval '30 days',
                 $5, now() + interval '29 days',
                 now() - interval '1 day', now() - interval '1 day', now())",
    )
    .bind(id)
    .bind(user_id.as_str())
    .bind(format!("m-access-{id}"))
    .bind(format!("m-refresh-{id}"))
    .bind(format!("m-prev-refresh-{id}"))
    .execute(pool)
    .await
    .expect("seed mobile device");
}

async fn seed_mobile_graph(pool: &PgPool, user_id: &UserId, suffix: &str, desktop_id: &str) {
    for index in 1..=2 {
        let mobile_id = format!("md_{suffix}_{index}");
        seed_mobile_device(pool, &mobile_id, user_id).await;
        sqlx::query(
            "INSERT INTO mobile_access_grants
             (id, mobile_device_id, device_id, user_id, workspaces, scopes, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, '[\"ws-1\"]'::jsonb, '[\"read\"]'::jsonb, 'approved', now(), now())",
        )
        .bind(format!("mag_{suffix}_{index}"))
        .bind(&mobile_id)
        .bind(desktop_id)
        .bind(user_id.as_str())
        .execute(pool)
        .await
        .expect("seed mobile grant");
        sqlx::query(
            "INSERT INTO mobile_pairing_codes
             (code_hash, user_id, created_at, expires_at, mobile_device_id)
             VALUES ($1, $2, now(), now() + interval '10 minutes', $3)",
        )
        .bind(format!("mpc-hash-{suffix}-{index}"))
        .bind(user_id.as_str())
        .bind(&mobile_id)
        .execute(pool)
        .await
        .expect("seed mobile pairing code");
        sqlx::query(
            "INSERT INTO mobile_workspace_preferences
             (user_id, device_id, workspace_id, visible, updated_at)
             VALUES ($1, $2, $3, true, now())",
        )
        .bind(user_id.as_str())
        .bind(desktop_id)
        .bind(format!("ws-{suffix}-{index}"))
        .execute(pool)
        .await
        .expect("seed mobile workspace preference");
    }
}

#[tokio::test]
async fn create_user_normalizes_email_hashes_password_sets_active_and_rejects_duplicate_email() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let before = OffsetDateTime::now_utc() - Duration::seconds(1);
    let created = ctx
        .store
        .create_user(
            &uid("usr_alice"),
            create_input(
                "  Alice@Example.COM \t",
                "Alice",
                "correct-horse-battery",
                Role::Member,
            ),
        )
        .await
        .expect("create user");
    let after = OffsetDateTime::now_utc() + Duration::seconds(1);

    assert_eq!(created.id, uid("usr_alice"));
    assert_eq!(created.email, "alice@example.com");
    assert_eq!(created.display_name, "Alice");
    assert_eq!(created.role, Role::Member);
    assert_eq!(created.status, "active");
    assert_eq!(created.last_login_at, None);
    assert!(created.created_at >= before && created.created_at <= after);
    assert!(created.updated_at >= before && created.updated_at <= after);
    assert!(!format!("{created:?}").contains("$2"));

    let hash = stored_password_hash(ctx.pool(), &created.id).await;
    assert_ne!(hash, "correct-horse-battery");
    assert!(hash.starts_with("$2"));
    assert!(bcrypt::verify("correct-horse-battery", &hash).expect("bcrypt verify"));

    let (login_user, login_hash) = ctx
        .store
        .user_for_login("alice@example.com")
        .await
        .expect("lookup by normalized email")
        .expect("user exists");
    assert_eq!(login_user, created);
    assert_eq!(login_hash, hash);

    ctx.store
        .create_session(
            "token-hash-alice",
            "ses_alice_1",
            &created.id,
            OffsetDateTime::now_utc() + Duration::hours(1),
            "127.0.0.1",
            "integration-test",
        )
        .await
        .expect("create session for created user");
    let session_user = ctx
        .store
        .session_user("token-hash-alice", OffsetDateTime::now_utc())
        .await
        .expect("session lookup")
        .expect("session resolves user");
    assert_eq!(session_user.id, created.id);
    assert_eq!(session_user.email, "alice@example.com");
    assert_eq!(session_user.role, Role::Member);
    assert_eq!(session_user.status, "active");
    assert!(session_user.last_login_at.is_some());

    for (id, email) in [
        ("usr_alice_dup_1", "alice@example.com"),
        ("usr_alice_dup_2", "  ALICE@EXAMPLE.COM  "),
    ] {
        let error = ctx
            .store
            .create_user(
                &uid(id),
                create_input(email, "Duplicate", "another-password-1", Role::Admin),
            )
            .await
            .expect_err("duplicate email must fail");
        assert!(matches!(error, AdminError::EmailTaken), "got {error:?}");
    }
    assert_eq!(count_email_rows(ctx.pool(), "alice@example.com").await, 1);

    // Concurrent inserts race on the unique email index rather than a check-then-insert.
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for (index, id) in ["usr_race_a", "usr_race_b"].into_iter().enumerate() {
        let store = ctx.store.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            let email = if index == 0 {
                "Race@Example.com"
            } else {
                " race@EXAMPLE.COM "
            };
            store
                .create_user(
                    &uid(id),
                    create_input(email, "Racer", "race-password-123", Role::Auditor),
                )
                .await
        }));
    }
    let mut succeeded = 0;
    let mut taken = 0;
    for handle in handles {
        match handle.await.expect("join task") {
            Ok(user) => {
                assert_eq!(user.email, "race@example.com");
                assert_eq!(user.status, "active");
                succeeded += 1;
            }
            Err(AdminError::EmailTaken) => taken += 1,
            Err(other) => panic!("unexpected concurrent create error: {other:?}"),
        }
    }
    assert_eq!((succeeded, taken), (1, 1));
    assert_eq!(count_email_rows(ctx.pool(), "race@example.com").await, 1);

    ctx.finish().await;
}

#[tokio::test]
async fn update_user_applies_optional_fields_and_enforces_forbid_owner_target_atomically() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let member_id = uid("usr_member_u");
    let member = ctx
        .store
        .create_user(
            &member_id,
            create_input(
                "member@example.com",
                "Initial",
                "initial-pass-123",
                Role::Member,
            ),
        )
        .await
        .expect("create member");

    let renamed = ctx
        .store
        .update_user(
            &member_id,
            UpdateUserInput {
                display_name: Some("Renamed".to_owned()),
                ..Default::default()
            },
            true,
        )
        .await
        .expect("update display name");
    assert_eq!(renamed.user.display_name, "Renamed");
    assert_eq!(renamed.user.role, Role::Member);
    assert_eq!(renamed.user.status, "active");
    assert_eq!(renamed.user.email, "member@example.com");
    assert!(renamed.user.updated_at >= member.updated_at);
    assert!(renamed.owned_device_ids.is_empty());

    let password_changed = ctx
        .store
        .update_user(
            &member_id,
            UpdateUserInput {
                password: Some("replacement-pass-456".to_owned()),
                ..Default::default()
            },
            true,
        )
        .await
        .expect("update password");
    assert_eq!(password_changed.user.display_name, "Renamed");
    assert_eq!(password_changed.user.role, Role::Member);
    assert!(password_changed.owned_device_ids.is_empty());
    let hash = stored_password_hash(ctx.pool(), &member_id).await;
    assert!(!bcrypt::verify("initial-pass-123", &hash).expect("verify old"));
    assert!(bcrypt::verify("replacement-pass-456", &hash).expect("verify new"));

    let role_changed = ctx
        .store
        .update_user(
            &member_id,
            UpdateUserInput {
                role: Some(Role::Auditor),
                ..Default::default()
            },
            true,
        )
        .await
        .expect("promote to auditor");
    assert_eq!(role_changed.user.role, Role::Auditor);
    assert_eq!(role_changed.user.status, "active");

    // Non-owner target still succeeds when forbid_owner_target is set.
    let non_owner_forbid = ctx
        .store
        .update_user(
            &member_id,
            UpdateUserInput {
                display_name: Some("Auditor Name".to_owned()),
                ..Default::default()
            },
            true,
        )
        .await
        .expect("forbid_owner_target allows non-owner");
    assert_eq!(non_owner_forbid.user.display_name, "Auditor Name");

    // forbid_owner_target protects an owner target and rolls back every field.
    let owner_id = uid("usr_owner_target");
    ctx.store
        .create_user(
            &owner_id,
            create_input(
                "owner-target@example.com",
                "Owner",
                "owner-original-pass",
                Role::Owner,
            ),
        )
        .await
        .expect("create owner target");
    let hash_before = stored_password_hash(ctx.pool(), &owner_id).await;

    for input in [
        UpdateUserInput {
            display_name: Some("Compromised".to_owned()),
            password: Some("attacker-password-1".to_owned()),
            ..Default::default()
        },
        UpdateUserInput {
            role: Some(Role::Member),
            ..Default::default()
        },
        UpdateUserInput {
            status: Some("disabled".to_owned()),
            ..Default::default()
        },
    ] {
        let error = ctx
            .store
            .update_user(&owner_id, input, true)
            .await
            .expect_err("owner target must be rejected");
        assert!(
            matches!(error, AdminError::OwnerUpdateForbidden),
            "got {error:?}"
        );
    }

    let (owner_after, _) = ctx
        .store
        .user_for_login("owner-target@example.com")
        .await
        .expect("load owner")
        .expect("owner still exists");
    assert_eq!(owner_after.display_name, "Owner");
    assert_eq!(owner_after.role, Role::Owner);
    assert_eq!(owner_after.status, "active");
    assert_eq!(
        stored_password_hash(ctx.pool(), &owner_id).await,
        hash_before
    );
    assert!(bcrypt::verify("owner-original-pass", &hash_before).expect("owner password unchanged"));

    for forbid in [false, true] {
        let error = ctx
            .store
            .update_user(
                &uid("usr_does_not_exist"),
                UpdateUserInput {
                    display_name: Some("Nobody".to_owned()),
                    ..Default::default()
                },
                forbid,
            )
            .await
            .expect_err("missing user");
        assert!(matches!(error, AdminError::NotFound), "got {error:?}");
    }
    let missing_role_error = ctx
        .store
        .update_user(
            &uid("usr_does_not_exist"),
            UpdateUserInput {
                role: Some(Role::Admin),
                ..Default::default()
            },
            false,
        )
        .await
        .expect_err("missing user on role update");
    assert!(matches!(missing_role_error, AdminError::NotFound));

    ctx.finish().await;
}

#[tokio::test]
async fn update_and_delete_protect_last_active_owner() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let owner_id = uid("usr_sole_owner");
    ctx.store
        .create_user(
            &owner_id,
            create_input(
                "sole@example.com",
                "Sole Owner",
                "sole-owner-pass-1",
                Role::Owner,
            ),
        )
        .await
        .expect("create sole owner");
    ctx.store
        .create_session(
            "sole-owner-session-hash",
            "ses_sole_owner",
            &owner_id,
            OffsetDateTime::now_utc() + Duration::hours(1),
            "127.0.0.1",
            "test",
        )
        .await
        .expect("create owner session");

    for input in [
        UpdateUserInput {
            role: Some(Role::Admin),
            ..Default::default()
        },
        UpdateUserInput {
            status: Some("disabled".to_owned()),
            ..Default::default()
        },
    ] {
        let error = ctx
            .store
            .update_user(&owner_id, input, false)
            .await
            .expect_err("last active owner removal blocked");
        assert!(
            matches!(error, AdminError::LastActiveOwner),
            "got {error:?}"
        );
    }
    let error = ctx
        .store
        .delete_user(&owner_id)
        .await
        .expect_err("last active owner delete blocked");
    assert!(
        matches!(error, AdminError::LastActiveOwner),
        "got {error:?}"
    );

    // Rejected operations must not touch status, sessions, or roles.
    assert_eq!(
        ctx.store
            .session_user("sole-owner-session-hash", OffsetDateTime::now_utc())
            .await
            .expect("session query")
            .map(|user| user.id),
        Some(owner_id.clone())
    );
    assert_eq!(active_owner_count(ctx.pool()).await, 1);

    // Non-removing updates on the sole active owner remain allowed.
    let noop = ctx
        .store
        .update_user(
            &owner_id,
            UpdateUserInput {
                role: Some(Role::Owner),
                status: Some("active".to_owned()),
                display_name: Some("Still Owner".to_owned()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("non-removing update on sole owner");
    assert_eq!(noop.user.display_name, "Still Owner");
    assert_eq!(noop.user.role, Role::Owner);

    // A second active owner allows removal of the other one, then protects the remainder.
    let second_owner = uid("usr_second_owner");
    ctx.store
        .create_user(
            &second_owner,
            create_input(
                "second@example.com",
                "Second",
                "second-owner-pass-1",
                Role::Owner,
            ),
        )
        .await
        .expect("create second owner");
    let demoted = ctx
        .store
        .update_user(
            &second_owner,
            UpdateUserInput {
                role: Some(Role::Admin),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("demote one of two active owners");
    assert_eq!(demoted.user.role, Role::Admin);
    assert_eq!(active_owner_count(ctx.pool()).await, 1);

    let disable_remaining = ctx
        .store
        .update_user(
            &owner_id,
            UpdateUserInput {
                status: Some("disabled".to_owned()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect_err("cannot disable remaining active owner");
    assert!(matches!(disable_remaining, AdminError::LastActiveOwner));

    // Deleting one of two active owners succeeds and leaves the other intact.
    ctx.store
        .update_user(
            &second_owner,
            UpdateUserInput {
                role: Some(Role::Owner),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("re-promote second owner");
    let deleted_ids = ctx
        .store
        .delete_user(&second_owner)
        .await
        .expect("delete one of two active owners");
    assert!(deleted_ids.is_empty());
    assert_eq!(active_owner_count(ctx.pool()).await, 1);

    // Deleting a disabled owner is allowed even when a single active owner remains.
    let disabled_owner = uid("usr_disabled_owner");
    ctx.store
        .create_user(
            &disabled_owner,
            create_input(
                "disabled-owner@example.com",
                "Disabled",
                "disabled-owner-pass",
                Role::Owner,
            ),
        )
        .await
        .expect("create second owner for disable");
    ctx.store
        .update_user(
            &disabled_owner,
            UpdateUserInput {
                status: Some("disabled".to_owned()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("disable non-last owner");
    assert_eq!(active_owner_count(ctx.pool()).await, 1);
    ctx.store
        .delete_user(&disabled_owner)
        .await
        .expect("delete disabled owner while another active owner exists");
    assert_eq!(active_owner_count(ctx.pool()).await, 1);

    let missing_delete = ctx
        .store
        .delete_user(&uid("usr_missing_delete"))
        .await
        .expect_err("delete missing user");
    assert!(matches!(missing_delete, AdminError::NotFound));

    ctx.finish().await;
}

#[tokio::test]
async fn concurrent_owner_removals_cannot_remove_the_last_active_owner() {
    enum Removal {
        Demote,
        Disable,
        Delete,
    }

    for (first, second) in [
        (Removal::Demote, Removal::Demote),
        (Removal::Disable, Removal::Disable),
        (Removal::Delete, Removal::Delete),
        (Removal::Demote, Removal::Delete),
    ] {
        let Some(ctx) = TestContext::new().await else {
            return;
        };
        let first_id = uid("usr_concurrent_owner_a");
        let second_id = uid("usr_concurrent_owner_b");
        for (id, email) in [
            (&first_id, "concurrent-a@example.com"),
            (&second_id, "concurrent-b@example.com"),
        ] {
            ctx.store
                .create_user(
                    id,
                    create_input(email, "Concurrent Owner", "concurrent-pass-1", Role::Owner),
                )
                .await
                .expect("create concurrent owner");
        }
        assert_eq!(active_owner_count(ctx.pool()).await, 2);

        let barrier = Arc::new(Barrier::new(2));
        let spawn_removal = |target: UserId, operation: &Removal| {
            let store = ctx.store.clone();
            let barrier = barrier.clone();
            let disable = matches!(operation, Removal::Disable);
            let demote = matches!(operation, Removal::Demote);
            let delete = matches!(operation, Removal::Delete);
            tokio::spawn(async move {
                barrier.wait().await;
                if delete {
                    store.delete_user(&target).await.map(|_| ())
                } else {
                    store
                        .update_user(
                            &target,
                            UpdateUserInput {
                                role: if demote { Some(Role::Admin) } else { None },
                                status: if disable {
                                    Some("disabled".to_owned())
                                } else {
                                    None
                                },
                                ..Default::default()
                            },
                            false,
                        )
                        .await
                        .map(|_| ())
                }
            })
        };
        let left = spawn_removal(first_id.clone(), &first);
        let right = spawn_removal(second_id.clone(), &second);
        let left = left.await.expect("left task");
        let right = right.await.expect("right task");

        let outcomes = [left, right];
        let succeeded = outcomes.iter().filter(|result| result.is_ok()).count();
        let blocked = outcomes
            .iter()
            .filter(|result| matches!(result, Err(AdminError::LastActiveOwner)))
            .count();
        assert_eq!(
            (succeeded, blocked),
            (1, 1),
            "expected one success and one LastActiveOwner, got {outcomes:?}"
        );
        assert_eq!(active_owner_count(ctx.pool()).await, 1);
        ctx.finish().await;
    }
}

#[tokio::test]
async fn disable_user_revokes_personal_credentials_and_returns_owned_device_ids() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let target_id = uid("usr_disable_target");
    let other_id = uid("usr_disable_bystander");
    ctx.store
        .create_user(
            &target_id,
            create_input(
                "disableme@example.com",
                "Target",
                "target-password-123",
                Role::Admin,
            ),
        )
        .await
        .expect("create target");
    ctx.store
        .create_user(
            &other_id,
            create_input(
                "bystander@example.com",
                "Bystander",
                "bystander-password-1",
                Role::Owner,
            ),
        )
        .await
        .expect("create bystander owner");

    for (hash, session, user) in [
        ("adm-hash-target-1", "ses_target_1", &target_id),
        ("adm-hash-target-2", "ses_target_2", &target_id),
        ("adm-hash-other", "ses_other_1", &other_id),
    ] {
        ctx.store
            .create_session(
                hash,
                session,
                user,
                OffsetDateTime::now_utc() + Duration::hours(2),
                "127.0.0.1",
                "test",
            )
            .await
            .expect("seed admin session");
    }

    seed_desktop(
        ctx.pool(),
        "dev_target_1",
        Some(target_id.as_str()),
        "online",
    )
    .await;
    seed_desktop(
        ctx.pool(),
        "dev_target_2",
        Some(target_id.as_str()),
        "offline",
    )
    .await;
    seed_desktop(ctx.pool(), "dev_other", Some(other_id.as_str()), "online").await;
    seed_desktop(ctx.pool(), "dev_unowned", None, "online").await;
    seed_mobile_graph(ctx.pool(), &target_id, "disable_target", "dev_target_1").await;
    seed_mobile_graph(ctx.pool(), &other_id, "disable_other", "dev_other").await;

    for (code_hash, creator, owner, device_id) in [
        ("pc-created-by-target", Some(target_id.as_str()), None, None),
        ("pc-owned-by-target", None, Some(target_id.as_str()), None),
        (
            "pc-target-both",
            Some(target_id.as_str()),
            Some(target_id.as_str()),
            Some("dev_target_1"),
        ),
        (
            "pc-other-user",
            Some(other_id.as_str()),
            Some(other_id.as_str()),
            Some("dev_other"),
        ),
        ("pc-legacy", None, None, None),
    ] {
        sqlx::query(
            "INSERT INTO pairing_codes (code_hash, created_by_user_id, owner_user_id, device_id, created_at, expires_at)
             VALUES ($1, $2, $3, $4, now(), now() + interval '10 minutes')",
        )
        .bind(code_hash)
        .bind(creator)
        .bind(owner)
        .bind(device_id)
        .execute(ctx.pool())
        .await
        .expect("seed pairing code");
    }

    // Non-disable updates do not cascade revocations and do not report owned desktops.
    let renamed = ctx
        .store
        .update_user(
            &target_id,
            UpdateUserInput {
                display_name: Some("Target Renamed".to_owned()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("rename target without disabling");
    assert!(renamed.owned_device_ids.is_empty());
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1",
            &target_id,
        )
        .await,
        2
    );

    let outcome = ctx
        .store
        .update_user(
            &target_id,
            UpdateUserInput {
                status: Some("disabled".to_owned()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("disable target");
    assert_eq!(outcome.user.status, "disabled");
    assert_eq!(outcome.user.display_name, "Target Renamed");
    assert_eq!(outcome.user.email, "disableme@example.com");
    assert_eq!(outcome.user.role, Role::Admin);
    assert!(!format!("{outcome:?}").contains("$2"));
    assert_eq!(
        outcome.owned_device_ids,
        vec![device_id("dev_target_1"), device_id("dev_target_2")]
    );

    // Web sessions revoked: old tokens no longer resolve, bystander session still works.
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1",
            &target_id,
        )
        .await,
        0
    );
    assert_eq!(
        ctx.store
            .session_user("adm-hash-target-1", OffsetDateTime::now_utc())
            .await
            .expect("disabled session lookup"),
        None
    );
    assert_eq!(
        ctx.store
            .session_user("adm-hash-other", OffsetDateTime::now_utc())
            .await
            .expect("bystander session lookup")
            .map(|user| user.id),
        Some(other_id.clone())
    );

    // Mobile tokens cleared and rows marked revoked with revoked_at set; rows remain.
    let mobile_rows = sqlx::query(
        "SELECT status, access_token_hash, refresh_token_hash, previous_refresh_token_hash,
                access_expires_at, refresh_expires_at, previous_refresh_expires_at, revoked_at
         FROM mobile_devices WHERE user_id = $1",
    )
    .bind(target_id.as_str())
    .fetch_all(ctx.pool())
    .await
    .expect("target mobile devices");
    assert_eq!(mobile_rows.len(), 2);
    for row in &mobile_rows {
        assert_eq!(row.get::<String, _>(0), "revoked");
        assert_eq!(row.get::<String, _>(1), "");
        assert_eq!(row.get::<String, _>(2), "");
        assert_eq!(row.get::<String, _>(3), "");
        assert_eq!(row.get::<Option<OffsetDateTime>, _>(4), None);
        assert_eq!(row.get::<Option<OffsetDateTime>, _>(5), None);
        assert_eq!(row.get::<Option<OffsetDateTime>, _>(6), None);
        assert!(row.get::<Option<OffsetDateTime>, _>(7).is_some());
    }
    let other_mobile_active: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM mobile_devices
         WHERE user_id = $1 AND status = 'active' AND access_token_hash <> '' AND refresh_token_hash <> ''",
    )
    .bind(other_id.as_str())
    .fetch_one(ctx.pool())
    .await
    .expect("bystander mobile devices");
    assert_eq!(other_mobile_active, 2);

    // Owned desktops remain for audit with tokens cleared and status revoked; others untouched.
    let desktop_rows = sqlx::query(
        "SELECT owner_user_id, status, device_token_hash, pairing_token_hash, pairing_expires_at
         FROM devices WHERE owner_user_id = $1 ORDER BY id",
    )
    .bind(target_id.as_str())
    .fetch_all(ctx.pool())
    .await
    .expect("owned desktops");
    assert_eq!(desktop_rows.len(), 2);
    for row in &desktop_rows {
        assert_eq!(row.get::<String, _>(0), target_id.as_str());
        assert_eq!(row.get::<String, _>(1), "revoked");
        assert_eq!(row.get::<String, _>(2), "");
        assert_eq!(row.get::<String, _>(3), "");
        assert_eq!(row.get::<Option<OffsetDateTime>, _>(4), None);
    }
    let bystander_desktop =
        sqlx::query("SELECT status, device_token_hash FROM devices WHERE id = 'dev_other'")
            .fetch_one(ctx.pool())
            .await
            .expect("bystander desktop");
    assert_eq!(bystander_desktop.get::<String, _>(0), "online");
    assert_eq!(
        bystander_desktop.get::<String, _>(1),
        "device-token-dev_other"
    );
    let unowned_desktop = sqlx::query("SELECT status FROM devices WHERE id = 'dev_unowned'")
        .fetch_one(ctx.pool())
        .await
        .expect("unowned desktop");
    assert_eq!(unowned_desktop.get::<String, _>(0), "online");

    // Desktop pairing codes created by or owned by target removed; other codes survive.
    let remaining_codes: Vec<String> =
        sqlx::query_scalar("SELECT code_hash FROM pairing_codes ORDER BY code_hash")
            .fetch_all(ctx.pool())
            .await
            .expect("remaining pairing codes");
    assert_eq!(
        remaining_codes,
        vec!["pc-legacy".to_owned(), "pc-other-user".to_owned()]
    );

    // Disabled user cannot log in or create a fresh admin session.
    let service = AdminService::new(Arc::new(ctx.store.clone()));
    let login = service
        .login(
            "disableme@example.com",
            "target-password-123",
            "127.0.0.1",
            "test",
        )
        .await;
    assert!(matches!(login, Err(AdminError::Forbidden)), "got {login:?}");
    let fresh_session = ctx
        .store
        .create_session(
            "adm-hash-new-after-disable",
            "ses_after_disable",
            &target_id,
            OffsetDateTime::now_utc() + Duration::hours(1),
            "127.0.0.1",
            "test",
        )
        .await;
    assert!(matches!(fresh_session, Err(AdminError::Forbidden)));

    ctx.finish().await;
}

#[tokio::test]
async fn delete_user_cleans_dependents_in_fk_safe_order_and_returns_owned_device_ids() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let target_id = uid("usr_delete_target");
    let other_id = uid("usr_delete_bystander");
    ctx.store
        .create_user(
            &target_id,
            create_input(
                "deleteme@example.com",
                "Delete Me",
                "delete-password-123",
                Role::Admin,
            ),
        )
        .await
        .expect("create target");
    ctx.store
        .create_user(
            &other_id,
            create_input(
                "keepme@example.com",
                "Keep Me",
                "keep-password-1234",
                Role::Owner,
            ),
        )
        .await
        .expect("create bystander");

    seed_desktop(ctx.pool(), "dev_del_1", Some(target_id.as_str()), "online").await;
    seed_desktop(ctx.pool(), "dev_del_2", Some(target_id.as_str()), "online").await;
    seed_desktop(ctx.pool(), "dev_keep", Some(other_id.as_str()), "online").await;
    seed_mobile_graph(ctx.pool(), &target_id, "del", "dev_del_1").await;
    seed_mobile_graph(ctx.pool(), &other_id, "keep", "dev_keep").await;

    for (hash, session, user) in [
        ("del-ses-hash-1", "ses_del_1", &target_id),
        ("del-ses-hash-2", "ses_del_2", &target_id),
        ("keep-ses-hash", "ses_keep_1", &other_id),
    ] {
        ctx.store
            .create_session(
                hash,
                session,
                user,
                OffsetDateTime::now_utc() + Duration::hours(2),
                "127.0.0.1",
                "test",
            )
            .await
            .expect("seed session");
    }

    // A pairing code owned by the bystander points at the target's desktop; keeping the
    // desktop row revoked (rather than deleting it) must preserve this reference.
    sqlx::query(
        "INSERT INTO pairing_codes (code_hash, created_by_user_id, owner_user_id, device_id, created_at, expires_at)
         VALUES ('pc-target-created', $1, NULL, 'dev_del_1', now(), now() + interval '10 minutes'),
                ('pc-target-owned', NULL, $1, NULL, now(), now() + interval '10 minutes'),
                ('pc-bystander-on-target-desktop', $2, $2, 'dev_del_1', now(), now() + interval '10 minutes')",
    )
    .bind(target_id.as_str())
    .bind(other_id.as_str())
    .execute(ctx.pool())
    .await
    .expect("seed pairing codes");

    // Enforce foreign keys that the baseline schema leaves implicit so PostgreSQL itself rejects
    // any wrong delete order or orphaned child reference.
    for ddl in [
        "ALTER TABLE admin_sessions ADD CONSTRAINT fk_test_as_user FOREIGN KEY (user_id) REFERENCES users(id)",
        "ALTER TABLE mobile_devices ADD CONSTRAINT fk_test_md_user FOREIGN KEY (user_id) REFERENCES users(id)",
        "ALTER TABLE mobile_access_grants ADD CONSTRAINT fk_test_mag_user FOREIGN KEY (user_id) REFERENCES users(id)",
        "ALTER TABLE mobile_access_grants ADD CONSTRAINT fk_test_mag_md FOREIGN KEY (mobile_device_id) REFERENCES mobile_devices(id)",
        "ALTER TABLE mobile_pairing_codes ADD CONSTRAINT fk_test_mpc_user FOREIGN KEY (user_id) REFERENCES users(id)",
        "ALTER TABLE mobile_pairing_codes ADD CONSTRAINT fk_test_mpc_md FOREIGN KEY (mobile_device_id) REFERENCES mobile_devices(id)",
        "ALTER TABLE mobile_workspace_preferences ADD CONSTRAINT fk_test_mwp_user FOREIGN KEY (user_id) REFERENCES users(id)",
        "ALTER TABLE pairing_codes ADD CONSTRAINT fk_test_pc_creator FOREIGN KEY (created_by_user_id) REFERENCES users(id)",
        "ALTER TABLE pairing_codes ADD CONSTRAINT fk_test_pc_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)",
        "ALTER TABLE pairing_codes ADD CONSTRAINT fk_test_pc_device FOREIGN KEY (device_id) REFERENCES devices(id)",
    ] {
        sqlx::query(ddl)
            .execute(ctx.pool())
            .await
            .expect("add FK constraint");
    }

    let owned_ids = ctx
        .store
        .delete_user(&target_id)
        .await
        .expect("delete target with FK constraints enforced");
    assert_eq!(
        owned_ids,
        vec![device_id("dev_del_1"), device_id("dev_del_2")]
    );

    assert_eq!(
        ctx.store
            .user_for_login("deleteme@example.com")
            .await
            .expect("user lookup after delete"),
        None
    );
    assert!(
        !ctx.store
            .list_users()
            .await
            .expect("list users")
            .iter()
            .any(|user| user.id == target_id)
    );

    for sql in [
        "SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1",
        "SELECT COUNT(*) FROM mobile_devices WHERE user_id = $1",
        "SELECT COUNT(*) FROM mobile_access_grants WHERE user_id = $1",
        "SELECT COUNT(*) FROM mobile_pairing_codes WHERE user_id = $1",
        "SELECT COUNT(*) FROM mobile_workspace_preferences WHERE user_id = $1",
        "SELECT COUNT(*) FROM pairing_codes WHERE created_by_user_id = $1 OR owner_user_id = $1",
    ] {
        assert_eq!(
            count_user_rows(ctx.pool(), sql, &target_id).await,
            0,
            "{sql}"
        );
    }

    // Bystander rows remain intact.
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM admin_sessions WHERE user_id = $1",
            &other_id,
        )
        .await,
        1
    );
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM mobile_devices WHERE user_id = $1",
            &other_id,
        )
        .await,
        2
    );
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM mobile_access_grants WHERE user_id = $1",
            &other_id,
        )
        .await,
        2
    );
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM mobile_pairing_codes WHERE user_id = $1",
            &other_id,
        )
        .await,
        2
    );
    assert_eq!(
        count_user_rows(
            ctx.pool(),
            "SELECT COUNT(*) FROM mobile_workspace_preferences WHERE user_id = $1",
            &other_id,
        )
        .await,
        2
    );

    // Target desktops remain revoked for audit and still satisfy pairing_codes.device_id.
    let revoked_desktops: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM devices
         WHERE owner_user_id = $1 AND status = 'revoked' AND device_token_hash = '' AND pairing_token_hash = ''",
    )
    .bind(target_id.as_str())
    .fetch_one(ctx.pool())
    .await
    .expect("revoked desktops count");
    assert_eq!(revoked_desktops, 2);
    let cross_link: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pairing_codes pc JOIN devices d ON d.id = pc.device_id
         WHERE pc.code_hash = 'pc-bystander-on-target-desktop' AND d.status = 'revoked'",
    )
    .fetch_one(ctx.pool())
    .await
    .expect("cross link check");
    assert_eq!(cross_link, 1);

    ctx.finish().await;
}

#[tokio::test]
async fn admin_service_lifecycle_uses_store_projections_and_bcrypt_credentials() {
    let Some(ctx) = TestContext::new().await else {
        return;
    };
    let store = Arc::new(ctx.store.clone());
    let service = AdminService::new(store);
    let owner = ctx
        .store
        .create_user(
            &uid("usr_service_owner"),
            create_input(
                "svc-owner@example.com",
                "Service Owner",
                "svc-owner-pass-1",
                Role::Owner,
            ),
        )
        .await
        .expect("seed owner");
    let admin_actor = admin_actor();

    let created = service
        .create_user(
            &owner,
            create_input(
                "  Service.Member@Example.COM ",
                "Service Member",
                "member-pass-123",
                Role::Member,
            ),
        )
        .await
        .expect("service create user");
    assert_eq!(created.email, "service.member@example.com");
    assert_eq!(created.status, "active");

    let session = service
        .login(
            "SERVICE.MEMBER@example.com",
            "member-pass-123",
            "127.0.0.1",
            "agent",
        )
        .await
        .expect("login with created credentials");
    assert_eq!(session.user.id, created.id);

    // Admin actor (non-owner) cannot update an owner target through the store boundary.
    let forbidden = service
        .update_user(
            &admin_actor,
            &owner.id,
            UpdateUserInput {
                display_name: Some("Escalated".to_owned()),
                ..Default::default()
            },
        )
        .await;
    assert!(
        matches!(forbidden, Err(AdminError::OwnerUpdateForbidden)),
        "got {forbidden:?}"
    );

    let updated = service
        .update_user(
            &admin_actor,
            &created.id,
            UpdateUserInput {
                password: Some("member-pass-999".to_owned()),
                display_name: Some("Updated Member".to_owned()),
                ..Default::default()
            },
        )
        .await
        .expect("admin updates non-owner member");
    assert_eq!(updated.user.display_name, "Updated Member");
    assert!(
        service
            .login(
                "service.member@example.com",
                "member-pass-123",
                "127.0.0.1",
                "agent",
            )
            .await
            .is_err()
    );
    assert!(
        service
            .login(
                "service.member@example.com",
                "member-pass-999",
                "127.0.0.1",
                "agent",
            )
            .await
            .is_ok()
    );

    ctx.finish().await;
}
