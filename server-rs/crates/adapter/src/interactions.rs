use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{
    CommandActor, CommandIdentity, CommandRequest, CommandResult, DeviceStore,
    DurableCommandService, EventAuthorizer, IdempotencyKey, MobileActor, MobileAuthService,
    MobileAuthStore, PromptRevocationGate, StoredCommandError, SubmissionFence, SubmissionPermit,
    request_hash,
};
use dsh_connect_domain::{
    DeviceId, DurableMethod, MobileDeviceId, RequestId, SessionId, WorkspaceId,
};
use dsh_connect_protocol::{
    ApiErrorResponse, InteractionAudienceResponse, InteractionRequestData, InteractionResolvedData,
    InteractionRespondParams, MobileInteraction, MobileInteractionDecisionRequest,
    MobileInteractionListResponse,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const MAX_INTERACTIONS: usize = 1024;

#[derive(Clone)]
pub struct InteractionService {
    inner: Arc<Inner>,
}

struct Inner {
    store: Mutex<HashMap<String, Pending>>,
    decided: Mutex<HashMap<String, Pending>>,
    commands: DurableCommandService,
    authorizer: Arc<dyn EventAuthorizer>,
    catalog: Arc<dyn DeviceStore>,
    mobile: Arc<dyn MobileAuthStore>,
    gate: PromptRevocationGate,
    tasks: tokio_util::task::TaskTracker,
    enabled: AtomicBool,
    ttl_seconds: AtomicI64,
}

impl InteractionService {
    pub fn new(
        commands: DurableCommandService,
        authorizer: Arc<dyn EventAuthorizer>,
        catalog: Arc<dyn DeviceStore>,
        mobile: Arc<dyn MobileAuthStore>,
        gate: PromptRevocationGate,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                store: Mutex::new(HashMap::new()),
                decided: Mutex::new(HashMap::new()),
                commands,
                authorizer,
                catalog,
                mobile,
                gate,
                tasks: tokio_util::task::TaskTracker::new(),
                enabled: AtomicBool::new(true),
                ttl_seconds: AtomicI64::new(600),
            }),
        }
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route("/v1/mobile/interactions", get(list))
            .route(
                "/v1/mobile/interactions/{interactionId}/decision",
                post(decide),
            )
            .with_state((self.clone(), auth))
    }

    pub fn ingest(&self, event: &dsh_connect_protocol::EventFrame) {
        if !self.inner.enabled.load(Ordering::SeqCst) {
            return;
        }
        match event.kind.as_str() {
            "interaction.request" => {
                let Ok(mut data) = serde_json::from_str::<InteractionRequestData>(event.data.get())
                else {
                    return;
                };
                if !valid_interaction(&data, &event.device_id, &event.session_id) {
                    return;
                }
                data.device_id = event.device_id.clone();
                self.inner.put(data);
            }
            "interaction.resolved" => {
                if let Ok(data) = serde_json::from_str::<InteractionResolvedData>(event.data.get())
                {
                    lock_store(&self.inner.store).remove(&data.interaction_id);
                }
            }
            _ => {}
        }
    }

    pub fn drop_device(&self, device_id: &DeviceId) {
        lock_store(&self.inner.store).retain(|_, pending| &pending.device_id != device_id);
        lock_store(&self.inner.decided).retain(|_, pending| &pending.device_id != device_id);
    }

    pub async fn shutdown(&self) {
        self.inner.tasks.close();
        self.inner.tasks.wait().await;
        lock_store(&self.inner.store).clear();
        lock_store(&self.inner.decided).clear();
    }

    pub async fn set_policy(&self, enabled: bool, ttl_seconds: i32) {
        let _guard = self.inner.gate.lock_revocation().await;
        self.inner.enabled.store(enabled, Ordering::SeqCst);
        self.inner
            .ttl_seconds
            .store(i64::from(ttl_seconds), Ordering::SeqCst);
        if !enabled {
            lock_store(&self.inner.store).clear();
            lock_store(&self.inner.decided).clear();
            return;
        }
        let now = OffsetDateTime::now_utc();
        for store in [&self.inner.store, &self.inner.decided] {
            lock_store(store).retain(|_, pending| {
                let latest = parse_time(&pending.data.created_at)
                    .map(|created| created + Duration::from_secs(ttl_seconds as u64));
                if let Some(latest) = latest
                    && parse_time(&pending.data.expires_at).is_none_or(|expires| expires > latest)
                {
                    pending.data.expires_at = format_time(latest);
                }
                parse_time(&pending.data.expires_at).is_some_and(|expires| now < expires)
            });
        }
    }

    pub fn pending_count(&self) -> usize {
        self.inner.list().len()
    }

    pub fn admin_list(&self) -> Vec<dsh_connect_protocol::InteractionRequestData> {
        self.inner
            .list()
            .into_iter()
            .map(|pending| pending.data)
            .collect()
    }

    pub async fn audience(
        &self,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<InteractionAudienceResponse, StoredCommandError> {
        if !self.inner.enabled.load(Ordering::SeqCst) {
            return Ok(InteractionAudienceResponse {
                watching: false,
                ttl_ms: None,
            });
        }
        let desktop_allowed = self
            .inner
            .authorizer
            .allow_approve(&CommandActor::Bootstrap, device_id, workspace_id)
            .await
            .map_err(|_| {
                interaction_error(
                    "internal_error",
                    "could not authorize desktop interaction audience",
                    true,
                )
            })?;
        if !desktop_allowed {
            return Ok(InteractionAudienceResponse {
                watching: false,
                ttl_ms: None,
            });
        }
        let mobile_devices = self.inner.mobile.list_devices().await.map_err(|_| {
            interaction_error(
                "internal_error",
                "could not load mobile interaction audience",
                true,
            )
        })?;
        let mut checked_users = HashSet::new();
        let mut watching = false;
        for mobile in mobile_devices {
            if mobile.status != "active" || !checked_users.insert(mobile.user_id.clone()) {
                continue;
            }
            let allowed = self
                .inner
                .authorizer
                .allow_approve(
                    &CommandActor::Mobile(mobile.user_id),
                    device_id,
                    workspace_id,
                )
                .await
                .map_err(|_| {
                    interaction_error(
                        "internal_error",
                        "could not authorize mobile interaction audience",
                        true,
                    )
                })?;
            if allowed {
                watching = true;
                break;
            }
        }
        Ok(InteractionAudienceResponse {
            watching,
            ttl_ms: Some(self.inner.ttl_seconds.load(Ordering::SeqCst) * 1000),
        })
    }

    #[doc(hidden)]
    pub fn test_fence(&self, interaction_id: &str) -> InteractionFence {
        InteractionFence {
            inner: self.inner.clone(),
            interaction_id: interaction_id.to_owned(),
            actor: CommandActor::Bootstrap,
            device_id: DeviceId::new("dev-settings").expect("device"),
            workspace_id: WorkspaceId::new("ws-1").expect("workspace"),
        }
    }

    async fn list(&self, actor: &CommandActor) -> Result<MobileInteractionListResponse, Response> {
        let items = self.inner.list();
        let mut interactions = Vec::new();
        for pending in items {
            let allowed = self
                .inner
                .authorizer
                .allow_approve(actor, &pending.device_id, &pending.workspace_id())
                .await
                .map_err(|_| {
                    error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "internal_error",
                        "could not authorize interaction read",
                        true,
                    )
                })?;
            if !allowed {
                continue;
            }
            let workspace_id = pending.workspace_id();
            let names = self
                .inner
                .catalog
                .workspace_names(&pending.device_id, &workspace_id)
                .await
                .map_err(|_| {
                    error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "internal_error",
                        "could not load interaction metadata",
                        true,
                    )
                })?
                .unwrap_or_else(|| ("Desktop".to_owned(), pending.data.workspace_name.clone()));
            interactions.push(MobileInteraction {
                interaction_id: pending.data.interaction_id,
                kind: pending.data.kind,
                device_id: pending.device_id.as_str().to_owned(),
                device_name: names.0,
                workspace_id: workspace_id.as_str().to_owned(),
                workspace_name: names.1,
                session_id: pending.data.session_id,
                title: pending.data.title,
                tool_name: pending.data.tool_name,
                reason: pending.data.reason,
                call_id: pending.data.call_id,
                questions: pending.data.questions,
                created_at: pending.data.created_at,
                expires_at: pending.data.expires_at,
            });
        }
        Ok(MobileInteractionListResponse { interactions })
    }

    async fn decide(
        &self,
        actor: &MobileActor,
        interaction_id: &str,
        request: MobileInteractionDecisionRequest,
    ) -> Result<Arc<CommandResult>, StoredCommandError> {
        let service = self.clone();
        let actor = actor.clone();
        let interaction_id = interaction_id.to_owned();
        let task = self
            .inner
            .tasks
            .spawn(async move { service.decide_inner(&actor, &interaction_id, request).await });
        task.await.map_err(|_| {
            interaction_error("internal_error", "interaction decision task failed", true)
        })?
    }

    async fn decide_inner(
        &self,
        actor: &MobileActor,
        interaction_id: &str,
        request: MobileInteractionDecisionRequest,
    ) -> Result<Arc<CommandResult>, StoredCommandError> {
        let request_id = RequestId::new(request.request_id.clone())
            .map_err(|_| interaction_error("invalid_request", "requestId is required", false))?;
        let pending = self
            .inner
            .reserve(interaction_id, &actor.device.id, &request_id)?;
        let decision_pending = pending.clone();
        let workspace_id = pending.workspace_id();
        let device_id = pending.device_id.clone();
        let actor_command = CommandActor::Mobile(actor.user.id.clone());
        let allowed = self
            .inner
            .authorizer
            .allow_approve(&actor_command, &device_id, &workspace_id)
            .await;
        let allowed = match allowed {
            Ok(allowed) => allowed,
            Err(_) => {
                self.inner.release(interaction_id, &actor.device.id);
                return Err(interaction_error(
                    "internal_error",
                    "could not authorize interaction",
                    true,
                ));
            }
        };
        if !allowed {
            self.inner.release(interaction_id, &actor.device.id);
            return Err(interaction_error(
                "forbidden",
                "interaction approval is not authorized",
                false,
            ));
        }
        if let Err(error) = validate_decision(&pending.data, &request) {
            self.inner.release(interaction_id, &actor.device.id);
            return Err(error);
        }
        let params = InteractionRespondParams {
            interaction_id: pending.data.interaction_id,
            kind: pending.data.kind,
            workspace_id: workspace_id.as_str().to_owned(),
            decision: request.decision,
            answers: request.answers,
        };
        let params = match serde_json::to_vec(&params) {
            Ok(params) => params,
            Err(_) => {
                self.inner.release(interaction_id, &actor.device.id);
                return Err(interaction_error(
                    "internal_error",
                    "could not encode interaction decision",
                    false,
                ));
            }
        };
        let identity = CommandIdentity {
            method: DurableMethod::InteractionRespond,
            device_id: device_id.clone(),
            request_hash: request_hash(DurableMethod::InteractionRespond, &device_id, &params),
        };
        let fence = Arc::new(InteractionFence {
            inner: self.inner.clone(),
            interaction_id: interaction_id.to_owned(),
            actor: actor_command.clone(),
            device_id: device_id.clone(),
            workspace_id,
        });
        let timeout = Duration::from_millis(
            request
                .timeout_ms
                .filter(|value| *value > 0)
                .unwrap_or(15_000),
        );
        if timeout > Duration::from_secs(120) {
            self.inner.release(interaction_id, &actor.device.id);
            return Err(interaction_error(
                "invalid_request",
                "timeoutMs must be between 1 and 120000",
                false,
            ));
        }
        let result = match self
            .inner
            .commands
            .execute(CommandRequest {
                key: IdempotencyKey {
                    actor: actor_command,
                    request_id,
                },
                identity,
                params,
                timeout,
                authorization: None,
                submission_fence: Some(fence),
            })
            .await
        {
            Ok(result) => result,
            Err(error) => {
                self.inner.release(interaction_id, &actor.device.id);
                return Err(match error {
                    dsh_connect_app::CommandServiceError::Overloaded => {
                        interaction_error("rate_limited", "too many commands are in flight", true)
                    }
                    _ => interaction_error("internal_error", "interaction command failed", true),
                });
            }
        };
        if result.is_err() {
            if let Err(error) = result.as_ref()
                && matches!(
                    error.code.as_str(),
                    "interaction_not_found" | "interaction_expired"
                )
            {
                lock_store(&self.inner.store).remove(interaction_id);
                return Ok(result);
            }
            self.inner.release(interaction_id, &actor.device.id);
        } else {
            self.inner.complete(interaction_id, decision_pending);
        }
        Ok(result)
    }
}

#[derive(Clone)]
struct Pending {
    data: InteractionRequestData,
    device_id: DeviceId,
    reserved_by: Option<MobileDeviceId>,
    request_id: Option<RequestId>,
    reservations: usize,
}

impl Pending {
    fn workspace_id(&self) -> WorkspaceId {
        WorkspaceId::new(self.data.workspace_id.clone()).expect("validated workspace")
    }
}

impl Inner {
    fn put(&self, data: InteractionRequestData) {
        let mut data = data;
        let now = OffsetDateTime::now_utc();
        if !self.enabled.load(Ordering::SeqCst) {
            return;
        }
        let ttl = self.ttl_seconds.load(Ordering::SeqCst);
        if data.created_at.is_empty() {
            data.created_at = format_time(now);
        }
        if data.expires_at.is_empty()
            || parse_time(&data.expires_at)
                .is_none_or(|expires| expires > now + Duration::from_secs(ttl as u64))
        {
            data.expires_at = format_time(now + Duration::from_secs(ttl as u64));
        }
        if parse_time(&data.expires_at).is_none_or(|expires| now >= expires) {
            return;
        }
        let device_id = DeviceId::new(data.device_id.clone()).expect("validated device");
        let mut store = lock_store(&self.store);
        if lock_store(&self.decided).contains_key(&data.interaction_id) {
            return;
        }
        store.retain(|_, pending| {
            pending.reserved_by.is_none()
                || parse_time(&pending.data.expires_at).is_some_and(|expires| now < expires)
        });
        if store
            .get(&data.interaction_id)
            .is_some_and(|pending| pending.reserved_by.is_some())
        {
            return;
        }
        if store.len() >= MAX_INTERACTIONS {
            if let Some(oldest) = store
                .iter()
                .find(|(_, pending)| pending.reserved_by.is_none())
                .map(|(id, _)| id.clone())
            {
                store.remove(&oldest);
            } else {
                return;
            }
        }
        store.insert(
            data.interaction_id.clone(),
            Pending {
                data,
                device_id,
                reserved_by: None,
                request_id: None,
                reservations: 0,
            },
        );
    }

    fn list(&self) -> Vec<Pending> {
        let now = OffsetDateTime::now_utc();
        if !self.enabled.load(Ordering::SeqCst) {
            return Vec::new();
        }
        lock_store(&self.decided).retain(|_, decided| {
            parse_time(&decided.data.expires_at).is_some_and(|expires| now < expires)
        });
        lock_store(&self.store).retain(|_, pending| {
            pending.reserved_by.is_none()
                || parse_time(&pending.data.expires_at).is_some_and(|expires| now < expires)
        });
        let mut items: Vec<Pending> = lock_store(&self.store)
            .values()
            .filter(|pending| {
                pending.reserved_by.is_none()
                    && parse_time(&pending.data.expires_at).is_some_and(|expires| now < expires)
            })
            .cloned()
            .collect();
        items.sort_by(|left, right| left.data.created_at.cmp(&right.data.created_at));
        items
    }

    fn reserve(
        &self,
        interaction_id: &str,
        mobile_device_id: &MobileDeviceId,
        request_id: &RequestId,
    ) -> Result<Pending, StoredCommandError> {
        let mut store = lock_store(&self.store);
        if !self.enabled.load(Ordering::SeqCst) {
            return Err(interaction_error(
                "forbidden",
                "remote approvals are disabled",
                false,
            ));
        }
        let decided = lock_store(&self.decided).get(interaction_id).cloned();
        if let Some(pending) = decided {
            if pending.reserved_by.as_ref() != Some(mobile_device_id)
                || pending.request_id.as_ref() != Some(request_id)
            {
                return Err(interaction_error(
                    "interaction_decided",
                    "another client already decided this interaction",
                    false,
                ));
            }
            return Ok(pending);
        }
        let pending = store.get_mut(interaction_id).ok_or_else(|| {
            interaction_error(
                "interaction_not_found",
                "the interaction is no longer pending",
                true,
            )
        })?;
        if parse_time(&pending.data.expires_at)
            .is_none_or(|expires| OffsetDateTime::now_utc() >= expires)
        {
            store.remove(interaction_id);
            return Err(interaction_error(
                "interaction_expired",
                "the interaction has expired",
                false,
            ));
        }
        if pending.reserved_by.is_some() {
            if pending.reserved_by.as_ref() != Some(mobile_device_id)
                || pending.request_id.as_ref() != Some(request_id)
            {
                return Err(interaction_error(
                    "interaction_decided",
                    "another client already decided this interaction",
                    false,
                ));
            }
            pending.reservations += 1;
        } else {
            pending.reserved_by = Some(mobile_device_id.clone());
            pending.request_id = Some(request_id.clone());
            pending.reservations = 1;
        }
        Ok(pending.clone())
    }

    fn release(&self, interaction_id: &str, mobile_device_id: &MobileDeviceId) {
        let mut store = lock_store(&self.store);
        if let Some(pending) = store.get_mut(interaction_id)
            && pending.reserved_by.as_ref() == Some(mobile_device_id)
        {
            pending.reservations = pending.reservations.saturating_sub(1);
            if pending.reservations == 0 {
                pending.reserved_by = None;
                pending.request_id = None;
            }
        }
    }

    fn complete(&self, interaction_id: &str, pending: Pending) {
        let now = OffsetDateTime::now_utc();
        if !self.enabled.load(Ordering::SeqCst) {
            lock_store(&self.store).remove(interaction_id);
            return;
        }
        {
            let mut decided = lock_store(&self.decided);
            complete_decided(&mut decided, interaction_id, pending, now);
        }
        lock_store(&self.store).remove(interaction_id);
    }
}

fn complete_decided(
    decided: &mut HashMap<String, Pending>,
    interaction_id: &str,
    pending: Pending,
    now: OffsetDateTime,
) {
    decided.retain(|_, decided| {
        parse_time(&decided.data.expires_at).is_some_and(|expires| now < expires)
    });
    if decided.len() >= MAX_INTERACTIONS
        && let Some(oldest) = decided.keys().next().cloned()
    {
        decided.remove(&oldest);
    }
    decided.insert(interaction_id.to_owned(), pending);
}

fn lock_store(store: &Mutex<HashMap<String, Pending>>) -> MutexGuard<'_, HashMap<String, Pending>> {
    store.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn list(
    State((service, auth)): State<(InteractionService, MobileAuthService)>,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let actor = CommandActor::Mobile(actor.user.id);
    match service.list(&actor).await {
        Ok(response) => json_response(StatusCode::OK, &response),
        Err(response) => response,
    }
}

async fn decide(
    State((service, auth)): State<(InteractionService, MobileAuthService)>,
    Path(interaction_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request: MobileInteractionDecisionRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid JSON request body",
                false,
            );
        }
    };
    match service.decide(&actor, &interaction_id, request).await {
        Ok(result) => match result.as_ref() {
            Ok(bytes) => {
                let mut response = (StatusCode::OK, bytes.clone()).into_response();
                response.headers_mut().insert(
                    "Content-Type",
                    "application/json; charset=utf-8".parse().expect("header"),
                );
                response
            }
            Err(error) => command_error_response(error.clone()),
        },
        Err(error) => command_error_response(error),
    }
}

fn validate_decision(
    data: &InteractionRequestData,
    request: &MobileInteractionDecisionRequest,
) -> Result<(), StoredCommandError> {
    match data.kind.as_str() {
        "approval" => {
            if !matches!(request.decision.as_str(), "allow-once" | "reject") {
                return Err(interaction_error(
                    "interaction_invalid",
                    "decision must be allow-once or reject",
                    false,
                ));
            }
            if !request.answers.is_empty() {
                return Err(interaction_error(
                    "interaction_invalid",
                    "approval decisions cannot carry answers",
                    false,
                ));
            }
        }
        "question" => {
            if request.answers.is_empty() || request.answers.len() > data.questions.len() {
                return Err(interaction_error(
                    "interaction_invalid",
                    "one answer is required for every question",
                    false,
                ));
            }
            let mut seen = std::collections::HashSet::new();
            for answer in &request.answers {
                let Some(question) = data
                    .questions
                    .iter()
                    .find(|question| question.id == answer.id)
                else {
                    return Err(interaction_error(
                        "interaction_invalid",
                        "answer does not match a pending question",
                        false,
                    ));
                };
                if !seen.insert(&answer.id) {
                    return Err(interaction_error(
                        "interaction_invalid",
                        "each question may be answered once",
                        false,
                    ));
                }
                if answer.selected.len() > 16 || answer.custom.len() > 4096 {
                    return Err(interaction_error(
                        "interaction_invalid",
                        "answer is too large",
                        false,
                    ));
                }
                for label in &answer.selected {
                    if !question.options.iter().any(|option| &option.label == label) {
                        return Err(interaction_error(
                            "interaction_invalid",
                            "answer selected an unknown option",
                            false,
                        ));
                    }
                }
                if !question.multi_select && answer.selected.len() > 1 {
                    return Err(interaction_error(
                        "interaction_invalid",
                        "question is single-select",
                        false,
                    ));
                }
            }
            if seen.len() != data.questions.len() {
                return Err(interaction_error(
                    "interaction_invalid",
                    "one answer is required for every question",
                    false,
                ));
            }
        }
        _ => {
            return Err(interaction_error(
                "interaction_invalid",
                "unsupported interaction kind",
                false,
            ));
        }
    }
    Ok(())
}

fn valid_interaction(data: &InteractionRequestData, device_id: &str, session_id: &str) -> bool {
    if data.interaction_id.is_empty()
        || data.interaction_id.len() > 256
        || data.interaction_id.contains(['\0', '\r', '\n'])
        || data.session_id.is_empty()
        || data.session_id != session_id
        || data.workspace_id.is_empty()
        || DeviceId::new(device_id).is_err()
        || SessionId::new(data.session_id.clone()).is_err()
        || WorkspaceId::new(data.workspace_id.clone()).is_err()
        || data.title.is_empty()
        || data.title.len() > 512
        || !matches!(data.kind.as_str(), "approval" | "question")
        || (data.kind == "question" && data.questions.is_empty())
        || (!data.device_id.is_empty() && data.device_id != device_id)
    {
        return false;
    }
    (data.created_at.is_empty() || parse_time(&data.created_at).is_some())
        && (data.expires_at.is_empty() || parse_time(&data.expires_at).is_some())
}

fn format_time(value: OffsetDateTime) -> String {
    value.format(&Rfc3339).expect("timestamp")
}

fn parse_time(value: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(value, &Rfc3339).ok()
}

pub struct InteractionFence {
    inner: Arc<Inner>,
    interaction_id: String,
    actor: CommandActor,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
}

#[async_trait]
impl SubmissionFence for InteractionFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.inner.gate.lock_submission().await;
        if !self.inner.enabled.load(Ordering::SeqCst) {
            return Err(interaction_error(
                "forbidden",
                "remote approvals are disabled",
                false,
            ));
        }
        let now = OffsetDateTime::now_utc();
        let pending = lock_store(&self.inner.store)
            .get(&self.interaction_id)
            .cloned()
            .or_else(|| {
                lock_store(&self.inner.decided)
                    .get(&self.interaction_id)
                    .cloned()
            });
        if !pending.is_some_and(|pending| {
            parse_time(&pending.data.expires_at).is_some_and(|expires| now < expires)
        }) {
            return Err(interaction_error(
                "interaction_expired",
                "the interaction has expired",
                false,
            ));
        }
        let allowed = self
            .inner
            .authorizer
            .allow_approve(&self.actor, &self.device_id, &self.workspace_id)
            .await
            .map_err(|_| {
                interaction_error(
                    "internal_error",
                    "could not recheck interaction approval",
                    true,
                )
            })?;
        if !allowed {
            return Err(interaction_error(
                "forbidden",
                "interaction approval is not authorized",
                false,
            ));
        }
        Ok(Box::new(InteractionPermit { _guard: guard }))
    }
}

struct InteractionPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for InteractionPermit {}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Result<MobileActor, Response> {
    let Some(token) = bearer_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
        ));
    };
    auth.authenticate(token).await.map_err(|_| {
        error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token is invalid or expired",
            false,
        )
    })
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get("Authorization")?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn interaction_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

fn command_error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" => StatusCode::BAD_REQUEST,
        "not_found" => StatusCode::NOT_FOUND,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "conflict" | "idempotency_conflict" => StatusCode::CONFLICT,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut body = ApiErrorResponse::new(&error.code, &error.message, error.retryable);
    if let Some(details) = error.details.and_then(|details| {
        String::from_utf8(details)
            .ok()
            .and_then(|details| serde_json::value::RawValue::from_string(details).ok())
    }) {
        body = body.with_details(details);
    }
    (status, axum::Json(body)).into_response()
}

fn error_response(status: StatusCode, code: &str, message: &str, retryable: bool) -> Response {
    (
        status,
        axum::Json(ApiErrorResponse::new(code, message, retryable)),
    )
        .into_response()
}

fn json_response(status: StatusCode, value: &impl serde::Serialize) -> Response {
    (status, axum::Json(value)).into_response()
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use dsh_connect_domain::{DeviceId, MobileDeviceId, RequestId};
    use dsh_connect_protocol::InteractionRequestData;
    use time::OffsetDateTime;

    use super::{Pending, complete_decided};

    #[test]
    fn decided_capacity_cleanup_stays_bounded() {
        let now = OffsetDateTime::now_utc();
        let mut decided = HashMap::new();
        for index in 0..1024 {
            decided.insert(
                format!("int-{index}"),
                pending(&format!("int-{index}"), now),
            );
        }
        complete_decided(&mut decided, "int-new", pending("int-new", now), now);
        assert!(decided.len() <= 1024);
        assert!(decided.contains_key("int-new"));
    }

    fn pending(id: &str, now: OffsetDateTime) -> Pending {
        Pending {
            data: InteractionRequestData {
                interaction_id: id.to_owned(),
                kind: "approval".to_owned(),
                device_id: "dev-1".to_owned(),
                session_id: "ses-1".to_owned(),
                workspace_id: "ws-1".to_owned(),
                workspace_name: "Workspace".to_owned(),
                title: "Approval".to_owned(),
                tool_name: String::new(),
                reason: String::new(),
                call_id: String::new(),
                questions: Vec::new(),
                created_at: super::format_time(now),
                expires_at: super::format_time(now + std::time::Duration::from_secs(3600)),
            },
            device_id: DeviceId::new("dev-1").expect("device"),
            reserved_by: Some(MobileDeviceId::new("mob-1").expect("mobile")),
            request_id: Some(RequestId::new("req-1").expect("request")),
            reservations: 1,
        }
    }
}
