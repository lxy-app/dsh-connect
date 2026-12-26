use async_trait::async_trait;
use dsh_connect_app::{
    AdminError, AdminStore, AdminUser, ApprovalPolicy, AuditEntry, AuditOverview, AuditPage,
    AuditQuery, CreateUserInput, UpdateUserInput, UserUpdateOutcome, normalize_mobile_email,
};
use dsh_connect_domain::{DeviceId, Role, UserId};
use sqlx::{Postgres, QueryBuilder, Row};
use time::OffsetDateTime;

use crate::{access_policy::PgAccessPolicyStore, devices::PgDeviceStore, postgres::PgDatabase};
use dsh_connect_app::{
    AccessPolicy, AccessPolicyStore, AdminDevice, DeviceStore,
    admin_access::{AdminAccessError, AdminAccessStore, ExpertRelease, ExpertReleaseStatus},
};

#[derive(Debug, Clone)]
pub struct PgAdminStore {
    database: PgDatabase,
}

impl PgAdminStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }

    pub async fn ensure_owner(
        &self,
        email: &str,
        display_name: &str,
        password: &str,
    ) -> Result<(), AdminError> {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(self.database.pool())
            .await
            .map_err(AdminError::storage)?;
        if count > 0 {
            return Ok(());
        }
        let password_hash =
            bcrypt::hash(password, bcrypt::DEFAULT_COST).map_err(AdminError::storage)?;
        sqlx::query(
            "INSERT INTO users
             (id,email,display_name,password_hash,role,status,created_at,updated_at)
             VALUES ('usr_owner',$1,$2,$3,'owner','active',now(),now())
             ON CONFLICT (email) DO NOTHING",
        )
        .bind(normalize_mobile_email(email))
        .bind(display_name)
        .bind(password_hash)
        .execute(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        Ok(())
    }

    pub async fn ensure_approval_policy(&self) -> Result<(), AdminError> {
        sqlx::query(
            "INSERT INTO approval_policies (id, remote_enabled, ttl_seconds, revision, created_at, updated_at)
             VALUES ('default', true, 600, 1, now(), now()) ON CONFLICT (id) DO NOTHING",
        )
        .execute(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        Ok(())
    }
}

#[async_trait]
impl AdminStore for PgAdminStore {
    async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError> {
        let rows = sqlx::query(
            "SELECT id, email, display_name, role, status, last_login_at, created_at, updated_at
             FROM users ORDER BY created_at ASC",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        rows.iter().map(admin_user).collect()
    }

    async fn user_for_login(
        &self,
        normalized_email: &str,
    ) -> Result<Option<(AdminUser, String)>, AdminError> {
        let row = sqlx::query(
            "SELECT id, email, display_name, role, status, last_login_at, created_at, updated_at,
                    password_hash
             FROM users WHERE email = $1",
        )
        .bind(normalized_email)
        .fetch_optional(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let password_hash = row.get(8);
        Ok(Some((admin_user(&row)?, password_hash)))
    }

    async fn create_session(
        &self,
        token_hash: &str,
        session_id: &str,
        user_id: &UserId,
        expires_at: OffsetDateTime,
        source_ip: &str,
        user_agent: &str,
    ) -> Result<(), AdminError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(AdminError::storage)?;
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM users WHERE id = $1 FOR UPDATE")
                .bind(user_id.as_str())
                .fetch_optional(&mut *tx)
                .await
                .map_err(AdminError::storage)?;
        if status.as_deref() != Some("active") {
            return Err(AdminError::Forbidden);
        }
        let now = OffsetDateTime::now_utc();
        sqlx::query(
            "INSERT INTO admin_sessions
             (id, token_hash, user_id, created_at, expires_at, source_ip, user_agent)
             VALUES ($1,$2,$3,$4,$5,$6,$7)",
        )
        .bind(session_id)
        .bind(token_hash)
        .bind(user_id.as_str())
        .bind(now)
        .bind(expires_at)
        .bind(source_ip)
        .bind(user_agent)
        .execute(&mut *tx)
        .await
        .map_err(AdminError::storage)?;
        sqlx::query("UPDATE users SET last_login_at = $2, updated_at = $2 WHERE id = $1")
            .bind(user_id.as_str())
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        tx.commit().await.map_err(AdminError::storage)
    }

    async fn session_user(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminUser>, AdminError> {
        let row = sqlx::query(
            "SELECT u.id, u.email, u.display_name, u.role, u.status
                    , u.last_login_at, u.created_at, u.updated_at
             FROM admin_sessions s JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.status = 'active'",
        )
        .bind(token_hash)
        .bind(now)
        .fetch_optional(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(admin_user(&row)?))
    }

    async fn revoke_session(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<bool, AdminError> {
        let result = sqlx::query(
            "UPDATE admin_sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL",
        )
        .bind(token_hash)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn append_audit(&self, entry: &AuditEntry) -> Result<(), AdminError> {
        sqlx::query(
            "INSERT INTO audit_entries
             (occurred_at, actor, action, request_id, device_id, session_id, result, error_code, source_ip, details)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        )
        .bind(entry.occurred_at)
        .bind(&entry.actor)
        .bind(&entry.action)
        .bind(&entry.request_id)
        .bind(&entry.device_id)
        .bind(&entry.session_id)
        .bind(&entry.result)
        .bind(&entry.error_code)
        .bind(&entry.source_ip)
        .bind(&entry.details)
        .execute(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        Ok(())
    }

    async fn audit_page(&self, query: &AuditQuery) -> Result<AuditPage, AdminError> {
        let mut count = QueryBuilder::<Postgres>::new("SELECT COUNT(*) FROM audit_entries");
        let mut list = QueryBuilder::<Postgres>::new(
            "SELECT id, occurred_at, actor, action, request_id, device_id, session_id,
                    result, error_code, source_ip, details FROM audit_entries",
        );
        for builder in [&mut count, &mut list] {
            builder.push(" WHERE TRUE");
            if let Some(actor) = &query.actor {
                builder.push(" AND actor = ").push_bind(actor.clone());
            }
            if let Some(action) = &query.action {
                builder.push(" AND action = ").push_bind(action.clone());
            }
            if let Some(device_id) = &query.device_id {
                builder
                    .push(" AND device_id = ")
                    .push_bind(device_id.clone());
            }
            if let Some(result) = &query.result {
                builder.push(" AND result = ").push_bind(result.clone());
            }
            if let Some(from) = query.from {
                builder.push(" AND occurred_at >= ").push_bind(from);
            }
            if let Some(to) = query.to {
                builder.push(" AND occurred_at <= ").push_bind(to);
            }
        }
        let total = count
            .build_query_scalar()
            .fetch_one(self.database.pool())
            .await
            .map_err(AdminError::storage)?;
        let rows = list
            .push(" ORDER BY occurred_at DESC, id DESC LIMIT ")
            .push_bind(query.limit)
            .push(" OFFSET ")
            .push_bind(query.offset)
            .build()
            .fetch_all(self.database.pool())
            .await
            .map_err(AdminError::storage)?;
        Ok(AuditPage {
            entries: rows.into_iter().map(audit_row).collect::<Result<_, _>>()?,
            total,
            limit: query.limit,
            offset: query.offset,
        })
    }

    async fn audit_overview(&self) -> Result<AuditOverview, AdminError> {
        let device_counts = sqlx::query(
            "SELECT COUNT(*),
                    COUNT(*) FILTER (WHERE status = 'online'),
                    COUNT(*) FILTER (WHERE status = 'offline'),
                    COUNT(*) FILTER (WHERE status = 'waiting_desktop_authorization'),
                    COUNT(*) FILTER (WHERE status = 'revoked')
             FROM devices",
        )
        .fetch_one(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let user_counts = sqlx::query(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE status = 'active'),
                    COUNT(*) FILTER (WHERE status <> 'active') FROM users",
        )
        .fetch_one(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let audit_entries: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries")
            .fetch_one(self.database.pool())
            .await
            .map_err(AdminError::storage)?;
        let rows = sqlx::query(
            "SELECT id, occurred_at, actor, action, request_id, device_id, session_id,
                    result, error_code, source_ip, details
             FROM audit_entries ORDER BY occurred_at DESC, id DESC LIMIT 5",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let recent_activity = rows.into_iter().map(audit_row).collect::<Result<_, _>>()?;
        Ok(AuditOverview {
            devices_total: device_counts.get(0),
            devices_online: device_counts.get(1),
            devices_offline: device_counts.get(2),
            devices_waiting: device_counts.get(3),
            devices_revoked: device_counts.get(4),
            users_total: user_counts.get(0),
            users_active: user_counts.get(1),
            users_disabled: user_counts.get(2),
            audit_entries,
            recent_activity,
        })
    }

    async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
        let row = sqlx::query(
            "SELECT remote_enabled, ttl_seconds, revision, created_at, updated_at
             FROM approval_policies WHERE id = 'default'",
        )
        .fetch_optional(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        Ok(row.map(|row| ApprovalPolicy {
            remote_enabled: row.get(0),
            ttl_seconds: row.get::<i64, _>(1) as i32,
            revision: row.get(2),
            created_at: row.get(3),
            updated_at: row.get(4),
        }))
    }

    async fn update_approval_policy(
        &self,
        expected_revision: i64,
        remote_enabled: Option<bool>,
        ttl_seconds: Option<i32>,
    ) -> Result<ApprovalPolicy, AdminError> {
        let policy = sqlx::query(
            "UPDATE approval_policies
             SET remote_enabled = COALESCE($2, remote_enabled),
                 ttl_seconds = COALESCE($3, ttl_seconds),
                 revision = revision + 1, updated_at = now()
             WHERE id = 'default' AND revision = $1
             RETURNING remote_enabled, ttl_seconds, revision, created_at, updated_at",
        )
        .bind(expected_revision)
        .bind(remote_enabled)
        .bind(ttl_seconds)
        .fetch_optional(self.database.pool())
        .await
        .map_err(AdminError::storage)?;
        let Some(policy) = policy else {
            return Err(AdminError::Conflict);
        };
        Ok(ApprovalPolicy {
            remote_enabled: policy.get(0),
            ttl_seconds: policy.get::<i64, _>(1) as i32,
            revision: policy.get(2),
            created_at: policy.get(3),
            updated_at: policy.get(4),
        })
    }

    async fn create_user(
        &self,
        user_id: &UserId,
        input: CreateUserInput,
    ) -> Result<AdminUser, AdminError> {
        let password_hash =
            bcrypt::hash(&input.password, bcrypt::DEFAULT_COST).map_err(AdminError::storage)?;
        let row = sqlx::query(
            "INSERT INTO users
             (id, email, display_name, password_hash, role, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, 'active', now(), now())
             RETURNING id, email, display_name, role, status, last_login_at, created_at, updated_at",
        )
        .bind(user_id.as_str())
        .bind(normalize_mobile_email(&input.email))
        .bind(&input.display_name)
        .bind(password_hash)
        .bind(input.role.as_str())
        .fetch_one(self.database.pool())
        .await
        .map_err(map_create_user_error)?;
        admin_user(&row)
    }

    async fn update_user(
        &self,
        user_id: &UserId,
        input: UpdateUserInput,
        forbid_owner_target: bool,
    ) -> Result<UserUpdateOutcome, AdminError> {
        let password_hash = input
            .password
            .as_deref()
            .map(|password| bcrypt::hash(password, bcrypt::DEFAULT_COST))
            .transpose()
            .map_err(AdminError::storage)?;

        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(AdminError::storage)?;
        let active_owner_count = if input.role.is_some() || input.status.is_some() {
            lock_active_owners(&mut tx).await?
        } else {
            0
        };
        let target = sqlx::query("SELECT role, status FROM users WHERE id = $1 FOR UPDATE")
            .bind(user_id.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        let Some(target) = target else {
            return Err(AdminError::NotFound);
        };
        let target_role: Role = target
            .get::<String, _>(0)
            .parse()
            .map_err(AdminError::storage)?;
        let target_status: String = target.get(1);
        if forbid_owner_target && target_role == Role::Owner {
            return Err(AdminError::OwnerUpdateForbidden);
        }
        let removes_active_owner = target_role == Role::Owner
            && target_status == "active"
            && (input.role.is_some_and(|role| role != Role::Owner)
                || input
                    .status
                    .as_deref()
                    .is_some_and(|status| status != "active"));
        if removes_active_owner && active_owner_count <= 1 {
            return Err(AdminError::LastActiveOwner);
        }

        let row = sqlx::query(
            "UPDATE users
             SET display_name = COALESCE($2, display_name),
                 role = COALESCE($3, role),
                 status = COALESCE($4, status),
                 password_hash = COALESCE($5, password_hash),
                 updated_at = now()
             WHERE id = $1 AND (NOT $6 OR role <> 'owner')
             RETURNING id, email, display_name, role, status, last_login_at, created_at, updated_at",
        )
        .bind(user_id.as_str())
        .bind(input.display_name.as_deref())
        .bind(input.role.map(Role::as_str))
        .bind(input.status.as_deref())
        .bind(password_hash.as_deref())
        .bind(forbid_owner_target)
        .fetch_optional(&mut *tx)
        .await
        .map_err(AdminError::storage)?;
        let Some(row) = row else {
            return Err(AdminError::NotFound);
        };
        let user = admin_user(&row)?;

        let owned_device_ids = if input.status.as_deref() == Some("disabled") {
            revoke_user_personal_resources(&mut tx, user_id.as_str()).await?
        } else {
            Vec::new()
        };
        tx.commit().await.map_err(AdminError::storage)?;

        Ok(UserUpdateOutcome {
            user,
            owned_device_ids,
        })
    }

    async fn delete_user(&self, user_id: &UserId) -> Result<Vec<DeviceId>, AdminError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(AdminError::storage)?;
        let active_owner_count = lock_active_owners(&mut tx).await?;
        let target = sqlx::query("SELECT role, status FROM users WHERE id = $1 FOR UPDATE")
            .bind(user_id.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        let Some(target) = target else {
            return Err(AdminError::NotFound);
        };
        let target_role: Role = target
            .get::<String, _>(0)
            .parse()
            .map_err(AdminError::storage)?;
        let target_status: String = target.get(1);
        if target_role == Role::Owner && target_status == "active" && active_owner_count <= 1 {
            return Err(AdminError::LastActiveOwner);
        }

        let owned_device_ids = revoke_user_personal_resources(&mut tx, user_id.as_str()).await?;
        // Remove dependents before their referenced mobile_devices and users rows; owned
        // desktop rows stay revoked for audit, matching Go's DeleteUser.
        sqlx::query(
            "DELETE FROM mobile_access_grants
             WHERE user_id = $1
                OR mobile_device_id IN (SELECT id FROM mobile_devices WHERE user_id = $1)",
        )
        .bind(user_id.as_str())
        .execute(&mut *tx)
        .await
        .map_err(AdminError::storage)?;
        sqlx::query(
            "DELETE FROM mobile_pairing_codes
             WHERE user_id = $1
                OR mobile_device_id IN (SELECT id FROM mobile_devices WHERE user_id = $1)",
        )
        .bind(user_id.as_str())
        .execute(&mut *tx)
        .await
        .map_err(AdminError::storage)?;
        sqlx::query("DELETE FROM mobile_workspace_preferences WHERE user_id = $1")
            .bind(user_id.as_str())
            .execute(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        sqlx::query("DELETE FROM mobile_devices WHERE user_id = $1")
            .bind(user_id.as_str())
            .execute(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        let deleted = sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id.as_str())
            .execute(&mut *tx)
            .await
            .map_err(AdminError::storage)?;
        if deleted.rows_affected() != 1 {
            return Err(AdminError::NotFound);
        }
        tx.commit().await.map_err(AdminError::storage)?;
        Ok(owned_device_ids)
    }
}

#[async_trait]
impl dsh_connect_app::AdminSettingsStore for PgAdminStore {
    async fn database_connected(&self) -> bool {
        sqlx::query_scalar::<_, i32>("SELECT 1")
            .fetch_one(self.database.pool())
            .await
            .is_ok()
    }
}

async fn lock_active_owners(tx: &mut sqlx::Transaction<'_, Postgres>) -> Result<i64, AdminError> {
    let rows = sqlx::query(
        "SELECT id FROM users WHERE role = 'owner' AND status = 'active' ORDER BY id ASC FOR UPDATE",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(AdminError::storage)?;
    i64::try_from(rows.len()).map_err(AdminError::storage)
}

async fn revoke_user_personal_resources(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    user_id: &str,
) -> Result<Vec<DeviceId>, AdminError> {
    let mut owned_ids = sqlx::query_scalar::<_, String>(
        "UPDATE devices
         SET device_token_hash = '', pairing_token_hash = '', pairing_expires_at = NULL,
             status = 'revoked', updated_at = now()
         WHERE owner_user_id = $1
         RETURNING id",
    )
    .bind(user_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(AdminError::storage)?;
    owned_ids.sort();
    let mut owned_device_ids = Vec::with_capacity(owned_ids.len());
    for id in owned_ids {
        owned_device_ids.push(DeviceId::new(id).map_err(AdminError::storage)?);
    }
    sqlx::query("DELETE FROM pairing_codes WHERE created_by_user_id = $1 OR owner_user_id = $1")
        .bind(user_id)
        .execute(&mut **tx)
        .await
        .map_err(AdminError::storage)?;
    sqlx::query("DELETE FROM admin_sessions WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut **tx)
        .await
        .map_err(AdminError::storage)?;
    sqlx::query(
        "UPDATE mobile_devices
         SET status = 'revoked',
             access_token_hash = '', refresh_token_hash = '', previous_refresh_token_hash = '',
             access_expires_at = NULL, refresh_expires_at = NULL,
             previous_refresh_expires_at = NULL, revoked_at = now(), updated_at = now()
         WHERE user_id = $1",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await
    .map_err(AdminError::storage)?;
    Ok(owned_device_ids)
}

fn map_create_user_error(error: sqlx::Error) -> AdminError {
    if let sqlx::Error::Database(database) = &error
        && database.is_unique_violation()
    {
        return AdminError::EmailTaken;
    }
    AdminError::storage(error)
}

fn admin_user(row: &sqlx::postgres::PgRow) -> Result<AdminUser, AdminError> {
    Ok(AdminUser {
        id: UserId::new(row.get::<String, _>(0)).map_err(AdminError::storage)?,
        email: row.get(1),
        display_name: row.get(2),
        role: row
            .get::<String, _>(3)
            .parse()
            .map_err(AdminError::storage)?,
        status: row.get(4),
        last_login_at: row.get(5),
        created_at: row.get(6),
        updated_at: row.get(7),
    })
}

fn audit_row(row: sqlx::postgres::PgRow) -> Result<AuditEntry, AdminError> {
    Ok(AuditEntry {
        id: Some(row.get(0)),
        occurred_at: row.get(1),
        actor: row.get(2),
        action: row.get(3),
        request_id: row.get(4),
        device_id: row.get(5),
        session_id: row.get(6),
        result: row.get(7),
        error_code: row.get(8),
        source_ip: row.get(9),
        details: row.get(10),
    })
}

const EXPERT_RELEASE_SELECT: &str = "SELECT id, expert_id, version, sha256, status, revision,
        manifest_json, created_at, updated_at,
        COALESCE(submitted_by_device_id, '') AS submitted_by_device_id,
        COALESCE(submission_request_id, '') AS submission_request_id,
        COALESCE(reviewed_by, '') AS reviewed_by,
        reviewed_at,
        COALESCE(review_reason, '') AS review_reason,
        COALESCE(withdrawn_by, '') AS withdrawn_by,
        withdrawn_at,
        COALESCE(withdraw_reason, '') AS withdraw_reason
 FROM expert_releases";

#[async_trait]
impl AdminAccessStore for PgAdminStore {
    async fn user_exists(&self, user_id: &UserId) -> Result<bool, AdminAccessError> {
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)")
            .bind(user_id.as_str())
            .fetch_one(self.database.pool())
            .await
            .map_err(AdminAccessError::storage)
    }

    async fn enabled_policies(&self) -> Result<Vec<AccessPolicy>, AdminAccessError> {
        let policies = PgAccessPolicyStore::new(self.database.clone())
            .list()
            .await
            .map_err(AdminAccessError::storage)?;
        Ok(policies
            .into_iter()
            .filter(|policy| policy.enabled)
            .collect())
    }

    async fn devices(&self) -> Result<Vec<AdminDevice>, AdminAccessError> {
        PgDeviceStore::new(self.database.clone())
            .list()
            .await
            .map_err(AdminAccessError::storage)
    }

    async fn hidden_workspaces(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<(String, String)>, AdminAccessError> {
        sqlx::query_as(
            "SELECT device_id, workspace_id FROM mobile_workspace_preferences
             WHERE user_id = $1 AND visible = false",
        )
        .bind(user_id.as_str())
        .fetch_all(self.database.pool())
        .await
        .map_err(AdminAccessError::storage)
    }

    async fn expert_releases(
        &self,
        status: Option<ExpertReleaseStatus>,
    ) -> Result<Vec<ExpertRelease>, AdminAccessError> {
        let mut query = QueryBuilder::<Postgres>::new(EXPERT_RELEASE_SELECT);
        if let Some(status) = status {
            query.push(" WHERE status = ").push_bind(status.as_str());
        }
        query.push(" ORDER BY created_at DESC, id DESC");
        let rows = query
            .build()
            .fetch_all(self.database.pool())
            .await
            .map_err(AdminAccessError::storage)?;
        rows.iter().map(expert_release_row).collect()
    }

    async fn expert_release(
        &self,
        release_id: &str,
    ) -> Result<Option<ExpertRelease>, AdminAccessError> {
        let sql = format!("{EXPERT_RELEASE_SELECT} WHERE id = $1");
        let row = sqlx::query(&sql)
            .bind(release_id)
            .fetch_optional(self.database.pool())
            .await
            .map_err(AdminAccessError::storage)?;
        row.as_ref().map(expert_release_row).transpose()
    }
}

fn expert_release_row(row: &sqlx::postgres::PgRow) -> Result<ExpertRelease, AdminAccessError> {
    Ok(ExpertRelease {
        release_id: row.try_get("id").map_err(AdminAccessError::storage)?,
        expert_id: row
            .try_get("expert_id")
            .map_err(AdminAccessError::storage)?,
        version: row.try_get("version").map_err(AdminAccessError::storage)?,
        sha256: row.try_get("sha256").map_err(AdminAccessError::storage)?,
        status: row.try_get("status").map_err(AdminAccessError::storage)?,
        revision: row.try_get("revision").map_err(AdminAccessError::storage)?,
        manifest_json: row
            .try_get("manifest_json")
            .map_err(AdminAccessError::storage)?,
        created_at: row
            .try_get::<OffsetDateTime, _>("created_at")
            .map_err(AdminAccessError::storage)?
            .to_offset(time::UtcOffset::UTC),
        updated_at: row
            .try_get::<OffsetDateTime, _>("updated_at")
            .map_err(AdminAccessError::storage)?
            .to_offset(time::UtcOffset::UTC),
        submitted_by_device_id: row
            .try_get("submitted_by_device_id")
            .map_err(AdminAccessError::storage)?,
        submission_request_id: row
            .try_get("submission_request_id")
            .map_err(AdminAccessError::storage)?,
        reviewed_by: row
            .try_get("reviewed_by")
            .map_err(AdminAccessError::storage)?,
        reviewed_at: row
            .try_get::<Option<OffsetDateTime>, _>("reviewed_at")
            .map_err(AdminAccessError::storage)?,
        review_reason: row
            .try_get("review_reason")
            .map_err(AdminAccessError::storage)?,
        withdrawn_by: row
            .try_get("withdrawn_by")
            .map_err(AdminAccessError::storage)?,
        withdrawn_at: row
            .try_get::<Option<OffsetDateTime>, _>("withdrawn_at")
            .map_err(AdminAccessError::storage)?,
        withdraw_reason: row
            .try_get("withdraw_reason")
            .map_err(AdminAccessError::storage)?,
    })
}
