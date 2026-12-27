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

/// Desktop-declared attachment metadata learned from a Session transcript.
///
/// Declarations never carry `sha256` or `mobile_device_id`: those belong to the
/// Server's upload/fetch state machine, and a desktop transcript must not be able
/// to forge them. Callers pass `att_` declarations; `upload` rows are never
/// created or modified through this type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentDeclaration {
    pub id: String,
    pub device_id: DeviceId,
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    pub source: String,
    pub source_seq: i64,
    pub source_index: i64,
    pub kind: String,
    pub display_name: String,
    pub mime: String,
    pub bytes: i64,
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
    /// Refreshes retention metadata after a successful mobile blob read.
    async fn touch_blob(&self, sha256: &str, now: OffsetDateTime) -> Result<(), AttachmentError>;
    async fn create_upload(
        &self,
        record: &AttachmentRecord,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    async fn get(&self, attachment_id: &str) -> Result<Option<AttachmentRecord>, AttachmentError>;
    /// Learns desktop declarations (`att_` ids supplied by the caller) while
    /// keeping Server-owned progress authoritative.
    ///
    /// Descriptive fields refresh, but existing `source = "upload"` rows are never
    /// rebound or modified (and `upload` inputs are ignored), `sha256` is never
    /// written, `ready`/`fetching` never regress, and `failed` is not overwritten
    /// by a plain `known` refresh. Once a row has a digest, `bytes` reflects the
    /// indexed blob size rather than the transcript's declared size.
    async fn learn_declarations(
        &self,
        declarations: &[AttachmentDeclaration],
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    /// Atomically moves a `known`/`failed`/`unavailable` row to `fetching`.
    /// Returns `true` only for the caller that won the transition.
    async fn begin_fetch(
        &self,
        attachment_id: &str,
        now: OffsetDateTime,
    ) -> Result<bool, AttachmentError>;
    /// Marks one attachment `ready` with its stored digest and byte length.
    async fn complete_fetch(
        &self,
        attachment_id: &str,
        sha256: &str,
        bytes: i64,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    /// Marks one attachment `failed` with a stable error code regardless of its
    /// current state.
    async fn fail_fetch(
        &self,
        attachment_id: &str,
        error_code: &str,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    /// Marks one attachment `failed` only if it is still `fetching`, so a late
    /// command failure cannot overwrite bytes already stored by another fetch.
    async fn fail_fetch_if_fetching(
        &self,
        attachment_id: &str,
        error_code: &str,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError>;
    /// Releases `fetching` rows left behind by a previous Server process back to
    /// `known` so a later download can retry them.
    async fn recover_fetches(&self, now: OffsetDateTime) -> Result<(), AttachmentError>;
}

#[derive(Debug, Error)]
pub enum AttachmentError {
    #[error("attachment storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid attachment data: {0}")]
    InvalidData(String),
    #[error("attachment not found")]
    NotFound,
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
