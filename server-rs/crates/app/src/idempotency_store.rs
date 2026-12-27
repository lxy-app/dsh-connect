use std::error::Error;

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use thiserror::Error;
use time::OffsetDateTime;

/// The bootstrap actor namespace is represented explicitly instead of passing empty strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum CommandActor {
    Bootstrap,
    Mobile(UserId),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IdempotencyKey {
    pub actor: CommandActor,
    pub request_id: RequestId,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredCommandError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub details: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoredOutcome {
    Success(Vec<u8>),
    Failure(StoredCommandError),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdempotencyRecord {
    pub key: IdempotencyKey,
    pub method: DurableMethod,
    pub device_id: DeviceId,
    pub request_hash: String,
    pub outcome: StoredOutcome,
    pub created_at: OffsetDateTime,
    pub completed_at: OffsetDateTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Completion {
    Completed,
    AlreadyExists,
}

/// Narrow persistence port for durable command outcomes.
///
/// Completion is an atomic first-writer-wins insert. Command execution and flight
/// coordination stay in the application/runtime layers, not inside this store.
#[async_trait]
pub trait IdempotencyStore: Send + Sync {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError>;

    async fn complete(
        &self,
        record: &IdempotencyRecord,
    ) -> Result<Completion, IdempotencyStoreError>;
}

/// Read-only projection used to restore actor-namespaced prompt ids in queue pages.
/// Keeping it separate preserves the narrow durable-command mutation port above.
#[async_trait]
pub trait PromptRequestIdStore: Send + Sync {
    async fn prompt_request_ids(
        &self,
        actor: &UserId,
        device_id: &DeviceId,
    ) -> Result<Vec<RequestId>, IdempotencyStoreError>;
}

#[derive(Debug, Error)]
pub enum IdempotencyStoreError {
    #[error("idempotency storage operation failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid persisted idempotency data: {0}")]
    InvalidData(String),
}

impl IdempotencyStoreError {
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
