use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{
        FromRequestParts, RawQuery, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    CommandActor, CommandEnvelope, CommandTransport, DeviceStore, EventAuthorizer,
    MobileAuthService, RevocationRegistry, RevocationSubscription, StoredCommandError,
    mobile_wire_request_id,
};
use dsh_connect_domain::{
    CommandMethod, DeviceId, MobileDeviceId, RequestId, SessionId, UserId, WorkspaceId,
};
use dsh_connect_protocol::{
    ApiError, EventErrorFrame, EventFrame, FollowResultFrame, SessionFollowParams,
    SessionUnfollowParams,
};
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use secrecy::{ExposeSecret, SecretString};
use serde::Serialize;
use serde_json::value::RawValue;
use tokio_util::task::TaskTracker;

use crate::{
    admin::error_response,
    bootstrap_auth::authorize_device,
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

    pub fn bootstrap_router(&self, catalog: Arc<dyn DeviceStore>, token: SecretString) -> Router {
        Router::new()
            .route("/v1/events/ws", get(bootstrap_events_ws))
            .with_state(BootstrapEventState {
                service: self.clone(),
                catalog,
                token,
            })
    }

    pub async fn shutdown(&self) {
        self.inner.events.close_all();
        self.inner.streams.close();
        self.inner.streams.wait().await;
        self.inner.tasks.close();
        self.inner.tasks.wait().await;
    }
}

#[derive(Debug)]
struct EventQuery {
    device_id: String,
    workspace_id: String,
    session_id: String,
    cursor: Option<String>,
    access_token: Option<String>,
    timeout_ms: Option<String>,
}

impl EventQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            session_id: query_value(raw, "sessionId").unwrap_or_default(),
            cursor: query_value(raw, "cursor"),
            access_token: query_value(raw, "accessToken"),
            timeout_ms: query_value(raw, "timeoutMs"),
        }
    }
}

async fn events_ws(
    State((service, auth)): State<(FollowService, MobileAuthService)>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
    websocket: Result<WebSocketUpgrade, <WebSocketUpgrade as FromRequestParts<()>>::Rejection>,
) -> Response {
    let query = EventQuery::parse(raw_query.as_deref());
    let token = bearer_token(&headers)
        .map(str::to_owned)
        .or(query.access_token)
        .filter(|token| !token.is_empty());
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
        return invalid_mobile_event_query();
    }
    let ids = (
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
        SessionId::new(query.session_id),
    );
    let (Ok(device_id), Ok(workspace_id), Ok(session_id)) = ids else {
        return invalid_mobile_event_query();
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
                "the user access policy does not include this desktop, workspace, and action",
            );
        }
        Err(_) => {
            return upgrade_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not resolve user desktop access",
            );
        }
    }
    let timeout = match mobile_timeout(query.timeout_ms.as_deref()) {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let Ok(websocket) = websocket else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "WebSocket upgrade is required",
            false,
        );
    };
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
                            access: StreamAccess::Mobile {
                                auth: auth.clone(),
                                access_token: token,
                                user_id: actor.user.id.clone(),
                                mobile_device_id: actor.device.id,
                                workspace_id,
                                timeout,
                            },
                            device_id,
                            session_id,
                            cursor: query.cursor,
                        },
                    )
                    .await;
            });
        })
}

#[derive(Clone)]
struct BootstrapEventState {
    service: FollowService,
    catalog: Arc<dyn DeviceStore>,
    token: SecretString,
}

struct BootstrapEventQuery {
    device_id: String,
    session_id: String,
    cursor: Option<String>,
    timeout_ms: Option<String>,
}

impl BootstrapEventQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            session_id: query_value(raw, "sessionId").unwrap_or_default(),
            cursor: query_value(raw, "cursor"),
            timeout_ms: query_value(raw, "timeoutMs"),
        }
    }
}

fn query_value(raw: Option<&str>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

async fn bootstrap_events_ws(
    State(state): State<BootstrapEventState>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
    websocket: Result<WebSocketUpgrade, <WebSocketUpgrade as FromRequestParts<()>>::Rejection>,
) -> Response {
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "valid bootstrap bearer token required",
            false,
        );
    }
    let query = BootstrapEventQuery::parse(raw_query.as_deref());
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 4096)
    {
        return invalid_event_query();
    }
    let (Ok(device_id), Ok(session_id)) = (
        DeviceId::new(query.device_id),
        SessionId::new(query.session_id),
    ) else {
        return invalid_event_query();
    };
    let timeout = match bootstrap_timeout(query.timeout_ms.as_deref()) {
        Ok(timeout) => timeout,
        Err(response) => return response,
    };
    let Ok(websocket) = websocket else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "WebSocket upgrade is required",
            false,
        );
    };
    websocket
        .max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| async move {
            let streams = state.service.inner.streams.clone();
            streams.spawn(async move {
                state
                    .service
                    .run_stream(
                        socket,
                        StreamContext {
                            access: StreamAccess::Bootstrap {
                                timeout,
                                catalog: state.catalog.clone(),
                            },
                            device_id,
                            session_id,
                            cursor: query.cursor,
                        },
                    )
                    .await;
            });
        })
}

fn invalid_event_query() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "deviceId and sessionId are required; cursor must be at most 4096 bytes",
        false,
    )
}

fn invalid_mobile_event_query() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "deviceId, workspaceId and sessionId are required; cursor must be at most 4096 bytes",
        false,
    )
}

fn bootstrap_timeout(raw: Option<&str>) -> Result<Duration, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(Duration::from_secs(15));
    };
    let millis = if raw.len() <= 6 && raw.bytes().all(|byte| byte.is_ascii_digit()) {
        raw.parse::<u32>()
            .ok()
            .filter(|value| (1..=120_000).contains(value))
    } else {
        None
    };
    millis
        .map(u64::from)
        .map(Duration::from_millis)
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            )
        })
}

fn mobile_timeout(raw: Option<&str>) -> Result<Duration, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(Duration::from_secs(15));
    };
    raw.parse::<i64>()
        .ok()
        .filter(|value| (1..=120_000).contains(value))
        .map(|value| Duration::from_millis(value as u64))
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            )
        })
}

impl FollowService {
    async fn run_stream(self, socket: WebSocket, context: StreamContext) {
        let StreamContext {
            access,
            device_id,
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
        let mut revocation = match &access {
            StreamAccess::Mobile {
                auth,
                access_token,
                user_id,
                mobile_device_id,
                workspace_id,
                ..
            } => {
                let Some(revocation) =
                    self.inner
                        .revocations
                        .subscribe(dsh_connect_app::MobileEventIdentity {
                            user_id: user_id.clone(),
                            mobile_device_id: mobile_device_id.clone(),
                            device_id: device_id.clone(),
                        })
                else {
                    return;
                };
                if auth.authenticate(access_token).await.is_err() {
                    return;
                }
                if !matches!(
                    self.inner
                        .authorizer
                        .allow_read(
                            &CommandActor::Mobile(user_id.clone()),
                            &device_id,
                            workspace_id,
                        )
                        .await,
                    Ok(true)
                ) {
                    return;
                }
                Some(revocation)
            }
            StreamAccess::Bootstrap { catalog, .. } => {
                if let Err(error) = authorize_device(catalog, &device_id, None, "read").await {
                    let (mut sender, _) = socket.split();
                    send_error(
                        &mut sender,
                        &random_token("req_").unwrap_or_default(),
                        &error,
                    )
                    .await;
                    return;
                }
                None
            }
        };
        let transition = self.inner.hub.lock_transition().await;
        if subscription.close_reason().is_some() {
            return;
        }
        let Some(transport) = self.inner.hub.get(&device_id) else {
            drop(transition);
            if matches!(access, StreamAccess::Bootstrap { .. }) {
                let (mut sender, _) = socket.split();
                if let Some(request_id) = random_token("req_") {
                    send_error(
                        &mut sender,
                        &request_id,
                        &StoredCommandError {
                            code: "device_offline".to_owned(),
                            message: "desktop Connector is offline".to_owned(),
                            retryable: true,
                            details: None,
                        },
                    )
                    .await;
                }
            }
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
            compact: matches!(access, StreamAccess::Mobile { .. }),
            cursor: cursor.filter(|cursor| !cursor.is_empty()),
        };
        let params = match serde_json::to_vec(&params) {
            Ok(params) => params,
            Err(_) => return,
        };
        let user_id = match &access {
            StreamAccess::Mobile { user_id, .. } => Some(user_id),
            StreamAccess::Bootstrap { .. } => None,
        };
        let _cleanup = FollowCleanup {
            service: self.clone(),
            transport: transport.clone(),
            device_id: device_id.clone(),
            session_id: session_id.clone(),
            follow_id: follow_id.clone(),
            user_id: user_id.cloned(),
        };
        let follow_timeout = match &access {
            StreamAccess::Mobile { timeout, .. } => *timeout,
            StreamAccess::Bootstrap { timeout, .. } => *timeout,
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
            timeout: follow_timeout,
            submission_fence: None,
        });
        tokio::pin!(follow);
        let result = loop {
            tokio::select! {
                biased;
                _ = wait_revocation_closed(&mut revocation) => {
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
        if revocation.as_ref().is_some_and(|revocation| {
            matches!(
                revocation.state(),
                dsh_connect_app::RevocationState::Closed(_)
            )
        }) {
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
        let forward_all = matches!(access, StreamAccess::Bootstrap { .. });
        loop {
            let action = tokio::select! {
                biased;
                _ = wait_revocation_closed(&mut revocation) => StreamAction::Revoked,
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
                StreamAction::Event(event) if forward_all || mobile_event_allowed(&event) => {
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
    access: StreamAccess,
    device_id: DeviceId,
    session_id: SessionId,
    cursor: Option<String>,
}

enum StreamAccess {
    Mobile {
        auth: MobileAuthService,
        access_token: String,
        user_id: UserId,
        mobile_device_id: MobileDeviceId,
        workspace_id: WorkspaceId,
        timeout: Duration,
    },
    Bootstrap {
        timeout: Duration,
        catalog: Arc<dyn DeviceStore>,
    },
}

async fn wait_revocation_closed(revocation: &mut Option<RevocationSubscription>) {
    match revocation {
        Some(subscription) => {
            subscription.wait_closed().await;
        }
        None => std::future::pending::<()>().await,
    }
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
    let (code, retryable) = match status {
        StatusCode::BAD_REQUEST => ("invalid_request", false),
        StatusCode::UNAUTHORIZED => ("unauthorized", false),
        StatusCode::FORBIDDEN => ("forbidden", false),
        _ => ("internal_error", true),
    };
    error_response(status, code, message, retryable)
}

#[cfg(test)]
mod tests {
    use super::mobile_timeout;

    #[test]
    fn mobile_timeout_uses_go_atoi_and_default_semantics() {
        for raw in [None, Some("")] {
            assert_eq!(mobile_timeout(raw).expect("default").as_millis(), 15000);
        }
        for (raw, expected) in [("+5", 5), ("0000005", 5), ("1", 1), ("120000", 120000)] {
            assert_eq!(
                mobile_timeout(Some(raw))
                    .expect("valid timeout")
                    .as_millis(),
                expected
            );
        }
        for raw in ["0", "-1", "120001", "abc", "1.5", " 5", "5 ", "0x10"] {
            assert!(mobile_timeout(Some(raw)).is_err(), "accepted {raw:?}");
        }
    }
}
