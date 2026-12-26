use std::{error::Error, sync::Arc, time::Duration};

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, SessionId, WorkspaceId};
use serde::Serialize;
use thiserror::Error;

use crate::{
    CommandActor, CommandIdentity, CommandRequest, CommandResult, CommandServiceError,
    DurableCommandService, IdempotencyKey, StoredCommandError, SubmissionFence, SubmissionPermit,
    request_hash,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptMode {
    Queue,
    Steer,
}

impl PromptMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Steer => "steer",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PromptRequest {
    pub actor: CommandActor,
    pub request_id: RequestId,
    pub device_id: DeviceId,
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub mode: PromptMode,
    pub text: String,
    pub timeout: Duration,
    pub attachments: Vec<crate::AttachmentPart>,
    pub expert: Option<GeneratedExpertRef>,
}

#[derive(Debug, Clone)]
pub struct SessionCreateRequest {
    pub actor: CommandActor,
    pub request_id: RequestId,
    pub device_id: DeviceId,
    pub workspace_id: WorkspaceId,
    pub agent_preset: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, Clone)]
struct AuthorizedRequest {
    actor: CommandActor,
    request_id: RequestId,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
    timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSelection {
    pub provider: String,
    pub model: String,
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedExpertRef {
    pub name: String,
    pub revision: String,
}

#[async_trait]
pub trait PromptAuthorizer: Send + Sync {
    async fn allow_prompt(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError>;
}

#[derive(Clone)]
pub struct PromptService {
    commands: DurableCommandService,
    authorizer: Arc<dyn PromptAuthorizer>,
    gate: Arc<tokio::sync::RwLock<()>>,
}

impl PromptService {
    pub fn new(commands: DurableCommandService, authorizer: Arc<dyn PromptAuthorizer>) -> Self {
        Self {
            commands,
            authorizer,
            gate: Arc::new(tokio::sync::RwLock::new(())),
        }
    }

    pub fn revocation_gate(&self) -> PromptRevocationGate {
        PromptRevocationGate {
            gate: self.gate.clone(),
        }
    }

    pub async fn create_session(
        &self,
        request: SessionCreateRequest,
    ) -> Result<Arc<CommandResult>, PromptError> {
        if request.timeout.is_zero() || request.timeout > Duration::from_secs(120) {
            return Ok(command_error(
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            ));
        }
        if request
            .agent_preset
            .as_deref()
            .is_some_and(|preset| !matches!(preset, "standard" | "cordis"))
        {
            return Ok(command_error(
                "invalid_request",
                "agentPreset must be standard or cordis",
                false,
            ));
        }
        let params = SessionCreateParams {
            agent_preset: request.agent_preset.clone(),
            workspace_id: request.workspace_id.as_str().to_owned(),
        };
        let request = AuthorizedRequest {
            actor: request.actor,
            request_id: request.request_id,
            device_id: request.device_id,
            workspace_id: request.workspace_id,
            timeout: request.timeout,
        };
        self.execute_authorized(
            request,
            DurableMethod::SessionCreate,
            encode_params(&params)?,
        )
        .await
    }

    pub async fn execute(&self, request: PromptRequest) -> Result<Arc<CommandResult>, PromptError> {
        if (request.text.trim().is_empty() && request.attachments.is_empty())
            || request.text.len() > 64 * 1024
            || request.text.contains('\0')
        {
            return Ok(command_error(
                "invalid_request",
                "non-empty text up to 64 KiB is required",
                false,
            ));
        }
        if request.timeout.is_zero() || request.timeout > Duration::from_secs(120) {
            return Ok(command_error(
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            ));
        }
        if request
            .expert
            .as_ref()
            .is_some_and(|expert| !valid_expert(expert) || request.mode != PromptMode::Queue)
        {
            return Ok(command_error(
                "invalid_request",
                "expert requires a valid name, revision and mode=queue",
                false,
            ));
        }
        let mut content = Vec::new();
        if !request.text.is_empty() {
            content.push(ContentPart {
                kind: "text",
                text: Some(&request.text),
                attachment_id: None,
                name: None,
                mime: None,
            });
        }
        let params = PromptParams {
            client_time_zone: "UTC",
            content,
            expert: request.expert.as_ref().map(|expert| GeneratedExpertParams {
                name: &expert.name,
                revision: &expert.revision,
            }),
            mode: request.mode.as_str(),
            session_id: request.session_id.as_str(),
            workspace_id: request
                .expert
                .as_ref()
                .map(|_| request.workspace_id.as_str()),
        };
        let mut params = params;
        params
            .content
            .extend(request.attachments.iter().map(|attachment| ContentPart {
                kind: &attachment.kind,
                text: None,
                attachment_id: Some(&attachment.attachment_id),
                name: Some(&attachment.name),
                mime: Some(&attachment.mime),
            }));
        let params = encode_params(&params)?;
        let method = if request.expert.is_some() {
            DurableMethod::SessionGeneratedExpertPrompt
        } else {
            DurableMethod::SessionPrompt
        };
        self.execute_durable(request, method, params).await
    }

    pub async fn select_model(
        &self,
        request: PromptRequest,
        selection: ModelSelection,
    ) -> Result<Arc<CommandResult>, PromptError> {
        if !valid_text(&selection.provider, 128)
            || !valid_text(&selection.model, 256)
            || selection
                .reasoning_effort
                .as_deref()
                .is_some_and(|effort| !valid_text(effort, 64))
        {
            return Ok(command_error(
                "invalid_request",
                "provider, model and reasoningEffort are invalid",
                false,
            ));
        }
        if request.timeout.is_zero() || request.timeout > Duration::from_secs(120) {
            return Ok(command_error(
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            ));
        }
        let params = SessionModelSelectParams {
            session_id: request.session_id.as_str().to_owned(),
            workspace_id: request.workspace_id.as_str().to_owned(),
            provider: selection.provider,
            model: selection.model,
            reasoning_effort: selection.reasoning_effort,
        };
        self.execute_durable(
            request,
            DurableMethod::SessionModelSelect,
            encode_params(&params)?,
        )
        .await
    }

    pub async fn update_queue(
        &self,
        request: PromptRequest,
        item_id: String,
        action: String,
    ) -> Result<Arc<CommandResult>, PromptError> {
        if request.timeout.is_zero() || request.timeout > Duration::from_secs(120) {
            return Ok(command_error(
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            ));
        }
        if RequestId::new(item_id.clone()).is_err() || (action != "remove" && action != "steer") {
            return Ok(command_error(
                "invalid_request",
                "invalid queue action or item",
                false,
            ));
        }
        let params = SessionQueueUpdateParams {
            action,
            item_id,
            session_id: request.session_id.as_str().to_owned(),
            workspace_id: request.workspace_id.as_str().to_owned(),
        };
        self.execute_durable(
            request,
            DurableMethod::SessionQueueUpdate,
            encode_params(&params)?,
        )
        .await
    }

    async fn execute_durable(
        &self,
        request: PromptRequest,
        method: DurableMethod,
        params: Vec<u8>,
    ) -> Result<Arc<CommandResult>, PromptError> {
        self.execute_authorized(
            AuthorizedRequest {
                actor: request.actor,
                request_id: request.request_id,
                device_id: request.device_id,
                workspace_id: request.workspace_id,
                timeout: request.timeout,
            },
            method,
            params,
        )
        .await
    }

    async fn execute_authorized(
        &self,
        request: AuthorizedRequest,
        method: DurableMethod,
        params: Vec<u8>,
    ) -> Result<Arc<CommandResult>, PromptError> {
        let allowed = self
            .authorizer
            .allow_prompt(&request.actor, &request.device_id, &request.workspace_id)
            .await
            .map_err(PromptError::Access)?;
        if !allowed {
            return Ok(command_error(
                "forbidden",
                "the actor is not authorized for this desktop, workspace, and prompt action",
                false,
            ));
        }
        let identity = CommandIdentity {
            method,
            device_id: request.device_id.clone(),
            request_hash: request_hash(method, &request.device_id, &params),
        };
        let submission_fence = Arc::new(PromptSubmissionFence {
            gate: self.gate.clone(),
            authorizer: self.authorizer.clone(),
            actor: request.actor.clone(),
            device_id: request.device_id.clone(),
            workspace_id: request.workspace_id.clone(),
        });
        self.commands
            .execute(CommandRequest {
                key: IdempotencyKey {
                    actor: request.actor,
                    request_id: request.request_id,
                },
                identity,
                params,
                timeout: request.timeout,
                authorization: None,
                submission_fence: Some(submission_fence),
            })
            .await
            .map_err(PromptError::Command)
    }

    pub async fn shutdown(&self) {
        self.commands.shutdown().await;
    }
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.contains(['\0', '\r', '\n'])
}

fn valid_expert(expert: &GeneratedExpertRef) -> bool {
    let mut parts = expert.name.split('-');
    let valid_name = !expert.name.is_empty()
        && expert.name.len() <= 64
        && parts.all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        });
    let valid_revision = expert.revision.len() == 64
        && expert
            .revision
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase());
    valid_name && valid_revision && expert.name.starts_with(|c: char| c.is_ascii_lowercase())
}

#[derive(Debug, Clone)]
pub struct PromptRevocationGate {
    gate: Arc<tokio::sync::RwLock<()>>,
}

impl PromptRevocationGate {
    pub fn new() -> Self {
        Self {
            gate: Arc::new(tokio::sync::RwLock::new(())),
        }
    }

    /// A revocation writer holds this guard while applying its Store update.
    pub async fn lock_revocation(&self) -> tokio::sync::OwnedRwLockWriteGuard<()> {
        self.gate.clone().write_owned().await
    }

    pub async fn lock_submission(&self) -> tokio::sync::OwnedRwLockReadGuard<()> {
        self.gate.clone().read_owned().await
    }
}

impl Default for PromptRevocationGate {
    fn default() -> Self {
        Self::new()
    }
}

struct PromptSubmissionFence {
    gate: Arc<tokio::sync::RwLock<()>>,
    authorizer: Arc<dyn PromptAuthorizer>,
    actor: CommandActor,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
}

#[async_trait]
impl SubmissionFence for PromptSubmissionFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.gate.clone().read_owned().await;
        let allowed = self
            .authorizer
            .allow_prompt(&self.actor, &self.device_id, &self.workspace_id)
            .await
            .map_err(|_| StoredCommandError {
                code: "internal_error".to_owned(),
                message: "could not recheck prompt authorization before submission".to_owned(),
                retryable: true,
                details: None,
            })?;
        if !allowed {
            return Err(StoredCommandError {
                code: "forbidden".to_owned(),
                message: "prompt permission changed before command submission".to_owned(),
                retryable: false,
                details: None,
            });
        }
        Ok(Box::new(PromptSubmissionPermit { _guard: guard }))
    }
}

struct PromptSubmissionPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for PromptSubmissionPermit {}

#[derive(Debug, Error)]
pub enum PromptError {
    #[error("prompt authorization failed")]
    Access(#[source] PromptAccessError),
    #[error("prompt command service failed")]
    Command(#[source] CommandServiceError),
}

#[derive(Debug, Error)]
pub enum PromptAccessError {
    #[error("prompt authorization storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
    #[error("invalid prompt authorization data: {0}")]
    InvalidData(String),
}

impl PromptAccessError {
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

#[derive(Serialize)]
struct PromptParams<'a> {
    #[serde(rename = "clientTimeZone")]
    client_time_zone: &'static str,
    content: Vec<ContentPart<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expert: Option<GeneratedExpertParams<'a>>,
    mode: &'a str,
    #[serde(rename = "sessionId")]
    session_id: &'a str,
    #[serde(rename = "workspaceId", skip_serializing_if = "Option::is_none")]
    workspace_id: Option<&'a str>,
}

#[derive(Serialize)]
struct GeneratedExpertParams<'a> {
    name: &'a str,
    revision: &'a str,
}

#[derive(Serialize)]
struct ContentPart<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
    #[serde(rename = "attachmentId", skip_serializing_if = "Option::is_none")]
    attachment_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime: Option<&'a str>,
}

#[derive(Serialize)]
struct SessionCreateParams {
    #[serde(rename = "agentPreset", skip_serializing_if = "Option::is_none")]
    agent_preset: Option<String>,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
}

#[derive(Serialize)]
struct SessionModelSelectParams {
    model: String,
    provider: String,
    #[serde(rename = "reasoningEffort", skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
}

#[derive(Serialize)]
struct SessionQueueUpdateParams {
    action: String,
    #[serde(rename = "itemId")]
    item_id: String,
    #[serde(rename = "sessionId")]
    session_id: String,
    #[serde(rename = "workspaceId")]
    workspace_id: String,
}

fn encode_params<T: Serialize>(params: &T) -> Result<Vec<u8>, PromptError> {
    serde_json::to_string(params)
        .map(|params| {
            params
                .replace('&', "\\u0026")
                .replace('<', "\\u003c")
                .replace('>', "\\u003e")
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029")
                .into_bytes()
        })
        .map_err(|error| PromptError::Access(PromptAccessError::invalid_data(error.to_string())))
}

fn command_error(code: &str, message: &str, retryable: bool) -> Arc<CommandResult> {
    Arc::new(Err(StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }))
}

#[cfg(test)]
mod tests;
