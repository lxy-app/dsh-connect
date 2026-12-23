use std::net::SocketAddr;

use axum::{
    Router,
    body::Bytes,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use dsh_connect_app::{
    AccessPolicy, AccessPolicyError, AccessPolicyRule, AccessPolicyService, AdminService,
    AdminUser, CreateAccessPolicy, UpdateAccessPolicy,
};
use serde::Deserialize;
use serde_json::{Value, json};
use time::format_description::well_known::Rfc3339;

use crate::admin::{authenticate_read, authenticate_write, error_response, json_response};

#[derive(Clone)]
struct AccessPolicyState {
    service: AccessPolicyService,
    admin: AdminService,
}

pub fn admin_access_policy_router(service: AccessPolicyService, admin: AdminService) -> Router {
    Router::new()
        .route("/v1/admin/policies", get(list_policies).post(create_policy))
        .route(
            "/v1/admin/policies/{policy_id}",
            axum::routing::patch(update_policy).delete(delete_policy),
        )
        .with_state(AccessPolicyState { service, admin })
}

async fn list_policies(State(state): State<AccessPolicyState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    match state.service.list().await {
        Ok(policies) => json_response(json!({
            "policies": policies.iter().map(access_policy_json).collect::<Vec<_>>(),
        })),
        Err(error) => access_policy_error(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreatePolicyRequest {
    name: String,
    #[serde(default)]
    description: String,
    enabled: Option<bool>,
    member_ids: Option<Vec<String>>,
    rules: Option<Vec<PolicyRuleRequest>>,
}

async fn create_policy(
    State(state): State<AccessPolicyState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let request: CreatePolicyRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_json(),
    };
    let input = CreateAccessPolicy {
        name: request.name,
        description: request.description,
        enabled: request.enabled.unwrap_or(true),
        member_ids: request.member_ids.unwrap_or_default(),
        rules: request
            .rules
            .unwrap_or_default()
            .into_iter()
            .map(PolicyRuleRequest::into_rule)
            .collect(),
    };
    match state.service.create(input).await {
        Ok(policy) => {
            record_policy_audit(
                &state.admin,
                &user,
                "admin.policy.create",
                &address.ip().to_string(),
                None,
                Some(&policy),
            )
            .await;
            let mut response = json_response(access_policy_json(&policy));
            *response.status_mut() = StatusCode::CREATED;
            response
        }
        Err(error) => access_policy_error(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdatePolicyRequest {
    name: Option<String>,
    description: Option<String>,
    enabled: Option<bool>,
    member_ids: Option<Vec<String>>,
    rules: Option<Vec<PolicyRuleRequest>>,
    revision: i64,
}

async fn update_policy(
    State(state): State<AccessPolicyState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(policy_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    if !valid_id(&policy_id) {
        return invalid_policy_id();
    }
    let request: UpdatePolicyRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return invalid_json(),
    };
    let update = UpdateAccessPolicy {
        name: request.name,
        description: request.description,
        enabled: request.enabled,
        member_ids: request.member_ids,
        rules: request.rules.map(|rules| {
            rules
                .into_iter()
                .map(PolicyRuleRequest::into_rule)
                .collect()
        }),
    };
    match state
        .service
        .update(&policy_id, request.revision, update)
        .await
    {
        Ok(change) => {
            record_policy_audit(
                &state.admin,
                &user,
                "admin.policy.update",
                &address.ip().to_string(),
                Some(&change.before),
                Some(&change.after),
            )
            .await;
            json_response(access_policy_json(&change.after))
        }
        Err(error) => access_policy_error(error),
    }
}

#[derive(Debug, Deserialize)]
struct DeletePolicyQuery {
    revision: Option<i64>,
}

async fn delete_policy(
    State(state): State<AccessPolicyState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(policy_id): Path<String>,
    headers: HeaderMap,
    query: Result<Query<DeletePolicyQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let user = match authenticate_write(&state.admin, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    if !valid_id(&policy_id) {
        return invalid_policy_id();
    }
    let revision = match query {
        Ok(Query(query)) => query.revision.unwrap_or(0),
        Err(_) => 0,
    };
    match state.service.delete(&policy_id, revision).await {
        Ok(policy) => {
            record_policy_audit(
                &state.admin,
                &user,
                "admin.policy.delete",
                &address.ip().to_string(),
                Some(&policy),
                None,
            )
            .await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(error) => access_policy_error(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyRuleRequest {
    device_id: String,
    workspace_ids: Option<Vec<String>>,
    scopes: Option<Vec<String>>,
}

impl PolicyRuleRequest {
    fn into_rule(self) -> AccessPolicyRule {
        AccessPolicyRule {
            device_id: self.device_id,
            workspace_ids: self.workspace_ids.unwrap_or_default(),
            scopes: self.scopes.unwrap_or_default(),
        }
    }
}

fn access_policy_json(policy: &AccessPolicy) -> Value {
    json!({
        "policyId": policy.policy_id,
        "name": policy.name,
        "description": policy.description,
        "enabled": policy.enabled,
        "memberIds": policy.member_ids,
        "rules": policy.rules,
        "revision": policy.revision,
        "createdAt": policy.created_at.format(&Rfc3339).expect("timestamp"),
        "updatedAt": policy.updated_at.format(&Rfc3339).expect("timestamp"),
    })
}

async fn record_policy_audit(
    admin: &AdminService,
    user: &AdminUser,
    action: &str,
    source_ip: &str,
    before: Option<&AccessPolicy>,
    after: Option<&AccessPolicy>,
) {
    let mut details = serde_json::Map::new();
    if let Some(before) = before {
        details.insert("before".to_owned(), access_policy_json(before));
    }
    if let Some(after) = after {
        details.insert("after".to_owned(), access_policy_json(after));
    }
    let details = serde_json::to_vec(&details).ok();
    let _ = admin
        .audit_with_details(
            action,
            &format!("user:{}", user.id.as_str()),
            "success",
            None,
            source_ip,
            details,
        )
        .await;
}

fn access_policy_error(error: AccessPolicyError) -> Response {
    match error {
        AccessPolicyError::InvalidRequest(message) => {
            error_response(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        AccessPolicyError::NotFound => error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            "access policy not found",
            false,
        ),
        AccessPolicyError::Conflict => error_response(
            StatusCode::CONFLICT,
            "conflict",
            "access policy revision conflict",
            false,
        ),
        AccessPolicyError::NameTaken => error_response(
            StatusCode::CONFLICT,
            "conflict",
            "access policy name is already registered",
            false,
        ),
        AccessPolicyError::Internal => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate access policy identity",
            true,
        ),
        AccessPolicyError::Storage(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "access policy storage failed",
            true,
        ),
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

fn invalid_policy_id() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "valid policyId required",
        false,
    )
}

fn invalid_json() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "invalid JSON request body",
        false,
    )
}
