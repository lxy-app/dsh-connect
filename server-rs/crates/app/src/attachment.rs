use std::error::Error;

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, MobileDeviceId, SessionId, WorkspaceId};
use thiserror::Error;
use time::OffsetDateTime;

#[derive(Debug, Clone)]
pub struct AttachmentBlob {
    pub sha256: String,
    pub mime: String,
    pub bytes: i64,
    pub storage_path: String,
    pub created_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct AttachmentRecord {
    pub id: String,
    pub device_id: DeviceId,
    pub mobile_device_id: Option<MobileDeviceId>,
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    pub source: String,
    pub kind: String,
    pub display_name: String,
    pub mime: String,
    pub bytes: i64,
    pub sha256: Option<String>,
    pub description: Option<String>,
    pub state: String,
    pub error_code: Option<String>,
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentPart {
    pub attachment_id: String,
    pub kind: String,
    pub name: String,
    pub mime: String,
}

#[async_trait]
pub trait AttachmentStore: Send + Sync {
    async fn put_blob(&self, blob: &AttachmentBlob) -> Result<(), AttachmentError>;
    async fn create_upload(
        &self,
        record: &AttachmentRecord,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    async fn get(&self, attachment_id: &str) -> Result<Option<AttachmentRecord>, AttachmentError>;
}

#[derive(Debug, Error)]
pub enum AttachmentError {
    #[error("attachment storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid attachment data: {0}")]
    InvalidData(String),
}

impl AttachmentError {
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
