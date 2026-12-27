use std::{error::Error, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_domain::{MobileDeviceId, Role, UserId};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::OffsetDateTime;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MobilePlatform {
    Ios,
    Android,
}

impl MobilePlatform {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ios => "ios",
            Self::Android => "android",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileUser {
    pub id: UserId,
    pub email: String,
    pub display_name: String,
    pub role: Role,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileDevice {
    pub id: MobileDeviceId,
    pub user_id: UserId,
    pub device_name: String,
    pub platform: MobilePlatform,
    pub app_version: String,
    pub status: String,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
    pub last_seen_at: Option<OffsetDateTime>,
    pub revoked_at: Option<OffsetDateTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileActor {
    pub device: MobileDevice,
    pub user: MobileUser,
}

#[derive(Debug, Clone)]
pub struct MobileLoginUser {
    pub actor_user: MobileUser,
    pub status: String,
    pub password_hash: String,
}

#[derive(Debug, Clone)]
pub struct MobileCredential {
    pub access_token_hash: String,
    pub refresh_token_hash: String,
    pub access_expires_at: OffsetDateTime,
    pub refresh_expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct MobileSession {
    pub actor: MobileActor,
    pub access_token: String,
    pub access_expires_at: OffsetDateTime,
    pub refresh_token: String,
    pub refresh_expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct RefreshRotation {
    pub actor: MobileActor,
    pub rotated: bool,
    pub access_expires_at: OffsetDateTime,
    pub refresh_expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct MobileLoginInput {
    pub email: String,
    pub password: String,
    pub device_name: String,
    pub platform: MobilePlatform,
    pub app_version: String,
}

#[async_trait]
pub trait MobileAuthStore: Send + Sync {
    async fn user_for_login(
        &self,
        normalized_email: &str,
    ) -> Result<Option<MobileLoginUser>, MobileStoreError>;

    async fn register_device(
        &self,
        device: &MobileDevice,
        credential: &MobileCredential,
    ) -> Result<Option<MobileActor>, MobileStoreError>;

    async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError>;

    async fn list_devices_for_user(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<MobileDevice>, MobileStoreError>;

    async fn authenticate_access(
        &self,
        token_hash: &str,
        now: OffsetDateTime,
    ) -> Result<Option<MobileActor>, MobileStoreError>;

    async fn rotate_refresh(
        &self,
        presented_hash: &str,
        credential: &MobileCredential,
        reuse_grace: Duration,
        now: OffsetDateTime,
    ) -> Result<Option<RefreshRotation>, MobileStoreError>;

    async fn revoke_device(
        &self,
        device_id: &MobileDeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError>;

    async fn revoke_device_for_user(
        &self,
        user_id: &UserId,
        device_id: &MobileDeviceId,
        now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError>;
}

#[async_trait]
pub trait MobileSessionRevoker: Send + Sync {
    async fn revoke(&self, actor: &MobileActor) -> Result<(), MobileAuthError>;

    async fn revoke_device(&self, device_id: &MobileDeviceId) -> Result<bool, MobileAuthError>;

    async fn revoke_device_for_user(
        &self,
        user_id: &UserId,
        device_id: &MobileDeviceId,
    ) -> Result<bool, MobileAuthError>;
}

#[derive(Debug, Clone, Copy)]
pub struct MobileAuthConfig {
    pub access_ttl: Duration,
    pub refresh_ttl: Duration,
    pub refresh_reuse_grace: Duration,
}

impl Default for MobileAuthConfig {
    fn default() -> Self {
        Self {
            access_ttl: Duration::from_secs(15 * 60),
            refresh_ttl: Duration::from_secs(30 * 24 * 60 * 60),
            refresh_reuse_grace: Duration::from_secs(24 * 60 * 60),
        }
    }
}

#[derive(Clone)]
pub struct MobileAuthService {
    store: Arc<dyn MobileAuthStore>,
    config: MobileAuthConfig,
}

impl MobileAuthService {
    pub fn new(store: Arc<dyn MobileAuthStore>) -> Self {
        Self::with_config(store, MobileAuthConfig::default())
    }

    pub fn with_config(store: Arc<dyn MobileAuthStore>, config: MobileAuthConfig) -> Self {
        Self { store, config }
    }

    pub async fn login(&self, input: MobileLoginInput) -> Result<MobileSession, MobileAuthError> {
        let email = normalize_mobile_email(&input.email);
        let device_name = input.device_name.trim().to_owned();
        let app_version = input.app_version.trim().to_owned();
        if !valid_text(&email, 254)
            || input.password.is_empty()
            || input.password.len() > 1024
            || !valid_text(&device_name, 128)
            || !valid_text(&app_version, 64)
        {
            return Err(MobileAuthError::InvalidInput);
        }
        let user = self
            .store
            .user_for_login(&email)
            .await
            .map_err(MobileAuthError::Store)?
            .ok_or(MobileAuthError::Unauthorized)?;
        let password = input.password;
        let password_hash = user.password_hash.clone();
        let valid = tokio::task::spawn_blocking(move || bcrypt::verify(password, &password_hash))
            .await
            .map_err(|_| MobileAuthError::Internal)?
            .map_err(|_| MobileAuthError::Internal)?;
        if !valid {
            return Err(MobileAuthError::Unauthorized);
        }
        if user.status != "active" {
            return Err(MobileAuthError::DisabledAccount(user.actor_user.id.clone()));
        }
        let now = now_utc_millis();
        let mobile_device_id = random_token("mob_")?;
        let device = MobileDevice {
            id: MobileDeviceId::new(mobile_device_id).map_err(|_| MobileAuthError::Internal)?,
            user_id: user.actor_user.id.clone(),
            device_name,
            platform: input.platform,
            app_version,
            status: "active".to_owned(),
            created_at: now,
            updated_at: now,
            last_seen_at: Some(now),
            revoked_at: None,
        };
        let (access_token, refresh_token, credential) = self.new_credential(now)?;
        let actor = self
            .store
            .register_device(&device, &credential)
            .await
            .map_err(MobileAuthError::Store)?
            .ok_or(MobileAuthError::Forbidden)?;
        Ok(MobileSession {
            actor,
            access_token,
            access_expires_at: credential.access_expires_at,
            refresh_token,
            refresh_expires_at: credential.refresh_expires_at,
        })
    }

    pub async fn refresh(&self, presented: &str) -> Result<MobileSession, MobileAuthError> {
        if presented.is_empty() || presented.len() > 512 {
            return Err(MobileAuthError::InvalidInput);
        }
        let now = now_utc_millis();
        let (access_token, mut refresh_token, credential) = self.new_credential(now)?;
        let rotation = self
            .store
            .rotate_refresh(
                &mobile_token_hash(presented),
                &credential,
                self.config.refresh_reuse_grace,
                now,
            )
            .await
            .map_err(MobileAuthError::Store)?
            .ok_or(MobileAuthError::Unauthorized)?;
        if !rotation.rotated {
            refresh_token = presented.to_owned();
        }
        Ok(MobileSession {
            actor: rotation.actor,
            access_token,
            access_expires_at: rotation.access_expires_at,
            refresh_token,
            refresh_expires_at: rotation.refresh_expires_at,
        })
    }

    pub async fn authenticate(&self, token: &str) -> Result<MobileActor, MobileAuthError> {
        if token.is_empty() {
            return Err(MobileAuthError::Unauthorized);
        }
        self.store
            .authenticate_access(&mobile_token_hash(token), now_utc_millis())
            .await
            .map_err(MobileAuthError::Store)?
            .ok_or(MobileAuthError::Unauthorized)
    }

    pub async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileAuthError> {
        self.store
            .list_devices()
            .await
            .map_err(MobileAuthError::Store)
    }

    pub async fn list_devices_for_user(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<MobileDevice>, MobileAuthError> {
        self.store
            .list_devices_for_user(user_id)
            .await
            .map_err(MobileAuthError::Store)
    }

    pub async fn logout(&self, actor: &MobileActor) -> Result<(), MobileAuthError> {
        let revoked = self
            .store
            .revoke_device(&actor.device.id, now_utc_millis())
            .await
            .map_err(MobileAuthError::Store)?;
        if !revoked {
            return Err(MobileAuthError::Unauthorized);
        }
        Ok(())
    }

    fn new_credential(
        &self,
        now: OffsetDateTime,
    ) -> Result<(String, String, MobileCredential), MobileAuthError> {
        let access_token = random_token("mat_")?;
        let refresh_token = random_token("mrt_")?;
        Ok((
            access_token.clone(),
            refresh_token.clone(),
            MobileCredential {
                access_token_hash: mobile_token_hash(&access_token),
                refresh_token_hash: mobile_token_hash(&refresh_token),
                access_expires_at: now + self.config.access_ttl,
                refresh_expires_at: now + self.config.refresh_ttl,
            },
        ))
    }
}

pub fn normalize_mobile_email(email: &str) -> String {
    email.trim().to_lowercase()
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains(['\0', '\r', '\n'])
}

fn mobile_token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn random_token(prefix: &str) -> Result<String, MobileAuthError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| MobileAuthError::Internal)?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[derive(Debug, Error)]
pub enum MobileAuthError {
    #[error("invalid mobile authentication input")]
    InvalidInput,
    #[error("invalid or expired mobile credentials")]
    Unauthorized,
    #[error("mobile account is disabled")]
    Forbidden,
    #[error("mobile account is disabled")]
    DisabledAccount(UserId),
    #[error("mobile credential storage failed")]
    Store(#[source] MobileStoreError),
    #[error("mobile authentication internal error")]
    Internal,
}

#[derive(Debug, Error)]
pub enum MobileStoreError {
    #[error("mobile credential storage operation failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid persisted mobile credential data: {0}")]
    InvalidData(String),
}

impl MobileStoreError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }

    pub fn invalid_data(message: impl Into<String>) -> Self {
        Self::InvalidData(message.into())
    }
}

#[cfg(test)]
mod tests {
    use super::valid_text;

    #[test]
    fn mobile_text_rejects_control_line_breaks() {
        assert!(valid_text("Phone", 128));
        for value in ["", "bad\0name", "bad\rname", "bad\nname"] {
            assert!(!valid_text(value, 128));
        }
        assert!(!valid_text(&"x".repeat(129), 128));
    }
}
