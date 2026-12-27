use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, State, rejection::BytesRejection},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE},
    },
    response::Response,
    routing::{get, post},
};
use dsh_connect_app::{
    ActivateRequestInput, AdminService, AdminUser, Invitation, InvitationError, InvitationService,
};
use dsh_connect_protocol::{
    AdminCreateInvitationRequest, AdminCreateInvitationResponse, AdminInvitation,
    AdminInvitationListResponse, AdminInvitationUser, ApiErrorResponse, InvitationActivateRequest,
    InvitationActivateResponse, InvitationActivatedUser, InvitationEmailVerificationConfirmRequest,
    InvitationEmailVerificationConfirmResponse, InvitationEmailVerificationCreateRequest,
    InvitationEmailVerificationResponse, InvitationValidateRequest, InvitationValidateResponse,
};
use secrecy::SecretString;
use serde::{Serialize, de::DeserializeOwned};
use time::{OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

use crate::{
    admin::{authenticate_read, authenticate_write, error_response},
    source_ip::ClientIp,
};

const BODY_LIMIT: usize = 64 * 1024;

#[derive(Clone)]
struct InvitationState {
    invitations: InvitationService,
    admin: AdminService,
}

/// Complete invitation admission routes: Admin lifecycle, public validate, email verification and activation.
pub fn invitation_router(invitations: InvitationService, admin: AdminService) -> Router {
    Router::new()
        .route(
            "/v1/admin/invitations",
            get(list_invitations).post(create_invitation),
        )
        .route(
            "/v1/admin/invitations/{invitationId}/revoke",
            post(revoke_invitation),
        )
        .route("/v1/invitations/validate", post(validate_invitation))
        .route(
            "/v1/invitations/email-verifications",
            post(create_email_verification),
        )
        .route(
            "/v1/invitations/email-verifications/{verificationId}/confirm",
            post(confirm_email_verification),
        )
        .route("/v1/invitations/activate", post(activate_invitation))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(InvitationState { invitations, admin })
}

async fn create_invitation(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let actor = match authenticate_write(&state.admin, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => return payload_too_large(),
    };
    let request: AdminCreateInvitationRequest =
        match decode_go_json::<Option<AdminCreateInvitationRequest>>(&bytes) {
            Ok(request) => request.unwrap_or_default(),
            Err(response) => return response,
        };
    match state
        .invitations
        .create(
            actor.id.as_str(),
            request.expires_in_hours,
            &request.internal_note,
        )
        .await
    {
        Ok(created) => {
            let invitation_id = created.invitation.id.clone();
            audit_invitation_success(
                &state.admin,
                &actor,
                "admin.invitation.create",
                &invitation_id,
                &client_ip.to_string(),
            )
            .await;
            json_response(
                StatusCode::CREATED,
                &AdminCreateInvitationResponse {
                    invitation: invitation_view(&created.invitation),
                    code: created.code,
                },
            )
        }
        Err(InvitationError::InvalidRequest(message)) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        Err(InvitationError::RandomCode) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate invitation code",
            true,
        ),
        Err(InvitationError::RandomIdentity) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate invitation identity",
            true,
        ),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not persist invitation",
            true,
        ),
    }
}

async fn list_invitations(State(state): State<InvitationState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate_read(&state.admin, &headers).await {
        return response;
    }
    match state.invitations.list().await {
        Ok(records) => json_response(
            StatusCode::OK,
            &AdminInvitationListResponse {
                invitations: records.iter().map(invitation_view).collect(),
            },
        ),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not load invitations",
            true,
        ),
    }
}

async fn revoke_invitation(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    Path(invitation_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate_write(&state.admin, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    match state
        .invitations
        .revoke(&invitation_id, actor.id.as_str())
        .await
    {
        Ok(record) => {
            audit_invitation_success(
                &state.admin,
                &actor,
                "admin.invitation.revoke",
                &record.id,
                &client_ip.to_string(),
            )
            .await;
            json_response(StatusCode::OK, &invitation_view(&record))
        }
        Err(InvitationError::InvalidRequest(message)) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        Err(InvitationError::NotFound) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "invitation not found",
            false,
        ),
        Err(
            error @ (InvitationError::Used | InvitationError::Expired | InvitationError::Revoked),
        ) => invitation_lifecycle_error(&error),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

async fn validate_invitation(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => return payload_too_large(),
    };
    let request: InvitationValidateRequest =
        match decode_go_json::<Option<InvitationValidateRequest>>(&bytes) {
            Ok(request) => request.unwrap_or_default(),
            Err(response) => return response,
        };
    match state
        .invitations
        .validate(&client_ip.to_string(), &request.code)
        .await
    {
        Ok(record) => json_response(
            StatusCode::OK,
            &InvitationValidateResponse {
                invitation_id: record.id,
                expires_at: format_timestamp(record.expires_at),
            },
        ),
        Err(InvitationError::InvalidRequest(message)) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        Err(InvitationError::RateLimited) => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many invitation attempts; try again later",
            false,
        ),
        Err(InvitationError::NotFound) => api_error(
            StatusCode::BAD_REQUEST,
            "invitation_invalid",
            "invitation code is invalid",
            false,
        ),
        Err(
            error @ (InvitationError::Used | InvitationError::Expired | InvitationError::Revoked),
        ) => invitation_lifecycle_error(&error),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

async fn create_email_verification(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => return payload_too_large(),
    };
    let request: InvitationEmailVerificationCreateRequest =
        match decode_go_json::<Option<InvitationEmailVerificationCreateRequest>>(&bytes) {
            Ok(request) => request.unwrap_or_default(),
            Err(response) => return response,
        };
    let source_ip = client_ip.to_string();
    match state
        .invitations
        .create_email_verification(&source_ip, &request.invitation_id, &request.email)
        .await
    {
        Ok(created) => {
            audit_invitation_email(
                &state.admin,
                "success",
                None,
                &created.invitation_id,
                &source_ip,
            )
            .await;
            json_response(
                StatusCode::CREATED,
                &InvitationEmailVerificationResponse {
                    verification_id: created.verification_id,
                    email: created.email,
                    expires_at: format_timestamp(created.expires_at),
                    resend_after_seconds: created.resend_after_seconds,
                },
            )
        }
        Err(InvitationError::EmailSendFailed) => {
            audit_invitation_email(
                &state.admin,
                "error",
                Some("invitation_email_failed"),
                &request.invitation_id,
                &source_ip,
            )
            .await;
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "invitation_email_failed",
                "could not deliver verification email; try again",
                true,
            )
        }
        Err(error) => email_create_error(&error),
    }
}

async fn confirm_email_verification(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    Path(verification_id): Path<String>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    // Parse and validate the JSON body before checking path verificationId and code.
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => return payload_too_large(),
    };
    let request: InvitationEmailVerificationConfirmRequest =
        match decode_go_json::<Option<InvitationEmailVerificationConfirmRequest>>(&bytes) {
            Ok(request) => request.unwrap_or_default(),
            Err(response) => return response,
        };
    match state
        .invitations
        .confirm_email_verification(&client_ip.to_string(), &verification_id, &request.code)
        .await
    {
        Ok(confirmed) => json_response(
            StatusCode::OK,
            &InvitationEmailVerificationConfirmResponse {
                invitation_id: confirmed.invitation_id,
                email: confirmed.email,
                activation_token: confirmed.activation_token,
                expires_at: format_timestamp(confirmed.expires_at),
            },
        ),
        Err(error) => email_confirm_error(&error),
    }
}

fn email_create_error(error: &InvitationError) -> Response {
    match error {
        InvitationError::InvalidRequest(message) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        InvitationError::EmailRateLimited => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many verification emails; try again later",
            false,
        ),
        InvitationError::VerificationRateLimited => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many verification attempts; try again later",
            false,
        ),
        InvitationError::NotFound => api_error(
            StatusCode::BAD_REQUEST,
            "invitation_invalid",
            "invitation code is invalid",
            false,
        ),
        InvitationError::EmailTaken => api_error(
            StatusCode::CONFLICT,
            "conflict",
            "email is already registered",
            false,
        ),
        InvitationError::EmailUnavailable => api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "invitation_email_unavailable",
            "invitation email delivery is not configured",
            true,
        ),
        InvitationError::RandomEmailCode => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate email verification code",
            true,
        ),
        InvitationError::Used | InvitationError::Expired | InvitationError::Revoked => {
            invitation_lifecycle_error(error)
        }
        _ => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

fn email_confirm_error(error: &InvitationError) -> Response {
    match error {
        InvitationError::InvalidRequest(message) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        InvitationError::VerificationRateLimited => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many verification attempts; try again later",
            false,
        ),
        InvitationError::EmailCodeInvalid => api_error(
            StatusCode::BAD_REQUEST,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        ),
        InvitationError::EmailCodeExpired => api_error(
            StatusCode::CONFLICT,
            "email_verification_expired",
            "email verification code has expired",
            false,
        ),
        InvitationError::VerificationAttempts => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "email_verification_attempts_exceeded",
            "too many verification attempts; request a new code",
            false,
        ),
        InvitationError::RandomActivationToken => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate activation token",
            true,
        ),
        InvitationError::Used | InvitationError::Expired | InvitationError::Revoked => {
            invitation_lifecycle_error(error)
        }
        InvitationError::NotFound => api_error(
            StatusCode::BAD_REQUEST,
            "invitation_invalid",
            "invitation code is invalid",
            false,
        ),
        _ => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

async fn audit_invitation_email(
    admin: &AdminService,
    result: &str,
    error_code: Option<&str>,
    invitation_id: &str,
    source_ip: &str,
) {
    // Public routes run without admin authentication, so auditActor is always "anonymous".
    let details = serde_json::to_vec(&serde_json::json!({ "invitationId": invitation_id })).ok();
    let _ = admin
        .audit_with_details(
            "invitation.email.send",
            "anonymous",
            result,
            error_code,
            source_ip,
            details,
        )
        .await;
}

async fn activate_invitation(
    State(state): State<InvitationState>,
    client_ip: ClientIp,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match body {
        Ok(bytes) => bytes,
        Err(_) => return payload_too_large(),
    };
    let request: InvitationActivateRequest =
        match decode_go_json::<Option<InvitationActivateRequest>>(&bytes) {
            Ok(request) => request.unwrap_or_default(),
            Err(response) => return response,
        };
    let user_agent = headers
        .get("user-agent")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let input = ActivateRequestInput {
        request_id: request.request_id,
        verification_id: request.verification_id,
        activation_token: SecretString::from(request.activation_token),
        display_name: request.display_name,
        password: SecretString::from(request.password),
        accepted_terms: request.accepted_terms,
        accepted_privacy: request.accepted_privacy,
    };
    match state
        .invitations
        .activate(&client_ip.to_string(), user_agent, &input)
        .await
    {
        Ok(session) => json_response(
            if session.replay {
                StatusCode::OK
            } else {
                StatusCode::CREATED
            },
            &InvitationActivateResponse {
                token: session.token,
                expires_at: format_timestamp(session.expires_at),
                user: activated_user_view(&session.user),
            },
        ),
        Err(error) => activate_error(&error),
    }
}

fn activated_user_view(user: &AdminUser) -> InvitationActivatedUser {
    InvitationActivatedUser {
        id: user.id.as_str().to_owned(),
        email: user.email.clone(),
        display_name: user.display_name.clone(),
        role: user.role.as_str().to_owned(),
        status: user.status.clone(),
        last_login_at: user.last_login_at.map(format_timestamp),
        created_at: format_timestamp(user.created_at),
        updated_at: format_timestamp(user.updated_at),
    }
}

fn activate_error(error: &InvitationError) -> Response {
    match error {
        InvitationError::InvalidRequest(message) => {
            api_error(StatusCode::BAD_REQUEST, "invalid_request", message, false)
        }
        InvitationError::ActivationRateLimited => api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "too many activation attempts; try again later",
            false,
        ),
        InvitationError::EmailCodeInvalid => api_error(
            StatusCode::BAD_REQUEST,
            "email_verification_invalid",
            "email verification code is invalid",
            false,
        ),
        InvitationError::NotFound => api_error(
            StatusCode::BAD_REQUEST,
            "invitation_invalid",
            "invitation code is invalid",
            false,
        ),
        InvitationError::ActivationInvalid => api_error(
            StatusCode::CONFLICT,
            "invitation_activation_invalid",
            "activation token is invalid or expired",
            false,
        ),
        InvitationError::ActivationConflict => api_error(
            StatusCode::CONFLICT,
            "invitation_activation_conflict",
            "requestId was already used with different activation input",
            false,
        ),
        InvitationError::UserDisabled => api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "account is disabled",
            false,
        ),
        InvitationError::EmailTaken => api_error(
            StatusCode::CONFLICT,
            "conflict",
            "email is already registered",
            false,
        ),
        InvitationError::Used | InvitationError::Expired | InvitationError::Revoked => {
            invitation_lifecycle_error(error)
        }
        InvitationError::PasswordHashFailed => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not secure password",
            true,
        ),
        InvitationError::RandomUserId => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate user identity",
            true,
        ),
        InvitationError::RandomSessionToken => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate session token",
            true,
        ),
        InvitationError::RandomSessionId => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not generate session identity",
            true,
        ),
        InvitationError::SessionPersist => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not persist session",
            true,
        ),
        _ => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

fn invitation_lifecycle_error(error: &InvitationError) -> Response {
    match error {
        InvitationError::Used => api_error(
            StatusCode::CONFLICT,
            "invitation_used",
            "invitation has already been used",
            false,
        ),
        InvitationError::Expired => api_error(
            StatusCode::CONFLICT,
            "invitation_expired",
            "invitation has expired",
            false,
        ),
        InvitationError::Revoked => api_error(
            StatusCode::CONFLICT,
            "invitation_revoked",
            "invitation has been revoked",
            false,
        ),
        _ => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "could not process invitation",
            true,
        ),
    }
}

fn invitation_view(record: &Invitation) -> AdminInvitation {
    AdminInvitation {
        invitation_id: record.id.clone(),
        code_suffix: record.code_suffix.clone(),
        status: record
            .status_at(OffsetDateTime::now_utc())
            .as_str()
            .to_owned(),
        created_by: record.created_by.clone(),
        internal_note: record.internal_note.clone(),
        created_at: format_timestamp(record.created_at),
        expires_at: format_timestamp(record.expires_at),
        redeemed_at: record.redeemed_at.map(format_timestamp),
        redeemed_by: record.redeemed_by.as_ref().map(|user| AdminInvitationUser {
            id: user.id.clone(),
            email: user.email.clone(),
            display_name: user.display_name.clone(),
        }),
        revoked_by: record.revoked_by.clone(),
        revoked_at: record.revoked_at.map(format_timestamp),
    }
}

async fn audit_invitation_success(
    admin: &AdminService,
    actor: &AdminUser,
    action: &str,
    invitation_id: &str,
    source_ip: &str,
) {
    let actor_label = if actor.id.as_str() == "bootstrap" {
        "bootstrap".to_owned()
    } else {
        format!("user:{}", actor.id.as_str())
    };
    let details = serde_json::to_vec(&serde_json::json!({ "invitationId": invitation_id })).ok();
    let _ = admin
        .audit_with_details(action, &actor_label, "success", None, source_ip, details)
        .await;
}

/// Strict JSON decoding: one JSON value, unknown fields rejected, and distinct
/// trailing-value vs trailing-garbage messages. Size limit is enforced by Axum
/// `DefaultBodyLimit` before bytes are handed here.
fn decode_go_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Response> {
    // serde accepts [] for all-default structs, but the v1 contract only accepts objects (or null).
    match bytes.iter().find(|byte| !byte.is_ascii_whitespace()) {
        Some(b'{' | b'n') => {}
        _ => {
            return Err(error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            ));
        }
    }
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let value = T::deserialize(&mut deserializer).map_err(|_| {
        error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid JSON request body",
            false,
        )
    })?;
    let mut stream = deserializer.into_iter::<serde::de::IgnoredAny>();
    match stream.next() {
        None => Ok(value),
        Some(Ok(_)) => Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "request body must contain one JSON value",
            false,
        )),
        Some(Err(_)) => Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "invalid trailing JSON data",
            false,
        )),
    }
}

fn format_timestamp(value: OffsetDateTime) -> String {
    value
        .to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .expect("timestamp formats as RFC3339")
}

fn payload_too_large() -> Response {
    api_error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "payload_too_large",
        "request payload exceeds limit",
        false,
    )
}

fn api_error(status: StatusCode, code: &str, message: &str, retryable: bool) -> Response {
    json_response(status, &ApiErrorResponse::new(code, message, retryable))
}

fn json_response<T: Serialize>(status: StatusCode, value: &T) -> Response {
    let bytes = match serde_json::to_vec(value) {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "could not encode response",
                true,
            );
        }
    };
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::{decode_go_json, format_timestamp};
    use http_body_util::BodyExt;
    use serde::Deserialize;
    use time::OffsetDateTime;

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct Sample {
        #[serde(default)]
        name: String,
    }

    async fn error_message(response: axum::response::Response) -> String {
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("error json");
        value["error"]["message"]
            .as_str()
            .expect("message")
            .to_owned()
    }

    #[tokio::test]
    async fn strict_decoder_matches_go_decodejson_messages() {
        for valid in ["{\"name\":\"a\"}", "  {\"name\":\"b\"} \n\t ", "null"] {
            assert!(
                decode_go_json::<Option<Sample>>(valid.as_bytes()).is_ok(),
                "{valid}"
            );
        }
        assert_eq!(decode_go_json::<Option<Sample>>(b"null").unwrap(), None);

        for body in [
            "",
            "   ",
            "{",
            "{\"name\":1}",
            "{\"unknown\":true}",
            "[]",
            "123",
        ] {
            let response = decode_go_json::<Option<Sample>>(body.as_bytes()).unwrap_err();
            assert_eq!(response.status(), 400);
            let message = error_message(response).await;
            assert_eq!(message, "invalid JSON request body", "body {body:?}");
        }

        for body in ["{} {}", "{} null", "{\"name\":\"a\"}\n[1]"] {
            let response = decode_go_json::<Option<Sample>>(body.as_bytes()).unwrap_err();
            assert_eq!(response.status(), 400);
            let message = error_message(response).await;
            assert_eq!(
                message, "request body must contain one JSON value",
                "body {body:?}"
            );
        }

        for body in ["{} garbage", "{} \u{0}", "{} {"] {
            let response = decode_go_json::<Option<Sample>>(body.as_bytes()).unwrap_err();
            assert_eq!(response.status(), 400);
            let message = error_message(response).await;
            assert_eq!(message, "invalid trailing JSON data", "body {body:?}");
        }
    }

    #[test]
    fn timestamp_format_matches_go_utc_rfc3339_nano() {
        let t = OffsetDateTime::from_unix_timestamp(1_700_000_000)
            .expect("timestamp")
            .replace_nanosecond(120_000_000)
            .expect("nanos");
        assert_eq!(format_timestamp(t), "2023-11-14T22:13:20.12Z");
        let whole = t.replace_nanosecond(0).expect("nanos");
        assert_eq!(format_timestamp(whole), "2023-11-14T22:13:20Z");
    }
}
