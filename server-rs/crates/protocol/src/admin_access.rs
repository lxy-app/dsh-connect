use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessPreviewWorkspace {
    pub id: String,
    pub name: String,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessPreviewDesktop {
    pub device_id: String,
    pub device_name: String,
    pub online: bool,
    pub workspaces: Vec<AccessPreviewWorkspace>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessPreviewResponse {
    pub user_id: String,
    pub policy_ids: Vec<String>,
    pub desktops: Vec<AccessPreviewDesktop>,
}

/// Exact desktop-submitted release plus its review lifecycle, using the v1
/// `ExpertRelease` JSON field names and omitting empty optional fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpertRelease {
    pub release_id: String,
    pub expert_id: String,
    pub version: String,
    pub sha256: String,
    pub status: String,
    pub revision: i64,
    pub manifest_json: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted_by_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub withdrawn_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub withdrawn_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub withdraw_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminExpertSubmissionListResponse {
    pub submissions: Vec<ExpertRelease>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{AdminExpertSubmissionListResponse, ExpertRelease};

    #[test]
    fn empty_submission_list_is_an_array_not_null() {
        let response = AdminExpertSubmissionListResponse {
            submissions: Vec::new(),
        };
        assert_eq!(
            serde_json::to_value(&response).expect("serialize"),
            json!({"submissions": []})
        );
    }

    #[test]
    fn optional_expert_fields_follow_go_omitempty() {
        let release = ExpertRelease {
            release_id: "rel_1".to_owned(),
            expert_id: "exp_1".to_owned(),
            version: "v1".to_owned(),
            sha256: "a".repeat(64),
            status: "submitted".to_owned(),
            revision: 1,
            manifest_json: "{\"exact\":true}".to_owned(),
            created_at: "2026-12-26T00:00:00Z".to_owned(),
            updated_at: "2026-12-26T00:00:00Z".to_owned(),
            submitted_by_device_id: None,
            submission_request_id: None,
            reviewed_by: None,
            reviewed_at: None,
            review_reason: None,
            withdrawn_by: None,
            withdrawn_at: None,
            withdraw_reason: None,
        };
        let value = serde_json::to_value(&release).expect("serialize");
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 9);
        assert_eq!(object["manifestJson"], json!("{\"exact\":true}"));
        assert!(object.get("reviewedAt").is_none());
        assert!(object.get("submittedByDeviceId").is_none());
        assert!(object.get("reviewReason").is_none());
    }
}
