use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{
    AdminService,
    admin_access::{
        AccessPreview, AdminAccessError, AdminAccessService, ExpertRelease as AppExpertRelease,
    },
};
use dsh_connect_domain::UserId;
use dsh_connect_protocol::admin_access::{
    AccessPreviewDesktop, AccessPreviewResponse, AccessPreviewWorkspace,
    AdminExpertSubmissionListResponse, ExpertRelease,
};
use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::admin::{authenticate_read, error_response};

#[derive(Clone)]
struct AdminAccessState {
    service: AdminAccessService,
    admin: AdminService,
}

/// Read-only Admin access preview and historical Expert Release routes.
///
/// Retired review writes (approve/reject/withdraw) and legacy Mobile Expert
/// endpoints are intentionally not registered here.
pub fn admin_access_router(service: AdminAccessService, admin: AdminService) -> Router {
    Router::new()
        .route(
            "/v1/admin/users/{user_id}/access-preview",
            get(access_preview),
        )
        .route(
            "/v1/admin/experts/submissions",
            get(list_expert_submissions),
        )
        .route(
            "/v1/admin/experts/submissions/{release_id}",
            get(get_expert_submission),
        )
        .with_state(AdminAccessState { service, admin })
}

async fn access_preview(
    State(state): State<AdminAccessState>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    let Ok(user_id) = UserId::new(user_id) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid userId required",
            false,
        );
    };
    match state.service.access_preview(&user_id).await {
        Ok(preview) => ok_json(preview_response_dto(preview)),
        Err(error) => admin_access_error(error),
    }
}

#[derive(Debug, Deserialize)]
struct ExpertSubmissionsQuery {
    status: Option<String>,
}

async fn list_expert_submissions(
    State(state): State<AdminAccessState>,
    query: Result<Query<ExpertSubmissionsQuery>, axum::extract::rejection::QueryRejection>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    let Ok(Query(query)) = query else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid expert submission status",
            false,
        );
    };
    match state
        .service
        .expert_submissions(query.status.as_deref())
        .await
    {
        Ok(releases) => ok_json(AdminExpertSubmissionListResponse {
            submissions: releases.into_iter().map(expert_release_dto).collect(),
        }),
        Err(error) => admin_access_error(error),
    }
}

async fn get_expert_submission(
    State(state): State<AdminAccessState>,
    Path(release_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    if !valid_id(&release_id) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "valid releaseId required",
            false,
        );
    }
    match state.service.expert_release(&release_id).await {
        Ok(release) => ok_json(expert_release_dto(release)),
        Err(error) => admin_access_error(error),
    }
}

fn preview_response_dto(preview: AccessPreview) -> AccessPreviewResponse {
    AccessPreviewResponse {
        user_id: preview.user_id,
        policy_ids: preview.policy_ids,
        desktops: preview
            .desktops
            .into_iter()
            .map(|desktop| AccessPreviewDesktop {
                device_id: desktop.device_id,
                device_name: desktop.device_name,
                online: desktop.online,
                workspaces: desktop
                    .workspaces
                    .into_iter()
                    .map(|workspace| AccessPreviewWorkspace {
                        id: workspace.id,
                        name: workspace.name,
                        scopes: workspace.scopes,
                    })
                    .collect(),
                scopes: desktop.scopes,
            })
            .collect(),
    }
}

fn expert_release_dto(release: AppExpertRelease) -> ExpertRelease {
    ExpertRelease {
        release_id: release.release_id,
        expert_id: release.expert_id,
        version: release.version,
        sha256: release.sha256,
        status: release.status,
        revision: release.revision,
        manifest_json: release.manifest_json,
        created_at: format_timestamp(release.created_at),
        updated_at: format_timestamp(release.updated_at),
        submitted_by_device_id: non_empty(release.submitted_by_device_id),
        submission_request_id: non_empty(release.submission_request_id),
        reviewed_by: non_empty(release.reviewed_by),
        reviewed_at: release.reviewed_at.map(format_timestamp),
        review_reason: non_empty(release.review_reason),
        withdrawn_by: non_empty(release.withdrawn_by),
        withdrawn_at: release.withdrawn_at.map(format_timestamp),
        withdraw_reason: non_empty(release.withdraw_reason),
    }
}

fn non_empty(value: String) -> Option<String> {
    if value.is_empty() { None } else { Some(value) }
}

fn format_timestamp(value: OffsetDateTime) -> String {
    value
        .to_offset(time::UtcOffset::UTC)
        .format(&Rfc3339)
        .expect("timestamp must format as RFC3339")
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

fn ok_json<T: Serialize>(value: T) -> Response {
    let mut response = (StatusCode::OK, axum::Json(value)).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, "no-store".parse().expect("header value"));
    response
}

fn admin_access_error(error: AdminAccessError) -> Response {
    match error {
        AdminAccessError::InvalidRequest(message) => {
            error_response(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        AdminAccessError::UserNotFound => {
            error_response(StatusCode::NOT_FOUND, "not_found", "user not found", false)
        }
        AdminAccessError::ExpertReleaseNotFound => error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            "expert release not found",
            false,
        ),
        AdminAccessError::Storage(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "admin access storage failed",
            true,
        ),
    }
}
