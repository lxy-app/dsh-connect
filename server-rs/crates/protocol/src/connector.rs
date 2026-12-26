use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::VERSION_V1;

#[derive(Debug, Deserialize)]
pub struct ConnectorHeader {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectorRequestFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub method: String,
    pub params: Option<Box<RawValue>>,
}

#[derive(Debug, Serialize)]
pub struct CommandFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub method: String,
    pub params: Box<RawValue>,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: u64,
}

impl CommandFrame {
    pub fn new(request_id: String, method: String, params: Box<RawValue>, timeout_ms: u64) -> Self {
        Self {
            v: VERSION_V1,
            kind: "command",
            request_id,
            method,
            params,
            timeout_ms,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectorResultFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub result: Box<RawValue>,
}

impl ConnectorResultFrame {
    pub fn new(request_id: String, result: Box<RawValue>) -> Self {
        Self {
            v: VERSION_V1,
            kind: "result".to_owned(),
            request_id,
            result,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectorErrorFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub error: ConnectorError,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectorError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<RawValue>>,
}
