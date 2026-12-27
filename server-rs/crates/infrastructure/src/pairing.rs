use async_trait::async_trait;
use dsh_connect_app::{NewPairingDevice, PairingCodeView, PairingError, PairingStore, Workspace};
use dsh_connect_domain::{DeviceId, Scope};
use serde::Serialize;
use sqlx::Row;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgPairingStore {
    database: PgDatabase,
}

impl PgPairingStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl PairingStore for PgPairingStore {
    async fn create_code(
        &self,
        code_hash: &str,
        created_by_user_id: Option<&str>,
        owner_user_id: Option<&str>,
        created_at: OffsetDateTime,
        expires_at: OffsetDateTime,
    ) -> Result<i64, PairingError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(PairingError::storage)?;
        if let Some(owner_user_id) = owner_user_id {
            let status = sqlx::query_scalar::<_, String>(
                "SELECT status FROM users WHERE id = $1 FOR UPDATE",
            )
            .bind(owner_user_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(PairingError::storage)?;
            if status.as_deref() != Some("active") {
                return Err(PairingError::AccountDisabled);
            }
        }
        let id = sqlx::query_scalar(
            "INSERT INTO pairing_codes
             (code_hash, created_by_user_id, owner_user_id, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5) RETURNING id",
        )
        .bind(code_hash)
        .bind(created_by_user_id)
        .bind(owner_user_id)
        .bind(created_at)
        .bind(expires_at)
        .fetch_one(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        tx.commit().await.map_err(PairingError::storage)?;
        Ok(id)
    }

    async fn list_codes(
        &self,
        created_by_user_id: Option<&str>,
        limit: i64,
        now: OffsetDateTime,
    ) -> Result<Vec<PairingCodeView>, PairingError> {
        let rows = sqlx::query(
            "SELECT p.id, p.created_at, p.expires_at, p.used_at, p.device_id, d.status
             FROM pairing_codes p LEFT JOIN devices d ON d.id = p.device_id
             WHERE ($2::varchar IS NULL OR p.created_by_user_id = $2)
             ORDER BY p.created_at DESC, p.id DESC LIMIT $1",
        )
        .bind(limit)
        .bind(created_by_user_id)
        .fetch_all(self.database.pool())
        .await
        .map_err(PairingError::storage)?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let used_at: Option<OffsetDateTime> = row.get(3);
                let device_status: Option<String> = row.get(5);
                let state = if used_at.is_some() {
                    if device_status.as_deref() == Some("waiting_desktop_authorization") {
                        "waiting_desktop_authorization"
                    } else {
                        "used"
                    }
                } else if now >= row.get::<OffsetDateTime, _>(2) {
                    "expired"
                } else {
                    "active"
                };
                PairingCodeView {
                    pairing_id: row.get(0),
                    state: state.to_owned(),
                    created_at: row.get(1),
                    expires_at: row.get(2),
                    used_at,
                    device_id: row.get(4),
                }
            })
            .collect())
    }

    async fn begin(
        &self,
        code_hash: &str,
        device: &NewPairingDevice,
    ) -> Result<Option<String>, PairingError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(PairingError::storage)?;
        let code = sqlx::query_as::<_, (Option<String>, OffsetDateTime, Option<OffsetDateTime>)>(
            "SELECT owner_user_id, expires_at, used_at FROM pairing_codes
             WHERE code_hash = $1",
        )
        .bind(code_hash)
        .fetch_optional(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        let Some((owner, expires_at, used_at)) = code else {
            return Err(PairingError::CodeInvalid);
        };
        if used_at.is_some() {
            return Err(PairingError::CodeUsed);
        }
        if device.created_at >= expires_at {
            return Err(PairingError::CodeExpired);
        }
        let owner_account = if let Some(owner) = &owner {
            let account = sqlx::query_as::<_, (String, String, String)>(
                "SELECT display_name, email, status FROM users WHERE id = $1 FOR UPDATE",
            )
            .bind(owner)
            .fetch_optional(&mut *tx)
            .await
            .map_err(PairingError::storage)?;
            let Some((display_name, email, status)) = account else {
                return Err(PairingError::OwnerUnavailable);
            };
            if status != "active" {
                return Err(PairingError::OwnerUnavailable);
            }
            Some(format!("{display_name} ({email})"))
        } else {
            None
        };
        sqlx::query(
            "INSERT INTO devices
             (id, device_name, fingerprint, connector_version, owner_user_id, status,
              workspaces, scopes, pairing_token_hash, pairing_expires_at, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, 'waiting_desktop_authorization',
                     '[]'::jsonb, '[]'::jsonb, $6, $7, $8, $8)",
        )
        .bind(device.device_id.as_str())
        .bind(&device.device_name)
        .bind(&device.fingerprint)
        .bind(&device.connector_version)
        .bind(owner)
        .bind(&device.pairing_token_hash)
        .bind(device.pairing_expires_at)
        .bind(device.created_at)
        .execute(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        let consumed = sqlx::query(
            "UPDATE pairing_codes SET used_at = $2, device_id = $3
             WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2",
        )
        .bind(code_hash)
        .bind(device.created_at)
        .bind(device.device_id.as_str())
        .execute(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        if consumed.rows_affected() != 1 {
            let state = sqlx::query_as::<_, (bool, bool)>(
                "SELECT used_at IS NOT NULL, expires_at <= $2 FROM pairing_codes WHERE code_hash = $1",
            )
            .bind(code_hash)
            .bind(device.created_at)
            .fetch_optional(&mut *tx)
            .await
            .map_err(PairingError::storage)?;
            return Err(match state {
                Some((true, _)) => PairingError::CodeUsed,
                Some((_, true)) => PairingError::CodeExpired,
                _ => PairingError::CodeInvalid,
            });
        }
        tx.commit().await.map_err(PairingError::storage)?;
        Ok(owner_account)
    }

    async fn authorize(
        &self,
        device_id: &DeviceId,
        pairing_token_hash: &str,
        device_token_hash: &str,
        workspaces: &[Workspace],
        scopes: &[Scope],
        now: OffsetDateTime,
    ) -> Result<String, PairingError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(PairingError::storage)?;
        let record = sqlx::query_as::<_, (String, Option<String>, Option<OffsetDateTime>, String)>(
            "SELECT status, pairing_token_hash, pairing_expires_at, fingerprint
             FROM devices WHERE id = $1 FOR UPDATE",
        )
        .bind(device_id.as_str())
        .fetch_optional(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        let Some((status, stored_hash, expires_at, fingerprint)) = record else {
            return Err(PairingError::ChallengeInvalid);
        };
        if status != "waiting_desktop_authorization" {
            return Err(PairingError::AlreadyCompleted);
        }
        if expires_at.is_none_or(|expires| now >= expires) {
            return Err(PairingError::ChallengeExpired);
        }
        if !stored_hash
            .is_some_and(|hash| bool::from(hash.as_bytes().ct_eq(pairing_token_hash.as_bytes())))
        {
            return Err(PairingError::ChallengeInvalid);
        }
        let workspaces: Vec<StoredWorkspace> =
            workspaces.iter().map(StoredWorkspace::from).collect();
        let scopes: Vec<&str> = scopes.iter().map(|scope| scope.as_str()).collect();
        sqlx::query(
            "UPDATE devices SET device_token_hash = $2, pairing_token_hash = '',
             pairing_expires_at = NULL, workspaces = $3::jsonb, scopes = $4::jsonb,
             status = 'online', updated_at = $5, last_seen_at = $5
             WHERE id = $1 AND status = 'waiting_desktop_authorization'",
        )
        .bind(device_id.as_str())
        .bind(device_token_hash)
        .bind(serde_json::to_string(&workspaces).map_err(PairingError::storage)?)
        .bind(serde_json::to_string(&scopes).map_err(PairingError::storage)?)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(PairingError::storage)?;
        tx.commit().await.map_err(PairingError::storage)?;
        Ok(fingerprint)
    }
}

#[derive(Serialize)]
struct StoredWorkspace<'a> {
    id: &'a str,
    name: &'a str,
    path: &'a str,
    #[serde(rename = "mobileVisible", skip_serializing_if = "Option::is_none")]
    mobile_visible: Option<bool>,
}

impl<'a> From<&'a Workspace> for StoredWorkspace<'a> {
    fn from(workspace: &'a Workspace) -> Self {
        Self {
            id: workspace.id.as_str(),
            name: &workspace.name,
            path: &workspace.path,
            mobile_visible: workspace.mobile_visible,
        }
    }
}
