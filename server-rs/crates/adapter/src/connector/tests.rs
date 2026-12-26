use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    extract::{State, WebSocketUpgrade},
    response::Response,
    routing::get,
};
use dsh_connect_app::{
    CommandTransport, StoredCommandError, Submission, SubmissionFence, SubmissionPermit,
};
use dsh_connect_domain::{CommandMethod, DeviceId};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as ClientMessage,
};

use super::{
    CommandEnvelope, ConnectorTransport, Pending, PendingEntry, lock_pending,
    remove_pending_generation,
};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
type TransportSlot = Arc<Mutex<Option<oneshot::Sender<ConnectorTransport>>>>;

#[tokio::test]
async fn result_frame_preserves_raw_json_and_command_envelope() {
    let mut socket = TestSocket::start().await;
    let task = spawn_execute(
        socket.transport.clone(),
        command("req-result", Duration::from_millis(1500)),
    );
    let frame = socket.next_command().await;
    assert_eq!(frame["v"], 1);
    assert_eq!(frame["type"], "command");
    assert_eq!(frame["requestId"], "req-result");
    assert_eq!(frame["method"], "session.prompt");
    assert_eq!(frame["timeoutMs"], 1500);
    assert_eq!(frame["params"]["text"], "值");
    let raw_result = r#"{"status":"accepted", "nested":{"b":2,"a":1}}"#;
    socket
        .send_text(json!({"v": 1, "type": "result", "requestId": "req-result"}).to_string())
        .await;
    socket
        .send_text(format!(
            r#"{{"v":1,"type":"result","requestId":"req-result","result":{raw_result},"futureExtension":"ignored"}}"#
        ))
        .await;
    let result = task.await.expect("task").expect("result");
    assert_eq!(result, raw_result.as_bytes());
}

#[tokio::test]
async fn connector_error_is_submitted_and_preserves_details() {
    let mut socket = TestSocket::start().await;
    let task = spawn_execute(
        socket.transport.clone(),
        command("req-error", Duration::from_secs(2)),
    );
    socket.next_command().await;
    socket
        .send_text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": "req-error",
                "error": {
                    "code": "model_unavailable",
                    "message": "model unavailable",
                    "retryable": false,
                    "details": {"submitted": true, "model": "model-a"}
                }
            })
            .to_string(),
        )
        .await;
    let failure = task.await.expect("task").expect_err("failure");
    assert_eq!(failure.submission, Submission::SubmittedOrUnknown);
    assert_eq!(failure.error.code, "model_unavailable");
    assert!(!failure.error.retryable);
    assert_eq!(
        failure.error.details.expect("details"),
        br#"{"model":"model-a","submitted":true}"#
    );
}

#[tokio::test]
async fn response_timeout_is_unknown_and_clears_pending() {
    let mut socket = TestSocket::start().await;
    let task = spawn_execute(
        socket.transport.clone(),
        command("req-timeout", Duration::from_millis(80)),
    );
    socket.next_command().await;
    let failure = task.await.expect("task").expect_err("timeout");
    assert_eq!(failure.submission, Submission::SubmittedOrUnknown);
    assert_eq!(failure.error.code, "command_timeout");
    assert!(lock_pending(&socket.transport.shared.pending).is_empty());
}

#[tokio::test]
async fn disconnect_after_write_is_submitted_or_unknown() {
    let mut socket = TestSocket::start().await;
    let task = spawn_execute(
        socket.transport.clone(),
        command("req-disconnect", Duration::from_secs(5)),
    );
    socket.next_command().await;
    socket.client.close(None).await.expect("client close");
    let failure = task.await.expect("task").expect_err("disconnect");
    assert_eq!(failure.submission, Submission::SubmittedOrUnknown);
    assert_eq!(failure.error.code, "device_offline");
}

#[tokio::test]
async fn closed_connection_fails_before_submission() {
    let mut socket = TestSocket::start().await;
    socket.client.close(None).await.expect("client close");
    tokio::time::timeout(Duration::from_secs(2), async {
        while !socket.transport.is_closed() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("driver close");
    let failure = socket
        .transport
        .execute(command("req-offline", Duration::from_secs(1)))
        .await
        .expect_err("offline");
    assert_eq!(failure.submission, Submission::NotSubmitted);
    assert_eq!(failure.error.code, "device_offline");
    assert_eq!(
        failure.error.details.expect("submitted marker"),
        br#"{"submitted":false}"#
    );
}

#[tokio::test]
async fn duplicate_pending_request_is_not_written_twice() {
    let mut socket = TestSocket::start().await;
    let first = spawn_execute(
        socket.transport.clone(),
        command("req-duplicate", Duration::from_secs(2)),
    );
    socket.next_command().await;
    let duplicate = socket
        .transport
        .execute(command("req-duplicate", Duration::from_secs(2)))
        .await
        .expect_err("duplicate");
    assert_eq!(duplicate.submission, Submission::NotSubmitted);
    assert_eq!(duplicate.error.code, "request_in_flight");
    socket
        .send_text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": "req-duplicate",
                "result": {"status": "accepted"}
            })
            .to_string(),
        )
        .await;
    assert_eq!(
        first.await.expect("task").expect("result"),
        br#"{"status":"accepted"}"#
    );
}

#[tokio::test]
async fn invalid_params_fail_before_any_write() {
    let socket = TestSocket::start().await;
    let mut invalid = command("req-invalid", Duration::from_secs(1));
    invalid.params = b"not-json".to_vec();
    let failure = socket
        .transport
        .execute(invalid)
        .await
        .expect_err("invalid");
    assert_eq!(failure.submission, Submission::NotSubmitted);
    assert_eq!(failure.error.code, "invalid_request");
    assert!(lock_pending(&socket.transport.shared.pending).is_empty());
}

#[tokio::test]
async fn control_request_without_service_fails_instead_of_timing_out() {
    let mut socket = TestSocket::start().await;
    socket
        .send_text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": "req-control-disabled",
                "method": "pair.updateGrants",
                "params": {"workspaces": [], "scopes": []}
            })
            .to_string(),
        )
        .await;
    let frame = socket.next_command().await;
    assert_eq!(frame["type"], "error");
    assert_eq!(frame["requestId"], "req-control-disabled");
    assert_eq!(frame["error"]["code"], "method_not_supported");
    assert!(frame["error"].get("details").is_none());
}

#[tokio::test]
async fn malformed_control_request_returns_invalid_request_without_disconnect() {
    let mut socket = TestSocket::start().await;
    socket
        .send_text(
            json!({
                "v": 1,
                "type": "request",
                "requestId": "req-control-invalid",
                "method": "interaction.audience",
                "params": {"workspaceId": "ws-1"},
                "unknown": true
            })
            .to_string(),
        )
        .await;
    let frame = socket.next_command().await;
    assert_eq!(frame["type"], "error");
    assert_eq!(frame["error"]["code"], "invalid_request");

    let task = spawn_execute(
        socket.transport.clone(),
        command("req-after-invalid", Duration::from_secs(1)),
    );
    let command = socket.next_command().await;
    assert_eq!(command["requestId"], "req-after-invalid");
    socket
        .send_text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": "req-after-invalid",
                "result": {"accepted": true}
            })
            .to_string(),
        )
        .await;
    task.await.expect("command task").expect("command result");
}

#[tokio::test]
async fn pending_capacity_fails_before_submission() {
    let socket = TestSocket::start().await;
    for index in 0..super::MAX_PENDING_COMMANDS {
        let (response, _) = oneshot::channel();
        lock_pending(&socket.transport.shared.pending).insert(
            format!("pending-{index}"),
            PendingEntry {
                generation: index as u64,
                response,
            },
        );
    }
    let failure = socket
        .transport
        .execute(command("req-overload", Duration::from_secs(1)))
        .await
        .expect_err("overload");
    assert_eq!(failure.submission, Submission::NotSubmitted);
    assert_eq!(failure.error.code, "rate_limited");
    lock_pending(&socket.transport.shared.pending).clear();
}

#[tokio::test]
async fn rejected_submission_fence_prevents_any_connector_frame() {
    let mut socket = TestSocket::start().await;
    let mut command = command("req-fence", Duration::from_secs(1));
    command.submission_fence = Some(Arc::new(RejectFence));
    let failure = socket.transport.execute(command).await.expect_err("fence");
    assert_eq!(failure.submission, Submission::NotSubmitted);
    assert_eq!(failure.error.code, "forbidden");
    let frame = tokio::time::timeout(Duration::from_millis(100), socket.client.next()).await;
    assert!(!matches!(frame, Ok(Some(Ok(ClientMessage::Text(_))))));
}

#[tokio::test]
async fn close_during_fence_is_not_submitted_and_writes_nothing() {
    let mut socket = TestSocket::start().await;
    let fence = Arc::new(GateFence::default());
    let mut command = command("req-close-fence", Duration::from_secs(1));
    command.submission_fence = Some(fence.clone());
    let task = spawn_execute(socket.transport.clone(), command);
    fence
        .started
        .acquire()
        .await
        .expect("fence started")
        .forget();
    let closing_transport = socket.transport.clone();
    let closing = tokio::spawn(async move { closing_transport.close().await });
    while !socket.transport.is_closed() {
        tokio::task::yield_now().await;
    }
    fence.release.add_permits(1);
    let failure = task.await.expect("task").expect_err("closed during fence");
    assert_eq!(failure.submission, Submission::NotSubmitted);
    closing.await.expect("close task");
    let frame = tokio::time::timeout(Duration::from_millis(100), socket.client.next()).await;
    assert!(!matches!(frame, Ok(Some(Ok(ClientMessage::Text(_))))));
}

struct GateFence {
    started: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
}

impl Default for GateFence {
    fn default() -> Self {
        Self {
            started: tokio::sync::Semaphore::new(0),
            release: tokio::sync::Semaphore::new(0),
        }
    }
}

#[async_trait]
impl SubmissionFence for GateFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        self.started.add_permits(1);
        self.release
            .acquire()
            .await
            .expect("release fence")
            .forget();
        Ok(Box::new(EmptyPermit))
    }
}

struct EmptyPermit;

impl SubmissionPermit for EmptyPermit {}

struct RejectFence;

#[async_trait]
impl SubmissionFence for RejectFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        Err(StoredCommandError {
            code: "forbidden".to_owned(),
            message: "permission changed before submission".to_owned(),
            retryable: false,
            details: None,
        })
    }
}

fn command(request_id: &str, timeout: Duration) -> CommandEnvelope {
    CommandEnvelope {
        wire_request_id: request_id.to_owned(),
        method: CommandMethod::SessionPrompt,
        device_id: DeviceId::new("dev-1").expect("device"),
        params: r#"{"sessionId":"ses-1","text":"值"}"#.as_bytes().to_vec(),
        timeout,
        submission_fence: None,
    }
}

#[test]
fn stale_pending_guard_cannot_remove_a_new_generation() {
    let pending = Mutex::new(Pending::new());
    let (old_response, _) = oneshot::channel();
    lock_pending(&pending).insert(
        "req-generation".to_owned(),
        PendingEntry {
            generation: 1,
            response: old_response,
        },
    );
    lock_pending(&pending).remove("req-generation");
    let (new_response, _) = oneshot::channel();
    lock_pending(&pending).insert(
        "req-generation".to_owned(),
        PendingEntry {
            generation: 2,
            response: new_response,
        },
    );

    remove_pending_generation(&pending, "req-generation", 1);
    assert_eq!(
        lock_pending(&pending)
            .get("req-generation")
            .expect("new generation survives")
            .generation,
        2
    );
    remove_pending_generation(&pending, "req-generation", 2);
    assert!(lock_pending(&pending).is_empty());
}

fn spawn_execute(
    transport: ConnectorTransport,
    command: CommandEnvelope,
) -> JoinHandle<Result<Vec<u8>, dsh_connect_app::CommandFailure>> {
    tokio::spawn(async move { transport.execute(command).await })
}

struct TestSocket {
    transport: ConnectorTransport,
    client: Client,
    server: JoinHandle<()>,
}

impl TestSocket {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let (transport_tx, transport_rx) = oneshot::channel();
        let slot: TransportSlot = Arc::new(Mutex::new(Some(transport_tx)));
        let app = Router::new().route("/ws", get(upgrade)).with_state(slot);
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("test server");
        });
        let (client, _) = connect_async(format!("ws://{address}/ws"))
            .await
            .expect("connect client");
        let transport = tokio::time::timeout(Duration::from_secs(2), transport_rx)
            .await
            .expect("transport handshake")
            .expect("transport");
        Self {
            transport,
            client,
            server,
        }
    }

    async fn next_command(&mut self) -> Value {
        let message = tokio::time::timeout(Duration::from_secs(2), self.client.next())
            .await
            .expect("command timeout")
            .expect("command frame")
            .expect("command websocket");
        let ClientMessage::Text(text) = message else {
            panic!("expected text command");
        };
        serde_json::from_str(text.as_str()).expect("command JSON")
    }

    async fn send_text(&mut self, text: String) {
        self.client
            .send(ClientMessage::Text(text.into()))
            .await
            .expect("send response");
    }
}

impl Drop for TestSocket {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn upgrade(State(slot): State<TransportSlot>, websocket: WebSocketUpgrade) -> Response {
    websocket.on_upgrade(move |socket| async move {
        let (transport, driver) =
            ConnectorTransport::new(socket, DeviceId::new("dev-1").expect("device"));
        if let Some(sender) = lock_slot(&slot).take() {
            let _ = sender.send(transport);
        }
        driver.run().await;
    })
}

fn lock_slot(slot: &TransportSlot) -> MutexGuard<'_, Option<oneshot::Sender<ConnectorTransport>>> {
    slot.lock().unwrap_or_else(PoisonError::into_inner)
}
