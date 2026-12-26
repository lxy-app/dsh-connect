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
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    IdempotencyStoreError, StoredCommandError, StoredOutcome,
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
