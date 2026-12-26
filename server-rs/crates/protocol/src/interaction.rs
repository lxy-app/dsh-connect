use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionAudienceParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Serialize)]
pub struct InteractionAudienceResponse {
    pub watching: bool,
    #[serde(rename = "ttlMs", skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct InteractionQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct InteractionQuestion {
    pub id: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub header: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<InteractionQuestionOption>,
    #[serde(rename = "multiSelect", default, skip_serializing_if = "is_false")]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct InteractionRequestData {
    #[serde(rename = "interactionId")]
    pub interaction_id: String,
    pub kind: String,
    #[serde(rename = "deviceId", default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(
        rename = "workspaceName",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub workspace_name: String,
    pub title: String,
    #[serde(rename = "toolName", default, skip_serializing_if = "String::is_empty")]
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(rename = "callId", default, skip_serializing_if = "String::is_empty")]
    pub call_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<InteractionQuestion>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

#[derive(Debug, Deserialize)]
pub struct InteractionResolvedData {
    #[serde(rename = "interactionId")]
    pub interaction_id: String,
    #[allow(dead_code)]
    pub resolution: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct InteractionAnswer {
    pub id: String,
    #[serde(default)]
    pub selected: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub custom: String,
}

#[derive(Debug, Serialize)]
pub struct InteractionRespondParams {
    #[serde(rename = "interactionId")]
    pub interaction_id: String,
    pub kind: String,
    #[serde(rename = "workspaceId", skip_serializing_if = "String::is_empty")]
    pub workspace_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub decision: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub answers: Vec<InteractionAnswer>,
}

#[derive(Debug, Serialize)]
pub struct MobileInteraction {
    #[serde(rename = "interactionId")]
    pub interaction_id: String,
    pub kind: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "workspaceName")]
    pub workspace_name: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub title: String,
    #[serde(rename = "toolName", skip_serializing_if = "String::is_empty")]
    pub tool_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(rename = "callId", skip_serializing_if = "String::is_empty")]
    pub call_id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<InteractionQuestion>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

#[derive(Debug, Serialize)]
pub struct MobileInteractionListResponse {
    pub interactions: Vec<MobileInteraction>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileInteractionDecisionRequest {
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(default)]
    pub decision: String,
    #[serde(default)]
    pub answers: Vec<InteractionAnswer>,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: Option<u64>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[cfg(test)]
mod tests {
    use super::{InteractionAnswer, InteractionRespondParams};

    #[test]
    fn approval_params_match_go_golden() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../protocol/fixtures/v1/server_compat.json"
        ))
        .expect("fixture");
        let case = fixture["requestHash"]
            .as_array()
            .expect("cases")
            .iter()
            .find(|case| case["name"] == "interaction approval response")
            .expect("interaction case");
        let params = serde_json::to_string(&InteractionRespondParams {
            interaction_id: "int_1".to_owned(),
            kind: "approval".to_owned(),
            workspace_id: "ws_1".to_owned(),
            decision: "allow-once".to_owned(),
            answers: Vec::<InteractionAnswer>::new(),
        })
        .expect("params");
        assert_eq!(params, case["paramsJson"]);
    }
}
