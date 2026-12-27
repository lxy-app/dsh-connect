use std::{str::FromStr, time::Duration};

use async_trait::async_trait;
use dsh_connect_app::{
    MobileActor, MobileAuthError, MobileAuthStore, MobileCredential, MobileDevice, MobileLoginUser,
    MobilePlatform, MobileSessionRevoker, MobileStoreError, MobileUser, PromptRevocationGate,
    RefreshRotation, RevocationRegistry,
};
use dsh_connect_domain::{MobileDeviceId, Role, UserId};
use sqlx::{Row, postgres::PgRow};
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgMobileAuthStore {
    database: PgDatabase,
}

impl PgMobileAuthStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[derive(Debug, Clone)]
pub struct PgMobileSessionRevoker {
    store: PgMobileAuthStore,
    gate: PromptRevocationGate,
    events: RevocationRegistry,
}

impl PgMobileSessionRevoker {
    pub const fn new(
        store: PgMobileAuthStore,
        gate: PromptRevocationGate,
        events: RevocationRegistry,
    ) -> Self {
        Self {
            store,
            gate,
            events,
        }
    }

    async fn revoke_by_id(&self, device_id: &MobileDeviceId) -> Result<bool, MobileAuthError> {
        let _guard = self.gate.lock_revocation().await;
        let revoked = self
            .store
            .revoke_device(device_id, OffsetDateTime::now_utc())
            .await
            .map_err(MobileAuthError::Store)?;
        if revoked {
            self.events.close_mobile_device(device_id);
        }
        Ok(revoked)
    }
}

#[async_trait]
impl MobileSessionRevoker for PgMobileSessionRevoker {
    async fn revoke(&self, actor: &MobileActor) -> Result<(), MobileAuthError> {
        if !self.revoke_by_id(&actor.device.id).await? {
            return Err(MobileAuthError::Unauthorized);
        }
        Ok(())
    }

    async fn revoke_device(&self, device_id: &MobileDeviceId) -> Result<bool, MobileAuthError> {
        self.revoke_by_id(device_id).await
    }

    async fn revoke_device_for_user(
        &self,
        user_id: &UserId,
        device_id: &MobileDeviceId,
    ) -> Result<bool, MobileAuthError> {
        let _guard = self.gate.lock_revocation().await;
        let revoked = self
            .store
            .revoke_device_for_user(user_id, device_id, OffsetDateTime::now_utc())
            .await
            .map_err(MobileAuthError::Store)?;
        if revoked {
            self.events.close_mobile_device(device_id);
        }
        Ok(revoked)
    }
}

#[async_trait]
impl MobileAuthStore for PgMobileAuthStore {
    async fn user_for_login(
        &self,
        normalized_email: &str,
    ) -> Result<Option<MobileLoginUser>, MobileStoreError> {
        let row = sqlx::query(
            "SELECT id, email, display_name, role, status, password_hash
             FROM users WHERE email = $1",
        )
        .bind(normalized_email)
        .fetch_optional(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        row.map(|row| {
            let id: String = row.try_get("id").map_err(MobileStoreError::storage)?;
            Ok(MobileLoginUser {
                actor_user: mobile_user(
                    &id,
                    row.try_get("email").map_err(MobileStoreError::storage)?,
                    row.try_get("display_name")
                        .map_err(MobileStoreError::storage)?,
                    &row.try_get::<String, _>("role")
                        .map_err(MobileStoreError::storage)?,
                )?,
                status: row.try_get("status").map_err(MobileStoreError::storage)?,
                password_hash: row
                    .try_get("password_hash")
                    .map_err(MobileStoreError::storage)?,
            })
        })
        .transpose()
    }

    async fn register_device(
        &self,
        device: &MobileDevice,
        credential: &MobileCredential,
    ) -> Result<Option<MobileActor>, MobileStoreError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(MobileStoreError::storage)?;
        let row = sqlx::query(
            "SELECT id, email, display_name, role, status FROM users
             WHERE id = $1 FOR UPDATE",
        )
        .bind(device.user_id.as_str())
        .fetch_optional(&mut *tx)
        .await
        .map_err(MobileStoreError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let status: String = row.try_get("status").map_err(MobileStoreError::storage)?;
        if status != "active" {
            return Ok(None);
        }
        let id: String = row.try_get("id").map_err(MobileStoreError::storage)?;
        let user = mobile_user(
            &id,
            row.try_get("email").map_err(MobileStoreError::storage)?,
            row.try_get("display_name")
                .map_err(MobileStoreError::storage)?,
            &row.try_get::<String, _>("role")
                .map_err(MobileStoreError::storage)?,
        )?;
        sqlx::query(
            "INSERT INTO mobile_devices
             (id, user_id, device_name, platform, app_version, status,
              access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at,
              created_at, updated_at, last_seen_at)
             VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(device.id.as_str())
        .bind(device.user_id.as_str())
        .bind(&device.device_name)
        .bind(device.platform.as_str())
        .bind(&device.app_version)
        .bind(&credential.access_token_hash)
        .bind(&credential.refresh_token_hash)
        .bind(credential.access_expires_at)
        .bind(credential.refresh_expires_at)
        .bind(device.created_at)
        .bind(device.updated_at)
        .bind(device.last_seen_at)
        .execute(&mut *tx)
        .await
        .map_err(MobileStoreError::storage)?;
        tx.commit().await.map_err(MobileStoreError::storage)?;
        Ok(Some(MobileActor {
            device: device.clone(),
            user,
        }))
    }

    async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError> {
        let rows = sqlx::query(
            "SELECT id, user_id, device_name, platform, app_version, status,
                    created_at, updated_at, last_seen_at, revoked_at
             FROM mobile_devices ORDER BY created_at DESC",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        rows.iter().map(device_from_row).collect()
    }

    async fn list_devices_for_user(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<MobileDevice>, MobileStoreError> {
        let rows = sqlx::query(
            "SELECT id, user_id, device_name, platform, app_version, status,
                    created_at, updated_at, last_seen_at, revoked_at
             FROM mobile_devices WHERE user_id = $1 ORDER BY created_at DESC",
        )
        .bind(user_id.as_str())
        .fetch_all(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        rows.iter().map(device_from_row).collect()
    }

    async fn authenticate_access(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<MobileActor>, MobileStoreError> {
        let row = sqlx::query(
            "SELECT m.*, u.email, u.display_name, u.role, u.status AS user_status
             FROM mobile_devices m JOIN users u ON u.id = m.user_id
             WHERE m.access_token_hash = $1 AND m.access_token_hash <> ''
               AND m.status = 'active'",
        )
        .bind(token_hash)
        .fetch_optional(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let expires: Option<OffsetDateTime> = row
            .try_get("access_expires_at")
            .map_err(MobileStoreError::storage)?;
        let user_status: String = row
            .try_get("user_status")
            .map_err(MobileStoreError::storage)?;
        if expires.is_none_or(|expires| now >= expires) || user_status != "active" {
            return Ok(None);
        }
        actor_from_row(&row).map(Some)
    }

    async fn rotate_refresh(
        &self,
        presented_hash: &str,
        credential: &MobileCredential,
        reuse_grace: Duration,
        now: OffsetDateTime,
    ) -> Result<Option<RefreshRotation>, MobileStoreError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(MobileStoreError::storage)?;
        let row = sqlx::query(
            "SELECT * FROM mobile_devices
             WHERE status = 'active' AND (
                 refresh_token_hash = $1 OR
                 ($3::boolean AND previous_refresh_token_hash = $1 AND previous_refresh_expires_at > $2)
             ) FOR UPDATE",
        )
        .bind(presented_hash)
        .bind(now)
        .bind(reuse_grace > Duration::ZERO)
        .fetch_optional(&mut *tx)
        .await
        .map_err(MobileStoreError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let device_id: String = row.try_get("id").map_err(MobileStoreError::storage)?;
        let user_id: String = row.try_get("user_id").map_err(MobileStoreError::storage)?;
        let current_hash: Option<String> = row
            .try_get("refresh_token_hash")
            .map_err(MobileStoreError::storage)?;
        let current_expires: Option<OffsetDateTime> = row
            .try_get("refresh_expires_at")
            .map_err(MobileStoreError::storage)?;
        let rotated = current_hash.as_deref() == Some(presented_hash);
        if rotated {
            if current_expires.is_none_or(|expires| now >= expires) {
                return Ok(None);
            }
        } else {
            let previous_expires: Option<OffsetDateTime> = row
                .try_get("previous_refresh_expires_at")
                .map_err(MobileStoreError::storage)?;
            if previous_expires.is_none_or(|expires| now >= expires)
                || current_hash.as_deref().unwrap_or("").is_empty()
            {
                return Ok(None);
            }
        }
        let user = load_active_user(&mut tx, &user_id).await?;
        let Some(user) = user else {
            return Ok(None);
        };
        let mut retired_deadline = now + reuse_grace;
        if let Some(expires) = current_expires {
            retired_deadline = retired_deadline.min(expires);
        }
        let result = if rotated {
            sqlx::query(
                "UPDATE mobile_devices SET
                 access_token_hash = $2, access_expires_at = $3,
                 refresh_token_hash = $4, refresh_expires_at = $5,
                 previous_refresh_token_hash = $1, previous_refresh_expires_at = $6,
                 last_seen_at = $7, updated_at = $7
                 WHERE id = $8 AND status = 'active' AND refresh_token_hash = $1",
            )
            .bind(presented_hash)
            .bind(&credential.access_token_hash)
            .bind(credential.access_expires_at)
            .bind(&credential.refresh_token_hash)
            .bind(credential.refresh_expires_at)
            .bind(retired_deadline)
            .bind(now)
            .bind(&device_id)
            .execute(&mut *tx)
            .await
            .map_err(MobileStoreError::storage)?
        } else {
            sqlx::query(
                "UPDATE mobile_devices SET
                 access_token_hash = $2, access_expires_at = $3,
                 refresh_token_hash = $1, refresh_expires_at = $4,
                 previous_refresh_token_hash = $5, previous_refresh_expires_at = $6,
                 last_seen_at = $7, updated_at = $7
                 WHERE id = $8 AND status = 'active' AND previous_refresh_token_hash = $1",
            )
            .bind(presented_hash)
            .bind(&credential.access_token_hash)
            .bind(credential.access_expires_at)
            .bind(credential.refresh_expires_at)
            .bind(current_hash)
            .bind(retired_deadline)
            .bind(now)
            .bind(&device_id)
            .execute(&mut *tx)
            .await
            .map_err(MobileStoreError::storage)?
        };
        if result.rows_affected() != 1 {
            return Ok(None);
        }
        let mut device = device_from_row(&row)?;
        device.updated_at = now;
        device.last_seen_at = Some(now);
        tx.commit().await.map_err(MobileStoreError::storage)?;
        Ok(Some(RefreshRotation {
            actor: MobileActor { device, user },
            rotated,
            access_expires_at: credential.access_expires_at,
            refresh_expires_at: credential.refresh_expires_at,
        }))
    }

    async fn revoke_device(
        &self,
        device_id: &MobileDeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError> {
        let result = sqlx::query(
            "UPDATE mobile_devices SET status = 'revoked',
             access_token_hash = '', refresh_token_hash = '', previous_refresh_token_hash = '',
             access_expires_at = NULL, refresh_expires_at = NULL,
             previous_refresh_expires_at = NULL, revoked_at = $2, updated_at = $2
             WHERE id = $1",
        )
        .bind(device_id.as_str())
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn revoke_device_for_user(
        &self,
        user_id: &UserId,
        device_id: &MobileDeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError> {
        let result = sqlx::query(
            "UPDATE mobile_devices SET status = 'revoked',
             access_token_hash = '', refresh_token_hash = '', previous_refresh_token_hash = '',
             access_expires_at = NULL, refresh_expires_at = NULL,
             previous_refresh_expires_at = NULL, revoked_at = $3, updated_at = $3
             WHERE id = $1 AND user_id = $2",
        )
        .bind(device_id.as_str())
        .bind(user_id.as_str())
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(MobileStoreError::storage)?;
        Ok(result.rows_affected() == 1)
    }
}

async fn load_active_user(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: &str,
) -> Result<Option<MobileUser>, MobileStoreError> {
    let row = sqlx::query(
        "SELECT id, email, display_name, role, status FROM users WHERE id = $1 FOR UPDATE",
    )
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(MobileStoreError::storage)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let status: String = row.try_get("status").map_err(MobileStoreError::storage)?;
    if status != "active" {
        return Ok(None);
    }
    let id: String = row.try_get("id").map_err(MobileStoreError::storage)?;
    mobile_user(
        &id,
        row.try_get("email").map_err(MobileStoreError::storage)?,
        row.try_get("display_name")
            .map_err(MobileStoreError::storage)?,
        &row.try_get::<String, _>("role")
            .map_err(MobileStoreError::storage)?,
    )
    .map(Some)
}

fn actor_from_row(row: &PgRow) -> Result<MobileActor, MobileStoreError> {
    let user_id: String = row.try_get("user_id").map_err(MobileStoreError::storage)?;
    Ok(MobileActor {
        device: device_from_row(row)?,
        user: mobile_user(
            &user_id,
            row.try_get("email").map_err(MobileStoreError::storage)?,
            row.try_get("display_name")
                .map_err(MobileStoreError::storage)?,
            &row.try_get::<String, _>("role")
                .map_err(MobileStoreError::storage)?,
        )?,
    })
}

fn device_from_row(row: &PgRow) -> Result<MobileDevice, MobileStoreError> {
    let id: String = row.try_get("id").map_err(MobileStoreError::storage)?;
    let user_id: String = row.try_get("user_id").map_err(MobileStoreError::storage)?;
    let platform: String = row.try_get("platform").map_err(MobileStoreError::storage)?;
    let platform = match platform.as_str() {
        "ios" => MobilePlatform::Ios,
        "android" => MobilePlatform::Android,
        _ => return Err(MobileStoreError::invalid_data("invalid mobile platform")),
    };
    Ok(MobileDevice {
        id: MobileDeviceId::new(id)
            .map_err(|error| MobileStoreError::invalid_data(error.to_string()))?,
        user_id: UserId::new(user_id)
            .map_err(|error| MobileStoreError::invalid_data(error.to_string()))?,
        device_name: row
            .try_get("device_name")
            .map_err(MobileStoreError::storage)?,
        platform,
        app_version: row
            .try_get("app_version")
            .map_err(MobileStoreError::storage)?,
        status: row.try_get("status").map_err(MobileStoreError::storage)?,
        created_at: row
            .try_get("created_at")
            .map_err(MobileStoreError::storage)?,
        updated_at: row
            .try_get("updated_at")
            .map_err(MobileStoreError::storage)?,
        last_seen_at: row
            .try_get("last_seen_at")
            .map_err(MobileStoreError::storage)?,
        revoked_at: row
            .try_get("revoked_at")
            .map_err(MobileStoreError::storage)?,
    })
}

fn mobile_user(
    id: &str,
    email: String,
    display_name: String,
    role: &str,
) -> Result<MobileUser, MobileStoreError> {
    Ok(MobileUser {
        id: UserId::new(id).map_err(|error| MobileStoreError::invalid_data(error.to_string()))?,
        email,
        display_name,
        role: Role::from_str(role)
            .map_err(|error| MobileStoreError::invalid_data(error.to_string()))?,
    })
}
