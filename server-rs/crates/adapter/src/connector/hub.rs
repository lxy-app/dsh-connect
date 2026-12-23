use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use dsh_connect_app::{CommandTransport, CommandTransportProvider};
use dsh_connect_domain::DeviceId;
use thiserror::Error;

use super::ConnectorTransport;

#[derive(Clone)]
pub struct ConnectorHub {
    inner: Arc<Mutex<HubState>>,
    transition: Arc<tokio::sync::Mutex<()>>,
}

impl fmt::Debug for ConnectorHub {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ConnectorHub")
            .field("devices", &self.len())
            .finish_non_exhaustive()
    }
}

impl ConnectorHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Serializes credential/presence transitions without holding the short map lock across await.
    pub async fn lock_transition(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.transition.clone().lock_owned().await
    }

    pub async fn register(
        &self,
        transport: ConnectorTransport,
    ) -> Result<HubRegistration, HubError> {
        let device_id = transport.shared.device_id.clone();
        let (registration, previous) = {
            let mut state = lock_state(&self.inner);
            if state.closing {
                return Err(HubError);
            }
            let generation = state.next_generation;
            state.next_generation += 1;
            let previous = state.devices.insert(
                device_id.clone(),
                HubEntry {
                    generation,
                    transport,
                },
            );
            (
                HubRegistration {
                    device_id,
                    generation,
                },
                previous,
            )
        };
        if let Some(previous) = previous {
            previous.transport.close().await;
        }
        Ok(registration)
    }

    pub fn get(&self, device_id: &DeviceId) -> Option<ConnectorTransport> {
        lock_state(&self.inner)
            .devices
            .get(device_id)
            .map(|entry| entry.transport.clone())
    }

    /// Only the current generation may remove presence and clear device-scoped state.
    pub fn unregister(&self, registration: &HubRegistration) -> bool {
        let mut state = lock_state(&self.inner);
        if state
            .devices
            .get(&registration.device_id)
            .is_some_and(|entry| entry.generation == registration.generation)
        {
            state.devices.remove(&registration.device_id);
            return true;
        }
        false
    }

    pub async fn close_all(&self) {
        let _transition = self.transition.lock().await;
        let connections = {
            let mut state = lock_state(&self.inner);
            state.closing = true;
            state
                .devices
                .drain()
                .map(|(_, entry)| entry.transport)
                .collect::<Vec<_>>()
        };
        for transport in connections {
            transport.close().await;
        }
    }

    pub fn len(&self) -> usize {
        lock_state(&self.inner).devices.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl Default for ConnectorHub {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HubState {
                closing: false,
                next_generation: 1,
                devices: HashMap::new(),
            })),
            transition: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

impl CommandTransportProvider for ConnectorHub {
    fn transport_for(&self, device_id: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
        self.get(device_id)
            .map(|transport| Arc::new(transport) as Arc<dyn CommandTransport>)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubRegistration {
    pub device_id: DeviceId,
    pub generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("Connector Hub is shutting down")]
pub struct HubError;

struct HubState {
    closing: bool,
    next_generation: u64,
    devices: HashMap<DeviceId, HubEntry>,
}

struct HubEntry {
    generation: u64,
    transport: ConnectorTransport,
}

fn lock_state(state: &Mutex<HubState>) -> MutexGuard<'_, HubState> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}
