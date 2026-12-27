use std::{
    collections::HashMap,
    fmt,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_domain::{CommandMethod, DeviceId, DurableMethod};
use thiserror::Error;
use time::OffsetDateTime;
use tokio::sync::watch;
use tokio_util::task::TaskTracker;

use crate::{
    CommandActor, Completion, DurableClaim, DurableCommandRecord, DurableCommandState,
    DurableStateStore, IdempotencyKey, IdempotencyRecord, IdempotencyStore, IdempotencyStoreError,
    MemoryDurableStateStore, StoredCommandError, StoredOutcome, mobile_wire_request_id,
    restore_mobile_request_id,
};

const DEFAULT_MAX_FLIGHTS: usize = 1024;

static INSTANCE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub type CommandResult = Result<Vec<u8>, StoredCommandError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandIdentity {
    pub method: DurableMethod,
    pub device_id: DeviceId,
    pub request_hash: String,
}

impl CommandIdentity {
    fn matches_parts(
        &self,
        method: DurableMethod,
        device_id: &DeviceId,
        request_hash: &str,
    ) -> bool {
        self.method == method && self.device_id == *device_id && self.request_hash == request_hash
    }
}

#[derive(Clone)]
pub struct CommandRequest {
    pub key: IdempotencyKey,
    pub identity: CommandIdentity,
    pub params: Vec<u8>,
    pub timeout: Duration,
    pub authorization: Option<Arc<dyn CommandAuthorization>>,
    pub submission_fence: Option<Arc<dyn SubmissionFence>>,
}

#[async_trait]
pub trait CommandAuthorization: Send + Sync {
    /// Runs after any durable replay lookup and before transport selection.
    /// Failures are persisted as the first terminal outcome, just like Go.
    async fn authorize(&self) -> Result<(), StoredCommandError>;
}

impl fmt::Debug for CommandRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CommandRequest")
            .field("key", &self.key)
            .field("identity", &self.identity)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct CommandEnvelope {
    pub wire_request_id: String,
    pub method: CommandMethod,
    pub device_id: DeviceId,
    pub params: Vec<u8>,
    pub timeout: Duration,
    pub submission_fence: Option<Arc<dyn SubmissionFence>>,
}

impl fmt::Debug for CommandEnvelope {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CommandEnvelope")
            .field("wire_request_id", &self.wire_request_id)
            .field("method", &self.method)
            .field("device_id", &self.device_id)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

pub trait SubmissionPermit: Send {}

#[async_trait]
pub trait SubmissionFence: Send + Sync {
    /// The permit must be held until the transport finishes its socket write.
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Submission {
    NotSubmitted,
    SubmittedOrUnknown,
}

#[derive(Debug, Clone)]
pub struct CommandFailure {
    pub error: StoredCommandError,
    pub submission: Submission,
}

#[async_trait]
pub trait CommandTransport: Send + Sync {
    /// External writers must acquire `command.submission_fence` immediately before the
    /// socket write and hold its permit through that write; pre-write failures are NotSubmitted.
    async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure>;
}

pub trait CommandTransportProvider: Send + Sync {
    fn transport_for(&self, device_id: &DeviceId) -> Option<Arc<dyn CommandTransport>>;
}

struct FixedTransport {
    transport: Arc<dyn CommandTransport>,
}

impl CommandTransportProvider for FixedTransport {
    fn transport_for(&self, _: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
        Some(self.transport.clone())
    }
}

/// Coordinates durable command flights with `idempotency_records` (terminal
/// outcomes) and the `durable_command_states` sidecar (non-terminal lifecycle).
///
/// Deployment assumption: **one Rust writer process / single instance per
/// database**. Multiple Rust writers sharing the same database are unsupported;
/// `owner_instance_id` is local-ownership metadata, not a distributed lease.
/// Non-terminal states never trigger transport re-execution on recovery, and this
/// service never claims exactly-once across process crashes: ambiguous leftovers
/// become durable `outcome_unknown` and replay forever.
#[derive(Clone)]
pub struct DurableCommandService {
    inner: Arc<Inner>,
}

impl fmt::Debug for DurableCommandService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DurableCommandService")
            .finish_non_exhaustive()
    }
}

impl DurableCommandService {
    pub fn new(store: Arc<dyn IdempotencyStore>, transport: Arc<dyn CommandTransport>) -> Self {
        Self::with_capacity(store, transport, DEFAULT_MAX_FLIGHTS)
    }

    pub fn with_provider(
        store: Arc<dyn IdempotencyStore>,
        transports: Arc<dyn CommandTransportProvider>,
    ) -> Self {
        Self::with_provider_capacity(store, transports, DEFAULT_MAX_FLIGHTS)
    }

    pub fn with_capacity(
        store: Arc<dyn IdempotencyStore>,
        transport: Arc<dyn CommandTransport>,
        max_flights: usize,
    ) -> Self {
        Self::with_provider_capacity(store, Arc::new(FixedTransport { transport }), max_flights)
    }

    pub fn with_provider_capacity(
        store: Arc<dyn IdempotencyStore>,
        transports: Arc<dyn CommandTransportProvider>,
        max_flights: usize,
    ) -> Self {
        Self::build(
            store,
            Arc::new(MemoryDurableStateStore::default()),
            transports,
            max_flights,
        )
    }

    /// Production durable constructor with an explicit sidecar store.
    pub fn with_durable_state(
        store: Arc<dyn IdempotencyStore>,
        durable_state: Arc<dyn DurableStateStore>,
        transport: Arc<dyn CommandTransport>,
    ) -> Self {
        Self::build(
            store,
            durable_state,
            Arc::new(FixedTransport { transport }),
            DEFAULT_MAX_FLIGHTS,
        )
    }

    /// Production durable constructor with an explicit sidecar store and
    /// dynamic per-device transport provider.
    pub fn with_provider_and_durable_state(
        store: Arc<dyn IdempotencyStore>,
        durable_state: Arc<dyn DurableStateStore>,
        transports: Arc<dyn CommandTransportProvider>,
    ) -> Self {
        Self::build(store, durable_state, transports, DEFAULT_MAX_FLIGHTS)
    }

    fn build(
        store: Arc<dyn IdempotencyStore>,
        durable_state: Arc<dyn DurableStateStore>,
        transports: Arc<dyn CommandTransportProvider>,
        max_flights: usize,
    ) -> Self {
        assert!(max_flights > 0, "max_flights must be positive");
        Self {
            inner: Arc::new(Inner {
                store,
                durable_state,
                instance_id: new_instance_id(),
                transports,
                max_flights,
                registry: Mutex::new(Registry {
                    accepting: true,
                    flights: HashMap::new(),
                }),
                tasks: TaskTracker::new(),
            }),
        }
    }

    /// Waiters own only their receive future; the tracked command task is independent.
    pub async fn execute(
        &self,
        request: CommandRequest,
    ) -> Result<Arc<CommandResult>, CommandServiceError> {
        let receiver = {
            let mut registry = self.inner.lock_registry();
            if !registry.accepting {
                return Err(CommandServiceError::ShuttingDown);
            }
            if let Some(flight) = registry.flights.get(&request.key) {
                if flight.identity != request.identity {
                    return Ok(command_error(idempotency_conflict(
                        "requestId is in flight with different command input",
                    )));
                }
                flight.receiver.clone()
            } else {
                if registry.flights.len() >= self.inner.max_flights {
                    return Err(CommandServiceError::Overloaded);
                }
                let (sender, receiver) = watch::channel(None);
                registry.flights.insert(
                    request.key.clone(),
                    Flight {
                        identity: request.identity.clone(),
                        receiver: receiver.clone(),
                    },
                );
                let inner = self.inner.clone();
                // Spawn while holding the admission lock so shutdown cannot close
                // the tracker between registration and task ownership.
                self.inner.tasks.spawn(inner.run(request, sender));
                receiver
            }
        };
        Ok(wait_for_result(receiver).await)
    }

    /// Startup sweep entry point for leftover non-terminal sidecar rows.
    ///
    /// Must run while this process is the single Rust writer for the database
    /// (wired by the server composition root before serving traffic). Keys with a
    /// live flight in this process are skipped so recovery never races an active
    /// execution. Never calls transport: leftovers are completed to
    /// `Failure(outcome_unknown, retryable=true)` in `idempotency_records` first,
    /// then marked `outcome_unknown` in the sidecar. Returns the number of keys
    /// confirmed to have a terminal `idempotency_records` outcome afterwards.
    pub async fn recover_non_terminal_batch(
        &self,
        limit: usize,
    ) -> Result<usize, IdempotencyStoreError> {
        let candidates = self
            .inner
            .durable_state
            .list_non_terminal(limit.clamp(1, 1_000) as i64)
            .await?;
        let mut resolved = 0;
        for candidate in candidates {
            let identity = CommandIdentity {
                method: candidate.method,
                device_id: candidate.device_id.clone(),
                request_hash: candidate.request_hash.clone(),
            };
            let completion = {
                let mut registry = self.inner.lock_registry();
                if !registry.accepting {
                    break;
                }
                // Never mark a key outcome_unknown while a live flight in this
                // process is executing it.
                if registry.flights.contains_key(&candidate.key) {
                    continue;
                }
                if registry.flights.len() >= self.inner.max_flights {
                    continue;
                }
                let (sender, receiver) = watch::channel(None);
                registry.flights.insert(
                    candidate.key.clone(),
                    Flight {
                        identity: identity.clone(),
                        receiver: receiver.clone(),
                    },
                );
                drop(receiver);
                FlightCompletion::new(self.inner.clone(), candidate.key.clone(), sender)
            };
            // Registry lock is not held across any `.await` above or below.
            let (result, confirmed) = self
                .inner
                .persist_terminal(
                    &candidate.key,
                    &identity,
                    Err(outcome_unknown_error()),
                    DurableCommandState::OutcomeUnknown,
                )
                .await;
            completion.finish(result);
            if !confirmed {
                return Err(IdempotencyStoreError::storage(std::io::Error::other(
                    "could not persist a recovered durable command outcome",
                )));
            }
            resolved += 1;
        }
        Ok(resolved)
    }

    /// Stops admission and waits for submitted work and result persistence to settle.
    pub async fn shutdown(&self) {
        self.inner.lock_registry().accepting = false;
        self.inner.tasks.close();
        self.inner.tasks.wait().await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum CommandServiceError {
    #[error("durable command service is shutting down")]
    ShuttingDown,
    #[error("durable command flight capacity is exhausted")]
    Overloaded,
}

struct Inner {
    store: Arc<dyn IdempotencyStore>,
    durable_state: Arc<dyn DurableStateStore>,
    instance_id: String,
    transports: Arc<dyn CommandTransportProvider>,
    max_flights: usize,
    registry: Mutex<Registry>,
    tasks: TaskTracker,
}

impl Inner {
    fn lock_registry(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn run(
        self: Arc<Self>,
        request: CommandRequest,
        sender: watch::Sender<Option<Arc<CommandResult>>>,
    ) {
        let completion = FlightCompletion::new(self.clone(), request.key.clone(), sender);
        let result = self.run_request(&request).await;
        completion.finish(result);
    }

    async fn run_request(&self, request: &CommandRequest) -> Arc<CommandResult> {
        // Terminal outcomes always live in `idempotency_records` and replay first,
        // including legacy Go rows that have no sidecar entry.
        match self.store.find(&request.key).await {
            Ok(Some(record)) => return stored_record_result(&record, &request.identity),
            Err(_) => {
                return command_error(internal_error("could not read command idempotency state"));
            }
            Ok(None) => {}
        }

        if matches!(request.key.actor, CommandActor::Mobile(_)) {
            let legacy_key = IdempotencyKey {
                actor: CommandActor::Bootstrap,
                request_id: request.key.request_id.clone(),
            };
            match self.store.find(&legacy_key).await {
                Ok(Some(_)) => {
                    return command_error(idempotency_conflict(
                        "requestId predates actor isolation; verify command state before choosing a new requestId",
                    ));
                }
                Err(_) => {
                    return command_error(internal_error(
                        "could not read legacy command idempotency state",
                    ));
                }
                Ok(None) => {}
            }
        }

        let actor = match &request.key.actor {
            CommandActor::Bootstrap => None,
            CommandActor::Mobile(user_id) => Some(user_id),
        };
        let wire_request_id = mobile_wire_request_id(actor, &request.key.request_id);
        let now = now_utc_millis();
        let candidate = DurableCommandRecord {
            key: request.key.clone(),
            method: request.identity.method,
            device_id: request.identity.device_id.clone(),
            request_hash: request.identity.request_hash.clone(),
            wire_request_id: wire_request_id.clone(),
            state: DurableCommandState::Started,
            owner_instance_id: self.instance_id.clone(),
            created_at: now,
            updated_at: now,
        };
        // Atomic sidecar claim prevents concurrent re-execution for the same key.
        match self.durable_state.claim_started(&candidate).await {
            Ok(DurableClaim::Claimed) => {}
            Ok(DurableClaim::Existing(existing)) => {
                return self.handle_existing_sidecar(request, existing).await;
            }
            Err(_) => {
                // Fail closed: never call transport without a durable claim.
                return command_error(internal_error("could not claim durable command state"));
            }
        }

        if let Some(authorization) = &request.authorization
            && let Err(error) = authorization.authorize().await
        {
            return self.finish_result(request, Err(error)).await;
        }
        let Some(transport) = self.transports.transport_for(&request.identity.device_id) else {
            // Transport was never selected, so nothing could have been written.
            // Release our non-terminal claim to allow a later retry.
            let _ = self
                .durable_state
                .delete_non_terminal(&request.key, &self.instance_id)
                .await;
            return command_error(StoredCommandError {
                code: "device_offline".to_owned(),
                message: "desktop Connector is offline".to_owned(),
                retryable: true,
                details: Some(br#"{"submitted":false}"#.to_vec()),
            });
        };
        // Both `started` and `submitted` are treated as possibly-written during
        // recovery, so this marker is informational and never blocks transport.
        if let Err(error) = self
            .durable_state
            .mark_submitted(&request.key, &self.instance_id)
            .await
        {
            tracing::warn!(%error, "could not mark durable command state submitted");
        }
        let envelope = CommandEnvelope {
            wire_request_id,
            method: request.identity.method.into(),
            device_id: request.identity.device_id.clone(),
            params: request.params.clone(),
            timeout: request.timeout,
            submission_fence: request.submission_fence.clone(),
        };
        match transport.execute(envelope).await {
            Ok(result) => {
                let restored = restore_mobile_request_id(result, actor, &request.key.request_id);
                self.finish_result(request, Ok(restored)).await
            }
            Err(failure) if failure.submission == Submission::NotSubmitted => {
                // Only an explicit NotSubmitted in this process may clear our
                // non-terminal row and allow the original requestId to retry.
                if let Err(error) = self
                    .durable_state
                    .delete_non_terminal(&request.key, &self.instance_id)
                    .await
                {
                    tracing::warn!(%error, "could not clear non-terminal durable command after NotSubmitted");
                }
                command_result(Err(failure.error))
            }
            Err(failure) => self.finish_result(request, Err(failure.error)).await,
        }
    }

    async fn handle_existing_sidecar(
        &self,
        request: &CommandRequest,
        existing: DurableCommandRecord,
    ) -> Arc<CommandResult> {
        if !request.identity.matches_parts(
            existing.method,
            &existing.device_id,
            &existing.request_hash,
        ) {
            return command_error(idempotency_conflict(
                "requestId was already used with different command input",
            ));
        }
        if !existing.state.is_terminal() {
            // We hold the single live flight slot for `request.key` in this
            // process's registry, so an already-present non-terminal sidecar row
            // has no live flight executing it here. Never call transport: first
            // complete Failure(outcome_unknown) then mark sidecar outcome_unknown.
            return self
                .persist_terminal(
                    &request.key,
                    &request.identity,
                    Err(outcome_unknown_error()),
                    DurableCommandState::OutcomeUnknown,
                )
                .await
                .0;
        }
        // Terminal sidecar states always follow an `idempotency_records` commit,
        // so replay from there; never re-execute a terminal sidecar key.
        match self.store.find(&request.key).await {
            Ok(Some(record)) => stored_record_result(&record, &request.identity),
            Ok(None) | Err(_) => command_error(internal_error(
                "durable command state is terminal without a stored outcome",
            )),
        }
    }

    async fn finish_result(
        &self,
        request: &CommandRequest,
        result: Result<Vec<u8>, StoredCommandError>,
    ) -> Arc<CommandResult> {
        self.persist_terminal(
            &request.key,
            &request.identity,
            result,
            DurableCommandState::Completed,
        )
        .await
        .0
    }

    /// Completes `idempotency_records` first, then marks the sidecar terminal.
    /// Returns `(caller_result, terminal_record_confirmed)`.
    ///
    /// If `complete` fails, the sidecar row intentionally stays non-terminal for
    /// recovery and the flight is still removed from the registry (never a
    /// permanent tombstone occupying `max_flights`).
    async fn persist_terminal(
        &self,
        key: &IdempotencyKey,
        identity: &CommandIdentity,
        result: Result<Vec<u8>, StoredCommandError>,
        new_sidecar_state: DurableCommandState,
    ) -> (Arc<CommandResult>, bool) {
        let now = now_utc_millis();
        let outcome = match &result {
            Ok(bytes) => StoredOutcome::Success(bytes.clone()),
            Err(error) => StoredOutcome::Failure(error.clone()),
        };
        let record = IdempotencyRecord {
            key: key.clone(),
            method: identity.method,
            device_id: identity.device_id.clone(),
            request_hash: identity.request_hash.clone(),
            outcome,
            created_at: now,
            completed_at: now,
        };
        match self.store.complete(&record).await {
            Ok(Completion::Completed) => {
                if new_sidecar_state == DurableCommandState::OutcomeUnknown {
                    let _ = self.durable_state.mark_outcome_unknown(key).await;
                } else {
                    let _ = self.durable_state.mark_completed(key).await;
                }
                (command_result(result), true)
            }
            Ok(Completion::AlreadyExists) => {
                // Another writer already recorded a terminal outcome: find and
                // replay it (with identity check) rather than returning
                // internal_error. `idempotency_records` is now authoritative.
                match self.store.find(key).await {
                    Ok(Some(existing)) => {
                        let _ = self.durable_state.mark_completed(key).await;
                        (stored_record_result(&existing, identity), true)
                    }
                    Ok(None) | Err(_) => (
                        command_error(internal_error(
                            "could not read command idempotency state after concurrent completion",
                        )),
                        false,
                    ),
                }
            }
            Err(_) => (
                command_error(internal_error(
                    "could not persist command idempotency outcome; this process will not execute the request again",
                )),
                false,
            ),
        }
    }

    fn remove_flight(&self, key: &IdempotencyKey) {
        self.lock_registry().flights.remove(key);
    }
}

struct Registry {
    accepting: bool,
    flights: HashMap<IdempotencyKey, Flight>,
}

struct Flight {
    identity: CommandIdentity,
    receiver: watch::Receiver<Option<Arc<CommandResult>>>,
}

struct FlightCompletion {
    inner: Arc<Inner>,
    key: IdempotencyKey,
    sender: watch::Sender<Option<Arc<CommandResult>>>,
    finished: bool,
}

impl FlightCompletion {
    fn new(
        inner: Arc<Inner>,
        key: IdempotencyKey,
        sender: watch::Sender<Option<Arc<CommandResult>>>,
    ) -> Self {
        Self {
            inner,
            key,
            sender,
            finished: false,
        }
    }

    fn finish(mut self, result: Arc<CommandResult>) {
        self.inner.remove_flight(&self.key);
        self.sender.send_replace(Some(result));
        self.finished = true;
    }
}

impl Drop for FlightCompletion {
    fn drop(&mut self) {
        if !self.finished {
            self.inner.remove_flight(&self.key);
            self.sender.send_replace(Some(command_error(internal_error(
                "command task ended without an outcome",
            ))));
        }
    }
}

async fn wait_for_result(
    mut receiver: watch::Receiver<Option<Arc<CommandResult>>>,
) -> Arc<CommandResult> {
    loop {
        if let Some(result) = receiver.borrow().clone() {
            return result;
        }
        if receiver.changed().await.is_err() {
            return command_error(internal_error("command task ended without an outcome"));
        }
    }
}

fn stored_record_result(
    record: &IdempotencyRecord,
    identity: &CommandIdentity,
) -> Arc<CommandResult> {
    if !identity.matches_parts(record.method, &record.device_id, &record.request_hash) {
        return command_error(idempotency_conflict(
            "requestId was already used with different command input",
        ));
    }
    match &record.outcome {
        StoredOutcome::Success(result) => command_result(Ok(result.clone())),
        StoredOutcome::Failure(error) => command_result(Err(error.clone())),
    }
}

fn outcome_unknown_error() -> StoredCommandError {
    StoredCommandError {
        code: "outcome_unknown".to_owned(),
        message:
            "command outcome is unknown after interruption; verify command state before choosing a new requestId"
                .to_owned(),
        retryable: true,
        details: None,
    }
}

fn command_result(result: CommandResult) -> Arc<CommandResult> {
    Arc::new(result)
}

fn command_error(error: StoredCommandError) -> Arc<CommandResult> {
    command_result(Err(error))
}

fn idempotency_conflict(message: &str) -> StoredCommandError {
    StoredCommandError {
        code: "idempotency_conflict".to_owned(),
        message: message.to_owned(),
        retryable: false,
        details: None,
    }
}

fn internal_error(message: &str) -> StoredCommandError {
    StoredCommandError {
        code: "internal_error".to_owned(),
        message: message.to_owned(),
        retryable: true,
        details: None,
    }
}

fn new_instance_id() -> String {
    let mut bytes = [0_u8; 16];
    if getrandom::fill(&mut bytes).is_ok() {
        return format!("inst_{}", hex::encode(bytes));
    }
    let nanos = OffsetDateTime::now_utc().unix_timestamp_nanos();
    let sequence = INSTANCE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("inst_{nanos:x}_{sequence:x}")
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[cfg(test)]
mod tests;
