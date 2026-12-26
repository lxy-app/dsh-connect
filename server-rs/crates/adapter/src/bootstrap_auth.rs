use std::sync::Arc;

use async_trait::async_trait;
use dsh_connect_app::{
    CommandAuthorization, DeviceStore, PromptRevocationGate, StoredCommandError, SubmissionFence,
    SubmissionPermit,
};
use dsh_connect_domain::{DeviceId, WorkspaceId};

pub(crate) struct BootstrapAuthorization {
    catalog: Arc<dyn DeviceStore>,
    device_id: DeviceId,
    workspace_id: Option<WorkspaceId>,
    scope: &'static str,
    gate: PromptRevocationGate,
}

impl BootstrapAuthorization {
    pub fn new(
        catalog: Arc<dyn DeviceStore>,
        device_id: DeviceId,
        workspace_id: Option<WorkspaceId>,
        scope: &'static str,
        gate: PromptRevocationGate,
    ) -> Self {
        Self {
            catalog,
            device_id,
            workspace_id,
            scope,
            gate,
        }
    }
}

#[async_trait]
impl CommandAuthorization for BootstrapAuthorization {
    async fn authorize(&self) -> Result<(), StoredCommandError> {
        authorize_device(
            &self.catalog,
            &self.device_id,
            self.workspace_id.as_ref(),
            self.scope,
        )
        .await
    }
}

#[async_trait]
impl SubmissionFence for BootstrapAuthorization {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.gate.lock_submission().await;
        self.authorize().await?;
        Ok(Box::new(BootstrapPermit { _guard: guard }))
    }
}

struct BootstrapPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for BootstrapPermit {}

pub(crate) async fn authorize_device(
    catalog: &Arc<dyn DeviceStore>,
    device_id: &DeviceId,
    workspace_id: Option<&WorkspaceId>,
    scope: &str,
) -> Result<(), StoredCommandError> {
    let devices = catalog.list().await.map_err(|_| StoredCommandError {
        code: "internal_error".to_owned(),
        message: "could not load device".to_owned(),
        retryable: true,
        details: None,
    })?;
    let Some(device) = devices
        .into_iter()
        .find(|device| &device.device_id == device_id)
    else {
        return Err(StoredCommandError {
            code: "not_found".to_owned(),
            message: "device not found".to_owned(),
            retryable: false,
            details: None,
        });
    };
    if device.status == "revoked" || device.status == "waiting_desktop_authorization" {
        return Err(StoredCommandError {
            code: "forbidden".to_owned(),
            message: "device is not authorized".to_owned(),
            retryable: false,
            details: None,
        });
    }
    if !device.scopes.iter().any(|candidate| candidate == scope) {
        return Err(StoredCommandError {
            code: "forbidden".to_owned(),
            message: format!("device grant lacks scope {scope}"),
            retryable: false,
            details: None,
        });
    }
    if let Some(workspace_id) = workspace_id
        && !device
            .workspaces
            .iter()
            .any(|workspace| &workspace.id == workspace_id)
    {
        return Err(StoredCommandError {
            code: "forbidden".to_owned(),
            message: "workspace is not authorized".to_owned(),
            retryable: false,
            details: None,
        });
    }
    Ok(())
}
