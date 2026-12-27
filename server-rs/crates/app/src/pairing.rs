use std::{collections::HashSet, error::Error, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use data_encoding::BASE32_NOPAD;
use dsh_connect_domain::{DeviceId, Scope, UserId, WorkspaceId};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::OffsetDateTime;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    pub id: WorkspaceId,
    pub name: String,
    pub path: String,
    pub mobile_visible: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct NewPairingDevice {
    pub device_id: DeviceId,
    pub device_name: String,
    pub connector_version: String,
    pub fingerprint: String,
    pub pairing_token_hash: String,
    pub pairing_expires_at: OffsetDateTime,
    pub created_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct PairingCode {
    pub pairing_id: i64,
    pub code: String,
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct PairingCodeView {
    pub pairing_id: i64,
    pub state: String,
    pub created_at: OffsetDateTime,
    pub expires_at: OffsetDateTime,
    pub used_at: Option<OffsetDateTime>,
    pub device_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PairingChallenge {
    pub device_id: DeviceId,
    pub fingerprint: String,
    pub owner_account: Option<String>,
    pub pairing_token: String,
    pub expires_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct PairingComplete {
    pub device_id: DeviceId,
    pub device_token: String,
    pub fingerprint: String,
}

#[async_trait]
pub trait PairingStore: Send + Sync {
    async fn create_code(
        &self,
        code_hash: &str,
        created_by_user_id: Option<&str>,
        owner_user_id: Option<&str>,
        created_at: OffsetDateTime,
        expires_at: OffsetDateTime,
    ) -> Result<i64, PairingError>;
    async fn list_codes(
        &self,
        created_by_user_id: Option<&str>,
        limit: i64,
        now: OffsetDateTime,
    ) -> Result<Vec<PairingCodeView>, PairingError>;
    async fn begin(
        &self,
        code_hash: &str,
        device: &NewPairingDevice,
    ) -> Result<Option<String>, PairingError>;
    async fn authorize(
        &self,
        device_id: &DeviceId,
        pairing_token_hash: &str,
        device_token_hash: &str,
        workspaces: &[Workspace],
        scopes: &[Scope],
        now: OffsetDateTime,
    ) -> Result<String, PairingError>;
}

#[derive(Clone)]
pub struct PairingService {
    store: Arc<dyn PairingStore>,
}

impl PairingService {
    pub fn new(store: Arc<dyn PairingStore>) -> Self {
        Self { store }
    }

    pub async fn create_code(&self) -> Result<PairingCode, PairingError> {
        self.create_code_inner(None).await
    }

    pub async fn create_code_for_user(
        &self,
        user_id: &UserId,
    ) -> Result<PairingCode, PairingError> {
        self.create_code_inner(Some(user_id)).await
    }

    async fn create_code_inner(
        &self,
        user_id: Option<&UserId>,
    ) -> Result<PairingCode, PairingError> {
        let mut bytes = [0_u8; 15];
        getrandom::fill(&mut bytes).map_err(|_| PairingError::Internal)?;
        let encoded = BASE32_NOPAD.encode(&bytes);
        let mut code = String::new();
        for (index, character) in encoded.chars().enumerate() {
            if index > 0 && index % 4 == 0 {
                code.push('-');
            }
            code.push(character);
        }
        let now = now_utc_millis();
        let pairing_id = self
            .store
            .create_code(
                &hash_token(&code),
                user_id.map(UserId::as_str),
                user_id.map(UserId::as_str),
                now,
                now + Duration::from_secs(600),
            )
            .await?;
        Ok(PairingCode {
            pairing_id,
            code,
            expires_at: now + Duration::from_secs(600),
        })
    }

    pub async fn list_codes(&self) -> Result<Vec<PairingCodeView>, PairingError> {
        self.store.list_codes(None, 20, now_utc_millis()).await
    }

    pub async fn list_codes_for_creator(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<PairingCodeView>, PairingError> {
        self.store
            .list_codes(Some(user_id.as_str()), 20, now_utc_millis())
            .await
    }

    pub async fn start(
        &self,
        pairing_code: &str,
        device_name: &str,
        connector_version: &str,
    ) -> Result<PairingChallenge, PairingError> {
        if !valid_text(pairing_code, 128)
            || !valid_text(device_name, 256)
            || !valid_text(connector_version, 128)
        {
            return Err(PairingError::InvalidRequest);
        }
        let now = now_utc_millis();
        let device_id = DeviceId::new(random_token("dev_")?).map_err(|_| PairingError::Internal)?;
        let pairing_token = random_token("dpt_")?;
        let fingerprint = fingerprint(&device_id, &pairing_token);
        let expires_at = now + Duration::from_secs(300);
        let device = NewPairingDevice {
            device_id: device_id.clone(),
            device_name: device_name.to_owned(),
            connector_version: connector_version.to_owned(),
            fingerprint: fingerprint.clone(),
            pairing_token_hash: hash_token(&pairing_token),
            pairing_expires_at: expires_at,
            created_at: now,
        };
        let owner_account = self.store.begin(&hash_token(pairing_code), &device).await?;
        Ok(PairingChallenge {
            device_id,
            fingerprint,
            owner_account,
            pairing_token,
            expires_at,
        })
    }

    pub async fn authorize(
        &self,
        device_id: &DeviceId,
        pairing_token: &str,
        workspaces: Vec<Workspace>,
        scopes: Vec<Scope>,
    ) -> Result<PairingComplete, PairingError> {
        validate_grants(&workspaces, &scopes)?;
        let device_token = random_token("dct_")?;
        let fingerprint = self
            .store
            .authorize(
                device_id,
                &hash_token(pairing_token),
                &hash_token(&device_token),
                &workspaces,
                &scopes,
                now_utc_millis(),
            )
            .await?;
        Ok(PairingComplete {
            device_id: device_id.clone(),
            device_token,
            fingerprint,
        })
    }
}

pub(crate) fn validate_grants(
    workspaces: &[Workspace],
    scopes: &[Scope],
) -> Result<(), PairingError> {
    if workspaces.is_empty() || scopes.is_empty() {
        return Err(PairingError::InvalidGrants);
    }
    let mut workspace_ids = HashSet::new();
    for workspace in workspaces {
        if !valid_text(&workspace.name, 256)
            || !valid_text(&workspace.path, 4096)
            || !workspace_ids.insert(workspace.id.as_str())
        {
            return Err(PairingError::InvalidGrants);
        }
    }
    let mut scope_ids = HashSet::new();
    for scope in scopes {
        if !scope_ids.insert(scope.as_str()) {
            return Err(PairingError::InvalidGrants);
        }
    }
    Ok(())
}

fn fingerprint(device_id: &DeviceId, pairing_token: &str) -> String {
    let digest = Sha256::digest(format!("{}.{}", device_id.as_str(), pairing_token).as_bytes());
    format!("SHA256:{}", hex::encode_upper(&digest[..16]))
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn random_token(prefix: &str) -> Result<String, PairingError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| PairingError::Internal)?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains(['\0', '\r', '\n'])
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}

#[derive(Debug, Error)]
pub enum PairingError {
    #[error("invalid pair.start fields")]
    InvalidRequest,
    #[error("workspaces and scopes must be unique, valid, and non-empty")]
    InvalidGrants,
    #[error("pairing code is invalid")]
    CodeInvalid,
    #[error("pairing code has already been used")]
    CodeUsed,
    #[error("pairing code has expired")]
    CodeExpired,
    #[error("pairing token does not match this connection")]
    ChallengeInvalid,
    #[error("pairing challenge has expired")]
    ChallengeExpired,
    #[error("pairing has already been completed")]
    AlreadyCompleted,
    #[error("pairing code owner is unavailable")]
    OwnerUnavailable,
    #[error("account is disabled")]
    AccountDisabled,
    #[error("pairing storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("pairing internal error")]
    Internal,
}

impl PairingError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}
