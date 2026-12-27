use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use dsh_connect_app::{
    AdminService, AuditEntry, CommandEnvelope, CommandFailure, CommandTransport,
    DesktopGrantService, StoredCommandError, Submission,
};
use dsh_connect_domain::{DeviceId, RequestId};
use dsh_connect_protocol::{
    ApiError, ConnectorErrorFrame, ConnectorHeader, ConnectorRequestFrame, ConnectorResultFrame,
    EventErrorFrame, EventFrame, VERSION_V1,
};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde_json::value::RawValue;
use tokio::sync::{Notify, Semaphore, oneshot};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::event_hub::EventHub;
use crate::interactions::InteractionService;

const MAX_PENDING_COMMANDS: usize = 1024;
const MAX_CONNECTOR_REQUESTS: usize = 16;
const CONNECTOR_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

mod control;
mod hub;
mod pairing;
mod revoke;
mod route;

pub use control::ConnectorControlService;
pub use hub::{ConnectorHub, HubError, HubRegistration};
pub use revoke::ConnectorDeviceRevoker;
pub use route::{
    connector_router, connector_router_with_events, connector_router_with_interactions,
    connector_router_with_interactions_and_audit, connector_router_with_pairing,
};

type PendingResult = Result<Vec<u8>, StoredCommandError>;
type Pending = HashMap<String, PendingEntry>;

struct PendingEntry {
    generation: u64,
    response: oneshot::Sender<PendingResult>,
}

#[derive(Clone)]
pub struct ConnectorTransport {
    shared: Arc<Shared>,
}

impl ConnectorTransport {
    pub fn new(socket: WebSocket, device_id: DeviceId) -> (Self, ConnectorDriver) {
        Self::new_internal(socket, device_id, None, None, None)
    }

    pub fn new_with_event_hub(
        socket: WebSocket,
        device_id: DeviceId,
        event_hub: EventHub,
    ) -> (Self, ConnectorDriver) {
        Self::new_internal(socket, device_id, Some(event_hub), None, None)
    }

    pub fn new_with_interactions(
        socket: WebSocket,
        device_id: DeviceId,
        event_hub: EventHub,
        interactions: InteractionService,
        grants: DesktopGrantService,
    ) -> (Self, ConnectorDriver) {
        let control = ConnectorControlService::new(grants, interactions.clone());
        Self::new_internal(
            socket,
            device_id,
            Some(event_hub),
            Some(interactions),
            Some(control),
        )
    }

    fn new_internal(
        socket: WebSocket,
        device_id: DeviceId,
        event_hub: Option<EventHub>,
        interactions: Option<InteractionService>,
        control: Option<ConnectorControlService>,
    ) -> (Self, ConnectorDriver) {
        let (writer, reader) = socket.split();
        let shared = Arc::new(Shared {
            device_id,
            writer: tokio::sync::Mutex::new(writer),
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            close_signal: Notify::new(),
            next_generation: AtomicU64::new(1),
        });
        (
            Self {
                shared: shared.clone(),
            },
            ConnectorDriver {
                shared,
                reader,
                event_hub,
                interactions,
                control,
                audit: None,
                request_slots: Arc::new(Semaphore::new(MAX_CONNECTOR_REQUESTS)),
                request_tasks: TaskTracker::new(),
                request_cancellation: CancellationToken::new(),
                grant_lock: Arc::new(tokio::sync::Mutex::new(())),
            },
        )
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    pub(crate) async fn send_text(&self, text: String) -> bool {
        let Ok(mut writer) =
            tokio::time::timeout(Duration::from_secs(5), self.shared.writer.lock()).await
        else {
            return false;
        };
        tokio::time::timeout(
            Duration::from_secs(5),
            writer.send(Message::Text(text.into())),
        )
        .await
        .is_ok_and(|result| result.is_ok())
    }

    pub async fn close(&self) {
        if self.is_closed() {
            return;
        }
        self.shared.close();
        if let Ok(mut writer) =
            tokio::time::timeout(Duration::from_secs(5), self.shared.writer.lock()).await
        {
            let frame = CloseFrame {
                code: close_code::AWAY,
                reason: "Connector connection closed".into(),
            };
            let _ = tokio::time::timeout(
                Duration::from_secs(5),
                writer.send(Message::Close(Some(frame))),
            )
            .await;
        }
    }
}

#[async_trait]
impl CommandTransport for ConnectorTransport {
    async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        if command.device_id != self.shared.device_id {
            return Err(failure(
                "forbidden",
                "command device does not match this Connector",
                false,
                Submission::NotSubmitted,
            ));
        }
        if command.timeout.is_zero() {
            return Err(failure(
                "invalid_request",
                "command timeout must be positive",
                false,
                Submission::NotSubmitted,
            ));
        }
        let text = encode_command(&command).map_err(|_| {
            failure(
                "invalid_request",
                "command params must be valid UTF-8 JSON",
                false,
                Submission::NotSubmitted,
            )
        })?;
        let deadline = tokio::time::Instant::now() + command.timeout;
        let (response, receiver) = oneshot::channel();
        let generation = self.shared.next_generation.fetch_add(1, Ordering::Relaxed);
        {
            if self.is_closed() {
                return Err(offline(Submission::NotSubmitted));
            }
            let mut pending = lock_pending(&self.shared.pending);
            if pending.contains_key(&command.wire_request_id) {
                return Err(failure(
                    "request_in_flight",
                    "requestId is already in flight on this Connector",
                    false,
                    Submission::NotSubmitted,
                ));
            }
            if pending.len() >= MAX_PENDING_COMMANDS {
                return Err(failure(
                    "rate_limited",
                    "too many Connector commands in flight",
                    true,
                    Submission::NotSubmitted,
                ));
            }
            pending.insert(
                command.wire_request_id.clone(),
                PendingEntry {
                    generation,
                    response,
                },
            );
        }
        let _pending = PendingGuard {
            shared: self.shared.clone(),
            request_id: command.wire_request_id.clone(),
            generation,
        };

        let mut writer = match tokio::time::timeout_at(deadline, self.shared.writer.lock()).await {
            Ok(writer) => writer,
            Err(_) => {
                return Err(failure(
                    "command_timeout",
                    "timed out before writing the Connector command",
                    true,
                    Submission::NotSubmitted,
                ));
            }
        };
        if self.is_closed() {
            return Err(offline(Submission::NotSubmitted));
        }
        let permit = match &command.submission_fence {
            Some(fence) => match tokio::time::timeout_at(deadline, fence.acquire()).await {
                Ok(Ok(permit)) => Some(permit),
                Ok(Err(error)) => {
                    return Err(CommandFailure {
                        error,
                        submission: Submission::NotSubmitted,
                    });
                }
                Err(_) => {
                    return Err(failure(
                        "command_timeout",
                        "prompt authorization check timed out before submission",
                        true,
                        Submission::NotSubmitted,
                    ));
                }
            },
            None => None,
        };
        if !self.shared.can_submit(&command.wire_request_id, generation) {
            return Err(offline(Submission::NotSubmitted));
        }
        let write =
            tokio::time::timeout_at(deadline, writer.send(Message::Text(text.into()))).await;
        match write {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                self.shared.close();
                return Err(failure(
                    "device_offline",
                    "could not write command to Connector",
                    true,
                    Submission::SubmittedOrUnknown,
                ));
            }
            Err(_) => {
                self.shared.close();
                return Err(failure(
                    "command_timeout",
                    "Connector command write timed out",
                    true,
                    Submission::SubmittedOrUnknown,
                ));
            }
        }
        drop(writer);
        drop(permit);

        match tokio::time::timeout_at(deadline, receiver).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(error))) => Err(CommandFailure {
                error,
                submission: Submission::SubmittedOrUnknown,
            }),
            Ok(Err(_)) => Err(offline(Submission::SubmittedOrUnknown)),
            Err(_) => Err(failure(
                "command_timeout",
                "Connector command timed out",
                true,
                Submission::SubmittedOrUnknown,
            )),
        }
    }
}

pub struct ConnectorDriver {
    shared: Arc<Shared>,
    reader: SplitStream<WebSocket>,
    event_hub: Option<EventHub>,
    interactions: Option<InteractionService>,
    control: Option<ConnectorControlService>,
    audit: Option<AdminService>,
    request_slots: Arc<Semaphore>,
    request_tasks: TaskTracker,
    request_cancellation: CancellationToken,
    grant_lock: Arc<tokio::sync::Mutex<()>>,
}

impl ConnectorDriver {
    pub fn with_control_audit(mut self, audit: AdminService) -> Self {
        self.audit = Some(audit);
        self
    }

    pub async fn run(self) {
        self.run_inner(None).await;
    }

    pub async fn run_with_heartbeat(self, interval: Duration) {
        self.run_inner(Some(interval)).await;
    }

    async fn run_inner(mut self, heartbeat: Option<Duration>) {
        let mut heartbeat = heartbeat.map(|interval| {
            tokio::time::interval_at(tokio::time::Instant::now() + interval, interval)
        });
        loop {
            if self.shared.closed.load(Ordering::SeqCst) {
                break;
            }
            let message = tokio::select! {
                () = self.shared.close_signal.notified() => break,
                message = self.reader.next() => message,
                () = next_heartbeat(&mut heartbeat) => {
                    if !self.send_control(Message::Ping(Vec::new().into())).await {
                        break;
                    }
                    continue;
                }
            };
            let Some(message) = message else {
                break;
            };
            match message {
                Ok(Message::Text(text)) => {
                    if !self.handle_text(text.as_str()).await {
                        break;
                    }
                }
                Ok(Message::Ping(payload)) => {
                    if !self.send_control(Message::Pong(payload)).await {
                        break;
                    }
                }
                Ok(Message::Pong(_)) => {}
                Ok(Message::Binary(_) | Message::Close(_)) | Err(_) => break,
            }
        }
        self.shared.close();
        self.request_cancellation.cancel();
        self.request_tasks.close();
        self.request_tasks.wait().await;
    }

    async fn send_control(&self, message: Message) -> bool {
        let mut writer = tokio::select! {
            () = self.shared.close_signal.notified() => return false,
            result = tokio::time::timeout(Duration::from_secs(5), self.shared.writer.lock()) => {
                match result {
                    Ok(writer) => writer,
                    Err(_) => return false,
                }
            }
        };
        tokio::select! {
            () = self.shared.close_signal.notified() => false,
            result = tokio::time::timeout(Duration::from_secs(5), writer.send(message)) => {
                matches!(result, Ok(Ok(())))
            }
        }
    }

    async fn handle_text(&self, text: &str) -> bool {
        let header: ConnectorHeader = match serde_json::from_str::<ConnectorHeader>(text) {
            Ok(header) if header.v == VERSION_V1 => header,
            _ => return false,
        };
        let request_id = header.request_id.clone();
        match header.kind.as_str() {
            "result" => {
                let frame: ConnectorResultFrame =
                    match serde_json::from_str::<ConnectorResultFrame>(text) {
                        Ok(frame)
                            if frame.v == VERSION_V1
                                && frame.kind == "result"
                                && !frame.request_id.is_empty() =>
                        {
                            frame
                        }
                        // Malformed result envelopes are ignored without closing the connection.
                        _ => return true,
                    };
                self.resolve(frame.request_id, Ok(frame.result.get().as_bytes().to_vec()));
                true
            }
            "error" => {
                let frame: ConnectorErrorFrame =
                    match serde_json::from_str::<ConnectorErrorFrame>(text) {
                        Ok(frame)
                            if frame.v == VERSION_V1
                                && frame.kind == "error"
                                && !frame.request_id.is_empty()
                                && !frame.error.code.is_empty()
                                && !frame.error.message.is_empty() =>
                        {
                            frame
                        }
                        _ => return true,
                    };
                let error = StoredCommandError {
                    code: frame.error.code,
                    message: frame.error.message,
                    retryable: frame.error.retryable,
                    details: frame
                        .error
                        .details
                        .map(|details| details.get().as_bytes().to_vec()),
                };
                self.resolve(frame.request_id, Err(error));
                true
            }
            // Event fanout is a separate use case and does not block command responses.
            "event" => {
                let frame: EventFrame = match serde_json::from_str::<EventFrame>(text) {
                    Ok(frame)
                        if frame.v == VERSION_V1
                            && frame.kind_envelope == "event"
                            && frame.device_id == self.shared.device_id.as_str()
                            && !frame.event_id.is_empty()
                            && !frame.session_id.is_empty() =>
                    {
                        frame
                    }
                    _ => return true,
                };
                if let Some(interactions) = &self.interactions {
                    interactions.ingest(&frame);
                }
                if let Some(event_hub) = &self.event_hub {
                    event_hub.broadcast(frame);
                }
                true
            }
            "request" => self.handle_request(text, request_id).await,
            _ => true,
        }
    }

    async fn handle_request(&self, text: &str, header_request_id: Option<String>) -> bool {
        let request = match serde_json::from_str::<ConnectorRequestFrame>(text) {
            Ok(request)
                if request.v == VERSION_V1
                    && request.kind == "request"
                    && RequestId::new(request.request_id.clone()).is_ok()
                    && valid_request_method(&request.method) =>
            {
                request
            }
            _ => {
                return self
                    .send_request_error(
                        header_request_id.unwrap_or_default(),
                        request_error(
                            "invalid_request",
                            "invalid Connector request envelope",
                            false,
                        ),
                    )
                    .await;
            }
        };
        let Some(control) = self.control.clone() else {
            return self
                .send_request_error(
                    request.request_id,
                    request_error(
                        "method_not_supported",
                        "Connector control requests are not enabled",
                        false,
                    ),
                )
                .await;
        };
        let Ok(permit) = self.request_slots.clone().try_acquire_owned() else {
            return false;
        };
        let transport = ConnectorTransport {
            shared: self.shared.clone(),
        };
        let device_id = self.shared.device_id.clone();
        let request_id = request.request_id.clone();
        let grant_lock = self.grant_lock.clone();
        let cancellation = self.request_cancellation.clone();
        let audit = self.audit.clone();
        let audit_device_id = device_id.as_str().to_owned();
        let _task = self.request_tasks.spawn(async move {
            let _permit = permit;
            let update_grants = request.method == "pair.updateGrants";
            let result = tokio::select! {
                () = cancellation.cancelled() => return,
                result = tokio::time::timeout(CONNECTOR_REQUEST_TIMEOUT, async move {
                    let _grant_guard = if update_grants {
                        Some(grant_lock.lock().await)
                    } else {
                        None
                    };
                    control.execute(&device_id, request).await
                }) => result,
            };
            if update_grants && let Some(admin) = &audit {
                let (result_label, error_code) = match &result {
                    Ok(Ok(_)) => ("success", None),
                    Ok(Err(error)) => ("error", Some(error.code.clone())),
                    Err(_) => ("error", Some("command_timeout".to_owned())),
                };
                let mut entry = AuditEntry::new("pair.grants.update", "connector", result_label)
                    .device_id(&audit_device_id);
                if let Some(code) = error_code {
                    entry = entry.error_code(code);
                }
                admin.record_audit(entry).await;
            }
            if transport.is_closed() {
                return;
            }
            let text = match result {
                Ok(Ok(result)) => {
                    serde_json::to_string(&ConnectorResultFrame::new(request_id.clone(), result))
                        .ok()
                }
                Ok(Err(error)) => encode_request_error(request_id.clone(), error),
                Err(_) => encode_request_error(
                    request_id.clone(),
                    request_error(
                        "command_timeout",
                        "Connector control request timed out",
                        true,
                    ),
                ),
            };
            let Some(text) = text else {
                transport.shared.close();
                return;
            };
            if !transport.send_text(text).await {
                transport.shared.close();
            }
        });
        true
    }

    async fn send_request_error(&self, request_id: String, error: StoredCommandError) -> bool {
        let Some(text) = encode_request_error(request_id, error) else {
            return false;
        };
        ConnectorTransport {
            shared: self.shared.clone(),
        }
        .send_text(text)
        .await
    }

    fn resolve(&self, request_id: String, result: PendingResult) {
        let response = lock_pending(&self.shared.pending).remove(&request_id);
        if let Some(response) = response {
            let _ = response.response.send(result);
        }
    }
}

fn valid_request_method(method: &str) -> bool {
    !method.is_empty() && method.len() <= 128 && !method.contains(['\0', '\r', '\n'])
}

fn request_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

fn encode_request_error(request_id: String, error: StoredCommandError) -> Option<String> {
    let details = error.details.and_then(|details| {
        String::from_utf8(details)
            .ok()
            .and_then(|details| RawValue::from_string(details).ok())
    });
    serde_json::to_string(&EventErrorFrame::new(
        request_id,
        ApiError {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            details,
        },
    ))
    .ok()
}

async fn next_heartbeat(heartbeat: &mut Option<tokio::time::Interval>) {
    match heartbeat {
        Some(interval) => {
            interval.tick().await;
        }
        None => std::future::pending().await,
    }
}

impl Drop for ConnectorDriver {
    fn drop(&mut self) {
        self.shared.close();
        self.request_cancellation.cancel();
    }
}

struct Shared {
    device_id: DeviceId,
    writer: tokio::sync::Mutex<SplitSink<WebSocket, Message>>,
    pending: Mutex<Pending>,
    closed: AtomicBool,
    close_signal: Notify,
    next_generation: AtomicU64,
}

impl Shared {
    fn can_submit(&self, request_id: &str, generation: u64) -> bool {
        let pending = lock_pending(&self.pending);
        !self.closed.load(Ordering::SeqCst)
            && pending
                .get(request_id)
                .is_some_and(|entry| entry.generation == generation)
    }

    fn close(&self) {
        let mut pending = lock_pending(&self.pending);
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.close_signal.notify_one();
        }
        pending.clear();
    }
}

struct PendingGuard {
    shared: Arc<Shared>,
    request_id: String,
    generation: u64,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        remove_pending_generation(&self.shared.pending, &self.request_id, self.generation);
    }
}

fn remove_pending_generation(pending: &Mutex<Pending>, request_id: &str, generation: u64) {
    let mut pending = lock_pending(pending);
    if pending
        .get(request_id)
        .is_some_and(|entry| entry.generation == generation)
    {
        pending.remove(request_id);
    }
}

fn lock_pending(pending: &Mutex<Pending>) -> MutexGuard<'_, Pending> {
    pending.lock().unwrap_or_else(PoisonError::into_inner)
}

fn encode_command(command: &CommandEnvelope) -> Result<String, Box<dyn std::error::Error>> {
    let params = String::from_utf8(command.params.clone())?;
    let params = RawValue::from_string(params)?;
    let timeout_ms = command.timeout.as_nanos().saturating_add(999_999) / 1_000_000;
    let frame = dsh_connect_protocol::CommandFrame::new(
        command.wire_request_id.clone(),
        command.method.as_str().to_owned(),
        params,
        timeout_ms.try_into().unwrap_or(u64::MAX),
    );
    Ok(serde_json::to_string(&frame)?)
}

fn offline(submission: Submission) -> CommandFailure {
    let details = match submission {
        Submission::NotSubmitted => Some(br#"{"submitted":false}"#.to_vec()),
        Submission::SubmittedOrUnknown => None,
    };
    CommandFailure {
        error: StoredCommandError {
            code: "device_offline".to_owned(),
            message: "desktop Connector is offline".to_owned(),
            retryable: true,
            details,
        },
        submission,
    }
}

fn failure(code: &str, message: &str, retryable: bool, submission: Submission) -> CommandFailure {
    CommandFailure {
        error: StoredCommandError {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable,
            details: None,
        },
        submission,
    }
}

#[cfg(test)]
mod route_tests;
#[cfg(test)]
mod tests;
