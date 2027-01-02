use std::{collections::HashSet, error::Error};

use async_trait::async_trait;
use dsh_connect_app::{
    AdminDevice, CommandActor, DesktopGrantError, DesktopGrantStore, DeviceStoreError,
    EventAuthorizer, MobileVisibilityRevoker, PromptAccessError, PromptAuthorizer,
    PromptRevocationGate, RevocationRegistry, SpeechAuthorizer, Workspace,
};
use dsh_connect_domain::{DeviceId, Scope, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

/// Effective owner/policy access intersected with current desktop grants and visibility.
#[derive(Debug, Clone)]
pub struct PgPromptAuthorizer {
    database: PgDatabase,
}

#[async_trait]
impl SpeechAuthorizer for PgPromptAuthorizer {
    async fn allow_speech(
        &self,
        actor: &dsh_connect_app::MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope_with_mobile(
            &CommandActor::Mobile(actor.user.id.clone()),
            device_id,
            workspace_id,
            "speech",
            Some(actor.device.id.as_str()),
        )
        .await
    }
}

impl PgPromptAuthorizer {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl PromptAuthorizer for PgPromptAuthorizer {
    async fn allow_prompt(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope(actor, device_id, workspace_id, "prompt")
            .await
    }
}

#[async_trait]
impl EventAuthorizer for PgPromptAuthorizer {
    async fn allow_read(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope(actor, device_id, workspace_id, "read")
            .await
    }

    async fn effective_scopes(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Vec<Scope>, PromptAccessError> {
        self.scopes_for(actor, device_id, workspace_id).await
    }

    /// Resolves every requested workspace of one desktop with a fixed number of
    /// queries instead of one round trip per workspace. Semantics match
    /// `effective_scopes` for each workspace exactly.
    async fn effective_scopes_for(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_ids: &[WorkspaceId],
    ) -> Result<Vec<(WorkspaceId, Vec<Scope>)>, PromptAccessError> {
        if workspace_ids.is_empty() {
            return Ok(Vec::new());
        }
        let record = sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "SELECT status, owner_user_id, scopes::text, workspaces::text
             FROM devices WHERE id = $1",
        )
        .bind(device_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        let Some((status, owner, device_scopes_json, workspaces_json)) = record else {
            return Ok(workspace_ids
                .iter()
                .cloned()
                .map(|id| (id, Vec::new()))
                .collect());
        };
        if status == "revoked" || status == "waiting_desktop_authorization" {
            return Ok(workspace_ids
                .iter()
                .cloned()
                .map(|id| (id, Vec::new()))
                .collect());
        }
        let device_scopes: Vec<Scope> = serde_json::from_str::<Vec<String>>(&device_scopes_json)
            .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?
            .into_iter()
            .map(|scope| {
                scope
                    .parse::<Scope>()
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))
            })
            .collect::<Result<_, _>>()?;
        let granted: Vec<WorkspaceGrant> = serde_json::from_str(&workspaces_json)
            .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
        let granted_ids: HashSet<&str> = granted
            .iter()
            .map(|workspace| workspace.id.as_str())
            .collect();

        // Resolve the actor once; every workspace below reuses these results.
        let CommandActor::Mobile(user_id) = actor else {
            return Ok(workspace_ids
                .iter()
                .cloned()
                .map(|id| {
                    let scopes = if granted_ids.contains(id.as_str()) {
                        order_scopes(device_scopes.clone())
                    } else {
                        Vec::new()
                    };
                    (id, scopes)
                })
                .collect());
        };
        let user_status = sqlx::query_scalar::<_, String>("SELECT status FROM users WHERE id = $1")
            .bind(user_id.as_str())
            .fetch_optional(self.database.pool())
            .await
            .map_err(PromptAccessError::storage)?;
        if user_status.as_deref() != Some("active") {
            return Ok(workspace_ids
                .iter()
                .cloned()
                .map(|id| (id, Vec::new()))
                .collect());
        }
        let visibility = sqlx::query_as::<_, (String, bool)>(
            "SELECT workspace_id, visible FROM mobile_workspace_preferences
             WHERE user_id = $1 AND device_id = $2 AND workspace_id = ANY($3)",
        )
        .bind(user_id.as_str())
        .bind(device_id.as_str())
        .bind(
            workspace_ids
                .iter()
                .map(|id| id.as_str().to_owned())
                .collect::<Vec<String>>(),
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        let hidden: HashSet<String> = visibility
            .into_iter()
            .filter(|(_, visible)| !visible)
            .map(|(workspace_id, _)| workspace_id)
            .collect();
        let is_owner = owner.as_deref() == Some(user_id.as_str());
        // Non-owners intersect with enabled access policies, parsed once.
        let policies: Option<Vec<(Vec<String>, Vec<PolicyRule>)>> = if is_owner {
            None
        } else {
            let rows = sqlx::query_as::<_, (String, String)>(
                "SELECT member_ids::text, rules::text FROM access_policies WHERE enabled = true",
            )
            .fetch_all(self.database.pool())
            .await
            .map_err(PromptAccessError::storage)?;
            let mut parsed = Vec::with_capacity(rows.len());
            for (members, rules) in rows {
                let members: Vec<String> = serde_json::from_str(&members)
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
                let rules: Vec<PolicyRule> = serde_json::from_str(&rules)
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
                parsed.push((members, rules));
            }
            Some(parsed)
        };

        let mut resolved = Vec::with_capacity(workspace_ids.len());
        for workspace_id in workspace_ids {
            let id = workspace_id.as_str();
            if !granted_ids.contains(id) || hidden.contains(id) {
                resolved.push((workspace_id.clone(), Vec::new()));
                continue;
            }
            if is_owner {
                resolved.push((workspace_id.clone(), order_scopes(device_scopes.clone())));
                continue;
            }
            let policies = policies
                .as_ref()
                .expect("non-owner always has parsed policies");
            let mut effective = Vec::new();
            for scope in [
                Scope::Read,
                Scope::Prompt,
                Scope::Approve,
                Scope::Cancel,
                Scope::Speech,
            ] {
                if !device_scopes.contains(&scope) {
                    continue;
                }
                let allowed = policies.iter().any(|(members, rules)| {
                    members.iter().any(|member| member == user_id.as_str())
                        && rules.iter().any(|rule| {
                            rule.device_id == device_id.as_str()
                                && rule.workspace_ids.iter().any(|candidate| candidate == id)
                                && rule
                                    .scopes
                                    .iter()
                                    .any(|candidate| candidate == scope.as_str())
                        })
                });
                if allowed {
                    effective.push(scope);
                }
            }
            resolved.push((workspace_id.clone(), effective));
        }
        Ok(resolved)
    }

    async fn allow_approve(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope(actor, device_id, workspace_id, "approve")
            .await
    }
}

#[async_trait]
impl dsh_connect_app::CancelAuthorizer for PgPromptAuthorizer {
    async fn allow_cancel(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope(actor, device_id, workspace_id, "cancel")
            .await
    }
}

impl PgPromptAuthorizer {
    async fn scopes_for(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Vec<Scope>, PromptAccessError> {
        let record = sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "SELECT status, owner_user_id, scopes::text, workspaces::text
             FROM devices WHERE id = $1",
        )
        .bind(device_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        let Some((status, owner, scopes, workspaces)) = record else {
            return Ok(Vec::new());
        };
        if status == "revoked" || status == "waiting_desktop_authorization" {
            return Ok(Vec::new());
        }
        let device_scopes: Vec<Scope> = serde_json::from_str::<Vec<String>>(&scopes)
            .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?
            .into_iter()
            .map(|scope| {
                scope
                    .parse::<Scope>()
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))
            })
            .collect::<Result<_, _>>()?;
        let workspaces: Vec<WorkspaceGrant> = serde_json::from_str(&workspaces)
            .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
        if !workspaces
            .iter()
            .any(|workspace| workspace.id == workspace_id.as_str())
        {
            return Ok(Vec::new());
        }
        let CommandActor::Mobile(user_id) = actor else {
            return Ok(order_scopes(device_scopes));
        };
        let user_status = sqlx::query_scalar::<_, String>("SELECT status FROM users WHERE id = $1")
            .bind(user_id.as_str())
            .fetch_optional(self.database.pool())
            .await
            .map_err(PromptAccessError::storage)?;
        if user_status.as_deref() != Some("active") {
            return Ok(Vec::new());
        }
        let visibility = sqlx::query_scalar::<_, bool>(
            "SELECT visible FROM mobile_workspace_preferences
             WHERE user_id = $1 AND device_id = $2 AND workspace_id = $3",
        )
        .bind(user_id.as_str())
        .bind(device_id.as_str())
        .bind(workspace_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        if visibility == Some(false) {
            return Ok(Vec::new());
        }
        if owner.as_deref() == Some(user_id.as_str()) {
            return Ok(order_scopes(device_scopes));
        }
        let policies = sqlx::query_as::<_, (String, String)>(
            "SELECT member_ids::text, rules::text FROM access_policies WHERE enabled = true",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        let mut effective = Vec::new();
        for scope in [
            Scope::Read,
            Scope::Prompt,
            Scope::Approve,
            Scope::Cancel,
            Scope::Speech,
        ] {
            if !device_scopes.contains(&scope) {
                continue;
            }
            let mut allowed = false;
            for (members, rules) in &policies {
                let members: Vec<String> = serde_json::from_str(members)
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
                if !members.iter().any(|member| member == user_id.as_str()) {
                    continue;
                }
                let rules: Vec<PolicyRule> = serde_json::from_str(rules)
                    .map_err(|error| PromptAccessError::invalid_data(error.to_string()))?;
                if rules.iter().any(|rule| {
                    rule.device_id == device_id.as_str()
                        && rule
                            .workspace_ids
                            .iter()
                            .any(|id| id == workspace_id.as_str())
                        && rule
                            .scopes
                            .iter()
                            .any(|candidate| candidate == scope.as_str())
                }) {
                    allowed = true;
                    break;
                }
            }
            if allowed {
                effective.push(scope);
            }
        }
        Ok(effective)
    }

    async fn allow_scope(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        scope: &str,
    ) -> Result<bool, PromptAccessError> {
        self.allow_scope_with_mobile(actor, device_id, workspace_id, scope, None)
            .await
    }

    async fn allow_scope_with_mobile(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        scope: &str,
        mobile_device_id: Option<&str>,
    ) -> Result<bool, PromptAccessError> {
        let record = sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "SELECT status, owner_user_id, scopes::text, workspaces::text
             FROM devices WHERE id = $1",
        )
        .bind(device_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        let Some((status, owner, scopes, workspaces)) = record else {
            return Ok(false);
        };
        if status == "revoked" || status == "waiting_desktop_authorization" {
            return Ok(false);
        }
        let scopes: Vec<String> = serde_json::from_str(&scopes).map_err(|error| {
            PromptAccessError::invalid_data(format!("invalid device scopes: {error}"))
        })?;
        let workspaces: Vec<WorkspaceGrant> =
            serde_json::from_str(&workspaces).map_err(|error| {
                PromptAccessError::invalid_data(format!("invalid device workspaces: {error}"))
            })?;
        if !scopes.iter().any(|candidate| candidate == scope)
            || !workspaces
                .iter()
                .any(|workspace| workspace.id == workspace_id.as_str())
        {
            return Ok(false);
        }
        let CommandActor::Mobile(user_id) = actor else {
            return Ok(true);
        };
        let user_active = if let Some(mobile_device_id) = mobile_device_id {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(
                     SELECT 1 FROM users u
                     JOIN mobile_devices md ON md.user_id = u.id
                     WHERE u.id = $1 AND u.status = 'active'
                       AND md.id = $2 AND md.status = 'active'
                 )",
            )
            .bind(user_id.as_str())
            .bind(mobile_device_id)
            .fetch_one(self.database.pool())
            .await
            .map_err(PromptAccessError::storage)?
        } else {
            sqlx::query_scalar::<_, String>("SELECT status FROM users WHERE id = $1")
                .bind(user_id.as_str())
                .fetch_optional(self.database.pool())
                .await
                .map_err(PromptAccessError::storage)?
                .as_deref()
                == Some("active")
        };
        if !user_active {
            return Ok(false);
        }
        let visibility = sqlx::query_scalar::<_, bool>(
            "SELECT visible FROM mobile_workspace_preferences
             WHERE user_id = $1 AND device_id = $2 AND workspace_id = $3",
        )
        .bind(user_id.as_str())
        .bind(device_id.as_str())
        .bind(workspace_id.as_str())
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        if visibility == Some(false) {
            return Ok(false);
        }
        if owner.as_deref() == Some(user_id.as_str()) {
            return Ok(true);
        }
        self.shared_policy_allows(user_id.as_str(), device_id, workspace_id, scope)
            .await
    }
}

impl PgPromptAuthorizer {
    async fn shared_policy_allows(
        &self,
        user_id: &str,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        required_scope: &str,
    ) -> Result<bool, PromptAccessError> {
        let policies = sqlx::query_as::<_, (String, String)>(
            "SELECT member_ids::text, rules::text FROM access_policies WHERE enabled = true",
        )
        .fetch_all(self.database.pool())
        .await
        .map_err(PromptAccessError::storage)?;
        for (members, rules) in policies {
            let members: Vec<String> = serde_json::from_str(&members).map_err(|error| {
                PromptAccessError::invalid_data(format!("invalid policy members: {error}"))
            })?;
            if !members.iter().any(|member| member == user_id) {
                continue;
            }
            let rules: Vec<PolicyRule> = serde_json::from_str(&rules).map_err(|error| {
                PromptAccessError::invalid_data(format!("invalid policy rules: {error}"))
            })?;
            if rules.iter().any(|rule| {
                rule.device_id == device_id.as_str()
                    && rule
                        .workspace_ids
                        .iter()
                        .any(|id| id == workspace_id.as_str())
                    && rule.scopes.iter().any(|scope| scope == required_scope)
            }) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

#[derive(Deserialize)]
struct WorkspaceGrant {
    id: String,
}

fn order_scopes(scopes: Vec<Scope>) -> Vec<Scope> {
    [
        Scope::Read,
        Scope::Prompt,
        Scope::Approve,
        Scope::Cancel,
        Scope::Speech,
    ]
    .into_iter()
    .filter(|scope| scopes.contains(scope))
    .collect()
}

#[derive(Deserialize)]
struct PolicyRule {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "workspaceIds")]
    workspace_ids: Vec<String>,
    scopes: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PgPromptRevoker {
    database: PgDatabase,
    gate: PromptRevocationGate,
    events: RevocationRegistry,
}

impl PgPromptRevoker {
    pub fn new(
        database: PgDatabase,
        gate: PromptRevocationGate,
        events: RevocationRegistry,
    ) -> Self {
        Self {
            database,
            gate,
            events,
        }
    }

    pub async fn set_workspace_visibility(
        &self,
        user_id: &str,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        visible: bool,
    ) -> Result<(), PromptRevocationError> {
        self.set_workspace_visibility_at(
            user_id,
            device_id,
            workspace_id,
            visible,
            OffsetDateTime::now_utc(),
        )
        .await
    }

    async fn set_workspace_visibility_at(
        &self,
        user_id: &str,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        visible: bool,
        now: OffsetDateTime,
    ) -> Result<(), PromptRevocationError> {
        let _guard = self.gate.lock_revocation().await;
        sqlx::query(
            "INSERT INTO mobile_workspace_preferences
             (user_id, device_id, workspace_id, visible, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (user_id, device_id, workspace_id)
             DO UPDATE SET visible = $4, updated_at = $5",
        )
        .bind(user_id)
        .bind(device_id.as_str())
        .bind(workspace_id.as_str())
        .bind(visible)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(PromptRevocationError::storage)?;
        if !visible && let Ok(user_id) = dsh_connect_domain::UserId::new(user_id) {
            self.events.close_user(&user_id);
        }
        Ok(())
    }

    pub async fn disable_policy(
        &self,
        policy_id: &str,
        expected_revision: i64,
    ) -> Result<bool, PromptRevocationError> {
        let _guard = self.gate.lock_revocation().await;
        let members = sqlx::query_scalar::<_, Option<String>>(
            "SELECT member_ids::text FROM access_policies WHERE id = $1",
        )
        .bind(policy_id)
        .fetch_optional(self.database.pool())
        .await
        .map_err(PromptRevocationError::storage)?;
        let members = match members {
            Some(Some(members)) => {
                let members: Vec<String> = serde_json::from_str(&members).map_err(|error| {
                    PromptRevocationError::invalid_data(format!("invalid policy members: {error}"))
                })?;
                Some(members)
            }
            _ => None,
        };
        let result = sqlx::query(
            "UPDATE access_policies
             SET enabled = false, revision = revision + 1, updated_at = $3
             WHERE id = $1 AND revision = $2",
        )
        .bind(policy_id)
        .bind(expected_revision)
        .bind(OffsetDateTime::now_utc())
        .execute(self.database.pool())
        .await
        .map_err(PromptRevocationError::storage)?;
        let updated = result.rows_affected() == 1;
        if updated && let Some(members) = members {
            for member in members {
                if let Ok(user_id) = dsh_connect_domain::UserId::new(member) {
                    self.events.close_user(&user_id);
                }
            }
        }
        Ok(updated)
    }

    pub async fn remove_prompt_scope(
        &self,
        device_id: &DeviceId,
    ) -> Result<bool, PromptRevocationError> {
        let _guard = self.gate.lock_revocation().await;
        let scopes =
            sqlx::query_scalar::<_, String>("SELECT scopes::text FROM devices WHERE id = $1")
                .bind(device_id.as_str())
                .fetch_optional(self.database.pool())
                .await
                .map_err(PromptRevocationError::storage)?;
        let Some(scopes) = scopes else {
            return Ok(false);
        };
        let mut scopes: Vec<String> = serde_json::from_str(&scopes).map_err(|error| {
            PromptRevocationError::invalid_data(format!("invalid device scopes: {error}"))
        })?;
        scopes.retain(|scope| scope != "prompt");
        let scopes = serde_json::to_string(&scopes).map_err(|error| {
            PromptRevocationError::invalid_data(format!("could not encode device scopes: {error}"))
        })?;
        sqlx::query("UPDATE devices SET scopes = $2::jsonb, updated_at = $3 WHERE id = $1")
            .bind(device_id.as_str())
            .bind(scopes)
            .bind(OffsetDateTime::now_utc())
            .execute(self.database.pool())
            .await
            .map_err(PromptRevocationError::storage)?;
        self.events.close_desktop(device_id);
        Ok(true)
    }
}

#[async_trait]
impl DesktopGrantStore for PgPromptRevoker {
    async fn update_grants(
        &self,
        device_id: &DeviceId,
        workspaces: &[Workspace],
        scopes: &[Scope],
        now: OffsetDateTime,
    ) -> Result<AdminDevice, DesktopGrantError> {
        let _guard = self.gate.lock_revocation().await;
        let mut tx = self
            .database
            .pool()
            .begin()
            .await
            .map_err(DesktopGrantError::storage)?;
        let status =
            sqlx::query_scalar::<_, String>("SELECT status FROM devices WHERE id = $1 FOR UPDATE")
                .bind(device_id.as_str())
                .fetch_optional(&mut *tx)
                .await
                .map_err(DesktopGrantError::storage)?;
        let Some(status) = status else {
            return Err(DesktopGrantError::NotFound);
        };
        if status == "revoked" || status == "waiting_desktop_authorization" {
            return Err(DesktopGrantError::Forbidden);
        }
        let workspaces: Vec<StoredWorkspace> =
            workspaces.iter().map(StoredWorkspace::from).collect();
        let scopes: Vec<&str> = scopes.iter().map(|scope| scope.as_str()).collect();
        let row = sqlx::query(
            "UPDATE devices SET workspaces = $2::jsonb, scopes = $3::jsonb, updated_at = $4
             WHERE id = $1
             RETURNING id, device_name, fingerprint, connector_version, owner_user_id, status,
                       workspaces::text, scopes::text, device_token_hash, created_at, updated_at,
                       last_seen_at",
        )
        .bind(device_id.as_str())
        .bind(serde_json::to_string(&workspaces).map_err(DesktopGrantError::storage)?)
        .bind(serde_json::to_string(&scopes).map_err(DesktopGrantError::storage)?)
        .bind(now)
        .fetch_one(&mut *tx)
        .await
        .map_err(DesktopGrantError::storage)?;
        let device = crate::devices::admin_device(row).map_err(DesktopGrantError::storage)?;
        tx.commit().await.map_err(DesktopGrantError::storage)?;
        self.events.close_desktop(device_id);
        Ok(device)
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

#[async_trait]
impl MobileVisibilityRevoker for PgPromptRevoker {
    async fn set_workspace_visibility(
        &self,
        user_id: &UserId,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        visible: bool,
        now: OffsetDateTime,
    ) -> Result<(), DeviceStoreError> {
        self.set_workspace_visibility_at(user_id.as_str(), device_id, workspace_id, visible, now)
            .await
            .map_err(DeviceStoreError::storage)?;
        if visible {
            self.events.close_user(user_id);
        }
        Ok(())
    }
}

#[derive(Debug, Error)]
pub enum PromptRevocationError {
    #[error("prompt revocation storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid prompt revocation data: {0}")]
    InvalidData(String),
}

impl PromptRevocationError {
    fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }

    fn invalid_data(message: impl Into<String>) -> Self {
        Self::InvalidData(message.into())
    }
}
