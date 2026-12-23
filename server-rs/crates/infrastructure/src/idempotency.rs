use std::str::FromStr;

use async_trait::async_trait;
use dsh_connect_app::{
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    IdempotencyStoreError, PromptRequestIdStore, StoredCommandError, StoredOutcome,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use sqlx::{Row, error::ErrorKind, postgres::PgRow};
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgIdempotencyStore {
    database: PgDatabase,
}

impl PgIdempotencyStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl IdempotencyStore for PgIdempotencyStore {
    async fn find(
        &self,
        key: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        let row = sqlx::query(
            "SELECT request_id, actor_user_id, method, device_id, request_hash,
                    result, error_code, error_message, error_retryable, error_details,
                    created_at, completed_at
             FROM idempotency_records
             WHERE actor_user_id = $1 AND request_id = $2",
        )
        .bind(actor_storage_id(&key.actor))
        .bind(key.request_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        row.map(decode_row).transpose()
    }

    async fn complete(
        &self,
        record: &IdempotencyRecord,
    ) -> Result<Completion, IdempotencyStoreError> {
        let parts: (
            Option<&[u8]>,
            Option<&str>,
            Option<&str>,
            bool,
            Option<&[u8]>,
        ) = match &record.outcome {
            StoredOutcome::Success(result) => (Some(result), None, None, false, None),
            StoredOutcome::Failure(error) => (
                None,
                Some(&error.code),
                Some(&error.message),
                error.retryable,
                error.details.as_deref(),
            ),
        };
        let result = sqlx::query(
            "INSERT INTO idempotency_records
             (request_id, actor_user_id, method, device_id, request_hash,
              result, error_code, error_message, error_retryable, error_details,
              created_at, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(record.key.request_id.as_str())
        .bind(actor_storage_id(&record.key.actor))
        .bind(record.method.as_str())
        .bind(record.device_id.as_str())
        .bind(&record.request_hash)
        .bind(parts.0)
        .bind(parts.1)
        .bind(parts.2)
        .bind(parts.3)
        .bind(parts.4)
        .bind(record.created_at)
        .bind(record.completed_at)
        .execute(self.database.pool())
        .await;
        match result {
            Ok(_) => Ok(Completion::Completed),
            Err(sqlx::Error::Database(error)) if error.kind() == ErrorKind::UniqueViolation => {
                Ok(Completion::AlreadyExists)
            }
            Err(error) => Err(IdempotencyStoreError::storage(error)),
        }
    }
}

#[async_trait]
impl PromptRequestIdStore for PgIdempotencyStore {
    async fn prompt_request_ids(
        &self,
        actor: &UserId,
        device_id: &DeviceId,
    ) -> Result<Vec<RequestId>, IdempotencyStoreError> {
        let rows = sqlx::query(
            "SELECT request_id FROM idempotency_records
             WHERE actor_user_id = $1 AND device_id = $2
               AND method IN ('session.prompt', 'session.generated-expert.prompt', 'session.expert.prompt')",
        )
        .bind(actor.as_str())
        .bind(device_id.as_str())
        .fetch_all(self.database.pool())
        .await
        .map_err(IdempotencyStoreError::storage)?;
        rows.into_iter()
            .map(|row| {
                let request_id: String = row
                    .try_get("request_id")
                    .map_err(IdempotencyStoreError::storage)?;
                RequestId::new(request_id)
                    .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))
            })
            .collect()
    }
}

fn actor_storage_id(actor: &CommandActor) -> &str {
    match actor {
        CommandActor::Bootstrap => "",
        CommandActor::Mobile(user_id) => user_id.as_str(),
    }
}

fn decode_row(row: PgRow) -> Result<IdempotencyRecord, IdempotencyStoreError> {
    let request_id: String = row
        .try_get("request_id")
        .map_err(IdempotencyStoreError::storage)?;
    let actor_user_id: Option<String> = row
        .try_get("actor_user_id")
        .map_err(IdempotencyStoreError::storage)?;
    let method: String = row
        .try_get("method")
        .map_err(IdempotencyStoreError::storage)?;
    let device_id: String = row
        .try_get("device_id")
        .map_err(IdempotencyStoreError::storage)?;
    let result: Option<Vec<u8>> = row
        .try_get("result")
        .map_err(IdempotencyStoreError::storage)?;
    let error_code: Option<String> = row
        .try_get("error_code")
        .map_err(IdempotencyStoreError::storage)?;
    let error_message: Option<String> = row
        .try_get("error_message")
        .map_err(IdempotencyStoreError::storage)?;
    let error_details: Option<Vec<u8>> = row
        .try_get("error_details")
        .map_err(IdempotencyStoreError::storage)?;

    let actor = match actor_user_id.unwrap_or_default() {
        value if value.is_empty() => CommandActor::Bootstrap,
        value => CommandActor::Mobile(
            UserId::new(value)
                .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        ),
    };
    let key = IdempotencyKey {
        actor,
        request_id: RequestId::new(request_id)
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
    };
    let outcome = match error_code.filter(|code| !code.is_empty()) {
        Some(code) => StoredOutcome::Failure(StoredCommandError {
            code,
            message: error_message.unwrap_or_default(),
            retryable: row
                .try_get("error_retryable")
                .map_err(IdempotencyStoreError::storage)?,
            details: error_details,
        }),
        None => StoredOutcome::Success(result.unwrap_or_default()),
    };
    let created_at: OffsetDateTime = row
        .try_get("created_at")
        .map_err(IdempotencyStoreError::storage)?;
    let completed_at: OffsetDateTime = row
        .try_get("completed_at")
        .map_err(IdempotencyStoreError::storage)?;
    Ok(IdempotencyRecord {
        key,
        method: DurableMethod::from_str(&method)
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        device_id: DeviceId::new(device_id)
            .map_err(|error| IdempotencyStoreError::invalid_data(error.to_string()))?,
        request_hash: row
            .try_get("request_hash")
            .map_err(IdempotencyStoreError::storage)?,
        outcome,
        created_at,
        completed_at,
    })
}
