use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use dsh_connect_domain::{DeviceId, SessionId};
use dsh_connect_protocol::EventFrame;
use tokio::sync::{mpsc, watch};

const EVENT_BUFFER: usize = 64;

/// Bucket key: one live session stream per (desktop, session) group.
type BucketKey = (String, String);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventCloseReason {
    FollowSuperseded,
    SlowConsumer,
    DeviceOffline,
    ServerShutdown,
}

#[derive(Debug)]
pub enum EventSignal {
    Event(EventFrame),
    Closed(EventCloseReason),
}

#[derive(Clone)]
pub struct EventHub {
    inner: Arc<Mutex<State>>,
}

impl fmt::Debug for EventHub {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EventHub")
            .field("subscriptions", &self.len())
            .finish()
    }
}

impl EventHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn subscribe(
        &self,
        device_id: DeviceId,
        session_id: SessionId,
    ) -> Option<EventSubscription> {
        let (sender, receiver) = mpsc::channel(EVENT_BUFFER);
        let (close_sender, close_receiver) = watch::channel(None);
        let mut state = lock_state(&self.inner);
        if state.closing {
            return None;
        }
        let id = state.next_id;
        state.next_id += 1;
        let previous: Vec<u64> = state
            .buckets
            .get(&bucket_key(device_id.as_str(), session_id.as_str()))
            .cloned()
            .unwrap_or_default();
        for previous in previous {
            if let Some(entry) = remove_subscription(&mut state, previous) {
                entry
                    .close
                    .send_replace(Some(EventCloseReason::FollowSuperseded));
            }
        }
        state
            .buckets
            .entry(bucket_key(device_id.as_str(), session_id.as_str()))
            .or_default()
            .push(id);
        state.subscriptions.insert(
            id,
            Entry {
                device_id: device_id.clone(),
                session_id: session_id.clone(),
                sender,
                close: close_sender,
            },
        );
        Some(EventSubscription {
            id,
            receiver,
            close_receiver,
            inner: self.inner.clone(),
        })
    }

    pub fn broadcast(&self, event: EventFrame) {
        let mut state = lock_state(&self.inner);
        let mut full = Vec::new();
        let key = bucket_key(event.device_id.as_str(), event.session_id.as_str());
        // Only the matching session bucket is inspected; other sessions'
        // subscribers never pay for this event.
        let Some(ids) = state.buckets.get(&key).cloned() else {
            return;
        };
        for id in ids {
            let Some(entry) = state.subscriptions.get(&id) else {
                continue;
            };
            if entry.sender.try_send(event.clone()).is_err() {
                full.push(id);
            }
        }
        for id in full {
            if let Some(entry) = remove_subscription(&mut state, id) {
                entry
                    .close
                    .send_replace(Some(EventCloseReason::SlowConsumer));
            }
        }
    }

    pub fn close_device(&self, device_id: &DeviceId) {
        let mut state = lock_state(&self.inner);
        let ids: Vec<u64> = state
            .subscriptions
            .iter()
            .filter(|(_, entry)| &entry.device_id == device_id)
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            if let Some(entry) = remove_subscription(&mut state, id) {
                entry
                    .close
                    .send_replace(Some(EventCloseReason::DeviceOffline));
            }
        }
    }

    pub fn close_all(&self) {
        let mut state = lock_state(&self.inner);
        state.closing = true;
        for (_, entry) in state.subscriptions.drain() {
            entry
                .close
                .send_replace(Some(EventCloseReason::ServerShutdown));
        }
    }

    pub fn len(&self) -> usize {
        lock_state(&self.inner).subscriptions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl Default for EventHub {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(State {
                closing: false,
                next_id: 1,
                subscriptions: HashMap::new(),
                buckets: HashMap::new(),
            })),
        }
    }
}

pub struct EventSubscription {
    id: u64,
    receiver: mpsc::Receiver<EventFrame>,
    close_receiver: watch::Receiver<Option<EventCloseReason>>,
    inner: Arc<Mutex<State>>,
}

impl EventSubscription {
    pub fn close_reason(&self) -> Option<EventCloseReason> {
        *self.close_receiver.borrow()
    }

    pub async fn wait_closed(&self) -> EventCloseReason {
        let mut receiver = self.close_receiver.clone();
        loop {
            if let Some(reason) = *receiver.borrow() {
                return reason;
            }
            if receiver.changed().await.is_err() {
                return EventCloseReason::DeviceOffline;
            }
        }
    }

    pub async fn next(&mut self) -> EventSignal {
        if let Some(reason) = self.close_reason() {
            return EventSignal::Closed(reason);
        }
        tokio::select! {
            event = self.receiver.recv() => {
                match event {
                    Some(event) => EventSignal::Event(event),
                    None => EventSignal::Closed(self.close_reason().unwrap_or(EventCloseReason::DeviceOffline)),
                }
            }
            _ = self.close_receiver.changed() => {
                EventSignal::Closed(self.close_reason().unwrap_or(EventCloseReason::DeviceOffline))
            }
        }
    }
}

impl Drop for EventSubscription {
    fn drop(&mut self) {
        let mut state = lock_state(&self.inner);
        remove_subscription(&mut state, self.id);
    }
}

struct State {
    closing: bool,
    next_id: u64,
    subscriptions: HashMap<u64, Entry>,
    /// Index from (device, session) to the subscription ids in that bucket.
    /// Kept in sync with `subscriptions` by `remove_subscription`.
    buckets: HashMap<BucketKey, Vec<u64>>,
}

fn bucket_key(device_id: &str, session_id: &str) -> BucketKey {
    (device_id.to_owned(), session_id.to_owned())
}

/// Removes one subscription from both the map and its bucket, returning it.
fn remove_subscription(state: &mut State, id: u64) -> Option<Entry> {
    let entry = state.subscriptions.remove(&id)?;
    let key = bucket_key(entry.device_id.as_str(), entry.session_id.as_str());
    if let Some(bucket) = state.buckets.get_mut(&key) {
        bucket.retain(|candidate| *candidate != id);
        if bucket.is_empty() {
            state.buckets.remove(&key);
        }
    }
    Some(entry)
}

struct Entry {
    device_id: DeviceId,
    session_id: SessionId,
    sender: mpsc::Sender<EventFrame>,
    close: watch::Sender<Option<EventCloseReason>>,
}

fn lock_state(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use dsh_connect_domain::{DeviceId, SessionId};
    use dsh_connect_protocol::EventFrame;
    use serde_json::value::RawValue;

    use super::{EventCloseReason, EventHub};

    #[test]
    fn replacement_and_slow_consumer_close_the_exact_subscription() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let session = SessionId::new("ses-1").expect("session");
        let first = hub
            .subscribe(device.clone(), session.clone())
            .expect("first");
        let _second = hub
            .subscribe(device.clone(), session.clone())
            .expect("second");
        assert_eq!(
            first.close_reason(),
            Some(EventCloseReason::FollowSuperseded)
        );
        for seq in 0..65 {
            hub.broadcast(event(seq));
        }
        assert_eq!(hub.len(), 0);
    }

    #[test]
    fn device_disconnect_closes_only_device_subscriptions() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let subscription = hub
            .subscribe(device.clone(), SessionId::new("ses-1").expect("session"))
            .expect("subscription");
        hub.close_device(&device);
        assert_eq!(
            subscription.close_reason(),
            Some(EventCloseReason::DeviceOffline)
        );
    }

    #[tokio::test]
    async fn buckets_route_events_only_to_the_matching_session() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let first_session = SessionId::new("ses-1").expect("session");
        let second_session = SessionId::new("ses-2").expect("session");
        let mut first = hub
            .subscribe(device.clone(), first_session.clone())
            .expect("first");
        let mut second = hub
            .subscribe(device.clone(), second_session.clone())
            .expect("second");
        assert_eq!(hub.len(), 2);

        // An event for ses-1 must never reach the ses-2 subscription.
        hub.broadcast(event(1));
        assert!(matches!(first.next().await, super::EventSignal::Event(_)));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), second.next())
                .await
                .is_err()
        );

        // Dropping a subscription removes its bucket entry; the remaining
        // subscription keeps receiving and the hub only tracks one.
        drop(second);
        assert_eq!(hub.len(), 1);
        hub.broadcast(event(2));
        assert!(matches!(first.next().await, super::EventSignal::Event(_)));
    }

    fn event(seq: u64) -> EventFrame {
        EventFrame {
            v: 1,
            kind_envelope: "event".to_owned(),
            event_id: format!("event-{seq}"),
            device_id: "dev-1".to_owned(),
            session_id: "ses-1".to_owned(),
            seq: Some(seq),
            kind: "assistant.stream".to_owned(),
            occurred_at: "2026-01-01T00:00:00Z".to_owned(),
            data: RawValue::from_string("{}".to_owned()).expect("data"),
        }
    }
}
