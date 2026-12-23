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

#[derive(Debug, Deserialize)]
pub struct ConnectorResultFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub result: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
pub struct ConnectorErrorFrame {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub error: ConnectorError,
}

#[derive(Debug, Deserialize)]
pub struct ConnectorError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub details: Option<Box<RawValue>>,
}
