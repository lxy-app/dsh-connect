use std::{borrow::Cow, collections::BTreeMap};

use dsh_connect_infrastructure::postgres::DatabaseError;
use sqlx::{
    PgPool,
    migrate::{Migration, MigrationType, Migrator},
    postgres::PgConnectOptions,
};

mod support;
use support::{TestDatabase, configured_postgres};

const ENT_CURRENT: &str = include_str!("fixtures/ent_current.sql");
const BASELINE_VERSION: i64 = 202_612_210_001;
const DURABLE_STATES_VERSION: i64 = 202_612_270_002;

#[tokio::test]
async fn postgres_migrations_cover_fresh_ent_and_pre_actor_databases() {
    let Some(base_options) = configured_postgres() else {
        return;
    };

    let fresh_sidecar = fresh_database(&base_options).await;
    let upgraded_sidecar = ent_database_with_additive_upgrade(&base_options).await;
    let pre_actor_sidecar = pre_actor_idempotency_table(&base_options).await;
    let baseline_only_sidecar = baseline_only_database_then_upgrade(&base_options).await;
    assert_eq!(
        fresh_sidecar, upgraded_sidecar,
        "sidecar schema must match between fresh and ent-upgrade migrations"
    );
    assert_eq!(
        fresh_sidecar, pre_actor_sidecar,
        "sidecar schema must match after pre-actor idempotency migration"
    );
    assert_eq!(
        fresh_sidecar, baseline_only_sidecar,
        "sidecar schema must match after upgrading a baseline-only database"
    );
}

async fn fresh_database(base: &PgConnectOptions) -> SidecarFingerprint {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    assert!(matches!(
        database.verify_ready().await,
        Err(DatabaseError::NotMigrated)
    ));
    database.migrate().await.expect("fresh migration");
    database
        .verify_ready()
        .await
        .expect("ready after migration");
    assert_current_schema(database.pool()).await;
    assert_migration_ledger(database.pool()).await;
    assert_sidecar_schema(database.pool()).await;
    assert_sidecar_state_machine_sql_rules(database.pool()).await;

    let reference = TestDatabase::create(base).await;
    let reference_database = reference.connect().await;
    sqlx::raw_sql(ENT_CURRENT)
        .execute(reference_database.pool())
        .await
        .expect("actual ent schema reference");
    // schema_fingerprint excludes only the new sidecar, so equality proves old
    // ent/Go tables, columns and indexes are byte-for-byte unchanged.
    assert_eq!(
        schema_fingerprint(database.pool()).await,
        schema_fingerprint(reference_database.pool()).await,
        "fresh Rust schema must match the real Go/ent columns and indexes outside the sidecar"
    );
    reference_database.close().await;
    reference.cleanup().await;

    database
        .migrate()
        .await
        .expect("idempotent migration replay");
    assert_migration_ledger(database.pool()).await;
    let fingerprint = sidecar_schema_fingerprint(database.pool()).await;
    database.close().await;
    test.cleanup().await;
    fingerprint
}

async fn ent_database_with_additive_upgrade(base: &PgConnectOptions) -> SidecarFingerprint {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    sqlx::raw_sql(ENT_CURRENT)
        .execute(database.pool())
        .await
        .expect("actual ent schema fixture");
    assert!(matches!(
        database.verify_ready().await,
        Err(DatabaseError::NotMigrated)
    ));
    sqlx::query("ALTER TABLE devices DROP COLUMN last_seen_at")
        .execute(database.pool())
        .await
        .expect("simulate pre-last_seen_at schema");
    sqlx::query(
        "INSERT INTO devices
         (id, device_name, fingerprint, connector_version, status, workspaces, scopes, created_at, updated_at)
         VALUES ('dev-legacy', 'Legacy', 'fingerprint', '0.3.3', 'offline', '[]'::jsonb, '[]'::jsonb, now(), now())",
    )
    .execute(database.pool())
    .await
    .expect("seed legacy device");

    database
        .migrate()
        .await
        .expect("adopt and upgrade ent schema");
    database
        .verify_ready()
        .await
        .expect("ready after ent adoption and sidecar migration");
    assert_current_schema(database.pool()).await;
    assert_migration_ledger(database.pool()).await;
    assert_sidecar_schema(database.pool()).await;
    let device_name: String =
        sqlx::query_scalar("SELECT device_name FROM devices WHERE id = 'dev-legacy'")
            .fetch_one(database.pool())
            .await
            .expect("legacy row survives");
    assert_eq!(device_name, "Legacy");
    sqlx::query("UPDATE devices SET last_seen_at = now() WHERE id = 'dev-legacy'")
        .execute(database.pool())
        .await
        .expect("added last_seen_at column is usable");
    let fingerprint = sidecar_schema_fingerprint(database.pool()).await;
    database.close().await;
    test.cleanup().await;
    fingerprint
}

async fn pre_actor_idempotency_table(base: &PgConnectOptions) -> SidecarFingerprint {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    sqlx::raw_sql(ENT_CURRENT)
        .execute(database.pool())
        .await
        .expect("actual ent schema fixture");
    sqlx::raw_sql(
        "DROP TABLE public.idempotency_records;
         CREATE TABLE public.idempotency_records (
             id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
             request_id VARCHAR NOT NULL,
             method VARCHAR NOT NULL,
             device_id VARCHAR NOT NULL,
             request_hash VARCHAR NOT NULL,
             result BYTEA NULL,
             error_code VARCHAR NULL,
             error_message VARCHAR NULL,
             error_retryable BOOLEAN NOT NULL DEFAULT false,
             error_details BYTEA NULL,
             created_at TIMESTAMPTZ NOT NULL,
             completed_at TIMESTAMPTZ NOT NULL
         );
         CREATE UNIQUE INDEX idempotencyrecord_request_id_unique
             ON idempotency_records (request_id);
         INSERT INTO idempotency_records
             (request_id, method, device_id, request_hash, error_retryable, created_at, completed_at)
         VALUES
             ('req-actor-migration', 'session.prompt', 'dev-1', 'legacy', false, now(), now());",
    )
    .execute(database.pool())
    .await
    .expect("pre-actor idempotency fixture");

    database
        .migrate()
        .await
        .expect("replace global request id uniqueness");
    database
        .verify_ready()
        .await
        .expect("ready after pre-actor upgrade");
    assert_current_schema(database.pool()).await;
    assert_sidecar_schema(database.pool()).await;
    let legacy_actor: Option<String> = sqlx::query_scalar(
        "SELECT actor_user_id FROM idempotency_records WHERE request_id = 'req-actor-migration'",
    )
    .fetch_one(database.pool())
    .await
    .expect("legacy idempotency row survives");
    assert_eq!(legacy_actor.as_deref(), Some(""));

    for actor in ["usr-a", "usr-b"] {
        insert_actor_request(database.pool(), actor).await;
    }
    let duplicate = sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, error_retryable, created_at, completed_at)
         VALUES ('req-actor-migration', 'usr-a', 'session.prompt', 'dev-1', 'legacy', false, now(), now())",
    )
    .execute(database.pool())
    .await;
    assert!(duplicate.is_err(), "same-actor duplicate must be rejected");
    let fingerprint = sidecar_schema_fingerprint(database.pool()).await;
    database.close().await;
    test.cleanup().await;
    fingerprint
}

async fn baseline_only_database_then_upgrade(base: &PgConnectOptions) -> SidecarFingerprint {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    // Simulate an installation that already adopted only the baseline migration.
    baseline_only_migrator()
        .run(database.pool())
        .await
        .expect("apply baseline-only migration");
    let sidecar_before: Option<String> =
        sqlx::query_scalar("SELECT to_regclass('public.durable_command_states')::text")
            .fetch_one(database.pool())
            .await
            .expect("sidecar regclass lookup");
    assert!(sidecar_before.is_none());
    assert!(matches!(
        database.verify_ready().await,
        Err(DatabaseError::NotMigrated)
    ));

    // Upgrade applies only the sidecar migration and satisfies verify_ready.
    database
        .migrate()
        .await
        .expect("incremental sidecar migration");
    database
        .verify_ready()
        .await
        .expect("ready after incremental sidecar migration");
    assert_current_schema(database.pool()).await;
    assert_migration_ledger(database.pool()).await;
    assert_sidecar_schema(database.pool()).await;
    let fingerprint = sidecar_schema_fingerprint(database.pool()).await;

    // Missing sidecar table despite ledger entry is incompatible, not ready.
    sqlx::query("DROP TABLE durable_command_states")
        .execute(database.pool())
        .await
        .expect("drop sidecar table");
    assert!(matches!(
        database.verify_ready().await,
        Err(DatabaseError::IncompatibleSchema)
    ));
    database.close().await;
    test.cleanup().await;
    fingerprint
}

fn baseline_only_migrator() -> Migrator {
    Migrator {
        migrations: Cow::Owned(vec![Migration::new(
            BASELINE_VERSION,
            "ent_baseline".into(),
            MigrationType::Simple,
            include_str!("../../../migrations/202612210001_ent_baseline.sql").into(),
            false,
        )]),
        ..Migrator::DEFAULT
    }
}

async fn insert_actor_request(pool: &PgPool, actor: &str) {
    sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, error_retryable, created_at, completed_at)
         VALUES ('req-actor-migration', $1, 'session.prompt', 'dev-1', 'legacy', false, now(), now())",
    )
    .bind(actor)
    .execute(pool)
    .await
    .expect("same request id is accepted for a distinct actor");
}

async fn assert_current_schema(pool: &PgPool) {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_sqlx_migrations'
         ORDER BY table_name",
    )
    .fetch_all(pool)
    .await
    .expect("list migrated tables");
    let table_names: Vec<&str> = tables.iter().map(String::as_str).collect();
    assert_eq!(
        table_names,
        [
            "access_policies",
            "admin_sessions",
            "approval_policies",
            "attachment_blobs",
            "audit_entries",
            "devices",
            "durable_command_states",
            "expert_releases",
            "experts",
            "idempotency_records",
            "invitation_verifications",
            "invitations",
            "mobile_access_grants",
            "mobile_devices",
            "mobile_pairing_codes",
            "mobile_workspace_preferences",
            "pairing_codes",
            "session_attachments",
            "users",
        ]
    );
    let workspace_type: String = sqlx::query_scalar(
        "SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'workspaces'",
    )
    .fetch_one(pool)
    .await
    .expect("workspace column type");
    assert_eq!(workspace_type, "jsonb");
}

async fn assert_migration_ledger(pool: &PgPool) {
    let versions: Vec<i64> =
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations ORDER BY version")
            .fetch_all(pool)
            .await
            .expect("read SQLx migration ledger");
    assert_eq!(versions, [BASELINE_VERSION, DURABLE_STATES_VERSION]);
}

async fn assert_sidecar_schema(pool: &PgPool) {
    let columns = sqlx::query_as::<_, (String, String, String, Option<String>)>(
        "SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'durable_command_states'
         ORDER BY ordinal_position",
    )
    .fetch_all(pool)
    .await
    .expect("sidecar columns");
    let summary: Vec<(&str, &str, &str)> = columns
        .iter()
        .map(|(name, data_type, nullable, _)| {
            (name.as_str(), data_type.as_str(), nullable.as_str())
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("actor_user_id", "character varying", "NO"),
            ("request_id", "character varying", "NO"),
            ("method", "character varying", "NO"),
            ("device_id", "character varying", "NO"),
            ("request_hash", "character varying", "NO"),
            ("wire_request_id", "character varying", "NO"),
            ("state", "character varying", "NO"),
            ("owner_instance_id", "character varying", "NO"),
            ("created_at", "timestamp with time zone", "NO"),
            ("updated_at", "timestamp with time zone", "NO"),
        ]
    );
    assert_eq!(
        columns[0].3.as_deref(),
        Some("''::character varying"),
        "bootstrap actor defaults to the empty actor namespace"
    );

    let constraints = sqlx::query_as::<_, (String, String)>(
        "SELECT conname, pg_get_constraintdef(oid)
         FROM pg_constraint
         WHERE conrelid = 'public.durable_command_states'::regclass",
    )
    .fetch_all(pool)
    .await
    .expect("sidecar constraints");
    let by_name: BTreeMap<&str, &str> = constraints
        .iter()
        .map(|(name, def)| (name.as_str(), def.as_str()))
        .collect();
    let pk = by_name
        .get("durable_command_states_pkey")
        .expect("primary key constraint");
    assert_eq!(
        pk.replace('"', ""),
        "PRIMARY KEY (actor_user_id, request_id)"
    );
    let check = by_name
        .get("durable_command_states_state_check")
        .expect("state check constraint");
    for state in ["started", "submitted", "completed", "outcome_unknown"] {
        assert!(check.contains(state), "state CHECK must mention {state}");
    }
}

async fn assert_sidecar_state_machine_sql_rules(pool: &PgPool) {
    for (index, state) in ["started", "submitted", "completed", "outcome_unknown"]
        .into_iter()
        .enumerate()
    {
        sqlx::query(
            "INSERT INTO durable_command_states
             (actor_user_id, request_id, method, device_id, request_hash,
              wire_request_id, state, owner_instance_id, created_at, updated_at)
             VALUES ('', $1, 'session.prompt', 'dev-1', 'hash', 'wire', $2, 'inst-sql', now(), now())",
        )
        .bind(format!("req-state-{index}"))
        .bind(state)
        .execute(pool)
        .await
        .expect("valid state accepted");
    }
    // Same request_id under a distinct actor namespace is allowed.
    sqlx::query(
        "INSERT INTO durable_command_states
         (actor_user_id, request_id, method, device_id, request_hash,
          wire_request_id, state, owner_instance_id, created_at, updated_at)
         VALUES ('usr-other', 'req-state-0', 'session.prompt', 'dev-1', 'hash', 'wire2', 'started', 'inst-sql', now(), now())",
    )
    .execute(pool)
    .await
    .expect("actor isolation uniqueness");

    let invalid_state = sqlx::query(
        "INSERT INTO durable_command_states
         (actor_user_id, request_id, method, device_id, request_hash,
          wire_request_id, state, owner_instance_id, created_at, updated_at)
         VALUES ('', 'req-bad-state', 'session.prompt', 'dev-1', 'hash', 'wire3', 'pending', 'inst-sql', now(), now())",
    )
    .execute(pool)
    .await;
    assert!(invalid_state.is_err(), "non-enum state must violate CHECK");

    let duplicate_key = sqlx::query(
        "INSERT INTO durable_command_states
         (actor_user_id, request_id, method, device_id, request_hash,
          wire_request_id, state, owner_instance_id, created_at, updated_at)
         VALUES ('', 'req-state-0', 'session.prompt', 'dev-1', 'hash', 'wire4', 'started', 'inst-sql', now(), now())",
    )
    .execute(pool)
    .await;
    assert!(
        duplicate_key.is_err(),
        "duplicate (actor_user_id, request_id) must violate primary key"
    );
}

type SidecarFingerprint = (String, String, String);

async fn schema_fingerprint(pool: &PgPool) -> (String, String) {
    // Excludes `_sqlx_migrations` and the new sidecar so the result fingerprints
    // only Go/ent tables, proving baseline/ent schema and indexes are unchanged.
    let columns = sqlx::query_scalar(
        "SELECT md5(string_agg(definition, E'\\n' ORDER BY definition))
         FROM (
             SELECT concat_ws('|',
                 table_name, column_name, ordinal_position, data_type, udt_name,
                 is_nullable, coalesce(column_default, '<none>'),
                 is_identity, coalesce(identity_generation, '<none>')
             ) AS definition
             FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name NOT IN ('_sqlx_migrations', 'durable_command_states')
         ) AS columns",
    )
    .fetch_one(pool)
    .await
    .expect("fingerprint ent public column definitions");
    let indexes = sqlx::query_scalar(
        "SELECT md5(string_agg(indexdef, E'\\n' ORDER BY indexdef))
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename NOT IN ('_sqlx_migrations', 'durable_command_states')",
    )
    .fetch_one(pool)
    .await
    .expect("fingerprint ent public index definitions");
    (columns, indexes)
}

async fn sidecar_schema_fingerprint(pool: &PgPool) -> SidecarFingerprint {
    let columns = sqlx::query_scalar(
        "SELECT md5(string_agg(definition, E'\\n' ORDER BY definition))
         FROM (
             SELECT concat_ws('|',
                 column_name, ordinal_position, data_type, udt_name,
                 is_nullable, coalesce(column_default, '<none>')
             ) AS definition
             FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'durable_command_states'
         ) AS columns",
    )
    .fetch_one(pool)
    .await
    .expect("fingerprint sidecar column definitions");
    let indexes = sqlx::query_scalar(
        "SELECT md5(string_agg(indexdef, E'\\n' ORDER BY indexdef))
         FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = 'durable_command_states'",
    )
    .fetch_one(pool)
    .await
    .expect("fingerprint sidecar index definitions");
    let constraints = sqlx::query_scalar::<_, String>(
        "SELECT md5(string_agg(definition, E'\\n' ORDER BY definition))
         FROM (
             SELECT pg_get_constraintdef(oid) AS definition
             FROM pg_constraint
             WHERE conrelid = 'public.durable_command_states'::regclass
         ) AS constraints",
    )
    .fetch_one(pool)
    .await
    .expect("fingerprint sidecar constraint definitions");
    (columns, indexes, constraints)
}
