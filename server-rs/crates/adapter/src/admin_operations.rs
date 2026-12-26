use std::{collections::HashMap, sync::Arc};

use axum::{
    Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::get,
};
use dsh_connect_app::{
    AdminOperationsError, AdminOperationsStore, AdminService, AuditEntry, AuditQuery,
    CommandTransportProvider, DeviceStore,
};
use dsh_connect_protocol::{
    AdminAuditEntry, AdminDeviceCounts, AdminOverviewResponse, AdminPendingRequest,
    AdminPromptTrendPoint, AdminUserCounts,
};
use secrecy::SecretString;
use serde::Deserialize;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{
    admin::{error_response, json_response},
    admin_sessions::{
        AdminAccess, AdminSession, AdminSessionState, DeviceWarning, aggregate_admin_sessions,
        authenticate_admin_access,
    },
    interactions::InteractionService,
};

#[derive(Clone)]
pub struct AdminOperationsParts {
    pub admin: AdminService,
    pub devices: Arc<dyn DeviceStore>,
    pub transports: Arc<dyn CommandTransportProvider>,
    pub interactions: InteractionService,
    pub operations: Arc<dyn AdminOperationsStore>,
    pub bootstrap_token: SecretString,
}

struct Inner {
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    transports: Arc<dyn CommandTransportProvider>,
    interactions: InteractionService,
    operations: Arc<dyn AdminOperationsStore>,
    bootstrap_token: SecretString,
}

#[derive(Clone)]
pub struct AdminOperationsService {
    inner: Arc<Inner>,
}

impl AdminOperationsService {
    pub fn new(parts: AdminOperationsParts) -> Self {
        Self {
            inner: Arc::new(Inner {
                admin: parts.admin,
                devices: parts.devices,
                transports: parts.transports,
                interactions: parts.interactions,
                operations: parts.operations,
                bootstrap_token: parts.bootstrap_token,
            }),
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/v1/admin/overview", get(get_overview))
            .with_state(self.clone())
    }

    pub async fn overview(
        &self,
        headers: &HeaderMap,
        timezone: Option<&str>,
    ) -> Result<AdminOverviewResponse, Response> {
        let access =
            authenticate_admin_access(&self.inner.admin, headers, &self.inner.bootstrap_token)
                .await?;
        self.overview_for_access(access, timezone).await
    }

    async fn overview_for_access(
        &self,
        access: AdminAccess,
        timezone: Option<&str>,
    ) -> Result<AdminOverviewResponse, Response> {
        // Validate the time zone and read prompt completions before issuing any
        // Connector RPC, matching Go's fail-fast `tz` contract.
        let timezone = timezone.filter(|value| !value.is_empty()).unwrap_or("UTC");
        let now = OffsetDateTime::now_utc();
        let trend = self
            .inner
            .operations
            .prompt_trend(timezone, now)
            .await
            .map_err(prompt_trend_error)?;
        let today_prompts = trend.last().map_or(0, |day| day.count);
        let prompt_trend = trend
            .into_iter()
            .map(|day| AdminPromptTrendPoint {
                date: day.date,
                count: day.count,
            })
            .collect::<Vec<_>>();

        let devices = self.inner.devices.list().await.map_err(|_| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load devices",
                true,
            )
        })?;
        let mut device_counts = AdminDeviceCounts {
            total: i64::try_from(devices.len()).unwrap_or(i64::MAX),
            online: 0,
            offline: 0,
            waiting: 0,
            revoked: 0,
        };
        let mut device_names = HashMap::with_capacity(devices.len());
        for device in &devices {
            match device.status.as_str() {
                "online" => device_counts.online += 1,
                "offline" => device_counts.offline += 1,
                "waiting_desktop_authorization" => device_counts.waiting += 1,
                "revoked" => device_counts.revoked += 1,
                _ => {}
            }
            device_names.insert(
                device.device_id.as_str().to_owned(),
                device.device_name.clone(),
            );
        }

        let users = self.inner.admin.users().await.map_err(|_| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not load users",
                true,
            )
        })?;
        let active_users = users.iter().filter(|user| user.status == "active").count();
        let user_counts = AdminUserCounts {
            total: i64::try_from(users.len()).unwrap_or(i64::MAX),
            active: i64::try_from(active_users).unwrap_or(i64::MAX),
            disabled: i64::try_from(users.len().saturating_sub(active_users)).unwrap_or(i64::MAX),
        };

        let audit = self
            .inner
            .admin
            .audit_page(&AuditQuery {
                actor: None,
                action: None,
                device_id: None,
                result: None,
                from: None,
                to: None,
                limit: 8,
                offset: 0,
            })
            .await
            .map_err(|_| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "could not load audit entries",
                    true,
                )
            })?;
        let recent_activity = audit
            .entries
            .into_iter()
            .take(8)
            .map(audit_entry_dto)
            .collect::<Vec<_>>();

        let session_state = AdminSessionState {
            admin: self.inner.admin.clone(),
            devices: Arc::clone(&self.inner.devices),
            transports: Arc::clone(&self.inner.transports),
            bootstrap_token: self.inner.bootstrap_token.clone(),
        };
        let (sessions, warnings) = aggregate_admin_sessions(&session_state, access, devices).await;
        let active_sessions = sessions
            .iter()
            .filter(|session| session.status == "running")
            .count();
        let sessions = sessions
            .into_iter()
            .take(5)
            .map(AdminSession::into_metadata)
            .collect::<Vec<_>>();
        let warnings = warnings
            .into_iter()
            .map(DeviceWarning::into_warning)
            .collect::<Vec<_>>();

        let pending = self.inner.interactions.admin_list();
        let pending_interactions = i64::try_from(pending.len()).unwrap_or(i64::MAX);
        let pending_requests = pending
            .into_iter()
            .take(5)
            .map(|data| AdminPendingRequest {
                device_name: device_names
                    .get(&data.device_id)
                    .cloned()
                    .unwrap_or_default(),
                interaction_id: data.interaction_id,
                kind: data.kind,
                title: data.title,
                tool_name: data.tool_name,
                device_id: data.device_id,
                session_id: data.session_id,
                workspace_id: data.workspace_id,
                created_at: data.created_at,
                expires_at: data.expires_at,
            })
            .collect::<Vec<_>>();

        Ok(AdminOverviewResponse {
            devices: device_counts,
            users: user_counts,
            audit_entries: audit.total,
            recent_activity,
            active_sessions: i64::try_from(active_sessions).unwrap_or(i64::MAX),
            today_prompts,
            pending_interactions,
            prompt_trend,
            sessions,
            pending_requests,
            warnings,
        })
    }
}

pub fn admin_operations_router(parts: AdminOperationsParts) -> Router {
    AdminOperationsService::new(parts).router()
}

#[derive(Debug, Deserialize)]
struct OverviewQuery {
    tz: Option<String>,
}

async fn get_overview(
    State(service): State<AdminOperationsService>,
    headers: HeaderMap,
    query: Result<Query<OverviewQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let access = match authenticate_admin_access(
        &service.inner.admin,
        &headers,
        &service.inner.bootstrap_token,
    )
    .await
    {
        Ok(access) => access,
        Err(response) => return response,
    };
    let Query(query) = match query {
        Ok(query) => query,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid overview query",
                false,
            );
        }
    };
    match service
        .overview_for_access(access, query.tz.as_deref())
        .await
    {
        Ok(overview) => {
            json_response(serde_json::to_value(overview).expect("admin overview serializes"))
        }
        Err(response) => response,
    }
}

fn prompt_trend_error(error: AdminOperationsError) -> Response {
    match error {
        AdminOperationsError::InvalidTimeZone => error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "tz must be a valid IANA time zone",
            false,
        ),
        AdminOperationsError::Storage(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load prompt completions",
            true,
        ),
    }
}

fn audit_entry_dto(entry: AuditEntry) -> AdminAuditEntry {
    fn non_empty(value: Option<String>) -> Option<String> {
        value.filter(|value| !value.is_empty())
    }
    AdminAuditEntry {
        occurred_at: entry.occurred_at.format(&Rfc3339).expect("timestamp"),
        actor: entry.actor,
        action: entry.action,
        result: entry.result,
        request_id: non_empty(entry.request_id),
        device_id: non_empty(entry.device_id),
        session_id: non_empty(entry.session_id),
        error_code: non_empty(entry.error_code),
        source_ip: non_empty(entry.source_ip),
        details: entry
            .details
            .and_then(|details| String::from_utf8(details).ok())
            .and_then(|details| serde_json::from_str(&details).ok())
            .filter(serde_json::Value::is_object),
    }
}
