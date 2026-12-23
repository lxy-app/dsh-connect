use std::{error::Error, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_domain::{Role, UserId};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::OffsetDateTime;

use crate::normalize_mobile_email;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminUser {
    pub id: UserId,
    pub email: String,
    pub display_name: String,
    pub role: Role,
    pub status: String,
    pub last_login_at: Option<OffsetDateTime>,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct AdminSession {
    pub token: String,
    pub expires_at: OffsetDateTime,
    pub user: AdminUser,
}

#[derive(Debug, Clone)]
pub struct ApprovalPolicy {
    pub remote_enabled: bool,
    pub ttl_seconds: i32,
    pub revision: i64,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct AuditEntry {
    pub id: Option<i64>,
    pub occurred_at: OffsetDateTime,
    pub actor: String,
    pub action: String,
    pub request_id: Option<String>,
    pub device_id: Option<String>,
    pub session_id: Option<String>,
    pub result: String,
    pub error_code: Option<String>,
    pub source_ip: Option<String>,
    pub details: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct AuditOverview {
    pub devices_total: i64,
    pub devices_online: i64,
    pub devices_offline: i64,
    pub devices_waiting: i64,
    pub devices_revoked: i64,
    pub users_total: i64,
    pub users_active: i64,
    pub users_disabled: i64,
    pub audit_entries: i64,
    pub recent_activity: Vec<AuditEntry>,
}

#[derive(Debug, Clone)]
pub struct AuditQuery {
    pub actor: Option<String>,
    pub action: Option<String>,
    pub device_id: Option<String>,
    pub result: Option<String>,
    pub from: Option<OffsetDateTime>,
    pub to: Option<OffsetDateTime>,
    pub limit: i64,
    pub offset: i64,
}

#[derive(Debug, Clone)]
pub struct AuditPage {
    pub entries: Vec<AuditEntry>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

#[async_trait]
pub trait AdminStore: Send + Sync {
    async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError>;
    async fn user_for_login(
        &self,
        normalized_email: &str,
    ) -> Result<Option<(AdminUser, String)>, AdminError>;
    async fn create_session(
        &self,
        token_hash: &str,
        session_id: &str,
        user_id: &UserId,
        expires_at: OffsetDateTime,
        source_ip: &str,
        user_agent: &str,
    ) -> Result<(), AdminError>;
    async fn session_user(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<AdminUser>, AdminError>;
    async fn revoke_session(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<bool, AdminError>;
    async fn append_audit(&self, entry: &AuditEntry) -> Result<(), AdminError>;
    async fn audit_page(&self, query: &AuditQuery) -> Result<AuditPage, AdminError>;
    async fn audit_overview(&self) -> Result<AuditOverview, AdminError>;
    async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError>;
    async fn update_approval_policy(
        &self,
        expected_revision: i64,
        remote_enabled: Option<bool>,
        ttl_seconds: Option<i32>,
    ) -> Result<ApprovalPolicy, AdminError>;
}

#[derive(Clone)]
pub struct AdminService {
    store: Arc<dyn AdminStore>,
}

impl AdminService {
    pub fn new(store: Arc<dyn AdminStore>) -> Self {
        Self { store }
    }

    pub async fn login(
        &self,
        email: &str,
        password: &str,
        source_ip: &str,
        user_agent: &str,
    ) -> Result<AdminSession, AdminError> {
        let normalized = normalize_mobile_email(email);
        let Some((user, password_hash)) = self.store.user_for_login(&normalized).await? else {
            return Err(AdminError::Unauthorized);
        };
        if user.status != "active" {
            return Err(AdminError::Forbidden);
        }
        if matches!(user.role, Role::Member)
            || !bcrypt::verify(password, &password_hash).unwrap_or(false)
        {
            return Err(AdminError::Unauthorized);
        }
        let token = random_token("adm_")?;
        let session_id = random_token("ses_")?;
        let expires_at = OffsetDateTime::now_utc() + Duration::from_secs(7 * 24 * 60 * 60);
        self.store
            .create_session(
                &hash_token(&token),
                &session_id,
                &user.id,
                expires_at,
                source_ip,
                user_agent,
            )
            .await?;
        self.audit(
            "admin.login",
            &format!("user:{user_id}", user_id = user.id.as_str()),
            "success",
            None,
            source_ip,
        )
        .await?;
        Ok(AdminSession {
            token,
            expires_at,
            user,
        })
    }

    pub async fn authenticate(&self, token: &str) -> Result<AdminUser, AdminError> {
        let user = self
            .store
            .session_user(&hash_token(token), OffsetDateTime::now_utc())
            .await?
            .ok_or(AdminError::Unauthorized)?;
        Ok(user)
    }

    pub async fn logout(&self, token: &str) -> Result<(), AdminError> {
        self.store
            .revoke_session(&hash_token(token), OffsetDateTime::now_utc())
            .await?;
        Ok(())
    }

    pub async fn audit(
        &self,
        action: &str,
        actor: &str,
        result: &str,
        error_code: Option<&str>,
        source_ip: &str,
    ) -> Result<(), AdminError> {
        self.audit_with_details(action, actor, result, error_code, source_ip, None)
            .await
    }

    pub async fn audit_with_details(
        &self,
        action: &str,
        actor: &str,
        result: &str,
        error_code: Option<&str>,
        source_ip: &str,
        details: Option<Vec<u8>>,
    ) -> Result<(), AdminError> {
        self.store
            .append_audit(&AuditEntry {
                id: None,
                occurred_at: OffsetDateTime::now_utc(),
                actor: actor.to_owned(),
                action: action.to_owned(),
                request_id: None,
                device_id: None,
                session_id: None,
                result: result.to_owned(),
                error_code: error_code.map(str::to_owned),
                source_ip: (!source_ip.is_empty()).then(|| source_ip.to_owned()),
                details,
            })
            .await
    }

    pub async fn overview(&self) -> Result<AuditOverview, AdminError> {
        self.store.audit_overview().await
    }

    pub async fn audit_page(&self, query: &AuditQuery) -> Result<AuditPage, AdminError> {
        self.store.audit_page(query).await
    }

    pub async fn users(&self) -> Result<Vec<AdminUser>, AdminError> {
        self.store.list_users().await
    }

    pub async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
        self.store.approval_policy().await
    }

    pub async fn update_approval_policy(
        &self,
        expected_revision: i64,
        remote_enabled: Option<bool>,
        ttl_seconds: Option<i32>,
    ) -> Result<ApprovalPolicy, AdminError> {
        if expected_revision < 1 || ttl_seconds.is_some_and(|ttl| !(30..=86400).contains(&ttl)) {
            return Err(AdminError::InvalidRequest);
        }
        self.store
            .update_approval_policy(expected_revision, remote_enabled, ttl_seconds)
            .await
    }
}

#[derive(Debug, Error)]
pub enum AdminError {
    #[error("invalid email or password")]
    Unauthorized,
    #[error("account is disabled or lacks admin access")]
    Forbidden,
    #[error("approval policy revision conflict")]
    Conflict,
    #[error("invalid request")]
    InvalidRequest,
    #[error("admin internal error")]
    Internal,
    #[error("admin storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl AdminError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}

fn random_token(prefix: &str) -> Result<String, AdminError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| AdminError::Internal)?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}
