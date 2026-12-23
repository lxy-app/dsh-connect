use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileAttachment {
    #[serde(rename = "attachmentId", default, deserialize_with = "null_default")]
    pub attachment_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub kind: String,
    #[serde(default, deserialize_with = "null_default")]
    pub name: String,
    #[serde(default, deserialize_with = "null_default")]
    pub mime: String,
    #[serde(default, deserialize_with = "null_default")]
    pub bytes: i64,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "is_zero"
    )]
    pub width: i64,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "is_zero"
    )]
    pub height: i64,
    #[serde(default, deserialize_with = "null_default")]
    pub source: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub description: String,
    #[serde(default, deserialize_with = "null_default")]
    pub state: String,
    #[serde(
        rename = "errorCode",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub error_code: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub sha256: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub preview: String,
}

#[derive(Debug, Serialize)]
pub struct MobileAttachmentUploadResult {
    #[serde(rename = "attachmentId")]
    pub attachment_id: String,
    pub kind: String,
    pub name: String,
    pub mime: String,
    pub bytes: i64,
}

#[derive(Debug, Deserialize)]
pub struct MobilePromptAttachment {
    #[serde(rename = "attachmentId")]
    pub attachment_id: String,
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn is_zero(value: &i64) -> bool {
    *value == 0
}
