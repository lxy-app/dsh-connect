use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ModelSelection {
    pub provider: String,
    pub model: String,
    #[serde(rename = "reasoningEffort", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelCatalogResponse {
    #[serde(
        rename = "sessionId",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub session_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub default: ModelSelection,
    #[serde(rename = "lastUsed")]
    pub last_used: Option<ModelSelection>,
    pub next: Option<ModelSelection>,
    pub effective: ModelSelection,
    #[serde(
        rename = "routableProviders",
        default,
        deserialize_with = "null_default"
    )]
    pub routable_providers: Vec<String>,
    #[serde(default, deserialize_with = "null_default")]
    pub groups: Vec<MobileModelProviderGroup>,
    #[serde(default, deserialize_with = "null_default")]
    pub failures: Vec<MobileModelCatalogFailure>,
    #[serde(rename = "projectionKind")]
    pub projection_kind: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelProviderGroup {
    pub id: String,
    pub name: String,
    #[serde(default, deserialize_with = "null_default")]
    pub models: Vec<MobileModel>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModel {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<MobileModelReasoning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<MobileModelBadge>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelReasoning {
    #[serde(default, deserialize_with = "null_default")]
    pub efforts: Vec<MobileModelReasoningEffort>,
    #[serde(
        rename = "defaultEffort",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub default_effort: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelReasoningEffort {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelBadge {
    pub text: Box<RawValue>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tone: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelCatalogFailure {
    pub id: String,
    pub name: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct SessionModelCatalogParams {
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Serialize)]
pub struct SessionModelSelectParams {
    pub model: String,
    pub provider: String,
    #[serde(rename = "reasoningEffort", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileModelSelectRequest {
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    pub provider: String,
    pub model: String,
    #[serde(rename = "reasoningEffort")]
    pub reasoning_effort: Option<String>,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileModelSelectResponse {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub selected: ModelSelection,
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}
