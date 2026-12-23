use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, Scope, WorkspaceId};

use crate::{CommandActor, PromptAccessError};

#[async_trait]
pub trait EventAuthorizer: Send + Sync {
    async fn allow_read(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;

    async fn effective_scopes(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Vec<Scope>, PromptAccessError>;

    async fn allow_approve(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;
}
