use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileLoginRequest {
    pub email: String,
    pub password: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
    pub platform: String,
    #[serde(rename = "appVersion")]
    pub app_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileRefreshRequest {
    #[serde(rename = "refreshToken")]
    pub refresh_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSessionCreateRequest {
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(
        rename = "agentPreset",
        default,
        deserialize_with = "deserialize_agent_preset"
    )]
    pub agent_preset: Option<Box<serde_json::value::RawValue>>,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct SessionCreateResult {
    #[serde(rename = "sessionId", default, deserialize_with = "null_default")]
    pub session_id: String,
    #[serde(rename = "workspaceId", default, deserialize_with = "null_default")]
    pub workspace_id: String,
    #[serde(
        rename = "agentPreset",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub agent_preset: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobilePromptRequest {
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub mode: String,
    #[serde(default)]
    pub text: String,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub attachments: Option<Vec<crate::MobilePromptAttachment>>,
    #[serde(default, deserialize_with = "deserialize_expert")]
    pub expert: Option<Box<serde_json::value::RawValue>>,
}

fn deserialize_expert<'de, D>(
    deserializer: D,
) -> Result<Option<Box<serde_json::value::RawValue>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Box::<serde_json::value::RawValue>::deserialize(
        deserializer,
    )?))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MobileUserResponse {
    pub id: String,
    pub email: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MobileDeviceResponse {
    #[serde(rename = "mobileDeviceId")]
    pub mobile_device_id: String,
    #[serde(rename = "userId")]
    pub user_id: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
    pub platform: String,
    #[serde(rename = "appVersion")]
    pub app_version: String,
    pub status: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "lastSeenAt", skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    #[serde(rename = "revokedAt", skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MobileSessionResponse {
    #[serde(rename = "mobileDeviceId")]
    pub mobile_device_id: String,
    pub user: MobileUserResponse,
    #[serde(rename = "accessToken")]
    pub access_token: String,
    #[serde(rename = "accessTokenExpiresAt")]
    pub access_expires_at: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: String,
    #[serde(rename = "refreshTokenExpiresAt")]
    pub refresh_expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MobileMeResponse {
    #[serde(rename = "mobileDevice")]
    pub mobile_device: MobileDeviceResponse,
    pub user: MobileUserResponse,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileQueueUpdateRequest {
    #[serde(rename = "requestId", default, deserialize_with = "null_default")]
    pub request_id: String,
    #[serde(rename = "deviceId", default, deserialize_with = "null_default")]
    pub device_id: String,
    #[serde(rename = "workspaceId", default, deserialize_with = "null_default")]
    pub workspace_id: String,
    #[serde(rename = "itemId", default, deserialize_with = "null_default")]
    pub item_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub action: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileQueuePage {
    pub items: Vec<MobileQueueItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<MobileQueueCursor>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileQueueItem {
    #[serde(default, deserialize_with = "null_default")]
    pub id: String,
    #[serde(
        rename = "requestId",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub request_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub text: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileQueueCursor {
    pub revision: String,
    #[serde(rename = "itemId")]
    pub item_id: String,
    pub offset: i64,
}

#[derive(Debug, Serialize)]
pub struct SessionQueueListParams {
    #[serde(rename = "itemId", skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileQueueAck {
    pub accepted: bool,
}

fn null_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_agent_preset<'de, D>(
    deserializer: D,
) -> Result<Option<Box<serde_json::value::RawValue>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Box::<serde_json::value::RawValue>::deserialize(
        deserializer,
    )?))
}
