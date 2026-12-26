use serde::Serialize;

use crate::InteractionQuestion;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInteractionListResponse {
    pub interactions: Vec<AdminInteractionDetail>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInteractionDetail {
    pub interaction_id: String,
    pub kind: String,
    pub title: String,
    pub tool_name: String,
    pub reason: String,
    pub call_id: String,
    pub questions: Vec<InteractionQuestion>,
    pub device_id: String,
    pub device_name: String,
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub created_at: String,
    pub expires_at: String,
}
