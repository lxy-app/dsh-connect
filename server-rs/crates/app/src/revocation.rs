use std::{
    collections::HashMap,
    fmt,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};
use tokio::sync::watch;

const MAX_SUBSCRIPTIONS: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileEventIdentity {
    pub user_id: UserId,
    pub mobile_device_id: MobileDeviceId,
    pub device_id: DeviceId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevocationReason {
    MobileDeviceRevoked,
    UserAccessChanged,
    DesktopGrantsChanged,
    RegistryClosed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevocationState {
    Open,
    Closed(RevocationReason),
}

#[derive(Clone)]
pub struct RevocationRegistry {
    inner: Arc<Inner>,
}

impl fmt::Debug for RevocationRegistry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RevocationRegistry")
            .field("subscriptions", &self.len())
            .finish()
    }
}

impl RevocationRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn subscribe(&self, identity: MobileEventIdentity) -> Option<RevocationSubscription> {
        let (sender, receiver) = watch::channel(RevocationState::Open);
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let mut entries = lock_entries(&self.inner.entries);
        if self.inner.closed.load(Ordering::SeqCst) || entries.len() >= MAX_SUBSCRIPTIONS {
            return None;
        }
        entries.insert(id, Entry { identity, sender });
        Some(RevocationSubscription {
            id,
            receiver,
            inner: self.inner.clone(),
        })
    }

    pub fn close_mobile_device(&self, mobile_device_id: &MobileDeviceId) {
        self.close_matching(
            |identity| &identity.mobile_device_id == mobile_device_id,
            RevocationReason::MobileDeviceRevoked,
        );
    }

    pub fn close_user(&self, user_id: &UserId) {
        self.close_matching(
            |identity| &identity.user_id == user_id,
            RevocationReason::UserAccessChanged,
        );
    }

    pub fn close_desktop(&self, device_id: &DeviceId) {
        self.close_matching(
            |identity| &identity.device_id == device_id,
            RevocationReason::DesktopGrantsChanged,
        );
    }

    pub fn close_all(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        let entries = std::mem::take(&mut *lock_entries(&self.inner.entries));
        for (_, entry) in entries {
            entry
                .sender
                .send_replace(RevocationState::Closed(RevocationReason::RegistryClosed));
        }
    }

    pub fn len(&self) -> usize {
        lock_entries(&self.inner.entries).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn close_matching(
        &self,
        matches: impl Fn(&MobileEventIdentity) -> bool,
        reason: RevocationReason,
    ) {
        let mut entries = lock_entries(&self.inner.entries);
        let ids: Vec<u64> = entries
            .iter()
            .filter(|(_, entry)| matches(&entry.identity))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            if let Some(entry) = entries.remove(&id) {
                entry.sender.send_replace(RevocationState::Closed(reason));
            }
        }
    }
}

impl Default for RevocationRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(Inner {
                next_id: AtomicU64::new(1),
                closed: AtomicBool::new(false),
                entries: Mutex::new(HashMap::new()),
            }),
        }
    }
}

pub struct RevocationSubscription {
    id: u64,
    receiver: watch::Receiver<RevocationState>,
    inner: Arc<Inner>,
}

impl RevocationSubscription {
    pub fn state(&self) -> RevocationState {
        *self.receiver.borrow()
    }

    pub async fn wait_closed(&mut self) -> RevocationReason {
        loop {
            if let RevocationState::Closed(reason) = *self.receiver.borrow() {
                return reason;
            }
            if self.receiver.changed().await.is_err() {
                return RevocationReason::RegistryClosed;
            }
        }
    }
}

impl Drop for RevocationSubscription {
    fn drop(&mut self) {
        lock_entries(&self.inner.entries).remove(&self.id);
    }
}

struct Inner {
    next_id: AtomicU64,
    closed: AtomicBool,
    entries: Mutex<HashMap<u64, Entry>>,
}

struct Entry {
    identity: MobileEventIdentity,
    sender: watch::Sender<RevocationState>,
}

fn lock_entries(entries: &Mutex<HashMap<u64, Entry>>) -> MutexGuard<'_, HashMap<u64, Entry>> {
    entries.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use dsh_connect_domain::{DeviceId, MobileDeviceId, UserId};

    use super::{MobileEventIdentity, RevocationReason, RevocationRegistry, RevocationState};

    #[tokio::test]
    async fn revocation_closes_only_matching_subscriptions() {
        let registry = RevocationRegistry::new();
        let identity = MobileEventIdentity {
            user_id: UserId::new("usr-1").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-1").expect("mobile"),
            device_id: DeviceId::new("dev-1").expect("device"),
        };
        let mut subscription = registry.subscribe(identity.clone()).expect("subscription");
        assert_eq!(subscription.state(), RevocationState::Open);
        registry.close_mobile_device(&MobileDeviceId::new("mob-1").expect("mobile"));
        assert_eq!(
            subscription.wait_closed().await,
            RevocationReason::MobileDeviceRevoked
        );
        assert_eq!(registry.len(), 0);
    }

    #[tokio::test]
    async fn close_all_is_terminal_for_future_subscriptions() {
        let registry = RevocationRegistry::new();
        let identity = MobileEventIdentity {
            user_id: UserId::new("usr-close").expect("user"),
            mobile_device_id: MobileDeviceId::new("mob-close").expect("mobile"),
            device_id: DeviceId::new("dev-close").expect("device"),
        };
        let mut existing = registry.subscribe(identity.clone()).expect("existing");
        registry.close_all();
        assert_eq!(
            existing.wait_closed().await,
            RevocationReason::RegistryClosed
        );
        assert!(registry.subscribe(identity).is_none());
    }
}
