use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{Path, RawQuery, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dsh_connect_app::{
    AdminService, AuditEntry, CommandActor, CommandIdentity, CommandRequest, CommandResult,
    DeviceStore, DurableCommandService, EventAuthorizer, IdempotencyKey, MobileActor,
    MobileAuthService, MobileAuthStore, PromptRevocationGate, StoredCommandError, SubmissionFence,
    SubmissionPermit, request_hash,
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

use crate::source_ip::ClientIp;

const MAX_INTERACTIONS: usize = 1024;
const MAX_APPROVAL_LABEL_CHARS: usize = 512;
const MAX_APPROVAL_DETAIL_CHARS: usize = 4096;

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
    audit: OnceLock<AdminService>,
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
                audit: OnceLock::new(),
            }),
        }
    }

    pub fn with_audit(self, admin: AdminService) -> Self {
        let _ = self.inner.audit.set(admin);
        self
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
                fixed_approval: true,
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
                fixed_approval: true,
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
            fixed_approval: true,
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

    async fn list(
        &self,
        actor: &CommandActor,
        raw_query: Option<&str>,
    ) -> Result<MobileInteractionListResponse, Response> {
        if !self.inner.enabled.load(Ordering::SeqCst) {
            return Ok(MobileInteractionListResponse {
                interactions: Vec::new(),
            });
        }
        let filter = InteractionFilter::parse(raw_query)?;
        let items = self.inner.list();
        let mut interactions = Vec::new();
        for pending in items {
            if filter
                .device_id
                .as_ref()
                .is_some_and(|device_id| device_id != &pending.device_id)
                || filter.session_id.as_ref().is_some_and(|session_id| {
                    session_id.as_str() != pending.data.session_id.as_str()
                })
            {
                continue;
            }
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
        source_ip: String,
    ) -> Result<Arc<CommandResult>, StoredCommandError> {
        let service = self.clone();
        let actor = actor.clone();
        let interaction_id = interaction_id.to_owned();
        let task = self.inner.tasks.spawn(async move {
            service
                .decide_inner(&actor, &interaction_id, request, &source_ip)
                .await
        });
        task.await.map_err(|_| {
            interaction_error("internal_error", "interaction decision task failed", true)
        })?
    }

    async fn decide_inner(
        &self,
        actor: &MobileActor,
        interaction_id: &str,
        request: MobileInteractionDecisionRequest,
        source_ip: &str,
    ) -> Result<Arc<CommandResult>, StoredCommandError> {
        let request_id = RequestId::new(request.request_id.clone())
            .map_err(|_| interaction_error("invalid_request", "requestId is required", false))?;
        let pending = self
            .inner
            .reserve(interaction_id, &actor.device.id, &request_id)?;
        let actor_label = format!("user:{}", actor.user.id.as_str());
        let audit_request_id = request_id.as_str().to_owned();
        let audit_device_id = pending.device_id.as_str().to_owned();
        let audit_session_id = pending.data.session_id.clone();
        let outcome: Result<Arc<CommandResult>, StoredCommandError> = async {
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
                        dsh_connect_app::CommandServiceError::Overloaded => interaction_error(
                            "rate_limited",
                            "too many commands are in flight",
                            true,
                        ),
                        _ => {
                            interaction_error("internal_error", "interaction command failed", true)
                        }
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
        .await;
        if let Some(admin) = self.inner.audit.get() {
            let error_code = match &outcome {
                Ok(inner) => match inner.as_ref() {
                    Ok(_) => None,
                    Err(error) => Some(error.code.clone()),
                },
                Err(error) => Some(error.code.clone()),
            };
            let mut entry = AuditEntry::new(
                "mobile.interaction.decide",
                &actor_label,
                if error_code.is_some() {
                    "error"
                } else {
                    "success"
                },
            )
            .request_id(audit_request_id)
            .device_id(audit_device_id)
            .session_id(audit_session_id)
            .source_ip(source_ip);
            if let Some(code) = error_code {
                entry = entry.error_code(code);
            }
            admin.record_audit(entry).await;
        }
        outcome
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

#[derive(Debug)]
struct InteractionFilter {
    device_id: Option<DeviceId>,
    session_id: Option<SessionId>,
}

impl InteractionFilter {
    fn parse(raw: Option<&str>) -> Result<Self, Response> {
        let device_id = query_value(raw, "deviceId")
            .filter(|value| !value.is_empty())
            .map(DeviceId::new)
            .transpose()
            .map_err(|_| invalid_interaction_filter("deviceId"))?;
        let session_id = query_value(raw, "sessionId")
            .filter(|value| !value.is_empty())
            .map(SessionId::new)
            .transpose()
            .map_err(|_| invalid_interaction_filter("sessionId"))?;
        Ok(Self {
            device_id,
            session_id,
        })
    }
}

fn query_value(raw: Option<&str>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

fn invalid_interaction_filter(field: &str) -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        &format!("valid {field} required"),
        false,
    )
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
    RawQuery(raw): RawQuery,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let actor = CommandActor::Mobile(actor.user.id);
    match service.list(&actor, raw.as_deref()).await {
        Ok(response) => json_response(StatusCode::OK, &response),
        Err(response) => response,
    }
}

async fn decide(
    State((service, auth)): State<(InteractionService, MobileAuthService)>,
    Path(interaction_id): Path<String>,
    client_ip: Option<ClientIp>,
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
    match service
        .decide(
            &actor,
            &interaction_id,
            request,
            client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
        )
        .await
    {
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
            if data.questions.len() != 1
                && data
                    .questions
                    .iter()
                    .any(|question| question.approval.is_some())
            {
                return Err(interaction_error(
                    "interaction_invalid",
                    "fixed approval requires exactly one question",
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
                if question.approval.is_some()
                    && (answer.selected.len() != 1 || !answer.custom.is_empty())
                {
                    return Err(interaction_error(
                        "interaction_invalid",
                        "fixed approval requires exactly one selected option and no custom text",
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
        || data.title.chars().count() > 512
        || !matches!(data.kind.as_str(), "approval" | "question")
        || (data.kind == "question" && data.questions.is_empty())
        || (!data.device_id.is_empty() && data.device_id != device_id)
    {
        return false;
    }
    (data.created_at.is_empty() || parse_time(&data.created_at).is_some())
        && (data.expires_at.is_empty() || parse_time(&data.expires_at).is_some())
        && valid_approval_projection(data)
}

fn valid_approval_projection(data: &InteractionRequestData) -> bool {
    if !data
        .questions
        .iter()
        .any(|question| question.approval.is_some())
    {
        return true;
    }
    if data.kind != "question" || data.questions.len() != 1 {
        return false;
    }
    let question = &data.questions[0];
    let Some(approval) = &question.approval else {
        return false;
    };
    if question.multi_select
        || question.detail.trim().is_empty()
        || question.detail.chars().count() > MAX_APPROVAL_DETAIL_CHARS
    {
        return false;
    }
    let mut labels = vec![approval.approve.as_str(), approval.reject.as_str()];
    if let Some(remember) = &approval.remember {
        labels.push(remember.approve.as_str());
        labels.push(remember.reject.as_str());
    }
    if !labels.iter().all(|label| valid_approval_label(label)) {
        return false;
    }
    let distinct: HashSet<&str> = labels.iter().copied().collect();
    if distinct.len() != labels.len() || question.options.len() != labels.len() {
        return false;
    }
    labels.iter().all(|label| {
        question
            .options
            .iter()
            .any(|option| option.label.as_str() == *label)
    })
}

fn valid_approval_label(label: &str) -> bool {
    !label.trim().is_empty()
        && label.chars().count() <= MAX_APPROVAL_LABEL_CHARS
        && !label.contains('\0')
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
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use async_trait::async_trait;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use dsh_connect_app::{
        AdminDevice, CommandActor, CommandEnvelope, CommandFailure, CommandTransport, Completion,
        DeviceIdentity, DeviceStore, DeviceStoreError, DurableCommandService, EventAuthorizer,
        IdempotencyKey, IdempotencyRecord, IdempotencyStore, IdempotencyStoreError, MobileActor,
        MobileAuthService, MobileAuthStore, MobileCredential, MobileDevice, MobileLoginUser,
        MobilePlatform, MobileStoreError, MobileUser, PromptAccessError, PromptRevocationGate,
        RefreshRotation, Submission,
    };
    use dsh_connect_domain::{
        DeviceId, MobileDeviceId, RequestId, Role, Scope, UserId, WorkspaceId,
    };
    use dsh_connect_protocol::{
        EventFrame, InteractionAnswer, InteractionRequestData, MobileInteractionDecisionRequest,
    };
    use serde_json::{Value, json};
    use time::OffsetDateTime;
    use tower::ServiceExt;

    use super::{
        InteractionFilter, InteractionService, Pending, complete_decided, interaction_error,
        validate_decision,
    };

    const DEVICE_ID: &str = "dev-interactions";
    const SESSION_ID: &str = "ses-interactions";
    const WORKSPACE_ID: &str = "ws-interactions";

    #[test]
    fn interaction_filters_follow_go_query_semantics() {
        let filter = InteractionFilter::parse(Some("deviceId=dev-1&sessionId=ses-1"))
            .expect("valid filters");
        assert_eq!(
            filter.device_id.as_ref().map(DeviceId::as_str),
            Some("dev-1")
        );
        assert_eq!(
            filter.session_id.as_ref().map(|value| value.as_str()),
            Some("ses-1")
        );

        let empty = InteractionFilter::parse(Some("deviceId=&sessionId=&ignored=value"))
            .expect("empty filters are omitted");
        assert!(empty.device_id.is_none());
        assert!(empty.session_id.is_none());

        let repeated = InteractionFilter::parse(Some(
            "deviceId=dev-first&deviceId=dev-second&sessionId=ses-first&sessionId=ses-second",
        ))
        .expect("first values win");
        assert_eq!(
            repeated.device_id.as_ref().map(DeviceId::as_str),
            Some("dev-first")
        );
        assert_eq!(
            repeated.session_id.as_ref().map(|value| value.as_str()),
            Some("ses-first")
        );
    }

    #[test]
    fn interaction_filters_reject_invalid_nonempty_identifiers() {
        let long_id = "x".repeat(129);
        for query in [
            format!("deviceId={long_id}"),
            "deviceId=dev%0Abad".to_owned(),
            "deviceId=dev%0Dbad".to_owned(),
            "deviceId=dev%00bad".to_owned(),
            format!("sessionId={long_id}"),
            "sessionId=ses%0Abad".to_owned(),
            "sessionId=ses%0Dbad".to_owned(),
            "sessionId=ses%00bad".to_owned(),
        ] {
            assert!(
                InteractionFilter::parse(Some(&query)).is_err(),
                "accepted {query:?}"
            );
        }
    }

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

    #[test]
    fn fixed_approval_validate_decision_accepts_single_offered_option() {
        for data in [
            fixed_approval_data("int-2", approval_question()),
            fixed_approval_data("int-4", remember_approval_question()),
        ] {
            for label in data.questions[0]
                .options
                .iter()
                .map(|option| option.label.as_str())
            {
                let request = decision_request(vec![InteractionAnswer {
                    id: "q1".to_owned(),
                    selected: vec![label.to_owned()],
                    custom: String::new(),
                }]);
                assert!(
                    validate_decision(&data, &request).is_ok(),
                    "offered label {label} should be accepted"
                );
            }
        }
    }

    #[test]
    fn fixed_approval_validate_decision_rejects_invalid_choices() {
        let data = fixed_approval_data("int-reject", remember_approval_question());
        let invalid_answers = [
            vec![],
            vec![answer("", "")],
            vec![answer("", "allow it please")],
            vec![answer("Allow", "allow it please")],
            vec![answer_multi(&["Allow", "Deny"])],
            vec![answer("Not an offered option", "")],
            vec![InteractionAnswer {
                id: "other-question".to_owned(),
                selected: vec!["Allow".to_owned()],
                custom: String::new(),
            }],
            vec![
                InteractionAnswer {
                    id: "q1".to_owned(),
                    selected: vec!["Allow".to_owned()],
                    custom: String::new(),
                },
                InteractionAnswer {
                    id: "q1".to_owned(),
                    selected: vec!["Deny".to_owned()],
                    custom: String::new(),
                },
            ],
        ];
        for answers in invalid_answers {
            let error = validate_decision(&data, &decision_request(answers))
                .expect_err("invalid fixed approval answer must be rejected");
            assert_eq!(error.code, "interaction_invalid");
        }

        let mut two_questions = data.clone();
        let mut second = two_questions.questions[0].clone();
        second.id = "q2".to_owned();
        two_questions.questions.push(second);
        let error = validate_decision(&two_questions, &decision_request(vec![answer("Allow", "")]))
            .expect_err("fixed approval with multiple questions must fail closed");
        assert_eq!(error.code, "interaction_invalid");
    }

    #[test]
    fn generic_question_and_approval_decisions_keep_existing_behavior() {
        let generic_multi = fixed_approval_data("int-generic", generic_question());
        let custom_only = decision_request(vec![answer_for("q-generic", "", "free-form answer")]);
        assert!(validate_decision(&generic_multi, &custom_only).is_ok());
        let multi_choice = decision_request(vec![InteractionAnswer {
            id: "q-generic".to_owned(),
            selected: vec!["A".to_owned(), "B".to_owned()],
            custom: String::new(),
        }]);
        assert!(validate_decision(&generic_multi, &multi_choice).is_ok());

        let mut legacy_approval = fixed_approval_data("int-legacy", generic_question());
        legacy_approval.kind = "approval".to_owned();
        legacy_approval.questions.clear();
        let allow = MobileInteractionDecisionRequest {
            request_id: "req-legacy".to_owned(),
            decision: "allow-once".to_owned(),
            answers: Vec::new(),
            timeout_ms: None,
        };
        assert!(validate_decision(&legacy_approval, &allow).is_ok());
    }

    #[tokio::test]
    async fn fixed_approval_ingests_lists_and_decides_without_pg() {
        let harness = Harness::new();
        harness.ingest_data(fixed_approval_data("int-fixed-2", approval_question()));
        harness.ingest_data(fixed_approval_data(
            "int-fixed-4",
            remember_approval_question(),
        ));
        harness.ingest_data(fixed_approval_data("int-generic", generic_question()));
        assert_eq!(harness.service.pending_count(), 3);

        let (status, listed) = harness.get("/v1/mobile/interactions").await;
        assert_eq!(status, StatusCode::OK, "list failed: {listed}");
        let items = listed["interactions"].as_array().expect("interactions");
        assert_eq!(items.len(), 3);
        let by_id = |id: &str| {
            items
                .iter()
                .find(|item| item["interactionId"] == id)
                .unwrap_or_else(|| panic!("missing interaction {id}"))
        };
        assert_eq!(by_id("int-fixed-2")["kind"], "question");
        assert_eq!(
            by_id("int-fixed-2")["questions"][0]["approval"],
            json!({"approve": "Allow", "reject": "Deny"})
        );
        assert_eq!(
            by_id("int-fixed-4")["questions"][0]["approval"]["remember"],
            json!({"approve": "Always allow", "reject": "Always deny"})
        );
        assert!(
            by_id("int-generic")["questions"][0]
                .get("approval")
                .is_none()
        );

        let (status, body) = harness
            .post_decision(
                "int-fixed-2",
                json!({
                    "requestId": "req-fixed-2",
                    "answers": [{"id": "q1", "selected": ["Deny"]}]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "decision failed: {body}");
        assert_eq!(
            body,
            json!({"accepted": true, "interactionId": "int-fixed-2"})
        );

        let sent = harness.transport.commands();
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0],
            json!({
                "interactionId": "int-fixed-2",
                "kind": "question",
                "workspaceId": WORKSPACE_ID,
                "answers": [{"id": "q1", "selected": ["Deny"]}]
            })
        );

        let (status, body) = harness
            .post_decision(
                "int-fixed-4",
                json!({
                    "requestId": "req-fixed-4",
                    "answers": [{"id": "q1", "selected": ["Always allow"]}]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "remember decision failed: {body}");
        assert_eq!(harness.transport.commands().len(), 2);

        harness.ingest_data(fixed_approval_data("int-fixed-reject", approval_question()));
        let rejected_bodies = [
            json!({"answers": []}),
            json!({"answers": [{"id": "q1", "selected": []}]}),
            json!({"answers": [{"id": "q1", "selected": [], "custom": "just do it"}]}),
            json!({"answers": [{"id": "q1", "selected": ["Allow", "Deny"]}]}),
            json!({"answers": [{"id": "q1", "selected": ["Allow"], "custom": "and more"}]}),
            json!({"answers": [{"id": "q1", "selected": ["Unknown label"]}]}),
            json!({"answers": [{"id": "wrong-id", "selected": ["Allow"]}]}),
            json!({"answers": [
                {"id": "q1", "selected": ["Allow"]},
                {"id": "q1", "selected": ["Deny"]}
            ]}),
        ];
        for (index, body) in rejected_bodies.into_iter().enumerate() {
            let mut request = body.as_object().expect("object").clone();
            request.insert(
                "requestId".to_owned(),
                Value::String(format!("req-invalid-{index}")),
            );
            let (status, body) = harness
                .post_decision("int-fixed-reject", Value::Object(request))
                .await;
            assert!(!status.is_success(), "unexpected success: {body}");
            assert_eq!(body["error"]["code"], "interaction_invalid");
            assert_eq!(
                harness.transport.commands().len(),
                2,
                "rejected decision {index} must not reach Connector"
            );
            assert_eq!(harness.service.pending_count(), 2);
        }

        let (status, body) = harness
            .post_decision(
                "int-fixed-reject",
                json!({
                    "requestId": "req-answer-unknown-field",
                    "answers": [{"id": "q1", "selected": ["Allow"], "unexpected": true}]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body: {body}");
        assert_eq!(body["error"]["code"], "invalid_request");
        assert_eq!(harness.transport.commands().len(), 2);

        // Failed attempts release their reservation, so a later valid choice still succeeds.
        let (status, body) = harness
            .post_decision(
                "int-fixed-reject",
                json!({
                    "requestId": "req-fixed-after-rejections",
                    "answers": [{"id": "q1", "selected": ["Allow"], "custom": ""}]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "valid retry failed: {body}");
        assert_eq!(harness.transport.commands().len(), 3);
        assert_eq!(
            harness.transport.commands()[2]["answers"],
            json!([{"id": "q1", "selected": ["Allow"]}])
        );

        // Generic question custom text and multi-select remain untouched.
        let (status, body) = harness
            .post_decision(
                "int-generic",
                json!({
                    "requestId": "req-generic",
                    "answers": [{"id": "q-generic", "selected": ["A", "B"], "custom": "note"}]
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "generic decision failed: {body}");
        harness.service.shutdown().await;
    }

    #[tokio::test]
    async fn malformed_approval_metadata_is_dropped_on_ingest() {
        let mut cases: Vec<Value> = Vec::new();

        let mut two_approvals = base_data_value("x", approval_question());
        two_approvals["questions"] = json!([approval_question(), approval_question()]);
        cases.push(two_approvals);

        let mut mixed_questions = base_data_value("x", approval_question());
        mixed_questions["questions"] = json!([generic_question(), approval_question()]);
        cases.push(mixed_questions);

        type QuestionMutation = Box<dyn Fn(&mut Value)>;
        let mutations: Vec<QuestionMutation> = vec![
            Box::new(|q| q["multiSelect"] = json!(true)),
            Box::new(|q| {
                q.as_object_mut().expect("question").remove("detail");
            }),
            Box::new(|q| q["detail"] = json!("")),
            Box::new(|q| q["detail"] = json!("   \n  ")),
            Box::new(|q| q["detail"] = json!("x".repeat(4097))),
            Box::new(|q| q["approval"]["approve"] = json!("")),
            Box::new(|q| q["approval"]["reject"] = json!("  ")),
            Box::new(|q| q["approval"]["approve"] = json!("x".repeat(513))),
            Box::new(|q| q["approval"]["reject"] = json!("bad\0label")),
            Box::new(|q| q["approval"]["reject"] = json!("Allow")),
            Box::new(|q| {
                q["approval"]["remember"] = json!({"approve": "Allow", "reject": "Always deny"});
            }),
            Box::new(|q| {
                q["approval"]["remember"] = json!({"approve": "Same", "reject": "Same"});
            }),
            Box::new(|q| q["options"] = json!([{"label": "Allow"}])),
            Box::new(|q| {
                q["options"] = json!([{"label": "Allow"}, {"label": "Deny"}, {"label": "Extra"}]);
            }),
            Box::new(|q| {
                q["options"] = json!([
                    {"label": "Allow"},
                    {"label": "Deny"},
                    {"label": "Extra 1"},
                    {"label": "Extra 2"}
                ]);
            }),
            Box::new(|q| q["options"] = json!([{"label": "Allow"}, {"label": "Different"}])),
            Box::new(|q| q["options"] = json!([{"label": "Allow"}, {"label": "Allow"}])),
            Box::new(|q| q["approval"]["subject"] = json!({"name": "Host subject"})),
            Box::new(|q| q["approval"]["display"] = json!({"question": {"en": "Allow?"}})),
            Box::new(|q| q["approval"]["icon"] = json!("https://example.test/icon.png")),
            Box::new(|q| q["approval"]["kind"] = json!("approval")),
            Box::new(|q| q["approval"]["remember"] = json!({"approve": "Always allow"})),
            Box::new(|q| {
                q["approval"]["remember"] = json!({"approve": "A", "reject": "R", "extra": 1});
            }),
            Box::new(|q| q["approval"] = json!({"approve": "Allow"})),
            Box::new(|q| {
                q["intent"] = json!({"kind": "approval", "approve": "Allow", "reject": "Deny"});
            }),
        ];
        for mutate in mutations {
            let mut question = approval_question();
            mutate(&mut question);
            cases.push(base_data_value("mutated", question));
        }

        let mut remember_short_options = remember_approval_question();
        remember_short_options["options"] = json!([{"label": "Allow"}, {"label": "Deny"}]);
        cases.push(base_data_value("remember-short", remember_short_options));

        let harness = Harness::new();
        for (index, mut data) in cases.into_iter().enumerate() {
            data["interactionId"] = json!(format!("int-malformed-{index}"));
            harness.ingest_value(&data);
        }
        let mut wrong_kind = fixed_approval_data("int-wrong-kind", approval_question());
        wrong_kind.kind = "approval".to_owned();
        harness.ingest_data(wrong_kind);

        assert_eq!(
            harness.service.pending_count(),
            0,
            "malformed approval projections must never enter pending store: {:?}",
            harness
                .service
                .admin_list()
                .into_iter()
                .map(|item| item.interaction_id)
                .collect::<Vec<_>>()
        );
        assert!(harness.service.admin_list().is_empty());

        // Option order is presentation-only; exact label set in different order is valid.
        let mut reordered = approval_question();
        reordered["options"] = json!([{"label": "Deny"}, {"label": "Allow"}]);
        harness.ingest_value(&base_data_value("int-reordered", reordered));
        assert_eq!(harness.service.pending_count(), 1);
        harness.service.shutdown().await;
    }

    #[tokio::test]
    async fn interaction_title_limit_counts_unicode_code_points() {
        let harness = Harness::new();
        let title_200 = "标".repeat(200);
        assert!(
            title_200.len() > 512,
            "200 CJK chars exceed 512 UTF-8 bytes"
        );

        let mut data_200 = fixed_approval_data("int-title-200", approval_question());
        data_200.title = title_200.clone();
        harness.ingest_data(data_200);

        let mut data_512 = fixed_approval_data("int-title-512", approval_question());
        data_512.title = "标".repeat(512);
        harness.ingest_data(data_512);

        let mut data_513 = fixed_approval_data("int-title-513", approval_question());
        data_513.title = "标".repeat(513);
        harness.ingest_data(data_513);

        assert_eq!(harness.service.pending_count(), 2);
        let listed = harness.service.admin_list();
        let ingested_200 = listed
            .iter()
            .find(|item| item.interaction_id == "int-title-200")
            .expect("200-code-point CJK title ingested");
        assert_eq!(ingested_200.title, title_200);
        assert!(
            listed
                .iter()
                .all(|item| item.interaction_id != "int-title-513"),
            "513-code-point title must still be rejected"
        );

        let (status, body) = harness
            .get("/v1/mobile/interactions?deviceId=dev-interactions")
            .await;
        assert_eq!(status, StatusCode::OK);
        let items = body["interactions"].as_array().expect("interactions");
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|item| item["title"] == title_200.as_str()));
        harness.service.shutdown().await;
    }

    #[tokio::test]
    async fn audience_reports_fixed_approval_capability_without_changing_watching_or_ttl() {
        let cases = [
            (
                false,
                true,
                true,
                json!({"watching": true, "ttlMs": 600000, "fixedApproval": true}),
            ),
            (
                false,
                true,
                false,
                json!({"watching": false, "ttlMs": 600000, "fixedApproval": true}),
            ),
            (
                false,
                false,
                true,
                json!({"watching": false, "fixedApproval": true}),
            ),
            (
                true,
                true,
                true,
                json!({"watching": false, "fixedApproval": true}),
            ),
        ];

        for (disabled, allow_bootstrap, allow_mobile, expected) in cases {
            let service = InteractionService::new(
                DurableCommandService::new(
                    Arc::new(MemoryIdempotencyStore {
                        records: Mutex::new(HashMap::new()),
                    }),
                    Arc::new(RecordingTransport::default()),
                ),
                Arc::new(ToggleAuthorizer {
                    allow_bootstrap,
                    allow_mobile,
                }),
                Arc::new(StubDeviceStore),
                Arc::new(StubMobileAuthStore {
                    actor: mobile_actor(),
                }),
                PromptRevocationGate::new(),
            );
            if disabled {
                service.set_policy(false, 600).await;
            }
            let response = service
                .audience(
                    &DeviceId::new(DEVICE_ID).expect("device id"),
                    &WorkspaceId::new(WORKSPACE_ID).expect("workspace id"),
                )
                .await
                .expect("audience result");
            assert_eq!(
                serde_json::to_value(&response).expect("audience json"),
                expected
            );
            service.shutdown().await;
        }
    }

    fn mobile_actor() -> MobileActor {
        let now = OffsetDateTime::now_utc();
        let user_id = UserId::new("user-interactions").expect("user id");
        MobileActor {
            device: MobileDevice {
                id: MobileDeviceId::new("mob-interactions").expect("mobile id"),
                user_id: user_id.clone(),
                device_name: "Phone".to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "1.0.0".to_owned(),
                status: "active".to_owned(),
                created_at: now,
                updated_at: now,
                last_seen_at: None,
                revoked_at: None,
            },
            user: MobileUser {
                id: user_id,
                email: "interactions@example.test".to_owned(),
                display_name: "User".to_owned(),
                role: Role::Member,
            },
        }
    }

    struct ToggleAuthorizer {
        allow_bootstrap: bool,
        allow_mobile: bool,
    }

    #[async_trait]
    impl EventAuthorizer for ToggleAuthorizer {
        async fn allow_read(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(false)
        }

        async fn effective_scopes(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Vec<Scope>, PromptAccessError> {
            Ok(Vec::new())
        }

        async fn allow_approve(
            &self,
            actor: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(match actor {
                CommandActor::Bootstrap => self.allow_bootstrap,
                CommandActor::Mobile(_) => self.allow_mobile,
            })
        }
    }

    fn answer(selected: &str, custom: &str) -> InteractionAnswer {
        answer_for("q1", selected, custom)
    }

    fn answer_for(id: &str, selected: &str, custom: &str) -> InteractionAnswer {
        InteractionAnswer {
            id: id.to_owned(),
            selected: if selected.is_empty() {
                Vec::new()
            } else {
                vec![selected.to_owned()]
            },
            custom: custom.to_owned(),
        }
    }

    fn answer_multi(selected: &[&str]) -> InteractionAnswer {
        InteractionAnswer {
            id: "q1".to_owned(),
            selected: selected.iter().map(|item| (*item).to_owned()).collect(),
            custom: String::new(),
        }
    }

    fn decision_request(answers: Vec<InteractionAnswer>) -> MobileInteractionDecisionRequest {
        MobileInteractionDecisionRequest {
            request_id: "req-test".to_owned(),
            decision: String::new(),
            answers,
            timeout_ms: None,
        }
    }

    fn approval_question() -> Value {
        json!({
            "id": "q1",
            "question": "Allow this permission?",
            "detail": "Scope detail required by DSH",
            "options": [{"label": "Allow"}, {"label": "Deny"}],
            "approval": {"approve": "Allow", "reject": "Deny"}
        })
    }

    fn remember_approval_question() -> Value {
        json!({
            "id": "q1",
            "question": "Allow this permission?",
            "detail": "Scope detail required by DSH",
            "options": [
                {"label": "Always deny"},
                {"label": "Deny"},
                {"label": "Allow"},
                {"label": "Always allow"}
            ],
            "approval": {
                "approve": "Allow",
                "reject": "Deny",
                "remember": {"approve": "Always allow", "reject": "Always deny"}
            }
        })
    }

    fn generic_question() -> Value {
        json!({
            "id": "q-generic",
            "question": "Pick options or type",
            "options": [{"label": "A"}, {"label": "B"}],
            "multiSelect": true
        })
    }

    fn base_data_value(interaction_id: &str, question: Value) -> Value {
        let now = OffsetDateTime::now_utc();
        json!({
            "interactionId": interaction_id,
            "kind": "question",
            "sessionId": SESSION_ID,
            "workspaceId": WORKSPACE_ID,
            "title": "Permission",
            "questions": [question],
            "createdAt": super::format_time(now),
            "expiresAt": super::format_time(now + time::Duration::minutes(5)),
        })
    }

    fn fixed_approval_data(interaction_id: &str, question: Value) -> InteractionRequestData {
        serde_json::from_value(base_data_value(interaction_id, question)).expect("request data")
    }

    struct MemoryIdempotencyStore {
        records: Mutex<HashMap<IdempotencyKey, IdempotencyRecord>>,
    }

    #[async_trait]
    impl IdempotencyStore for MemoryIdempotencyStore {
        async fn find(
            &self,
            key: &IdempotencyKey,
        ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
            Ok(self.records.lock().expect("records").get(key).cloned())
        }

        async fn complete(
            &self,
            record: &IdempotencyRecord,
        ) -> Result<Completion, IdempotencyStoreError> {
            let mut records = self.records.lock().expect("records");
            if records.contains_key(&record.key) {
                return Ok(Completion::AlreadyExists);
            }
            records.insert(record.key.clone(), record.clone());
            Ok(Completion::Completed)
        }
    }

    #[derive(Default)]
    struct RecordingTransport {
        sent: Mutex<Vec<Value>>,
    }

    impl RecordingTransport {
        fn commands(&self) -> Vec<Value> {
            self.sent.lock().expect("sent").clone()
        }
    }

    #[async_trait]
    impl CommandTransport for RecordingTransport {
        async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
            let Some(fence) = &command.submission_fence else {
                return Err(CommandFailure {
                    error: interaction_error("internal_error", "missing submission fence", false),
                    submission: Submission::NotSubmitted,
                });
            };
            let permit = fence.acquire().await.map_err(|error| CommandFailure {
                error,
                submission: Submission::NotSubmitted,
            })?;
            let params: Value =
                serde_json::from_slice(&command.params).expect("command params must be JSON");
            let interaction_id = params["interactionId"]
                .as_str()
                .expect("interactionId")
                .to_owned();
            self.sent.lock().expect("sent").push(params);
            drop(permit);
            Ok(serde_json::to_vec(&json!({
                "accepted": true,
                "interactionId": interaction_id,
            }))
            .expect("result json"))
        }
    }

    struct AllowApproveAuthorizer;

    #[async_trait]
    impl EventAuthorizer for AllowApproveAuthorizer {
        async fn allow_read(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(true)
        }

        async fn effective_scopes(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Vec<Scope>, PromptAccessError> {
            Ok(vec![Scope::Approve])
        }

        async fn allow_approve(
            &self,
            _: &CommandActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            Ok(true)
        }
    }

    struct StubDeviceStore;

    #[async_trait]
    impl DeviceStore for StubDeviceStore {
        async fn authenticate(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(None)
        }

        async fn revalidate(
            &self,
            _: &DeviceId,
            _: &str,
        ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
            Ok(None)
        }

        async fn mark_offline(
            &self,
            _: &DeviceId,
            _: OffsetDateTime,
        ) -> Result<(), DeviceStoreError> {
            Ok(())
        }

        async fn revoke(&self, _: &DeviceId, _: OffsetDateTime) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }

        async fn revoke_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: OffsetDateTime,
        ) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }

        async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
            Ok(Vec::new())
        }

        async fn rename(
            &self,
            _: &DeviceId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }

        async fn rename_for_owner(
            &self,
            _: &DeviceId,
            _: &UserId,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<AdminDevice>, DeviceStoreError> {
            Ok(None)
        }

        async fn delete(&self, _: &DeviceId) -> Result<bool, DeviceStoreError> {
            Ok(false)
        }

        async fn workspace_names(
            &self,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<Option<(String, String)>, DeviceStoreError> {
            Ok(Some(("Desktop".to_owned(), "Workspace".to_owned())))
        }
    }

    struct StubMobileAuthStore {
        actor: MobileActor,
    }

    #[async_trait]
    impl MobileAuthStore for StubMobileAuthStore {
        async fn user_for_login(
            &self,
            _: &str,
        ) -> Result<Option<MobileLoginUser>, MobileStoreError> {
            Ok(None)
        }

        async fn register_device(
            &self,
            _: &MobileDevice,
            _: &MobileCredential,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            Ok(None)
        }

        async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(vec![self.actor.device.clone()])
        }

        async fn list_devices_for_user(
            &self,
            _: &UserId,
        ) -> Result<Vec<MobileDevice>, MobileStoreError> {
            Ok(vec![self.actor.device.clone()])
        }

        async fn authenticate_access(
            &self,
            _: &str,
            _: OffsetDateTime,
        ) -> Result<Option<MobileActor>, MobileStoreError> {
            Ok(Some(self.actor.clone()))
        }

        async fn rotate_refresh(
            &self,
            _: &str,
            _: &MobileCredential,
            _: Duration,
            _: OffsetDateTime,
        ) -> Result<Option<RefreshRotation>, MobileStoreError> {
            Ok(None)
        }

        async fn revoke_device(
            &self,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }

        async fn revoke_device_for_user(
            &self,
            _: &UserId,
            _: &MobileDeviceId,
            _: OffsetDateTime,
        ) -> Result<bool, MobileStoreError> {
            Ok(false)
        }
    }

    struct Harness {
        service: InteractionService,
        router: Router,
        transport: Arc<RecordingTransport>,
    }

    impl Harness {
        fn new() -> Self {
            let now = OffsetDateTime::now_utc();
            let user_id = UserId::new("user-interactions").expect("user id");
            let actor = MobileActor {
                device: MobileDevice {
                    id: MobileDeviceId::new("mob-interactions").expect("mobile id"),
                    user_id: user_id.clone(),
                    device_name: "Phone".to_owned(),
                    platform: MobilePlatform::Ios,
                    app_version: "1.0.0".to_owned(),
                    status: "active".to_owned(),
                    created_at: now,
                    updated_at: now,
                    last_seen_at: None,
                    revoked_at: None,
                },
                user: MobileUser {
                    id: user_id,
                    email: "interactions@example.test".to_owned(),
                    display_name: "User".to_owned(),
                    role: Role::Member,
                },
            };
            let mobile_store = Arc::new(StubMobileAuthStore { actor });
            let transport = Arc::new(RecordingTransport::default());
            let commands = DurableCommandService::new(
                Arc::new(MemoryIdempotencyStore {
                    records: Mutex::new(HashMap::new()),
                }),
                transport.clone(),
            );
            let service = InteractionService::new(
                commands,
                Arc::new(AllowApproveAuthorizer),
                Arc::new(StubDeviceStore),
                mobile_store.clone(),
                PromptRevocationGate::new(),
            );
            let router = service.router(MobileAuthService::new(mobile_store));
            Self {
                service,
                router,
                transport,
            }
        }

        fn ingest_value(&self, data: &Value) {
            let now = OffsetDateTime::now_utc();
            let rfc = time::format_description::well_known::Rfc3339;
            self.service.ingest(&EventFrame {
                v: 1,
                kind_envelope: "event".to_owned(),
                event_id: format!(
                    "evt-{}",
                    data["interactionId"].as_str().unwrap_or("unknown")
                ),
                device_id: DEVICE_ID.to_owned(),
                session_id: SESSION_ID.to_owned(),
                workspace_id: None,
                seq: None,
                kind: "interaction.request".to_owned(),
                occurred_at: now.format(&rfc).expect("time"),
                data: serde_json::value::RawValue::from_string(data.to_string()).expect("raw data"),
            });
        }

        fn ingest_data(&self, data: InteractionRequestData) {
            self.ingest_value(&serde_json::to_value(data).expect("serialize data"));
        }

        async fn get(&self, uri: &str) -> (StatusCode, Value) {
            let request = Request::builder()
                .method("GET")
                .uri(uri)
                .header("Authorization", "Bearer test-token")
                .body(Body::empty())
                .expect("request");
            self.send(request).await
        }

        async fn post_decision(&self, interaction_id: &str, body: Value) -> (StatusCode, Value) {
            let request = Request::builder()
                .method("POST")
                .uri(format!("/v1/mobile/interactions/{interaction_id}/decision"))
                .header("Authorization", "Bearer test-token")
                .header("Content-Type", "application/json")
                .body(Body::from(body.to_string()))
                .expect("request");
            self.send(request).await
        }

        async fn send(&self, request: Request<Body>) -> (StatusCode, Value) {
            let response = self
                .router
                .clone()
                .oneshot(request)
                .await
                .expect("router response");
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024)
                .await
                .expect("response body");
            let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            (status, value)
        }
    }
}
