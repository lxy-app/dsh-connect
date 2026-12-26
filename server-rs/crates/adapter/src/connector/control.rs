use dsh_connect_app::{DesktopGrantError, DesktopGrantService, StoredCommandError, Workspace};
use dsh_connect_domain::{DeviceId, Scope, WorkspaceId};
use dsh_connect_protocol::{
    ConnectorRequestFrame, InteractionAudienceParams, PairUpdateGrantsParams,
};
use serde::Serialize;
use serde_json::value::RawValue;

use crate::{bootstrap::bootstrap_device_json, interactions::InteractionService};

#[derive(Clone)]
pub struct ConnectorControlService {
    grants: DesktopGrantService,
    interactions: InteractionService,
}

impl ConnectorControlService {
    pub fn new(grants: DesktopGrantService, interactions: InteractionService) -> Self {
        Self {
            grants,
            interactions,
        }
    }

    pub async fn execute(
        &self,
        device_id: &DeviceId,
        request: ConnectorRequestFrame,
    ) -> Result<Box<RawValue>, StoredCommandError> {
        match request.method.as_str() {
            "pair.updateGrants" => self.update_grants(device_id, request.params).await,
            "interaction.audience" => self.audience(device_id, request.params).await,
            _ => Err(control_error(
                "method_not_supported",
                "unsupported Connector request method",
                false,
            )),
        }
    }

    async fn update_grants(
        &self,
        device_id: &DeviceId,
        params: Option<Box<RawValue>>,
    ) -> Result<Box<RawValue>, StoredCommandError> {
        let params: PairUpdateGrantsParams = decode_params(params)?;
        let workspaces = params
            .workspaces
            .into_iter()
            .map(|workspace| {
                Ok(Workspace {
                    id: WorkspaceId::new(workspace.id).map_err(|_| {
                        control_error("invalid_request", "invalid workspaces or scopes", false)
                    })?,
                    name: workspace.name,
                    path: workspace.path,
                    mobile_visible: workspace.mobile_visible,
                })
            })
            .collect::<Result<Vec<_>, StoredCommandError>>()?;
        let scopes = params
            .scopes
            .into_iter()
            .map(|scope| {
                scope.parse::<Scope>().map_err(|_| {
                    control_error("invalid_request", "invalid workspaces or scopes", false)
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let device = self
            .grants
            .update_grants(device_id, workspaces, scopes)
            .await
            .map_err(|error| match error {
                DesktopGrantError::InvalidGrants => {
                    control_error("invalid_request", "invalid workspaces or scopes", false)
                }
                DesktopGrantError::NotFound => {
                    control_error("not_found", "desktop device not found", false)
                }
                DesktopGrantError::Forbidden => {
                    control_error("forbidden", "desktop device cannot update grants", false)
                }
                DesktopGrantError::Storage(_) => {
                    control_error("internal_error", "could not update desktop grants", true)
                }
            })?;
        encode_result(bootstrap_device_json(&device))
    }

    async fn audience(
        &self,
        device_id: &DeviceId,
        params: Option<Box<RawValue>>,
    ) -> Result<Box<RawValue>, StoredCommandError> {
        let params: InteractionAudienceParams = decode_params(params)?;
        let workspace_id = WorkspaceId::new(params.workspace_id)
            .map_err(|_| control_error("invalid_request", "workspaceId is required", false))?;
        let response = self.interactions.audience(device_id, &workspace_id).await?;
        encode_result(response)
    }
}

fn decode_params<T: serde::de::DeserializeOwned>(
    params: Option<Box<RawValue>>,
) -> Result<T, StoredCommandError> {
    params
        .as_deref()
        .ok_or_else(|| control_error("invalid_request", "request params are required", false))
        .and_then(|params| {
            serde_json::from_str(params.get())
                .map_err(|_| control_error("invalid_request", "invalid request params", false))
        })
}

fn encode_result(value: impl Serialize) -> Result<Box<RawValue>, StoredCommandError> {
    let value = serde_json::to_string(&value)
        .map_err(|_| control_error("internal_error", "could not encode control result", true))?;
    RawValue::from_string(value)
        .map_err(|_| control_error("internal_error", "could not encode control result", true))
}

fn control_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}
