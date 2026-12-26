use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminRuntimeSettings {
    pub server_url: String,
    #[serde(rename = "pairingCodeTTLSeconds")]
    pub pairing_code_ttl_seconds: i64,
    #[serde(rename = "mobileAccessTokenTTLSeconds")]
    pub mobile_access_token_ttl_seconds: i64,
    #[serde(rename = "adminSessionTTLSeconds")]
    pub admin_session_ttl_seconds: i64,
    pub command_timeout_seconds: i64,
    pub attachments_mode: String,
    pub max_attachment_bytes: usize,
    #[serde(rename = "attachmentTTLSeconds")]
    pub attachment_ttl_seconds: i64,
    pub go_version: String,
    pub database_dialect: String,
    pub database_connected: bool,
    pub generated_at: String,
}
