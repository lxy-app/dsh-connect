use std::{collections::HashSet, error::Error, sync::Arc};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use dsh_connect_domain::UserId;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use time::OffsetDateTime;

use crate::{AdminService, DeviceStore, PromptRevocationGate, RevocationRegistry};

const CANONICAL_SCOPES: [&str; 5] = ["read", "prompt", "approve", "cancel", "speech"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessPolicyRule {
    pub device_id: String,
    pub workspace_ids: Vec<String>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessPolicy {
    pub policy_id: String,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub member_ids: Vec<String>,
    pub rules: Vec<AccessPolicyRule>,
    pub revision: i64,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct CreateAccessPolicy {
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub member_ids: Vec<String>,
    pub rules: Vec<AccessPolicyRule>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateAccessPolicy {
    pub name: Option<String>,
    pub description: Option<String>,
    pub enabled: Option<bool>,
    pub member_ids: Option<Vec<String>>,
    pub rules: Option<Vec<AccessPolicyRule>>,
}

#[derive(Debug, Clone)]
pub struct AccessPolicyChange {
    pub before: AccessPolicy,
    pub after: AccessPolicy,
}

#[async_trait]
pub trait AccessPolicyStore: Send + Sync {
    async fn list(&self) -> Result<Vec<AccessPolicy>, AccessPolicyError>;
    async fn create(&self, policy: AccessPolicy) -> Result<AccessPolicy, AccessPolicyError>;
    async fn update(
        &self,
        policy_id: &str,
        expected_revision: i64,
        update: UpdateAccessPolicy,
    ) -> Result<AccessPolicyChange, AccessPolicyError>;
    async fn delete(
        &self,
        policy_id: &str,
        expected_revision: i64,
    ) -> Result<AccessPolicy, AccessPolicyError>;
}

#[derive(Clone)]
pub struct AccessPolicyService {
    store: Arc<dyn AccessPolicyStore>,
    admin: AdminService,
    devices: Arc<dyn DeviceStore>,
    revocation_gate: PromptRevocationGate,
    events: RevocationRegistry,
}

impl AccessPolicyService {
    pub fn new(
        store: Arc<dyn AccessPolicyStore>,
        admin: AdminService,
        devices: Arc<dyn DeviceStore>,
        revocation_gate: PromptRevocationGate,
        events: RevocationRegistry,
    ) -> Self {
        Self {
            store,
            admin,
            devices,
            revocation_gate,
            events,
        }
    }

    pub async fn list(&self) -> Result<Vec<AccessPolicy>, AccessPolicyError> {
        self.store.list().await
    }

    pub async fn create(
        &self,
        input: CreateAccessPolicy,
    ) -> Result<AccessPolicy, AccessPolicyError> {
        if !valid_name(&input.name) || !valid_description(&input.description) {
            return Err(AccessPolicyError::InvalidRequest(
                "name is required and description must be valid text",
            ));
        }
        let member_ids = self.validate_members(input.member_ids).await?;
        let rules = self.validate_rules(input.rules).await?;
        let now = OffsetDateTime::now_utc();
        let policy = AccessPolicy {
            policy_id: random_policy_id()?,
            name: input.name,
            description: input.description,
            enabled: input.enabled,
            member_ids,
            rules,
            revision: 1,
            created_at: now,
            updated_at: now,
        };
        let _guard = self.revocation_gate.lock_revocation().await;
        self.store.create(policy).await
    }

    pub async fn update(
        &self,
        policy_id: &str,
        expected_revision: i64,
        mut update: UpdateAccessPolicy,
    ) -> Result<AccessPolicyChange, AccessPolicyError> {
        if expected_revision < 1 {
            return Err(AccessPolicyError::InvalidRequest(
                "a positive revision is required",
            ));
        }
        if let Some(name) = &update.name {
            validate_name(name)?;
        }
        if let Some(description) = &update.description {
            validate_description(description)?;
        }
        if let Some(member_ids) = update.member_ids.take() {
            update.member_ids = Some(self.validate_members(member_ids).await?);
        }
        if let Some(rules) = update.rules.take() {
            update.rules = Some(self.validate_rules(rules).await?);
        }
        let access_changed =
            update.enabled.is_some() || update.member_ids.is_some() || update.rules.is_some();
        let _guard = self.revocation_gate.lock_revocation().await;
        let change = self
            .store
            .update(policy_id, expected_revision, update)
            .await?;
        if access_changed {
            close_policy_streams(
                &self.events,
                [&change.before.member_ids, &change.after.member_ids],
            );
        }
        Ok(change)
    }

    pub async fn delete(
        &self,
        policy_id: &str,
        expected_revision: i64,
    ) -> Result<AccessPolicy, AccessPolicyError> {
        if expected_revision < 1 {
            return Err(AccessPolicyError::InvalidRequest(
                "a positive revision query parameter is required",
            ));
        }
        let _guard = self.revocation_gate.lock_revocation().await;
        let deleted = self.store.delete(policy_id, expected_revision).await?;
        close_policy_streams(&self.events, [&deleted.member_ids]);
        Ok(deleted)
    }

    async fn validate_members(
        &self,
        member_ids: Vec<String>,
    ) -> Result<Vec<String>, AccessPolicyError> {
        let users = self
            .admin
            .users()
            .await
            .map_err(AccessPolicyError::storage)?;
        let existing: HashSet<&str> = users.iter().map(|user| user.id.as_str()).collect();
        let mut seen = HashSet::new();
        let mut normalized = Vec::with_capacity(member_ids.len());
        for member_id in member_ids {
            if UserId::new(member_id.clone()).is_err() {
                return Err(AccessPolicyError::InvalidRequest("invalid member user id"));
            }
            if !existing.contains(member_id.as_str()) {
                return Err(AccessPolicyError::InvalidRequest(
                    "member user does not exist",
                ));
            }
            if seen.insert(member_id.clone()) {
                normalized.push(member_id);
            }
        }
        Ok(normalized)
    }

    async fn validate_rules(
        &self,
        rules: Vec<AccessPolicyRule>,
    ) -> Result<Vec<AccessPolicyRule>, AccessPolicyError> {
        let devices = self
            .devices
            .list()
            .await
            .map_err(AccessPolicyError::storage)?;
        let mut seen_devices = HashSet::new();
        let mut normalized = Vec::with_capacity(rules.len());
        for rule in rules {
            if rule.device_id.is_empty()
                || rule.device_id.len() > 128
                || rule.device_id.contains(['\0', '\r', '\n'])
                || rule.workspace_ids.is_empty()
                || rule.scopes.is_empty()
            {
                return Err(AccessPolicyError::InvalidRequest(
                    "each rule requires a device, workspaces and scopes",
                ));
            }
            if !seen_devices.insert(rule.device_id.clone()) {
                return Err(AccessPolicyError::InvalidRequest(
                    "each device may appear in only one rule",
                ));
            }
            let Some(device) = devices
                .iter()
                .find(|device| device.device_id.as_str() == rule.device_id)
            else {
                return Err(AccessPolicyError::InvalidRequest(
                    "rule desktop device does not exist",
                ));
            };
            let available_workspaces: HashSet<&str> = device
                .workspaces
                .iter()
                .map(|workspace| workspace.id.as_str())
                .collect();
            let available_scopes: HashSet<&str> =
                device.scopes.iter().map(String::as_str).collect();
            let mut seen_workspaces = HashSet::new();
            let mut workspace_ids = Vec::with_capacity(rule.workspace_ids.len());
            for workspace_id in rule.workspace_ids {
                if workspace_id.is_empty()
                    || workspace_id.len() > 128
                    || workspace_id.contains(['\0', '\r', '\n'])
                {
                    return Err(AccessPolicyError::InvalidRequest(
                        "invalid rule workspace id",
                    ));
                }
                if !available_workspaces.contains(workspace_id.as_str()) {
                    return Err(AccessPolicyError::InvalidRequest(
                        "rule workspace is not authorized on this desktop",
                    ));
                }
                if seen_workspaces.insert(workspace_id.clone()) {
                    workspace_ids.push(workspace_id);
                }
            }
            let mut requested_scopes = HashSet::new();
            for scope in rule.scopes {
                if !CANONICAL_SCOPES.contains(&scope.as_str()) {
                    return Err(AccessPolicyError::InvalidRequest("unsupported rule scope"));
                }
                if !available_scopes.contains(scope.as_str()) {
                    return Err(AccessPolicyError::InvalidRequest(
                        "rule scope is not authorized on this desktop",
                    ));
                }
                requested_scopes.insert(scope);
            }
            let scopes = CANONICAL_SCOPES
                .iter()
                .filter(|scope| requested_scopes.contains(**scope))
                .map(|scope| (*scope).to_owned())
                .collect();
            normalized.push(AccessPolicyRule {
                device_id: rule.device_id,
                workspace_ids,
                scopes,
            });
        }
        Ok(normalized)
    }
}

fn validate_name(name: &str) -> Result<(), AccessPolicyError> {
    if !valid_name(name) {
        return Err(AccessPolicyError::InvalidRequest(
            "name must be valid non-empty text",
        ));
    }
    Ok(())
}

fn validate_description(description: &str) -> Result<(), AccessPolicyError> {
    if !valid_description(description) {
        return Err(AccessPolicyError::InvalidRequest(
            "description must be valid text",
        ));
    }
    Ok(())
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && !name.contains(['\0', '\r', '\n'])
}

fn valid_description(description: &str) -> bool {
    description.len() <= 1024 && !description.contains(['\0', '\r', '\n'])
}

fn close_policy_streams<const N: usize>(
    events: &RevocationRegistry,
    member_lists: [&Vec<String>; N],
) {
    let members: HashSet<&str> = member_lists
        .into_iter()
        .flat_map(|members| members.iter().map(String::as_str))
        .collect();
    for member in members {
        if let Ok(user_id) = UserId::new(member) {
            events.close_user(&user_id);
        }
    }
}

fn random_policy_id() -> Result<String, AccessPolicyError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| AccessPolicyError::Internal)?;
    Ok(format!("ap_{}", URL_SAFE_NO_PAD.encode(bytes)))
}

#[derive(Debug, Error)]
pub enum AccessPolicyError {
    #[error("{0}")]
    InvalidRequest(&'static str),
    #[error("access policy not found")]
    NotFound,
    #[error("access policy revision conflict")]
    Conflict,
    #[error("access policy name is already registered")]
    NameTaken,
    #[error("could not generate access policy identity")]
    Internal,
    #[error("access policy storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl AccessPolicyError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}
