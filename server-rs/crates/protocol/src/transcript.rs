use serde::{Deserialize, Deserializer, Serialize, Serializer};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Debug, Deserialize)]
pub struct ConnectorTranscript {
    #[serde(default, deserialize_with = "null_default")]
    pub messages: Vec<MobileMessage>,
    #[serde(default, deserialize_with = "null_default", rename = "hasMore")]
    pub has_more: bool,
    #[serde(default, deserialize_with = "null_default", rename = "nextCursor")]
    pub next_cursor: String,
    #[serde(default, deserialize_with = "null_default")]
    pub active: bool,
    #[serde(default, deserialize_with = "null_default", rename = "turnEndSeq")]
    pub turn_end_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turns: Vec<MobileTurnInfo>,
    #[serde(default, deserialize_with = "null_default")]
    pub truncated: bool,
    #[serde(default, rename = "expertRejected")]
    pub expert_rejected: Option<MobileExpertRejection>,
}

#[derive(Debug, Serialize)]
pub struct MobileTranscriptResponse {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub messages: Vec<MobileMessage>,
    #[serde(rename = "hasMore")]
    pub has_more: bool,
    #[serde(rename = "nextCursor", skip_serializing_if = "String::is_empty")]
    pub next_cursor: String,
    pub active: bool,
    #[serde(rename = "turnEndSeq", skip_serializing_if = "is_zero")]
    pub turn_end_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turns: Vec<MobileTurnInfo>,
    #[serde(skip_serializing_if = "is_false")]
    pub truncated: bool,
    #[serde(rename = "expertRejected", skip_serializing_if = "Option::is_none")]
    pub expert_rejected: Option<MobileExpertRejection>,
}

#[derive(Debug, Deserialize)]
pub struct ConnectorSessionSync {
    pub mode: String,
    #[serde(default, deserialize_with = "null_default")]
    pub messages: Vec<MobileMessage>,
    #[serde(default, deserialize_with = "null_default", rename = "throughSeq")]
    pub through_seq: u64,
    #[serde(default, deserialize_with = "null_default", rename = "hasMore")]
    pub has_more: bool,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "projectionVersion"
    )]
    pub projection_version: u32,
    #[serde(default, deserialize_with = "null_default")]
    pub active: bool,
    #[serde(default, deserialize_with = "null_default", rename = "turnEndSeq")]
    pub turn_end_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turns: Vec<MobileTurnInfo>,
    #[serde(default, deserialize_with = "null_default")]
    pub truncated: bool,
    #[serde(default, rename = "expertRejected")]
    pub expert_rejected: Option<MobileExpertRejection>,
    #[serde(default, deserialize_with = "null_default", rename = "historyCursor")]
    pub history_cursor: String,
    #[serde(default, deserialize_with = "null_default", rename = "historyHasMore")]
    pub history_has_more: bool,
}

#[derive(Debug, Serialize)]
pub struct MobileSessionSyncResponse {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub mode: String,
    pub messages: Vec<MobileMessage>,
    #[serde(rename = "throughSeq")]
    pub through_seq: u64,
    #[serde(rename = "hasMore")]
    pub has_more: bool,
    #[serde(rename = "projectionVersion")]
    pub projection_version: u32,
    pub active: bool,
    #[serde(rename = "turnEndSeq", skip_serializing_if = "is_zero")]
    pub turn_end_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub turns: Vec<MobileTurnInfo>,
    #[serde(skip_serializing_if = "is_false")]
    pub truncated: bool,
    #[serde(rename = "expertRejected", skip_serializing_if = "Option::is_none")]
    pub expert_rejected: Option<MobileExpertRejection>,
    #[serde(rename = "historyCursor", skip_serializing_if = "String::is_empty")]
    pub history_cursor: String,
    #[serde(rename = "historyHasMore", skip_serializing_if = "is_false")]
    pub history_has_more: bool,
}

impl MobileSessionSyncResponse {
    pub fn new(
        session_id: String,
        device_id: String,
        workspace_id: String,
        sync: ConnectorSessionSync,
    ) -> Self {
        Self {
            session_id,
            device_id,
            workspace_id,
            mode: sync.mode,
            messages: sync.messages,
            through_seq: sync.through_seq,
            has_more: sync.has_more,
            projection_version: sync.projection_version,
            active: sync.active,
            turn_end_seq: sync.turn_end_seq,
            turns: sync.turns,
            truncated: sync.truncated,
            expert_rejected: sync.expert_rejected,
            history_cursor: sync.history_cursor,
            history_has_more: sync.history_has_more,
        }
    }
}

impl MobileTranscriptResponse {
    pub fn new(
        session_id: String,
        device_id: String,
        workspace_id: String,
        transcript: ConnectorTranscript,
    ) -> Self {
        Self {
            session_id,
            device_id,
            workspace_id,
            messages: transcript.messages,
            has_more: transcript.has_more,
            next_cursor: transcript.next_cursor,
            active: transcript.active,
            turn_end_seq: transcript.turn_end_seq,
            turns: transcript.turns,
            truncated: transcript.truncated,
            expert_rejected: transcript.expert_rejected,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileMessage {
    #[serde(default, deserialize_with = "null_default")]
    pub id: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "idPersistent",
        skip_serializing_if = "is_false"
    )]
    pub id_persistent: bool,
    #[serde(default, deserialize_with = "null_default")]
    pub seq: u64,
    #[serde(default, deserialize_with = "null_default")]
    pub role: String,
    #[serde(default, deserialize_with = "null_default")]
    pub text: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "toolName",
        skip_serializing_if = "String::is_empty"
    )]
    pub tool_name: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "toolCallId",
        skip_serializing_if = "String::is_empty"
    )]
    pub tool_call_id: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "isError",
        skip_serializing_if = "is_false"
    )]
    pub is_error: bool,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub summary: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub status: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "durationMs",
        skip_serializing_if = "is_zero_i64"
    )]
    pub duration_ms: i64,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "is_zero_i64"
    )]
    pub turn: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<i64>,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub attachments: Vec<crate::MobileAttachment>,
    #[serde(
        default,
        deserialize_with = "expert_display",
        skip_serializing_if = "Option::is_none"
    )]
    pub expert: Option<MobileExpertDisplay>,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "is_false"
    )]
    pub delivery: bool,
    #[serde(default, rename = "partialText", skip_serializing_if = "is_false")]
    pub partial_text: bool,
    #[serde(default, rename = "fullTextBytes", skip_serializing_if = "is_zero_i64")]
    pub full_text_bytes: i64,
    #[serde(
        default = "zero_time",
        deserialize_with = "rfc3339",
        rename = "occurredAt",
        serialize_with = "format_rfc3339"
    )]
    pub occurred_at: OffsetDateTime,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MobileTurnInfo {
    pub turn: u64,
    #[serde(default, rename = "startSeq", skip_serializing_if = "Option::is_none")]
    pub start_seq: Option<u64>,
    #[serde(default, rename = "startTime", skip_serializing_if = "Option::is_none")]
    pub start_time: Option<String>,
    #[serde(default, rename = "endSeq", skip_serializing_if = "Option::is_none")]
    pub end_seq: Option<u64>,
    #[serde(default, rename = "endTime", skip_serializing_if = "Option::is_none")]
    pub end_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(
        default,
        rename = "durationMs",
        skip_serializing_if = "Option::is_none"
    )]
    pub duration_ms: Option<u64>,
    #[serde(
        default,
        rename = "errorMessage",
        skip_serializing_if = "Option::is_none"
    )]
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MobileMessageContent {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub seq: u64,
    #[serde(rename = "offsetBytes")]
    pub offset_bytes: u64,
    #[serde(rename = "nextOffsetBytes")]
    pub next_offset_bytes: u64,
    #[serde(rename = "fullBytes")]
    pub full_bytes: u64,
    pub done: bool,
    pub text: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileExpertDisplay {
    #[serde(default, deserialize_with = "null_default")]
    pub command: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        rename = "displayName",
        skip_serializing_if = "String::is_empty"
    )]
    pub display_name: String,
    #[serde(default, deserialize_with = "null_default")]
    pub status: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileExpertRejection {
    #[serde(default, deserialize_with = "null_default")]
    pub reason: String,
    #[serde(default, deserialize_with = "null_default")]
    pub at: i64,
}

fn expert_display<'de, D>(deserializer: D) -> Result<Option<MobileExpertDisplay>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    match value {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::Object(object)) => {
            serde_json::from_value(serde_json::Value::Object(object))
                .map(Some)
                .map_err(serde::de::Error::custom)
        }
        Some(_) => Err(serde::de::Error::custom("expert must be an object")),
    }
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn rfc3339<'de, D>(deserializer: D) -> Result<OffsetDateTime, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    match value {
        Some(value) => OffsetDateTime::parse(&value, &Rfc3339).map_err(serde::de::Error::custom),
        None => Ok(zero_time()),
    }
}

fn format_rfc3339<S>(value: &OffsetDateTime, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    serializer.serialize_str(&value.format(&Rfc3339).map_err(serde::ser::Error::custom)?)
}

fn zero_time() -> OffsetDateTime {
    OffsetDateTime::parse("0001-01-01T00:00:00Z", &Rfc3339).expect("zero time")
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

fn is_zero_i64(value: &i64) -> bool {
    *value == 0
}

fn is_false(value: &bool) -> bool {
    !*value
}
