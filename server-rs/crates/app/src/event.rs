use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, Scope, WorkspaceId};

use crate::{CommandActor, MobileActor, PromptAccessError};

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

    /// Effective scopes for several workspaces of one desktop, keyed by
    /// workspace id. The default answers one workspace at a time; the
    /// PostgreSQL implementation resolves them together so callers that
    /// authorize a whole desktop do not issue one query per workspace.
    async fn effective_scopes_for(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_ids: &[WorkspaceId],
    ) -> Result<Vec<(WorkspaceId, Vec<Scope>)>, PromptAccessError> {
        let mut resolved = Vec::with_capacity(workspace_ids.len());
        for workspace_id in workspace_ids {
            let scopes = self
                .effective_scopes(actor, device_id, workspace_id)
                .await?;
            resolved.push((workspace_id.clone(), scopes));
        }
        Ok(resolved)
    }

    /// Bootstrap evaluates the current desktop grant only. Mobile actors also
    /// require an active user and their effective owner/policy + visibility grant.
    async fn allow_approve(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;
}

#[async_trait]
pub trait SpeechAuthorizer: Send + Sync {
    /// Includes current mobile-login status in addition to effective workspace speech scope.
    async fn allow_speech(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;
}

#[async_trait]
pub trait CancelAuthorizer: Send + Sync {
    async fn allow_cancel(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;
}
