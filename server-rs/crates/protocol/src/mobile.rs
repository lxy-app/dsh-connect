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
