use std::{
    collections::{HashMap, VecDeque, hash_map::Entry},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use time::OffsetDateTime;
use tokio::sync::Semaphore;

use crate::{
    CommandActor, Completion, DurableCommandRecord, DurableCommandState, DurableStateStore,
    IdempotencyKey, IdempotencyRecord, IdempotencyStore, IdempotencyStoreError,
    MemoryDurableStateStore, StoredCommandError, StoredOutcome,
};

use super::{
    CommandEnvelope, CommandFailure, CommandIdentity, CommandRequest, CommandResult,
    CommandServiceError, CommandTransport, DurableCommandService, Submission,
};

#[tokio::test]
async fn duplicate_waiters_share_one_execution_and_outcome() {
    let store = Arc::new(MemoryStore::default());
    let (transport, started, finish) = GatedTransport::new(b"accepted".to_vec());
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let first = spawn_execute(service.clone(), request("req-shared", "hash"));
    wait(started.clone()).await;
    let second = spawn_execute(service.clone(), request("req-shared", "hash"));
    tokio::task::yield_now().await;
    assert_eq!(transport.calls(), 1);
    finish.add_permits(1);
    assert_eq!(
        ok(first.await.expect("first task").expect("admission")),
        b"accepted"
    );
    assert_eq!(
        ok(second.await.expect("second task").expect("admission")),
        b"accepted"
    );
    assert_eq!(store.len(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn capacity_rejects_only_new_flights() {
    let store = Arc::new(MemoryStore::default());
    let (transport, started, finish) = GatedTransport::new(b"accepted".to_vec());
    let service = DurableCommandService::with_capacity(store, transport.clone(), 1);
    let first = spawn_execute(service.clone(), request("req-capacity", "hash"));
    wait(started).await;
    assert!(matches!(
        service.execute(request("req-other", "hash")).await,
        Err(CommandServiceError::Overloaded)
    ));
    let shared = spawn_execute(service.clone(), request("req-capacity", "hash"));
    finish.add_permits(1);
    assert_eq!(
        ok(first.await.expect("first").expect("admission")),
        b"accepted"
    );
    assert_eq!(
        ok(shared.await.expect("shared").expect("admission")),
        b"accepted"
    );
    assert_eq!(transport.calls(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn canceling_a_waiter_does_not_cancel_the_command() {
    let store = Arc::new(MemoryStore::default());
    let (transport, started, finish) = GatedTransport::new(b"accepted".to_vec());
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let waiter = spawn_execute(service.clone(), request("req-cancel", "hash"));
    wait(started).await;
    waiter.abort();
    let _ = waiter.await;
    finish.add_permits(1);
    shutdown(service).await;
    assert_eq!(transport.calls(), 1);
    assert_eq!(store.len(), 1);
}

#[tokio::test]
async fn not_submitted_failure_can_retry_with_the_same_request_id() {
    let store = Arc::new(MemoryStore::default());
    let transport = Arc::new(QueueTransport::new([
        Err(failure("device_offline", Submission::NotSubmitted)),
        Ok(b"accepted".to_vec()),
    ]));
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let first = service
        .execute(request("req-offline", "hash"))
        .await
        .expect("first result");
    assert_eq!(error(first).code, "device_offline");
    assert_eq!(store.len(), 0);
    let second = service
        .execute(request("req-offline", "hash"))
        .await
        .expect("retry result");
    assert_eq!(ok(second), b"accepted");
    assert_eq!(transport.calls(), 2);
    assert_eq!(store.len(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn submitted_unknown_failure_is_durable_and_replayed() {
    let store = Arc::new(MemoryStore::default());
    let transport = Arc::new(QueueTransport::new([Err(failure(
        "command_timeout",
        Submission::SubmittedOrUnknown,
    ))]));
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let first = service
        .execute(request("req-timeout", "hash"))
        .await
        .expect("first result");
    assert_eq!(error(first).code, "command_timeout");
    assert_eq!(store.len(), 1);
    let replay = service
        .execute(request("req-timeout", "hash"))
        .await
        .expect("replay result");
    assert_eq!(error(replay).code, "command_timeout");
    assert_eq!(transport.calls(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn mobile_result_is_restored_before_durable_persistence() {
    let store = Arc::new(MemoryStore::default());
    let request = request("req-restore", "hash");
    let wire_id = crate::mobile_wire_request_id(
        Some(&UserId::new("usr-1").expect("user")),
        &RequestId::new("req-restore").expect("request"),
    );
    let transport = Arc::new(QueueTransport::new([Ok(format!(
        r#"{{"status":"accepted","requestId":"{wire_id}"}}"#
    )
    .into_bytes())]));
    let service = DurableCommandService::new(store.clone(), transport);
    let result = service
        .execute(request.clone())
        .await
        .expect("command result");
    let expected = br#"{"requestId":"req-restore","status":"accepted"}"#.to_vec();
    assert_eq!(ok(result), expected);
    let stored = store.get(&request.key).expect("stored outcome");
    assert_eq!(stored.outcome, StoredOutcome::Success(expected));
    shutdown(service).await;
}

#[tokio::test]
async fn in_flight_and_completed_input_conflicts_do_not_execute_again() {
    let store = Arc::new(MemoryStore::default());
    let (transport, started, finish) = GatedTransport::new(b"accepted".to_vec());
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let first = spawn_execute(service.clone(), request("req-conflict", "hash-a"));
    wait(started).await;
    let conflict = service
        .execute(request("req-conflict", "hash-b"))
        .await
        .expect("flight conflict");
    assert_eq!(error(conflict).code, "idempotency_conflict");
    finish.add_permits(1);
    assert_eq!(
        ok(first.await.expect("first task").expect("admission")),
        b"accepted"
    );
    let conflict = service
        .execute(request("req-conflict", "hash-b"))
        .await
        .expect("stored conflict");
    assert_eq!(error(conflict).code, "idempotency_conflict");
    assert_eq!(transport.calls(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn shutdown_stops_admission_and_waits_for_persistence() {
    let store = Arc::new(MemoryStore::default());
    let (transport, started, finish) = GatedTransport::new(b"accepted".to_vec());
    let service = DurableCommandService::new(store.clone(), transport);
    let waiter = spawn_execute(service.clone(), request("req-shutdown", "hash"));
    wait(started).await;
    let stopping = spawn_shutdown(service.clone());
    tokio::task::yield_now().await;
    assert!(matches!(
        service.execute(request("req-late", "hash")).await,
        Err(CommandServiceError::ShuttingDown)
    ));
    finish.add_permits(1);
    assert_eq!(
        ok(waiter.await.expect("waiter task").expect("admission")),
        b"accepted"
    );
    stopping.await.expect("shutdown task");
    assert_eq!(store.len(), 1);
}

#[tokio::test]
async fn persistence_failure_returns_internal_error_without_claiming_success() {
    let store = Arc::new(MemoryStore::default());
    store.fail_complete.store(true, Ordering::SeqCst);
    let transport = Arc::new(QueueTransport::new([Ok(b"accepted".to_vec())]));
    let service = DurableCommandService::new(store.clone(), transport.clone());
    let result = service
        .execute(request("req-store-error", "hash"))
        .await
        .expect("store failure result");
    assert_eq!(error(result).code, "internal_error");
    assert_eq!(store.len(), 0);
    let retry = service
        .execute(request("req-store-error", "hash"))
        .await
        .expect("retained failure result");
    assert_eq!(error(retry).code, "internal_error");
    assert_eq!(transport.calls(), 1);
    assert_eq!(store.len(), 0);
    shutdown(service).await;
}

#[tokio::test]
async fn legacy_empty_actor_record_blocks_mobile_execution() {
    let store = Arc::new(MemoryStore::default());
    store.insert(persisted(CommandActor::Bootstrap, "req-legacy"));
    let transport = Arc::new(QueueTransport::default());
    let service = DurableCommandService::new(store, transport.clone());
    let result = service
        .execute(CommandRequest {
            key: IdempotencyKey {
                actor: CommandActor::Mobile(UserId::new("usr-mobile").expect("user")),
                request_id: RequestId::new("req-legacy").expect("request"),
            },
            ..request("req-legacy", "hash")
        })
        .await
        .expect("legacy conflict");
    assert_eq!(error(result).code, "idempotency_conflict");
    assert_eq!(transport.calls(), 0);
    shutdown(service).await;
}

fn spawn_execute(
    service: DurableCommandService,
    request: CommandRequest,
) -> tokio::task::JoinHandle<Result<Arc<CommandResult>, CommandServiceError>> {
    tokio::spawn(async move { service.execute(request).await })
}

fn spawn_shutdown(service: DurableCommandService) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move { service.shutdown().await })
}

fn request(request_id: &str, hash: &str) -> CommandRequest {
    CommandRequest {
        key: IdempotencyKey {
            actor: CommandActor::Mobile(UserId::new("usr-1").expect("user")),
            request_id: RequestId::new(request_id).expect("request"),
        },
        identity: CommandIdentity {
            method: DurableMethod::SessionPrompt,
            device_id: DeviceId::new("dev-1").expect("device"),
            request_hash: hash.to_owned(),
        },
        params: br#"{"sessionId":"ses-1"}"#.to_vec(),
        timeout: Duration::from_secs(30),
        authorization: None,
        submission_fence: None,
    }
}

fn persisted(actor: CommandActor, request_id: &str) -> IdempotencyRecord {
    let now = OffsetDateTime::now_utc();
    IdempotencyRecord {
        key: IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id).expect("request"),
        },
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-1").expect("device"),
        request_hash: "hash".to_owned(),
        outcome: StoredOutcome::Success(b"accepted".to_vec()),
        created_at: now,
        completed_at: now,
    }
}

fn failure(code: &str, submission: Submission) -> CommandFailure {
    let details: &[u8] = match submission {
        Submission::NotSubmitted => br#"{"submitted":false}"#,
        Submission::SubmittedOrUnknown => br#"{"submitted":true}"#,
    };
    CommandFailure {
        error: StoredCommandError {
            code: code.to_owned(),
            message: code.to_owned(),
            retryable: true,
            details: Some(details.to_vec()),
        },
        submission,
    }
}

fn ok(result: Arc<CommandResult>) -> Vec<u8> {
    result.as_ref().as_ref().expect("success").clone()
}

fn error(result: Arc<CommandResult>) -> StoredCommandError {
    result.as_ref().as_ref().expect_err("failure").clone()
}

async fn shutdown(service: DurableCommandService) {
    tokio::time::timeout(Duration::from_secs(2), service.shutdown())
        .await
        .expect("bounded shutdown");
}

async fn wait(semaphore: Arc<Semaphore>) {
    semaphore.acquire().await.expect("gate").forget();
}

#[derive(Default)]
struct MemoryStore {
    records: Mutex<HashMap<IdempotencyKey, IdempotencyRecord>>,
    fail_complete: AtomicBool,
}

impl MemoryStore {
    fn lock(&self) -> MutexGuard<'_, HashMap<IdempotencyKey, IdempotencyRecord>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn len(&self) -> usize {
        self.lock().len()
    }

    fn insert(&self, record: IdempotencyRecord) {
        self.lock().insert(record.key.clone(), record);
    }

    fn get(&self, key: &IdempotencyKey) -> Option<IdempotencyRecord> {
        self.lock().get(key).cloned()
    }
}

#[async_trait]
impl IdempotencyStore for MemoryStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        Ok(self.lock().get(key).cloned())
    }

    async fn complete(
        &self,
        record: &IdempotencyRecord,
    ) -> Result<Completion, IdempotencyStoreError> {
        if self.fail_complete.load(Ordering::SeqCst) {
            return Err(IdempotencyStoreError::storage(std::io::Error::other(
                "injected completion failure",
            )));
        }
        match self.lock().entry(record.key.clone()) {
            Entry::Vacant(entry) => {
                entry.insert(record.clone());
                Ok(Completion::Completed)
            }
            Entry::Occupied(_) => Ok(Completion::AlreadyExists),
        }
    }
}

struct QueueTransport {
    calls: AtomicUsize,
    results: Mutex<VecDeque<Result<Vec<u8>, CommandFailure>>>,
}

impl QueueTransport {
    fn new(results: impl IntoIterator<Item = Result<Vec<u8>, CommandFailure>>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            results: Mutex::new(results.into_iter().collect()),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl Default for QueueTransport {
    fn default() -> Self {
        Self::new([])
    }
}

#[async_trait]
impl CommandTransport for QueueTransport {
    async fn execute(&self, _: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.results
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop_front()
            .expect("unexpected command execution")
    }
}

struct GatedTransport {
    calls: AtomicUsize,
    started: Arc<Semaphore>,
    finish: Arc<Semaphore>,
    result: Vec<u8>,
}

impl GatedTransport {
    fn new(result: Vec<u8>) -> (Arc<Self>, Arc<Semaphore>, Arc<Semaphore>) {
        let started = Arc::new(Semaphore::new(0));
        let finish = Arc::new(Semaphore::new(0));
        (
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                started: started.clone(),
                finish: finish.clone(),
                result,
            }),
            started,
            finish,
        )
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

#[tokio::test]
async fn leftover_nonterminal_sidecar_recovers_without_transport_and_replays() {
    let store = Arc::new(MemoryStore::default());
    let durable = Arc::new(MemoryDurableStateStore::default());
    seed_leftover(
        &durable,
        "req-orphan-started",
        DurableCommandState::Started,
        "hash",
    )
    .await;
    seed_leftover(
        &durable,
        "req-orphan-submitted",
        DurableCommandState::Submitted,
        "hash",
    )
    .await;

    let transport = Arc::new(QueueTransport::default());
    // Fresh service instance: no in-memory flights exist for the orphaned rows.
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    for request_id in ["req-orphan-started", "req-orphan-submitted"] {
        let first = service
            .execute(request(request_id, "hash"))
            .await
            .expect("first recovery");
        let first_error = error(first);
        assert_eq!(first_error.code, "outcome_unknown");
        assert!(first_error.retryable);
        let replay = service
            .execute(request(request_id, "hash"))
            .await
            .expect("replay");
        assert_eq!(error(replay), first_error);
        let sidecar = durable
            .find(&request_key(request_id))
            .await
            .expect("sidecar find")
            .expect("sidecar row");
        assert_eq!(sidecar.state, DurableCommandState::OutcomeUnknown);
        assert_eq!(sidecar.owner_instance_id, "crashed-instance");
    }
    assert_eq!(transport.calls(), 0);
    assert_eq!(store.len(), 2);
    shutdown(service).await;
}

#[tokio::test]
async fn leftover_sidecar_with_different_input_conflicts_without_touching_state() {
    let store = Arc::new(MemoryStore::default());
    let durable = Arc::new(MemoryDurableStateStore::default());
    seed_leftover(
        &durable,
        "req-orphan-conflict",
        DurableCommandState::Submitted,
        "hash-a",
    )
    .await;
    let transport = Arc::new(QueueTransport::default());
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );

    let conflict = service
        .execute(request("req-orphan-conflict", "hash-b"))
        .await
        .expect("conflict result");
    assert_eq!(error(conflict).code, "idempotency_conflict");
    assert_eq!(store.len(), 0);
    let sidecar = durable
        .find(&request_key("req-orphan-conflict"))
        .await
        .expect("sidecar find")
        .expect("sidecar row");
    assert_eq!(sidecar.state, DurableCommandState::Submitted);

    let recovered = service
        .execute(request("req-orphan-conflict", "hash-a"))
        .await
        .expect("recover result");
    assert_eq!(error(recovered).code, "outcome_unknown");
    assert_eq!(transport.calls(), 0);
    shutdown(service).await;
}

#[tokio::test]
async fn complete_failure_keeps_nonterminal_state_without_flight_tombstones() {
    let store = Arc::new(FlakyCompleteStore {
        inner: MemoryStore::default(),
        fail_complete: AtomicBool::new(true),
        complete_calls: AtomicUsize::new(0),
    });
    let durable = Arc::new(MemoryDurableStateStore::default());
    let transport = Arc::new(QueueTransport::new([Ok(b"accepted".to_vec())]));
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );

    let first = service
        .execute(request("req-store-retry", "hash"))
        .await
        .expect("first admission");
    assert_eq!(error(first).code, "internal_error");
    assert_eq!(store.inner.len(), 0);
    assert_eq!(transport.calls(), 1);
    let sidecar = durable
        .find(&request_key("req-store-retry"))
        .await
        .expect("sidecar find")
        .expect("non-terminal sidecar row must be preserved");
    assert!(!sidecar.state.is_terminal());

    // The flight was removed rather than retained as an in-memory tombstone: the
    // next call starts a fresh flight and attempts recovery persistence.
    let second = service
        .execute(request("req-store-retry", "hash"))
        .await
        .expect("second admission");
    assert_eq!(error(second).code, "internal_error");
    assert_eq!(store.complete_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        transport.calls(),
        1,
        "recovery must never re-invoke transport"
    );
    shutdown(service).await;

    // Once storage recovers, the leftover non-terminal row resolves to
    // outcome_unknown without transport, even in a brand-new service instance.
    store.fail_complete.store(false, Ordering::SeqCst);
    let fresh = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let recovered = fresh
        .execute(request("req-store-retry", "hash"))
        .await
        .expect("recovery result");
    assert_eq!(error(recovered).code, "outcome_unknown");
    assert_eq!(transport.calls(), 1);
    let replay = fresh
        .execute(request("req-store-retry", "hash"))
        .await
        .expect("replay");
    assert_eq!(error(replay).code, "outcome_unknown");
    assert_eq!(transport.calls(), 1);
    assert_eq!(store.inner.len(), 1);
    shutdown(fresh).await;
}

#[tokio::test]
async fn already_exists_finds_and_replays_matching_winner_outcome() {
    for outcome in [
        StoredOutcome::Success(b"winner-payload".to_vec()),
        StoredOutcome::Failure(StoredCommandError {
            code: "command_timeout".to_owned(),
            message: "winner timeout".to_owned(),
            retryable: true,
            details: Some(br#"{"submitted":true}"#.to_vec()),
        }),
    ] {
        let expected: CommandResult = match &outcome {
            StoredOutcome::Success(bytes) => Ok(bytes.clone()),
            StoredOutcome::Failure(err) => Err(err.clone()),
        };
        let store = Arc::new(PreInsertStore {
            inner: MemoryStore::default(),
            pre_insert: Mutex::new(Some(persisted_with_outcome(
                CommandActor::Mobile(UserId::new("usr-1").expect("user")),
                "req-race",
                "hash",
                outcome.clone(),
            ))),
        });
        let durable = Arc::new(MemoryDurableStateStore::default());
        let transport = Arc::new(QueueTransport::new([Ok(b"loser-payload".to_vec())]));
        let service = DurableCommandService::with_durable_state(
            store.clone(),
            durable.clone(),
            transport.clone(),
        );
        let result = service
            .execute(request("req-race", "hash"))
            .await
            .expect("admission");
        assert_eq!(result.as_ref(), &expected);

        let replay = service
            .execute(request("req-race", "hash"))
            .await
            .expect("replay");
        assert_eq!(replay.as_ref(), &expected);
        assert_eq!(transport.calls(), 1);
        let sidecar = durable
            .find(&request_key("req-race"))
            .await
            .expect("sidecar find")
            .expect("sidecar row");
        assert_eq!(sidecar.state, DurableCommandState::Completed);
        shutdown(service).await;
    }
}

#[tokio::test]
async fn already_exists_with_different_identity_conflicts_instead_of_replaying() {
    let store = Arc::new(PreInsertStore {
        inner: MemoryStore::default(),
        pre_insert: Mutex::new(Some(persisted_with_outcome(
            CommandActor::Mobile(UserId::new("usr-1").expect("user")),
            "req-race-diff",
            "other-hash",
            StoredOutcome::Success(b"other-winner".to_vec()),
        ))),
    });
    let durable = Arc::new(MemoryDurableStateStore::default());
    let transport = Arc::new(QueueTransport::new([Ok(b"loser".to_vec())]));
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let result = service
        .execute(request("req-race-diff", "hash"))
        .await
        .expect("admission");
    assert_eq!(error(result).code, "idempotency_conflict");
    assert_eq!(transport.calls(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn not_submitted_clears_submitted_sidecar_row_and_allows_retry() {
    let store = Arc::new(MemoryStore::default());
    let durable = Arc::new(MemoryDurableStateStore::default());
    let transport = Arc::new(QueueTransport::new([
        Err(failure("forbidden", Submission::NotSubmitted)),
        Ok(b"accepted".to_vec()),
    ]));
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );
    let first = service
        .execute(request("req-not-sub", "hash"))
        .await
        .expect("first result");
    assert_eq!(error(first).code, "forbidden");
    assert_eq!(store.len(), 0);
    assert!(
        durable
            .find(&request_key("req-not-sub"))
            .await
            .expect("sidecar find")
            .is_none(),
        "NotSubmitted must clear sidecar row even after mark_submitted"
    );

    let second = service
        .execute(request("req-not-sub", "hash"))
        .await
        .expect("retry result");
    assert_eq!(ok(second), b"accepted");
    assert_eq!(transport.calls(), 2);
    let sidecar = durable
        .find(&request_key("req-not-sub"))
        .await
        .expect("sidecar find")
        .expect("sidecar row");
    assert_eq!(sidecar.state, DurableCommandState::Completed);
    shutdown(service).await;
}

#[tokio::test]
async fn recovery_batch_skips_live_flights_and_recovers_orphans_without_transport() {
    let store = Arc::new(MemoryStore::default());
    let durable = Arc::new(MemoryDurableStateStore::default());
    seed_leftover(
        &durable,
        "req-orphan-a",
        DurableCommandState::Started,
        "hash",
    )
    .await;
    seed_leftover(
        &durable,
        "req-orphan-b",
        DurableCommandState::Submitted,
        "hash",
    )
    .await;
    let (transport, started, finish) = GatedTransport::new(b"live-accepted".to_vec());
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );

    let live = spawn_execute(service.clone(), request("req-live-flight", "hash"));
    wait(started).await;
    // req-live-flight is non-terminal in sidecar too, but has a live flight here.
    assert_eq!(
        service.recover_non_terminal_batch(10).await.expect("sweep"),
        2
    );
    assert!(store.get(&request_key("req-live-flight")).is_none());
    let live_sidecar = durable
        .find(&request_key("req-live-flight"))
        .await
        .expect("sidecar find")
        .expect("live sidecar row");
    assert!(!live_sidecar.state.is_terminal());

    finish.add_permits(1);
    assert_eq!(
        ok(live.await.expect("live task").expect("live admission")),
        b"live-accepted"
    );

    assert_eq!(
        service
            .recover_non_terminal_batch(10)
            .await
            .expect("empty sweep"),
        0
    );
    assert_eq!(transport.calls(), 1);
    for request_id in ["req-orphan-a", "req-orphan-b"] {
        let replay = service
            .execute(request(request_id, "hash"))
            .await
            .expect("orphan replay");
        assert_eq!(error(replay).code, "outcome_unknown");
        assert_eq!(
            durable
                .find(&request_key(request_id))
                .await
                .expect("sidecar find")
                .expect("orphan sidecar row")
                .state,
            DurableCommandState::OutcomeUnknown
        );
    }
    assert_eq!(transport.calls(), 1);
    shutdown(service).await;
}

#[tokio::test]
async fn existing_idempotency_winner_beats_orphaned_sidecar_recovery() {
    // Crash window between `idempotency_records` commit and sidecar `completed`:
    // sidecar is still `started`, but the real outcome is already durable.
    let store = Arc::new(MemoryStore::default());
    let req = request("req-crash-after-complete", "hash");
    store.insert(persisted_with_outcome(
        req.key.actor.clone(),
        "req-crash-after-complete",
        "hash",
        StoredOutcome::Success(b"already-durable-accepted".to_vec()),
    ));
    let durable = Arc::new(MemoryDurableStateStore::default());
    seed_leftover(
        &durable,
        "req-crash-after-complete",
        DurableCommandState::Started,
        "hash",
    )
    .await;
    let transport = Arc::new(QueueTransport::default());
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        durable.clone(),
        transport.clone(),
    );

    // Lazy recovery via execute replays the stored accepted outcome.
    let result = service.execute(req.clone()).await.expect("admission");
    assert_eq!(ok(result), b"already-durable-accepted");

    // Startup sweep with an already-completed `idempotency_records` row also
    // replays first-writer outcome via AlreadyExists and never writes unknown.
    let req2 = request("req-crash-after-complete-2", "hash");
    store.insert(persisted_with_outcome(
        req2.key.actor.clone(),
        "req-crash-after-complete-2",
        "hash",
        StoredOutcome::Success(b"sweep-keeps-winner".to_vec()),
    ));
    seed_leftover(
        &durable,
        "req-crash-after-complete-2",
        DurableCommandState::Submitted,
        "hash",
    )
    .await;
    // Sweep resolves both non-terminal sidecar rows (the first replay left its
    // sidecar row non-terminal), confirming existing winners and marking both
    // sidecar rows terminal without overwriting `idempotency_records`.
    assert_eq!(
        service.recover_non_terminal_batch(10).await.expect("sweep"),
        2
    );
    for request_id in ["req-crash-after-complete", "req-crash-after-complete-2"] {
        assert_eq!(
            durable
                .find(&request_key(request_id))
                .await
                .expect("sidecar find")
                .expect("row")
                .state,
            DurableCommandState::Completed
        );
    }
    let swept = service.execute(req2).await.expect("swept replay admission");
    assert_eq!(ok(swept), b"sweep-keeps-winner");
    assert_eq!(transport.calls(), 0);
    shutdown(service).await;
}

#[tokio::test]
async fn claim_failure_fails_closed_without_calling_transport() {
    let store = Arc::new(MemoryStore::default());
    let transport = Arc::new(QueueTransport::new([Ok(b"must-not-run".to_vec())]));
    let service = DurableCommandService::with_durable_state(
        store.clone(),
        Arc::new(FailingClaimStateStore),
        transport.clone(),
    );
    let result = service
        .execute(request("req-claim-fail", "hash"))
        .await
        .expect("admission");
    assert_eq!(error(result).code, "internal_error");
    assert_eq!(store.len(), 0);
    assert_eq!(transport.calls(), 0);
    shutdown(service).await;
}

fn request_key(request_id: &str) -> IdempotencyKey {
    IdempotencyKey {
        actor: CommandActor::Mobile(UserId::new("usr-1").expect("user")),
        request_id: RequestId::new(request_id).expect("request"),
    }
}

async fn seed_leftover(
    durable: &MemoryDurableStateStore,
    request_id: &str,
    state: DurableCommandState,
    hash: &str,
) {
    let now = OffsetDateTime::now_utc();
    let record = DurableCommandRecord {
        key: request_key(request_id),
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-1").expect("device"),
        request_hash: hash.to_owned(),
        wire_request_id: format!("mob_wire_{request_id}"),
        state: DurableCommandState::Started,
        owner_instance_id: "crashed-instance".to_owned(),
        created_at: now,
        updated_at: now,
    };
    durable.claim_started(&record).await.expect("seed claim");
    if state == DurableCommandState::Submitted {
        durable
            .mark_submitted(&record.key, "crashed-instance")
            .await
            .expect("mark submitted");
    }
}

fn persisted_with_outcome(
    actor: CommandActor,
    request_id: &str,
    hash: &str,
    outcome: StoredOutcome,
) -> IdempotencyRecord {
    let now = OffsetDateTime::now_utc();
    IdempotencyRecord {
        key: IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id).expect("request"),
        },
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-1").expect("device"),
        request_hash: hash.to_owned(),
        outcome,
        created_at: now,
        completed_at: now,
    }
}

struct PreInsertStore {
    inner: MemoryStore,
    pre_insert: Mutex<Option<IdempotencyRecord>>,
}

#[async_trait]
impl IdempotencyStore for PreInsertStore {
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
        if let Some(pre_insert) = self
            .pre_insert
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            self.inner.insert(pre_insert);
        }
        self.inner.complete(record).await
    }
}

struct FlakyCompleteStore {
    inner: MemoryStore,
    fail_complete: AtomicBool,
    complete_calls: AtomicUsize,
}

#[async_trait]
impl IdempotencyStore for FlakyCompleteStore {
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
        self.complete_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_complete.load(Ordering::SeqCst) {
            return Err(IdempotencyStoreError::storage(std::io::Error::other(
                "injected completion failure",
            )));
        }
        self.inner.complete(record).await
    }
}

struct FailingClaimStateStore;

#[async_trait]
impl DurableStateStore for FailingClaimStateStore {
    async fn find(
        &self,
        _: &IdempotencyKey,
    ) -> Result<Option<DurableCommandRecord>, IdempotencyStoreError> {
        Ok(None)
    }

    async fn claim_started(
        &self,
        _: &DurableCommandRecord,
    ) -> Result<crate::DurableClaim, IdempotencyStoreError> {
        Err(IdempotencyStoreError::storage(std::io::Error::other(
            "injected sidecar claim failure",
        )))
    }

    async fn mark_submitted(
        &self,
        _: &IdempotencyKey,
        _: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        Ok(false)
    }

    async fn mark_completed(&self, _: &IdempotencyKey) -> Result<bool, IdempotencyStoreError> {
        Ok(false)
    }

    async fn mark_outcome_unknown(
        &self,
        _: &IdempotencyKey,
    ) -> Result<bool, IdempotencyStoreError> {
        Ok(false)
    }

    async fn delete_non_terminal(
        &self,
        _: &IdempotencyKey,
        _: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        Ok(false)
    }

    async fn list_non_terminal(
        &self,
        _: i64,
    ) -> Result<Vec<DurableCommandRecord>, IdempotencyStoreError> {
        Ok(Vec::new())
    }
}
