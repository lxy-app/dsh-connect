use serde::{Deserialize, Serialize};

/// Strict v1 request for `POST /v1/admin/invitations`.
///
/// Matches Go's non-pointer `int`/`string` fields: omitted or `null` values stay
/// at their zero value (`0` selects the 168-hour default in the application).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminCreateInvitationRequest {
    #[serde(default, deserialize_with = "null_default_i64")]
    pub expires_in_hours: i64,
    #[serde(default, deserialize_with = "null_default_string")]
    pub internal_note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInvitationUser {
    pub id: String,
    pub email: String,
    pub display_name: String,
}

/// Credential-free invitation lifecycle projection matching Go `invitationView`
/// and its `omitempty` rules. Hashes and plaintext codes are never part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInvitation {
    pub invitation_id: String,
    pub code_suffix: String,
    pub status: String,
    pub created_by: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub internal_note: String,
    pub created_at: String,
    pub expires_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeemed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeemed_by: Option<AdminInvitationUser>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub revoked_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminCreateInvitationResponse {
    pub invitation: AdminInvitation,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInvitationListResponse {
    pub invitations: Vec<AdminInvitation>,
}

/// Strict v1 request for `POST /v1/invitations/validate`.
/// Missing or `null` `code` stays `""`, which fails invitation code format validation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InvitationValidateRequest {
    #[serde(default, deserialize_with = "null_default_string")]
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationValidateResponse {
    pub invitation_id: String,
    pub expires_at: String,
}

/// Strict v1 request for `POST /v1/invitations/email-verifications`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationEmailVerificationCreateRequest {
    #[serde(default, deserialize_with = "null_default_string")]
    pub invitation_id: String,
    #[serde(default, deserialize_with = "null_default_string")]
    pub email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationEmailVerificationResponse {
    pub verification_id: String,
    pub email: String,
    pub expires_at: String,
    pub resend_after_seconds: i64,
}

/// Strict v1 request for `POST /v1/invitations/email-verifications/{verificationId}/confirm`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InvitationEmailVerificationConfirmRequest {
    #[serde(default, deserialize_with = "null_default_string")]
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationEmailVerificationConfirmResponse {
    pub invitation_id: String,
    pub email: String,
    pub activation_token: String,
    pub expires_at: String,
}

/// Strict 7-field v1 request for `POST /v1/invitations/activate`.
/// Missing or `null` fields fall back to Go zero values (`""` / `false`), which then fail validation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationActivateRequest {
    #[serde(default, deserialize_with = "null_default_string")]
    pub request_id: String,
    #[serde(default, deserialize_with = "null_default_string")]
    pub verification_id: String,
    #[serde(default, deserialize_with = "null_default_string")]
    pub activation_token: String,
    #[serde(default, deserialize_with = "null_default_string")]
    pub display_name: String,
    #[serde(default, deserialize_with = "null_default_string")]
    pub password: String,
    #[serde(default, deserialize_with = "null_default_bool")]
    pub accepted_terms: bool,
    #[serde(default, deserialize_with = "null_default_bool")]
    pub accepted_privacy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationActivatedUser {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_login_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationActivateResponse {
    pub token: String,
    pub expires_at: String,
    pub user: InvitationActivatedUser,
}

fn null_default_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn null_default_i64<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<i64>::deserialize(deserializer)?.unwrap_or_default())
}

fn null_default_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<bool>::deserialize(deserializer)?.unwrap_or(false))
}
