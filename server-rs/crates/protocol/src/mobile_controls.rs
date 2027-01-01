use serde::{Deserialize, Deserializer, Serialize};

/// Minimum display-safe workspace identity. Desktop filesystem paths never cross this boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileWorkspaceSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scopes: Vec<String>,
}

/// Flattened workspace directory entry. `scopes` is required by mobile.schema.json and
/// always serializes as an array (never omitted and never null).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileWorkspaceView {
    pub device_id: String,
    pub device_name: String,
    pub workspace: MobileWorkspaceSummary,
    pub scopes: Vec<String>,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileWorkspaceListResponse {
    #[serde(default)]
    pub workspaces: Vec<MobileWorkspaceView>,
}

/// Strict body for `POST /v1/mobile/sessions/{sessionId}/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileCancelRequest {
    #[serde(default, deserialize_with = "null_default")]
    pub request_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub device_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub workspace_id: String,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

/// Params for read-only `session.preset.get` RPCs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionPresetGetParams {
    pub session_id: String,
    pub workspace_id: String,
}

/// Exact sequenced preset (`ready` with `standard|cordis|ptc`) or an explicit `unknown` state
/// without `agentPreset`. Unknown never implies `standard`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileSessionPresetResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub session_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub workspace_id: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub agent_preset: String,
    #[serde(default, deserialize_with = "null_default")]
    pub status: String,
}

impl MobileSessionPresetResponse {
    pub fn is_valid_for(&self, session_id: &str, workspace_id: &str) -> bool {
        if self.session_id != session_id || self.workspace_id != workspace_id {
            return false;
        }
        // `cordis` remains readable for Sessions logged before DSH 0.4.1 retired it;
        // only `standard` and `ptc` may be requested for new Sessions.
        let valid_ready = self.status == "ready"
            && matches!(self.agent_preset.as_str(), "standard" | "cordis" | "ptc");
        let valid_unknown = self.status == "unknown" && self.agent_preset.is_empty();
        valid_ready || valid_unknown
    }
}

fn null_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        MobileCancelRequest, MobileSessionPresetResponse, MobileWorkspaceListResponse,
        MobileWorkspaceSummary, MobileWorkspaceView,
    };

    #[test]
    fn workspace_scopes_follow_required_view_and_omitempty_summary() {
        let view = MobileWorkspaceView {
            device_id: "dev-1".to_owned(),
            device_name: "Desktop".to_owned(),
            workspace: MobileWorkspaceSummary {
                id: "ws-1".to_owned(),
                name: "One".to_owned(),
                scopes: Vec::new(),
            },
            scopes: Vec::new(),
            online: false,
        };
        assert_eq!(
            serde_json::to_value(view).expect("serialize view"),
            json!({
                "deviceId": "dev-1",
                "deviceName": "Desktop",
                "workspace": {"id": "ws-1", "name": "One"},
                "scopes": [],
                "online": false,
            })
        );
        assert_eq!(
            serde_json::to_value(MobileWorkspaceListResponse {
                workspaces: Vec::new()
            })
            .expect("serialize empty list"),
            json!({"workspaces": []})
        );
    }

    #[test]
    fn cancel_request_rejects_unknown_fields_and_normalizes_null_ids() {
        for raw in [
            json!({"requestId": "r1", "deviceId": "d1", "workspaceId": "w1", "extra": true}),
            json!({"requestId": "r1", "deviceId": "d1", "workspaceId": "w1", "mode": "queue"}),
            json!({"requestId": "r1", "deviceId": "d1", "workspaceId": "w1", "timeoutMs": 1.5}),
            json!({"requestId": "r1", "deviceId": "d1", "workspaceId": "w1", "timeoutMs": "15"}),
        ] {
            assert!(
                serde_json::from_value::<MobileCancelRequest>(raw).is_err(),
                "accepted invalid cancel body"
            );
        }
        let parsed: MobileCancelRequest = serde_json::from_value(json!({
            "requestId": null,
            "deviceId": null,
            "workspaceId": null,
            "timeoutMs": 0,
        }))
        .expect("null ids normalize to empty strings");
        assert!(parsed.request_id.is_empty() && parsed.device_id.is_empty());
        assert_eq!(parsed.timeout_ms, Some(0));
    }

    #[test]
    fn preset_ready_and_unknown_shapes_are_strict() {
        for value in [
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "ready", "agentPreset": "standard"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "ready", "agentPreset": "cordis"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "ready", "agentPreset": "ptc"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "unknown"}),
        ] {
            let preset: MobileSessionPresetResponse =
                serde_json::from_value(value).expect("valid preset");
            assert!(preset.is_valid_for("s1", "w1"));
        }
        for value in [
            json!({"sessionId": "s2", "workspaceId": "w1", "status": "ready", "agentPreset": "standard"}),
            json!({"sessionId": "s1", "workspaceId": "w2", "status": "unknown"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "ready"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "ready", "agentPreset": "default"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "unknown", "agentPreset": "standard"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "sequenced", "agentPreset": "standard"}),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "unknown", "extra": 1}),
        ] {
            let parsed: Result<MobileSessionPresetResponse, _> = serde_json::from_value(value);
            if let Ok(preset) = parsed {
                assert!(!preset.is_valid_for("s1", "w1"));
            }
        }
        let unknown: MobileSessionPresetResponse = serde_json::from_value(
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "unknown", "agentPreset": null}),
        )
        .expect("null agentPreset on unknown");
        assert!(unknown.is_valid_for("s1", "w1"));
        assert_eq!(
            serde_json::to_value(&unknown).expect("serialize unknown"),
            json!({"sessionId": "s1", "workspaceId": "w1", "status": "unknown"}) as Value
        );
    }
}
