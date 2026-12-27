//! Durable command lifecycle sidecar port (`durable_command_states`).
//!
//! Deployment assumption: the current Rust Server is a **single writer / single
//! instance per database**. Running multiple Rust writers concurrently against
//! the same database is unsupported. `owner_instance_id` identifies the process
//! instance that claimed a non-terminal row so that instance can clean up its own
//! proven `NotSubmitted` rows; it is **not** a distributed lease (no heartbeat, no
//! lease expiry, no multi-writer failover guarantee). Startup sweep of leftover
//! non-terminal rows is wired by the server composition root before serving.
//!
//! Recovery contract: this protocol never claims exactly-once execution. Both
//! `started` and `submitted` are non-terminal and MUST be treated as possibly
//! written when orphaned (no live flight in this process); recovery never
//! re-invokes transport for them and instead records `outcome_unknown` in
//! `idempotency_records`. Only `completed` and `outcome_unknown` are terminal
//! sidecar states, and terminal outcomes always replay from `idempotency_records`.

use std::{collections::HashMap, str::FromStr, sync::Mutex, sync::MutexGuard, sync::PoisonError};

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, DurableMethod};
use time::OffsetDateTime;

use crate::{CommandActor, IdempotencyKey, IdempotencyStoreError};

const MAX_LIST_LIMIT: i64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DurableCommandState {
    Started,
    Submitted,
    Completed,
    OutcomeUnknown,
}

impl DurableCommandState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Submitted => "submitted",
            Self::Completed => "completed",
            Self::OutcomeUnknown => "outcome_unknown",
        }
    }

    /// `started` and `submitted` are non-terminal and never prove not-submitted.
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::OutcomeUnknown)
    }
}

impl FromStr for DurableCommandState {
    type Err = IdempotencyStoreError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "started" => Ok(Self::Started),
            "submitted" => Ok(Self::Submitted),
            "completed" => Ok(Self::Completed),
            "outcome_unknown" => Ok(Self::OutcomeUnknown),
            _ => Err(IdempotencyStoreError::invalid_data(format!(
                "unknown durable command state: {value}"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DurableCommandRecord {
    pub key: IdempotencyKey,
    pub method: DurableMethod,
    pub device_id: DeviceId,
    pub request_hash: String,
    pub wire_request_id: String,
    pub state: DurableCommandState,
    pub owner_instance_id: String,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DurableClaim {
    /// This caller atomically inserted the `started` row and owns a new execution.
    Claimed,
    /// A row already existed; the caller must not execute transport blindly.
    Existing(DurableCommandRecord),
}

/// Narrow persistence port for the `durable_command_states` sidecar.
///
/// Implementations perform short SQL statements/transactions only and never
/// execute commands, wait on WSS/Connector work, or touch `idempotency_records`.
/// Terminal outcomes (`idempotency_records`) are always written by
/// `IdempotencyStore::complete` **before** marking sidecar terminal here.
#[async_trait]
pub trait DurableStateStore: Send + Sync {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<DurableCommandRecord>, IdempotencyStoreError>;

    /// Atomically inserts a fresh `started` row or returns the existing row.
    /// `record.state` is ignored on insert (always persisted as `started`), and
    /// existing rows are never overwritten by a losing claim.
    async fn claim_started(
        &self,
        record: &DurableCommandRecord,
    ) -> Result<DurableClaim, IdempotencyStoreError>;

    /// Marks `started -> submitted` for the owning instance. Never regresses a
    /// terminal row. Non-terminal `started` is already crash-safe, so callers may
    /// treat a false/err result as informational before transport.
    async fn mark_submitted(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError>;

    /// Marks non-terminal rows terminal `completed` after `idempotency_records`
    /// holds a terminal outcome. Never changes terminal rows.
    async fn mark_completed(&self, key: &IdempotencyKey) -> Result<bool, IdempotencyStoreError>;

    /// Marks non-terminal rows terminal `outcome_unknown` after
    /// `idempotency_records` holds `Failure(outcome_unknown)`.
    async fn mark_outcome_unknown(
        &self,
        key: &IdempotencyKey,
    ) -> Result<bool, IdempotencyStoreError>;

    /// Deletes only this instance's non-terminal row after an explicit
    /// `Submission::NotSubmitted`. Never deletes terminal rows or other
    /// instances' rows, and never touches `idempotency_records`.
    async fn delete_non_terminal(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError>;

    /// Lists non-terminal (`started`/`submitted`) rows for startup sweep, ordered
    /// deterministically by `(created_at, actor_user_id, request_id)`.
    async fn list_non_terminal(
        &self,
        limit: i64,
    ) -> Result<Vec<DurableCommandRecord>, IdempotencyStoreError>;
}

/// Process-local sidecar used by default constructors and unit tests.
/// Production composition should pass `PgDurableStateStore` instead so state
/// survives process restarts.
#[derive(Debug, Default)]
pub struct MemoryDurableStateStore {
    records: Mutex<HashMap<IdempotencyKey, DurableCommandRecord>>,
}

impl MemoryDurableStateStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<IdempotencyKey, DurableCommandRecord>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn mark_terminal(
        &self,
        key: &IdempotencyKey,
        state: DurableCommandState,
    ) -> Result<bool, IdempotencyStoreError> {
        let mut records = self.lock();
        let Some(existing) = records.get_mut(key) else {
            return Ok(false);
        };
        if existing.state.is_terminal() {
            return Ok(false);
        }
        existing.state = state;
        existing.updated_at = now_utc_millis();
        Ok(true)
    }
}

#[async_trait]
impl DurableStateStore for MemoryDurableStateStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<DurableCommandRecord>, IdempotencyStoreError> {
        Ok(self.lock().get(key).cloned())
    }

    async fn claim_started(
        &self,
        record: &DurableCommandRecord,
    ) -> Result<DurableClaim, IdempotencyStoreError> {
        let mut records = self.lock();
        if let Some(existing) = records.get(&record.key) {
            return Ok(DurableClaim::Existing(existing.clone()));
        }
        let mut claimed = record.clone();
        claimed.state = DurableCommandState::Started;
        records.insert(claimed.key.clone(), claimed);
        Ok(DurableClaim::Claimed)
    }

    async fn mark_submitted(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        let mut records = self.lock();
        let Some(existing) = records.get_mut(key) else {
            return Ok(false);
        };
        if existing.owner_instance_id != owner_instance_id
            || existing.state != DurableCommandState::Started
        {
            return Ok(false);
        }
        existing.state = DurableCommandState::Submitted;
        existing.updated_at = now_utc_millis();
        Ok(true)
    }

    async fn mark_completed(&self, key: &IdempotencyKey) -> Result<bool, IdempotencyStoreError> {
        self.mark_terminal(key, DurableCommandState::Completed)
    }

    async fn mark_outcome_unknown(
        &self,
        key: &IdempotencyKey,
    ) -> Result<bool, IdempotencyStoreError> {
        self.mark_terminal(key, DurableCommandState::OutcomeUnknown)
    }

    async fn delete_non_terminal(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        let mut records = self.lock();
        let deletable = records.get(key).is_some_and(|existing| {
            existing.owner_instance_id == owner_instance_id && !existing.state.is_terminal()
        });
        if deletable {
            records.remove(key);
            return Ok(true);
        }
        Ok(false)
    }

    async fn list_non_terminal(
        &self,
        limit: i64,
    ) -> Result<Vec<DurableCommandRecord>, IdempotencyStoreError> {
        let limit = limit.clamp(1, MAX_LIST_LIMIT) as usize;
        let mut rows: Vec<DurableCommandRecord> = self
            .lock()
            .values()
            .filter(|record| !record.state.is_terminal())
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| actor_sort_key(&a.key.actor).cmp(actor_sort_key(&b.key.actor)))
                .then_with(|| a.key.request_id.cmp(&b.key.request_id))
        });
        rows.truncate(limit);
        Ok(rows)
    }
}

fn actor_sort_key(actor: &CommandActor) -> &str {
    match actor {
        CommandActor::Bootstrap => "",
        CommandActor::Mobile(user_id) => user_id.as_str(),
    }
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[cfg(test)]
mod tests {
    use dsh_connect_domain::{RequestId, UserId};

    use super::*;

    fn record(request_id: &str, owner: &str) -> DurableCommandRecord {
        DurableCommandRecord {
            key: IdempotencyKey {
                actor: CommandActor::Mobile(UserId::new("usr-1").expect("user")),
                request_id: RequestId::new(request_id).expect("request"),
            },
            method: DurableMethod::SessionPrompt,
            device_id: DeviceId::new("dev-1").expect("device"),
            request_hash: "hash".to_owned(),
            wire_request_id: "mob_wire".to_owned(),
            state: DurableCommandState::Started,
            owner_instance_id: owner.to_owned(),
            created_at: now_utc_millis(),
            updated_at: now_utc_millis(),
        }
    }

    #[test]
    fn state_vocabulary_is_closed_and_terminal_split_is_exact() {
        for state in [
            DurableCommandState::Started,
            DurableCommandState::Submitted,
            DurableCommandState::Completed,
            DurableCommandState::OutcomeUnknown,
        ] {
            let parsed: DurableCommandState =
                DurableCommandState::from_str(state.as_str()).expect("roundtrip");
            assert_eq!(parsed, state);
        }
        assert!(!DurableCommandState::Started.is_terminal());
        assert!(!DurableCommandState::Submitted.is_terminal());
        assert!(DurableCommandState::Completed.is_terminal());
        assert!(DurableCommandState::OutcomeUnknown.is_terminal());
        assert!(DurableCommandState::from_str("pending").is_err());
    }

    #[tokio::test]
    async fn sidecar_transitions_are_monotonic_and_owner_scoped() {
        let store = MemoryDurableStateStore::new();
        let first = record("req-a", "inst-1");
        assert_eq!(
            store.claim_started(&first).await.expect("first claim"),
            DurableClaim::Claimed
        );
        let second = store
            .claim_started(&DurableCommandRecord {
                owner_instance_id: "inst-2".to_owned(),
                wire_request_id: "other-wire".to_owned(),
                ..first.clone()
            })
            .await
            .expect("second claim");
        assert_eq!(second, DurableClaim::Existing(first.clone()));

        assert!(
            !store
                .mark_submitted(&first.key, "inst-2")
                .await
                .expect("other owner cannot mark")
        );
        assert!(
            store
                .mark_submitted(&first.key, "inst-1")
                .await
                .expect("owner marks submitted")
        );

        // Other owners and terminal rows are never deleted.
        assert!(
            !store
                .delete_non_terminal(&first.key, "inst-2")
                .await
                .expect("other owner cannot delete")
        );
        assert!(
            store
                .delete_non_terminal(&first.key, "inst-1")
                .await
                .expect("owner deletes non-terminal")
        );
        assert!(store.find(&first.key).await.expect("find").is_none());

        store.claim_started(&first).await.expect("reclaim");
        assert!(
            store
                .mark_outcome_unknown(&first.key)
                .await
                .expect("mark unknown")
        );
        assert!(
            !store
                .mark_completed(&first.key)
                .await
                .expect("terminal rows never regress")
        );
        assert!(
            !store
                .mark_submitted(&first.key, "inst-1")
                .await
                .expect("terminal rows never regress to submitted")
        );
        assert!(
            !store
                .delete_non_terminal(&first.key, "inst-1")
                .await
                .expect("terminal rows never deleted")
        );
        assert_eq!(
            store
                .find(&first.key)
                .await
                .expect("find")
                .expect("row")
                .state,
            DurableCommandState::OutcomeUnknown
        );
    }
}
