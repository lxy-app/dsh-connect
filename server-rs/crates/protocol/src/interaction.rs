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
    #[serde(rename = "fixedApproval")]
    pub fixed_approval: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionQuestionApprovalRemember {
    pub approve: String,
    pub reject: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionQuestionApproval {
    pub approve: String,
    pub reject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember: Option<InteractionQuestionApprovalRemember>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<InteractionQuestionApproval>,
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
#[serde(deny_unknown_fields)]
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
    use serde_json::json;

    use super::{
        InteractionAnswer, InteractionAudienceResponse, InteractionQuestion,
        InteractionQuestionApproval, InteractionQuestionApprovalRemember, InteractionRespondParams,
    };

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

    #[test]
    fn audience_response_always_serializes_fixed_approval_matching_golden() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../protocol/fixtures/v1/server_compat.json"
        ))
        .expect("fixture");
        let cases = fixture["goJson"].as_array().expect("goJson cases");

        for (case_name, response) in [
            (
                "interaction audience preserves numeric ttlMs",
                InteractionAudienceResponse {
                    watching: true,
                    ttl_ms: Some(600000),
                    fixed_approval: true,
                },
            ),
            (
                "interaction audience without ttl preserves fixedApproval capability",
                InteractionAudienceResponse {
                    watching: false,
                    ttl_ms: None,
                    fixed_approval: true,
                },
            ),
        ] {
            let case = cases
                .iter()
                .find(|case| case["name"] == case_name)
                .expect("audience golden case");
            let value = serde_json::to_value(&response).expect("audience value");
            assert_eq!(value, case["value"], "{case_name} value");
            assert_eq!(value["fixedApproval"], true);
            assert_eq!(
                value.get("ttlMs").is_some(),
                response.ttl_ms.is_some(),
                "ttlMs omission must follow ttl_ms only"
            );
            assert_eq!(
                crate::to_go_json(&value).expect("canonical JSON"),
                case["json"],
                "{case_name} canonical json"
            );
        }
    }

    #[test]
    fn question_without_approval_keeps_existing_serialization() {
        let question: InteractionQuestion = serde_json::from_value(json!({
            "id": "q1",
            "question": "Pick one"
        }))
        .expect("generic question");
        assert!(question.approval.is_none());
        assert_eq!(
            serde_json::to_value(&question).expect("serialize"),
            json!({"id": "q1", "question": "Pick one"})
        );
    }

    #[test]
    fn question_approval_roundtrips_with_optional_remember() {
        for input in [
            json!({
                "id": "q1",
                "question": "Allow tool?",
                "detail": "Needs file access",
                "options": [{"label": "Allow"}, {"label": "Deny"}],
                "approval": {"approve": "Allow", "reject": "Deny"}
            }),
            json!({
                "id": "q1",
                "question": "Allow tool?",
                "detail": "Needs file access",
                "options": [
                    {"label": "Always allow"},
                    {"label": "Allow"},
                    {"label": "Deny"},
                    {"label": "Always deny"}
                ],
                "approval": {
                    "approve": "Allow",
                    "reject": "Deny",
                    "remember": {"approve": "Always allow", "reject": "Always deny"}
                }
            }),
        ] {
            let question: InteractionQuestion =
                serde_json::from_value(input.clone()).expect("approval question");
            let encoded = serde_json::to_value(&question).expect("serialize");
            assert_eq!(encoded, input);
            let approval: &InteractionQuestionApproval =
                question.approval.as_ref().expect("approval metadata");
            assert_eq!(approval.approve, "Allow");
            assert_eq!(approval.reject, "Deny");
            if let Some(remember) = &approval.remember {
                let expected: InteractionQuestionApprovalRemember =
                    serde_json::from_value(input["approval"]["remember"].clone())
                        .expect("remember");
                assert_eq!(remember.approve, expected.approve);
                assert_eq!(remember.reject, expected.reject);
            } else {
                assert!(input["approval"].get("remember").is_none());
            }
        }
    }

    #[test]
    fn nested_question_and_approval_inputs_reject_unknown_fields() {
        let base = json!({
            "id": "q1",
            "question": "Allow tool?",
            "detail": "Needs file access",
            "options": [{"label": "Allow"}, {"label": "Deny"}],
            "approval": {"approve": "Allow", "reject": "Deny"}
        });

        for field in ["kind", "subject", "display", "icon", "unexpected"] {
            let mut value = base.clone();
            value["approval"][field] = json!("x");
            assert!(
                serde_json::from_value::<InteractionQuestion>(value).is_err(),
                "approval must reject field {field}"
            );
        }

        let mut remember_extra = base.clone();
        remember_extra["approval"]["remember"] =
            json!({"approve": "A", "reject": "R", "extra": true});
        assert!(serde_json::from_value::<InteractionQuestion>(remember_extra).is_err());

        let mut question_extra = base;
        question_extra["intent"] = json!({"kind": "approval"});
        assert!(serde_json::from_value::<InteractionQuestion>(question_extra).is_err());
    }

    #[test]
    fn interaction_answer_rejects_unknown_fields() {
        assert!(
            serde_json::from_value::<InteractionAnswer>(
                json!({"id": "q1", "selected": ["Allow"], "extra": 1})
            )
            .is_err()
        );
    }
}
