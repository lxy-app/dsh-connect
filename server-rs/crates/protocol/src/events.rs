use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::{ApiError, VERSION_V1};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct EventFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind_envelope: String,
    #[serde(rename = "eventId")]
    pub event_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    /// Connector-validated workspace routing metadata. Older connectors omit it;
    /// catalog summaries fail closed when it is absent.
    #[serde(
        rename = "workspaceId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub kind: String,
    #[serde(rename = "occurredAt")]
    pub occurred_at: String,
    pub data: Box<RawValue>,
}

#[derive(Debug, Serialize)]
pub struct FollowResultFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub result: Box<RawValue>,
}

impl FollowResultFrame {
    pub fn new(request_id: String, result: Box<RawValue>) -> Self {
        Self {
            v: VERSION_V1,
            kind: "follow.result",
            request_id,
            result,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct SessionFollowParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "followId")]
    pub follow_id: String,
    pub stream: bool,
    pub compact: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionUnfollowParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "followId")]
    pub follow_id: String,
}

#[derive(Debug, Serialize)]
pub struct SessionListParams {
    #[serde(rename = "workspaceIds")]
    pub workspace_ids: Vec<String>,
    #[serde(rename = "pageBytes")]
    pub page_bytes: u32,
    #[serde(rename = "pageCursor", skip_serializing_if = "Option::is_none")]
    pub page_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionTranscriptParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub limit: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionSyncParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "afterSeq", skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<u64>,
    pub limit: u32,
}

#[derive(Debug, Serialize)]
pub struct SessionMessageFetchParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub seq: u64,
    #[serde(rename = "offsetBytes")]
    pub offset_bytes: u64,
    #[serde(rename = "limitBytes")]
    pub limit_bytes: u32,
}

#[derive(Debug, Serialize)]
pub struct EventErrorFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub error: ApiError,
}

impl EventErrorFrame {
    pub fn new(request_id: String, error: ApiError) -> Self {
        Self {
            v: VERSION_V1,
            kind: "error",
            request_id,
            error,
        }
    }
}
