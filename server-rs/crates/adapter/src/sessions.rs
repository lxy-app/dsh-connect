use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::{Path, RawQuery, State},
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    CommandActor, CommandEnvelope, CommandServiceError, CommandTransport, DeviceStore,
    EventAuthorizer, MobileAuthService, ModelSelection, PromptError, PromptMode, PromptRequest,
    PromptRequestIdStore, PromptService, StoredCommandError, mobile_wire_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, RequestId, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, ApiErrorResponse, ConnectorTranscript, MobileGeneratedExpertListResponse,
    MobileModelCatalogResponse, MobileModelSelectRequest, MobileModelSelectResponse,
    MobileQueueAck, MobileQueuePage, MobileQueueUpdateRequest, MobileTranscriptResponse,
    ModelSelection as ProtocolModelSelection, SessionListParams, SessionModelCatalogParams,
    SessionQueueListParams, SessionTranscriptParams,
};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::attachments::AttachmentService;
use crate::connector::ConnectorHub;

#[derive(Clone)]
pub struct MobileSessionService {
    hub: ConnectorHub,
    catalog: Arc<dyn DeviceStore>,
    authorizer: Arc<dyn EventAuthorizer>,
    prompts: PromptService,
    attachments: AttachmentService,
    request_ids: Arc<dyn PromptRequestIdStore>,
}

impl MobileSessionService {
    pub fn new(
        hub: ConnectorHub,
        catalog: Arc<dyn DeviceStore>,
        authorizer: Arc<dyn EventAuthorizer>,
        prompts: PromptService,
        attachments: AttachmentService,
        request_ids: Arc<dyn PromptRequestIdStore>,
    ) -> Self {
        Self {
            hub,
            catalog,
            authorizer,
            prompts,
            attachments,
            request_ids,
        }
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/sessions", get(list_sessions))
            .route(
                "/v1/mobile/sessions/{sessionId}/messages",
                get(read_transcript),
            )
            .route(
                "/v1/mobile/workspaces/{workspaceId}/model",
                get(workspace_model_catalog),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/model",
                get(session_model_catalog).post(select_model),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/queue",
                get(list_queue).post(update_queue),
            )
            .route(
                "/v1/mobile/devices/{deviceId}/generated-experts",
                get(generated_experts),
            )
            .with_state((self.clone(), auth))
    }

    async fn execute(
        &self,
        actor: &CommandActor,
        method: CommandMethod,
        device_id: &DeviceId,
        params: Vec<u8>,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let request_id = random_request_id()?;
        let user_id = match actor {
            CommandActor::Mobile(user_id) => Some(user_id),
            CommandActor::Bootstrap => None,
        };
        let wire_request_id = mobile_wire_request_id(user_id, &request_id);
        let transport = self.hub.get(device_id).ok_or_else(|| StoredCommandError {
            code: "device_offline".to_owned(),
            message: "desktop Connector is offline".to_owned(),
            retryable: true,
            details: Some(br#"{"submitted":false}"#.to_vec()),
        })?;
        transport
            .execute(CommandEnvelope {
                wire_request_id,
                method,
                device_id: device_id.clone(),
                params,
                timeout: Duration::from_secs(15),
                submission_fence: None,
            })
            .await
            .map_err(|failure| failure.error)
    }
}

#[derive(Debug)]
struct QueueCursorQuery {
    item_id: String,
    offset: i64,
    revision: String,
}

async fn list_queue(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let query = SessionQuery::parse(raw.as_deref());
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "sessionId, deviceId and workspaceId are required",
            false,
        );
    };
    let item_id = query_value(raw.as_deref(), "itemId");
    let offset = query_value(raw.as_deref(), "offset");
    let revision = query_value(raw.as_deref(), "revision");
    let cursor = if item_id.is_some() || offset.is_some() || revision.is_some() {
        let parsed_offset = offset.as_deref().unwrap_or_default().parse::<i64>();
        let (Ok(item_id), Ok(revision), Ok(offset)) = (
            RequestId::new(item_id.unwrap_or_default()),
            RequestId::new(revision.unwrap_or_default()),
            parsed_offset,
        ) else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid queue cursor",
                false,
            );
        };
        if offset < 0 {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid queue cursor",
                false,
            );
        }
        Some(QueueCursorQuery {
            item_id: item_id.as_str().to_owned(),
            offset,
            revision: revision.as_str().to_owned(),
        })
    } else {
        None
    };
    let allowed = match service
        .authorizer
        .allow_read(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(allowed) => allowed,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve user desktop access",
                true,
            );
        }
    };
    if !allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "the user access policy does not include this desktop, workspace, and action",
            false,
        );
    }
    let params = match serde_json::to_vec(&SessionQueueListParams {
        item_id: cursor.as_ref().map(|cursor| cursor.item_id.clone()),
        offset: cursor.as_ref().map(|cursor| cursor.offset),
        revision: cursor.as_ref().map(|cursor| cursor.revision.clone()),
        session_id: session_id.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode queue list request",
                false,
            );
        }
    };
    let result = match service
        .execute(&actor, CommandMethod::SessionQueueList, &device_id, params)
        .await
    {
        Ok(result) => result,
        Err(error) => return command_error_response(error),
    };
    match service
        .authorizer
        .allow_read(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return error_response(
                StatusCode::FORBIDDEN,
                "forbidden",
                "mobile read permission changed before response",
                false,
            );
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not recheck mobile read authorization",
                true,
            );
        }
    }
    let mut page: MobileQueuePage = match serde_json::from_slice(&result) {
        Ok(page) => page,
        Err(_) => return invalid_queue_page("invalid desktop queue page"),
    };
    if page.next.as_ref().is_some_and(|next| {
        RequestId::new(next.item_id.clone()).is_err()
            || RequestId::new(next.revision.clone()).is_err()
            || next.offset < 0
            || page.items.is_empty()
    }) {
        return invalid_queue_page("invalid desktop queue page");
    }
    if page.items.iter().any(|item| {
        RequestId::new(item.id.clone()).is_err()
            || (!item.request_id.is_empty() && RequestId::new(item.request_id.clone()).is_err())
    }) {
        return invalid_queue_page("invalid desktop queue item");
    }
    let CommandActor::Mobile(user_id) = &actor else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
        );
    };
    let request_ids = match service
        .request_ids
        .prompt_request_ids(user_id, &device_id)
        .await
    {
        Ok(request_ids) => request_ids,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not restore mobile queue request ids",
                true,
            );
        }
    };
    let original_by_wire: HashMap<String, String> = request_ids
        .iter()
        .map(|request_id| {
            (
                mobile_wire_request_id(Some(user_id), request_id),
                request_id.as_str().to_owned(),
            )
        })
        .collect();
    for item in &mut page.items {
        if let Some(original) = original_by_wire.get(&item.request_id) {
            item.request_id.clone_from(original);
        }
    }
    json_response(StatusCode::OK, page)
}

fn invalid_queue_page(message: &str) -> Response {
    error_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        message,
        false,
    )
}

async fn update_queue(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: MobileQueueUpdateRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    };
    let (Ok(request_id), Ok(device_id), Ok(workspace_id), Ok(session_id), Ok(item_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
        SessionId::new(session_id),
        RequestId::new(request.item_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid session, workspace, device, request, item or queue action",
            false,
        );
    };
    if request.action != "remove" && request.action != "steer" {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid session, workspace, device, request, item or queue action",
            false,
        );
    }
    let outcome = match service
        .prompts
        .update_queue(
            PromptRequest {
                actor,
                request_id,
                device_id,
                workspace_id,
                session_id,
                mode: PromptMode::Queue,
                text: String::new(),
                timeout: Duration::from_secs(15),
                attachments: Vec::new(),
                expert: None,
            },
            item_id.as_str().to_owned(),
            request.action,
        )
        .await
    {
        Ok(outcome) => outcome,
        Err(PromptError::Command(CommandServiceError::Overloaded)) => {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many commands are in flight",
                true,
            );
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "queue update failed",
                true,
            );
        }
    };
    let result = match outcome.as_ref() {
        Ok(result) => result,
        Err(error) => return command_error_response(error.clone()),
    };
    let ack: MobileQueueAck = match serde_json::from_slice(result) {
        Ok(ack) => ack,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop did not confirm queue action",
                false,
            );
        }
    };
    if !ack.accepted {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop did not confirm queue action",
            false,
        );
    }
    json_response(StatusCode::OK, MobileQueueAck { accepted: true })
}

#[derive(Debug, Deserialize)]
struct SessionQuery {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
}

impl SessionQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct TranscriptQuery {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    cursor: Option<String>,
    limit: Option<String>,
}

impl TranscriptQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            cursor: query_value(raw, "cursor"),
            limit: query_value(raw, "limit"),
        }
    }
}

fn query_value(raw: Option<&str>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn transcript_limit(raw: Option<&String>) -> Result<u32, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(30);
    };
    raw.parse::<u32>()
        .ok()
        .filter(|limit| (1..=100).contains(limit))
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "limit must be between 1 and 100",
                false,
            )
        })
}

async fn list_sessions(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = SessionQuery::parse(raw.as_deref());
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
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
    let allowed = match service
        .authorizer
        .allow_read(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(allowed) => allowed,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not authorize generated expert read",
                true,
            );
        }
    };
    if !allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "no active read access for this desktop",
            false,
        );
    }
    let names = match service
        .catalog
        .workspace_names(&device_id, &workspace_id)
        .await
    {
        Ok(Some(names)) => names,
        Ok(None) => {
            return error_response(
                StatusCode::FORBIDDEN,
                "forbidden",
                "workspace is not available",
                false,
            );
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load workspace metadata",
                true,
            );
        }
    };
    let params = match serde_json::to_vec(&SessionListParams {
        workspace_ids: vec![workspace_id.as_str().to_owned()],
        page_bytes: 56 * 1024,
        page_cursor: None,
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode session.list",
                false,
            );
        }
    };
    let result = match service
        .execute(&actor, CommandMethod::SessionList, &device_id, params)
        .await
    {
        Ok(result) => result,
        Err(error) => {
            return json_response(
                StatusCode::OK,
                json!({
                    "sessions": [],
                    "warnings": [{
                        "deviceId": device_id.as_str(),
                        "deviceName": names.0,
                        "code": error.code,
                        "message": error.message,
                    }]
                }),
            );
        }
    };
    let allowed = match service
        .authorizer
        .allow_read(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(allowed) => allowed,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not authorize generated expert read",
                true,
            );
        }
    };
    if !allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "workspace read access was revoked",
            false,
        );
    }
    let effective_scopes = match service
        .authorizer
        .effective_scopes(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(scopes) => scopes
            .into_iter()
            .map(|scope| scope.as_str())
            .collect::<Vec<_>>(),
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve workspace scopes",
                true,
            );
        }
    };
    let listed: Value = match serde_json::from_slice(&result) {
        Ok(listed) => listed,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned invalid sessions",
                false,
            );
        }
    };
    let mut sessions = Vec::new();
    for summary in listed
        .get("sessions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if summary.get("workspaceId").and_then(Value::as_str) != Some(workspace_id.as_str()) {
            continue;
        }
        let session_id = summary
            .get("sessionId")
            .or_else(|| summary.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        if SessionId::new(session_id.to_owned()).is_err() {
            continue;
        }
        sessions.push(json!({
            "sessionId": session_id,
            "title": summary.get("title").and_then(Value::as_str).filter(|title| !title.is_empty()).unwrap_or(session_id),
            "workspaceId": workspace_id.as_str(),
            "workspaceName": names.1,
            "deviceId": device_id.as_str(),
            "deviceName": names.0,
            "status": summary.get("status").and_then(Value::as_str).unwrap_or("active"),
            "scopes": effective_scopes,
            "updatedAt": summary.get("updatedAt").and_then(Value::as_str).unwrap_or("0001-01-01T00:00:00Z"),
        }));
    }
    sessions.sort_by(|left, right| right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str()));
    json_response(
        StatusCode::OK,
        json!({"sessions": sessions, "warnings": []}),
    )
}

async fn read_transcript(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = TranscriptQuery::parse(raw.as_deref());
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "sessionId, deviceId and workspaceId are required",
            false,
        );
    };
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 4096)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "cursor is too long",
            false,
        );
    }
    let limit = match transcript_limit(query.limit.as_ref()) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let allowed = match service
        .authorizer
        .allow_read(&actor, &device_id, &workspace_id)
        .await
    {
        Ok(allowed) => allowed,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not recheck generated expert read",
                true,
            );
        }
    };
    if !allowed {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "workspace read access is not authorized",
            false,
        );
    }
    let params = match serde_json::to_vec(&SessionTranscriptParams {
        session_id: session_id.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
        limit,
        cursor: query.cursor.filter(|cursor| !cursor.is_empty()),
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode session.transcript",
                false,
            );
        }
    };
    let result = match service
        .execute(&actor, CommandMethod::SessionTranscript, &device_id, params)
        .await
    {
        Ok(result) => result,
        Err(error) => return command_error_response(error),
    };
    if !matches!(
        service
            .authorizer
            .allow_read(&actor, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "workspace read access was revoked",
            false,
        );
    }
    let mut transcript: ConnectorTranscript = match serde_json::from_slice(&result) {
        Ok(transcript) => transcript,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid transcript",
                false,
            );
        }
    };
    if transcript
        .expert_rejected
        .as_ref()
        .is_some_and(|rejection| {
            rejection.at < 0
                || !matches!(
                    rejection.reason.as_str(),
                    "legacy" | "malformed" | "ambiguous" | "unavailable" | "not-injected"
                )
        })
    {
        transcript.expert_rejected = None;
    }
    for message in &transcript.messages {
        if message.id_persistent {
            let fallback = format!("message-{}", message.seq);
            if SessionId::new(message.id.clone()).is_err() || message.id == fallback {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "desktop marked a synthetic message id as persistent",
                    false,
                );
            }
        }
    }
    for message in &mut transcript.messages {
        service.attachments.project(&mut message.attachments).await;
    }
    json_response(
        StatusCode::OK,
        MobileTranscriptResponse::new(
            session_id.as_str().to_owned(),
            device_id.as_str().to_owned(),
            workspace_id.as_str().to_owned(),
            transcript,
        ),
    )
}

async fn workspace_model_catalog(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(workspace_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = SessionQuery::parse(raw.as_deref());
    model_catalog(service, auth, headers, query.device_id, workspace_id, None).await
}

async fn session_model_catalog(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = SessionQuery::parse(raw.as_deref());
    model_catalog(
        service,
        auth,
        headers,
        query.device_id,
        query.workspace_id,
        Some(session_id),
    )
    .await
}

async fn model_catalog(
    service: MobileSessionService,
    auth: MobileAuthService,
    headers: HeaderMap,
    device_id: String,
    workspace_id: String,
    session_id: Option<String>,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let (Ok(device_id), Ok(workspace_id)) =
        (DeviceId::new(device_id), WorkspaceId::new(workspace_id))
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "deviceId and workspaceId are required",
            false,
        );
    };
    let session_id = match session_id.map(SessionId::new).transpose() {
        Ok(session_id) => session_id,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "sessionId is invalid",
                false,
            );
        }
    };
    if !matches!(
        service
            .authorizer
            .allow_read(&actor, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "workspace read access is not authorized",
            false,
        );
    }
    let params = match serde_json::to_vec(&SessionModelCatalogParams {
        session_id: session_id.as_ref().map(|id| id.as_str().to_owned()),
        workspace_id: workspace_id.as_str().to_owned(),
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode model catalog request",
                false,
            );
        }
    };
    let result = match service
        .execute(
            &actor,
            CommandMethod::SessionModelCatalog,
            &device_id,
            params,
        )
        .await
    {
        Ok(result) => result,
        Err(error) => return command_error_response(error),
    };
    if !matches!(
        service
            .authorizer
            .allow_read(&actor, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "workspace read access was revoked",
            false,
        );
    }
    let catalog: MobileModelCatalogResponse = match serde_json::from_slice(&result) {
        Ok(catalog) => catalog,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid model catalog",
                false,
            );
        }
    };
    let valid = catalog.device_id == device_id.as_str()
        && catalog.workspace_id == workspace_id.as_str()
        && valid_model_selection(&catalog.default)
        && valid_model_selection(&catalog.effective)
        && catalog.last_used.as_ref().is_none_or(valid_model_selection)
        && catalog.next.as_ref().is_none_or(valid_model_selection)
        && match &session_id {
            Some(session_id) => {
                catalog.session_id == session_id.as_str()
                    && matches!(
                        catalog.projection_kind.as_str(),
                        "sequenced" | "migration-required"
                    )
            }
            None => {
                catalog.session_id.is_empty()
                    && catalog.projection_kind == "new-session"
                    && catalog.last_used.is_none()
                    && catalog.next.is_none()
                    && catalog.default == catalog.effective
            }
        };
    if !valid {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop returned an inconsistent model catalog",
            false,
        );
    }
    json_response(StatusCode::OK, catalog)
}

async fn select_model(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: MobileModelSelectRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    };
    let (Ok(request_id), Ok(device_id), Ok(workspace_id), Ok(session_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
        SessionId::new(session_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "requestId, deviceId, workspaceId and sessionId are invalid",
            false,
        );
    };
    let selection = ModelSelection {
        provider: request.provider,
        model: request.model,
        reasoning_effort: request.reasoning_effort,
    };
    let expected = selection.clone();
    let timeout = Duration::from_millis(
        request
            .timeout_ms
            .filter(|timeout| *timeout > 0)
            .unwrap_or(15_000),
    );
    let outcome = match service
        .prompts
        .select_model(
            PromptRequest {
                actor,
                request_id: request_id.clone(),
                device_id,
                workspace_id,
                session_id: session_id.clone(),
                mode: PromptMode::Queue,
                text: String::new(),
                timeout,
                attachments: Vec::new(),
                expert: None,
            },
            selection,
        )
        .await
    {
        Ok(outcome) => outcome,
        Err(PromptError::Command(CommandServiceError::Overloaded)) => {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many commands are in flight",
                true,
            );
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "model selection failed",
                true,
            );
        }
    };
    let result = match outcome.as_ref() {
        Ok(result) => result,
        Err(error) => return command_error_response(error.clone()),
    };
    let selected: MobileModelSelectResponse = match serde_json::from_slice(result) {
        Ok(selected) => selected,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid model selection result",
                false,
            );
        }
    };
    if selected.session_id != session_id.as_str()
        || selected.request_id != request_id.as_str()
        || !valid_model_selection(&selected.selected)
        || selected.selected.provider != expected.provider
        || selected.selected.model != expected.model
        || selected.selected.reasoning_effort != expected.reasoning_effort
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop returned an invalid model selection result",
            false,
        );
    }
    json_response(StatusCode::OK, selected)
}

fn valid_model_selection(selection: &ProtocolModelSelection) -> bool {
    valid_model_text(&selection.provider, 128)
        && valid_model_text(&selection.model, 256)
        && selection
            .reasoning_effort
            .as_deref()
            .is_none_or(|effort| valid_model_text(effort, 64))
}

fn valid_model_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains(['\0', '\r', '\n'])
}

async fn generated_experts(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let query = SessionQuery::parse(raw.as_deref());
    let (Ok(device_id), Ok(workspace_id)) = (
        DeviceId::new(device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid deviceId and workspaceId are required",
            false,
        );
    };
    if !matches!(
        service
            .authorizer
            .allow_read(&actor, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "generated expert read is not authorized",
            false,
        );
    }
    let params = match serde_json::to_vec(&SessionModelCatalogParams {
        session_id: None,
        workspace_id: workspace_id.as_str().to_owned(),
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode generated expert request",
                false,
            );
        }
    };
    let result = match service
        .execute(
            &actor,
            CommandMethod::ExpertGeneratedList,
            &device_id,
            params,
        )
        .await
    {
        Ok(result) => result,
        Err(mut error) => {
            match error.code.as_str() {
                "method_not_found" => {
                    error.code = "method_not_supported".to_owned();
                    error.message = "Connector does not support expert commands".to_owned();
                    error.retryable = false;
                    error.details = None;
                }
                "permission_denied" | "workspace_forbidden" | "workspace_mismatch" => {
                    error.code = "forbidden".to_owned();
                    error.message = "expert Session access is not authorized".to_owned();
                    error.retryable = false;
                    error.details = None;
                }
                "session-not-found" => {
                    error.code = "not_found".to_owned();
                    error.message = "Session not found on the authorized desktop".to_owned();
                    error.retryable = false;
                    error.details = None;
                }
                _ => {}
            }
            return command_error_response(error);
        }
    };
    if !matches!(
        service
            .authorizer
            .allow_read(&actor, &device_id, &workspace_id)
            .await,
        Ok(true)
    ) {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "generated expert read access was revoked",
            false,
        );
    }
    let response: MobileGeneratedExpertListResponse = match serde_json::from_slice(&result) {
        Ok(response) => response,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid generated expert list",
                false,
            );
        }
    };
    if !valid_generated_expert_list(&response) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop returned an inconsistent generated expert list",
            false,
        );
    }
    json_response(StatusCode::OK, response)
}

fn valid_generated_expert_list(response: &MobileGeneratedExpertListResponse) -> bool {
    if response.experts.len() > 200 || !(0..=200).contains(&response.unavailable_count) {
        return false;
    }
    let mut names = HashSet::new();
    response.experts.iter().all(|expert| {
        valid_expert_name(&expert.name)
            && valid_expert_revision(&expert.revision)
            && names.insert(&expert.name)
            && expert.command == format!("/dshc-expert-{}-{}", expert.name, &expert.revision[..12])
            && valid_expert_meta(&expert.display_name, 128)
            && valid_expert_meta(&expert.profession, 128)
            && valid_expert_meta(&expert.description, 4096)
    })
}

fn valid_expert_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn valid_expert_revision(revision: &str) -> bool {
    revision.len() == 64
        && revision
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn valid_expert_meta(value: &str, max: usize) -> bool {
    !value.trim().is_empty()
        && value.len() <= max
        && value.chars().all(|character| {
            matches!(character, '\n' | '\r' | '\t') || (character >= ' ' && character != '\u{7f}')
        })
}

#[derive(Clone)]
struct BootstrapSessionState {
    hub: ConnectorHub,
    token: SecretString,
}

pub fn bootstrap_session_router(hub: ConnectorHub, token: SecretString) -> Router {
    Router::new()
        .route("/v1/debug/sessions", get(debug_list))
        .route(
            "/v1/debug/sessions/{sessionId}/messages",
            get(debug_transcript),
        )
        .with_state(BootstrapSessionState { hub, token })
}

async fn debug_list(
    State(state): State<BootstrapSessionState>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = SessionQuery::parse(raw.as_deref());
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bootstrap token required",
            false,
        );
    }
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
    let params = SessionListParams {
        workspace_ids: vec![workspace_id.as_str().to_owned()],
        page_bytes: 56 * 1024,
        page_cursor: None,
    };
    execute_debug(
        state,
        device_id,
        CommandMethod::SessionList,
        serde_json::to_vec(&params),
    )
    .await
}

async fn debug_transcript(
    State(state): State<BootstrapSessionState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = TranscriptQuery::parse(raw.as_deref());
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bootstrap token required",
            false,
        );
    }
    let (Ok(session_id), Ok(device_id), Ok(workspace_id)) = (
        SessionId::new(session_id),
        DeviceId::new(query.device_id),
        WorkspaceId::new(query.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "sessionId, deviceId and workspaceId are required",
            false,
        );
    };
    let limit = match transcript_limit(query.limit.as_ref()) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 4096)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid transcript parameters",
            false,
        );
    }
    let params = SessionTranscriptParams {
        session_id: session_id.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
        limit,
        cursor: query.cursor.filter(|cursor| !cursor.is_empty()),
    };
    execute_debug(
        state,
        device_id,
        CommandMethod::SessionTranscript,
        serde_json::to_vec(&params),
    )
    .await
}

async fn execute_debug(
    state: BootstrapSessionState,
    device_id: DeviceId,
    method: CommandMethod,
    params: Result<Vec<u8>, serde_json::Error>,
) -> Response {
    let Ok(params) = params else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not encode request",
            false,
        );
    };
    let request_id = match random_request_id() {
        Ok(request_id) => request_id,
        Err(error) => return command_error_response(error),
    };
    let Some(transport) = state.hub.get(&device_id) else {
        return command_error_response(StoredCommandError {
            code: "device_offline".to_owned(),
            message: "device is offline".to_owned(),
            retryable: true,
            details: None,
        });
    };
    match transport
        .execute(CommandEnvelope {
            wire_request_id: request_id.as_str().to_owned(),
            method,
            device_id,
            params,
            timeout: Duration::from_secs(30),
            submission_fence: None,
        })
        .await
    {
        Ok(result) => raw_response(StatusCode::OK, result),
        Err(failure) => command_error_response(failure.error),
    }
}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Result<CommandActor, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
        ));
    };
    let actor = auth.authenticate(token).await.map_err(|_| {
        error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token is invalid or expired",
            false,
        )
    })?;
    Ok(CommandActor::Mobile(actor.user.id))
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn random_request_id() -> Result<RequestId, StoredCommandError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| StoredCommandError {
        code: "internal_error".to_owned(),
        message: "could not generate requestId".to_owned(),
        retryable: true,
        details: None,
    })?;
    RequestId::new(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes))).map_err(|_| {
        StoredCommandError {
            code: "internal_error".to_owned(),
            message: "could not generate requestId".to_owned(),
            retryable: true,
            details: None,
        }
    })
}

fn command_error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" => StatusCode::BAD_REQUEST,
        "method_not_supported" => StatusCode::BAD_GATEWAY,
        "expert_dependency_unsupported" | "unsupported_content" => StatusCode::BAD_REQUEST,
        "conflict"
        | "idempotency_conflict"
        | "model_unavailable"
        | "session_migration_required"
        | "request_in_flight"
        | "expert_version_conflict"
        | "expert_changed"
        | "expert_unavailable" => StatusCode::CONFLICT,
        "not_found" => StatusCode::NOT_FOUND,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" | "persistence_unavailable" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut response = (
        status,
        axum::Json(ApiErrorResponse {
            v: 1,
            error: ApiError {
                code: error.code,
                message: error.message,
                retryable: error.retryable,
                details: error.details.and_then(|details| {
                    String::from_utf8(details)
                        .ok()
                        .and_then(|details| serde_json::value::RawValue::from_string(details).ok())
                }),
            },
        }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

fn error_response(status: StatusCode, code: &str, message: &str, retryable: bool) -> Response {
    let mut response = (
        status,
        axum::Json(ApiErrorResponse::new(code, message, retryable)),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response
}

fn json_response(status: StatusCode, value: impl serde::Serialize) -> Response {
    let body = serde_json::to_vec(&value).expect("JSON response");
    raw_response(status, body)
}

fn raw_response(status: StatusCode, body: Vec<u8>) -> Response {
    let mut response = (status, body).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
    response.headers_mut().insert(
        CONTENT_TYPE,
        "application/json; charset=utf-8".parse().expect("header"),
    );
    response
}
