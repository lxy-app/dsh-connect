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
    AdminDevice, AdminService, AuditEntry, CommandActor, CommandEnvelope, CommandServiceError,
    CommandTransport, DeviceStore, EventAuthorizer, MobileAuthService, ModelSelection, PromptError,
    PromptMode, PromptRequest, PromptRequestIdStore, PromptService, SessionCreateRequest,
    StoredCommandError, Workspace, mobile_wire_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, RequestId, Scope, SessionId, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, ApiErrorResponse, ConnectorSessionSync, ConnectorTranscript,
    MobileGeneratedExpertListResponse, MobileMessageContent, MobileModelCatalogResponse,
    MobileModelSelectRequest, MobileModelSelectResponse, MobileQueueAck, MobileQueuePage,
    MobileQueueUpdateRequest, MobileSessionCreateRequest, MobileSessionSyncResponse,
    MobileTranscriptResponse, ModelSelection as ProtocolModelSelection, SessionCreateResult,
    SessionListParams, SessionMessageFetchParams, SessionModelCatalogParams,
    SessionQueueListParams, SessionSyncParams, SessionTranscriptParams,
};
use futures_util::StreamExt;
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::attachments::AttachmentService;
use crate::connector::ConnectorHub;
use crate::source_ip::ClientIp;

#[derive(Clone)]
pub struct MobileSessionService {
    hub: ConnectorHub,
    catalog: Arc<dyn DeviceStore>,
    authorizer: Arc<dyn EventAuthorizer>,
    prompts: PromptService,
    attachments: AttachmentService,
    request_ids: Arc<dyn PromptRequestIdStore>,
    audit: Option<AdminService>,
}

#[derive(Clone)]
struct DesktopAccess {
    device: AdminDevice,
    workspaces: Vec<WorkspaceAccess>,
}

#[derive(Clone)]
struct WorkspaceAccess {
    id: WorkspaceId,
    name: String,
    scopes: Vec<Scope>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MobileSessionView {
    session_id: String,
    title: String,
    workspace_id: String,
    workspace_name: String,
    device_id: String,
    device_name: String,
    status: String,
    scopes: Vec<&'static str>,
    #[serde(serialize_with = "serialize_timestamp")]
    updated_at: OffsetDateTime,
}

#[derive(Default)]
struct DeviceSessions {
    sessions: Vec<MobileSessionView>,
    warning: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectorSessionSummary {
    #[serde(default, deserialize_with = "null_default")]
    id: String,
    #[serde(default, deserialize_with = "null_default")]
    session_id: String,
    #[serde(default, deserialize_with = "null_default")]
    title: String,
    #[serde(default, deserialize_with = "null_default")]
    workspace_id: String,
    #[serde(default, deserialize_with = "null_default")]
    status: String,
    #[serde(default = "zero_timestamp", deserialize_with = "deserialize_timestamp")]
    updated_at: OffsetDateTime,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSessionListPage {
    sessions: Option<Vec<ConnectorSessionSummary>>,
    next_cursor: Option<String>,
}

struct DecodedSessionListPage {
    sessions: Vec<ConnectorSessionSummary>,
    next_cursor: String,
}

const LIST_FRAME_BUDGET: u32 = 56 * 1024;
const LIST_PAGES_MAX: usize = 128;
const LIST_ROWS_MAX: usize = 20_000;
const LIST_BYTES_MAX: usize = 8 * 1024 * 1024;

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
            audit: None,
        }
    }

    pub fn with_audit(mut self, admin: AdminService) -> Self {
        self.audit = Some(admin);
        self
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/access", get(mobile_access))
            .route("/v1/mobile/devices", get(mobile_devices))
            .route(
                "/v1/mobile/sessions",
                get(list_sessions).post(create_session),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/messages",
                get(read_transcript),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/sync",
                get(read_session_sync),
            )
            .route(
                "/v1/mobile/sessions/{sessionId}/message-content",
                get(read_message_content),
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

    async fn accessible_desktops(&self, actor: &CommandActor) -> Result<Vec<DesktopAccess>, ()> {
        self.accessible_desktops_filtered(actor, None).await
    }

    /// `device_filter` narrows the candidate set before any authorization
    /// query runs, so a request for one desktop never pays for every desktop.
    async fn accessible_desktops_filtered(
        &self,
        actor: &CommandActor,
        device_filter: Option<&DeviceId>,
    ) -> Result<Vec<DesktopAccess>, ()> {
        let devices = self.catalog.list().await.map_err(|_| ())?;
        let mut accessible = Vec::new();
        for device in devices.into_iter().filter(|device| {
            device.status != "revoked"
                && device.status != "waiting_desktop_authorization"
                && device_filter
                    .is_none_or(|device_id| device_id.as_str() == device.device_id.as_str())
        }) {
            let mut seen = HashSet::new();
            let mut workspaces = Vec::new();
            for workspace in &device.workspaces {
                if !seen.insert(workspace.id.as_str().to_owned()) {
                    continue;
                }
            }
            // Resolve all of this desktop's granted workspaces in one batched
            // authorization instead of one query per workspace.
            let candidate_ids: Vec<WorkspaceId> = device
                .workspaces
                .iter()
                .filter(|workspace| seen.contains(workspace.id.as_str()))
                .map(|workspace| workspace.id.clone())
                .collect();
            let resolved = self
                .authorizer
                .effective_scopes_for(actor, &device.device_id, &candidate_ids)
                .await
                .map_err(|_| ())?;
            for workspace in &device.workspaces {
                if !seen.contains(workspace.id.as_str()) {
                    continue;
                }
                let Some(scopes) = resolved
                    .iter()
                    .find(|(workspace_id, _)| workspace_id == &workspace.id)
                    .map(|(_, scopes)| scopes)
                else {
                    continue;
                };
                if scopes.is_empty() {
                    continue;
                }
                workspaces.push(WorkspaceAccess {
                    id: workspace.id.clone(),
                    name: workspace_name(workspace),
                    scopes: scopes.clone(),
                });
            }
            if !workspaces.is_empty() {
                accessible.push(DesktopAccess { device, workspaces });
            }
        }
        Ok(accessible)
    }

    async fn list_device_sessions(
        &self,
        actor: &CommandActor,
        desktop: DesktopAccess,
    ) -> DeviceSessions {
        let mut workspace_ids = desktop
            .workspaces
            .iter()
            .map(|workspace| workspace.id.as_str().to_owned())
            .collect::<Vec<_>>();
        workspace_ids.sort();
        let collected = tokio::time::timeout(
            Duration::from_secs(21),
            self.collect_device_sessions(actor, &desktop, workspace_ids),
        )
        .await;
        let summaries = match collected {
            Ok(Ok(summaries)) => summaries,
            Ok(Err(error)) => {
                return device_session_warning(&desktop, &error.code, &error.message);
            }
            Err(_) => {
                return device_session_warning(
                    &desktop,
                    "command_timeout",
                    "Session list request timed out",
                );
            }
        };
        let mut output = DeviceSessions::default();
        for summary in summaries {
            let Some(workspace) = desktop
                .workspaces
                .iter()
                .find(|workspace| workspace.id.as_str() == summary.workspace_id)
            else {
                continue;
            };
            let session_id = if summary.session_id.is_empty() {
                summary.id
            } else {
                summary.session_id
            };
            if SessionId::new(session_id.to_owned()).is_err() {
                continue;
            }
            let title = if summary.title.is_empty() {
                session_id.clone()
            } else {
                summary.title
            };
            output.sessions.push(MobileSessionView {
                session_id,
                title,
                workspace_id: workspace.id.as_str().to_owned(),
                workspace_name: workspace.name.clone(),
                device_id: desktop.device.device_id.as_str().to_owned(),
                device_name: desktop.device.device_name.clone(),
                status: summary.status,
                scopes: workspace
                    .scopes
                    .iter()
                    .map(|scope| scope.as_str())
                    .collect(),
                updated_at: summary.updated_at,
            });
        }
        output
    }

    async fn collect_device_sessions(
        &self,
        actor: &CommandActor,
        desktop: &DesktopAccess,
        workspace_ids: Vec<String>,
    ) -> Result<Vec<ConnectorSessionSummary>, StoredCommandError> {
        let mut all = Vec::new();
        let mut seen_cursors = HashSet::new();
        let mut seen_sessions = HashSet::new();
        let mut cursor = None;
        let mut total_bytes = 0_usize;
        for _ in 0..LIST_PAGES_MAX {
            self.recheck_device_access(actor, desktop).await?;
            let params = serde_json::to_vec(&SessionListParams {
                workspace_ids: workspace_ids.clone(),
                page_bytes: LIST_FRAME_BUDGET,
                page_cursor: cursor.clone(),
            })
            .map_err(|_| {
                session_list_error("internal_error", "could not encode session.list", true)
            })?;
            let result = self
                .execute(
                    actor,
                    CommandMethod::SessionList,
                    &desktop.device.device_id,
                    params,
                )
                .await?;
            total_bytes = total_bytes.saturating_add(result.len());
            if total_bytes > LIST_BYTES_MAX {
                return Err(session_list_error(
                    "payload_too_large",
                    "Session list exceeds aggregation byte limit",
                    false,
                ));
            }
            let listed = decode_session_page(&result)?;
            if all.len().saturating_add(listed.sessions.len()) > LIST_ROWS_MAX {
                return Err(session_list_error(
                    "payload_too_large",
                    "Session list exceeds aggregation row limit",
                    false,
                ));
            }
            for item in &listed.sessions {
                let session_id = if item.session_id.is_empty() {
                    &item.id
                } else {
                    &item.session_id
                };
                if session_id.is_empty() || item.workspace_id.is_empty() {
                    continue;
                }
                if !seen_sessions.insert((item.workspace_id.clone(), session_id.clone())) {
                    return Err(session_list_error(
                        "internal_error",
                        "desktop repeated a Session list entry",
                        false,
                    ));
                }
            }
            let page_had_rows = !listed.sessions.is_empty();
            all.extend(listed.sessions);
            if listed.next_cursor.is_empty() {
                self.recheck_device_access(actor, desktop).await?;
                return Ok(all);
            }
            if !page_had_rows || !valid_list_cursor(&listed.next_cursor) {
                return Err(session_list_error(
                    "internal_error",
                    "desktop returned an invalid Session list cursor",
                    false,
                ));
            }
            if !seen_cursors.insert(listed.next_cursor.clone()) {
                return Err(session_list_error(
                    "internal_error",
                    "desktop repeated a Session list cursor",
                    false,
                ));
            }
            cursor = Some(listed.next_cursor);
        }
        Err(session_list_error(
            "payload_too_large",
            "Session list exceeds page limit",
            false,
        ))
    }

    async fn recheck_device_access(
        &self,
        actor: &CommandActor,
        desktop: &DesktopAccess,
    ) -> Result<(), StoredCommandError> {
        let workspace_ids: Vec<WorkspaceId> = desktop
            .workspaces
            .iter()
            .map(|workspace| workspace.id.clone())
            .collect();
        // One fresh batched query per recheck: every page boundary still
        // re-validates access, but a desktop with many workspaces no longer
        // costs one round trip per workspace.
        let resolved = self
            .authorizer
            .effective_scopes_for(actor, &desktop.device.device_id, &workspace_ids)
            .await
            .map_err(|_| {
                session_list_error(
                    "internal_error",
                    "could not refresh user desktop access",
                    true,
                )
            })?;
        for original in &desktop.workspaces {
            let current = resolved
                .iter()
                .find(|(workspace_id, _)| workspace_id == &original.id)
                .map(|(_, scopes)| scopes);
            let Some(current) = current else { continue };
            if current != &original.scopes || !current.contains(&Scope::Read) {
                return Err(session_list_error(
                    "forbidden",
                    "desktop access changed during Session list",
                    false,
                ));
            }
        }
        Ok(())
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

fn decode_session_page(raw: &[u8]) -> Result<DecodedSessionListPage, StoredCommandError> {
    let fields: Value = serde_json::from_slice(raw).map_err(|_| invalid_session_page())?;
    let listed: WireSessionListPage =
        serde_json::from_value(fields.clone()).map_err(|_| invalid_session_page())?;
    let sessions = listed.sessions.ok_or_else(invalid_session_page)?;
    let next_cursor = listed.next_cursor.unwrap_or_default();
    if next_cursor.is_empty() && fields.get("nextCursor").is_some() {
        return Err(session_list_error(
            "internal_error",
            "desktop returned an invalid Session list cursor",
            false,
        ));
    }
    Ok(DecodedSessionListPage {
        sessions,
        next_cursor,
    })
}

fn invalid_session_page() -> StoredCommandError {
    session_list_error(
        "internal_error",
        "desktop returned an invalid Session list page",
        false,
    )
}

fn session_list_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

fn valid_list_cursor(cursor: &str) -> bool {
    cursor.len() == 32
        && cursor
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn null_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_timestamp<'de, D>(deserializer: D) -> Result<OffsetDateTime, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    raw.map_or(Ok(zero_timestamp()), |raw| {
        OffsetDateTime::parse(&raw, &Rfc3339).map_err(serde::de::Error::custom)
    })
}

fn serialize_timestamp<S>(timestamp: &OffsetDateTime, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    timestamp
        .format(&Rfc3339)
        .map_err(serde::ser::Error::custom)
        .and_then(|formatted| serializer.serialize_str(&formatted))
}

fn zero_timestamp() -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(-62_135_596_800).expect("year-one timestamp is valid")
}

#[cfg(test)]
mod session_list_tests {
    use serde_json::json;

    use super::{
        MobileSessionView, decode_session_page, serialize_timestamp, valid_list_cursor,
        zero_timestamp,
    };

    #[test]
    fn session_pages_follow_go_null_time_and_cursor_rules() {
        let page = decode_session_page(
            br#"{"sessions":[{"sessionId":"","id":"ses-fallback","title":null,"workspaceId":"ws-1","updatedAt":"2026-01-01T09:00:00+08:00"}]}"#,
        )
        .expect("valid page");
        let summary = &page.sessions[0];
        assert!(summary.session_id.is_empty());
        assert_eq!(summary.id, "ses-fallback");
        assert_eq!(summary.title, "");
        assert_eq!(summary.status, "");
        assert_eq!(summary.updated_at.unix_timestamp(), 1_767_229_200);

        for raw in [
            br#"{"sessions":[],"nextCursor":null}"#.as_slice(),
            br#"{"sessions":[],"nextCursor":""}"#.as_slice(),
            br#"{"sessions":null}"#.as_slice(),
            br#"{"sessions":[{"updatedAt":"not-a-time"}]}"#.as_slice(),
        ] {
            assert!(decode_session_page(raw).is_err(), "accepted {raw:?}");
        }
        assert!(valid_list_cursor("abcdefghabcdefghabcdefghabcdefgh"));
        assert!(!valid_list_cursor("short"));
        assert!(!valid_list_cursor("abcdefghabcdefghabcdefghabcdefg!"));
    }

    #[test]
    fn session_time_serialization_preserves_offset_and_go_zero() {
        let page = decode_session_page(
            br#"{"sessions":[{"updatedAt":"2026-01-01T09:00:00.120000000+08:00"}]}"#,
        )
        .expect("valid page");
        let view = MobileSessionView {
            session_id: "ses-1".to_owned(),
            title: "Session".to_owned(),
            workspace_id: "ws-1".to_owned(),
            workspace_name: "Workspace".to_owned(),
            device_id: "dev-1".to_owned(),
            device_name: "Desktop".to_owned(),
            status: String::new(),
            scopes: vec!["read"],
            updated_at: page.sessions[0].updated_at,
        };
        assert_eq!(
            serde_json::to_value(view).expect("serialize")["updatedAt"],
            json!("2026-01-01T09:00:00.12+08:00")
        );

        #[derive(serde::Serialize)]
        struct OnlyTimestamp(#[serde(serialize_with = "serialize_timestamp")] time::OffsetDateTime);
        let zero = serde_json::to_value(OnlyTimestamp(zero_timestamp())).expect("serialize zero");
        assert_eq!(zero, json!("0001-01-01T00:00:00Z"));
    }

    #[test]
    fn session_status_and_query_filters_are_bounded_and_case_insensitive() {
        use super::{
            MobileSessionView, session_matches_query, session_query_text, session_status_filter,
            zero_timestamp,
        };

        let view = MobileSessionView {
            session_id: "ses-1".to_owned(),
            title: "Review Matrix/HongLing-Dep#278".to_owned(),
            workspace_id: "ws-1".to_owned(),
            workspace_name: "Hongling-Dep".to_owned(),
            device_id: "dev-1".to_owned(),
            device_name: "Liwei Work DSH Desktop".to_owned(),
            status: "running".to_owned(),
            scopes: vec!["read"],
            updated_at: zero_timestamp(),
        };
        assert_eq!(
            session_status_filter(Some("running")).expect("running"),
            Some("running")
        );
        assert_eq!(
            session_status_filter(Some("idle")).expect("idle"),
            Some("idle")
        );
        assert!(session_status_filter(Some("unknown")).is_err());
        assert_eq!(
            session_query_text(Some("  HongLing ".to_owned().as_str())).expect("query"),
            Some("hongling".to_owned())
        );
        assert!(session_matches_query(&view, "hongling"));
        assert!(session_matches_query(&view, "WORK DSH"));
        assert!(!session_matches_query(&view, "missing"));
        assert!(session_query_text(Some(&"x".repeat(257))).is_err());
    }
}

fn workspace_name(workspace: &Workspace) -> String {
    if workspace.name.is_empty() {
        workspace.id.as_str().to_owned()
    } else {
        workspace.name.clone()
    }
}

fn device_session_warning(desktop: &DesktopAccess, code: &str, message: &str) -> DeviceSessions {
    DeviceSessions {
        sessions: Vec::new(),
        warning: Some(json!({
            "deviceId": desktop.device.device_id.as_str(),
            "deviceName": desktop.device.device_name,
            "code": code,
            "message": message,
        })),
    }
}

async fn mobile_access(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let accessible = match service.accessible_desktops(&actor).await {
        Ok(accessible) => accessible,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve user desktop access",
                true,
            );
        }
    };
    let mut desktops = accessible
        .into_iter()
        .map(|desktop| {
            let online = service.hub.get(&desktop.device.device_id).is_some();
            let available_scopes = [
                Scope::Read,
                Scope::Prompt,
                Scope::Approve,
                Scope::Cancel,
                Scope::Speech,
            ]
            .into_iter()
            .filter(|scope| {
                desktop
                    .workspaces
                    .iter()
                    .any(|workspace| workspace.scopes.contains(scope))
            })
            .map(|scope| scope.as_str())
            .collect::<Vec<_>>();
            let available_workspaces = desktop
                .workspaces
                .iter()
                .map(|workspace| {
                    json!({
                        "id": workspace.id.as_str(),
                        "name": workspace.name,
                        "scopes": workspace.scopes.iter().map(|scope| scope.as_str()).collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>();
            json!({
                "deviceId": desktop.device.device_id.as_str(),
                "deviceName": desktop.device.device_name,
                "connectorVersion": desktop.device.connector_version,
                "online": online,
                "availableWorkspaces": available_workspaces,
                "availableScopes": available_scopes,
            })
        })
        .collect::<Vec<_>>();
    desktops.sort_by(|left, right| {
        right["online"]
            .as_bool()
            .cmp(&left["online"].as_bool())
            .then_with(|| {
                left["deviceName"]
                    .as_str()
                    .cmp(&right["deviceName"].as_str())
            })
            .then_with(|| left["deviceId"].as_str().cmp(&right["deviceId"].as_str()))
    });
    json_response(StatusCode::OK, json!({"desktops": desktops}))
}

async fn mobile_devices(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let CommandActor::Mobile(user_id) = &actor else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile authentication required",
            false,
        );
    };
    let devices = match service.catalog.list().await {
        Ok(devices) => devices,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load owned desktop devices",
                true,
            );
        }
    };
    let accessible = match service.accessible_desktops(&actor).await {
        Ok(accessible) => accessible,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve mobile workspace visibility",
                true,
            );
        }
    };
    let visible_counts = accessible
        .into_iter()
        .map(|desktop| (desktop.device.device_id, desktop.workspaces.len()))
        .collect::<HashMap<_, _>>();
    let devices = devices
        .into_iter()
        .filter(|device| device.owner_user_id.as_deref() == Some(user_id.as_str()))
        .map(|device| {
            let total_workspace_count = device
                .workspaces
                .iter()
                .map(|workspace| workspace.id.as_str())
                .collect::<HashSet<_>>()
                .len();
            let mut projected = json!({
                "deviceId": device.device_id.as_str(),
                "deviceName": device.device_name,
                "connectorVersion": device.connector_version,
                "status": device.status,
                "online": service.hub.get(&device.device_id).is_some(),
                "visibleWorkspaceCount": visible_counts.get(&device.device_id).copied().unwrap_or_default(),
                "totalWorkspaceCount": total_workspace_count,
            });
            if let Some(last_seen_at) = device.last_seen_at {
                projected["lastSeenAt"] = json!(last_seen_at
                    .format(&Rfc3339)
                    .expect("valid desktop last-seen timestamp"));
            }
            projected
        })
        .collect::<Vec<_>>();
    json_response(StatusCode::OK, json!({"devices": devices}))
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
    client_ip: Option<ClientIp>,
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
    let actor_label = command_actor_label(&actor);
    let queue_action = format!("mobile.session.queue.{}", request.action);
    let result: Result<MobileQueueAck, StoredCommandError> = match service
        .prompts
        .update_queue(
            PromptRequest {
                actor,
                request_id: request_id.clone(),
                device_id: device_id.clone(),
                workspace_id,
                session_id: session_id.clone(),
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
        Ok(outcome) => match outcome.as_ref() {
            Ok(raw) => match serde_json::from_slice::<MobileQueueAck>(raw) {
                Ok(ack) if ack.accepted => Ok(MobileQueueAck { accepted: true }),
                _ => Err(queue_ack_error()),
            },
            Err(error) => Err(error.clone()),
        },
        Err(PromptError::Command(CommandServiceError::Overloaded)) => Err(StoredCommandError {
            code: "rate_limited".to_owned(),
            message: "too many commands are in flight".to_owned(),
            retryable: true,
            details: None,
        }),
        Err(_) => Err(StoredCommandError {
            code: "internal_error".to_owned(),
            message: "queue update failed".to_owned(),
            retryable: true,
            details: None,
        }),
    };
    if let Some(admin) = &service.audit {
        let mut entry = AuditEntry::new(
            &queue_action,
            &actor_label,
            if result.is_ok() { "success" } else { "error" },
        )
        .request_id(request_id.as_str())
        .device_id(device_id.as_str())
        .session_id(session_id.as_str())
        .source_ip(client_ip.map(|ip| ip.to_string()).unwrap_or_default());
        if let Some(error) = result.as_ref().err() {
            entry = entry.error_code(&error.code);
        }
        admin.record_audit(entry).await;
    }
    match result {
        Ok(ack) => json_response(StatusCode::OK, ack),
        Err(error) => command_error_response(error),
    }
}

fn queue_ack_error() -> StoredCommandError {
    StoredCommandError {
        code: "internal_error".to_owned(),
        message: "desktop did not confirm queue action".to_owned(),
        retryable: false,
        details: None,
    }
}

fn command_actor_label(actor: &CommandActor) -> String {
    match actor {
        CommandActor::Mobile(user_id) => format!("user:{}", user_id.as_str()),
        CommandActor::Bootstrap => "bootstrap".to_owned(),
    }
}

#[derive(Debug, Deserialize)]
struct SessionQuery {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    #[serde(rename = "limit")]
    limit: Option<String>,
    #[serde(rename = "cursor")]
    cursor: Option<String>,
    #[serde(rename = "status")]
    status: Option<String>,
    #[serde(rename = "query")]
    query: Option<String>,
}

impl SessionQuery {
    fn parse(raw: Option<&str>) -> Self {
        Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            limit: query_value(raw, "limit"),
            cursor: query_value(raw, "cursor").filter(|cursor| !cursor.is_empty()),
            status: query_value(raw, "status"),
            query: query_value(raw, "query"),
        }
    }
}

const SESSION_LIST_PAGE_MAX: usize = 200;

/// Parses the optional page size. Absent means "no server-side paging" so the
/// existing contract (one full aggregated response) is preserved for clients
/// that do not opt in; newer clients page explicitly with `limit`/`nextCursor`.
fn session_list_limit(raw: Option<&String>) -> Result<Option<usize>, Response> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Ok(value) = raw.parse::<usize>() else {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "limit must be a positive integer",
            false,
        ));
    };
    if value == 0 {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "limit must be a positive integer",
            false,
        ));
    }
    Ok(Some(value.min(SESSION_LIST_PAGE_MAX)))
}

/// Opaque keyset cursor: base64url(JSON([updatedAtMillis, deviceId, sessionId])).
/// It names the last row of the current page; the next page starts strictly after it.
fn encode_session_cursor(session: &MobileSessionView) -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let payload = serde_json::to_vec(&[
        // Integer milliseconds keep the cursor independent of timestamp formatting.
        serde_json::json!(session.updated_at.unix_timestamp_nanos() / 1_000_000),
        serde_json::json!(session.device_id),
        serde_json::json!(session.session_id),
    ])
    .unwrap_or_default();
    URL_SAFE_NO_PAD.encode(payload)
}

fn decode_session_cursor(raw: &str) -> Option<(OffsetDateTime, String, String)> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let bytes = URL_SAFE_NO_PAD.decode(raw).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let updated_at = value.get(0)?.as_i64()?;
    let device_id = value.get(1)?.as_str()?.to_owned();
    let session_id = value.get(2)?.as_str()?.to_owned();
    let updated_at =
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(updated_at) * 1_000_000).ok()?;
    Some((updated_at, device_id, session_id))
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

#[derive(Debug, Deserialize)]
struct SessionSyncQuery {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    #[serde(rename = "afterSeq")]
    after_seq: Option<String>,
    limit: Option<String>,
}

impl SessionSyncQuery {
    fn parse(raw: Option<&str>) -> Result<Self, Response> {
        for (name, _) in url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes()) {
            if !matches!(
                name.as_ref(),
                "deviceId" | "workspaceId" | "afterSeq" | "limit"
            ) {
                return Err(error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "unknown session sync query parameter",
                    false,
                ));
            }
        }
        Ok(Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            after_seq: query_value(raw, "afterSeq"),
            limit: query_value(raw, "limit"),
        })
    }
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

const MAX_MESSAGE_CONTENT_FULL_BYTES: u64 = 8_388_608;
const DEFAULT_MESSAGE_CONTENT_LIMIT_BYTES: u32 = 32_768;
const MIN_MESSAGE_CONTENT_LIMIT_BYTES: u32 = 1_024;
const MAX_MESSAGE_CONTENT_LIMIT_BYTES: u32 = 49_152;

#[derive(Debug)]
struct SessionMessageContentQuery {
    device_id: String,
    workspace_id: String,
    seq: u64,
    offset_bytes: u64,
    limit_bytes: u32,
}

impl SessionMessageContentQuery {
    fn parse(raw: Option<&str>) -> Result<Self, Response> {
        for (name, _) in url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes()) {
            if !matches!(
                name.as_ref(),
                "deviceId" | "workspaceId" | "seq" | "offsetBytes" | "limitBytes"
            ) {
                return Err(error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "unknown message content query parameter",
                    false,
                ));
            }
        }
        Ok(Self {
            device_id: query_value(raw, "deviceId").unwrap_or_default(),
            workspace_id: query_value(raw, "workspaceId").unwrap_or_default(),
            seq: message_seq_param(query_value(raw, "seq").as_ref())?,
            offset_bytes: message_offset_param(query_value(raw, "offsetBytes").as_ref())?,
            limit_bytes: message_limit_param(query_value(raw, "limitBytes").as_ref())?,
        })
    }
}

fn message_seq_param(raw: Option<&String>) -> Result<u64, Response> {
    let Some(value) = raw.filter(|raw| !raw.is_empty()) else {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "seq is required",
            false,
        ));
    };
    value
        .parse::<u64>()
        .ok()
        .filter(|seq| *seq <= 9_007_199_254_740_991)
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "seq must be a non-negative safe integer",
                false,
            )
        })
}

fn message_offset_param(raw: Option<&String>) -> Result<u64, Response> {
    let Some(value) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(0);
    };
    value
        .parse::<u64>()
        .ok()
        .filter(|offset| *offset <= 9_007_199_254_740_991)
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "offsetBytes must be a non-negative safe integer",
                false,
            )
        })
}

fn message_limit_param(raw: Option<&String>) -> Result<u32, Response> {
    let Some(value) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(DEFAULT_MESSAGE_CONTENT_LIMIT_BYTES);
    };
    value
        .parse::<u32>()
        .ok()
        .filter(|limit| {
            (MIN_MESSAGE_CONTENT_LIMIT_BYTES..=MAX_MESSAGE_CONTENT_LIMIT_BYTES).contains(limit)
        })
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "limitBytes must be between 1024 and 49152",
                false,
            )
        })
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

fn sync_limit(raw: Option<&String>) -> Result<u32, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(100);
    };
    raw.parse::<u32>()
        .ok()
        .filter(|limit| (1..=200).contains(limit))
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "limit must be between 1 and 200",
                false,
            )
        })
}

fn sync_after_seq(raw: Option<&String>) -> Result<Option<u64>, Response> {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Ok(None);
    };
    raw.parse::<u64>()
        .ok()
        .filter(|seq| *seq <= 9_007_199_254_740_991)
        .map(Some)
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "afterSeq must be a non-negative safe integer",
                false,
            )
        })
}

#[cfg(test)]
mod session_sync_tests {
    use dsh_connect_protocol::{
        ConnectorSessionSync, MobileSessionSyncResponse, SessionSyncParams,
    };
    use serde_json::json;

    use super::{SessionSyncQuery, sync_after_seq, sync_limit};

    #[test]
    fn sync_query_enforces_safe_cursors_and_bounded_pages() {
        assert_eq!(
            SessionSyncQuery::parse(Some("deviceId=dev-1&workspaceId=ws-1&cursor=unexpected"))
                .expect_err("unknown query field")
                .status(),
            400
        );
        assert_eq!(sync_after_seq(None).expect("default cursor"), None);
        assert_eq!(
            sync_after_seq(Some(&"0".to_owned())).expect("zero"),
            Some(0)
        );
        assert_eq!(
            sync_after_seq(Some(&"9007199254740991".to_owned())).expect("safe maximum"),
            Some(9_007_199_254_740_991)
        );
        for invalid in ["-1", "1.5", "9007199254740992", "abc"] {
            assert_eq!(
                sync_after_seq(Some(&invalid.to_owned()))
                    .expect_err("invalid cursor")
                    .status(),
                400
            );
        }
        assert_eq!(sync_limit(None).expect("default limit"), 100);
        assert_eq!(sync_limit(Some(&"200".to_owned())).expect("maximum"), 200);
        for invalid in ["0", "201", "1.5", "abc"] {
            assert_eq!(
                sync_limit(Some(&invalid.to_owned()))
                    .expect_err("invalid limit")
                    .status(),
                400
            );
        }
    }

    #[test]
    fn sync_params_and_response_keep_route_identity_at_the_server_boundary() {
        let params = serde_json::to_value(SessionSyncParams {
            session_id: "ses-1".to_owned(),
            workspace_id: "ws-1".to_owned(),
            after_seq: None,
            limit: 100,
        })
        .expect("params JSON");
        assert_eq!(
            params,
            json!({"sessionId": "ses-1", "workspaceId": "ws-1", "limit": 100})
        );

        let sync: ConnectorSessionSync = serde_json::from_value(json!({
            "mode": "delta",
            "messages": [],
            "throughSeq": 42,
            "hasMore": false,
            "projectionVersion": 1,
            "active": false
        }))
        .expect("connector projection");
        let response = serde_json::to_value(MobileSessionSyncResponse::new(
            "ses-1".to_owned(),
            "dev-1".to_owned(),
            "ws-1".to_owned(),
            sync,
        ))
        .expect("response JSON");
        assert_eq!(response["sessionId"], "ses-1");
        assert_eq!(response["deviceId"], "dev-1");
        assert_eq!(response["workspaceId"], "ws-1");
        assert_eq!(response["throughSeq"], 42);
        assert_eq!(response["messages"], json!([]));
    }
}

async fn create_session(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: MobileSessionCreateRequest = match serde_json::from_slice(&body) {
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
    let (Ok(request_id), Ok(device_id), Ok(workspace_id)) = (
        RequestId::new(request.request_id),
        DeviceId::new(request.device_id),
        WorkspaceId::new(request.workspace_id),
    ) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "requestId, deviceId and workspaceId are required",
            false,
        );
    };
    let agent_preset = match request.agent_preset {
        Some(raw) => match serde_json::from_str::<String>(raw.get()) {
            Ok(preset) if matches!(preset.as_str(), "standard" | "ptc") => Some(preset),
            _ => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "agentPreset must be standard or ptc",
                    false,
                );
            }
        },
        None => None,
    };
    let timeout = Duration::from_millis(
        request
            .timeout_ms
            .filter(|timeout| *timeout > 0)
            .unwrap_or(15_000),
    );
    let actor_label = command_actor_label(&actor);
    let audit_request_id = request_id.as_str().to_owned();
    let audit_device_id = device_id.as_str().to_owned();
    let outcome: Result<SessionCreateResult, StoredCommandError> = match service
        .prompts
        .create_session(SessionCreateRequest {
            actor,
            request_id,
            device_id,
            workspace_id: workspace_id.clone(),
            agent_preset: agent_preset.clone(),
            timeout,
        })
        .await
    {
        Ok(outcome) => match outcome.as_ref() {
            Ok(raw) => match serde_json::from_slice::<SessionCreateResult>(raw) {
                Ok(created)
                    if SessionId::new(created.session_id.clone()).is_ok()
                        && created.workspace_id == workspace_id.as_str()
                        && agent_preset
                            .as_ref()
                            .is_none_or(|preset| created.agent_preset == *preset) =>
                {
                    Ok(created)
                }
                _ => Err(StoredCommandError {
                    code: "internal_error".to_owned(),
                    message: "desktop returned an invalid session creation result".to_owned(),
                    retryable: false,
                    details: None,
                }),
            },
            Err(error) => Err(error.clone()),
        },
        Err(PromptError::Command(CommandServiceError::Overloaded)) => Err(StoredCommandError {
            code: "rate_limited".to_owned(),
            message: "too many commands are in flight".to_owned(),
            retryable: true,
            details: None,
        }),
        Err(_) => Err(StoredCommandError {
            code: "internal_error".to_owned(),
            message: "session creation failed".to_owned(),
            retryable: true,
            details: None,
        }),
    };
    if let Some(admin) = &service.audit {
        let mut entry = AuditEntry::new(
            "mobile.session.create",
            &actor_label,
            if outcome.is_ok() { "success" } else { "error" },
        )
        .request_id(audit_request_id)
        .device_id(audit_device_id)
        .source_ip(client_ip.map(|ip| ip.to_string()).unwrap_or_default());
        if let Ok(created) = &outcome {
            entry = entry.session_id(&created.session_id);
        }
        if let Err(error) = &outcome {
            entry = entry.error_code(&error.code);
        }
        admin.record_audit(entry).await;
    }
    match outcome {
        Ok(created) => json_response(StatusCode::CREATED, created),
        Err(error) => command_error_response(error),
    }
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
    let page_limit = match session_list_limit(query.limit.as_ref()) {
        Ok(limit) => limit,
        Err(response) => return response,
    };
    let page_cursor = match query.cursor.as_deref() {
        Some(raw) if raw.len() > 4096 => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "cursor is too long",
                false,
            );
        }
        Some(raw) => match decode_session_cursor(raw) {
            Some(cursor) => Some(cursor),
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "cursor is invalid",
                    false,
                );
            }
        },
        None => None,
    };
    let device_filter = if query.device_id.is_empty() {
        None
    } else {
        match DeviceId::new(query.device_id) {
            Ok(device_id) => Some(device_id),
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "valid deviceId and workspaceId required",
                    false,
                );
            }
        }
    };
    let workspace_filter = if query.workspace_id.is_empty() {
        None
    } else {
        match WorkspaceId::new(query.workspace_id) {
            Ok(workspace_id) => Some(workspace_id),
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "valid deviceId and workspaceId required",
                    false,
                );
            }
        }
    };
    // Narrow the candidate desktops before any authorization query runs.
    let accessible = match service
        .accessible_desktops_filtered(&actor, device_filter.as_ref())
        .await
    {
        Ok(accessible) => accessible,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not resolve user desktop access",
                true,
            );
        }
    };
    let mut selected = accessible
        .into_iter()
        .filter_map(|mut desktop| {
            if device_filter
                .as_ref()
                .is_some_and(|device_id| device_id != &desktop.device.device_id)
            {
                return None;
            }
            desktop.workspaces.retain(|workspace| {
                workspace.scopes.contains(&Scope::Read)
                    && workspace_filter
                        .as_ref()
                        .is_none_or(|workspace_id| workspace_id == &workspace.id)
            });
            (!desktop.workspaces.is_empty()).then_some(desktop)
        })
        .collect::<Vec<_>>();
    if device_filter.is_some() && selected.is_empty() {
        return error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            "no active read access for this desktop",
            false,
        );
    }
    selected.sort_by(|left, right| left.device.device_id.cmp(&right.device.device_id));
    let results = futures_util::stream::iter(selected.into_iter().map(|desktop| {
        let service = service.clone();
        let actor = actor.clone();
        async move { service.list_device_sessions(&actor, desktop).await }
    }))
    .buffered(4)
    .collect::<Vec<_>>()
    .await;
    let mut sessions = results
        .iter()
        .flat_map(|result| result.sessions.iter().cloned())
        .collect::<Vec<_>>();
    sessions.sort_by_key(|session| std::cmp::Reverse(session.updated_at));
    let status = match session_status_filter(query.status.as_deref()) {
        Ok(status) => status,
        Err(response) => return response,
    };
    let query_text = match session_query_text(query.query.as_deref()) {
        Ok(text) => text,
        Err(response) => return response,
    };
    sessions.retain(|session| {
        status.is_none_or(|expected| session.status == expected)
            && query_text
                .as_deref()
                .is_none_or(|needle| session_matches_query(session, needle))
    });
    let total = sessions.len();
    let running = sessions
        .iter()
        .filter(|session| session.status == "running")
        .count();
    // Keyset paging over the merged, sorted list. Callers that do not send a
    // limit still receive the whole aggregate (backward compatible).
    let mut next_cursor: Option<String> = None;
    if let Some(limit) = page_limit {
        if let Some((after, device_id, session_id)) = &page_cursor {
            sessions.retain(|session| {
                std::cmp::Reverse(session.updated_at) < std::cmp::Reverse(*after)
                    || (session.updated_at == *after
                        && (session.device_id.as_str(), session.session_id.as_str())
                            > (device_id.as_str(), session_id.as_str()))
            });
        }
        if sessions.len() > limit {
            sessions.truncate(limit);
            next_cursor = sessions.last().map(encode_session_cursor);
        }
    }
    let mut body = serde_json::Map::new();
    body.insert("sessions".to_owned(), json!(sessions));
    body.insert(
        "warnings".to_owned(),
        json!(
            results
                .into_iter()
                .filter_map(|result| result.warning)
                .collect::<Vec<_>>()
        ),
    );
    if let Some(cursor) = next_cursor {
        body.insert("nextCursor".to_owned(), json!(cursor));
    }
    body.insert("total".to_owned(), json!(total));
    body.insert("running".to_owned(), json!(running));
    json_response(StatusCode::OK, Value::Object(body))
}

fn session_status_filter(raw: Option<&str>) -> Result<Option<&str>, Response> {
    match raw {
        None => Ok(None),
        Some("running" | "idle") => Ok(raw),
        _ => Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "status must be running or idle",
            false,
        )),
    }
}

fn session_query_text(raw: Option<&str>) -> Result<Option<String>, Response> {
    let Some(raw) = raw else { return Ok(None) };
    let text = raw.trim().to_lowercase();
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > 256 {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "query must not exceed 256 characters",
            false,
        ));
    }
    Ok(Some(text))
}

fn session_matches_query(session: &MobileSessionView, needle: &str) -> bool {
    let needle = needle.to_lowercase();
    session.title.to_lowercase().contains(&needle)
        || session.workspace_name.to_lowercase().contains(&needle)
        || session.device_name.to_lowercase().contains(&needle)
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
    for message in &mut transcript.messages {
        sanitize_expert_display(message);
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
    service
        .attachments
        .learn_transcript(
            &device_id,
            &workspace_id,
            &session_id,
            &mut transcript.messages,
        )
        .await;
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

async fn read_session_sync(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = match SessionSyncQuery::parse(raw.as_deref()) {
        Ok(query) => query,
        Err(response) => return response,
    };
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
    let after_seq = match sync_after_seq(query.after_seq.as_ref()) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let limit = match sync_limit(query.limit.as_ref()) {
        Ok(value) => value,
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
                "could not recheck session sync read",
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
    let params = match serde_json::to_vec(&SessionSyncParams {
        session_id: session_id.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
        after_seq,
        limit,
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode session.sync",
                false,
            );
        }
    };
    let result = match service
        .execute(&actor, CommandMethod::SessionSync, &device_id, params)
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
    let mut sync: ConnectorSessionSync = match serde_json::from_slice(&result) {
        Ok(sync) => sync,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid session sync",
                false,
            );
        }
    };
    if !matches!(sync.mode.as_str(), "snapshot" | "delta")
        || sync.projection_version == 0
        || sync.through_seq > 9_007_199_254_740_991
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop returned an invalid session sync cursor",
            false,
        );
    }
    if sync.expert_rejected.as_ref().is_some_and(|rejection| {
        rejection.at < 0
            || !matches!(
                rejection.reason.as_str(),
                "legacy" | "malformed" | "ambiguous" | "not-injected"
            )
    }) {
        sync.expert_rejected = None;
    }
    for message in &mut sync.messages {
        sanitize_expert_display(message);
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
    service
        .attachments
        .learn_transcript(&device_id, &workspace_id, &session_id, &mut sync.messages)
        .await;
    json_response(
        StatusCode::OK,
        MobileSessionSyncResponse::new(
            session_id.as_str().to_owned(),
            device_id.as_str().to_owned(),
            workspace_id.as_str().to_owned(),
            sync,
        ),
    )
}

async fn read_message_content(
    State((service, auth)): State<(MobileSessionService, MobileAuthService)>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = match SessionMessageContentQuery::parse(raw.as_deref()) {
        Ok(query) => query,
        Err(response) => return response,
    };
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
                "could not recheck message content read",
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
    let params = match serde_json::to_vec(&SessionMessageFetchParams {
        session_id: session_id.as_str().to_owned(),
        workspace_id: workspace_id.as_str().to_owned(),
        seq: query.seq,
        offset_bytes: query.offset_bytes,
        limit_bytes: query.limit_bytes,
    }) {
        Ok(params) => params,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode session.message.fetch",
                false,
            );
        }
    };
    let result = match service
        .execute(
            &actor,
            CommandMethod::SessionMessageFetch,
            &device_id,
            params,
        )
        .await
    {
        Ok(result) => result,
        Err(error) => return command_error_response(normalize_message_content_error(error)),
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
    let slice: MobileMessageContent = match serde_json::from_slice(&result) {
        Ok(slice) => slice,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "desktop returned an invalid message content response",
                false,
            );
        }
    };
    if !valid_message_content_slice(
        &slice,
        session_id.as_str(),
        query.seq,
        query.offset_bytes,
        query.limit_bytes,
    ) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "desktop returned an inconsistent message content slice",
            false,
        );
    }
    json_response(StatusCode::OK, slice)
}

fn valid_message_content_slice(
    slice: &MobileMessageContent,
    session_id: &str,
    seq: u64,
    offset_bytes: u64,
    limit_bytes: u32,
) -> bool {
    if slice.session_id != session_id
        || slice.seq != seq
        || slice.offset_bytes != offset_bytes
        || slice.next_offset_bytes < slice.offset_bytes
        || slice.full_bytes > MAX_MESSAGE_CONTENT_FULL_BYTES
        || slice.full_bytes < slice.next_offset_bytes
    {
        return false;
    }
    let span = slice.next_offset_bytes - slice.offset_bytes;
    if span != slice.text.len() as u64 || span > u64::from(limit_bytes) {
        return false;
    }
    // done must match reaching the end exactly, and non-final slices must make progress.
    if slice.done != (slice.next_offset_bytes == slice.full_bytes) {
        return false;
    }
    slice.done || span > 0
}

fn normalize_message_content_error(mut error: StoredCommandError) -> StoredCommandError {
    match error.code.as_str() {
        "method_not_found" => {
            error.code = "method_not_supported".to_owned();
            error.message = "Connector does not support message content fetch".to_owned();
            error.retryable = false;
            error.details = None;
        }
        "permission_denied" | "workspace_forbidden" | "workspace_mismatch" => {
            error.code = "forbidden".to_owned();
            error.message = "workspace read access is not authorized".to_owned();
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
    error
}

#[cfg(test)]
mod message_content_tests {
    use super::{
        MobileMessageContent, normalize_message_content_error, valid_message_content_slice,
    };
    use dsh_connect_app::StoredCommandError;
    use dsh_connect_protocol::MobileMessage;
    use serde_json::json;

    fn slice(offset: u64, text: &str, full: u64, done: bool) -> MobileMessageContent {
        MobileMessageContent {
            session_id: "s-1".to_owned(),
            seq: 42,
            offset_bytes: offset,
            next_offset_bytes: offset + text.len() as u64,
            full_bytes: full,
            done,
            text: text.to_owned(),
        }
    }

    #[test]
    fn message_content_query_rejects_unknown_or_invalid_params() {
        use super::SessionMessageContentQuery;

        let valid = SessionMessageContentQuery::parse(Some(
            "deviceId=d1&workspaceId=w1&seq=0&limitBytes=1024",
        ))
        .expect("valid query");
        assert_eq!(valid.seq, 0);
        assert_eq!(valid.offset_bytes, 0);
        assert_eq!(valid.limit_bytes, 1024);

        for raw in [
            "deviceId=d1&workspaceId=w1&seq=1&foo=bar",
            "deviceId=d1&workspaceId=w1",
            "deviceId=d1&workspaceId=w1&seq=-1",
            "deviceId=d1&workspaceId=w1&seq=1.5",
            "deviceId=d1&workspaceId=w1&seq=9007199254740992",
            "deviceId=d1&workspaceId=w1&seq=1&limitBytes=100",
            "deviceId=d1&workspaceId=w1&seq=1&limitBytes=49153",
            "deviceId=d1&workspaceId=w1&seq=1&offsetBytes=-1",
        ] {
            assert_eq!(
                SessionMessageContentQuery::parse(Some(raw))
                    .expect_err(raw)
                    .status(),
                400,
                "{raw}"
            );
        }
    }

    #[test]
    fn message_content_slice_enforces_contiguous_utf8_byte_spans() {
        let middle = slice(0, "中文", 12, false);
        assert!(valid_message_content_slice(&middle, "s-1", 42, 0, 32768));
        let end = slice(6, "xyz", 9, true);
        assert!(valid_message_content_slice(&end, "s-1", 42, 6, 32768));

        assert!(!valid_message_content_slice(&middle, "s-2", 42, 0, 32768));
        assert!(!valid_message_content_slice(&middle, "s-1", 41, 0, 32768));
        assert!(!valid_message_content_slice(&middle, "s-1", 42, 1, 32768));
        assert!(!valid_message_content_slice(&middle, "s-1", 42, 0, 3)); // span 6 > limitBytes 3
        // Non-progress slice would spin clients forever.
        assert!(!valid_message_content_slice(
            &slice(0, "", 12, false),
            "s-1",
            42,
            0,
            32768
        ));
        // done mismatch
        assert!(!valid_message_content_slice(
            &slice(0, "ab", 2, false),
            "s-1",
            42,
            0,
            32768
        ));
        assert!(!valid_message_content_slice(
            &slice(0, "ab", 10, true),
            "s-1",
            42,
            0,
            32768
        ));
        // Byte length mismatch vs character count
        let mut bad = slice(0, "中", 10, false);
        bad.next_offset_bytes = 1;
        assert!(!valid_message_content_slice(&bad, "s-1", 42, 0, 32768));
        // Over 8 MiB full cap
        assert!(!valid_message_content_slice(
            &slice(0, "ab", 9_000_000, false),
            "s-1",
            42,
            0,
            32768
        ));
    }

    #[test]
    fn message_content_error_normalization_maps_legacy_and_scope_codes() {
        let err = |code: &str| StoredCommandError {
            code: code.to_owned(),
            message: "detail".to_owned(),
            retryable: true,
            details: None,
        };
        assert_eq!(
            super::command_error_response(normalize_message_content_error(err("method_not_found")))
                .status(),
            502
        );
        for code in [
            "permission_denied",
            "workspace_forbidden",
            "workspace_mismatch",
        ] {
            assert_eq!(
                super::command_error_response(normalize_message_content_error(err(code))).status(),
                403
            );
        }
        assert_eq!(
            super::command_error_response(normalize_message_content_error(err(
                "session-not-found"
            )))
            .status(),
            404
        );
    }

    #[test]
    fn mobile_message_optional_p1_fields_round_trip_and_default_omitted() {
        let legacy = serde_json::from_value::<MobileMessage>(json!({
            "id": "m1", "seq": 3, "role": "assistant", "text": "hi",
            "occurredAt": "2026-01-01T00:00:00Z"
        }))
        .expect("legacy message deserializes");
        assert_eq!(legacy.step, None);
        assert!(!legacy.partial_text);
        let value = serde_json::to_value(&legacy).expect("serialize");
        assert!(value.get("partialText").is_none());
        assert!(value.get("step").is_none());

        let rich = serde_json::from_value::<MobileMessage>(json!({
            "id": "m2", "seq": 4, "role": "assistant", "text": "preview", "turn": 2, "step": 3,
            "partialText": true, "fullTextBytes": 123456, "occurredAt": "2026-01-01T00:00:01Z"
        }))
        .expect("rich message deserializes");
        assert_eq!(rich.step, Some(3));
        assert!(rich.partial_text);
        assert_eq!(rich.full_text_bytes, 123456);
        let out = serde_json::to_value(&rich).expect("serialize");
        assert_eq!(out["partialText"], json!(true));
        assert_eq!(out["fullTextBytes"], json!(123456));
        assert_eq!(out["step"], json!(3));
    }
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
    client_ip: Option<ClientIp>,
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
    let actor_label = command_actor_label(&actor);
    let audit_request_id = request_id.as_str().to_owned();
    let audit_device_id = device_id.as_str().to_owned();
    let audit_session_id = session_id.as_str().to_owned();
    let outcome: Result<MobileModelSelectResponse, StoredCommandError> = match service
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
        Ok(outcome) => match outcome.as_ref() {
            Ok(raw) => match serde_json::from_slice::<MobileModelSelectResponse>(raw) {
                Ok(selected)
                    if selected.session_id == session_id.as_str()
                        && selected.request_id == request_id.as_str()
                        && valid_model_selection(&selected.selected)
                        && selected.selected.provider == expected.provider
                        && selected.selected.model == expected.model
                        && selected.selected.reasoning_effort == expected.reasoning_effort =>
                {
                    Ok(selected)
                }
                _ => Err(StoredCommandError {
                    code: "internal_error".to_owned(),
                    message: "desktop returned an invalid model selection result".to_owned(),
                    retryable: false,
                    details: None,
                }),
            },
            Err(error) => Err(error.clone()),
        },
        Err(PromptError::Command(CommandServiceError::Overloaded)) => Err(StoredCommandError {
            code: "rate_limited".to_owned(),
            message: "too many commands are in flight".to_owned(),
            retryable: true,
            details: None,
        }),
        Err(_) => Err(StoredCommandError {
            code: "internal_error".to_owned(),
            message: "model selection failed".to_owned(),
            retryable: true,
            details: None,
        }),
    };
    if let Some(admin) = &service.audit {
        let mut entry = AuditEntry::new(
            "mobile.session.model.select",
            &actor_label,
            if outcome.is_ok() { "success" } else { "error" },
        )
        .request_id(audit_request_id)
        .device_id(audit_device_id)
        .session_id(audit_session_id)
        .source_ip(client_ip.map(|ip| ip.to_string()).unwrap_or_default());
        if let Err(error) = &outcome {
            entry = entry.error_code(&error.code);
        }
        admin.record_audit(entry).await;
    }
    match outcome {
        Ok(selected) => json_response(StatusCode::OK, selected),
        Err(error) => command_error_response(error),
    }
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
        Err(error) => {
            return command_error_response(normalize_expert_connector_error(error));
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

fn normalize_expert_connector_error(mut error: StoredCommandError) -> StoredCommandError {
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
    error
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

fn sanitize_expert_display(message: &mut dsh_connect_protocol::MobileMessage) {
    let valid = message
        .expert
        .as_ref()
        .is_some_and(|expert| valid_expert_display(message, expert));
    if !valid {
        message.expert = None;
    }
}

fn valid_expert_display(
    message: &dsh_connect_protocol::MobileMessage,
    expert: &dsh_connect_protocol::MobileExpertDisplay,
) -> bool {
    let Some((name, revision)) = expert
        .command
        .strip_prefix("/dshc-expert-")
        .and_then(|value| value.rsplit_once('-'))
    else {
        return false;
    };
    if revision.len() != 12
        || !revision
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        || !valid_expert_name(name)
        || message.role != "user"
        || !message.text.starts_with(&expert.command)
        || message
            .text
            .as_bytes()
            .get(expert.command.len())
            .is_some_and(|next| !matches!(next, b' ' | b'\t' | b'\r' | b'\n'))
    {
        return false;
    }
    if expert.status == "unavailable" {
        return expert.display_name.is_empty();
    }
    if !matches!(expert.status.as_str(), "ready" | "updated") {
        return false;
    }
    !expert.display_name.is_empty()
        && expert.display_name.trim() == expert.display_name
        && expert.display_name.chars().count() <= 128
        && !expert.display_name.chars().any(char::is_control)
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

#[cfg(test)]
mod session_expert_tests {
    use dsh_connect_protocol::MobileMessage;
    use serde_json::{Value, json};

    use super::sanitize_expert_display;

    fn cleaned_message(role: &str, text: &str, expert: Value) -> MobileMessage {
        let mut message: MobileMessage = serde_json::from_value(json!({
            "role": role,
            "text": text,
            "expert": expert,
        }))
        .expect("message JSON");
        sanitize_expert_display(&mut message);
        message
    }

    #[test]
    fn expert_display_is_optional_bounded_and_display_safe() {
        let command = "/dshc-expert-quality-mentor-aaaaaaaaaaaa";
        let valid = cleaned_message(
            "user",
            &format!("{command} hello"),
            json!({
                "command": command,
                "displayName": "质量导师",
                "status": "ready",
                "roleText": "never relayed"
            }),
        );
        let expert = valid.expert.as_ref().expect("valid display");
        assert_eq!(expert.command, command);
        assert_eq!(expert.display_name, "质量导师");
        assert_eq!(expert.status, "ready");
        assert_eq!(
            serde_json::to_value(&valid).expect("message JSON")["expert"],
            json!({"command": command, "displayName": "质量导师", "status": "ready"})
        );
        let unavailable = cleaned_message(
            "user",
            command,
            json!({"command": command, "displayName": null, "status": "unavailable"}),
        );
        assert!(unavailable.expert.is_some());
        assert!(
            serde_json::to_value(unavailable).expect("unavailable JSON")["expert"]
                .get("displayName")
                .is_none()
        );

        let long_name = "界".repeat(129);
        for (role, text, expert) in [
            (
                "assistant",
                format!("{command} hello"),
                json!({"command": command, "displayName": "质量导师", "status": "ready"}),
            ),
            (
                "user",
                "ordinary".to_owned(),
                json!({"command": command, "displayName": "质量导师", "status": "ready"}),
            ),
            (
                "user",
                format!("{command}x"),
                json!({"command": command, "displayName": "质量导师", "status": "ready"}),
            ),
            (
                "user",
                format!("{command} hello"),
                json!({"command": command, "displayName": " trimmed ", "status": "ready"}),
            ),
            (
                "user",
                format!("{command} hello"),
                json!({"command": command, "displayName": long_name, "status": "ready"}),
            ),
            (
                "user",
                format!("{command} hello"),
                json!({"command": command, "displayName": "bad\u{0000}name", "status": "ready"}),
            ),
            (
                "user",
                format!("{command} hello"),
                json!({"command": command, "displayName": "质量导师", "status": "invented"}),
            ),
            (
                "user",
                format!("{command} hello"),
                json!({"command": "/dshc-expert-Quality-aaaaaaaaaaaa", "displayName": "质量导师", "status": "ready"}),
            ),
            (
                "user",
                command.to_owned(),
                json!({"command": command, "displayName": "should be empty", "status": "unavailable"}),
            ),
        ] {
            assert!(
                cleaned_message(role, &text, expert).expert.is_none(),
                "{text}"
            );
        }
        assert!(
            serde_json::from_value::<MobileMessage>(json!({
                "role": "user", "text": "plain", "expert": true
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileMessage>(json!({
                "role": "user", "text": "plain", "expert": []
            }))
            .is_err()
        );
    }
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
#[cfg(test)]
#[cfg(test)]
mod session_list_paging_tests {
    use time::OffsetDateTime;

    use super::{
        MobileSessionView, decode_session_cursor, encode_session_cursor, session_list_limit,
    };

    fn view(updated_at: OffsetDateTime, device_id: &str, session_id: &str) -> MobileSessionView {
        MobileSessionView {
            session_id: session_id.to_owned(),
            title: "t".to_owned(),
            workspace_id: "ws-1".to_owned(),
            workspace_name: "w".to_owned(),
            device_id: device_id.to_owned(),
            device_name: "d".to_owned(),
            status: "idle".to_owned(),
            scopes: vec!["read"],
            updated_at,
        }
    }

    #[test]
    fn cursor_round_trips_the_exact_keyset_position() {
        let updated_at = OffsetDateTime::from_unix_timestamp_nanos(1_700_000_000_123_000_000)
            .expect("timestamp");
        let session = view(updated_at, "dev-1", "ses-1");
        let cursor = encode_session_cursor(&session);
        let (decoded_at, device_id, session_id) = decode_session_cursor(&cursor).expect("decodes");
        assert_eq!(device_id, "dev-1");
        assert_eq!(session_id, "ses-1");
        // Millisecond precision is preserved exactly.
        assert_eq!(decoded_at.unix_timestamp_nanos(), 1_700_000_000_123_000_000);
    }

    #[test]
    fn cursor_rejects_garbage_instead_of_panicking() {
        assert!(decode_session_cursor("").is_none());
        assert!(decode_session_cursor("not-base64!!").is_none());
        assert!(decode_session_cursor("eyJub3QiOjF9").is_none());
    }

    #[test]
    fn limit_is_optional_positive_and_capped() {
        assert_eq!(session_list_limit(None).ok().flatten(), None);
        assert_eq!(
            session_list_limit(Some(&"50".to_owned())).ok().flatten(),
            Some(50)
        );
        // Values above the maximum are clamped rather than rejected.
        assert_eq!(
            session_list_limit(Some(&"9999".to_owned())).ok().flatten(),
            Some(200)
        );
        assert!(session_list_limit(Some(&"0".to_owned())).is_err());
        assert!(session_list_limit(Some(&"-5".to_owned())).is_err());
        assert!(session_list_limit(Some(&"abc".to_owned())).is_err());
    }
}
