use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileGeneratedExpertRef {
    pub name: String,
    pub revision: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileGeneratedExpert {
    pub name: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub description: String,
    pub profession: String,
    pub revision: String,
    pub command: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileGeneratedExpertListResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub experts: Vec<MobileGeneratedExpert>,
    #[serde(
        rename = "unavailableCount",
        default,
        deserialize_with = "null_default"
    )]
    pub unavailable_count: i32,
}

#[derive(Debug, Serialize)]
pub struct SessionExpertGetParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SessionExpertRef {
    #[serde(rename = "expertId")]
    #[serde(default, deserialize_with = "null_default")]
    pub expert_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub version: String,
    #[serde(default, deserialize_with = "null_default")]
    pub sha256: String,
    #[serde(rename = "effectiveFromTurn")]
    #[serde(default, deserialize_with = "null_default")]
    pub effective_from_turn: u64,
    #[serde(rename = "selectionSeq")]
    #[serde(default, deserialize_with = "null_default")]
    pub selection_seq: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSessionExpertResponse {
    #[serde(rename = "sessionId")]
    #[serde(default, deserialize_with = "null_default")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    #[serde(default, deserialize_with = "null_default")]
    pub workspace_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<SessionExpertRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<SessionExpertRef>,
    #[serde(
        rename = "currentClear",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub current_clear: Option<bool>,
    #[serde(
        rename = "pendingClear",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub pending_clear: Option<bool>,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub error: String,
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}
