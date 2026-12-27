//! PostgreSQL implementation of the `durable_command_states` sidecar port.
//!
//! Single-writer assumption: the Rust Server assumes one Rust writer instance per
//! database. `owner_instance_id` scopes local non-terminal cleanup (`mark_submitted`
//! and `delete_non_terminal`) but is NOT a distributed lease and provides no
//! multi-instance mutual-exclusion guarantee. All statements and short claim
//! transactions run SQL only and never cross a Connector/transport `.await`.

use async_trait::async_trait;
use dsh_connect_app::{
    CommandActor, DurableClaim, DurableCommandRecord, DurableCommandState, DurableStateStore,
    IdempotencyKey, IdempotencyStoreError,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use sqlx::{Row, postgres::PgRow};
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

const MAX_LIST_LIMIT: i64 = 10_000;

#[derive(Debug, Clone)]
pub struct PgDurableStateStore {
    database: PgDatabase,
}

impl PgDurableStateStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl DurableStateStore for PgDurableStateStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<DurableCommandRecord>, IdempotencyStoreError> {
        let row = sqlx::query(
            "SELECT actor_user_id, request_id, method, device_id, request_hash,
                    wire_request_id, state, owner_instance_id, created_at, updated_at
             FROM durable_command_states
             WHERE actor_user_id = $1 AND request_id = $2",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        row.map(decode_row).transpose()
    }

    async fn claim_started(
        &self,
        record: &DurableCommandRecord,
    ) -> Result<DurableClaim, IdempotencyStoreError> {
        // Short SQL-only transaction: ON CONFLICT DO NOTHING arbitrates the
        // (actor_user_id, request_id) primary key atomically. Losing claimants
        // read the existing row inside the same transaction and never overwrite it.
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(IdempotencyStoreError::storage)?;
        let inserted = sqlx::query(
            "INSERT INTO durable_command_states
             (actor_user_id, request_id, method, device_id, request_hash,
              wire_request_id, state, owner_instance_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'started', $7, $8, $9)
             ON CONFLICT (actor_user_id, request_id) DO NOTHING",
        )
        .bind(actor_storage_id(&record.key.actor))
        .bind(record.key.request_id.as_str())
        .bind(record.method.as_str())
        .bind(record.device_id.as_str())
        .bind(&record.request_hash)
        .bind(&record.wire_request_id)
        .bind(&record.owner_instance_id)
        .bind(record.created_at)
        .bind(record.updated_at)
        .execute(&mut *tx)
        .await
        .map_err(IdempotencyStoreError::storage)?;
        if inserted.rows_affected() == 1 {
            tx.commit().await.map_err(IdempotencyStoreError::storage)?;
            return Ok(DurableClaim::Claimed);
        }

        let row = sqlx::query(
            "SELECT actor_user_id, request_id, method, device_id, request_hash,
                    wire_request_id, state, owner_instance_id, created_at, updated_at
             FROM durable_command_states
             WHERE actor_user_id = $1 AND request_id = $2",
        )
        .bind(actor_storage_id(&record.key.actor))
        .bind(record.key.request_id.as_str())
        .fetch_optional(&mut *tx)
        .await
        .map_err(IdempotencyStoreError::storage)?;
        tx.commit().await.map_err(IdempotencyStoreError::storage)?;
        let Some(row) = row else {
            return Err(IdempotencyStoreError::invalid_data(
                "durable command state row vanished during claim",
            ));
        };
        decode_row(row).map(DurableClaim::Existing)
    }

    async fn mark_submitted(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        let result = sqlx::query(
            "UPDATE durable_command_states
             SET state = 'submitted', updated_at = $3
             WHERE actor_user_id = $1 AND request_id = $2
               AND owner_instance_id = $4 AND state = 'started'",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .bind(now_utc_millis())
        .bind(owner_instance_id)
        .execute(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        Ok(result.rows_affected() > 0)
    }

    async fn mark_completed(&self, key: &IdempotencyKey) -> Result<bool, IdempotencyStoreError> {
        let result = sqlx::query(
            "UPDATE durable_command_states
             SET state = 'completed', updated_at = $3
             WHERE actor_user_id = $1 AND request_id = $2
               AND state IN ('started', 'submitted')",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .bind(now_utc_millis())
        .execute(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        Ok(result.rows_affected() > 0)
    }

    async fn mark_outcome_unknown(
        &self,
        key: &IdempotencyKey,
    ) -> Result<bool, IdempotencyStoreError> {
        let result = sqlx::query(
            "UPDATE durable_command_states
             SET state = 'outcome_unknown', updated_at = $3
             WHERE actor_user_id = $1 AND request_id = $2
               AND state IN ('started', 'submitted')",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .bind(now_utc_millis())
        .execute(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        Ok(result.rows_affected() > 0)
    }

    async fn delete_non_terminal(
        &self,
        key: &IdempotencyKey,
        owner_instance_id: &str,
    ) -> Result<bool, IdempotencyStoreError> {
        let result = sqlx::query(
            "DELETE FROM durable_command_states
             WHERE actor_user_id = $1 AND request_id = $2
               AND owner_instance_id = $3
               AND state IN ('started', 'submitted')",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .bind(owner_instance_id)
        .execute(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        Ok(result.rows_affected() > 0)
    }

    async fn list_non_terminal(
        &self,
        limit: i64,
    ) -> Result<Vec<DurableCommandRecord>, IdempotencyStoreError> {
        let rows = sqlx::query(
            "SELECT actor_user_id, request_id, method, device_id, request_hash,
                    wire_request_id, state, owner_instance_id, created_at, updated_at
             FROM durable_command_states
             WHERE state IN ('started', 'submitted')
             ORDER BY created_at ASC, actor_user_id ASC, request_id ASC
             LIMIT $1",
        )
        .bind(limit.clamp(1, MAX_LIST_LIMIT))
        .fetch_all(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        rows.into_iter().map(decode_row).collect()
    }
}

fn actor_storage_id(actor: &CommandActor) -> &str {
    match actor {
        CommandActor::Bootstrap => "",
        CommandActor::Mobile(user_id) => user_id.as_str(),
    }
}

fn decode_row(row: PgRow) -> Result<DurableCommandRecord, IdempotencyStoreError> {
    let actor_user_id: String = row
        .try_get("actor_user_id")
        .map_err(IdempotencyStoreError::storage)?;
    let request_id: String = row
        .try_get("request_id")
        .map_err(IdempotencyStoreError::storage)?;
    let method: String = row
        .try_get("method")
        .map_err(IdempotencyStoreError::storage)?;
    let device_id: String = row
        .try_get("device_id")
        .map_err(IdempotencyStoreError::storage)?;
    let state: String = row
        .try_get("state")
        .map_err(IdempotencyStoreError::storage)?;
    let actor = if actor_user_id.is_empty() {
        CommandActor::Bootstrap
    } else {
        CommandActor::Mobile(
            UserId::new(actor_user_id)
                .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        )
    };
    Ok(DurableCommandRecord {
        key: IdempotencyKey {
            actor,
            request_id: RequestId::new(request_id)
                .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        },
        method: method
            .parse::<DurableMethod>()
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        device_id: DeviceId::new(device_id)
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        request_hash: row
            .try_get("request_hash")
            .map_err(IdempotencyStoreError::storage)?,
        wire_request_id: row
            .try_get("wire_request_id")
            .map_err(IdempotencyStoreError::storage)?,
        state: state
            .parse::<DurableCommandState>()
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        owner_instance_id: row
            .try_get("owner_instance_id")
            .map_err(IdempotencyStoreError::storage)?,
        created_at: row
            .try_get("created_at")
            .map_err(IdempotencyStoreError::storage)?,
        updated_at: row
            .try_get("updated_at")
            .map_err(IdempotencyStoreError::storage)?,
    })
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}
