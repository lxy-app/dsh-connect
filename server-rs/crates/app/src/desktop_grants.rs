use std::{error::Error, sync::Arc};

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, Scope};
use thiserror::Error;
use time::OffsetDateTime;

use crate::{AdminDevice, Workspace, validate_grants};

#[async_trait]
pub trait DesktopGrantStore: Send + Sync {
    async fn update_grants(
        &self,
        device_id: &DeviceId,
        workspaces: &[Workspace],
        scopes: &[Scope],
        now: OffsetDateTime,
    ) -> Result<AdminDevice, DesktopGrantError>;
}

#[derive(Clone)]
pub struct DesktopGrantService {
    store: Arc<dyn DesktopGrantStore>,
}

impl DesktopGrantService {
    pub fn new(store: Arc<dyn DesktopGrantStore>) -> Self {
        Self { store }
    }

    pub async fn update_grants(
        &self,
        device_id: &DeviceId,
        workspaces: Vec<Workspace>,
        scopes: Vec<Scope>,
    ) -> Result<AdminDevice, DesktopGrantError> {
        validate_grants(&workspaces, &scopes).map_err(|_| DesktopGrantError::InvalidGrants)?;
        self.store
            .update_grants(device_id, &workspaces, &scopes, OffsetDateTime::now_utc())
            .await
    }
}

#[derive(Debug, Error)]
pub enum DesktopGrantError {
    #[error("workspaces and scopes must be unique, valid, and non-empty")]
    InvalidGrants,
    #[error("desktop device not found")]
    NotFound,
    #[error("desktop device cannot update grants")]
    Forbidden,
    #[error("desktop grant storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl DesktopGrantError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}
