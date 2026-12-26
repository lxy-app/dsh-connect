use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_domain::{CommandMethod, DeviceId, DurableMethod};
use thiserror::Error;
use time::OffsetDateTime;
use tokio::sync::watch;
use tokio_util::task::TaskTracker;

use crate::{
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    StoredCommandError, StoredOutcome, mobile_wire_request_id, restore_mobile_request_id,
};

const DEFAULT_MAX_FLIGHTS: usize = 1024;

pub type CommandResult = Result<Vec<u8>, StoredCommandError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandIdentity {
    pub method: DurableMethod,
    pub device_id: DeviceId,
    pub request_hash: String,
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
        assert!(max_flights > 0, "max_flights must be positive");
        Self {
            inner: Arc::new(Inner {
                store,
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
        let completion = FlightCompletion {
            inner: self.clone(),
            key: request.key.clone(),
            sender,
            finished: false,
        };
        let (result, exit) = self.run_request(&request).await;
        match exit {
            FlightExit::Remove => completion.finish(result),
            FlightExit::Retain => completion.retain(result),
        }
    }

    async fn run_request(&self, request: &CommandRequest) -> (Arc<CommandResult>, FlightExit) {
        match self.store.find(&request.key).await {
            Ok(Some(record)) => {
                if record.method != request.identity.method
                    || record.device_id != request.identity.device_id
                    || record.request_hash != request.identity.request_hash
                {
                    return removable(command_error(idempotency_conflict(
                        "requestId was already used with different command input",
                    )));
                }
                return removable(match record.outcome {
                    StoredOutcome::Success(result) => command_result(Ok(result)),
                    StoredOutcome::Failure(error) => command_result(Err(error)),
                });
            }
            Err(_) => {
                return removable(command_error(internal_error(
                    "could not read command idempotency state",
                )));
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
                    return removable(command_error(idempotency_conflict(
                        "requestId predates actor isolation; verify command state before choosing a new requestId",
                    )));
                }
                Err(_) => {
                    return removable(command_error(internal_error(
                        "could not read legacy command idempotency state",
                    )));
                }
                Ok(None) => {}
            }
        }

        let actor = match &request.key.actor {
            CommandActor::Bootstrap => None,
            CommandActor::Mobile(user_id) => Some(user_id),
        };
        if let Some(authorization) = &request.authorization
            && let Err(error) = authorization.authorize().await
        {
            return self.finish_result(request, Err(error)).await;
        }
        let envelope = CommandEnvelope {
            wire_request_id: mobile_wire_request_id(actor, &request.key.request_id),
            method: request.identity.method.into(),
            device_id: request.identity.device_id.clone(),
            params: request.params.clone(),
            timeout: request.timeout,
            submission_fence: request.submission_fence.clone(),
        };
        let Some(transport) = self.transports.transport_for(&request.identity.device_id) else {
            return removable(command_error(StoredCommandError {
                code: "device_offline".to_owned(),
                message: "desktop Connector is offline".to_owned(),
                retryable: true,
                details: Some(br#"{"submitted":false}"#.to_vec()),
            }));
        };
        let result = match transport.execute(envelope).await {
            Ok(result) => Ok(restore_mobile_request_id(
                result,
                actor,
                &request.key.request_id,
            )),
            Err(failure) if failure.submission == Submission::NotSubmitted => {
                return removable(command_result(Err(failure.error)));
            }
            Err(failure) => Err(failure.error),
        };
        self.finish_result(request, result).await
    }

    async fn finish_result(
        &self,
        request: &CommandRequest,
        result: Result<Vec<u8>, StoredCommandError>,
    ) -> (Arc<CommandResult>, FlightExit) {
        let now = now_utc_millis();
        let outcome = match &result {
            Ok(result) => StoredOutcome::Success(result.clone()),
            Err(error) => StoredOutcome::Failure(error.clone()),
        };
        let record = IdempotencyRecord {
            key: request.key.clone(),
            method: request.identity.method,
            device_id: request.identity.device_id.clone(),
            request_hash: request.identity.request_hash.clone(),
            outcome,
            created_at: now,
            completed_at: now,
        };
        match self.store.complete(&record).await {
            Ok(Completion::Completed) => removable(command_result(result)),
            Ok(Completion::AlreadyExists) | Err(_) => retained(command_error(internal_error(
                "could not persist command idempotency outcome; this process will not execute the request again",
            ))),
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlightExit {
    Remove,
    Retain,
}

fn removable(result: Arc<CommandResult>) -> (Arc<CommandResult>, FlightExit) {
    (result, FlightExit::Remove)
}

fn retained(result: Arc<CommandResult>) -> (Arc<CommandResult>, FlightExit) {
    (result, FlightExit::Retain)
}

struct FlightCompletion {
    inner: Arc<Inner>,
    key: IdempotencyKey,
    sender: watch::Sender<Option<Arc<CommandResult>>>,
    finished: bool,
}

impl FlightCompletion {
    fn finish(mut self, result: Arc<CommandResult>) {
        self.inner.remove_flight(&self.key);
        self.sender.send_replace(Some(result));
        self.finished = true;
    }

    fn retain(mut self, result: Arc<CommandResult>) {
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

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[cfg(test)]
mod tests;
