use async_trait::async_trait;
use dsh_connect_app::{
    ActivateInvitationInput, ActivatedInvitationUser, ActivationSessionInput, AdminUser,
    ConfirmEmailVerification, EmailVerificationInfo, Invitation, InvitationAuditEntry,
    InvitationError, InvitationStore, InvitationUserView, NewEmailVerification, NewInvitation,
};
use dsh_connect_domain::{Role, UserId};
use secrecy::ExposeSecret;
use sqlx::{Row, postgres::PgRow};
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgInvitationStore {
    database: PgDatabase,
}

impl PgInvitationStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl InvitationStore for PgInvitationStore {
    async fn create(&self, record: &NewInvitation) -> Result<Invitation, InvitationError> {
        let row = sqlx::query(
            "INSERT INTO invitations
             (id, code_hash, code_suffix, created_by, internal_note, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, code_suffix, created_by, internal_note, created_at, expires_at,
                       redeemed_by_user_id, redeemed_at, revoked_by, revoked_at",
        )
        .bind(&record.id)
        .bind(&record.code_hash)
        .bind(&record.code_suffix)
        .bind(&record.created_by)
        .bind(&record.internal_note)
        .bind(record.created_at)
        .bind(record.expires_at)
        .fetch_one(self.database.pool())
        .await
        .map_err(InvitationError::storage)?;
        Ok(invitation_from_row(&row))
    }

    async fn list(&self, limit: i64) -> Result<Vec<Invitation>, InvitationError> {
        let rows = sqlx::query(
            "SELECT i.id, i.code_suffix, i.created_by, i.internal_note, i.created_at, i.expires_at,
                    i.redeemed_by_user_id, i.redeemed_at, i.revoked_by, i.revoked_at,
                    u.id, u.email, u.display_name
             FROM invitations i
             LEFT JOIN users u ON u.id = i.redeemed_by_user_id
             ORDER BY i.created_at DESC
             LIMIT $1",
        )
        .bind(limit)
        .fetch_all(self.database.pool())
        .await
        .map_err(InvitationError::storage)?;
        Ok(rows.iter().map(invitation_from_joined_row).collect())
    }

    async fn revoke(
        &self,
        invitation_id: &str,
        revoked_by: &str,
        now: OffsetDateTime,
    ) -> Result<Invitation, InvitationError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(InvitationError::storage)?;
        let locked = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE id = $1 FOR UPDATE",
        )
        .bind(invitation_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(locked) = locked else {
            return Err(InvitationError::NotFound);
        };
        invitation_from_row(&locked).ensure_active(now)?;

        let updated = sqlx::query(
            "UPDATE invitations SET revoked_by = $2, revoked_at = $3 WHERE id = $1
             RETURNING id, code_suffix, created_by, internal_note, created_at, expires_at,
                       redeemed_by_user_id, redeemed_at, revoked_by, revoked_at",
        )
        .bind(invitation_id)
        .bind(revoked_by)
        .bind(now)
        .fetch_one(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        tx.commit().await.map_err(InvitationError::storage)?;
        Ok(invitation_from_row(&updated))
    }

    async fn find_by_code_hash(
        &self,
        code_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Invitation, InvitationError> {
        let row = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE code_hash = $1",
        )
        .bind(code_hash)
        .fetch_optional(self.database.pool())
        .await
        .map_err(InvitationError::storage)?;
        let Some(row) = row else {
            return Err(InvitationError::NotFound);
        };
        let record = invitation_from_row(&row);
        record.ensure_active(now)?;
        Ok(record)
    }

    async fn find_by_id(&self, invitation_id: &str) -> Result<Invitation, InvitationError> {
        let row = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE id = $1",
        )
        .bind(invitation_id)
        .fetch_optional(self.database.pool())
        .await
        .map_err(InvitationError::storage)?;
        let Some(row) = row else {
            return Err(InvitationError::NotFound);
        };
        Ok(invitation_from_row(&row))
    }

    async fn upsert_email_verification(
        &self,
        input: &NewEmailVerification,
    ) -> Result<EmailVerificationInfo, InvitationError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(InvitationError::storage)?;
        // Lock parent invitation first (invitation -> verification lock order matches Go).
        let invitation_row = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE id = $1 FOR UPDATE",
        )
        .bind(&input.invitation_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(invitation_row) = invitation_row else {
            return Err(InvitationError::NotFound);
        };
        invitation_from_row(&invitation_row).ensure_active(input.now)?;

        let email_taken =
            sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM users WHERE email = $1)")
                .bind(&input.email)
                .fetch_one(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
        if email_taken {
            return Err(InvitationError::EmailTaken);
        }

        let existing = sqlx::query(
            "SELECT id, last_sent_at FROM invitation_verifications
             WHERE invitation_id = $1 AND email = $2",
        )
        .bind(&input.invitation_id)
        .bind(&input.email)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;

        match existing {
            None => {
                sqlx::query(
                    "INSERT INTO invitation_verifications
                     (id, invitation_id, email, code_hash, code_expires_at, last_sent_at, failed_attempts, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, 0, $6, $6)",
                )
                .bind(&input.verification_id)
                .bind(&input.invitation_id)
                .bind(&input.email)
                .bind(&input.code_hash)
                .bind(input.code_expires_at)
                .bind(input.now)
                .execute(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
                tx.commit().await.map_err(InvitationError::storage)?;
                Ok(EmailVerificationInfo {
                    id: input.verification_id.clone(),
                    invitation_id: input.invitation_id.clone(),
                    email: input.email.clone(),
                    code_expires_at: input.code_expires_at,
                    last_sent_at: input.now,
                })
            }
            Some(row) => {
                let id: String = row.get(0);
                let last_sent_at: OffsetDateTime = row.get(1);
                if input.now - last_sent_at < time::Duration::seconds(60) {
                    return Err(InvitationError::VerificationRateLimited);
                }
                sqlx::query(
                    "UPDATE invitation_verifications
                     SET code_hash = $2, code_expires_at = $3, last_sent_at = $4, failed_attempts = 0,
                         activation_token_hash = NULL, activation_expires_at = NULL, verified_at = NULL,
                         consumed_at = NULL, activation_request_id = NULL,
                         activation_request_hash = '', activated_user_id = '', updated_at = $4
                     WHERE id = $1",
                )
                .bind(&id)
                .bind(&input.code_hash)
                .bind(input.code_expires_at)
                .bind(input.now)
                .execute(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
                tx.commit().await.map_err(InvitationError::storage)?;
                Ok(EmailVerificationInfo {
                    id,
                    invitation_id: input.invitation_id.clone(),
                    email: input.email.clone(),
                    code_expires_at: input.code_expires_at,
                    last_sent_at: input.now,
                })
            }
        }
    }

    async fn confirm_email_verification(
        &self,
        input: &ConfirmEmailVerification,
    ) -> Result<EmailVerificationInfo, InvitationError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(InvitationError::storage)?;
        // First unlocked identity read of immutable invitation_id, then invitation -> verification locks.
        let identity: Option<String> =
            sqlx::query_scalar("SELECT invitation_id FROM invitation_verifications WHERE id = $1")
                .bind(&input.verification_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
        let Some(invitation_id) = identity else {
            return Err(InvitationError::EmailCodeInvalid);
        };

        let invitation_row = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE id = $1 FOR UPDATE",
        )
        .bind(&invitation_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(invitation_row) = invitation_row else {
            return Err(InvitationError::NotFound);
        };

        let verification = sqlx::query(
            "SELECT id, code_hash, code_expires_at, failed_attempts, consumed_at
             FROM invitation_verifications WHERE id = $1 FOR UPDATE",
        )
        .bind(&input.verification_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(verification) = verification else {
            return Err(InvitationError::EmailCodeInvalid);
        };

        // Go status check order: invitation lifecycle -> consumed -> attempts lock -> expiry -> code.
        invitation_from_row(&invitation_row).ensure_active(input.now)?;
        let consumed_at: Option<OffsetDateTime> = verification.get(4);
        if consumed_at.is_some() {
            return Err(InvitationError::Used);
        }
        let failed_attempts: i64 = verification.get(3);
        if failed_attempts >= 5 {
            return Err(InvitationError::VerificationAttempts);
        }
        let code_expires_at: OffsetDateTime = verification.get(2);
        if input.now >= code_expires_at {
            return Err(InvitationError::EmailCodeExpired);
        }
        let stored_code_hash: String = verification.get(1);
        if stored_code_hash != input.code_hash {
            // Wrong-code attempt count is committed so transaction rollback cannot reset it.
            sqlx::query(
                "UPDATE invitation_verifications
                 SET failed_attempts = failed_attempts + 1, updated_at = $2 WHERE id = $1",
            )
            .bind(&input.verification_id)
            .bind(input.now)
            .execute(&mut *tx)
            .await
            .map_err(InvitationError::storage)?;
            tx.commit().await.map_err(InvitationError::storage)?;
            return Err(InvitationError::EmailCodeInvalid);
        }

        let updated = sqlx::query(
            "UPDATE invitation_verifications
             SET activation_token_hash = $2, activation_expires_at = $3, verified_at = $4,
                 failed_attempts = 0, updated_at = $4
             WHERE id = $1
             RETURNING id, invitation_id, email, code_expires_at, last_sent_at",
        )
        .bind(&input.verification_id)
        .bind(&input.activation_token_hash)
        .bind(input.activation_expires_at)
        .bind(input.now)
        .fetch_one(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let info = EmailVerificationInfo {
            id: updated.get(0),
            invitation_id: updated.get(1),
            email: updated.get(2),
            code_expires_at: updated.get(3),
            last_sent_at: updated.get(4),
        };
        tx.commit().await.map_err(InvitationError::storage)?;
        Ok(info)
    }

    async fn activate(
        &self,
        input: &ActivateInvitationInput,
    ) -> Result<ActivatedInvitationUser, InvitationError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(InvitationError::storage)?;
        // Identity read then invitation -> verification lock order (matches Go lockInvitationVerificationWithInvitation).
        let identity: Option<String> =
            sqlx::query_scalar("SELECT invitation_id FROM invitation_verifications WHERE id = $1")
                .bind(&input.verification_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
        let Some(invitation_id) = identity else {
            return Err(InvitationError::EmailCodeInvalid);
        };

        let invitation_row = sqlx::query(
            "SELECT id, code_suffix, created_by, internal_note, created_at, expires_at,
                    redeemed_by_user_id, redeemed_at, revoked_by, revoked_at
             FROM invitations WHERE id = $1 FOR UPDATE",
        )
        .bind(&invitation_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(invitation_row) = invitation_row else {
            return Err(InvitationError::NotFound);
        };
        let invitation = invitation_from_row(&invitation_row);

        let verification = sqlx::query(
            "SELECT activation_token_hash, activation_expires_at, activation_request_id,
                    activation_request_hash, activated_user_id, consumed_at, verified_at, email
             FROM invitation_verifications WHERE id = $1 FOR UPDATE",
        )
        .bind(&input.verification_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        let Some(verification) = verification else {
            return Err(InvitationError::EmailCodeInvalid);
        };

        let stored_token_hash: Option<String> = verification.get(0);
        let activation_expires_at: Option<OffsetDateTime> = verification.get(1);
        let activation_request_id: Option<String> = verification.get(2);
        let activation_request_hash: Option<String> = verification.get(3);
        let activated_user_id: Option<String> = verification.get(4);
        let consumed_at: Option<OffsetDateTime> = verification.get(5);
        let verified_at: Option<OffsetDateTime> = verification.get(6);
        let email: String = verification.get(7);

        // Exact Go order: token hash -> activation expiry -> replay/conflict/user -> consumed/verified -> invitation status -> email.
        if stored_token_hash.as_deref() != Some(input.activation_token_hash.as_str()) {
            return Err(InvitationError::ActivationInvalid);
        }
        match activation_expires_at {
            Some(expires_at) if input.now < expires_at => {}
            _ => return Err(InvitationError::ActivationInvalid),
        }

        if let Some(existing_request_id) = activation_request_id {
            let stored_request_hash = activation_request_hash.unwrap_or_default();
            let stored_activated_user_id = activated_user_id.unwrap_or_default();
            if existing_request_id != input.request_id
                || stored_request_hash != input.request_hash
                || stored_activated_user_id.is_empty()
            {
                return Err(InvitationError::ActivationConflict);
            }
            let user_row = sqlx::query(
                "SELECT id, email, display_name, role, status, last_login_at, created_at, updated_at
                 FROM users WHERE id = $1",
            )
            .bind(&stored_activated_user_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(InvitationError::storage)?;
            let Some(user_row) = user_row else {
                return Err(InvitationError::ActivationInvalid);
            };
            let user = admin_user_from_row(&user_row)?;
            if user.status != "active" {
                return Err(InvitationError::UserDisabled);
            }
            tx.commit().await.map_err(InvitationError::storage)?;
            return Ok(ActivatedInvitationUser { user, replay: true });
        }

        if consumed_at.is_some() || verified_at.is_none() {
            return Err(InvitationError::ActivationInvalid);
        }
        invitation.ensure_active(input.now)?;

        let email_taken =
            sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM users WHERE email = $1)")
                .bind(&email)
                .fetch_one(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
        if email_taken {
            return Err(InvitationError::EmailTaken);
        }

        let inserted = sqlx::query(
            "INSERT INTO users
             (id, email, display_name, password_hash, role, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'member', 'active', $5, $5)",
        )
        .bind(&input.user_id)
        .bind(&email)
        .bind(&input.display_name)
        .bind(&input.password_hash)
        .bind(input.now)
        .execute(&mut *tx)
        .await;
        if let Err(error) = inserted {
            if let sqlx::Error::Database(database_error) = &error
                && database_error.is_unique_violation()
            {
                // Unique email race maps to ErrUserEmailTaken and rolls back without consuming invitation.
                return Err(InvitationError::EmailTaken);
            }
            return Err(InvitationError::storage(error));
        }

        sqlx::query(
            "UPDATE invitations SET redeemed_by_user_id = $2, redeemed_at = $3 WHERE id = $1",
        )
        .bind(&invitation.id)
        .bind(&input.user_id)
        .bind(input.now)
        .execute(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        sqlx::query(
            "UPDATE invitation_verifications
             SET consumed_at = $2, activation_request_id = $3, activation_request_hash = $4,
                 activated_user_id = $5, updated_at = $2
             WHERE id = $1",
        )
        .bind(&input.verification_id)
        .bind(input.now)
        .bind(&input.request_id)
        .bind(&input.request_hash)
        .bind(&input.user_id)
        .execute(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        tx.commit().await.map_err(InvitationError::storage)?;

        Ok(ActivatedInvitationUser {
            user: AdminUser {
                id: UserId::new(&input.user_id).map_err(InvitationError::storage)?,
                email,
                display_name: input.display_name.clone(),
                role: Role::Member,
                status: "active".to_owned(),
                last_login_at: None,
                created_at: input.now,
                updated_at: input.now,
            },
            replay: false,
        })
    }

    async fn create_activation_session(
        &self,
        input: &ActivationSessionInput,
    ) -> Result<(), InvitationError> {
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(InvitationError::storage)?;
        let user_row =
            sqlx::query("SELECT status, password_hash FROM users WHERE id = $1 FOR UPDATE")
                .bind(&input.user_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(InvitationError::storage)?;
        let Some(user_row) = user_row else {
            return Err(InvitationError::UserDisabled);
        };
        let status: String = user_row.get(0);
        if status != "active" {
            return Err(InvitationError::UserDisabled);
        }

        if let Some(password) = &input.password {
            let stored_hash: String = user_row.get(1);
            let plain = password.expose_secret().to_owned();
            let verified = tokio::task::spawn_blocking(move || bcrypt::verify(plain, &stored_hash))
                .await
                .ok()
                .and_then(|result| result.ok())
                .unwrap_or(false);
            if !verified {
                // ErrInvitationActivationInvalid -> 409 invitation_activation_invalid.
                return Err(InvitationError::ActivationInvalid);
            }
        }

        sqlx::query(
            "INSERT INTO admin_sessions
             (id, token_hash, user_id, created_at, expires_at, source_ip, user_agent)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(&input.session_id)
        .bind(&input.token_hash)
        .bind(&input.user_id)
        .bind(input.now)
        .bind(input.expires_at)
        .bind(&input.source_ip)
        .bind(&input.user_agent)
        .execute(&mut *tx)
        .await
        .map_err(InvitationError::storage)?;
        sqlx::query("UPDATE users SET last_login_at = $2, updated_at = $2 WHERE id = $1")
            .bind(&input.user_id)
            .bind(input.now)
            .execute(&mut *tx)
            .await
            .map_err(InvitationError::storage)?;
        tx.commit().await.map_err(InvitationError::storage)?;
        Ok(())
    }

    async fn append_audit(&self, entry: &InvitationAuditEntry) -> Result<(), InvitationError> {
        sqlx::query(
            "INSERT INTO audit_entries
             (occurred_at, actor, action, request_id, device_id, session_id, result, error_code, source_ip, details)
             VALUES ($1, $2, $3, $4, NULL, NULL, $5, $6, $7, $8)",
        )
        .bind(entry.occurred_at)
        .bind(&entry.actor)
        .bind(&entry.action)
        .bind(&entry.request_id)
        .bind(&entry.result)
        .bind(&entry.error_code)
        .bind(&entry.source_ip)
        .bind(&entry.details)
        .execute(self.database.pool())
        .await
        .map_err(InvitationError::storage)?;
        Ok(())
    }
}

fn admin_user_from_row(row: &PgRow) -> Result<AdminUser, InvitationError> {
    let role_text: String = row.get(3);
    Ok(AdminUser {
        id: UserId::new(row.get::<String, _>(0)).map_err(InvitationError::storage)?,
        email: row.get(1),
        display_name: row.get(2),
        role: role_text
            .parse::<Role>()
            .map_err(InvitationError::storage)?,
        status: row.get(4),
        last_login_at: row.get(5),
        created_at: row.get(6),
        updated_at: row.get(7),
    })
}

fn invitation_from_row(row: &PgRow) -> Invitation {
    Invitation {
        id: row.get(0),
        code_suffix: row.get(1),
        created_by: row.get(2),
        internal_note: row.get::<Option<String>, _>(3).unwrap_or_default(),
        created_at: row.get(4),
        expires_at: row.get(5),
        redeemed_by_user_id: row.get::<Option<String>, _>(6).unwrap_or_default(),
        redeemed_at: row.get(7),
        revoked_by: row.get::<Option<String>, _>(8).unwrap_or_default(),
        revoked_at: row.get(9),
        redeemed_by: None,
    }
}

fn invitation_from_joined_row(row: &PgRow) -> Invitation {
    let mut record = invitation_from_row(row);
    if let Some(id) = row.get::<Option<String>, _>(10) {
        record.redeemed_by = Some(InvitationUserView {
            id,
            email: row.get::<Option<String>, _>(11).unwrap_or_default(),
            display_name: row.get::<Option<String>, _>(12).unwrap_or_default(),
        });
    }
    record
}
