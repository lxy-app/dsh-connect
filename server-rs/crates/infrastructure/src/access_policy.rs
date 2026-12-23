use async_trait::async_trait;
use dsh_connect_app::{
    AccessPolicy, AccessPolicyChange, AccessPolicyError, AccessPolicyRule, AccessPolicyStore,
    UpdateAccessPolicy,
};
use serde::Deserialize;
use sqlx::Row;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgAccessPolicyStore {
    database: PgDatabase,
}

impl PgAccessPolicyStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl AccessPolicyStore for PgAccessPolicyStore {
    async fn list(&self) -> Result<Vec<AccessPolicy>, AccessPolicyError> {
        let rows = sqlx::query(
            "SELECT id, name, description, enabled, member_ids::text, rules::text,
                    revision, created_at, updated_at
             FROM access_policies ORDER BY created_at ASC",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(AccessPolicyError::storage)?;
        rows.into_iter().map(access_policy).collect()
    }

    async fn create(&self, policy: AccessPolicy) -> Result<AccessPolicy, AccessPolicyError> {
        let member_ids = encode_json(&policy.member_ids)?;
        let rules = encode_json(&policy.rules)?;
        let row = sqlx::query(
            "INSERT INTO access_policies
             (id, name, description, enabled, member_ids, rules, revision, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9)
             RETURNING id, name, description, enabled, member_ids::text, rules::text,
                       revision, created_at, updated_at",
        )
        .bind(&policy.policy_id)
        .bind(&policy.name)
        .bind(&policy.description)
        .bind(policy.enabled)
        .bind(member_ids)
        .bind(rules)
        .bind(policy.revision)
        .bind(policy.created_at)
        .bind(policy.updated_at)
        .fetch_one(self.database.pool())
        .await
        .map_err(map_write_error)?;
        access_policy(row)
    }

    async fn update(
        &self,
        policy_id: &str,
        expected_revision: i64,
        update: UpdateAccessPolicy,
    ) -> Result<AccessPolicyChange, AccessPolicyError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(AccessPolicyError::storage)?;
        let before = select_for_update(policy_id, &mut tx).await?;
        if before.revision != expected_revision {
            return Err(AccessPolicyError::Conflict);
        }
        let member_ids = update.member_ids.as_ref().map(encode_json).transpose()?;
        let rules = update.rules.as_ref().map(encode_json).transpose()?;
        let row = sqlx::query(
            "UPDATE access_policies
             SET name = COALESCE($3, name),
                 description = COALESCE($4, description),
                 enabled = COALESCE($5, enabled),
                 member_ids = COALESCE($6::jsonb, member_ids),
                 rules = COALESCE($7::jsonb, rules),
                 revision = revision + 1,
                 updated_at = now()
             WHERE id = $1 AND revision = $2
             RETURNING id, name, description, enabled, member_ids::text, rules::text,
                       revision, created_at, updated_at",
        )
        .bind(policy_id)
        .bind(expected_revision)
        .bind(update.name)
        .bind(update.description)
        .bind(update.enabled)
        .bind(member_ids)
        .bind(rules)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_write_error)?;
        let after = access_policy(row)?;
        tx.commit().await.map_err(AccessPolicyError::storage)?;
        Ok(AccessPolicyChange { before, after })
    }

    async fn delete(
        &self,
        policy_id: &str,
        expected_revision: i64,
    ) -> Result<AccessPolicy, AccessPolicyError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(AccessPolicyError::storage)?;
        let before = select_for_update(policy_id, &mut tx).await?;
        if before.revision != expected_revision {
            return Err(AccessPolicyError::Conflict);
        }
        sqlx::query("DELETE FROM access_policies WHERE id = $1 AND revision = $2")
            .bind(policy_id)
            .bind(expected_revision)
            .execute(&mut *tx)
            .await
            .map_err(AccessPolicyError::storage)?;
        tx.commit().await.map_err(AccessPolicyError::storage)?;
        Ok(before)
    }
}

async fn select_for_update(
    policy_id: &str,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<AccessPolicy, AccessPolicyError> {
    let row = sqlx::query(
        "SELECT id, name, description, enabled, member_ids::text, rules::text,
                revision, created_at, updated_at
         FROM access_policies WHERE id = $1 FOR UPDATE",
    )
    .bind(policy_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(AccessPolicyError::storage)?;
    let Some(row) = row else {
        return Err(AccessPolicyError::NotFound);
    };
    access_policy(row)
}

fn access_policy(row: sqlx::postgres::PgRow) -> Result<AccessPolicy, AccessPolicyError> {
    let member_ids = serde_json::from_str::<Option<Vec<String>>>(&row.get::<String, _>(4))
        .map_err(AccessPolicyError::storage)?
        .unwrap_or_default();
    let rules = serde_json::from_str::<Option<Vec<StoredRule>>>(&row.get::<String, _>(5))
        .map_err(AccessPolicyError::storage)?
        .unwrap_or_default()
        .into_iter()
        .map(|rule| AccessPolicyRule {
            device_id: rule.device_id,
            workspace_ids: rule.workspace_ids.unwrap_or_default(),
            scopes: rule.scopes.unwrap_or_default(),
        })
        .collect();
    Ok(AccessPolicy {
        policy_id: row.get(0),
        name: row.get(1),
        description: row.get::<Option<String>, _>(2).unwrap_or_default(),
        enabled: row.get(3),
        member_ids,
        rules,
        revision: row.get(6),
        created_at: row.get(7),
        updated_at: row.get(8),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRule {
    device_id: String,
    workspace_ids: Option<Vec<String>>,
    scopes: Option<Vec<String>>,
}

fn encode_json<T: serde::Serialize>(value: &T) -> Result<String, AccessPolicyError> {
    serde_json::to_string(value).map_err(AccessPolicyError::storage)
}

fn map_write_error(error: sqlx::Error) -> AccessPolicyError {
    if let sqlx::Error::Database(database) = &error
        && database.code().as_deref() == Some("23505")
    {
        return AccessPolicyError::NameTaken;
    }
    AccessPolicyError::storage(error)
}
