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
    MobileAuthService, MobileEventIdentity, RevocationRegistry, RevocationState,
    RevocationSubscription, StoredCommandError, mobile_wire_request_id,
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

pub use crate::event_hub::CATALOG_SESSION_ID;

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
            .route("/v1/mobile/session-catalog/ws", get(session_catalog_ws))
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

struct CatalogQuery {
    device_id: String,
    workspace_id: String,
    access_token: Option<String>,
}

impl CatalogQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            access_token: query_value(raw, "accessToken"),
        }
    }
}

async fn session_catalog_ws(
    State((service, auth)): State<(FollowService, MobileAuthService)>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
    websocket: Result<WebSocketUpgrade, <WebSocketUpgrade as FromRequestParts<()>>::Rejection>,
) -> Response {
    let query = CatalogQuery::parse(raw_query.as_deref());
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
    let (Ok(device_id), Ok(workspace_id)) = (
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "deviceId and workspaceId are required",
            false,
        );
    };
    match service
        .inner
        .authorizer
        .allow_read(
            &CommandActor::Mobile(actor.user.id.clone()),
            &device_id,
            &workspace_id,
        )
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
                    .run_catalog_stream(
                        socket,
                        CatalogStreamContext {
                            auth,
                            access_token: token,
                            user_id: actor.user.id,
                            mobile_device_id: actor.device.id,
                            device_id,
                            workspace_id,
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
                        EventSignal::Event(event) => StreamAction::Event(*event),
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

struct CatalogStreamContext {
    auth: MobileAuthService,
    access_token: String,
    user_id: UserId,
    mobile_device_id: MobileDeviceId,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
}

impl FollowService {
    /// Relays Server-derived `session.summary` frames without executing Host
    /// `session.follow` or creating any DSH Session state.
    async fn run_catalog_stream(self, socket: WebSocket, context: CatalogStreamContext) {
        let CatalogStreamContext {
            auth,
            access_token,
            user_id,
            mobile_device_id,
            device_id,
            workspace_id,
        } = context;
        let Some(mut subscription) = self
            .inner
            .events
            .subscribe_catalog(device_id.clone(), workspace_id.clone())
        else {
            return;
        };
        let Some(revocation) = self.inner.revocations.subscribe(MobileEventIdentity {
            user_id: user_id.clone(),
            mobile_device_id: mobile_device_id.clone(),
            device_id: device_id.clone(),
        }) else {
            return;
        };
        let mut revocation = Some(revocation);
        // Re-verify token and workspace read after subscribing so revocations or
        // grant changes racing the upgrade fail closed.
        if auth.authenticate(&access_token).await.is_err()
            || !matches!(
                self.inner
                    .authorizer
                    .allow_read(
                        &CommandActor::Mobile(user_id.clone()),
                        &device_id,
                        &workspace_id,
                    )
                    .await,
                Ok(true)
            )
        {
            return;
        }
        if subscription.close_reason().is_some()
            || revocation
                .as_ref()
                .is_some_and(|revocation| matches!(revocation.state(), RevocationState::Closed(_)))
        {
            return;
        }

        let (mut sender, mut receiver) = socket.split();
        let request_id = match random_token("req_") {
            Some(id) => id,
            None => return,
        };
        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(20),
            Duration::from_secs(20),
        );
        loop {
            let action = tokio::select! {
                biased;
                _ = wait_revocation_closed(&mut revocation) => StreamAction::Revoked,
                signal = subscription.next() => {
                    match signal {
                        EventSignal::Event(event) => StreamAction::Event(*event),
                        EventSignal::Closed(reason) => StreamAction::Closed(reason),
                    }
                }
                message = receiver.next() => StreamAction::Client(message),
                _ = heartbeat.tick() => StreamAction::Heartbeat,
            };
            match action {
                StreamAction::Event(event)
                    if event.kind == "session.summary"
                        && event.workspace_id.as_deref() == Some(workspace_id.as_str()) =>
                {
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
    use std::{
        net::SocketAddr,
        sync::{Arc, Mutex, MutexGuard, PoisonError},
        time::Duration,
    };

    use async_trait::async_trait;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode, header::AUTHORIZATION},
    };
    use dsh_connect_app::{
        AdminDevice, CommandActor, DeviceIdentity, DeviceStore, DeviceStoreError, EventAuthorizer,
        MobileActor, MobileAuthService, MobileAuthStore, MobileCredential, MobileDevice,
        MobileLoginUser, MobilePlatform, MobileStoreError, MobileUser, PromptAccessError,
        RefreshRotation, RevocationRegistry, device_token_hash,
    };
    use dsh_connect_domain::{DeviceId, MobileDeviceId, Role, Scope, UserId, WorkspaceId};
    use dsh_connect_protocol::EventFrame;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{Value, json, value::RawValue};
    use sha2::{Digest, Sha256};
    use time::OffsetDateTime;
    use tokio::{
        net::{TcpListener, TcpStream},
        task::JoinHandle,
    };
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{self, Message, client::IntoClientRequest},
    };
    use tower::ServiceExt;

    use super::{CATALOG_SESSION_ID, FollowService, mobile_timeout};
    use crate::{
        connector::{ConnectorHub, connector_router_with_events},
        event_hub::EventHub,
    };

    const MOBILE_TOKEN: &str = "mat_catalog_test_token";
    const DEVICE_TOKEN: &str = "dct_catalog_test_token";
    const CONNECTOR_DEVICE: &str = "dev-catalog";

    type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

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

    #[tokio::test]
    async fn catalog_ws_requires_mobile_token_valid_ids_and_workspace_read() {
        let harness = Harness::start().await;
        harness.authorizer.deny_workspace("ws-denied");
        let query = "deviceId=dev-catalog&workspaceId=ws-1";

        for token in [None, Some("wrong-token")] {
            let (status, headers, body) = http_get(
                harness.router.clone(),
                &format!("/v1/mobile/session-catalog/ws?{query}"),
                token,
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                headers.get("Cache-Control").expect("cache control"),
                "no-store"
            );
            assert_eq!(body["error"]["code"], "unauthorized");
        }
        let (status, _, _) = http_get(
            harness.router.clone(),
            &format!("/v1/mobile/session-catalog/ws?{query}&accessToken="),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        for bad_query in [
            "deviceId=&workspaceId=ws-1".to_owned(),
            "workspaceId=ws-1".to_owned(),
            "deviceId=dev-catalog&workspaceId=".to_owned(),
            "deviceId=dev-catalog".to_owned(),
        ] {
            let (status, _, body) = http_get(
                harness.router.clone(),
                &format!("/v1/mobile/session-catalog/ws?{bad_query}"),
                Some(MOBILE_TOKEN),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "query {bad_query}");
            assert_eq!(body["error"]["code"], "invalid_request");
        }

        let (status, _, body) = http_get(
            harness.router.clone(),
            "/v1/mobile/session-catalog/ws?deviceId=dev-catalog&workspaceId=ws-denied",
            Some(MOBILE_TOKEN),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"]["code"], "forbidden");
        assert!(
            harness
                .authorizer
                .reads()
                .iter()
                .any(|(device, workspace)| device == "dev-catalog" && workspace == "ws-denied")
        );

        let (status, _, body) = http_get(
            harness.router.clone(),
            &format!("/v1/mobile/session-catalog/ws?{query}"),
            Some(MOBILE_TOKEN),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["message"], "WebSocket upgrade is required");

        // Real WebSocket handshake rejects unauthenticated clients and accepts
        // the mobile access token via the query fallback.
        let error = connect_catalog_raw(harness.address, query, None)
            .await
            .expect_err("missing token rejected");
        assert!(matches!(
            error,
            tungstenite::Error::Http(response) if response.status() == StatusCode::UNAUTHORIZED
        ));
        let mut query_token_client = connect_catalog_raw(
            harness.address,
            &format!("{query}&accessToken={MOBILE_TOKEN}"),
            None,
        )
        .await
        .expect("query token accepted");
        query_token_client.close(None).await.ok();
        harness.wait_idle().await;
        assert!(harness.hub.is_empty(), "no connector was needed");
    }

    #[tokio::test]
    async fn catalog_ws_relays_only_session_summary_without_connector_or_host_follow() {
        let harness = Harness::start().await;
        let mut client = harness
            .connect_catalog("deviceId=dev-catalog&workspaceId=ws-1")
            .await;
        wait_for(|| harness.revocations.len() == 1 && harness.events.len() == 1).await;

        // No synthetic follow.result or opening snapshot for a pseudo session.
        expect_no_message(&mut client, Duration::from_millis(100)).await;

        for kind in ["assistant.stream", "session.snapshot", "connector.error"] {
            harness
                .events
                .broadcast(event_frame("ses-1", 1, kind, json!({"k": 1})));
        }
        expect_no_message(&mut client, Duration::from_millis(100)).await;

        // Even a non-summary frame injected straight into the catalog bucket is
        // filtered by the WS relay loop.
        harness.events.broadcast(event_frame(
            CATALOG_SESSION_ID,
            2,
            "assistant.stream",
            json!({"text": "not a summary"}),
        ));
        expect_no_message(&mut client, Duration::from_millis(100)).await;

        let data = json!({"type": "turn/end", "payload": {"reason": "completed"}});
        harness
            .events
            .broadcast(event_frame("ses-1", 42, "session.event", data.clone()));
        let summary = next_json(&mut client).await;
        assert_eq!(summary["v"], 1);
        assert_eq!(summary["type"], "event");
        assert_eq!(summary["kind"], "session.summary");
        assert_eq!(summary["sessionId"], CATALOG_SESSION_ID);
        assert_eq!(summary["deviceId"], "dev-catalog");
        assert_eq!(summary["seq"], 42);
        assert_eq!(summary["data"], json!({"type": "turn/end"}));
        expect_no_message(&mut client, Duration::from_millis(100)).await;

        client
            .send(Message::Ping(b"hb".to_vec().into()))
            .await
            .expect("ping");
        let pong = tokio::time::timeout(Duration::from_secs(2), client.next())
            .await
            .expect("pong timeout")
            .expect("pong frame")
            .expect("pong ok");
        assert!(matches!(pong, Message::Pong(payload) if payload.as_ref() == b"hb"));

        client.close(None).await.ok();
        harness.wait_idle().await;
    }

    #[tokio::test]
    async fn catalog_ws_never_sends_host_follow_or_unfollow_to_online_connector() {
        let harness = Harness::start().await;
        let mut connector = harness.connect_connector().await;
        let mut first = harness
            .connect_catalog("deviceId=dev-catalog&workspaceId=ws-1")
            .await;
        let mut second = harness
            .connect_catalog("deviceId=dev-catalog&workspaceId=ws-2")
            .await;
        wait_for(|| harness.revocations.len() == 2 && harness.events.len() == 2).await;

        // Catalog subscription neither needs nor starts a Host session.follow.
        expect_no_message(&mut connector, Duration::from_millis(200)).await;

        send_connector_event(
            &mut connector,
            "ses-real",
            "ws-1",
            "evt-100",
            100,
            "session.event",
            json!({"type": "user/message", "payload": {"text": "hi"}}),
        )
        .await;
        let summary = next_json(&mut first).await;
        assert_eq!(summary["kind"], "session.summary");
        assert_eq!(summary["sessionId"], CATALOG_SESSION_ID);
        assert_eq!(summary["data"], json!({"type": "user/message"}));
        expect_no_message(&mut second, Duration::from_millis(100)).await;
        expect_no_message(&mut connector, Duration::from_millis(100)).await;

        // Closing one catalog client must neither supersede nor unfollow others
        // and must not emit session.unfollow to the Connector.
        first.close(None).await.ok();
        harness.wait_revocations(1).await;
        send_connector_event(
            &mut connector,
            "ses-real",
            "ws-1",
            "evt-101",
            101,
            "session.event",
            json!({"type": "turn/end"}),
        )
        .await;
        expect_no_message(&mut second, Duration::from_millis(100)).await;
        send_connector_event(
            &mut connector,
            "ses-real",
            "ws-2",
            "evt-102",
            102,
            "session.event",
            json!({"type": "turn/end"}),
        )
        .await;
        let summary = next_json(&mut second).await;
        assert_eq!(summary["kind"], "session.summary");
        assert_eq!(summary["data"]["type"], "turn/end");
        expect_no_message(&mut connector, Duration::from_millis(100)).await;

        second.close(None).await.ok();
        harness.wait_idle().await;
        expect_no_message(&mut connector, Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn catalog_ws_revocation_closes_matching_subscriptions() {
        let harness = Harness::start().await;
        let mut desktop_client = harness
            .connect_catalog("deviceId=dev-catalog&workspaceId=ws-1")
            .await;
        let mut other_desktop_client = harness
            .connect_catalog("deviceId=dev-other&workspaceId=ws-1")
            .await;
        let mut third_desktop_client = harness
            .connect_catalog("deviceId=dev-third&workspaceId=ws-1")
            .await;
        wait_for(|| harness.revocations.len() == 3).await;

        harness
            .revocations
            .close_desktop(&DeviceId::new("dev-catalog").expect("device"));
        expect_unauthorized_close(&mut desktop_client).await;

        // Other desktop subscriptions for the same mobile user stay alive.
        harness.events.broadcast(EventFrame {
            device_id: "dev-other".to_owned(),
            session_id: "ses-other".to_owned(),
            ..event_frame("ses-other", 9, "session.event", json!({"type": "turn/end"}))
        });
        let summary = next_json(&mut other_desktop_client).await;
        assert_eq!(summary["kind"], "session.summary");

        // User-level revocation closes every matching desktop catalog stream.
        harness
            .revocations
            .close_user(&UserId::new("usr-catalog").expect("user"));
        expect_unauthorized_close(&mut other_desktop_client).await;
        expect_unauthorized_close(&mut third_desktop_client).await;
        harness.wait_idle().await;
    }

    #[tokio::test]
    async fn catalog_ws_slow_consumer_is_closed_without_replaying_buffered_events() {
        let harness = Harness::start().await;
        let mut client = harness
            .connect_catalog("deviceId=dev-catalog&workspaceId=ws-1")
            .await;
        wait_for(|| harness.revocations.len() == 1 && harness.events.len() == 1).await;
        tokio::task::yield_now().await;

        // Synchronous burst on a single-thread runtime overflows EventHub's
        // bounded channel before the stream task can drain it.
        for seq in 0..200_u64 {
            harness.events.broadcast(event_frame(
                "ses-1",
                seq,
                "session.event",
                json!({"type": "turn/end"}),
            ));
        }
        assert!(harness.events.is_empty(), "slow subscription removed");
        let error = next_json(&mut client).await;
        assert_eq!(error["type"], "error");
        assert_eq!(error["error"]["code"], "slow_consumer");
        expect_close(&mut client).await;
        harness.wait_idle().await;
    }

    async fn expect_unauthorized_close(client: &mut Client) {
        let error = next_json(client).await;
        assert_eq!(error["type"], "error");
        assert_eq!(error["error"]["code"], "unauthorized");
        assert_eq!(error["error"]["retryable"], false);
        expect_close(client).await;
    }

    async fn http_get(
        router: Router,
        uri: &str,
        token: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut builder = Request::builder().method("GET").uri(uri);
        if let Some(token) = token {
            builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
        }
        let response = router
            .oneshot(builder.body(Body::empty()).expect("request"))
            .await
            .expect("router response");
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = to_bytes(response.into_body(), 1024 * 1024)
            .await
            .expect("response body");
        let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, json)
    }

    struct Harness {
        address: SocketAddr,
        router: Router,
        follow: FollowService,
        events: EventHub,
        hub: ConnectorHub,
        revocations: RevocationRegistry,
        authorizer: Arc<TestEventAuthorizer>,
        server: JoinHandle<()>,
    }

    impl Harness {
        async fn start() -> Self {
            let hub = ConnectorHub::new();
            let events = EventHub::new();
            let revocations = RevocationRegistry::new();
            let authorizer = Arc::new(TestEventAuthorizer::default());
            let follow = FollowService::new(
                hub.clone(),
                events.clone(),
                authorizer.clone(),
                revocations.clone(),
            );
            let auth = mobile_auth();
            let router = follow.router(auth);
            let app = router.clone().merge(connector_router_with_events(
                Arc::new(TestDeviceStore),
                hub.clone(),
                events.clone(),
            ));
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("address");
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.expect("server");
            });
            Self {
                address,
                router,
                follow,
                events,
                hub,
                revocations,
                authorizer,
                server,
            }
        }

        async fn connect_catalog(&self, query: &str) -> Client {
            connect_catalog_raw(self.address, query, Some(MOBILE_TOKEN))
                .await
                .expect("catalog ws")
        }

        async fn connect_connector(&self) -> Client {
            let mut request = format!("ws://{}/v1/connector/ws", self.address)
                .into_client_request()
                .expect("connector request");
            request.headers_mut().insert(
                AUTHORIZATION,
                format!("Bearer {DEVICE_TOKEN}")
                    .parse()
                    .expect("authorization"),
            );
            let (client, _) = connect_async(request).await.expect("connector ws");
            let device_id = DeviceId::new(CONNECTOR_DEVICE).expect("device");
            wait_for(|| self.hub.get(&device_id).is_some()).await;
            client
        }

        async fn wait_idle(&self) {
            wait_for(|| self.events.is_empty() && self.revocations.is_empty()).await;
        }

        async fn wait_revocations(&self, expected: usize) {
            wait_for(|| self.revocations.len() == expected).await;
        }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            self.server.abort();
            self.follow.event_hub().close_all();
            self.revocations.close_all();
        }
    }

    async fn connect_catalog_raw(
        address: SocketAddr,
        query: &str,
        token: Option<&str>,
    ) -> Result<Client, tungstenite::Error> {
        let mut request = format!("ws://{address}/v1/mobile/session-catalog/ws?{query}")
            .into_client_request()
            .expect("catalog request");
        if let Some(token) = token {
            request.headers_mut().insert(
                AUTHORIZATION,
                format!("Bearer {token}").parse().expect("header"),
            );
        }
        connect_async(request).await.map(|(client, _)| client)
    }

    async fn send_connector_event(
        connector: &mut Client,
        session_id: &str,
        workspace_id: &str,
        event_id: &str,
        seq: u64,
        kind: &str,
        data: Value,
    ) {
        connector
            .send(Message::Text(
                json!({
                    "v": 1,
                    "type": "event",
                    "eventId": event_id,
                    "deviceId": CONNECTOR_DEVICE,
                    "sessionId": session_id,
                    "workspaceId": workspace_id,
                    "seq": seq,
                    "kind": kind,
                    "occurredAt": "2026-01-01T00:00:00Z",
                    "data": data,
                })
                .to_string()
                .into(),
            ))
            .await
            .expect("connector event");
    }

    async fn next_json(client: &mut Client) -> Value {
        let message = tokio::time::timeout(Duration::from_secs(2), client.next())
            .await
            .expect("frame timeout")
            .expect("frame")
            .expect("websocket frame");
        let Message::Text(text) = message else {
            panic!("expected text frame, got {message:?}");
        };
        serde_json::from_str(text.as_str()).expect("JSON frame")
    }

    async fn expect_close(client: &mut Client) {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match client.next().await {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        })
        .await
        .expect("websocket close");
    }

    async fn expect_no_message(client: &mut Client, wait: Duration) {
        assert!(
            tokio::time::timeout(wait, client.next()).await.is_err(),
            "unexpected WebSocket message received"
        );
    }

    async fn wait_for(mut condition: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !condition() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("condition");
    }

    fn event_frame(session_id: &str, seq: u64, kind: &str, data: Value) -> EventFrame {
        EventFrame {
            v: 1,
            kind_envelope: "event".to_owned(),
            event_id: format!("evt-{seq}"),
            device_id: CONNECTOR_DEVICE.to_owned(),
            session_id: session_id.to_owned(),
            workspace_id: Some("ws-1".to_owned()),
            seq: Some(seq),
            kind: kind.to_owned(),
            occurred_at: "2026-01-01T00:00:00Z".to_owned(),
            data: RawValue::from_string(data.to_string()).expect("raw data"),
        }
    }

    fn token_hash(token: &str) -> String {
        hex::encode(Sha256::digest(token.as_bytes()))
    }

    fn mobile_actor() -> MobileActor {
        let now = OffsetDateTime::now_utc();
        let user_id = UserId::new("usr-catalog").expect("user id");
        MobileActor {
            device: MobileDevice {
                id: MobileDeviceId::new("mob-catalog").expect("mobile device id"),
                user_id: user_id.clone(),
                device_name: "Catalog Phone".to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "1.0.0".to_owned(),
                status: "active".to_owned(),
                created_at: now,
                updated_at: now,
                last_seen_at: None,
                revoked_at: None,
            },
            user: MobileUser {
                id: user_id,
                email: "catalog@example.test".to_owned(),
                display_name: "Catalog".to_owned(),
                role: Role::Member,
            },
        }
    }

    fn mobile_auth() -> MobileAuthService {
        MobileAuthService::new(Arc::new(TestMobileAuthStore {
            actor: mobile_actor(),
            token_hash: token_hash(MOBILE_TOKEN),
        }))
    }

    struct TestMobileAuthStore {
        actor: MobileActor,
        token_hash: String,
    }

    #[async_trait]
    impl MobileAuthStore for TestMobileAuthStore {
        async fn user_for_login(
            &self,
            _: &str,
        ) -> Result<Option<MobileLoginUser>, MobileStoreError> {
            Ok(None)
        }
        async fn register_device(
            &self,
            _: &MobileDevice,
            _: &MobileCredential,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            Ok(None)
        }
        async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(Vec::new())
        }
        async fn list_devices_for_user(
            &self,
            _: &UserId,
        ) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(Vec::new())
        }
        async fn authenticate_access(
            &self,
            token_hash: &str,
            _: OffsetDateTime,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            if token_hash == self.token_hash {
                Ok(Some(self.actor.clone()))
            } else {
                Ok(None)
            }
        }
        async fn rotate_refresh(
            &self,
            _: &str,
            _: &MobileCredential,
            _: Duration,
            _: OffsetDateTime,
        ) -> Result<Option<RefreshRotation>, MobileStoreError> {
            Ok(None)
        }
        async fn revoke_device(
            &self,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }
        async fn revoke_device_for_user(
            &self,
            _: &UserId,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }
    }

    #[derive(Default)]
    struct TestEventAuthorizer {
        denied_workspaces: Mutex<Vec<String>>,
        reads: Mutex<Vec<(String, String)>>,
    }

    impl TestEventAuthorizer {
        fn deny_workspace(&self, workspace_id: &str) {
            self.lock_denied().push(workspace_id.to_owned());
        }

        fn reads(&self) -> Vec<(String, String)> {
            self.lock_reads().clone()
        }

        fn lock_denied(&self) -> MutexGuard<'_, Vec<String>> {
            self.denied_workspaces
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
        }

        fn lock_reads(&self) -> MutexGuard<'_, Vec<(String, String)>> {
            self.reads.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    #[async_trait]
    impl EventAuthorizer for TestEventAuthorizer {
        async fn allow_read(
            &self,
            actor: &CommandActor,
            device_id: &DeviceId,
            workspace_id: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            assert!(matches!(actor, CommandActor::Mobile(user) if user.as_str() == "usr-catalog"));
            self.lock_reads().push((
                device_id.as_str().to_owned(),
                workspace_id.as_str().to_owned(),
            ));
            let allowed = !self
                .lock_denied()
                .iter()
                .any(|id| id == workspace_id.as_str());
            Ok(allowed)
        }
        async fn effective_scopes(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Vec<Scope>, PromptAccessError> {
            Ok(Vec::new())
        }
        async fn allow_approve(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(false)
        }
    }

    struct TestDeviceStore;

    #[async_trait]
    impl DeviceStore for TestDeviceStore {
        async fn authenticate(
            &self,
            token_hash: &str,
            _: OffsetDateTime,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(self.identity(token_hash))
        }
        async fn revalidate(
            &self,
            _: &DeviceId,
            token_hash: &str,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(self.identity(token_hash))
        }
        async fn mark_offline(
            &self,
            _: &DeviceId,
            _: OffsetDateTime,
        ) -> Result<(), DeviceStoreError> {
            Ok(())
        }
        async fn revoke(&self, _: &DeviceId, _: OffsetDateTime) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn revoke_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: OffsetDateTime,
        ) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
            Ok(Vec::new())
        }
        async fn rename(
            &self,
            _: &DeviceId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }
        async fn rename_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }
        async fn delete(&self, _: &DeviceId) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }
        async fn workspace_names(
            &self,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Option<(String, String)>, DeviceStoreError> {
            Ok(None)
        }
    }

    impl TestDeviceStore {
        fn identity(&self, token_hash: &str) -> Option<DeviceIdentity> {
            if token_hash == device_token_hash(DEVICE_TOKEN) {
                Some(DeviceIdentity {
                    device_id: DeviceId::new(CONNECTOR_DEVICE).expect("device"),
                })
            } else {
                None
            }
        }
    }
}
