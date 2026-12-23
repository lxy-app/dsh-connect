use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    CommandActor, CommandEnvelope, CommandTransport, EventAuthorizer, MobileAuthService,
    RevocationRegistry, StoredCommandError, mobile_wire_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, RequestId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, EventErrorFrame, EventFrame, FollowResultFrame, SessionFollowParams,
    SessionUnfollowParams,
};
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio_util::task::TaskTracker;

use crate::{
    connector::{ConnectorHub, ConnectorTransport},
    event_hub::{EventCloseReason, EventHub, EventSignal},
};

#[derive(Clone)]
pub struct FollowService {
    inner: Arc<Inner>,
}

struct Inner {
    hub: ConnectorHub,
    events: EventHub,
    authorizer: Arc<dyn EventAuthorizer>,
    revocations: RevocationRegistry,
    streams: TaskTracker,
    tasks: TaskTracker,
}

impl FollowService {
    pub fn new(
        hub: ConnectorHub,
        events: EventHub,
        authorizer: Arc<dyn EventAuthorizer>,
        revocations: RevocationRegistry,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                hub,
                events,
                authorizer,
                revocations,
                streams: TaskTracker::new(),
                tasks: TaskTracker::new(),
            }),
        }
    }

    pub fn event_hub(&self) -> EventHub {
        self.inner.events.clone()
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/events/ws", get(events_ws))
            .with_state((self.clone(), auth))
    }

    pub async fn shutdown(&self) {
        self.inner.events.close_all();
        self.inner.streams.close();
        self.inner.streams.wait().await;
        self.inner.tasks.close();
        self.inner.tasks.wait().await;
    }
}

#[derive(Debug, Deserialize)]
struct EventQuery {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    #[serde(rename = "sessionId")]
    session_id: String,
    cursor: Option<String>,
    #[serde(rename = "accessToken")]
    access_token: Option<String>,
}

async fn events_ws(
    State((service, auth)): State<(FollowService, MobileAuthService)>,
    headers: HeaderMap,
    Query(query): Query<EventQuery>,
    websocket: WebSocketUpgrade,
) -> Response {
    let token = bearer_token(&headers)
        .map(str::to_owned)
        .or(query.access_token);
    let Some(token) = token else {
        return upgrade_error(StatusCode::UNAUTHORIZED, "mobile access token required");
    };
    let actor = match auth.authenticate(&token).await {
        Ok(actor) => actor,
        Err(_) => {
            return upgrade_error(
                StatusCode::UNAUTHORIZED,
                "mobile access token is invalid or expired",
            );
        }
    };
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 4096)
    {
        return upgrade_error(StatusCode::BAD_REQUEST, "cursor is too long");
    }
    let ids = (
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
        SessionId::new(query.session_id),
    );
    let (Ok(device_id), Ok(workspace_id), Ok(session_id)) = ids else {
        return upgrade_error(
            StatusCode::BAD_REQUEST,
            "deviceId, workspaceId and sessionId are required",
        );
    };
    let actor_command = CommandActor::Mobile(actor.user.id.clone());
    match service
        .inner
        .authorizer
        .allow_read(&actor_command, &device_id, &workspace_id)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return upgrade_error(
                StatusCode::FORBIDDEN,
                "workspace read access is not authorized",
            );
        }
        Err(_) => {
            return upgrade_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not authorize event stream",
            );
        }
    }
    websocket
        .max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| async move {
            let streams = service.inner.streams.clone();
            streams.spawn(async move {
                service
                    .run_stream(
                        socket,
                        StreamContext {
                            auth: auth.clone(),
                            access_token: token,
                            actor: actor_command,
                            mobile_device_id: actor.device.id,
                            device_id,
                            workspace_id,
                            session_id,
                            cursor: query.cursor,
                        },
                    )
                    .await;
            });
        })
}

impl FollowService {
    async fn run_stream(self, socket: WebSocket, context: StreamContext) {
        let StreamContext {
            auth,
            access_token,
            actor,
            mobile_device_id,
            device_id,
            workspace_id,
            session_id,
            cursor,
        } = context;
        let Some(mut subscription) = self
            .inner
            .events
            .subscribe(device_id.clone(), session_id.clone())
        else {
            return;
        };
        let Some(mut revocation) =
            self.inner
                .revocations
                .subscribe(dsh_connect_app::MobileEventIdentity {
                    user_id: match &actor {
                        CommandActor::Mobile(user_id) => user_id.clone(),
                        CommandActor::Bootstrap => return,
                    },
                    mobile_device_id,
                    device_id: device_id.clone(),
                })
        else {
            return;
        };
        if auth.authenticate(&access_token).await.is_err() {
            return;
        }
        if !matches!(
            self.inner
                .authorizer
                .allow_read(&actor, &device_id, &workspace_id)
                .await,
            Ok(true)
        ) {
            return;
        }
        let transition = self.inner.hub.lock_transition().await;
        if subscription.close_reason().is_some() {
            return;
        }
        let Some(transport) = self.inner.hub.get(&device_id) else {
            return;
        };
        drop(transition);
        let (mut sender, mut receiver) = socket.split();
        let request_id = match random_token("req_") {
            Some(id) => id,
            None => return,
        };
        let follow_id = match random_token("follow_") {
            Some(id) => id,
            None => return,
        };
        let params = SessionFollowParams {
            session_id: session_id.as_str().to_owned(),
            follow_id: follow_id.clone(),
            stream: true,
            compact: true,
            cursor: cursor.filter(|cursor| !cursor.is_empty()),
        };
        let params = match serde_json::to_vec(&params) {
            Ok(params) => params,
            Err(_) => return,
        };
        let user_id = match &actor {
            CommandActor::Mobile(user_id) => Some(user_id),
            CommandActor::Bootstrap => None,
        };
        let _cleanup = FollowCleanup {
            service: self.clone(),
            transport: transport.clone(),
            device_id: device_id.clone(),
            session_id: session_id.clone(),
            follow_id: follow_id.clone(),
            user_id: user_id.cloned(),
        };
        let wire_request_id = mobile_wire_request_id(
            user_id,
            &RequestId::new(request_id.clone()).expect("generated request id"),
        );
        let follow = transport.execute(CommandEnvelope {
            wire_request_id,
            method: CommandMethod::SessionFollow,
            device_id: device_id.clone(),
            params,
            timeout: Duration::from_secs(30),
            submission_fence: None,
        });
        tokio::pin!(follow);
        let result = loop {
            tokio::select! {
                biased;
                _ = revocation.wait_closed() => {
                    send_error(
                        &mut sender,
                        &request_id,
                        &StoredCommandError {
                            code: "unauthorized".to_owned(),
                            message: "mobile event access was revoked".to_owned(),
                            retryable: false,
                            details: None,
                        },
                    )
                    .await;
                    return;
                }
                _ = subscription.wait_closed() => {
                    return;
                }
                result = &mut follow => break result,
                message = receiver.next() => {
                    match message {
                        Some(Ok(Message::Ping(payload))) => {
                            if send_message(&mut sender, Message::Pong(payload)).await.is_err() {
                                return;
                            }
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                        _ => {}
                    }
                }
            }
        };
        let result = match result {
            Ok(result) => result,
            Err(failure) => {
                send_error(&mut sender, &request_id, &failure.error).await;
                return;
            }
        };
        if matches!(
            revocation.state(),
            dsh_connect_app::RevocationState::Closed(_)
        ) {
            return;
        }
        let result = match String::from_utf8(result)
            .ok()
            .and_then(|result| RawValue::from_string(result).ok())
        {
            Some(result) => result,
            None => return,
        };
        if send_json(
            &mut sender,
            &FollowResultFrame::new(request_id.clone(), result),
        )
        .await
        .is_err()
        {
            return;
        }
        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(20),
            Duration::from_secs(20),
        );
        loop {
            let action = tokio::select! {
                biased;
                _ = revocation.wait_closed() => StreamAction::Revoked,
                signal = subscription.next() => {
                    match signal {
                        EventSignal::Event(event) => StreamAction::Event(event),
                        EventSignal::Closed(reason) => StreamAction::Closed(reason),
                    }
                }
                message = receiver.next() => StreamAction::Client(message),
                _ = heartbeat.tick() => StreamAction::Heartbeat,
            };
            match action {
                StreamAction::Event(event) if mobile_event_allowed(&event) => {
                    if send_json(&mut sender, &event).await.is_err() {
                        break;
                    }
                }
                StreamAction::Event(_) => {}
                StreamAction::Closed(reason) => {
                    let error = close_error(reason);
                    send_error(&mut sender, &request_id, &error).await;
                    break;
                }
                StreamAction::Revoked => {
                    send_error(
                        &mut sender,
                        &request_id,
                        &StoredCommandError {
                            code: "unauthorized".to_owned(),
                            message: "mobile event access was revoked".to_owned(),
                            retryable: false,
                            details: None,
                        },
                    )
                    .await;
                    break;
                }
                StreamAction::Client(Some(Ok(Message::Ping(payload)))) => {
                    if send_message(&mut sender, Message::Pong(payload))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                StreamAction::Client(Some(Ok(Message::Close(_))) | Some(Err(_)) | None) => break,
                StreamAction::Client(_) => {}
                StreamAction::Heartbeat => {
                    if send_message(&mut sender, Message::Ping(Vec::new().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    }
}

struct FollowCleanup {
    service: FollowService,
    transport: ConnectorTransport,
    device_id: DeviceId,
    session_id: SessionId,
    follow_id: String,
    user_id: Option<dsh_connect_domain::UserId>,
}

impl Drop for FollowCleanup {
    fn drop(&mut self) {
        let params = SessionUnfollowParams {
            session_id: self.session_id.as_str().to_owned(),
            follow_id: self.follow_id.clone(),
        };
        let Ok(params) = serde_json::to_vec(&params) else {
            return;
        };
        let Some(request) = random_token("req_unfollow_") else {
            return;
        };
        let Ok(request) = RequestId::new(request) else {
            return;
        };
        let wire_request_id = mobile_wire_request_id(self.user_id.as_ref(), &request);
        let transport = self.transport.clone();
        let device_id = self.device_id.clone();
        self.service.inner.tasks.spawn(async move {
            let _ = transport
                .execute(CommandEnvelope {
                    wire_request_id,
                    method: CommandMethod::SessionUnfollow,
                    device_id,
                    params,
                    timeout: Duration::from_secs(15),
                    submission_fence: None,
                })
                .await;
        });
    }
}

struct StreamContext {
    auth: MobileAuthService,
    access_token: String,
    actor: CommandActor,
    mobile_device_id: dsh_connect_domain::MobileDeviceId,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    cursor: Option<String>,
}

enum StreamAction {
    Event(EventFrame),
    Closed(EventCloseReason),
    Revoked,
    Client(Option<Result<Message, axum::Error>>),
    Heartbeat,
}

fn mobile_event_allowed(event: &EventFrame) -> bool {
    match event.kind.as_str() {
        "assistant.stream"
        | "session.snapshot"
        | "connector.error"
        | "session.resync_required"
        | "attachment.ready" => true,
        "session.event" => serde_json::from_str::<serde_json::Value>(event.data.get())
            .ok()
            .and_then(|data| {
                data.get("type")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned)
            })
            .is_some_and(|kind| {
                matches!(
                    kind.as_str(),
                    "user/message"
                        | "assistant/message"
                        | "turn/start"
                        | "turn/end"
                        | "model/selection"
                )
            }),
        _ => false,
    }
}

fn close_error(reason: EventCloseReason) -> StoredCommandError {
    let (code, message, retryable) = match reason {
        EventCloseReason::FollowSuperseded => (
            "follow_superseded",
            "event follow was superseded by a newer App connection",
            false,
        ),
        EventCloseReason::SlowConsumer => (
            "slow_consumer",
            "event buffer full; reconnect with a cursor",
            true,
        ),
        EventCloseReason::DeviceOffline | EventCloseReason::ServerShutdown => {
            ("device_offline", "desktop Connector disconnected", true)
        }
    };
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

async fn send_error(
    sender: &mut SplitSink<WebSocket, Message>,
    request_id: &str,
    error: &StoredCommandError,
) {
    let frame = EventErrorFrame::new(
        request_id.to_owned(),
        ApiError {
            code: error.code.clone(),
            message: error.message.clone(),
            retryable: error.retryable,
            details: None,
        },
    );
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        let _ = send_json(sender, &frame).await;
        let _ = sender
            .send(Message::Close(Some(CloseFrame {
                code: close_code::NORMAL,
                reason: "event stream closed".into(),
            })))
            .await;
    })
    .await;
}

async fn send_json<T: Serialize>(
    sender: &mut SplitSink<WebSocket, Message>,
    value: &T,
) -> Result<(), ()> {
    let text = serde_json::to_string(value).expect("serializable event frame");
    send_message(sender, Message::Text(text.into())).await
}

async fn send_message(
    sender: &mut SplitSink<WebSocket, Message>,
    message: Message,
) -> Result<(), ()> {
    tokio::time::timeout(Duration::from_secs(5), sender.send(message))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get("Authorization")?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn random_token(prefix: &str) -> Option<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn upgrade_error(status: StatusCode, message: &str) -> Response {
    Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .body(axum::body::Body::from(message.to_owned()))
        .expect("response")
}
