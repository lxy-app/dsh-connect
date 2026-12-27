use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use axum::{Router, extract::State, http::HeaderMap, response::Response, routing::get};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_app::{
    AdminDevice, AdminService, CommandEnvelope, CommandTransportProvider, DeviceStore,
};
use dsh_connect_domain::{CommandMethod, RequestId, Role, SessionId, WorkspaceId};
use dsh_connect_protocol::{AdminAccessWarning, AdminSessionMetadata, SessionListParams};
use futures_util::StreamExt;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::admin::{authenticate_read, bearer_token, error_response, json_response};

const ADMIN_SESSION_CONCURRENCY: usize = 4;
const LIST_FRAME_BUDGET: u32 = 56 * 1024;
const LIST_PAGES_MAX: usize = 128;
const LIST_ROWS_MAX: usize = 20_000;
const LIST_BYTES_MAX: usize = 8 * 1024 * 1024;
const LIST_REQUEST_BUDGET: Duration = Duration::from_secs(21);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub(crate) struct AdminSessionState {
    pub(crate) admin: AdminService,
    pub(crate) devices: Arc<dyn DeviceStore>,
    pub(crate) transports: Arc<dyn CommandTransportProvider>,
    pub(crate) bootstrap_token: SecretString,
}

/// Lists display-safe session metadata by querying each eligible Connector.
pub fn admin_session_router(
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    transports: Arc<dyn CommandTransportProvider>,
    bootstrap_token: SecretString,
) -> Router {
    Router::new()
        .route("/v1/admin/sessions", get(list_admin_sessions))
        .with_state(AdminSessionState {
            admin,
            devices,
            transports,
            bootstrap_token,
        })
}

async fn list_admin_sessions(
    State(state): State<AdminSessionState>,
    headers: HeaderMap,
) -> Response {
    let access =
        match authenticate_admin_access(&state.admin, &headers, &state.bootstrap_token).await {
            Ok(access) => access,
            Err(response) => return response,
        };
    let devices = match state.devices.list().await {
        Ok(devices) => devices,
        Err(_) => {
            return error_response(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load devices",
                true,
            );
        }
    };
    let (sessions, warnings) = aggregate_admin_sessions(&state, access, devices).await;
    json_response(json!({
        "sessions": sessions.into_iter().map(AdminSession::into_metadata).collect::<Vec<_>>(),
        "warnings": warnings.into_iter().map(DeviceWarning::into_warning).collect::<Vec<_>>(),
    }))
}

pub(crate) async fn authenticate_admin_access(
    admin: &AdminService,
    headers: &HeaderMap,
    bootstrap_token: &SecretString,
) -> Result<AdminAccess, Response> {
    let Some(token) = bearer_token(headers).map(str::to_owned) else {
        return Err(error_response(
            axum::http::StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bearer token required",
            false,
        ));
    };
    if !bootstrap_token.expose_secret().is_empty() && token == bootstrap_token.expose_secret() {
        Ok(AdminAccess::Bootstrap)
    } else {
        authenticate_read(admin, headers).await?;
        Ok(AdminAccess::Session(token))
    }
}

pub(crate) async fn aggregate_admin_sessions(
    state: &AdminSessionState,
    access: AdminAccess,
    devices: Vec<AdminDevice>,
) -> (Vec<AdminSession>, Vec<DeviceWarning>) {
    let eligible = devices
        .into_iter()
        .filter(|device| {
            device.status != "revoked" && device.status != "waiting_desktop_authorization"
        })
        .collect::<Vec<_>>();
    let results = futures_util::stream::iter(eligible.into_iter().map(|device| {
        let state = state.clone();
        let access = access.clone();
        async move {
            match tokio::time::timeout(
                LIST_REQUEST_BUDGET,
                list_device_sessions(state.clone(), access, device.clone()),
            )
            .await
            {
                Ok(result) => result,
                Err(_) => DeviceSessions::warning(
                    &device,
                    "command_timeout",
                    "could not list desktop sessions",
                ),
            }
        }
    }))
    .buffered(ADMIN_SESSION_CONCURRENCY)
    .collect::<Vec<_>>()
    .await;

    let mut sessions = results
        .iter()
        .flat_map(|result| result.sessions.iter())
        .cloned()
        .collect::<Vec<_>>();
    sessions.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.device_id.cmp(&right.device_id))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    let warnings = results
        .into_iter()
        .filter_map(|result| result.warning)
        .collect::<Vec<_>>();
    (sessions, warnings)
}

#[derive(Default)]
struct DeviceSessions {
    sessions: Vec<AdminSession>,
    warning: Option<DeviceWarning>,
}

impl DeviceSessions {
    fn warning(device: &AdminDevice, code: &str, message: &str) -> Self {
        Self {
            sessions: Vec::new(),
            warning: Some(DeviceWarning {
                device_id: device.device_id.as_str().to_owned(),
                device_name: device.device_name.clone(),
                code: code.to_owned(),
                message: message.to_owned(),
            }),
        }
    }
}

pub(crate) struct DeviceWarning {
    pub(crate) device_id: String,
    pub(crate) device_name: String,
    pub(crate) code: String,
    pub(crate) message: String,
}

impl DeviceWarning {
    pub(crate) fn into_warning(self) -> AdminAccessWarning {
        AdminAccessWarning {
            device_id: self.device_id,
            device_name: self.device_name,
            code: self.code,
            message: self.message,
        }
    }
}

#[derive(Clone)]
pub(crate) enum AdminAccess {
    Bootstrap,
    Session(String),
}

#[derive(Clone)]
pub(crate) struct AdminSession {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) device_id: String,
    pub(crate) device_name: String,
    pub(crate) workspace_id: String,
    pub(crate) workspace_name: String,
    pub(crate) status: String,
    pub(crate) updated_at: OffsetDateTime,
}

impl AdminSession {
    pub(crate) fn into_metadata(self) -> AdminSessionMetadata {
        AdminSessionMetadata {
            session_id: self.session_id,
            title: self.title,
            device_id: self.device_id,
            device_name: self.device_name,
            workspace_id: self.workspace_id,
            workspace_name: self.workspace_name,
            status: self.status,
            updated_at: self.updated_at.format(&Rfc3339).expect("valid timestamp"),
        }
    }
}

#[derive(Deserialize)]
struct ConnectorSessionList {
    sessions: Vec<ConnectorSession>,
    #[serde(default, rename = "nextCursor")]
    next_cursor: String,
}

#[derive(Deserialize)]
struct ConnectorSession {
    #[serde(default, rename = "sessionId")]
    session_id: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default, rename = "workspaceId")]
    workspace_id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default, rename = "updatedAt")]
    updated_at: Option<String>,
}

struct ListFailure {
    code: String,
}

impl ListFailure {
    fn internal() -> Self {
        Self {
            code: "internal_error".to_owned(),
        }
    }
    fn new(code: &str) -> Self {
        Self {
            code: code.to_owned(),
        }
    }
}

async fn list_device_sessions(
    state: AdminSessionState,
    access: AdminAccess,
    device: AdminDevice,
) -> DeviceSessions {
    match collect_device_sessions(&state, &access, &device).await {
        Ok(summaries) => DeviceSessions {
            sessions: project_sessions(&device, summaries),
            warning: None,
        },
        Err(error) => {
            let message = if error.code == "device_offline" {
                "desktop Connector is offline"
            } else {
                "could not list desktop sessions"
            };
            DeviceSessions::warning(&device, &error.code, message)
        }
    }
}

async fn collect_device_sessions(
    state: &AdminSessionState,
    access: &AdminAccess,
    device: &AdminDevice,
) -> Result<Vec<ConnectorSession>, ListFailure> {
    let mut workspace_ids = device
        .workspaces
        .iter()
        .map(|workspace| workspace.id.as_str().to_owned())
        .collect::<Vec<_>>();
    workspace_ids.sort();
    let mut all = Vec::new();
    let mut seen_cursors = HashSet::new();
    let mut seen_sessions = HashSet::new();
    let mut cursor = None;
    let mut total_bytes = 0_usize;

    for _ in 0..LIST_PAGES_MAX {
        authorize(state, access, device).await?;
        let params = serde_json::to_vec(&SessionListParams {
            workspace_ids: workspace_ids.clone(),
            page_bytes: LIST_FRAME_BUDGET,
            page_cursor: cursor.clone(),
        })
        .map_err(|_| ListFailure::internal())?;
        let request_id = random_request_id().ok_or_else(ListFailure::internal)?;
        let transport = state
            .transports
            .transport_for(&device.device_id)
            .ok_or_else(|| ListFailure::new("device_offline"))?;
        let raw = transport
            .execute(CommandEnvelope {
                wire_request_id: request_id.as_str().to_owned(),
                method: CommandMethod::SessionList,
                device_id: device.device_id.clone(),
                params,
                timeout: COMMAND_TIMEOUT,
                submission_fence: None,
            })
            .await
            .map_err(|failure| ListFailure::new(&failure.error.code))?;
        total_bytes = total_bytes.saturating_add(raw.len());
        if total_bytes > LIST_BYTES_MAX {
            return Err(ListFailure::new("payload_too_large"));
        }
        let fields: Value = serde_json::from_slice(&raw).map_err(|_| ListFailure::internal())?;
        let fields = fields.as_object().ok_or_else(ListFailure::internal)?;
        let raw_sessions = fields
            .get("sessions")
            .and_then(Value::as_array)
            .ok_or_else(ListFailure::internal)?;
        if raw_sessions.iter().any(|session| !session.is_object()) {
            return Err(ListFailure::internal());
        }
        let listed: ConnectorSessionList =
            serde_json::from_slice(&raw).map_err(|_| ListFailure::internal())?;
        if all.len().saturating_add(listed.sessions.len()) > LIST_ROWS_MAX {
            return Err(ListFailure::new("payload_too_large"));
        }
        for session in &listed.sessions {
            let updated_at = session.updated_at.as_deref().unwrap_or_default();
            if !updated_at.is_empty() && OffsetDateTime::parse(updated_at, &Rfc3339).is_err() {
                return Err(ListFailure::internal());
            }
            let session_id = if session.session_id.as_deref().unwrap_or_default().is_empty() {
                session.id.as_deref().unwrap_or_default()
            } else {
                session.session_id.as_deref().unwrap_or_default()
            };
            let workspace_id = session.workspace_id.as_deref().unwrap_or_default();
            if session_id.is_empty() || workspace_id.is_empty() {
                continue;
            }
            if !seen_sessions.insert(format!("{workspace_id}\0{session_id}")) {
                return Err(ListFailure::internal());
            }
        }
        if listed.next_cursor.is_empty() {
            if fields.contains_key("nextCursor") {
                return Err(ListFailure::internal());
            }
            authorize(state, access, device).await?;
            all.extend(listed.sessions);
            return Ok(all);
        }
        if listed.sessions.is_empty()
            || listed.next_cursor.len() != 32
            || !listed
                .next_cursor
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
            || !seen_cursors.insert(listed.next_cursor.clone())
        {
            return Err(ListFailure::internal());
        }
        all.extend(listed.sessions);
        cursor = Some(listed.next_cursor);
    }
    Err(ListFailure::new("payload_too_large"))
}

async fn authorize(
    state: &AdminSessionState,
    access: &AdminAccess,
    original: &AdminDevice,
) -> Result<(), ListFailure> {
    if let AdminAccess::Session(token) = access {
        let user = state
            .admin
            .authenticate(token)
            .await
            .map_err(|_| ListFailure::new("forbidden"))?;
        if !matches!(user.role, Role::Owner | Role::Admin | Role::Auditor) {
            return Err(ListFailure::new("forbidden"));
        }
    }
    let devices = state
        .devices
        .list()
        .await
        .map_err(|_| ListFailure::new("forbidden"))?;
    let Some(current) = devices
        .iter()
        .find(|current| current.device_id == original.device_id)
    else {
        return Err(ListFailure::new("forbidden"));
    };
    let current_workspaces = current
        .workspaces
        .iter()
        .map(|workspace| workspace.id.as_str())
        .collect::<HashSet<_>>();
    if current.status == "revoked"
        || current.status == "waiting_desktop_authorization"
        || !current.scopes.iter().any(|scope| scope == "read")
        || current.scopes != original.scopes
        || !original
            .workspaces
            .iter()
            .all(|workspace| current_workspaces.contains(workspace.id.as_str()))
    {
        return Err(ListFailure::new("forbidden"));
    }
    Ok(())
}

fn project_sessions(device: &AdminDevice, summaries: Vec<ConnectorSession>) -> Vec<AdminSession> {
    let workspaces = device
        .workspaces
        .iter()
        .map(|workspace| {
            let name = if workspace.name.is_empty() {
                workspace.id.as_str()
            } else {
                workspace.name.as_str()
            };
            (workspace.id.as_str(), name)
        })
        .collect::<HashMap<_, _>>();
    summaries
        .into_iter()
        .filter_map(|summary| {
            let session_id = if summary.session_id.as_deref().unwrap_or_default().is_empty() {
                summary.id.unwrap_or_default()
            } else {
                summary.session_id.unwrap_or_default()
            };
            let workspace_id = summary.workspace_id.unwrap_or_default();
            let workspace_name = workspaces.get(workspace_id.as_str())?;
            let status = summary.status.unwrap_or_default();
            if SessionId::new(session_id.clone()).is_err()
                || WorkspaceId::new(workspace_id.clone()).is_err()
                || !matches!(status.as_str(), "running" | "idle")
            {
                return None;
            }
            let updated_raw = summary.updated_at.unwrap_or_default();
            if updated_raw.is_empty() {
                return None;
            }
            let updated_at = OffsetDateTime::parse(&updated_raw, &Rfc3339).ok()?;
            if updated_at
                == OffsetDateTime::parse("0001-01-01T00:00:00Z", &Rfc3339).expect("zero timestamp")
            {
                return None;
            }
            let title = summary.title.unwrap_or_default();
            let title = if title.is_empty() {
                session_id.clone()
            } else {
                title
            };
            Some(AdminSession {
                session_id,
                title,
                device_id: device.device_id.as_str().to_owned(),
                device_name: device.device_name.clone(),
                workspace_id,
                workspace_name: (*workspace_name).to_owned(),
                status,
                updated_at,
            })
        })
        .collect()
}

fn random_request_id() -> Option<RequestId> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    RequestId::new(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes))).ok()
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, VecDeque},
        sync::{Arc, Mutex, MutexGuard, PoisonError},
    };

    use async_trait::async_trait;
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use dsh_connect_app::{
        AdminDevice, AdminError, AdminService, AdminStore, AdminUser, ApprovalPolicy, AuditEntry,
        AuditOverview, AuditPage, AuditQuery, CommandEnvelope, CommandFailure, CommandTransport,
        CommandTransportProvider, CreateUserInput, DeviceIdentity, DeviceStore, DeviceStoreError,
        StoredCommandError, Submission, UpdateUserInput, UserUpdateOutcome, Workspace,
    };
    use dsh_connect_domain::{DeviceId, Role, UserId, WorkspaceId};
    use http_body_util::BodyExt;
    use secrecy::SecretString;
    use serde_json::{Value, json};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    use super::admin_session_router;

    #[tokio::test]
    async fn aggregates_pages_sorts_sessions_and_redacts_connector_payloads() {
        let first = device("dev-a", "Alpha Desktop");
        let second = device("dev-c", "Beta Desktop");
        let offline = device("dev-b", "Offline Desktop");
        let first_transport = Arc::new(StubTransport::new(vec![
            Ok(json!({
                "sessions": [{
                    "id": "sess-old",
                    "title": "",
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-01T00:00:00Z",
                    "path": "/private/session/path",
                    "messages": [{"text": "private transcript"}],
                }],
                "nextCursor": "0123456789abcdef0123456789abcdef",
            })),
            Ok(json!({
                "sessions": [
                    {
                        "sessionId": "sess-new",
                        "title": "Newest session",
                        "workspaceId": "ws-1",
                        "status": "idle",
                        "updatedAt": "2026-01-03T00:00:00Z",
                        "content": "private prompt body",
                    },
                    {
                        "sessionId": "sess-unknown-workspace",
                        "workspaceId": "ws-unknown",
                        "status": "idle",
                        "updatedAt": "2026-01-04T00:00:00Z",
                    },
                    {
                        "sessionId": "sess-archived",
                        "workspaceId": "ws-1",
                        "status": "archived",
                        "updatedAt": "2026-01-04T00:00:00Z",
                    },
                ],
            })),
        ]));
        let second_transport = Arc::new(StubTransport::new(vec![Ok(json!({
            "sessions": [{
                "sessionId": "sess-middle",
                "title": "Middle session",
                "workspaceId": "ws-1",
                "status": "idle",
                "updatedAt": "2026-01-02T00:00:00Z",
            }],
        }))]));
        let transports = TestTransports::default()
            .with("dev-a", first_transport.clone())
            .with("dev-c", second_transport);
        let router = test_router(Role::Owner, vec![first, second, offline], transports);

        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let sessions = body["sessions"].as_array().expect("sessions");
        assert_eq!(sessions.len(), 3, "{body}");
        assert_eq!(sessions[0]["sessionId"], "sess-new");
        assert_eq!(sessions[1]["sessionId"], "sess-middle");
        assert_eq!(sessions[2]["sessionId"], "sess-old");
        assert_eq!(sessions[2]["title"], "sess-old");
        assert_eq!(sessions[0]["deviceName"], "Alpha Desktop");
        assert_eq!(sessions[0]["workspaceName"], "Project");
        assert!(sessions.iter().all(|session| {
            let object = session.as_object().expect("session object");
            object.len() == 8
                && !object.contains_key("path")
                && !object.contains_key("messages")
                && !object.contains_key("content")
        }));
        assert_eq!(body["warnings"].as_array().expect("warnings").len(), 1);
        assert_eq!(body["warnings"][0]["deviceId"], "dev-b");
        assert_eq!(body["warnings"][0]["code"], "device_offline");
        let raw = body.to_string();
        for secret in [
            "private transcript",
            "private prompt body",
            "/private/session/path",
        ] {
            assert!(!raw.contains(secret), "response leaked {secret}: {raw}");
        }
        let calls = lock(&first_transport.calls);
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["workspaceIds"], json!(["ws-1"]));
        assert_eq!(calls[0]["pageBytes"], 56 * 1024);
        assert!(calls[0].get("pageCursor").is_none());
        assert_eq!(calls[1]["pageCursor"], "0123456789abcdef0123456789abcdef");
    }

    #[tokio::test]
    async fn enforces_admin_roles_and_returns_an_empty_aggregation() {
        let router = test_router(Role::Owner, Vec::new(), TestTransports::default());
        let (status, body) = get(router.clone(), None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["code"], "unauthorized");

        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, json!({"sessions": [], "warnings": []}));

        let member = test_router(Role::Member, Vec::new(), TestTransports::default());
        let (status, body) = get(member, Some("adm-test")).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"]["code"], "forbidden");
    }

    #[tokio::test]
    async fn duplicate_paged_entries_discard_the_whole_device_result() {
        let transport = Arc::new(StubTransport::new(vec![
            Ok(json!({
                "sessions": [{
                    "sessionId": "sess-duplicate",
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-01T00:00:00Z",
                }],
                "nextCursor": "0123456789abcdef0123456789abcdef",
            })),
            Ok(json!({
                "sessions": [{
                    "sessionId": "sess-duplicate",
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-02T00:00:00Z",
                }],
            })),
        ]));
        let router = test_router(
            Role::Auditor,
            vec![device("dev-a", "Alpha Desktop")],
            TestTransports::default().with("dev-a", transport),
        );

        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["sessions"], json!([]));
        assert_eq!(body["warnings"][0]["code"], "internal_error");
    }

    #[tokio::test]
    async fn revoked_read_access_becomes_a_warning_without_calling_the_connector() {
        let mut revoked = device("dev-a", "Alpha Desktop");
        revoked.scopes = vec!["prompt".to_owned()];
        let transport = Arc::new(StubTransport::new(Vec::new()));
        let router = test_router(
            Role::Owner,
            vec![revoked],
            TestTransports::default().with("dev-a", transport.clone()),
        );

        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["sessions"], json!([]));
        assert_eq!(body["warnings"][0]["code"], "forbidden");
        assert!(lock(&transport.calls).is_empty());
    }

    #[tokio::test]
    async fn bootstrap_token_can_list_sessions_without_an_admin_session() {
        let router = test_router(Role::Owner, Vec::new(), TestTransports::default());
        let (status, body) = get(router, Some("bootstrap-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, json!({"sessions": [], "warnings": []}));
    }

    #[tokio::test]
    async fn invalid_timestamp_discards_all_sessions_from_that_device() {
        let transport = Arc::new(StubTransport::new(vec![Ok(json!({
            "sessions": [
                {
                    "sessionId": "sess-valid",
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-01T00:00:00Z",
                },
                {
                    "sessionId": "sess-invalid-time",
                    "workspaceId": "ws-1",
                    "status": "idle",
                    "updatedAt": "not-a-timestamp",
                },
            ],
        }))]));
        let router = test_router(
            Role::Owner,
            vec![device("dev-a", "Alpha Desktop")],
            TestTransports::default().with("dev-a", transport),
        );

        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["sessions"], json!([]));
        assert_eq!(body["warnings"][0]["code"], "internal_error");
    }

    #[tokio::test]
    async fn null_fields_follow_go_defaults_and_non_object_pages_fail_closed() {
        let transport = Arc::new(StubTransport::new(vec![Ok(json!({
            "sessions": [
                {
                    "sessionId": "sess-null-title",
                    "title": null,
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-01T00:00:00Z",
                },
                {
                    "sessionId": "sess-null-time",
                    "workspaceId": "ws-1",
                    "status": "idle",
                    "updatedAt": null,
                },
            ],
        }))]));
        let router = test_router(
            Role::Owner,
            vec![device("dev-a", "Alpha Desktop")],
            TestTransports::default().with("dev-a", transport),
        );
        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["sessions"].as_array().expect("sessions").len(), 1);
        assert_eq!(body["sessions"][0]["title"], "sess-null-title");
        assert_eq!(body["warnings"], json!([]));

        let malformed = Arc::new(StubTransport::new(vec![Ok(json!([[]]))]));
        let router = test_router(
            Role::Owner,
            vec![device("dev-a", "Alpha Desktop")],
            TestTransports::default().with("dev-a", malformed),
        );
        let (status, body) = get(router, Some("adm-test")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["sessions"], json!([]));
        assert_eq!(body["warnings"][0]["code"], "internal_error");
    }

    async fn get(router: axum::Router, token: Option<&str>) -> (StatusCode, Value) {
        let mut request = Request::builder().uri("/v1/admin/sessions");
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        let response = router
            .oneshot(request.body(Body::empty()).expect("request"))
            .await
            .expect("response");
        let status = response.status();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        let body = serde_json::from_slice(&body).expect("JSON response");
        (status, body)
    }

    fn test_router(
        role: Role,
        devices: Vec<AdminDevice>,
        transports: TestTransports,
    ) -> axum::Router {
        admin_session_router(
            AdminService::new(Arc::new(TestAdminStore { role })),
            Arc::new(TestDeviceStore { devices }),
            Arc::new(transports),
            SecretString::from("bootstrap-test".to_owned()),
        )
    }

    fn device(id: &str, name: &str) -> AdminDevice {
        AdminDevice {
            device_id: DeviceId::new(id).expect("device id"),
            device_name: name.to_owned(),
            fingerprint: String::new(),
            connector_version: "test".to_owned(),
            owner_user_id: None,
            status: "online".to_owned(),
            workspaces: vec![Workspace {
                id: WorkspaceId::new("ws-1").expect("workspace id"),
                name: "Project".to_owned(),
                path: "/tmp/private-workspace".to_owned(),
                mobile_visible: None,
            }],
            scopes: vec!["read".to_owned()],
            created_at: OffsetDateTime::UNIX_EPOCH,
            updated_at: OffsetDateTime::UNIX_EPOCH,
            last_seen_at: None,
            has_token: true,
        }
    }

    struct TestAdminStore {
        role: Role,
    }

    #[async_trait]
    impl AdminStore for TestAdminStore {
        async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError> {
            unimplemented!()
        }

        async fn user_for_login(&self, _: &str) -> Result<Option<(AdminUser, String)>, AdminError> {
            unimplemented!()
        }

        async fn create_session(
            &self,
            _: &str,
            _: &str,
            _: &UserId,
            _: OffsetDateTime,
            _: &str,
            _: &str,
        ) -> Result<(), AdminError> {
            unimplemented!()
        }

        async fn session_user(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminUser>, AdminError> {
            Ok(Some(AdminUser {
                id: UserId::new("user-admin").expect("user id"),
                email: "owner@example.test".to_owned(),
                display_name: "Owner".to_owned(),
                role: self.role,
                status: "active".to_owned(),
                last_login_at: None,
                created_at: OffsetDateTime::UNIX_EPOCH,
                updated_at: OffsetDateTime::UNIX_EPOCH,
            }))
        }

        async fn revoke_session(&self, _: &str, _: OffsetDateTime) -> Result<bool, AdminError> {
            unimplemented!()
        }

        async fn append_audit(&self, _: &AuditEntry) -> Result<(), AdminError> {
            unimplemented!()
        }

        async fn audit_page(&self, _: &AuditQuery) -> Result<AuditPage, AdminError> {
            unimplemented!()
        }

        async fn audit_overview(&self) -> Result<AuditOverview, AdminError> {
            unimplemented!()
        }

        async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
            unimplemented!()
        }

        async fn update_approval_policy(
            &self,
            _: i64,
            _: Option<bool>,
            _: Option<i32>,
        ) -> Result<ApprovalPolicy, AdminError> {
            unimplemented!()
        }

        async fn create_user(
            &self,
            _: &UserId,
            _: CreateUserInput,
        ) -> Result<AdminUser, AdminError> {
            unimplemented!()
        }

        async fn update_user(
            &self,
            _: &UserId,
            _: UpdateUserInput,
            _: bool,
        ) -> Result<UserUpdateOutcome, AdminError> {
            unimplemented!()
        }

        async fn delete_user(&self, _: &UserId) -> Result<Vec<DeviceId>, AdminError> {
            unimplemented!()
        }
    }

    struct TestDeviceStore {
        devices: Vec<AdminDevice>,
    }

    #[async_trait]
    impl DeviceStore for TestDeviceStore {
        async fn authenticate(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            unimplemented!()
        }

        async fn revalidate(
            &self,
            _: &DeviceId,
            _: &str,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            unimplemented!()
        }

        async fn mark_offline(
            &self,
            _: &DeviceId,
            _: OffsetDateTime,
        ) -> Result<(), DeviceStoreError> {
            unimplemented!()
        }

        async fn revoke(&self, _: &DeviceId, _: OffsetDateTime) -> Result<bool, DeviceStoreError> {
            unimplemented!()
        }

        async fn revoke_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: OffsetDateTime,
        ) -> Result<bool, DeviceStoreError> {
            unimplemented!()
        }

        async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
            Ok(self.devices.clone())
        }

        async fn rename(
            &self,
            _: &DeviceId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            unimplemented!()
        }

        async fn rename_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            unimplemented!()
        }

        async fn delete(&self, _: &DeviceId) -> Result<bool, DeviceStoreError> {
            unimplemented!()
        }

        async fn workspace_names(
            &self,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Option<(String, String)>, DeviceStoreError> {
            unimplemented!()
        }
    }

    #[derive(Default)]
    struct TestTransports {
        transports: HashMap<DeviceId, Arc<dyn CommandTransport>>,
    }

    impl TestTransports {
        fn with(mut self, device_id: &str, transport: Arc<StubTransport>) -> Self {
            self.transports
                .insert(DeviceId::new(device_id).expect("device id"), transport);
            self
        }
    }

    impl CommandTransportProvider for TestTransports {
        fn transport_for(&self, device_id: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
            self.transports.get(device_id).cloned()
        }
    }

    struct StubTransport {
        responses: Mutex<VecDeque<Result<Vec<u8>, StoredCommandError>>>,
        calls: Mutex<Vec<Value>>,
    }

    impl StubTransport {
        fn new(responses: Vec<Result<Value, StoredCommandError>>) -> Self {
            Self {
                responses: Mutex::new(
                    responses
                        .into_iter()
                        .map(|response| response.map(|value| value.to_string().into_bytes()))
                        .collect(),
                ),
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl CommandTransport for StubTransport {
        async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
            assert_eq!(
                command.method,
                dsh_connect_domain::CommandMethod::SessionList
            );
            lock(&self.calls).push(serde_json::from_slice(&command.params).expect("params"));
            lock(&self.responses)
                .pop_front()
                .expect("unexpected Connector call")
                .map_err(|error| CommandFailure {
                    error,
                    submission: Submission::NotSubmitted,
                })
        }
    }

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
