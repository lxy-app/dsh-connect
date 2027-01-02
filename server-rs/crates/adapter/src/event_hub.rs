use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use dsh_connect_domain::{DeviceId, SessionId, WorkspaceId};
use dsh_connect_protocol::EventFrame;
use tokio::sync::{mpsc, watch};

const EVENT_BUFFER: usize = 64;

/// Reserved envelope `sessionId` for Server-derived catalog summary events.
///
/// This is an EventHub routing bucket only, never a DSH Session identifier and
/// never sent to Host `session.follow`.
pub const CATALOG_SESSION_ID: &str = "__catalog__";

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
    Event(Box<EventFrame>),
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
        self.subscribe_inner(device_id, session_id, true, None)
    }

    /// Subscribes to one workspace catalog summary bucket without superseding
    /// other catalog subscribers on the same desktop.
    pub fn subscribe_catalog(
        &self,
        device_id: DeviceId,
        workspace_id: WorkspaceId,
    ) -> Option<EventSubscription> {
        let session_id = SessionId::new(CATALOG_SESSION_ID).ok()?;
        let bucket_id = format!("{CATALOG_SESSION_ID}:{}", workspace_id.as_str());
        self.subscribe_inner(device_id, session_id, false, Some(bucket_id))
    }

    fn subscribe_inner(
        &self,
        device_id: DeviceId,
        session_id: SessionId,
        supersede: bool,
        bucket_id: Option<String>,
    ) -> Option<EventSubscription> {
        let (sender, receiver) = mpsc::channel(EVENT_BUFFER);
        let (close_sender, close_receiver) = watch::channel(None);
        let mut state = lock_state(&self.inner);
        if state.closing {
            return None;
        }
        let id = state.next_id;
        state.next_id += 1;
        let bucket = bucket_key(
            device_id.as_str(),
            bucket_id.as_deref().unwrap_or(session_id.as_str()),
        );
        if supersede {
            let previous: Vec<u64> = state.buckets.get(&bucket).cloned().unwrap_or_default();
            for previous in previous {
                if let Some(entry) = remove_subscription(&mut state, previous) {
                    entry
                        .close
                        .send_replace(Some(EventCloseReason::FollowSuperseded));
                }
            }
        }
        state.buckets.entry(bucket.clone()).or_default().push(id);
        state.subscriptions.insert(
            id,
            Entry {
                device_id: device_id.clone(),
                bucket,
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
        // Only matching buckets are inspected; unrelated sessions' subscribers
        // never pay for this event.
        deliver_to_bucket(&state, &key, &event, &mut full);
        if event.kind == "session.event"
            && event.workspace_id.is_some()
            && let Some(kind) =
                serde_json::from_slice::<serde_json::Value>(event.data.get().as_bytes())
                    .ok()
                    .and_then(|data| {
                        data.get("type")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                    })
            && matches!(
                kind.as_str(),
                "user/message" | "assistant/message" | "turn/end"
            )
        {
            let summary = EventFrame {
                v: event.v,
                kind_envelope: "event".to_owned(),
                event_id: format!("catalog:{}", event.seq.unwrap_or(0)),
                device_id: event.device_id.clone(),
                session_id: CATALOG_SESSION_ID.to_owned(),
                workspace_id: event.workspace_id.clone(),
                seq: event.seq,
                kind: "session.summary".to_owned(),
                occurred_at: event.occurred_at.clone(),
                data: serde_json::value::RawValue::from_string(format!("{{\"type\":{kind:?}}}"))
                    .expect("catalog summary type is valid JSON"),
            };
            let catalog_key = bucket_key(
                event.device_id.as_str(),
                &format!(
                    "{CATALOG_SESSION_ID}:{}",
                    event.workspace_id.as_deref().unwrap_or_default()
                ),
            );
            deliver_to_bucket(&state, &catalog_key, &summary, &mut full);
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
            biased;
            _ = self.close_receiver.changed() => {
                EventSignal::Closed(self.close_reason().unwrap_or(EventCloseReason::DeviceOffline))
            }
            event = self.receiver.recv() => {
                match event {
                    Some(event) => EventSignal::Event(Box::new(event)),
                    None => EventSignal::Closed(self.close_reason().unwrap_or(EventCloseReason::DeviceOffline)),
                }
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

fn deliver_to_bucket(state: &State, key: &BucketKey, event: &EventFrame, full: &mut Vec<u64>) {
    let Some(ids) = state.buckets.get(key) else {
        return;
    };
    for id in ids {
        let Some(entry) = state.subscriptions.get(id) else {
            continue;
        };
        if entry.sender.try_send(event.clone()).is_err() {
            full.push(*id);
        }
    }
}

/// Removes one subscription from both the map and its bucket, returning it.
fn remove_subscription(state: &mut State, id: u64) -> Option<Entry> {
    let entry = state.subscriptions.remove(&id)?;
    if let Some(bucket) = state.buckets.get_mut(&entry.bucket) {
        bucket.retain(|candidate| *candidate != id);
        if bucket.is_empty() {
            state.buckets.remove(&entry.bucket);
        }
    }
    Some(entry)
}

struct Entry {
    device_id: DeviceId,
    bucket: BucketKey,
    sender: mpsc::Sender<EventFrame>,
    close: watch::Sender<Option<EventCloseReason>>,
}

fn lock_state(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use dsh_connect_domain::{DeviceId, SessionId, WorkspaceId};
    use dsh_connect_protocol::EventFrame;
    use serde_json::value::RawValue;

    use super::{CATALOG_SESSION_ID, EventCloseReason, EventHub, EventSignal};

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
            workspace_id: None,
            seq: Some(seq),
            kind: "assistant.stream".to_owned(),
            occurred_at: "2026-01-01T00:00:00Z".to_owned(),
            data: RawValue::from_string("{}".to_owned()).expect("data"),
        }
    }

    fn session_event(seq: u64, kind_type: &str) -> EventFrame {
        EventFrame {
            kind: "session.event".to_owned(),
            workspace_id: Some("ws-1".to_owned()),
            seq: Some(seq),
            data: RawValue::from_string(format!(r#"{{"type":"{kind_type}"}}"#)).expect("data"),
            ..event(seq)
        }
    }

    async fn next_event(subscription: &mut super::EventSubscription) -> EventFrame {
        match tokio::time::timeout(std::time::Duration::from_millis(200), subscription.next()).await
        {
            Ok(EventSignal::Event(frame)) => *frame,
            other => panic!("expected event frame, got {other:?}"),
        }
    }

    async fn assert_no_event(subscription: &mut super::EventSubscription) {
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), subscription.next())
                .await
                .is_err(),
            "unexpected event received"
        );
    }

    #[tokio::test]
    async fn session_event_preserves_original_and_appends_catalog_summary() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let other_device = DeviceId::new("dev-2").expect("other device");
        let mut session_sub = hub
            .subscribe(device.clone(), SessionId::new("ses-1").expect("session"))
            .expect("session subscription");
        let mut catalog_sub = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("catalog subscription");
        let mut other_catalog_sub = hub
            .subscribe_catalog(other_device, WorkspaceId::new("ws-1").expect("workspace"))
            .expect("other catalog subscription");
        let mut other_workspace_sub = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-2").expect("workspace"))
            .expect("other workspace subscription");
        let mut other_session_sub = hub
            .subscribe(device.clone(), SessionId::new("ses-2").expect("session"))
            .expect("other session subscription");

        let original = session_event(7, "turn/end");
        hub.broadcast(original.clone());

        let received_original = next_event(&mut session_sub).await;
        assert_eq!(received_original.kind, "session.event");
        assert_eq!(received_original.session_id, "ses-1");
        assert_eq!(received_original.seq, Some(7));
        assert_eq!(received_original.event_id, original.event_id);
        assert_eq!(received_original.data.get(), original.data.get());

        let summary = next_event(&mut catalog_sub).await;
        assert_eq!(summary.v, 1);
        assert_eq!(summary.kind_envelope, "event");
        assert_eq!(summary.kind, "session.summary");
        assert_eq!(summary.session_id, CATALOG_SESSION_ID);
        assert_eq!(CATALOG_SESSION_ID, "__catalog__");
        assert_eq!(summary.device_id, "dev-1");
        assert_eq!(summary.seq, Some(7));
        assert_eq!(summary.event_id, "catalog:7");
        assert_eq!(summary.occurred_at, original.occurred_at);
        assert_eq!(summary.data.get(), r#"{"type":"turn/end"}"#);

        assert_no_event(&mut other_catalog_sub).await;
        assert_no_event(&mut other_workspace_sub).await;
        assert_no_event(&mut other_session_sub).await;
        assert_no_event(&mut session_sub).await;
    }

    #[tokio::test]
    async fn catalog_summary_needs_no_session_subscriber_and_ignores_other_kinds() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let mut catalog_sub = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("catalog subscription");

        // Non-session.event kinds never generate catalog summaries.
        for kind in [
            "assistant.stream",
            "session.snapshot",
            "connector.error",
            "session.summary",
        ] {
            hub.broadcast(EventFrame {
                kind: kind.to_owned(),
                ..event(1)
            });
        }
        assert_no_event(&mut catalog_sub).await;

        // Legacy Connector events without workspace routing metadata fail closed.
        hub.broadcast(EventFrame {
            workspace_id: None,
            ..session_event(1, "user/message")
        });
        assert_no_event(&mut catalog_sub).await;

        // No session subscriber exists for ses-1, yet the catalog still gets it.
        hub.broadcast(session_event(2, "user/message"));
        let summary = next_event(&mut catalog_sub).await;
        assert_eq!(summary.kind, "session.summary");
        assert_eq!(summary.session_id, CATALOG_SESSION_ID);
        assert_eq!(summary.data.get(), r#"{"type":"user/message"}"#);
    }

    #[tokio::test]
    async fn catalog_subscriptions_do_not_supersede_and_close_on_backpressure_or_offline() {
        let hub = EventHub::new();
        let device = DeviceId::new("dev-1").expect("device");
        let first = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("first catalog");
        let second = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("second catalog");
        assert_eq!(first.close_reason(), None);
        assert_eq!(second.close_reason(), None);

        for seq in 0..65 {
            hub.broadcast(session_event(seq, "turn/end"));
        }
        assert_eq!(first.close_reason(), Some(EventCloseReason::SlowConsumer));
        assert_eq!(second.close_reason(), Some(EventCloseReason::SlowConsumer));

        let hub = EventHub::new();
        let first = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("first catalog");
        let _second = hub
            .subscribe_catalog(device.clone(), WorkspaceId::new("ws-1").expect("workspace"))
            .expect("second catalog");
        assert_eq!(hub.len(), 2);
        hub.close_device(&device);
        assert_eq!(first.close_reason(), Some(EventCloseReason::DeviceOffline));
        assert!(hub.is_empty());
    }
}
