use std::sync::Arc;

use dsh_connect_app::{DeviceStore, DeviceStoreError, PromptRevocationGate, RevocationRegistry};
use dsh_connect_domain::{DeviceId, UserId};

use super::ConnectorHub;

#[derive(Clone)]
pub struct ConnectorDeviceRevoker {
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    events: RevocationRegistry,
    revocation_gate: PromptRevocationGate,
}

impl ConnectorDeviceRevoker {
    pub fn new(
        store: Arc<dyn DeviceStore>,
        hub: ConnectorHub,
        events: RevocationRegistry,
        revocation_gate: PromptRevocationGate,
    ) -> Self {
        Self {
            store,
            hub,
            events,
            revocation_gate,
        }
    }

    pub async fn revoke(&self, device_id: &DeviceId) -> Result<bool, DeviceStoreError> {
        let _transition = self.hub.lock_transition().await;
        let _revocation = self.revocation_gate.lock_revocation().await;
        let revoked = self
            .store
            .revoke(device_id, time::OffsetDateTime::now_utc())
            .await?;
        if revoked {
            if let Some(transport) = self.hub.get(device_id) {
                transport.close().await;
            }
            self.events.close_desktop(device_id);
        }
        Ok(revoked)
    }

    pub async fn revoke_for_owner(
        &self,
        device_id: &DeviceId,
        owner_user_id: &UserId,
    ) -> Result<bool, DeviceStoreError> {
        let _transition = self.hub.lock_transition().await;
        let _revocation = self.revocation_gate.lock_revocation().await;
        let revoked = self
            .store
            .revoke_for_owner(device_id, owner_user_id, time::OffsetDateTime::now_utc())
            .await?;
        if revoked {
            if let Some(transport) = self.hub.get(device_id) {
                transport.close().await;
            }
            self.events.close_desktop(device_id);
        }
        Ok(revoked)
    }

    pub async fn delete(&self, device_id: &DeviceId) -> Result<bool, DeviceStoreError> {
        let _transition = self.hub.lock_transition().await;
        let _revocation = self.revocation_gate.lock_revocation().await;
        let deleted = self.store.delete(device_id).await?;
        if deleted {
            if let Some(transport) = self.hub.get(device_id) {
                transport.close().await;
            }
            self.events.close_desktop(device_id);
        }
        Ok(deleted)
    }
}
