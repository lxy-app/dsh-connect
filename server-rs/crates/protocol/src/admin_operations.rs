use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminDeviceCounts {
    pub total: i64,
    pub online: i64,
    pub offline: i64,
    pub waiting: i64,
    pub revoked: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminUserCounts {
    pub total: i64,
    pub active: i64,
    pub disabled: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminPromptTrendPoint {
    pub date: String,
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminSessionMetadata {
    pub session_id: String,
    pub title: String,
    pub device_id: String,
    pub device_name: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub status: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminAccessWarning {
    pub device_id: String,
    pub device_name: String,
    pub code: String,
    pub message: String,
}

/// Display-safe pending metadata for overview routing. Reasons, question forms,
/// answers, decisions and workspace names/paths are intentionally absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminPendingRequest {
    pub interaction_id: String,
    pub kind: String,
    pub title: String,
    pub tool_name: String,
    pub device_id: String,
    pub device_name: String,
    pub session_id: String,
    pub workspace_id: String,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminAuditEntry {
    pub occurred_at: String,
    pub actor: String,
    pub action: String,
    pub result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminOverviewResponse {
    pub devices: AdminDeviceCounts,
    pub users: AdminUserCounts,
    pub audit_entries: i64,
    pub recent_activity: Vec<AdminAuditEntry>,
    pub active_sessions: i64,
    pub today_prompts: i64,
    pub pending_interactions: i64,
    pub prompt_trend: Vec<AdminPromptTrendPoint>,
    pub sessions: Vec<AdminSessionMetadata>,
    pub pending_requests: Vec<AdminPendingRequest>,
    pub warnings: Vec<AdminAccessWarning>,
}
