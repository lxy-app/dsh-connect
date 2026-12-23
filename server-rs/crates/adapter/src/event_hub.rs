use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use dsh_connect_domain::{DeviceId, SessionId};
use dsh_connect_protocol::EventFrame;
use tokio::sync::{mpsc, watch};

const EVENT_BUFFER: usize = 64;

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
            .subscriptions
            .iter()
            .filter(|(_, entry)| entry.device_id == device_id && entry.session_id == session_id)
            .map(|(id, _)| *id)
            .collect();
        for previous in previous {
            if let Some(entry) = state.subscriptions.remove(&previous) {
                entry
                    .close
                    .send_replace(Some(EventCloseReason::FollowSuperseded));
            }
        }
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
        for (id, entry) in state.subscriptions.iter_mut() {
            if entry.device_id.as_str() != event.device_id
                || entry.session_id.as_str() != event.session_id
            {
                continue;
            }
            if entry.sender.try_send(event.clone()).is_err() {
                full.push(*id);
            }
        }
        for id in full {
            if let Some(entry) = state.subscriptions.remove(&id) {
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
            if let Some(entry) = state.subscriptions.remove(&id) {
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
        state.subscriptions.remove(&self.id);
    }
}

struct State {
    closing: bool,
    next_id: u64,
    subscriptions: HashMap<u64, Entry>,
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
