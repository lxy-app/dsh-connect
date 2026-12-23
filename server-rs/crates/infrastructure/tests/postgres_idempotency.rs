use std::sync::Arc;

use dsh_connect_app::{
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    StoredCommandError, StoredOutcome,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use dsh_connect_infrastructure::{idempotency::PgIdempotencyStore, postgres::PgDatabase};
use time::{Duration, OffsetDateTime};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn completed_results_round_trip_with_actor_isolation() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let store: Arc<dyn IdempotencyStore> = Arc::new(PgIdempotencyStore::new(database.clone()));
    let alice = success_record(CommandActor::Mobile(user("usr-alice")), "req-shared");
    assert_eq!(
        store.complete(&alice).await.expect("insert first actor"),
        Completion::Completed
    );
    assert_eq!(
        store.find(&alice.key).await.expect("load first actor"),
        Some(alice.clone())
    );

    let bob = success_record(CommandActor::Mobile(user("usr-bob")), "req-shared");
    assert_eq!(
        store.find(&bob.key).await.expect("other actor is absent"),
        None
    );
    assert_eq!(
        store.complete(&bob).await.expect("insert second actor"),
        Completion::Completed
    );
    let bootstrap = success_record(CommandActor::Bootstrap, "req-shared");
    assert_eq!(
        store
            .complete(&bootstrap)
            .await
            .expect("insert bootstrap namespace"),
        Completion::Completed
    );
    assert_eq!(
        store.find(&bob.key).await.expect("load second actor"),
        Some(bob)
    );
    assert_eq!(
        store
            .find(&bootstrap.key)
            .await
            .expect("load bootstrap namespace"),
        Some(bootstrap)
    );
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn failure_and_legacy_empty_error_code_replay_exactly() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let store = PgIdempotencyStore::new(database.clone());
    let failure = IdempotencyRecord {
        outcome: StoredOutcome::Failure(StoredCommandError {
            code: "command_timeout".to_owned(),
            message: "Connector command timed out".to_owned(),
            retryable: true,
            details: Some(br#"{"submitted":true}"#.to_vec()),
        }),
        ..success_record(CommandActor::Bootstrap, "req-timeout")
    };
    assert_eq!(
        store.complete(&failure).await.expect("persist failure"),
        Completion::Completed
    );
    assert_eq!(
        store.find(&failure.key).await.expect("replay failure"),
        Some(failure)
    );

    let legacy_payload = br#"{"status":"accepted"}"#.to_vec();
    sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, result,
          error_code, error_message, error_retryable, created_at, completed_at)
         VALUES ('req-empty-error', '', 'session.prompt', 'dev-1', 'legacy', $1,
                 '', NULL, false, now(), now())",
    )
    .bind(&legacy_payload)
    .execute(database.pool())
    .await
    .expect("seed historical empty error code");
    let legacy = store
        .find(&IdempotencyKey {
            actor: CommandActor::Bootstrap,
            request_id: RequestId::new("req-empty-error").expect("request id"),
        })
        .await
        .expect("load historical row")
        .expect("historical row exists");
    assert_eq!(legacy.outcome, StoredOutcome::Success(legacy_payload));
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn concurrent_completion_has_exactly_one_writer() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let store = PgIdempotencyStore::new(database.clone());
    let record = success_record(
        CommandActor::Mobile(user("usr-concurrent")),
        "req-concurrent",
    );
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let store = store.clone();
        let record = record.clone();
        tasks.spawn(async move { store.complete(&record).await.expect("atomic completion") });
    }
    let mut completions = Vec::new();
    while let Some(result) = tasks.join_next().await {
        completions.push(result.expect("completion task"));
    }
    assert_eq!(
        completions
            .iter()
            .filter(|completion| **completion == Completion::Completed)
            .count(),
        1
    );
    assert_eq!(
        completions
            .iter()
            .filter(|completion| **completion == Completion::AlreadyExists)
            .count(),
        7
    );
    assert_eq!(
        store.find(&record.key).await.expect("load winner"),
        Some(record)
    );
    database.close().await;
    test.cleanup().await;
}

async fn migrated_database(test: &TestDatabase) -> PgDatabase {
    let database = test.connect().await;
    database
        .migrate()
        .await
        .expect("migrate idempotency schema");
    database
}

fn success_record(actor: CommandActor, request_id: &str) -> IdempotencyRecord {
    let created_at = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp")
        + Duration::milliseconds(123);
    IdempotencyRecord {
        key: IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id).expect("request id"),
        },
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-1").expect("device id"),
        request_hash: "request-hash".to_owned(),
        outcome: StoredOutcome::Success(
            r#"{"requestId":"mob_wire","status":"accepted","text":"值"}"#
                .as_bytes()
                .to_vec(),
        ),
        created_at,
        completed_at: created_at,
    }
}

fn user(id: &str) -> UserId {
    UserId::new(id).expect("user id")
}
