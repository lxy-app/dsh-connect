use async_trait::async_trait;
use dsh_connect_app::{AdminDevice, DeviceIdentity, DeviceStore, DeviceStoreError, Workspace};
use dsh_connect_domain::{DeviceId, UserId, WorkspaceId};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgDeviceStore {
    database: PgDatabase,
}

impl PgDeviceStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }

    pub async fn reset_all_offline(&self, now: OffsetDateTime) -> Result<(), DeviceStoreError> {
        sqlx::query(
            "UPDATE devices SET status = 'offline', updated_at = $1 WHERE status = 'online'",
        )
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        Ok(())
    }
}

#[async_trait]
impl DeviceStore for PgDeviceStore {
    async fn authenticate(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        let candidates = sqlx::query_as::<_, (String, String)>(
            "SELECT id, device_token_hash FROM devices
             WHERE device_token_hash IS NOT NULL AND device_token_hash <> ''
               AND status <> 'waiting_desktop_authorization'",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        let Some((device_id, _)) = candidates
            .iter()
            .find(|(_, candidate)| bool::from(candidate.as_bytes().ct_eq(token_hash.as_bytes())))
        else {
            return Ok(None);
        };
        let updated = sqlx::query(
            "UPDATE devices SET status = 'online', updated_at = $3, last_seen_at = $3
             WHERE id = $1 AND device_token_hash = $2
               AND status <> 'revoked' AND status <> 'waiting_desktop_authorization'",
        )
        .bind(device_id)
        .bind(token_hash)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        if updated.rows_affected() != 1 {
            return Ok(None);
        }
        self.revalidate(
            &DeviceId::new(device_id.clone())
                .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?,
            token_hash,
        )
        .await
    }

    async fn revalidate(
        &self,
        device_id: &DeviceId,
        token_hash: &str,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        let record = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT status, device_token_hash FROM devices WHERE id = $1",
        )
        .bind(device_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        let Some((status, stored_hash)) = record else {
            return Ok(None);
        };
        if status == "revoked" || status == "waiting_desktop_authorization" {
            return Ok(None);
        }
        let Some(stored_hash) = stored_hash.filter(|hash| !hash.is_empty()) else {
            return Ok(None);
        };
        if !bool::from(stored_hash.as_bytes().ct_eq(token_hash.as_bytes())) {
            return Ok(None);
        }
        Ok(Some(DeviceIdentity {
            device_id: device_id.clone(),
        }))
    }

    async fn mark_offline(
        &self,
        device_id: &DeviceId,
        now: OffsetDateTime,
    ) -> Result<(), DeviceStoreError> {
        sqlx::query(
            "UPDATE devices SET status = 'offline', updated_at = $2
             WHERE id = $1 AND status <> 'revoked'",
        )
        .bind(device_id.as_str())
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        Ok(())
    }

    async fn revoke(
        &self,
        device_id: &DeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError> {
        let result = sqlx::query(
            "UPDATE devices SET status = 'revoked', device_token_hash = '',
             pairing_token_hash = '', pairing_expires_at = NULL, updated_at = $2
             WHERE id = $1",
        )
        .bind(device_id.as_str())
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn revoke_for_owner(
        &self,
        device_id: &DeviceId,
        owner_user_id: &UserId,
        now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError> {
        let result = sqlx::query(
            "UPDATE devices SET status = 'revoked', device_token_hash = '',
             pairing_token_hash = '', pairing_expires_at = NULL, updated_at = $3
             WHERE id = $1 AND owner_user_id = $2",
        )
        .bind(device_id.as_str())
        .bind(owner_user_id.as_str())
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
        let rows = sqlx::query(
            "SELECT id, device_name, fingerprint, connector_version, owner_user_id, status,
                    workspaces::text, scopes::text, device_token_hash, created_at, updated_at,
                    last_seen_at
             FROM devices ORDER BY id ASC",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        rows.into_iter().map(admin_device).collect()
    }

    async fn rename(
        &self,
        device_id: &DeviceId,
        device_name: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError> {
        let row = sqlx::query(
            "UPDATE devices SET device_name = $2, updated_at = $3 WHERE id = $1
             RETURNING id, device_name, fingerprint, connector_version, owner_user_id, status,
                       workspaces::text, scopes::text, device_token_hash, created_at, updated_at,
                       last_seen_at",
        )
        .bind(device_id.as_str())
        .bind(device_name)
        .bind(now)
        .fetch_optional(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        row.map(admin_device).transpose()
    }

    async fn rename_for_owner(
        &self,
        device_id: &DeviceId,
        owner_user_id: &UserId,
        device_name: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError> {
        let row = sqlx::query(
            "UPDATE devices SET device_name = $3, updated_at = $4
             WHERE id = $1 AND owner_user_id = $2
             RETURNING id, device_name, fingerprint, connector_version, owner_user_id, status,
                       workspaces::text, scopes::text, device_token_hash, created_at, updated_at,
                       last_seen_at",
        )
        .bind(device_id.as_str())
        .bind(owner_user_id.as_str())
        .bind(device_name)
        .bind(now)
        .fetch_optional(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        row.map(admin_device).transpose()
    }

    async fn delete(&self, device_id: &DeviceId) -> Result<bool, DeviceStoreError> {
        let result = sqlx::query("DELETE FROM devices WHERE id = $1")
            .bind(device_id.as_str())
            .execute(self.database.pool())
            .await
            .map_err(DeviceStoreError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn workspace_names(
        &self,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Option<(String, String)>, DeviceStoreError> {
        let record = sqlx::query_as::<_, (String, String)>(
            "SELECT device_name, workspaces::text FROM devices WHERE id = $1",
        )
        .bind(device_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(DeviceStoreError::storage)?;
        let Some((device_name, workspaces)) = record else {
            return Ok(None);
        };
        let workspaces: Vec<DeviceWorkspace> = serde_json::from_str(&workspaces)
            .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?;
        Ok(workspaces
            .into_iter()
            .find(|workspace| workspace.id == workspace_id.as_str())
            .map(|workspace| (device_name, workspace.name)))
    }
}

#[derive(Deserialize)]
struct DeviceWorkspace {
    id: String,
    name: String,
}

pub(crate) fn admin_device(row: sqlx::postgres::PgRow) -> Result<AdminDevice, DeviceStoreError> {
    use sqlx::Row;

    let workspaces = serde_json::from_str::<Vec<StoredWorkspace>>(&row.get::<String, _>(6))
        .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?
        .into_iter()
        .map(|workspace| {
            Ok(Workspace {
                id: dsh_connect_domain::WorkspaceId::new(workspace.id)
                    .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?,
                name: workspace.name,
                path: workspace.path,
                mobile_visible: workspace.mobile_visible,
            })
        })
        .collect::<Result<Vec<_>, DeviceStoreError>>()?;
    let scopes = serde_json::from_str(&row.get::<String, _>(7))
        .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?;
    Ok(AdminDevice {
        device_id: DeviceId::new(row.get::<String, _>(0))
            .map_err(|error| DeviceStoreError::invalid_data(error.to_string()))?,
        device_name: row.get(1),
        fingerprint: row.get(2),
        connector_version: row.get(3),
        owner_user_id: row.get(4),
        status: row.get(5),
        workspaces,
        scopes,
        created_at: row.get(9),
        updated_at: row.get(10),
        last_seen_at: row.get(11),
        has_token: row
            .get::<Option<String>, _>(8)
            .is_some_and(|hash| !hash.is_empty()),
    })
}

#[derive(Deserialize)]
struct StoredWorkspace {
    id: String,
    name: String,
    #[serde(default)]
    path: String,
    #[serde(rename = "mobileVisible")]
    mobile_visible: Option<bool>,
}
