//! Real PostgreSQL 18 integration tests for durable sidecar recovery.
//!
//! These tests use `PgIdempotencyStore`, `PgDurableStateStore` and real migrations
//! (`durable_command_states` sidecar + unchanged `idempotency_records`). They skip
//! cleanly unless `DSH_CONNECT_TEST_DATABASE_URL` is set (see `support/mod.rs`).

use std::{
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_app::{
    CommandActor, CommandEnvelope, CommandFailure, CommandIdentity, CommandRequest, CommandResult,
    CommandTransport, Completion, DurableClaim, DurableCommandRecord, DurableCommandService,
    DurableCommandState, DurableStateStore, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    IdempotencyStoreError, StoredCommandError, StoredOutcome, Submission, mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use dsh_connect_infrastructure::{
    durable_state::PgDurableStateStore, idempotency::PgIdempotencyStore, postgres::PgDatabase,
};
use time::{Duration as TimeDuration, OffsetDateTime};
use tokio::sync::Semaphore;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn claim_started_is_atomic_and_keeps_nonterminal_out_of_idempotency() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let store = PgDurableStateStore::new(database.clone());
    let key = mobile_key("usr-claim", "req-claim-race");

    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..8 {
        let store = store.clone();
        let key = key.clone();
        tasks.spawn(async move {
            let record = sidecar_candidate(&key, &format!("inst-{index}"));
            store.claim_started(&record).await.expect("atomic claim")
        });
    }
    let mut claims = Vec::new();
    while let Some(result) = tasks.join_next().await {
        claims.push(result.expect("claim task"));
    }
    assert_eq!(
        claims
            .iter()
            .filter(|claim| matches!(claim, DurableClaim::Claimed))
            .count(),
        1,
        "exactly one concurrent claimant may win started insert"
    );
    assert_eq!(
        claims
            .iter()
            .filter(|claim| matches!(claim, DurableClaim::Existing(_)))
            .count(),
        7
    );
    let sidecar = store
        .find(&key)
        .await
        .expect("find sidecar")
        .expect("sidecar row exists");
    assert_eq!(sidecar.state, DurableCommandState::Started);
    for claim in &claims {
        if let DurableClaim::Existing(existing) = claim {
            assert_eq!(existing.owner_instance_id, sidecar.owner_instance_id);
            assert_eq!(existing.state, DurableCommandState::Started);
        }
    }

    // Non-terminal state lives ONLY in sidecar, never in idempotency_records.
    let idem_count = idem_row_count(&database, &key).await;
    assert_eq!(idem_count, 0);

    // Same request_id in another actor namespace claims independently.
    let bootstrap_key = IdempotencyKey {
        actor: CommandActor::Bootstrap,
        request_id: RequestId::new("req-claim-race").expect("request"),
    };
    assert_eq!(
        store
            .claim_started(&sidecar_candidate(&bootstrap_key, "inst-boot"))
            .await
            .expect("bootstrap claim"),
        DurableClaim::Claimed
    );

    // Store-level ownership and terminal monotonicity against real PG.
    assert!(
        !store
            .mark_submitted(&key, "not-the-owner")
            .await
            .expect("wrong owner submit")
    );
    assert!(
        store
            .mark_submitted(&key, &sidecar.owner_instance_id)
            .await
            .expect("owner submit")
    );
    assert!(
        !store
            .delete_non_terminal(&key, "not-the-owner")
            .await
            .expect("wrong owner delete")
    );
    assert!(
        store
            .mark_outcome_unknown(&key)
            .await
            .expect("mark unknown terminal")
    );
    assert!(
        !store
            .mark_completed(&key)
            .await
            .expect("terminal must not regress to completed")
    );
    assert!(
        !store
            .delete_non_terminal(&key, &sidecar.owner_instance_id)
            .await
            .expect("terminal must never be deleted by NotSubmitted cleanup")
    );
    assert_eq!(
        store
            .find(&key)
            .await
            .expect("find after terminal")
            .expect("row")
            .state,
        DurableCommandState::OutcomeUnknown
    );

    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn concurrent_services_never_double_execute_and_replay_first_outcome() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let transport = Arc::new(GatedTransport::new(b"accepted".to_vec()));
    let service_one = service_with_transport(&database, transport.clone());
    let service_two = service_with_transport(&database, transport.clone());
    let req = command_request("req-cross-claim", mobile_actor("usr-race"), "hash");

    let first = tokio::spawn({
        let service = service_one.clone();
        let req = req.clone();
        async move { service.execute(req).await.expect("first admission") }
    });
    wait_gate(transport.started.clone()).await;

    // First flight claimed sidecar and entered transport; idempotency_records is
    // still empty because outcome is not terminal yet.
    let durable = PgDurableStateStore::new(database.clone());
    let sidecar = durable
        .find(&req.key)
        .await
        .expect("sidecar find")
        .expect("claimed row");
    assert_eq!(sidecar.state, DurableCommandState::Submitted);
    assert_eq!(sidecar.wire_request_id, req_wire_id(&req));
    assert_eq!(idem_row_count(&database, &req.key).await, 0);

    // A second service instance with no live flight for this key claims against PG,
    // sees Existing(submitted) and recovers to outcome_unknown WITHOUT transport.
    let second = service_two
        .execute(req.clone())
        .await
        .expect("second admission");
    assert_eq!(error(&second).code, "outcome_unknown");
    assert!(error(&second).retryable);
    assert_eq!(transport.calls(), 1);

    // When the original transport finishes, its complete hits AlreadyExists and
    // replays the already-recorded outcome rather than drifting to internal_error
    // or claiming accepted over the stored outcome.
    transport.finish.add_permits(1);
    let first_result = first.await.expect("first task");
    assert_eq!(error(&first_result).code, "outcome_unknown");
    assert_eq!(transport.calls(), 1);

    // Fresh instance replays outcome_unknown from PG indefinitely.
    let service_three = service_with_transport(&database, transport.clone());
    let replay = service_three
        .execute(req.clone())
        .await
        .expect("replay admission");
    assert_eq!(error(&replay).code, "outcome_unknown");
    assert_eq!(transport.calls(), 1);
    assert_eq!(idem_row_count(&database, &req.key).await, 1);
    assert_eq!(
        durable
            .find(&req.key)
            .await
            .expect("final sidecar find")
            .expect("row")
            .state,
        DurableCommandState::OutcomeUnknown
    );

    service_one.shutdown().await;
    service_two.shutdown().await;
    service_three.shutdown().await;
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn complete_failure_keeps_nonterminal_sidecar_for_cross_restart_recovery() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let store: Arc<dyn IdempotencyStore> = Arc::new(FailCompleteStore {
        inner: PgIdempotencyStore::new(database.clone()),
        fail: fail.clone(),
    });
    let durable = Arc::new(PgDurableStateStore::new(database.clone()));
    let transport = Arc::new(FnTransport::fixed(Ok(b"accepted".to_vec())));
    let req = command_request("req-persist-fail", mobile_actor("usr-pfail"), "hash");

    let service_one = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let first = service_one
        .execute(req.clone())
        .await
        .expect("first admission");
    assert_eq!(error(&first).code, "internal_error");
    assert_eq!(idem_row_count(&database, &req.key).await, 0);
    assert_eq!(transport.calls(), 1);
    let sidecar = durable
        .find(&req.key)
        .await
        .expect("sidecar find")
        .expect("non-terminal sidecar row retained");
    assert!(!sidecar.state.is_terminal());
    service_one.shutdown().await;

    // New service instance (no memory flights) still failing complete: preserves
    // non-terminal sidecar and does not re-invoke transport.
    let service_two = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let second = service_two
        .execute(req.clone())
        .await
        .expect("second admission");
    assert_eq!(error(&second).code, "internal_error");
    assert_eq!(transport.calls(), 1);
    assert_eq!(idem_row_count(&database, &req.key).await, 0);

    // Storage recovers: recovery writes outcome_unknown failure then marks sidecar.
    fail.store(false, Ordering::SeqCst);
    let third = service_two
        .execute(req.clone())
        .await
        .expect("third admission");
    assert_eq!(error(&third).code, "outcome_unknown");
    assert!(error(&third).retryable);
    assert_eq!(transport.calls(), 1);
    assert_eq!(
        sidecar_error_fields(&database, &req.key).await,
        ("outcome_unknown".to_owned(), true)
    );
    assert_eq!(
        durable
            .find(&req.key)
            .await
            .expect("sidecar find")
            .expect("row")
            .state,
        DurableCommandState::OutcomeUnknown
    );

    // Subsequent attempts always replay the durable outcome_unknown, never execute.
    service_two.shutdown().await;
    let service_four = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let replay = service_four
        .execute(req.clone())
        .await
        .expect("replay admission");
    assert_eq!(error(&replay).code, "outcome_unknown");
    assert_eq!(transport.calls(), 1);
    assert_eq!(idem_row_count(&database, &req.key).await, 1);

    service_four.shutdown().await;
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn already_exists_loads_matching_pg_row_and_replays_it() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;

    // Same-identity concurrent winner: AlreadyExists must find & replay winner.
    let winner_record = stored_record(
        mobile_key("usr-ae", "req-already-exists"),
        "hash",
        StoredOutcome::Success(br#"{"status":"accepted","winner":true}"#.to_vec()),
    );
    let racing_store = Arc::new(InjectFirstCompleteStore {
        inner: PgIdempotencyStore::new(database.clone()),
        first_insert: Mutex::new(Some(winner_record.clone())),
    });
    let durable = Arc::new(PgDurableStateStore::new(database.clone()));
    let transport = Arc::new(FnTransport::fixed(Ok(b"loser".to_vec())));
    let service =
        DurableCommandService::with_durable_state(racing_store, durable.clone(), transport.clone());
    let result = service
        .execute(command_request(
            "req-already-exists",
            mobile_actor("usr-ae"),
            "hash",
        ))
        .await
        .expect("admission");
    assert_eq!(ok_bytes(&result), winner_record_bytes(&winner_record));
    assert_eq!(transport.calls(), 1);
    assert_eq!(
        durable
            .find(&winner_record.key)
            .await
            .expect("sidecar find")
            .expect("sidecar row")
            .state,
        DurableCommandState::Completed
    );

    let replay = service
        .execute(command_request(
            "req-already-exists",
            mobile_actor("usr-ae"),
            "hash",
        ))
        .await
        .expect("replay admission");
    assert_eq!(ok_bytes(&replay), winner_record_bytes(&winner_record));
    assert_eq!(transport.calls(), 1);
    shutdown(&service).await;

    // Different-identity row with same key: conflict, never replay other input.
    let foreign_record = stored_record(
        mobile_key("usr-ae", "req-already-exists-foreign"),
        "foreign-hash",
        StoredOutcome::Success(b"foreign".to_vec()),
    );
    let foreign_store = Arc::new(InjectFirstCompleteStore {
        inner: PgIdempotencyStore::new(database.clone()),
        first_insert: Mutex::new(Some(foreign_record.clone())),
    });
    let foreign_transport = Arc::new(FnTransport::fixed(Ok(b"loser".to_vec())));
    let foreign_service = DurableCommandService::with_durable_state(
        foreign_store,
        Arc::new(PgDurableStateStore::new(database.clone())),
        foreign_transport.clone(),
    );
    let conflict = foreign_service
        .execute(command_request(
            "req-already-exists-foreign",
            mobile_actor("usr-ae"),
            "hash",
        ))
        .await
        .expect("admission");
    assert_eq!(error(&conflict).code, "idempotency_conflict");
    assert_eq!(foreign_transport.calls(), 1);
    let stored = PgIdempotencyStore::new(database.clone())
        .find(&foreign_record.key)
        .await
        .expect("find foreign")
        .expect("foreign row");
    assert_eq!(stored.outcome, foreign_record.outcome);
    foreign_service.shutdown().await;

    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn startup_sweep_and_lazy_recovery_replay_outcome_unknown_without_transport() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let durable = Arc::new(PgDurableStateStore::new(database.clone()));

    let base_time = OffsetDateTime::now_utc() - TimeDuration::seconds(60);
    let mut specs = Vec::new();
    for (index, (request_id, actor, state)) in [
        (
            "req-leftover-1",
            mobile_actor("usr-sweep"),
            DurableCommandState::Started,
        ),
        (
            "req-leftover-2",
            mobile_actor("usr-sweep"),
            DurableCommandState::Submitted,
        ),
        (
            "req-leftover-3",
            CommandActor::Bootstrap,
            DurableCommandState::Submitted,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let key = IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id).expect("request id"),
        };
        let mut record = sidecar_candidate(&key, "crashed-instance");
        record.created_at = base_time + TimeDuration::seconds(index as i64);
        record.updated_at = record.created_at;
        durable.claim_started(&record).await.expect("seed claim");
        if state == DurableCommandState::Submitted {
            durable
                .mark_submitted(&key, "crashed-instance")
                .await
                .expect("seed submitted");
        }
        assert_eq!(
            record.wire_request_id,
            mobile_wire_request_id(
                match &key.actor {
                    CommandActor::Bootstrap => None,
                    CommandActor::Mobile(user_id) => Some(user_id),
                },
                &key.request_id
            )
        );
        specs.push((key, state));
    }

    let transport = Arc::new(FnTransport::fixed(Ok(b"must-not-be-sent".to_vec())));
    let service = DurableCommandService::with_durable_state(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        durable.clone(),
        transport.clone(),
    );

    // Bounded batch sweep resolves only up to limit and never calls transport.
    assert_eq!(
        service
            .recover_non_terminal_batch(2)
            .await
            .expect("batch 1"),
        2
    );
    assert_eq!(durable.list_non_terminal(10).await.expect("list").len(), 1);
    assert_eq!(
        service
            .recover_non_terminal_batch(2)
            .await
            .expect("batch 2"),
        1
    );
    assert!(
        durable
            .list_non_terminal(10)
            .await
            .expect("empty")
            .is_empty()
    );
    assert_eq!(
        service
            .recover_non_terminal_batch(2)
            .await
            .expect("batch 3"),
        0
    );
    assert_eq!(transport.calls(), 0);

    // Each key replays outcome_unknown through execute() across fresh service
    // instances without transport, and non-Bootstrap actor_user_id round-trips.
    for (key, _) in &specs {
        let mut req = command_request(key.request_id.as_str(), key.actor.clone(), "hash");
        req.identity.request_hash = sidecar_request_hash(&durable, key).await;
        let replay = service.execute(req).await.expect("sweep replay");
        assert_eq!(error(&replay).code, "outcome_unknown");
    }
    assert_eq!(transport.calls(), 0);
    assert_eq!(
        durable
            .find(&specs[2].0)
            .await
            .expect("bootstrap sidecar")
            .expect("row")
            .key
            .actor,
        CommandActor::Bootstrap
    );

    // Lazy per-key recovery path (no startup sweep) for a new leftover key.
    let lazy_key = mobile_key("usr-sweep", "req-lazy-leftover");
    durable
        .claim_started(&sidecar_candidate(&lazy_key, "crashed-lazy"))
        .await
        .expect("lazy seed claim");
    durable
        .mark_submitted(&lazy_key, "crashed-lazy")
        .await
        .expect("lazy mark submitted");
    let lazy = service
        .execute(command_request(
            "req-lazy-leftover",
            mobile_actor("usr-sweep"),
            "hash",
        ))
        .await
        .expect("lazy admission");
    assert_eq!(error(&lazy).code, "outcome_unknown");
    assert_eq!(transport.calls(), 0);
    assert_eq!(
        sidecar_error_fields(&database, &lazy_key).await,
        ("outcome_unknown".to_owned(), true)
    );

    shutdown(&service).await;
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn not_submitted_clears_sidecar_and_retries_with_same_wire_id_and_hash() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let observed_wire_ids = Arc::new(Mutex::new(Vec::new()));
    let transport = Arc::new(FnTransport {
        calls: AtomicUsize::new(0),
        handler: {
            let observed = observed_wire_ids.clone();
            Box::new(move |index, envelope| {
                lock_vec(&observed).push(envelope.wire_request_id.clone());
                if index == 0 {
                    Err(CommandFailure {
                        error: StoredCommandError {
                            code: "device_offline".to_owned(),
                            message: "connector closed before write".to_owned(),
                            retryable: true,
                            details: Some(br#"{"submitted":false}"#.to_vec()),
                        },
                        submission: Submission::NotSubmitted,
                    })
                } else {
                    Ok(br#"{"status":"accepted"}"#.to_vec())
                }
            })
        },
    });
    let durable = Arc::new(PgDurableStateStore::new(database.clone()));
    let service = DurableCommandService::with_durable_state(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        durable.clone(),
        transport.clone(),
    );
    let req = command_request("req-ns-retry", mobile_actor("usr-ns"), "hash");

    let first = service.execute(req.clone()).await.expect("first admission");
    assert_eq!(error(&first).code, "device_offline");
    assert_eq!(idem_row_count(&database, &req.key).await, 0);
    assert!(
        durable
            .find(&req.key)
            .await
            .expect("sidecar find")
            .is_none(),
        "NotSubmitted must clear the PG sidecar row"
    );

    let second = service.execute(req.clone()).await.expect("retry admission");
    assert_eq!(ok_bytes(&second), br#"{"status":"accepted"}"#.to_vec());
    assert_eq!(transport.calls(), 2);
    assert_eq!(idem_row_count(&database, &req.key).await, 1);
    assert_eq!(
        durable
            .find(&req.key)
            .await
            .expect("sidecar after retry")
            .expect("row")
            .state,
        DurableCommandState::Completed
    );
    let wire_ids = lock_vec(&observed_wire_ids).clone();
    assert_eq!(wire_ids.len(), 2);
    assert_eq!(wire_ids[0], wire_ids[1]);
    assert_eq!(wire_ids[0], req_wire_id(&req));

    shutdown(&service).await;
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn legacy_idempotency_rows_and_old_schema_without_sidecar_are_safe() {
    let Some(base) = configured_postgres() else {
        return;
    };

    // 1) Migrated schema with pre-existing Go/ent idempotency_records rows and no
    // sidecar rows: pure terminal replay/conflict short-circuits before sidecar.
    let test = TestDatabase::create(&base).await;
    let database = migrated_database(&test).await;
    let legacy_payload = br#"{"status":"accepted","legacy":true}"#.to_vec();
    sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, result,
          error_code, error_message, error_retryable, created_at, completed_at)
         VALUES
         ('req-legacy-bootstrap', '', 'session.prompt', 'dev-durable', 'legacy-hash', $1,
          '', NULL, false, now(), now()),
         ('req-pre-actor', '', 'session.prompt', 'dev-durable', 'legacy-hash', $2,
          NULL, NULL, false, now(), now())",
    )
    .bind(&legacy_payload)
    .bind(&legacy_payload)
    .execute(database.pool())
    .await
    .expect("seed legacy idempotency rows");

    let transport = Arc::new(FnTransport::fixed(Ok(b"should-not-run".to_vec())));
    let durable = Arc::new(PgDurableStateStore::new(database.clone()));
    let service = DurableCommandService::with_durable_state(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        durable.clone(),
        transport.clone(),
    );
    let replay = service
        .execute(command_request(
            "req-legacy-bootstrap",
            CommandActor::Bootstrap,
            "legacy-hash",
        ))
        .await
        .expect("legacy replay");
    assert_eq!(ok_bytes(&replay), legacy_payload);
    assert!(
        durable
            .find(&IdempotencyKey {
                actor: CommandActor::Bootstrap,
                request_id: RequestId::new("req-legacy-bootstrap").expect("request"),
            })
            .await
            .expect("sidecar lookup")
            .is_none()
    );

    let pre_actor = service
        .execute(command_request(
            "req-pre-actor",
            mobile_actor("usr-newcomer"),
            "legacy-hash",
        ))
        .await
        .expect("pre-actor conflict");
    assert_eq!(error(&pre_actor).code, "idempotency_conflict");
    assert_eq!(transport.calls(), 0);
    shutdown(&service).await;
    database.close().await;
    test.cleanup().await;

    // 2) Old schema without durable_command_states table: verify_ready refuses it,
    // and execution fails closed without calling transport or writing outcomes.
    let old = TestDatabase::create(&base).await;
    let old_db = migrated_database(&old).await;
    sqlx::query("DROP TABLE durable_command_states")
        .execute(old_db.pool())
        .await
        .expect("drop sidecar to simulate old schema");
    assert!(matches!(
        old_db.verify_ready().await,
        Err(dsh_connect_infrastructure::postgres::DatabaseError::IncompatibleSchema)
    ));
    let old_transport = Arc::new(FnTransport::fixed(Ok(b"must-not-run".to_vec())));
    let old_service = DurableCommandService::with_durable_state(
        Arc::new(PgIdempotencyStore::new(old_db.clone())),
        Arc::new(PgDurableStateStore::new(old_db.clone())),
        old_transport.clone(),
    );
    let failed_closed = old_service
        .execute(command_request(
            "req-old-schema",
            mobile_actor("usr-old"),
            "hash",
        ))
        .await
        .expect("old schema admission");
    assert_eq!(error(&failed_closed).code, "internal_error");
    assert_eq!(old_transport.calls(), 0);
    let old_key = mobile_key("usr-old", "req-old-schema");
    assert_eq!(idem_row_count(&old_db, &old_key).await, 0);
    shutdown(&old_service).await;
    old_db.close().await;
    old.cleanup().await;
}

fn mobile_actor(user_id: &str) -> CommandActor {
    CommandActor::Mobile(UserId::new(user_id).expect("user id"))
}

fn mobile_key(user_id: &str, request_id: &str) -> IdempotencyKey {
    IdempotencyKey {
        actor: mobile_actor(user_id),
        request_id: RequestId::new(request_id).expect("request id"),
    }
}

fn command_request(request_id: &str, actor: CommandActor, hash: &str) -> CommandRequest {
    CommandRequest {
        key: IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id).expect("request id"),
        },
        identity: CommandIdentity {
            method: DurableMethod::SessionPrompt,
            device_id: DeviceId::new("dev-durable").expect("device id"),
            request_hash: hash.to_owned(),
        },
        params: br#"{"sessionId":"ses-durable"}"#.to_vec(),
        timeout: Duration::from_secs(5),
        authorization: None,
        submission_fence: None,
    }
}

fn req_wire_id(request: &CommandRequest) -> String {
    match &request.key.actor {
        CommandActor::Bootstrap => request.key.request_id.as_str().to_owned(),
        CommandActor::Mobile(user_id) => {
            mobile_wire_request_id(Some(user_id), &request.key.request_id)
        }
    }
}

fn sidecar_candidate(key: &IdempotencyKey, owner: &str) -> DurableCommandRecord {
    let now = OffsetDateTime::now_utc();
    let wire_request_id = match &key.actor {
        CommandActor::Bootstrap => key.request_id.as_str().to_owned(),
        CommandActor::Mobile(user_id) => mobile_wire_request_id(Some(user_id), &key.request_id),
    };
    DurableCommandRecord {
        key: key.clone(),
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-durable").expect("device id"),
        request_hash: "hash".to_owned(),
        wire_request_id,
        state: DurableCommandState::Started,
        owner_instance_id: owner.to_owned(),
        created_at: now,
        updated_at: now,
    }
}

async fn sidecar_request_hash(store: &PgDurableStateStore, key: &IdempotencyKey) -> String {
    store
        .find(key)
        .await
        .expect("sidecar find")
        .expect("sidecar row")
        .request_hash
}

async fn migrated_database(test: &TestDatabase) -> PgDatabase {
    let database = test.connect().await;
    database.migrate().await.expect("migrate schema");
    database.verify_ready().await.expect("schema ready");
    database
}

fn service_with_transport(
    database: &PgDatabase,
    transport: Arc<dyn CommandTransport>,
) -> DurableCommandService {
    DurableCommandService::with_durable_state(
        Arc::new(PgIdempotencyStore::new(database.clone())),
        Arc::new(PgDurableStateStore::new(database.clone())),
        transport,
    )
}

async fn shutdown(service: &DurableCommandService) {
    tokio::time::timeout(Duration::from_secs(5), service.shutdown())
        .await
        .expect("bounded shutdown");
}

async fn idem_row_count(database: &PgDatabase, key: &IdempotencyKey) -> i64 {
    let actor = match &key.actor {
        CommandActor::Bootstrap => "",
        CommandActor::Mobile(user_id) => user_id.as_str(),
    };
    sqlx::query_scalar(
        "SELECT count(*) FROM idempotency_records
         WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(actor)
    .bind(key.request_id.as_str())
    .fetch_one(database.pool())
    .await
    .expect("count idempotency rows")
}

async fn sidecar_error_fields(database: &PgDatabase, key: &IdempotencyKey) -> (String, bool) {
    let actor = match &key.actor {
        CommandActor::Bootstrap => "",
        CommandActor::Mobile(user_id) => user_id.as_str(),
    };
    sqlx::query_as::<_, (String, bool)>(
        "SELECT error_code, error_retryable FROM idempotency_records
         WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(actor)
    .bind(key.request_id.as_str())
    .fetch_one(database.pool())
    .await
    .expect("read idempotency error fields")
}

fn stored_record(key: IdempotencyKey, hash: &str, outcome: StoredOutcome) -> IdempotencyRecord {
    let now = OffsetDateTime::now_utc();
    IdempotencyRecord {
        key,
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-durable").expect("device"),
        request_hash: hash.to_owned(),
        outcome,
        created_at: now,
        completed_at: now,
    }
}

fn winner_record_bytes(record: &IdempotencyRecord) -> Vec<u8> {
    match &record.outcome {
        StoredOutcome::Success(bytes) => bytes.clone(),
        StoredOutcome::Failure(_) => panic!("expected success record"),
    }
}

fn ok_bytes(result: &Arc<CommandResult>) -> Vec<u8> {
    result.as_ref().as_ref().expect("success").clone()
}

fn error(result: &Arc<CommandResult>) -> StoredCommandError {
    result.as_ref().as_ref().expect_err("failure").clone()
}

async fn wait_gate(semaphore: Arc<Semaphore>) {
    semaphore.acquire().await.expect("gate").forget();
}

fn lock_vec<T>(mutex: &Mutex<Vec<T>>) -> MutexGuard<'_, Vec<T>> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

type TransportHandler =
    dyn Fn(usize, &CommandEnvelope) -> Result<Vec<u8>, CommandFailure> + Send + Sync;

struct FnTransport {
    calls: AtomicUsize,
    handler: Box<TransportHandler>,
}

impl FnTransport {
    fn fixed(result: Result<Vec<u8>, CommandFailure>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            handler: Box::new(move |_, _| result.clone()),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CommandTransport for FnTransport {
    async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        let index = self.calls.fetch_add(1, Ordering::SeqCst);
        (self.handler)(index, &command)
    }
}

struct GatedTransport {
    calls: AtomicUsize,
    started: Arc<Semaphore>,
    finish: Arc<Semaphore>,
    result: Vec<u8>,
}

impl GatedTransport {
    fn new(result: Vec<u8>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            started: Arc::new(Semaphore::new(0)),
            finish: Arc::new(Semaphore::new(0)),
            result,
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CommandTransport for GatedTransport {
    async fn execute(&self, _: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.started.add_permits(1);
        self.finish.acquire().await.expect("finish gate").forget();
        Ok(self.result.clone())
    }
}

struct FailCompleteStore {
    inner: PgIdempotencyStore,
    fail: Arc<std::sync::atomic::AtomicBool>,
}

#[async_trait]
impl IdempotencyStore for FailCompleteStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        self.inner.find(key).await
    }

    async fn complete(
        &self,
        record: &IdempotencyRecord,
    ) -> Result<Completion, IdempotencyStoreError> {
        if self.fail.load(Ordering::SeqCst) {
            return Err(IdempotencyStoreError::storage(std::io::Error::other(
                "injected complete failure",
            )));
        }
        self.inner.complete(record).await
    }
}

struct InjectFirstCompleteStore {
    inner: PgIdempotencyStore,
    first_insert: Mutex<Option<IdempotencyRecord>>,
}

#[async_trait]
impl IdempotencyStore for InjectFirstCompleteStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        self.inner.find(key).await
    }

    async fn complete(
        &self,
        record: &IdempotencyRecord,
    ) -> Result<Completion, IdempotencyStoreError> {
        let first = self
            .first_insert
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(first) = first {
            self.inner.complete(&first).await?;
        }
        self.inner.complete(record).await
    }
}
