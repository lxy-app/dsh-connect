use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;

/// Categories accepted by Host message feedback (`mobile.schema.json`).
pub const MOBILE_FEEDBACK_CATEGORIES: [&str; 7] = [
    "task-result",
    "instruction-following",
    "product-interaction",
    "service-stability",
    "resource-cost",
    "security-privacy-permission",
    "other",
];

pub fn is_mobile_feedback_category(value: &str) -> bool {
    MOBILE_FEEDBACK_CATEGORIES.contains(&value)
}

/// Current per-message feedback stored in the Host Session Log (`MobileMessageFeedback`).
///
/// Deserialization mirrors Go `json.Unmarshal` zero values for omitted/`null` fields;
/// callers still run semantic validation before returning it to Mobile.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileMessageFeedback {
    #[serde(rename = "messageId", default, deserialize_with = "null_default")]
    pub message_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub rating: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub note: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub category: String,
    #[serde(default, deserialize_with = "null_default")]
    pub version: String,
    #[serde(rename = "createdAt", default, deserialize_with = "null_default")]
    pub created_at: i64,
    #[serde(rename = "updatedAt", default, deserialize_with = "null_default")]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileMessageFeedbackListResponse {
    /// Required and non-null, matching Go's `response.Items == nil` rejection.
    pub items: Vec<MobileMessageFeedback>,
}

/// Strict REST PUT body (`MobileMessageFeedbackPutRequest`).
///
/// `category`, `note` and `ifVersion` keep raw JSON presence so `None` means omitted
/// while `Some(raw)` with `raw.get() == "null"` is an explicit JSON `null`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileMessageFeedbackPutRequest {
    #[serde(rename = "requestId", default, deserialize_with = "null_default")]
    pub request_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub rating: String,
    #[serde(
        default,
        deserialize_with = "deserialize_present_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub category: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "deserialize_present_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<Box<RawValue>>,
    #[serde(
        rename = "ifVersion",
        default,
        deserialize_with = "deserialize_present_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub if_version: Option<Box<RawValue>>,
}

/// Strict REST DELETE body (`MobileMessageFeedbackDeleteRequest`).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileMessageFeedbackDeleteRequest {
    #[serde(rename = "requestId", default, deserialize_with = "null_default")]
    pub request_id: String,
    #[serde(
        rename = "ifVersion",
        default,
        deserialize_with = "deserialize_present_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub if_version: Option<Box<RawValue>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileMessageFeedbackDeleteResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub absent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SessionFeedbackListParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SessionFeedbackPutParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    pub rating: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Always serialized; `None` is explicit `"ifVersion": null` (Go pointer without `omitempty`).
    #[serde(rename = "ifVersion", default)]
    pub if_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SessionFeedbackDeleteParams {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "ifVersion")]
    pub if_version: String,
}

fn deserialize_present_raw<'de, D>(deserializer: D) -> Result<Option<Box<RawValue>>, D::Error>
where
    D: Deserializer<'de>,
{
    Box::<RawValue>::deserialize(deserializer).map(Some)
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        MobileMessageFeedback, MobileMessageFeedbackDeleteRequest,
        MobileMessageFeedbackDeleteResponse, MobileMessageFeedbackListResponse,
        MobileMessageFeedbackPutRequest, SessionFeedbackDeleteParams, SessionFeedbackPutParams,
    };

    #[test]
    fn put_distinguishes_omitted_and_explicit_null_raw_fields() {
        let omitted: MobileMessageFeedbackPutRequest = serde_json::from_value(json!({
            "requestId": "r1",
            "rating": "positive"
        }))
        .expect("ifVersion missing decodes to None presence");
        assert!(omitted.if_version.is_none());
        assert!(omitted.category.is_none());
        assert!(omitted.note.is_none());

        let explicit: MobileMessageFeedbackPutRequest =
            serde_json::from_str(r#"{"requestId":"r1","rating":"positive","ifVersion":   null }"#)
                .expect("whitespace-padded null is preserved");
        let raw = explicit.if_version.expect("explicit ifVersion key present");
        assert_eq!(raw.get().trim(), "null");

        let category_null: MobileMessageFeedbackPutRequest = serde_json::from_value(json!({
            "requestId": "r1",
            "rating": "positive",
            "category": null,
            "note": null,
            "ifVersion": "v1"
        }))
        .expect("raw null decodes");
        assert_eq!(
            category_null.category.as_ref().map(|raw| raw.get()),
            Some("null")
        );
        assert_eq!(
            category_null.note.as_ref().map(|raw| raw.get()),
            Some("null")
        );
        assert_eq!(
            category_null.if_version.as_ref().map(|raw| raw.get()),
            Some(r#""v1""#)
        );

        let non_string: MobileMessageFeedbackPutRequest = serde_json::from_value(json!({
            "requestId": "r1",
            "rating": "positive",
            "ifVersion": 1
        }))
        .expect("numeric ifVersion is retained for semantic rejection");
        assert_eq!(
            non_string.if_version.as_ref().map(|raw| raw.get()),
            Some("1")
        );
    }

    #[test]
    fn rest_bodies_reject_unknown_fields_and_trailing_json() {
        assert!(
            serde_json::from_value::<MobileMessageFeedbackPutRequest>(json!({
                "requestId": "r",
                "rating": "positive",
                "ifVersion": null,
                "deviceId": "d"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_str::<MobileMessageFeedbackPutRequest>(
                r#"{"requestId":"r","rating":"positive","ifVersion":null} {}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileMessageFeedbackDeleteRequest>(json!({
                "requestId": "r",
                "ifVersion": "v",
                "rating": "positive"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileMessageFeedbackDeleteRequest>(json!({
                "requestId": "r",
                "ifVersion": null
            }))
            .is_ok()
        );
        assert!(
            serde_json::from_value::<MobileMessageFeedbackDeleteRequest>(json!({
                "requestId": "r"
            }))
            .is_ok()
        );
    }

    #[test]
    fn command_params_match_go_omitempty_and_required_null() {
        let create = SessionFeedbackPutParams {
            session_id: "sess-1".to_owned(),
            workspace_id: "ws-1".to_owned(),
            message_id: "msg-1".to_owned(),
            rating: "negative".to_owned(),
            category: None,
            note: None,
            if_version: None,
        };
        assert_eq!(
            serde_json::to_value(&create).expect("serialize create params"),
            json!({
                "sessionId": "sess-1",
                "workspaceId": "ws-1",
                "messageId": "msg-1",
                "rating": "negative",
                "ifVersion": null
            })
        );

        let replace = SessionFeedbackPutParams {
            rating: "positive".to_owned(),
            category: Some("other".to_owned()),
            note: Some("遗漏了用户约束".to_owned()),
            if_version: Some("version-1".to_owned()),
            ..create
        };
        assert_eq!(
            serde_json::to_value(&replace).expect("serialize replace params"),
            json!({
                "sessionId": "sess-1",
                "workspaceId": "ws-1",
                "messageId": "msg-1",
                "rating": "positive",
                "category": "other",
                "note": "遗漏了用户约束",
                "ifVersion": "version-1"
            })
        );

        let delete = SessionFeedbackDeleteParams {
            session_id: "sess-1".to_owned(),
            workspace_id: "ws-1".to_owned(),
            message_id: "msg-1".to_owned(),
            if_version: "version-1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&delete).expect("serialize delete params"),
            json!({
                "sessionId": "sess-1",
                "workspaceId": "ws-1",
                "messageId": "msg-1",
                "ifVersion": "version-1"
            })
        );
    }

    #[test]
    fn desktop_responses_enforce_strict_shape_and_go_omitempty() {
        assert!(serde_json::from_value::<MobileMessageFeedbackListResponse>(json!({})).is_err());
        assert!(
            serde_json::from_value::<MobileMessageFeedbackListResponse>(json!({"items": null}))
                .is_err()
        );
        let empty: MobileMessageFeedbackListResponse =
            serde_json::from_value(json!({"items": []})).expect("empty items");
        assert_eq!(
            serde_json::to_value(&empty).expect("serialize list"),
            json!({"items": []})
        );

        let extra = json!({
            "messageId": "m1",
            "rating": "positive",
            "version": "v1",
            "createdAt": 1,
            "updatedAt": 1,
            "sessionId": "sess-1"
        });
        assert!(serde_json::from_value::<MobileMessageFeedback>(extra).is_err());

        let minimal: MobileMessageFeedback = serde_json::from_value(json!({
            "messageId": "m1",
            "rating": "positive",
            "note": null,
            "version": "v1",
            "createdAt": 1,
            "updatedAt": 2
        }))
        .expect("null note defaults like Go");
        assert_eq!(
            serde_json::to_value(&minimal).expect("serialize minimal item"),
            json!({
                "messageId": "m1",
                "rating": "positive",
                "version": "v1",
                "createdAt": 1,
                "updatedAt": 2
            })
        );

        let absent: MobileMessageFeedbackDeleteResponse =
            serde_json::from_value(json!({"absent": true})).expect("absent true");
        assert_eq!(
            serde_json::to_value(&absent).expect("serialize delete response"),
            json!({"absent": true})
        );
        assert!(serde_json::from_value::<MobileMessageFeedbackDeleteResponse>(json!({})).is_ok());
    }
}
