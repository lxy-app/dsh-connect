use std::{error::Error, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_domain::{DeviceId, Role, UserId};
use secrecy::{ExposeSecret, SecretString};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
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
pub struct CreateUserInput {
    pub email: String,
    pub display_name: String,
    pub password: String,
    pub role: Role,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateUserInput {
    pub display_name: Option<String>,
    pub role: Option<Role>,
    pub status: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UserUpdateOutcome {
    pub user: AdminUser,
    pub owned_device_ids: Vec<DeviceId>,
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

impl AuditEntry {
    pub fn new(action: impl Into<String>, actor: impl Into<String>, result: &str) -> Self {
        Self {
            id: None,
            occurred_at: OffsetDateTime::now_utc(),
            actor: actor.into(),
            action: action.into(),
            request_id: None,
            device_id: None,
            session_id: None,
            result: result.to_owned(),
            error_code: None,
            source_ip: None,
            details: None,
        }
    }

    pub fn request_id(mut self, value: impl Into<String>) -> Self {
        self.request_id = Some(value.into());
        self
    }

    pub fn device_id(mut self, value: impl Into<String>) -> Self {
        self.device_id = Some(value.into());
        self
    }

    pub fn session_id(mut self, value: impl Into<String>) -> Self {
        self.session_id = Some(value.into());
        self
    }

    pub fn error_code(mut self, value: impl Into<String>) -> Self {
        self.error_code = Some(value.into());
        self
    }

    pub fn source_ip(mut self, value: impl Into<String>) -> Self {
        self.source_ip = Some(value.into());
        self
    }

    pub fn details(mut self, value: Vec<u8>) -> Self {
        self.details = Some(value);
        self
    }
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
    async fn create_user(
        &self,
        user_id: &UserId,
        input: CreateUserInput,
    ) -> Result<AdminUser, AdminError>;
    async fn update_user(
        &self,
        user_id: &UserId,
        input: UpdateUserInput,
        forbid_owner_target: bool,
    ) -> Result<UserUpdateOutcome, AdminError>;
    async fn delete_user(&self, user_id: &UserId) -> Result<Vec<DeviceId>, AdminError>;
}

#[derive(Clone)]
pub struct AdminService {
    store: Arc<dyn AdminStore>,
    bootstrap_token: Option<SecretString>,
}

impl AdminService {
    pub fn new(store: Arc<dyn AdminStore>) -> Self {
        Self {
            store,
            bootstrap_token: None,
        }
    }

    pub fn new_with_bootstrap(
        store: Arc<dyn AdminStore>,
        bootstrap_token: impl Into<Option<SecretString>>,
    ) -> Self {
        Self {
            store,
            bootstrap_token: bootstrap_token
                .into()
                .filter(|token| !token.expose_secret().is_empty()),
        }
    }

    pub async fn login(
        &self,
        email: &str,
        password: &str,
        source_ip: &str,
        user_agent: &str,
    ) -> Result<AdminSession, AdminError> {
        let normalized = normalize_mobile_email(email);
        let login_failure = |actor: String, code: &str| {
            AuditEntry::new("admin.login", actor, "error")
                .error_code(code)
                .source_ip(source_ip)
        };
        let Some((user, password_hash)) = self.store.user_for_login(&normalized).await? else {
            self.record_audit(login_failure(
                format!("anonymous:{normalized}"),
                "unauthorized",
            ))
            .await;
            return Err(AdminError::Unauthorized);
        };
        if !bcrypt::verify(password, &password_hash).unwrap_or(false) {
            self.record_audit(login_failure(
                format!("anonymous:{normalized}"),
                "unauthorized",
            ))
            .await;
            return Err(AdminError::Unauthorized);
        }
        if user.status != "active" {
            self.record_audit(login_failure(
                format!("user:{}", user.id.as_str()),
                "forbidden",
            ))
            .await;
            return Err(AdminError::Forbidden);
        }
        let token = random_token("adm_")?;
        let session_id = random_token("ses_")?;
        let expires_at = OffsetDateTime::now_utc() + Duration::from_secs(12 * 60 * 60);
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
        self.record_audit(
            AuditEntry::new(
                "admin.login",
                format!("user:{}", user.id.as_str()),
                "success",
            )
            .source_ip(source_ip),
        )
        .await;
        Ok(AdminSession {
            token,
            expires_at,
            user,
        })
    }

    pub async fn authenticate(&self, token: &str) -> Result<AdminUser, AdminError> {
        if let Some(bootstrap_token) = &self.bootstrap_token
            && tokens_equal(token, bootstrap_token.expose_secret())
        {
            let now = OffsetDateTime::now_utc();
            return Ok(AdminUser {
                id: UserId::new("bootstrap").map_err(|_| AdminError::Internal)?,
                email: "bootstrap@local".to_owned(),
                display_name: "Bootstrap Token".to_owned(),
                role: Role::Owner,
                status: "active".to_owned(),
                last_login_at: None,
                created_at: now,
                updated_at: now,
            });
        }
        let user = self
            .store
            .session_user(&hash_token(token), OffsetDateTime::now_utc())
            .await?
            .ok_or(AdminError::Unauthorized)?;
        Ok(user)
    }

    pub async fn create_user(
        &self,
        actor: &AdminUser,
        mut input: CreateUserInput,
    ) -> Result<AdminUser, AdminError> {
        input.email = normalize_mobile_email(&input.email);
        if !valid_email(&input.email)
            || !valid_user_text(&input.display_name, 128)
            || input.password.len() < 8
        {
            return Err(AdminError::InvalidUserInput(
                "email, displayName and a password of at least 8 characters are required"
                    .to_owned(),
            ));
        }
        if input.role == Role::Owner && actor.role != Role::Owner {
            return Err(AdminError::Forbidden);
        }
        let user_id = UserId::new(random_token("usr_")?).map_err(|_| AdminError::Internal)?;
        self.store.create_user(&user_id, input).await
    }

    pub async fn update_user(
        &self,
        actor: &AdminUser,
        user_id: &UserId,
        input: UpdateUserInput,
    ) -> Result<UserUpdateOutcome, AdminError> {
        let owner_actor = actor.role == Role::Owner;
        if input.role.is_some() && !owner_actor {
            return Err(AdminError::Forbidden);
        }
        if input
            .status
            .as_deref()
            .is_some_and(|status| !matches!(status, "active" | "disabled"))
        {
            return Err(AdminError::InvalidUserInput(
                "status must be active or disabled".to_owned(),
            ));
        }
        if input.status.is_some() && !owner_actor {
            return Err(AdminError::Forbidden);
        }
        if input
            .password
            .as_ref()
            .is_some_and(|password| password.len() < 8)
        {
            return Err(AdminError::InvalidUserInput(
                "password must be at least 8 characters".to_owned(),
            ));
        }
        if input
            .display_name
            .as_ref()
            .is_some_and(|name| !valid_user_text(name, 128))
        {
            return Err(AdminError::InvalidUserInput(
                "displayName is required".to_owned(),
            ));
        }
        self.store.update_user(user_id, input, !owner_actor).await
    }

    pub async fn delete_user(&self, user_id: &UserId) -> Result<Vec<DeviceId>, AdminError> {
        self.store.delete_user(user_id).await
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

    pub async fn append_audit(&self, entry: &AuditEntry) -> Result<(), AdminError> {
        self.store.append_audit(entry).await
    }

    /// Best-effort domain audit persistence: empty optional strings are stored
    /// as NULL, and write failures are logged without failing the business flow.
    pub async fn record_audit(&self, mut entry: AuditEntry) {
        fn non_empty(value: Option<String>) -> Option<String> {
            value.filter(|text| !text.is_empty())
        }
        entry.request_id = non_empty(entry.request_id);
        entry.device_id = non_empty(entry.device_id);
        entry.session_id = non_empty(entry.session_id);
        entry.error_code = non_empty(entry.error_code);
        entry.source_ip = non_empty(entry.source_ip);
        if entry.details.as_ref().is_some_and(Vec::is_empty) {
            entry.details = None;
        }
        if let Err(error) = self.store.append_audit(&entry).await {
            tracing::warn!(action = %entry.action, %error, "failed to persist audit entry");
        }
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
    #[error("{0}")]
    InvalidUserInput(String),
    #[error("email is already registered")]
    EmailTaken,
    #[error("user not found")]
    NotFound,
    #[error("the last active owner cannot be removed")]
    LastActiveOwner,
    #[error("only an owner can update an owner")]
    OwnerUpdateForbidden,
    #[error("admin internal error")]
    Internal,
    #[error("admin storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

fn valid_email(email: &str) -> bool {
    if email.is_empty() || email.len() > 254 || email.contains([' ', '\t', '\r', '\n', '\0']) {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
}

fn valid_user_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains(['\0', '\r', '\n'])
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

fn tokens_equal(left: &str, right: &str) -> bool {
    let left_hash = Sha256::digest(left.as_bytes());
    let right_hash = Sha256::digest(right.as_bytes());
    bool::from(left_hash[..].ct_eq(&right_hash[..]))
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    use super::{
        AdminError, AdminService, AdminStore, AdminUser, ApprovalPolicy, AuditEntry, AuditOverview,
        AuditPage, AuditQuery, CreateUserInput, UpdateUserInput, UserUpdateOutcome, hash_token,
    };
    use async_trait::async_trait;
    use dsh_connect_domain::{DeviceId, Role, UserId};
    use secrecy::SecretString;
    use time::OffsetDateTime;

    const BOOTSTRAP_SECRET: &str = "boot-secret-token-0123456789abcdef";

    #[derive(Default)]
    struct FakeAdminStore {
        sessions: HashMap<String, AdminUser>,
        session_queries: Mutex<Vec<String>>,
    }

    impl FakeAdminStore {
        fn with_session(mut self, token: &str, user: AdminUser) -> Self {
            self.sessions.insert(hash_token(token), user);
            self
        }

        fn session_queries(&self) -> Vec<String> {
            self.session_queries
                .lock()
                .expect("session queries lock")
                .clone()
        }
    }

    #[async_trait]
    impl AdminStore for FakeAdminStore {
        async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError> {
            Ok(self.sessions.values().cloned().collect())
        }

        async fn user_for_login(
            &self,
            _normalized_email: &str,
        ) -> Result<Option<(AdminUser, String)>, AdminError> {
            Ok(None)
        }

        async fn create_session(
            &self,
            _token_hash: &str,
            _session_id: &str,
            _user_id: &UserId,
            _expires_at: OffsetDateTime,
            _source_ip: &str,
            _user_agent: &str,
        ) -> Result<(), AdminError> {
            Err(AdminError::Internal)
        }

        async fn session_user(
            &self,
            token_hash: &str,
            _now: OffsetDateTime,
        ) -> Result<Option<AdminUser>, AdminError> {
            self.session_queries
                .lock()
                .expect("session queries lock")
                .push(token_hash.to_owned());
            Ok(self.sessions.get(token_hash).cloned())
        }

        async fn revoke_session(
            &self,
            _token_hash: &str,
            _now: OffsetDateTime,
        ) -> Result<bool, AdminError> {
            Ok(false)
        }

        async fn append_audit(&self, _entry: &AuditEntry) -> Result<(), AdminError> {
            Ok(())
        }

        async fn audit_page(&self, _query: &AuditQuery) -> Result<AuditPage, AdminError> {
            Err(AdminError::Internal)
        }

        async fn audit_overview(&self) -> Result<AuditOverview, AdminError> {
            Err(AdminError::Internal)
        }

        async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
            Ok(None)
        }

        async fn update_approval_policy(
            &self,
            _expected_revision: i64,
            _remote_enabled: Option<bool>,
            _ttl_seconds: Option<i32>,
        ) -> Result<ApprovalPolicy, AdminError> {
            Err(AdminError::Internal)
        }

        async fn create_user(
            &self,
            _: &UserId,
            _: CreateUserInput,
        ) -> Result<AdminUser, AdminError> {
            unimplemented!()
        }

        async fn update_user(
            &self,
            _: &UserId,
            _: UpdateUserInput,
            _: bool,
        ) -> Result<UserUpdateOutcome, AdminError> {
            unimplemented!()
        }

        async fn delete_user(&self, _: &UserId) -> Result<Vec<DeviceId>, AdminError> {
            unimplemented!()
        }
    }

    fn sample_user(id: &str, role: Role) -> AdminUser {
        let created_at =
            OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("valid timestamp");
        AdminUser {
            id: UserId::new(id).expect("valid user id"),
            email: format!("{id}@example.com"),
            display_name: format!("User {id}"),
            role,
            status: "active".to_owned(),
            last_login_at: Some(created_at),
            created_at,
            updated_at: created_at,
        }
    }

    #[tokio::test]
    async fn new_without_bootstrap_keeps_session_only_behavior() {
        let session_user = sample_user("usr_owner", Role::Owner);
        let store = Arc::new(
            FakeAdminStore::default().with_session("adm_session_token", session_user.clone()),
        );
        let service = AdminService::new(store.clone());

        let authenticated = service
            .authenticate("adm_session_token")
            .await
            .expect("session token authenticates");
        assert_eq!(authenticated, session_user);

        assert!(matches!(
            service.authenticate(BOOTSTRAP_SECRET).await,
            Err(AdminError::Unauthorized)
        ));
        assert_eq!(
            store.session_queries(),
            vec![
                hash_token("adm_session_token"),
                hash_token(BOOTSTRAP_SECRET)
            ]
        );
    }

    #[tokio::test]
    async fn configured_bootstrap_authenticates_as_go_compatible_synthetic_owner() {
        let store = Arc::new(FakeAdminStore::default());
        let service =
            AdminService::new_with_bootstrap(store.clone(), SecretString::from(BOOTSTRAP_SECRET));

        let before = OffsetDateTime::now_utc();
        let user = service
            .authenticate(BOOTSTRAP_SECRET)
            .await
            .expect("bootstrap token authenticates");
        let after = OffsetDateTime::now_utc();

        assert_eq!(user.id.as_str(), "bootstrap");
        assert_eq!(user.email, "bootstrap@local");
        assert_eq!(user.display_name, "Bootstrap Token");
        assert_eq!(user.role, Role::Owner);
        assert_eq!(user.role.as_str(), "owner");
        assert_eq!(user.status, "active");
        assert_eq!(user.last_login_at, None);
        assert!(user.created_at >= before && user.created_at <= after);
        assert!(user.updated_at >= before && user.updated_at <= after);
        assert!(store.session_queries().is_empty());
    }

    #[tokio::test]
    async fn new_with_bootstrap_accepts_optional_secret_string() {
        let store = Arc::new(FakeAdminStore::default());
        let service =
            AdminService::new_with_bootstrap(store, Some(SecretString::from(BOOTSTRAP_SECRET)));
        let user = service
            .authenticate(BOOTSTRAP_SECRET)
            .await
            .expect("optional bootstrap token authenticates");
        assert_eq!(user.id.as_str(), "bootstrap");
    }

    #[tokio::test]
    async fn ordinary_sessions_are_unaffected_when_bootstrap_is_configured() {
        let session_user = sample_user("usr_admin", Role::Admin);
        let store = Arc::new(
            FakeAdminStore::default().with_session("adm_regular_session", session_user.clone()),
        );
        let service =
            AdminService::new_with_bootstrap(store.clone(), SecretString::from(BOOTSTRAP_SECRET));

        let authenticated = service
            .authenticate("adm_regular_session")
            .await
            .expect("ordinary session authenticates");
        assert_eq!(authenticated, session_user);
        assert_eq!(
            store.session_queries(),
            vec![hash_token("adm_regular_session")]
        );
    }

    #[tokio::test]
    async fn wrong_bootstrap_tokens_are_rejected_or_fall_back_to_sessions() {
        let fallback_user = sample_user("usr_fallback", Role::Auditor);
        let near_miss = format!("{BOOTSTRAP_SECRET}x");
        let store =
            Arc::new(FakeAdminStore::default().with_session(&near_miss, fallback_user.clone()));
        let service =
            AdminService::new_with_bootstrap(store.clone(), SecretString::from(BOOTSTRAP_SECRET));

        for wrong in [
            "boot-secret-token-0123456789abcde",
            "BOOT-SECRET-TOKEN-0123456789ABCDEF",
            "wrong-token",
            " boot-secret-token-0123456789abcdef",
            "",
        ] {
            assert!(
                matches!(
                    service.authenticate(wrong).await,
                    Err(AdminError::Unauthorized)
                ),
                "unexpectedly accepted invalid token of length {}",
                wrong.len()
            );
        }

        let fallback = service
            .authenticate(&near_miss)
            .await
            .expect("non-bootstrap token falls back to admin_sessions");
        assert_eq!(fallback, fallback_user);
        assert!(store.session_queries().contains(&hash_token(&near_miss)));
    }

    #[tokio::test]
    async fn empty_or_none_bootstrap_configuration_never_enables_bootstrap() {
        for configured in [Some(SecretString::from("")), None] {
            let store = Arc::new(FakeAdminStore::default());
            let service = AdminService::new_with_bootstrap(store.clone(), configured);

            for candidate in ["", BOOTSTRAP_SECRET] {
                assert!(matches!(
                    service.authenticate(candidate).await,
                    Err(AdminError::Unauthorized)
                ));
            }
            assert_eq!(store.session_queries().len(), 2);
        }
    }

    struct LoginAuditStore {
        user: Option<(AdminUser, String)>,
        fail_audit: bool,
        audits: Mutex<Vec<AuditEntry>>,
    }

    #[async_trait]
    impl AdminStore for LoginAuditStore {
        async fn list_users(&self) -> Result<Vec<AdminUser>, AdminError> {
            Ok(Vec::new())
        }
        async fn user_for_login(
            &self,
            _email: &str,
        ) -> Result<Option<(AdminUser, String)>, AdminError> {
            Ok(self.user.clone())
        }
        async fn create_session(
            &self,
            _token_hash: &str,
            _session_id: &str,
            _user_id: &UserId,
            _expires_at: OffsetDateTime,
            _source_ip: &str,
            _user_agent: &str,
        ) -> Result<(), AdminError> {
            Ok(())
        }
        async fn session_user(
            &self,
            _token_hash: &str,
            _now: OffsetDateTime,
        ) -> Result<Option<AdminUser>, AdminError> {
            Ok(None)
        }
        async fn revoke_session(
            &self,
            _token_hash: &str,
            _now: OffsetDateTime,
        ) -> Result<bool, AdminError> {
            Ok(true)
        }
        async fn append_audit(&self, entry: &AuditEntry) -> Result<(), AdminError> {
            if self.fail_audit {
                return Err(AdminError::Internal);
            }
            self.audits.lock().expect("audits").push(entry.clone());
            Ok(())
        }
        async fn audit_page(&self, _query: &AuditQuery) -> Result<AuditPage, AdminError> {
            unimplemented!()
        }
        async fn audit_overview(&self) -> Result<AuditOverview, AdminError> {
            unimplemented!()
        }
        async fn approval_policy(&self) -> Result<Option<ApprovalPolicy>, AdminError> {
            Ok(None)
        }
        async fn update_approval_policy(
            &self,
            _expected_revision: i64,
            _remote_enabled: Option<bool>,
            _ttl_seconds: Option<i32>,
        ) -> Result<ApprovalPolicy, AdminError> {
            unimplemented!()
        }
        async fn create_user(
            &self,
            _: &UserId,
            _: CreateUserInput,
        ) -> Result<AdminUser, AdminError> {
            unimplemented!()
        }
        async fn update_user(
            &self,
            _: &UserId,
            _: UpdateUserInput,
            _: bool,
        ) -> Result<UserUpdateOutcome, AdminError> {
            unimplemented!()
        }
        async fn delete_user(&self, _: &UserId) -> Result<Vec<DeviceId>, AdminError> {
            unimplemented!()
        }
    }

    #[tokio::test]
    async fn admin_login_audits_failures_and_never_fails_on_audit_storage_error() {
        let password = "correct-password";
        let hash = bcrypt::hash(password, bcrypt::DEFAULT_COST).expect("hash");
        let mut active = sample_user("usr_login", Role::Owner);
        active.status = "active".to_owned();

        let wrong = Arc::new(LoginAuditStore {
            user: Some((active.clone(), hash.clone())),
            fail_audit: false,
            audits: Mutex::new(Vec::new()),
        });
        let service = AdminService::new(wrong.clone());
        assert!(matches!(
            service
                .login(
                    "Owner@Example.Test",
                    "super-secret-wrong-pw",
                    "203.0.113.7",
                    "ua"
                )
                .await,
            Err(AdminError::Unauthorized)
        ));
        {
            let audits = wrong.audits.lock().expect("audits");
            assert_eq!(audits.len(), 1);
            assert_eq!(audits[0].action, "admin.login");
            assert_eq!(audits[0].actor, "anonymous:owner@example.test");
            assert_eq!(audits[0].result, "error");
            assert_eq!(audits[0].error_code.as_deref(), Some("unauthorized"));
            assert_eq!(audits[0].source_ip.as_deref(), Some("203.0.113.7"));
            assert!(audits[0].request_id.is_none());
            assert!(audits[0].details.is_none());
            assert!(!format!("{audits:?}").contains("super-secret-wrong-pw"));
        }

        let mut disabled = active.clone();
        disabled.status = "disabled".to_owned();
        let disabled_store = Arc::new(LoginAuditStore {
            user: Some((disabled, hash.clone())),
            fail_audit: false,
            audits: Mutex::new(Vec::new()),
        });
        let service = AdminService::new(disabled_store.clone());
        assert!(matches!(
            service
                .login("owner@example.test", password, "203.0.113.7", "ua")
                .await,
            Err(AdminError::Forbidden)
        ));
        {
            let audits = disabled_store.audits.lock().expect("audits");
            assert_eq!(audits.len(), 1);
            assert_eq!(audits[0].actor, "user:usr_login");
            assert_eq!(audits[0].error_code.as_deref(), Some("forbidden"));
        }

        let flaky = Arc::new(LoginAuditStore {
            user: Some((active, hash)),
            fail_audit: true,
            audits: Mutex::new(Vec::new()),
        });
        let service = AdminService::new(flaky);
        let session = service
            .login("owner@example.test", password, "203.0.113.7", "ua")
            .await
            .expect("audit storage failure must not fail login");
        assert!(session.token.starts_with("adm_"));
    }

    #[tokio::test]
    async fn record_audit_normalizes_empty_optional_fields() {
        let store = Arc::new(LoginAuditStore {
            user: None,
            fail_audit: false,
            audits: Mutex::new(Vec::new()),
        });
        let service = AdminService::new(store.clone());
        service
            .record_audit(
                AuditEntry::new("pair.grants.update", "connector", "success")
                    .device_id("dev-1")
                    .request_id("")
                    .session_id("")
                    .error_code("")
                    .source_ip(""),
            )
            .await;
        let audits = store.audits.lock().expect("audits");
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].device_id.as_deref(), Some("dev-1"));
        assert!(audits[0].request_id.is_none());
        assert!(audits[0].session_id.is_none());
        assert!(audits[0].error_code.is_none());
        assert!(audits[0].source_ip.is_none());
    }
}
