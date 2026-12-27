use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use secrecy::{ExposeSecret, SecretString};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::OffsetDateTime;

use crate::{AdminUser, normalize_mobile_email};

const DEFAULT_INVITATION_TTL_HOURS: i64 = 168;
const MAX_INVITATION_TTL_HOURS: i64 = 720;
const MAX_INVITATION_NOTE_RUNES: usize = 256;
const LIST_INVITATIONS_LIMIT: i64 = 200;

const INVITATION_ATTEMPT_WINDOW_SECS: i64 = 60;
const INVITATION_BLOCK_DURATION_SECS: i64 = 300;
const INVITATION_MAX_FAILURES: u32 = 5;
const INVITATION_MAX_ENTRIES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvitationStatus {
    Active,
    Redeemed,
    Expired,
    Revoked,
}

impl InvitationStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Redeemed => "redeemed",
            Self::Expired => "expired",
            Self::Revoked => "revoked",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitationUserView {
    pub id: String,
    pub email: String,
    pub display_name: String,
}

/// Display-safe invitation lifecycle record. Never carries the code hash or plaintext code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invitation {
    pub id: String,
    pub code_suffix: String,
    pub created_by: String,
    pub internal_note: String,
    pub created_at: OffsetDateTime,
    pub expires_at: OffsetDateTime,
    pub redeemed_by_user_id: String,
    pub redeemed_at: Option<OffsetDateTime>,
    pub revoked_by: String,
    pub revoked_at: Option<OffsetDateTime>,
    pub redeemed_by: Option<InvitationUserView>,
}

impl Invitation {
    pub fn status_at(&self, now: OffsetDateTime) -> InvitationStatus {
        if self.redeemed_at.is_some() {
            InvitationStatus::Redeemed
        } else if self.revoked_at.is_some() {
            InvitationStatus::Revoked
        } else if now >= self.expires_at {
            InvitationStatus::Expired
        } else {
            InvitationStatus::Active
        }
    }

    pub fn ensure_active(&self, now: OffsetDateTime) -> Result<(), InvitationError> {
        match self.status_at(now) {
            InvitationStatus::Active => Ok(()),
            InvitationStatus::Redeemed => Err(InvitationError::Used),
            InvitationStatus::Expired => Err(InvitationError::Expired),
            InvitationStatus::Revoked => Err(InvitationError::Revoked),
        }
    }
}

/// Persistence input for a newly issued invitation. Only the hash and display suffix cross the port.
#[derive(Debug, Clone)]
pub struct NewInvitation {
    pub id: String,
    pub code_hash: String,
    pub code_suffix: String,
    pub created_by: String,
    pub internal_note: String,
    pub created_at: OffsetDateTime,
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct CreatedInvitation {
    pub invitation: Invitation,
    /// Plaintext code returned only by creation. Callers must not persist or log it.
    pub code: String,
}

/// Persistence input for issuing or resending an email verification.
/// Only the HMAC code hash crosses the port; plaintext codes stay in the service.
#[derive(Debug, Clone)]
pub struct NewEmailVerification {
    pub verification_id: String,
    pub invitation_id: String,
    pub email: String,
    pub code_hash: String,
    pub code_expires_at: OffsetDateTime,
    pub now: OffsetDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailVerificationInfo {
    pub id: String,
    pub invitation_id: String,
    pub email: String,
    pub code_expires_at: OffsetDateTime,
    pub last_sent_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct ConfirmEmailVerification {
    pub verification_id: String,
    pub code_hash: String,
    pub activation_token_hash: String,
    pub activation_expires_at: OffsetDateTime,
    pub now: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct CreatedEmailVerification {
    pub verification_id: String,
    pub invitation_id: String,
    pub email: String,
    pub expires_at: OffsetDateTime,
    pub resend_after_seconds: i64,
}

#[derive(Debug, Clone)]
pub struct ConfirmedEmailVerification {
    pub invitation_id: String,
    pub email: String,
    /// Plaintext activation token returned only by confirm. Store keeps only its hash.
    pub activation_token: String,
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Error)]
#[error("invitation email delivery failed")]
pub struct InvitationEmailSendError;

/// Outbound port for delivering an invitation verification email.
/// Implementations must never persist or log the plaintext code.
#[async_trait]
pub trait InvitationEmailSender: Send + Sync {
    async fn send_invitation_verification(
        &self,
        email: &str,
        code: &str,
        expires_at: OffsetDateTime,
    ) -> Result<(), InvitationEmailSendError>;
}

#[derive(Clone)]
pub struct ActivateRequestInput {
    pub request_id: String,
    pub verification_id: String,
    pub activation_token: SecretString,
    pub display_name: String,
    pub password: SecretString,
    pub accepted_terms: bool,
    pub accepted_privacy: bool,
}

impl std::fmt::Debug for ActivateRequestInput {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ActivateRequestInput")
            .field("request_id", &self.request_id)
            .field("verification_id", &self.verification_id)
            .field("display_name", &self.display_name)
            .field("accepted_terms", &self.accepted_terms)
            .field("accepted_privacy", &self.accepted_privacy)
            .finish_non_exhaustive()
    }
}

/// Persistence input for one atomic activation transaction (no password plaintext crosses it).
#[derive(Clone)]
pub struct ActivateInvitationInput {
    pub verification_id: String,
    pub activation_token_hash: String,
    pub request_id: String,
    pub request_hash: String,
    pub user_id: String,
    pub display_name: String,
    pub password_hash: String,
    pub now: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct ActivatedInvitationUser {
    pub user: AdminUser,
    pub replay: bool,
}

#[derive(Clone)]
pub struct ActivationSessionInput {
    pub token_hash: String,
    pub session_id: String,
    pub user_id: String,
    pub now: OffsetDateTime,
    pub expires_at: OffsetDateTime,
    pub source_ip: String,
    pub user_agent: String,
    /// `Some` on replay: bcrypt-checks current password under the same user row lock.
    pub password: Option<SecretString>,
}

#[derive(Clone)]
pub struct ActivatedSession {
    pub token: String,
    pub expires_at: OffsetDateTime,
    pub user: AdminUser,
    pub replay: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitationAuditEntry {
    pub occurred_at: OffsetDateTime,
    pub actor: String,
    pub action: String,
    pub request_id: Option<String>,
    pub result: String,
    pub error_code: Option<String>,
    pub source_ip: Option<String>,
    pub details: Option<Vec<u8>>,
}

#[async_trait]
pub trait InvitationStore: Send + Sync {
    async fn create(&self, record: &NewInvitation) -> Result<Invitation, InvitationError>;
    async fn list(&self, limit: i64) -> Result<Vec<Invitation>, InvitationError>;
    async fn revoke(
        &self,
        invitation_id: &str,
        revoked_by: &str,
        now: OffsetDateTime,
    ) -> Result<Invitation, InvitationError>;
    async fn find_by_code_hash(
        &self,
        code_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Invitation, InvitationError>;
    async fn find_by_id(&self, invitation_id: &str) -> Result<Invitation, InvitationError>;
    async fn upsert_email_verification(
        &self,
        input: &NewEmailVerification,
    ) -> Result<EmailVerificationInfo, InvitationError>;
    async fn confirm_email_verification(
        &self,
        input: &ConfirmEmailVerification,
    ) -> Result<EmailVerificationInfo, InvitationError>;
    async fn activate(
        &self,
        input: &ActivateInvitationInput,
    ) -> Result<ActivatedInvitationUser, InvitationError>;
    async fn create_activation_session(
        &self,
        input: &ActivationSessionInput,
    ) -> Result<(), InvitationError>;
    async fn append_audit(&self, entry: &InvitationAuditEntry) -> Result<(), InvitationError>;
}

#[derive(Clone)]
pub struct InvitationService {
    store: Arc<dyn InvitationStore>,
    limiter: Arc<InvitationRateLimiter>,
    email_sender: Option<Arc<dyn InvitationEmailSender>>,
    email_secret: SecretString,
    invitation_code_ttl: time::Duration,
    invitation_activation_ttl: time::Duration,
    admin_session_ttl: time::Duration,
}

impl InvitationService {
    pub fn new(store: Arc<dyn InvitationStore>) -> Self {
        Self {
            store,
            limiter: Arc::new(InvitationRateLimiter::default()),
            email_sender: None,
            email_secret: SecretString::from(""),
            invitation_code_ttl: time::Duration::minutes(15),
            invitation_activation_ttl: time::Duration::minutes(15),
            admin_session_ttl: time::Duration::hours(12),
        }
    }

    pub fn with_admin_session_ttl(mut self, ttl: time::Duration) -> Self {
        assert!(
            ttl > time::Duration::ZERO,
            "admin session TTL must be positive"
        );
        self.admin_session_ttl = ttl;
        self
    }

    /// Configures invitation email delivery (`None` sender = disabled 503) and HMAC secret.
    pub fn with_email_delivery(
        mut self,
        bootstrap_secret: SecretString,
        sender: Option<Arc<dyn InvitationEmailSender>>,
        code_ttl: time::Duration,
        activation_ttl: time::Duration,
    ) -> Self {
        assert!(
            code_ttl > time::Duration::ZERO && activation_ttl > time::Duration::ZERO,
            "invitation TTLs must be positive"
        );
        self.email_sender = sender;
        self.email_secret = bootstrap_secret;
        self.invitation_code_ttl = code_ttl;
        self.invitation_activation_ttl = activation_ttl;
        self
    }

    pub async fn create(
        &self,
        created_by: &str,
        expires_in_hours: i64,
        internal_note: &str,
    ) -> Result<CreatedInvitation, InvitationError> {
        let hours = if expires_in_hours == 0 {
            DEFAULT_INVITATION_TTL_HOURS
        } else {
            expires_in_hours
        };
        // Match Go's exact order: validate the raw note before trimming for storage.
        if !(1..=MAX_INVITATION_TTL_HOURS).contains(&hours)
            || internal_note.chars().count() > MAX_INVITATION_NOTE_RUNES
            || internal_note.contains(['\0', '\r', '\n'])
        {
            return Err(InvitationError::InvalidRequest(
                "expiresInHours must be between 1 and 720 and internalNote must be at most 256 safe characters",
            ));
        }
        let code = random_invitation_code().map_err(|()| InvitationError::RandomCode)?;
        let id = random_token("inv_").map_err(|()| InvitationError::RandomIdentity)?;
        let now = now_utc_millis();
        let record = NewInvitation {
            id,
            code_hash: hash_token(&code),
            code_suffix: invitation_code_suffix(&code),
            created_by: created_by.to_owned(),
            internal_note: internal_note.trim().to_owned(),
            created_at: now,
            expires_at: now + time::Duration::hours(hours),
        };
        let invitation = self.store.create(&record).await?;
        Ok(CreatedInvitation { invitation, code })
    }

    pub async fn list(&self) -> Result<Vec<Invitation>, InvitationError> {
        self.store.list(LIST_INVITATIONS_LIMIT).await
    }

    pub async fn revoke(
        &self,
        invitation_id: &str,
        revoked_by: &str,
    ) -> Result<Invitation, InvitationError> {
        if !valid_invitation_id(invitation_id) {
            return Err(InvitationError::InvalidRequest(
                "valid invitationId required",
            ));
        }
        self.store
            .revoke(invitation_id, revoked_by, now_utc_millis())
            .await
    }

    pub async fn validate(
        &self,
        source_ip: &str,
        code: &str,
    ) -> Result<Invitation, InvitationError> {
        let Some(normalized) = normalize_invitation_code(code) else {
            return Err(InvitationError::InvalidRequest(
                "a complete invitation code is required",
            ));
        };
        let key = format!("validate:{source_ip}");
        let now = now_utc_millis();
        if !self.limiter.allow(&key, now) {
            return Err(InvitationError::RateLimited);
        }
        match self
            .store
            .find_by_code_hash(&hash_token(&normalized), now)
            .await
        {
            Ok(record) => {
                self.limiter.success(&key);
                Ok(record)
            }
            Err(error) => {
                self.limiter.failure(&key, now_utc_millis());
                Err(error)
            }
        }
    }

    pub async fn create_email_verification(
        &self,
        source_ip: &str,
        invitation_id: &str,
        email: &str,
    ) -> Result<CreatedEmailVerification, InvitationError> {
        let email = normalize_mobile_email(email);
        if !valid_invitation_id(invitation_id) || !valid_invitation_email(&email) {
            return Err(InvitationError::InvalidRequest(
                "valid invitationId and email are required",
            ));
        }
        let now = now_utc_millis();
        let ip_key = format!("email:{source_ip}");
        let email_key = format!("email-address:{email}");
        // Go short-circuit ||: when IP key is blocked, the email key is not consumed.
        if !self.limiter.consume(&ip_key, now) || !self.limiter.consume(&email_key, now) {
            return Err(InvitationError::EmailRateLimited);
        }
        let invitation = self.store.find_by_id(invitation_id).await?;
        invitation.ensure_active(now)?;

        let Some(sender) = self.email_sender.clone() else {
            return Err(InvitationError::EmailUnavailable);
        };
        let verification_id = invitation_verification_identity(
            self.email_secret.expose_secret(),
            &invitation.id,
            &email,
        );
        let code = random_email_code().map_err(|()| InvitationError::RandomEmailCode)?;
        let code_expires_at = now + self.invitation_code_ttl;
        let code_hash = invitation_verification_code_hash(
            self.email_secret.expose_secret(),
            &verification_id,
            &code,
        );
        let info = self
            .store
            .upsert_email_verification(&NewEmailVerification {
                verification_id,
                invitation_id: invitation.id,
                email,
                code_hash,
                code_expires_at,
                now,
            })
            .await?;
        // Upsert is already committed by the store before attempting SMTP delivery.
        if sender
            .send_invitation_verification(&info.email, &code, info.code_expires_at)
            .await
            .is_err()
        {
            return Err(InvitationError::EmailSendFailed);
        }
        Ok(CreatedEmailVerification {
            verification_id: info.id,
            invitation_id: info.invitation_id,
            email: info.email,
            expires_at: info.code_expires_at,
            resend_after_seconds: 60,
        })
    }

    pub async fn confirm_email_verification(
        &self,
        source_ip: &str,
        verification_id: &str,
        code: &str,
    ) -> Result<ConfirmedEmailVerification, InvitationError> {
        if !valid_invitation_id(verification_id) || !valid_email_code(code) {
            return Err(InvitationError::InvalidRequest(
                "valid verificationId and six-digit code are required",
            ));
        }
        let key = format!("confirm:{source_ip}");
        let now = now_utc_millis();
        if !self.limiter.allow(&key, now) {
            return Err(InvitationError::VerificationRateLimited);
        }
        let activation_token =
            random_token("iva_").map_err(|()| InvitationError::RandomActivationToken)?;
        let code_hash = invitation_verification_code_hash(
            self.email_secret.expose_secret(),
            verification_id,
            code,
        );
        let activation_expires_at = now + self.invitation_activation_ttl;
        let result = self
            .store
            .confirm_email_verification(&ConfirmEmailVerification {
                verification_id: verification_id.to_owned(),
                code_hash,
                activation_token_hash: hash_token(&activation_token),
                activation_expires_at,
                now,
            })
            .await;
        match result {
            Ok(info) => {
                self.limiter.success(&key);
                Ok(ConfirmedEmailVerification {
                    invitation_id: info.invitation_id,
                    email: info.email,
                    activation_token,
                    expires_at: activation_expires_at,
                })
            }
            Err(error) => {
                self.limiter.failure(&key, now_utc_millis());
                Err(error)
            }
        }
    }

    pub async fn activate(
        &self,
        source_ip: &str,
        user_agent: &str,
        request: &ActivateRequestInput,
    ) -> Result<ActivatedSession, InvitationError> {
        let activation_token = request.activation_token.expose_secret();
        let password = request.password.expose_secret();
        let display_name = request.display_name.trim().to_owned();
        if !valid_invitation_id(&request.request_id)
            || !valid_invitation_id(&request.verification_id)
            || !valid_invitation_id(activation_token)
            || !valid_invitation_text(&display_name, 128)
            || password.len() < 8
            || password.len() > 72
            || !request.accepted_terms
            || !request.accepted_privacy
        {
            return Err(InvitationError::InvalidRequest(
                "requestId, verificationId, activationToken, displayName, an 8-72 byte password, and accepted terms/privacy are required",
            ));
        }
        let key = format!("activate:{source_ip}");
        if !self.limiter.allow(&key, now_utc_millis()) {
            return Err(InvitationError::ActivationRateLimited);
        }

        let password_for_hash = password.to_owned();
        let password_hash = tokio::task::spawn_blocking(move || {
            // Match Go bcrypt.DefaultCost (10); embedded cost lets Go and Rust verify each other's hashes.
            bcrypt::hash(password_for_hash, 10)
        })
        .await
        .map_err(|_| InvitationError::PasswordHashFailed)?
        .map_err(|_| InvitationError::PasswordHashFailed)?;
        let user_id = random_token("usr_").map_err(|()| InvitationError::RandomUserId)?;
        let request_hash = invitation_activation_request_hash(
            self.email_secret.expose_secret(),
            &request.verification_id,
            activation_token,
            &display_name,
            password,
        );
        let now = now_utc_millis();
        let outcome = self
            .store
            .activate(&ActivateInvitationInput {
                verification_id: request.verification_id.clone(),
                activation_token_hash: hash_token(activation_token),
                request_id: request.request_id.clone(),
                request_hash,
                user_id,
                display_name,
                password_hash,
                now,
            })
            .await;

        let activated = match outcome {
            Ok(activated) => activated,
            Err(error) => {
                self.limiter.failure(&key, now_utc_millis());
                let _ = self
                    .store
                    .append_audit(&InvitationAuditEntry {
                        occurred_at: now_utc_millis(),
                        actor: "anonymous".to_owned(),
                        action: "invitation.activate".to_owned(),
                        request_id: Some(request.request_id.clone()),
                        result: "error".to_owned(),
                        error_code: Some(activation_protocol_error_code(&error).to_owned()),
                        source_ip: (!source_ip.is_empty()).then(|| source_ip.to_owned()),
                        details: None,
                    })
                    .await;
                return Err(error);
            }
        };

        // Sessions are created outside the activation transaction on both first and replay paths.
        let token = random_token("adm_").map_err(|()| InvitationError::RandomSessionToken)?;
        let session_id = random_token("ses_").map_err(|()| InvitationError::RandomSessionId)?;
        let session_now = now_utc_millis();
        let session_expires_at = session_now + self.admin_session_ttl;
        self.store
            .create_activation_session(&ActivationSessionInput {
                token_hash: hash_token(&token),
                session_id,
                user_id: activated.user.id.as_str().to_owned(),
                now: session_now,
                expires_at: session_expires_at,
                source_ip: source_ip.to_owned(),
                user_agent: user_agent.to_owned(),
                password: if activated.replay {
                    Some(request.password.clone())
                } else {
                    None
                },
            })
            .await
            .map_err(|error| match error {
                InvitationError::ActivationInvalid => InvitationError::ActivationInvalid,
                InvitationError::UserDisabled => InvitationError::UserDisabled,
                _ => InvitationError::SessionPersist,
            })?;

        self.limiter.success(&key);
        let _ = self
            .store
            .append_audit(&InvitationAuditEntry {
                occurred_at: now_utc_millis(),
                actor: format!("user:{}", activated.user.id.as_str()),
                action: "invitation.activate".to_owned(),
                request_id: Some(request.request_id.clone()),
                result: "success".to_owned(),
                error_code: None,
                source_ip: (!source_ip.is_empty()).then(|| source_ip.to_owned()),
                details: None,
            })
            .await;

        Ok(ActivatedSession {
            token,
            expires_at: session_expires_at,
            user: activated.user,
            replay: activated.replay,
        })
    }
}

#[derive(Debug, Error)]
pub enum InvitationError {
    #[error("{0}")]
    InvalidRequest(&'static str),
    #[error("invitation not found")]
    NotFound,
    #[error("invitation has already been used")]
    Used,
    #[error("invitation has expired")]
    Expired,
    #[error("invitation has been revoked")]
    Revoked,
    #[error("too many activation attempts; try again later")]
    ActivationRateLimited,
    #[error("activation token is invalid or expired")]
    ActivationInvalid,
    #[error("requestId was already used with different activation input")]
    ActivationConflict,
    #[error("account is disabled")]
    UserDisabled,
    #[error("could not secure password")]
    PasswordHashFailed,
    #[error("could not generate user identity")]
    RandomUserId,
    #[error("could not generate session token")]
    RandomSessionToken,
    #[error("could not generate session identity")]
    RandomSessionId,
    #[error("could not persist session")]
    SessionPersist,
    #[error("too many invitation attempts; try again later")]
    RateLimited,
    #[error("too many verification attempts; try again later")]
    VerificationRateLimited,
    #[error("too many verification emails; try again later")]
    EmailRateLimited,
    #[error("email verification code is invalid")]
    EmailCodeInvalid,
    #[error("email verification code has expired")]
    EmailCodeExpired,
    #[error("too many verification attempts; request a new code")]
    VerificationAttempts,
    #[error("email is already registered")]
    EmailTaken,
    #[error("invitation email delivery is not configured")]
    EmailUnavailable,
    #[error("could not deliver verification email; try again")]
    EmailSendFailed,
    #[error("could not generate email verification code")]
    RandomEmailCode,
    #[error("could not generate activation token")]
    RandomActivationToken,
    #[error("could not generate invitation code")]
    RandomCode,
    #[error("could not generate invitation identity")]
    RandomIdentity,
    #[error("invitation storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl InvitationError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}

/// Bounded in-process guard matching Go `invitationRateLimiter`.
/// Public multi-replica deployments still need equivalent ingress limits.
#[derive(Default)]
pub struct InvitationRateLimiter {
    entries: Mutex<HashMap<String, InvitationAttempt>>,
}

#[derive(Debug, Clone, Copy, Default)]
struct InvitationAttempt {
    failures: u32,
    window_start: Option<OffsetDateTime>,
    blocked_until: Option<OffsetDateTime>,
    last_seen: Option<OffsetDateTime>,
}

impl InvitationRateLimiter {
    fn allow(&self, key: &str, now: OffsetDateTime) -> bool {
        let mut entries = self.lock();
        Self::cleanup_locked(&mut entries, now);
        match entries.get(key).and_then(|entry| entry.blocked_until) {
            Some(blocked_until) => now >= blocked_until,
            None => true,
        }
    }

    fn failure(&self, key: &str, now: OffsetDateTime) {
        let mut entries = self.lock();
        Self::cleanup_locked(&mut entries, now);
        let mut entry = entries.get(key).copied().unwrap_or_default();
        let window_reset = match entry.window_start {
            None => true,
            Some(window_start) => {
                now - window_start >= time::Duration::seconds(INVITATION_ATTEMPT_WINDOW_SECS)
            }
        };
        let block_expired = entry
            .blocked_until
            .is_some_and(|blocked_until| now >= blocked_until);
        if window_reset || block_expired {
            entry = InvitationAttempt {
                window_start: Some(now),
                ..InvitationAttempt::default()
            };
        }
        entry.failures = entry.failures.saturating_add(1);
        entry.last_seen = Some(now);
        if entry.failures >= INVITATION_MAX_FAILURES {
            entry.blocked_until =
                Some(now + time::Duration::seconds(INVITATION_BLOCK_DURATION_SECS));
        }
        entries.insert(key.to_owned(), entry);
    }

    fn success(&self, key: &str) {
        self.lock().remove(key);
    }

    fn consume(&self, key: &str, now: OffsetDateTime) -> bool {
        if !self.allow(key, now) {
            return false;
        }
        self.failure(key, now);
        true
    }

    fn cleanup_locked(entries: &mut HashMap<String, InvitationAttempt>, now: OffsetDateTime) {
        if entries.len() < INVITATION_MAX_ENTRIES {
            return;
        }
        let max_idle = time::Duration::seconds(
            INVITATION_BLOCK_DURATION_SECS + INVITATION_ATTEMPT_WINDOW_SECS,
        );
        entries.retain(|_, entry| {
            entry
                .last_seen
                .is_none_or(|last_seen| now - last_seen <= max_idle)
        });
        while entries.len() >= INVITATION_MAX_ENTRIES {
            let oldest_key = entries
                .iter()
                .min_by(|left, right| {
                    let left_seen = left.1.last_seen.unwrap_or(OffsetDateTime::UNIX_EPOCH);
                    let right_seen = right.1.last_seen.unwrap_or(OffsetDateTime::UNIX_EPOCH);
                    left_seen.cmp(&right_seen).then_with(|| left.0.cmp(right.0))
                })
                .map(|(key, _)| key.clone());
            let Some(oldest_key) = oldest_key else {
                break;
            };
            entries.remove(&oldest_key);
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, InvitationAttempt>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn random_invitation_code() -> Result<String, ()> {
    let mut bytes = [0_u8; 15];
    getrandom::fill(&mut bytes).map_err(|_| ())?;
    let encoded = BASE32_NOPAD.encode(&bytes);
    let mut grouped = String::with_capacity(29);
    for (index, character) in encoded.chars().enumerate() {
        if index > 0 && index % 4 == 0 {
            grouped.push('-');
        }
        grouped.push(character);
    }
    Ok(format!("DSHC-{grouped}"))
}

fn normalize_invitation_code(value: &str) -> Option<String> {
    let compact = value.trim().to_uppercase().replace('-', "");
    if !compact.starts_with("DSHC") || compact.len() != 28 {
        return None;
    }
    let raw = &compact[4..];
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_uppercase() || (b'2'..=b'7').contains(&byte))
    {
        return None;
    }
    let mut result = String::with_capacity(34);
    result.push_str("DSHC");
    for (index, character) in raw.chars().enumerate() {
        if index % 4 == 0 {
            result.push('-');
        }
        result.push(character);
    }
    Some(result)
}

fn invitation_code_suffix(code: &str) -> String {
    normalize_invitation_code(code)
        .and_then(|normalized| normalized.get(normalized.len() - 4..).map(str::to_owned))
        .unwrap_or_default()
}

fn valid_invitation_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

fn valid_invitation_text(value: &str, max_chars: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max_chars && !value.contains(['\0', '\r', '\n'])
}

fn invitation_activation_request_hash(
    secret: &str,
    verification_id: &str,
    activation_token: &str,
    trimmed_display_name: &str,
    password: &str,
) -> String {
    hmac_sha256_hex(
        secret,
        format!(
            "invitation-activation-v1\x00{verification_id}\x00{activation_token}\x00{trimmed_display_name}\x00{password}"
        )
        .as_bytes(),
    )
}

fn activation_protocol_error_code(error: &InvitationError) -> &'static str {
    match error {
        InvitationError::EmailCodeInvalid => "email_verification_invalid",
        InvitationError::NotFound => "invitation_invalid",
        InvitationError::ActivationInvalid => "invitation_activation_invalid",
        InvitationError::ActivationConflict => "invitation_activation_conflict",
        InvitationError::Used => "invitation_used",
        InvitationError::Expired => "invitation_expired",
        InvitationError::Revoked => "invitation_revoked",
        InvitationError::EmailTaken => "conflict",
        InvitationError::UserDisabled => "forbidden",
        _ => "internal_error",
    }
}

/// Exact Go `server.validEmail` rule (applied after `NormalizeEmail`).
fn valid_invitation_email(email: &str) -> bool {
    if email.is_empty() || email.len() > 254 {
        return false;
    }
    let Some(at) = email.find('@') else {
        return false;
    };
    if at == 0 || at == email.len() - 1 {
        return false;
    }
    if email.contains([' ', '\t', '\r', '\n', '\0']) {
        return false;
    }
    let domain = &email[at + 1..];
    domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

fn valid_email_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

fn random_email_code() -> Result<String, ()> {
    // Rejection sampling avoids modulo bias for uniform 0..=999_999.
    const UNBIASED_LIMIT: u32 = 4_294_000_000; // 1_000_000 * 4294
    loop {
        let mut bytes = [0_u8; 4];
        getrandom::fill(&mut bytes).map_err(|_| ())?;
        let value = u32::from_le_bytes(bytes);
        if value < UNBIASED_LIMIT {
            return Ok(format!("{:06}", value % 1_000_000));
        }
    }
}

fn hmac_sha256_hex(secret: &str, message: &[u8]) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes())
        .expect("HMAC-SHA256 accepts arbitrary key length");
    mac.update(message);
    hex::encode(mac.finalize().into_bytes())
}

fn invitation_verification_identity(secret: &str, invitation_id: &str, email: &str) -> String {
    format!(
        "ivf_{}",
        hmac_sha256_hex(
            secret,
            format!("invitation-verification-id-v1\x00{invitation_id}\x00{email}").as_bytes(),
        )
    )
}

fn invitation_verification_code_hash(secret: &str, verification_id: &str, code: &str) -> String {
    hmac_sha256_hex(
        secret,
        format!("invitation-email-v1\x00{verification_id}\x00{code}").as_bytes(),
    )
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn random_token(prefix: &str) -> Result<String, ()> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| ())?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dsh_connect_domain::{Role, UserId};
    use std::sync::Mutex;

    struct FakeVerificationRow {
        info: EmailVerificationInfo,
        code_hash: String,
        activation_token_hash: String,
        activation_expires_at: Option<OffsetDateTime>,
        verified_at: Option<OffsetDateTime>,
        failed_attempts: i64,
        consumed_at: Option<OffsetDateTime>,
        activation_request_id: Option<String>,
        activation_request_hash: String,
        activated_user_id: String,
    }

    #[derive(Default)]
    struct FakeInvitationStore {
        by_id: Mutex<HashMap<String, Invitation>>,
        by_hash: Mutex<HashMap<String, String>>,
        new_records: Mutex<Vec<NewInvitation>>,
        lookups: Mutex<usize>,
        verifications: Mutex<HashMap<String, FakeVerificationRow>>,
        taken_emails: Mutex<Vec<String>>,
        users: Mutex<HashMap<String, AdminUser>>,
        password_hashes: Mutex<HashMap<String, String>>,
        sessions: Mutex<Vec<ActivationSessionInput>>,
        audits: Mutex<Vec<InvitationAuditEntry>>,
        fail_sessions: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl InvitationStore for FakeInvitationStore {
        async fn create(&self, record: &NewInvitation) -> Result<Invitation, InvitationError> {
            let invitation = Invitation {
                id: record.id.clone(),
                code_suffix: record.code_suffix.clone(),
                created_by: record.created_by.clone(),
                internal_note: record.internal_note.clone(),
                created_at: record.created_at,
                expires_at: record.expires_at,
                redeemed_by_user_id: String::new(),
                redeemed_at: None,
                revoked_by: String::new(),
                revoked_at: None,
                redeemed_by: None,
            };
            self.by_id
                .lock()
                .expect("ids")
                .insert(invitation.id.clone(), invitation.clone());
            self.by_hash
                .lock()
                .expect("hashes")
                .insert(record.code_hash.clone(), invitation.id.clone());
            self.new_records
                .lock()
                .expect("records")
                .push(record.clone());
            Ok(invitation)
        }

        async fn list(&self, limit: i64) -> Result<Vec<Invitation>, InvitationError> {
            let mut items: Vec<_> = self.by_id.lock().expect("ids").values().cloned().collect();
            items.sort_by_key(|item| std::cmp::Reverse(item.created_at));
            items.truncate(limit.max(0) as usize);
            Ok(items)
        }

        async fn revoke(
            &self,
            invitation_id: &str,
            revoked_by: &str,
            now: OffsetDateTime,
        ) -> Result<Invitation, InvitationError> {
            let mut ids = self.by_id.lock().expect("ids");
            let record = ids
                .get_mut(invitation_id)
                .ok_or(InvitationError::NotFound)?;
            record.ensure_active(now)?;
            record.revoked_by = revoked_by.to_owned();
            record.revoked_at = Some(now);
            Ok(record.clone())
        }

        async fn find_by_code_hash(
            &self,
            code_hash: &str,
            now: OffsetDateTime,
        ) -> Result<Invitation, InvitationError> {
            *self.lookups.lock().expect("lookups") += 1;
            let id = self
                .by_hash
                .lock()
                .expect("hashes")
                .get(code_hash)
                .cloned()
                .ok_or(InvitationError::NotFound)?;
            let ids = self.by_id.lock().expect("ids");
            let record = ids.get(&id).ok_or(InvitationError::NotFound)?;
            record.ensure_active(now)?;
            Ok(record.clone())
        }

        async fn find_by_id(&self, invitation_id: &str) -> Result<Invitation, InvitationError> {
            self.by_id
                .lock()
                .expect("ids")
                .get(invitation_id)
                .cloned()
                .ok_or(InvitationError::NotFound)
        }

        async fn upsert_email_verification(
            &self,
            input: &NewEmailVerification,
        ) -> Result<EmailVerificationInfo, InvitationError> {
            {
                let ids = self.by_id.lock().expect("ids");
                ids.get(&input.invitation_id)
                    .ok_or(InvitationError::NotFound)?
                    .ensure_active(input.now)?;
            }
            if self
                .taken_emails
                .lock()
                .expect("taken emails")
                .contains(&input.email)
            {
                return Err(InvitationError::EmailTaken);
            }
            let mut rows = self.verifications.lock().expect("verifications");
            if let Some(row) = rows.values_mut().find(|row| {
                row.info.invitation_id == input.invitation_id && row.info.email == input.email
            }) {
                if input.now - row.info.last_sent_at < time::Duration::seconds(60) {
                    return Err(InvitationError::VerificationRateLimited);
                }
                row.code_hash = input.code_hash.clone();
                row.info.code_expires_at = input.code_expires_at;
                row.info.last_sent_at = input.now;
                row.failed_attempts = 0;
                row.activation_token_hash.clear();
                row.activation_expires_at = None;
                row.verified_at = None;
                row.consumed_at = None;
                row.activation_request_id = None;
                row.activation_request_hash.clear();
                row.activated_user_id.clear();
                return Ok(row.info.clone());
            }
            let info = EmailVerificationInfo {
                id: input.verification_id.clone(),
                invitation_id: input.invitation_id.clone(),
                email: input.email.clone(),
                code_expires_at: input.code_expires_at,
                last_sent_at: input.now,
            };
            rows.insert(
                input.verification_id.clone(),
                FakeVerificationRow {
                    info: info.clone(),
                    code_hash: input.code_hash.clone(),
                    activation_token_hash: String::new(),
                    activation_expires_at: None,
                    verified_at: None,
                    failed_attempts: 0,
                    consumed_at: None,
                    activation_request_id: None,
                    activation_request_hash: String::new(),
                    activated_user_id: String::new(),
                },
            );
            Ok(info)
        }

        async fn confirm_email_verification(
            &self,
            input: &ConfirmEmailVerification,
        ) -> Result<EmailVerificationInfo, InvitationError> {
            let mut rows = self.verifications.lock().expect("verifications");
            let invitation_id = rows
                .get(&input.verification_id)
                .map(|row| row.info.invitation_id.clone())
                .ok_or(InvitationError::EmailCodeInvalid)?;
            {
                let ids = self.by_id.lock().expect("ids");
                ids.get(&invitation_id)
                    .ok_or(InvitationError::NotFound)?
                    .ensure_active(input.now)?;
            }
            let row = rows
                .get_mut(&input.verification_id)
                .ok_or(InvitationError::EmailCodeInvalid)?;
            if row.consumed_at.is_some() {
                return Err(InvitationError::Used);
            }
            if row.failed_attempts >= 5 {
                return Err(InvitationError::VerificationAttempts);
            }
            if input.now >= row.info.code_expires_at {
                return Err(InvitationError::EmailCodeExpired);
            }
            if row.code_hash != input.code_hash {
                row.failed_attempts += 1;
                return Err(InvitationError::EmailCodeInvalid);
            }
            row.activation_token_hash = input.activation_token_hash.clone();
            row.activation_expires_at = Some(input.activation_expires_at);
            row.verified_at = Some(input.now);
            row.failed_attempts = 0;
            Ok(row.info.clone())
        }

        async fn activate(
            &self,
            input: &ActivateInvitationInput,
        ) -> Result<ActivatedInvitationUser, InvitationError> {
            // Read snapshots under separate short locks (no await inside critical sections).
            let (
                activation_token_hash,
                activation_expires_at,
                activation_request_id,
                activation_request_hash,
                activated_user_id,
                consumed_at,
                verified_at,
                email,
            ) = {
                let rows = self.verifications.lock().expect("verifications");
                let row = rows
                    .get(&input.verification_id)
                    .ok_or(InvitationError::EmailCodeInvalid)?;
                (
                    row.activation_token_hash.clone(),
                    row.activation_expires_at,
                    row.activation_request_id.clone(),
                    row.activation_request_hash.clone(),
                    row.activated_user_id.clone(),
                    row.consumed_at,
                    row.verified_at,
                    row.info.email.clone(),
                )
            };
            let invitation = self
                .find_by_id(&activation_invitation_id(self, &input.verification_id))
                .await?;
            if activation_token_hash != input.activation_token_hash {
                return Err(InvitationError::ActivationInvalid);
            }
            match activation_expires_at {
                Some(exp) if input.now < exp => {}
                _ => return Err(InvitationError::ActivationInvalid),
            }
            if let Some(existing_req) = activation_request_id {
                if existing_req != input.request_id
                    || activation_request_hash != input.request_hash
                    || activated_user_id.is_empty()
                {
                    return Err(InvitationError::ActivationConflict);
                }
                let user = self
                    .users
                    .lock()
                    .expect("users")
                    .get(&activated_user_id)
                    .cloned()
                    .ok_or(InvitationError::ActivationInvalid)?;
                if user.status != "active" {
                    return Err(InvitationError::UserDisabled);
                }
                return Ok(ActivatedInvitationUser { user, replay: true });
            }
            if consumed_at.is_some() || verified_at.is_none() {
                return Err(InvitationError::ActivationInvalid);
            }
            invitation.ensure_active(input.now)?;
            if self.taken_emails.lock().expect("emails").contains(&email) {
                return Err(InvitationError::EmailTaken);
            }
            let user_id = UserId::new(&input.user_id).map_err(InvitationError::storage)?;
            let user = AdminUser {
                id: user_id.clone(),
                email: email.clone(),
                display_name: input.display_name.clone(),
                role: Role::Member,
                status: "active".to_owned(),
                last_login_at: None,
                created_at: input.now,
                updated_at: input.now,
            };
            self.users
                .lock()
                .expect("users")
                .insert(input.user_id.clone(), user.clone());
            self.password_hashes
                .lock()
                .expect("hashes")
                .insert(input.user_id.clone(), input.password_hash.clone());
            self.taken_emails.lock().expect("emails").push(email);
            {
                let mut ids = self.by_id.lock().expect("ids");
                if let Some(inv) = ids.get_mut(&invitation.id) {
                    inv.redeemed_at = Some(input.now);
                    inv.redeemed_by_user_id = input.user_id.clone();
                }
            }
            {
                let mut rows = self.verifications.lock().expect("verifications");
                if let Some(row) = rows.get_mut(&input.verification_id) {
                    row.consumed_at = Some(input.now);
                    row.activation_request_id = Some(input.request_id.clone());
                    row.activation_request_hash = input.request_hash.clone();
                    row.activated_user_id = input.user_id.clone();
                }
            }
            Ok(ActivatedInvitationUser {
                user,
                replay: false,
            })
        }

        async fn create_activation_session(
            &self,
            input: &ActivationSessionInput,
        ) -> Result<(), InvitationError> {
            if self.fail_sessions.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(InvitationError::storage(std::io::Error::other(
                    "injected session failure",
                )));
            }
            let status = self
                .users
                .lock()
                .expect("users")
                .get(&input.user_id)
                .map(|u| u.status.clone())
                .ok_or(InvitationError::UserDisabled)?;
            if status != "active" {
                return Err(InvitationError::UserDisabled);
            }
            if let Some(password) = &input.password {
                let hash = self
                    .password_hashes
                    .lock()
                    .expect("hashes")
                    .get(&input.user_id)
                    .cloned()
                    .unwrap_or_default();
                let plain = password.expose_secret().to_owned();
                let ok = tokio::task::spawn_blocking(move || bcrypt::verify(plain, &hash))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                if !ok {
                    return Err(InvitationError::ActivationInvalid);
                }
            }
            self.sessions.lock().expect("sessions").push(input.clone());
            Ok(())
        }

        async fn append_audit(&self, entry: &InvitationAuditEntry) -> Result<(), InvitationError> {
            self.audits.lock().expect("audits").push(entry.clone());
            Ok(())
        }
    }

    fn activation_invitation_id(store: &FakeInvitationStore, verification_id: &str) -> String {
        store
            .verifications
            .lock()
            .expect("verifications")
            .get(verification_id)
            .map(|r| r.info.invitation_id.clone())
            .unwrap_or_default()
    }

    #[derive(Default)]
    struct FakeEmailSender {
        sent: Mutex<Vec<(String, String, OffsetDateTime)>>,
        fail: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl InvitationEmailSender for FakeEmailSender {
        async fn send_invitation_verification(
            &self,
            email: &str,
            code: &str,
            expires_at: OffsetDateTime,
        ) -> Result<(), InvitationEmailSendError> {
            if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(InvitationEmailSendError);
            }
            self.sent.lock().expect("sent emails").push((
                email.to_owned(),
                code.to_owned(),
                expires_at,
            ));
            Ok(())
        }
    }

    fn store_lookups(store: &FakeInvitationStore) -> usize {
        *store.lookups.lock().expect("lookups")
    }

    #[test]
    fn invitation_status_priority_matches_go() {
        let now = now_utc_millis();
        let mut record = Invitation {
            id: "inv_1".to_owned(),
            code_suffix: "AAAA".to_owned(),
            created_by: "usr_1".to_owned(),
            internal_note: String::new(),
            created_at: now,
            expires_at: now + time::Duration::hours(1),
            redeemed_by_user_id: String::new(),
            redeemed_at: None,
            revoked_by: String::new(),
            revoked_at: None,
            redeemed_by: None,
        };
        assert_eq!(record.status_at(now), InvitationStatus::Active);
        assert_eq!(
            record.status_at(record.expires_at),
            InvitationStatus::Expired
        );
        record.revoked_at = Some(now);
        record.revoked_by = "bootstrap".to_owned();
        assert_eq!(record.status_at(now), InvitationStatus::Revoked);
        record.redeemed_at = Some(now);
        assert_eq!(record.status_at(now), InvitationStatus::Redeemed);
    }

    #[test]
    fn code_normalization_and_format_match_go_rules() {
        let code = "DSHC-ABCD-EFGH-JKLM-NPQR-STUV-2XYZ";
        let normalized = normalize_invitation_code(code).expect("valid code");
        assert_eq!(normalized, code);
        assert_eq!(normalized.len(), 34);
        assert_eq!(invitation_code_suffix(&normalized).len(), 4);

        let messy = format!("  {}  ", normalized.to_lowercase().replace('-', ""));
        assert_eq!(normalize_invitation_code(&messy).as_deref(), Some(code));

        for invalid in [
            "",
            "DSHC",
            "DSHC-ABCD",
            "DSHC-ABCD-EFGH-JKLM-NPQR-STUV-WXY",   // 23 raw chars
            "DSHC-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ2", // 25 raw chars
            "DSHC-0000-0000-0000-0000-0000-0000",  // 0 is outside A-Z2-7
            "DSHC-1111-1111-1111-1111-1111-1111",  // 1 is outside A-Z2-7
            "DSHC-8888-8888-8888-8888-8888-8888",  // 8 is outside A-Z2-7
            "XXXX-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ",  // wrong prefix
        ] {
            assert!(
                normalize_invitation_code(invalid).is_none(),
                "accepted invalid code {invalid:?}"
            );
        }
    }

    #[tokio::test]
    async fn create_validates_inputs_generates_hash_only_and_trims_note() {
        let store = Arc::new(FakeInvitationStore::default());
        let service = InvitationService::new(store.clone());

        let default = service
            .create("bootstrap", 0, "  campaign alpha  ")
            .await
            .expect("create default");
        assert_eq!(default.invitation.created_by, "bootstrap");
        assert_eq!(default.invitation.internal_note, "campaign alpha");
        assert_eq!(
            default.invitation.status_at(now_utc_millis()),
            InvitationStatus::Active
        );
        assert_eq!(
            default.invitation.expires_at - default.invitation.created_at,
            time::Duration::hours(168)
        );
        let normalized = normalize_invitation_code(&default.code).expect("DSHC code");
        assert_eq!(default.code, normalized);
        assert!(default.code.starts_with("DSHC-"));
        assert_eq!(
            default.invitation.code_suffix,
            invitation_code_suffix(&default.code)
        );
        assert!(default.invitation.id.starts_with("inv_"));

        for hours in [1, 720, 24] {
            let created = service
                .create("usr_owner", hours, "")
                .await
                .expect("valid hours");
            assert_eq!(
                created.invitation.expires_at - created.invitation.created_at,
                time::Duration::hours(hours)
            );
            assert!(created.invitation.internal_note.is_empty());
        }

        let unicode_256 = "界".repeat(256);
        service
            .create("usr_owner", 168, &unicode_256)
            .await
            .expect("256 runes accepted despite >256 bytes");

        for (hours, note) in [
            (-1, ""),
            (721, ""),
            (168, "bad\nnote"),
            (168, "bad\rnote"),
            (168, "bad\0note"),
            (168, "界".repeat(257).as_str()),
        ] {
            assert!(
                matches!(
                    service.create("usr_owner", hours, note).await,
                    Err(InvitationError::InvalidRequest(_))
                ),
                "expected invalid input for hours={hours} note_len={}",
                note.len()
            );
        }

        for record in store.new_records.lock().expect("records").iter() {
            assert!(!record.code_hash.is_empty());
            assert_ne!(record.code_hash, record.code_suffix);
            assert_eq!(record.code_hash.len(), 64);
            assert!(!record.code_hash.contains("DSHC"));
        }
    }

    #[tokio::test]
    async fn validate_normalizes_hashes_statuses_and_revoke_rules() {
        let store = Arc::new(FakeInvitationStore::default());
        let service = InvitationService::new(store.clone());
        let created = service.create("usr_owner", 1, "").await.expect("create");
        let messy = format!("  {}  ", created.code.to_lowercase().replace('-', ""));
        let validated = service
            .validate("127.0.0.10", &messy)
            .await
            .expect("normalized code validates");
        assert_eq!(validated.id, created.invitation.id);

        assert!(matches!(
            service.validate("127.0.0.10", "short").await,
            Err(InvitationError::InvalidRequest(
                "a complete invitation code is required"
            ))
        ));
        assert!(matches!(
            service
                .validate("127.0.0.10", "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")
                .await,
            Err(InvitationError::NotFound)
        ));

        // Revoke then validate returns revoked status and failure.
        let revoked = service
            .revoke(&created.invitation.id, "usr_owner")
            .await
            .expect("revoke active");
        assert_eq!(revoked.revoked_by, "usr_owner");
        assert!(matches!(
            service.validate("127.0.0.10", &created.code).await,
            Err(InvitationError::Revoked)
        ));
        let second_revoke = service.revoke(&created.invitation.id, "usr_owner").await;
        assert!(
            matches!(second_revoke, Err(InvitationError::Revoked)),
            "unexpected second revoke result: {second_revoke:?}"
        );
        assert!(matches!(
            service.revoke("missing", "usr_owner").await,
            Err(InvitationError::NotFound)
        ));
        for bad_id in ["", "x".repeat(129).as_str(), "bad\0id", "bad\nid"] {
            assert!(matches!(
                service.revoke(bad_id, "usr_owner").await,
                Err(InvitationError::InvalidRequest(
                    "valid invitationId required"
                ))
            ));
        }
    }

    #[tokio::test]
    async fn service_rate_limit_counts_only_store_failures_and_clears_on_success() {
        let store = Arc::new(FakeInvitationStore::default());
        let service = InvitationService::new(store.clone());
        let created = service.create("usr_owner", 1, "").await.expect("create");
        let unknown = "DSHC-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA";
        let ip = "203.0.113.7";

        // Malformed format codes never reach limiter or store.
        for _ in 0..8 {
            assert!(matches!(
                service.validate(ip, "bad-format").await,
                Err(InvitationError::InvalidRequest(_))
            ));
        }
        assert_eq!(store_lookups(&store), 0);

        // 4 unknown hashes then a valid code clears failures.
        for _ in 0..4 {
            assert!(matches!(
                service.validate(ip, unknown).await,
                Err(InvitationError::NotFound)
            ));
        }
        assert!(service.validate(ip, &created.code).await.is_ok());
        let after_success = store_lookups(&store);

        // Fresh 5 failures block the 6th attempt before it reaches the store.
        for _ in 0..5 {
            assert!(matches!(
                service.validate(ip, unknown).await,
                Err(InvitationError::NotFound)
            ));
        }
        assert_eq!(store_lookups(&store), after_success + 5);
        assert!(matches!(
            service.validate(ip, &created.code).await,
            Err(InvitationError::RateLimited)
        ));
        assert_eq!(
            store_lookups(&store),
            after_success + 5,
            "blocked validate must not query store"
        );

        // Other source IPs are unaffected.
        assert!(service.validate("203.0.113.8", &created.code).await.is_ok());
    }

    #[test]
    fn rate_limiter_window_block_and_eviction_boundaries_match_go() {
        let limiter = InvitationRateLimiter::default();
        let t0 = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("timestamp");

        // 4 failures then 5th after >= 60s starts a fresh window without blocking.
        for _ in 0..4 {
            limiter.failure("validate:ip-a", t0);
        }
        limiter.failure("validate:ip-a", t0 + time::Duration::seconds(59));
        assert!(!limiter.allow("validate:ip-a", t0 + time::Duration::seconds(59)));

        // Window boundary is >= 60s (not > 60s).
        let window_limiter = InvitationRateLimiter::default();
        for _ in 0..4 {
            window_limiter.failure("validate:ip-b", t0);
        }
        window_limiter.failure("validate:ip-b", t0 + time::Duration::seconds(60));
        assert!(window_limiter.allow("validate:ip-b", t0 + time::Duration::seconds(60)));

        // Block lasts exactly 300s from the 5th failure.
        assert!(!limiter.allow("validate:ip-a", t0 + time::Duration::seconds(59 + 299)));
        assert!(limiter.allow("validate:ip-a", t0 + time::Duration::seconds(59 + 300)));

        // Bounded to 4096 entries, evicting oldest last_seen first.
        let bounded = InvitationRateLimiter::default();
        for index in 0..INVITATION_MAX_ENTRIES {
            bounded.failure(
                &format!("k-{index:04}"),
                t0 + time::Duration::milliseconds(index as i64),
            );
        }
        assert_eq!(bounded.lock().len(), INVITATION_MAX_ENTRIES);
        for index in 0..25 {
            bounded.failure(
                &format!("extra-{index}"),
                t0 + time::Duration::milliseconds(10_000 + index as i64),
            );
            assert_eq!(bounded.lock().len(), INVITATION_MAX_ENTRIES);
        }
        for index in 0..25 {
            assert!(!bounded.lock().contains_key(&format!("k-{index:04}")));
        }
        assert!(bounded.lock().contains_key("k-0100"));

        // Stale entries older than 360s are dropped when cleanup runs at capacity.
        let stale = InvitationRateLimiter::default();
        for index in 0..INVITATION_MAX_ENTRIES {
            stale.failure(&format!("old-{index:04}"), t0);
        }
        stale.failure("fresh-key", t0 + time::Duration::seconds(361));
        let entries = stale.lock();
        assert_eq!(entries.len(), 1);
        assert!(entries.contains_key("fresh-key"));
    }

    #[test]
    fn invitation_hmac_and_email_rules_match_go_vectors() {
        let secret = "boot-secret-token-0123456789abcdef";
        let vid = invitation_verification_identity(secret, "inv_abc123", "guest@example.com");
        assert_eq!(
            vid,
            "ivf_821e1c41a53cac79f27745d2de784eda75052cfcef6d68c37048192483160391"
        );
        assert_eq!(
            invitation_verification_code_hash(secret, &vid, "042917"),
            "fdcd2c7d359c52a70fe83225ea979da7ea059cec413885940a2424bb7acfd0da"
        );

        for valid in [
            "a@b.co",
            "A@B.Co",
            "a@b@c.de",
            &format!("{}@b.co", "a".repeat(248)),
        ] {
            assert!(
                valid_invitation_email(valid),
                "expected valid email {valid:?}"
            );
        }
        for invalid in [
            "",
            "a@",
            "@b.co",
            "a b@c.de",
            "a\tb@c.de",
            "a@b",
            "a@.b.co",
            "a@b.co.",
            "a\nb@c.de",
        ] {
            assert!(
                !valid_invitation_email(invalid),
                "accepted invalid email {invalid:?}"
            );
        }
        assert!(valid_invitation_email(&format!("{}@b.co", "a".repeat(249)))); // 254 bytes total
        assert!(!valid_invitation_email(&format!(
            "{}@b.co",
            "a".repeat(250)
        ))); // 255 bytes total

        for good in ["000000", "999999", "042917"] {
            assert!(valid_email_code(good));
        }
        for bad in [
            "",
            "12345",
            "1234567",
            "12345a",
            " 123456",
            "123456 ",
            "１２３４５６",
        ] {
            assert!(!valid_email_code(bad), "accepted bad code {bad:?}");
        }

        for _ in 0..500 {
            let code = random_email_code().expect("random code");
            assert!(valid_email_code(&code), "generated invalid code {code}");
        }
    }

    #[tokio::test]
    async fn email_disabled_and_input_order_match_go_before_503() {
        let store = Arc::new(FakeInvitationStore::default());
        let service = InvitationService::new(store.clone()).with_email_delivery(
            SecretString::from("boot-secret"),
            None,
            time::Duration::minutes(15),
            time::Duration::minutes(15),
        );
        let inv = service.create("usr_owner", 168, "").await.expect("inv");

        // Invalid input does not touch limiter and does not reach 503.
        let error = service
            .create_email_verification("203.0.113.50", "", "guest@example.com")
            .await
            .expect_err("invalid id");
        assert!(matches!(
            error,
            InvitationError::InvalidRequest("valid invitationId and email are required")
        ));
        assert!(matches!(
            service
                .create_email_verification("203.0.113.50", &inv.invitation.id, "Not-An-Email")
                .await,
            Err(InvitationError::InvalidRequest(
                "valid invitationId and email are required"
            ))
        ));

        // Missing invitation -> NotFound; revoked invitation -> Revoked (before EmailUnavailable).
        assert!(matches!(
            service
                .create_email_verification("203.0.113.50", "inv_missing", "guest@example.com")
                .await,
            Err(InvitationError::NotFound)
        ));
        service
            .revoke(&inv.invitation.id, "usr_owner")
            .await
            .expect("revoke");
        assert!(matches!(
            service
                .create_email_verification("203.0.113.50", &inv.invitation.id, "guest@example.com")
                .await,
            Err(InvitationError::Revoked)
        ));

        // Active invitation with no sender -> EmailUnavailable, and consume limiter counts each call.
        let active = service.create("usr_owner", 168, "").await.expect("active");
        let ip = "203.0.113.51";
        for _ in 0..5 {
            assert!(matches!(
                service
                    .create_email_verification(ip, &active.invitation.id, "fresh@example.com")
                    .await,
                Err(InvitationError::EmailUnavailable)
            ));
        }
        assert!(matches!(
            service
                .create_email_verification(ip, &active.invitation.id, "fresh@example.com")
                .await,
            Err(InvitationError::EmailRateLimited)
        ));
        // Per-email limiter also blocks the 6th send for same email from a different IP.
        assert!(matches!(
            service
                .create_email_verification(
                    "203.0.113.52",
                    &active.invitation.id,
                    "fresh@example.com"
                )
                .await,
            Err(InvitationError::EmailRateLimited)
        ));
    }

    async fn seed_verified_invitation(
        store: &FakeInvitationStore,
        inv_code_name: &str,
        vid: &str,
        email: &str,
        act_token: &str,
        email_code: &str,
        activation_ttl_min: i64,
    ) -> (String, String) {
        let secret = "act-boot-secret";
        let now = now_utc_millis();
        let inv_id = format!("inv_{inv_code_name}");
        store.by_id.lock().expect("ids").insert(
            inv_id.clone(),
            Invitation {
                id: inv_id.clone(),
                code_suffix: "AAAA".to_owned(),
                created_by: "usr_owner".to_owned(),
                internal_note: String::new(),
                created_at: now,
                expires_at: now + time::Duration::hours(24),
                redeemed_by_user_id: String::new(),
                redeemed_at: None,
                revoked_by: String::new(),
                revoked_at: None,
                redeemed_by: None,
            },
        );
        store
            .upsert_email_verification(&NewEmailVerification {
                verification_id: vid.to_owned(),
                invitation_id: inv_id.clone(),
                email: email.to_owned(),
                code_hash: invitation_verification_code_hash(secret, vid, email_code),
                code_expires_at: now + time::Duration::minutes(15),
                now,
            })
            .await
            .expect("seed email verification");
        store
            .confirm_email_verification(&ConfirmEmailVerification {
                verification_id: vid.to_owned(),
                code_hash: invitation_verification_code_hash(secret, vid, email_code),
                activation_token_hash: hash_token(act_token),
                activation_expires_at: now + time::Duration::minutes(activation_ttl_min),
                now,
            })
            .await
            .expect("confirm to obtain token");
        (inv_id, vid.to_owned())
    }

    #[tokio::test]
    async fn activation_hmac_golden_and_full_replay_semantics() {
        assert_eq!(
            invitation_activation_request_hash(
                "boot-secret-token-0123456789abcdef",
                "ivf_test123",
                "iva_tokenABC",
                "Guest Name",
                "pass word-123"
            ),
            "a7fbc928b74b988145886aba0f36cab9ad963396b23eb6a42cb43e6d0fd1e15f"
        );
        // Trimming displayName happens before hash; requestId is never part of hash input.

        let store = Arc::new(FakeInvitationStore::default());
        let service = InvitationService::new(store.clone())
            .with_email_delivery(
                SecretString::from("act-boot-secret"),
                None,
                time::Duration::minutes(15),
                time::Duration::minutes(15),
            )
            .with_admin_session_ttl(time::Duration::hours(12));

        let (_inv1, vid1) = seed_verified_invitation(
            &store,
            "act1",
            "ivf_act1",
            "a1@example.com",
            "iva_tok1",
            "123456",
            30,
        )
        .await;
        let make_req =
            |vid: &str, token: &str, name: &str, pw: &str, req_id: &str| ActivateRequestInput {
                request_id: req_id.to_owned(),
                verification_id: vid.to_owned(),
                activation_token: SecretString::from(token.to_owned()),
                display_name: name.to_owned(),
                password: SecretString::from(pw.to_owned()),
                accepted_terms: true,
                accepted_privacy: true,
            };

        // Input validation failures do not touch limiter or audit.
        for bad in [
            make_req(&vid1, "iva_tok1", "   ", "password-123", "r1"),
            make_req(&vid1, "iva_tok1", "A\nB", "password-123", "r1"),
            make_req(&vid1, "iva_tok1", &"界".repeat(129), "password-123", "r1"),
            make_req(&vid1, "iva_tok1", "界", "1234567", "r1"),
            make_req(&vid1, "iva_tok1", "界", &"x".repeat(73), "r1"),
        ] {
            assert!(matches!(
                service.activate("203.0.113.60", "agent", &bad).await,
                Err(InvitationError::InvalidRequest(_))
            ));
        }
        let mut terms_off = make_req(&vid1, "iva_tok1", "Guest", "password-123", "r1");
        terms_off.accepted_terms = false;
        assert!(matches!(
            service.activate("203.0.113.60", "agent", &terms_off).await,
            Err(InvitationError::InvalidRequest(_))
        ));
        assert!(store.audits.lock().expect("audits").is_empty());

        // First activation -> replay=false (201 at HTTP).
        let req = make_req(
            &vid1,
            "iva_tok1",
            "  First Guest  ",
            "password-123",
            "req-shared-1",
        );
        let first = service
            .activate("203.0.113.60", "agent/1", &req)
            .await
            .expect("first activate");
        assert!(!first.replay);
        assert_eq!(first.user.role, Role::Member);
        assert_eq!(first.user.status, "active");
        assert_eq!(first.user.email, "a1@example.com");
        assert_eq!(first.user.display_name, "First Guest");
        assert_eq!(first.user.last_login_at, None);
        assert!(first.token.starts_with("adm_"));
        let (session_now, session_expires_at, session_count) = {
            let sessions = store.sessions.lock().expect("sessions");
            (sessions[0].now, sessions[0].expires_at, sessions.len())
        };
        assert_eq!(session_count, 1);
        assert_eq!(first.expires_at, session_expires_at);
        assert_eq!(
            session_expires_at - session_now,
            time::Duration::hours(12),
            "session TTL must be exactly 12h from the persisted session timestamp"
        );

        // Same verification + same requestId + same input -> replay=true, new session token, one user.
        let replay1 = service
            .activate("203.0.113.60", "agent/1", &req)
            .await
            .expect("replay 1");
        assert!(replay1.replay);
        assert_eq!(replay1.user.id, first.user.id);
        assert_ne!(replay1.token, first.token);
        assert_eq!(store.users.lock().expect("users").len(), 1);
        assert_eq!(store.sessions.lock().expect("sessions").len(), 2);

        // Different requestId -> ActivationConflict (409 invitation_activation_conflict), error audit appended.
        let conflict_req = make_req(
            &vid1,
            "iva_tok1",
            "  First Guest  ",
            "password-123",
            "req-other",
        );
        assert!(matches!(
            service
                .activate("203.0.113.60", "agent/1", &conflict_req)
                .await,
            Err(InvitationError::ActivationConflict)
        ));
        // Same requestId, different displayName or password -> requestHash differs -> ActivationConflict.
        assert!(matches!(
            service
                .activate(
                    "203.0.113.60",
                    "agent/1",
                    &make_req(
                        &vid1,
                        "iva_tok1",
                        "Different Name",
                        "password-123",
                        "req-shared-1"
                    )
                )
                .await,
            Err(InvitationError::ActivationConflict)
        ));
        assert!(matches!(
            service
                .activate(
                    "203.0.113.60",
                    "agent/1",
                    &make_req(
                        &vid1,
                        "iva_tok1",
                        "First Guest",
                        "other-password",
                        "req-shared-1"
                    )
                )
                .await,
            Err(InvitationError::ActivationConflict)
        ));
        {
            let audits = store.audits.lock().expect("audits");
            let last = audits.last().expect("error audit");
            assert_eq!(last.result, "error");
            assert_eq!(last.actor, "anonymous");
            assert_eq!(
                last.error_code.as_deref(),
                Some("invitation_activation_conflict")
            );
            assert_eq!(last.request_id.as_deref(), Some("req-shared-1"));
            assert!(last.details.is_none());
        }

        // Different verification CAN reuse the same requestId string.
        let (_inv2, vid2) = seed_verified_invitation(
            &store,
            "act2",
            "ivf_act2",
            "a2@example.com",
            "iva_tok2",
            "123456",
            30,
        )
        .await;
        let second_inv_req = make_req(
            &vid2,
            "iva_tok2",
            "Second Guest",
            "password-123",
            "req-shared-1",
        );
        let second = service
            .activate("203.0.113.60", "agent", &second_inv_req)
            .await
            .expect("different verification reuses requestId");
        assert!(!second.replay);
        assert_ne!(second.user.id, first.user.id);
        assert_eq!(store.users.lock().expect("users").len(), 2);

        // Password changed after activation: replay with ORIGINAL input passes requestHash but fails session password check.
        let user1_id = first.user.id.as_str().to_owned();
        let changed_hash = bcrypt::hash("new-password-456", bcrypt::DEFAULT_COST).unwrap();
        store
            .password_hashes
            .lock()
            .expect("hashes")
            .insert(user1_id.clone(), changed_hash);
        let audits_before = store.audits.lock().expect("audits").len();
        assert!(matches!(
            service.activate("203.0.113.60", "agent", &req).await,
            Err(InvitationError::ActivationInvalid)
        ));
        assert_eq!(
            store.audits.lock().expect("audits").len(),
            audits_before,
            "session creation failure does not write audit"
        );
        store.password_hashes.lock().expect("hashes").insert(
            user1_id.clone(),
            bcrypt::hash("password-123", bcrypt::DEFAULT_COST).unwrap(),
        );

        // Token expiry checked before replay branch.
        store
            .verifications
            .lock()
            .expect("rows")
            .get_mut(&vid2)
            .unwrap()
            .activation_expires_at = Some(now_utc_millis() - time::Duration::seconds(1));
        assert!(matches!(
            service
                .activate("203.0.113.60", "agent", &second_inv_req)
                .await,
            Err(InvitationError::ActivationInvalid)
        ));
        store
            .verifications
            .lock()
            .expect("rows")
            .get_mut(&vid2)
            .unwrap()
            .activation_expires_at = Some(now_utc_millis() + time::Duration::minutes(20));

        // Disabled user rejected on replay with 403-class UserDisabled and audit error_code="forbidden".
        store
            .users
            .lock()
            .expect("users")
            .get_mut(&user1_id)
            .unwrap()
            .status = "disabled".to_owned();
        assert!(matches!(
            service.activate("203.0.113.61", "agent", &req).await,
            Err(InvitationError::UserDisabled)
        ));
        assert_eq!(
            store
                .audits
                .lock()
                .expect("audits")
                .last()
                .unwrap()
                .error_code
                .as_deref(),
            Some("forbidden")
        );
        store
            .users
            .lock()
            .expect("users")
            .get_mut(&user1_id)
            .unwrap()
            .status = "active".to_owned();

        // Session failure after first activation commit recovers via replay with same input.
        let (_inv3, vid3) = seed_verified_invitation(
            &store,
            "act3",
            "ivf_act3",
            "a3@example.com",
            "iva_tok3",
            "123456",
            30,
        )
        .await;
        let req3 = make_req(&vid3, "iva_tok3", "Third", "password-123", "req-third-1");
        store
            .fail_sessions
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let audit_before_fail = store.audits.lock().expect("audits").len();
        assert!(matches!(
            service.activate("203.0.113.62", "agent", &req3).await,
            Err(InvitationError::SessionPersist)
        ));
        assert_eq!(
            store.audits.lock().expect("audits").len(),
            audit_before_fail,
            "session failure writes no audit"
        );
        assert_eq!(
            store.users.lock().expect("users").len(),
            3,
            "user committed before session failure"
        );
        store
            .fail_sessions
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let recovered = service
            .activate("203.0.113.62", "agent", &req3)
            .await
            .expect("retry recovers session");
        assert!(
            recovered.replay,
            "recovery after committed first activation replays (200)"
        );
        assert_eq!(
            store.users.lock().expect("users").len(),
            3,
            "no duplicate user after recovery"
        );

        // Activate limiter: failures count on store errors; success clears.
        for i in 0..5 {
            let bad_token_req = make_req(
                &vid2,
                "iva_wrong_token",
                "X",
                "password-123",
                &format!("req-lim-{i}"),
            );
            assert!(matches!(
                service
                    .activate("203.0.113.63", "agent", &bad_token_req)
                    .await,
                Err(InvitationError::ActivationInvalid)
            ));
        }
        assert!(matches!(
            service
                .activate("203.0.113.63", "agent", &second_inv_req)
                .await,
            Err(InvitationError::ActivationRateLimited)
        ));
    }

    #[tokio::test]
    async fn email_send_failure_commits_row_and_db_cooldown_blocks_resend() {
        let store = Arc::new(FakeInvitationStore::default());
        let sender = Arc::new(FakeEmailSender::default());
        sender.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let service = InvitationService::new(store.clone()).with_email_delivery(
            SecretString::from("boot-secret"),
            Some(sender.clone()),
            time::Duration::minutes(15),
            time::Duration::minutes(20),
        );
        let inv = service.create("usr_owner", 168, "").await.expect("inv");

        assert!(matches!(
            service
                .create_email_verification("198.51.100.10", &inv.invitation.id, "Guest@Example.com")
                .await,
            Err(InvitationError::EmailSendFailed)
        ));
        assert_eq!(
            store.verifications.lock().expect("rows").len(),
            1,
            "row committed before SMTP failure"
        );

        // Immediate resend hits the 60s DB cooldown (429 VerificationRateLimited).
        assert!(matches!(
            service
                .create_email_verification("198.51.100.10", &inv.invitation.id, "guest@example.com")
                .await,
            Err(InvitationError::VerificationRateLimited)
        ));

        // Take-email check: registered email conflicts 409 without overwriting.
        store
            .taken_emails
            .lock()
            .expect("emails")
            .push("taken@example.com".to_owned());
        assert!(matches!(
            service
                .create_email_verification("198.51.100.11", &inv.invitation.id, "Taken@Example.com")
                .await,
            Err(InvitationError::EmailTaken)
        ));

        // Age last_sent_at by >60s in fake store to simulate cooldown expiry; next send succeeds.
        for row in store.verifications.lock().expect("rows").values_mut() {
            row.info.last_sent_at = now_utc_millis() - time::Duration::seconds(61);
        }
        sender
            .fail
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let created = service
            .create_email_verification("198.51.100.12", &inv.invitation.id, " GUEST@example.com ")
            .await
            .expect("send after cooldown");
        assert_eq!(created.email, "guest@example.com");
        assert_eq!(created.resend_after_seconds, 60);
        assert_eq!(
            created.verification_id,
            invitation_verification_identity(
                "boot-secret",
                &inv.invitation.id,
                "guest@example.com"
            )
        );
        assert!(
            sender
                .sent
                .lock()
                .expect("sent")
                .iter()
                .all(|(e, code, _)| e == "guest@example.com" && valid_email_code(code))
        );

        // Confirm rotation and wrong-attempt persistence.
        let code = sender
            .sent
            .lock()
            .expect("sent")
            .last()
            .expect("sent one")
            .1
            .clone();
        let wrong = if code == "000000" { "111111" } else { "000000" };
        let vid = created.verification_id.as_str();
        assert!(matches!(
            service
                .confirm_email_verification("198.51.100.20", vid, "12345")
                .await,
            Err(InvitationError::InvalidRequest(
                "valid verificationId and six-digit code are required"
            ))
        ));
        assert!(matches!(
            service
                .confirm_email_verification("198.51.100.20", vid, wrong)
                .await,
            Err(InvitationError::EmailCodeInvalid)
        ));
        assert_eq!(
            store
                .verifications
                .lock()
                .expect("rows")
                .get(vid)
                .unwrap()
                .failed_attempts,
            1,
            "wrong attempt committed"
        );
        let first = service
            .confirm_email_verification("198.51.100.20", vid, &code)
            .await
            .expect("confirm");
        assert_eq!(first.email, "guest@example.com");
        assert!(first.activation_token.starts_with("iva_"));
        assert_eq!(
            store
                .verifications
                .lock()
                .expect("rows")
                .get(vid)
                .unwrap()
                .activation_token_hash,
            hash_token(&first.activation_token)
        );
        let second = service
            .confirm_email_verification("198.51.100.20", vid, &code)
            .await
            .expect("re-confirm rotates");
        assert_ne!(first.activation_token, second.activation_token);
        assert_eq!(
            store
                .verifications
                .lock()
                .expect("rows")
                .get(vid)
                .unwrap()
                .activation_token_hash,
            hash_token(&second.activation_token)
        );

        // 5 wrong codes on a different confirmation from another source IP:
        // IP limiter (5 failures) vs DB failed_attempts (5) ordering.
        // other@example.com has its own (inv,email) verification row -> create row via direct upsert to avoid send budget.
        let code_hash = invitation_verification_code_hash("boot-secret", "ivf_other", "654321");
        store
            .upsert_email_verification(&NewEmailVerification {
                verification_id: "ivf_other".to_owned(),
                invitation_id: inv.invitation.id.clone(),
                email: "other@example.com".to_owned(),
                code_hash,
                code_expires_at: now_utc_millis() + time::Duration::minutes(15),
                now: now_utc_millis(),
            })
            .await
            .expect("insert other row");
        for ip_idx in 0..5 {
            // Different IP per attempt so IP limiter never blocks and DB failed_attempts reaches 5.
            assert!(matches!(
                service
                    .confirm_email_verification(&format!("192.0.2.{ip_idx}"), "ivf_other", "000000")
                    .await,
                Err(InvitationError::EmailCodeInvalid)
            ));
        }
        // 6th attempt even from fresh IP with correct code hits DB failed_attempts >= 5 lock.
        assert!(matches!(
            service
                .confirm_email_verification("192.0.2.99", "ivf_other", "654321")
                .await,
            Err(InvitationError::VerificationAttempts)
        ));
    }
}
