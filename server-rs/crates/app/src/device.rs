use std::error::Error;

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, UserId, WorkspaceId};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::OffsetDateTime;

use crate::Workspace;

#[derive(Debug, Clone)]
pub struct AdminDevice {
    pub device_id: DeviceId,
    pub device_name: String,
    pub fingerprint: String,
    pub connector_version: String,
    pub owner_user_id: Option<String>,
    pub status: String,
    pub workspaces: Vec<Workspace>,
    pub scopes: Vec<String>,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
    pub last_seen_at: Option<OffsetDateTime>,
    pub has_token: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceIdentity {
    pub device_id: DeviceId,
}

#[async_trait]
pub trait DeviceStore: Send + Sync {
    async fn authenticate(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError>;

    async fn revalidate(
        &self,
        device_id: &DeviceId,
        token_hash: &str,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError>;

    async fn mark_offline(
        &self,
        device_id: &DeviceId,
        now: OffsetDateTime,
    ) -> Result<(), DeviceStoreError>;

    async fn revoke(
        &self,
        device_id: &DeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError>;

    async fn revoke_for_owner(
        &self,
        device_id: &DeviceId,
        owner_user_id: &UserId,
        now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError>;

    async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError>;

    async fn rename(
        &self,
        device_id: &DeviceId,
        device_name: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError>;

    async fn rename_for_owner(
        &self,
        device_id: &DeviceId,
        owner_user_id: &UserId,
        device_name: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError>;

    async fn delete(&self, device_id: &DeviceId) -> Result<bool, DeviceStoreError>;

    async fn workspace_names(
        &self,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Option<(String, String)>, DeviceStoreError>;
}

#[async_trait]
pub trait MobileVisibilityRevoker: Send + Sync {
    async fn set_workspace_visibility(
        &self,
        user_id: &UserId,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        visible: bool,
        now: OffsetDateTime,
    ) -> Result<(), DeviceStoreError>;
}

pub fn device_token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

#[derive(Debug, Error)]
pub enum DeviceStoreError {
    #[error("device storage operation failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid persisted device data: {0}")]
    InvalidData(String),
}

impl DeviceStoreError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }

    pub fn invalid_data(message: impl Into<String>) -> Self {
        Self::InvalidData(message.into())
    }
}
