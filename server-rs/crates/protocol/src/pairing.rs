use serde::{Deserialize, Serialize};

use crate::VERSION_V1;

#[derive(Debug, Deserialize)]
pub struct PairStart {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "pairingCode")]
    pub pairing_code: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
    #[serde(rename = "connectorVersion")]
    pub connector_version: String,
}

#[derive(Debug, Serialize)]
pub struct PairChallenge {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    pub fingerprint: String,
    #[serde(rename = "ownerAccount", skip_serializing_if = "Option::is_none")]
    pub owner_account: Option<String>,
    #[serde(rename = "pairingToken")]
    pub pairing_token: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

impl PairChallenge {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        request_id: String,
        device_id: String,
        fingerprint: String,
        owner_account: Option<String>,
        pairing_token: String,
        expires_at: String,
    ) -> Self {
        Self {
            v: VERSION_V1,
            kind: "pair.challenge",
            request_id,
            device_id,
            fingerprint,
            owner_account,
            pairing_token,
            expires_at,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairWorkspace {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(rename = "mobileVisible")]
    pub mobile_visible: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairUpdateGrantsParams {
    pub workspaces: Vec<PairWorkspace>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct PairAuthorize {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "pairingToken")]
    pub pairing_token: String,
    pub workspaces: Vec<PairWorkspace>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct PairComplete {
    pub v: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "deviceToken")]
    pub device_token: String,
    pub fingerprint: String,
}

impl PairComplete {
    pub fn new(
        request_id: String,
        device_id: String,
        device_token: String,
        fingerprint: String,
    ) -> Self {
        Self {
            v: VERSION_V1,
            kind: "pair.complete",
            request_id,
            device_id,
            device_token,
            fingerprint,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct DesktopCodeResponse {
    pub code: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
    #[serde(rename = "serverUrl")]
    pub server_url: String,
}
