use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, RawQuery, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::Response,
    routing::{get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use dsh_connect_app::{
    AdminService, AuditEntry, CommandEnvelope, CommandTransportProvider, MobileActor,
    MobileAuthService, PromptRevocationGate, RevocationRegistry, SpeechAuthorizer,
    StoredCommandError, SubmissionFence, SubmissionPermit, mobile_wire_request_id,
    restore_mobile_request_id,
};
use dsh_connect_domain::{CommandMethod, DeviceId, MobileDeviceId, RequestId, UserId, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, ApiErrorResponse, MobileSpeechAsrCancelRequest, MobileSpeechAsrChunkRequest,
    MobileSpeechAsrChunkResponse, MobileSpeechAsrFinishRequest, MobileSpeechAsrStartRequest,
    MobileSpeechAsrStartResponse, MobileSpeechAsrTranscript, MobileSpeechCatalogResponse,
    MobileSpeechTtsNextRequest, MobileSpeechTtsNextResponse, MobileSpeechTtsStartRequest,
    MobileSpeechTtsStartResponse, MobileSpeechTtsStopRequest, SpeechAsrCancelParams,
    SpeechAsrChunkParams, SpeechAsrFinishParams, SpeechAsrStartParams, SpeechCatalogParams,
    SpeechTtsNextParams, SpeechTtsStartParams, SpeechTtsStopParams, VERSION_V1,
};
use serde::Serialize;
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::{sync::watch, task::AbortHandle};
use tokio_util::task::TaskTracker;

use crate::source_ip::ClientIp;

const BODY_LIMIT: usize = 64 * 1024;
const MAX_CHUNK_BYTES: usize = 16 * 1024;
const MAX_FRAME_BYTES: usize = 24 * 1024;
const MAX_OPERATIONS: usize = 1024;
const MAX_OPERATION_HISTORY: usize = 2 * MAX_OPERATIONS;
const OPERATION_IDLE: Duration = Duration::from_secs(20 * 60);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const SPEECH_TIMEOUT: Duration = Duration::from_secs(120);
const TTS_BUFFER_BYTES: usize = 256 * 1024;
const TTS_BUFFER_BATCHES: usize = 32;
const TTS_REPLAYS: usize = 16;
const TTS_REPLAY_HISTORY: usize = 1000;

/// Mobile native-speech relay with bounded, server-side TTS look-ahead.
///
/// ASR audio and TTS PCM remain transient. Every Host operation is bound to the
/// authenticated mobile login, and every paid submission rechecks `speech` under
/// the shared revocation gate.
#[derive(Clone)]
pub struct SpeechService {
    inner: Arc<Inner>,
}

struct Inner {
    transports: Arc<dyn CommandTransportProvider>,
    authorizer: Arc<dyn SpeechAuthorizer>,
    events: RevocationRegistry,
    gate: PromptRevocationGate,
    operations: Mutex<HashMap<OperationKey, RegisteredOperation>>,
    tasks: TaskTracker,
    accepting: AtomicBool,
    audit: OnceLock<AdminService>,
}

struct RegisteredOperation {
    operation: Arc<Operation>,
    updated_at: OffsetDateTime,
    revocation_watcher: Option<AbortHandle>,
    completed: bool,
}

struct Operation {
    kind: SpeechKind,
    id: String,
    user_id: UserId,
    mobile_device_id: MobileDeviceId,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
    playback: Option<Arc<Playback>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum SpeechKind {
    Asr,
    Tts,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct OperationKey {
    kind: SpeechKind,
    id: String,
}

struct Playback {
    worker: Mutex<Option<AbortHandle>>,
    client_lock: tokio::sync::Mutex<()>,
    state: Mutex<PlaybackState>,
    changed: watch::Sender<u64>,
}

#[derive(Default)]
struct PlaybackState {
    batches: VecDeque<BufferedBatch>,
    buffered_bytes: usize,
    finished: bool,
    final_segment_index: i64,
    closed: bool,
    failure: Option<StoredCommandError>,
    next_replays: HashMap<String, CachedNext>,
    replay_order: VecDeque<String>,
    next_history: HashMap<String, i64>,
    history_order: VecDeque<String>,
}

struct BufferedBatch {
    frames: VecDeque<BufferedFrame>,
    done: bool,
    segment_index: i64,
}

struct BufferedFrame {
    encoded: String,
    bytes: usize,
}

#[derive(Clone)]
struct CachedNext {
    max_frames: i64,
    result: Result<MobileSpeechTtsNextResponse, StoredCommandError>,
}

impl SpeechService {
    pub fn new(
        transports: Arc<dyn CommandTransportProvider>,
        authorizer: Arc<dyn SpeechAuthorizer>,
        events: RevocationRegistry,
        gate: PromptRevocationGate,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                transports,
                authorizer,
                events,
                gate,
                operations: Mutex::new(HashMap::new()),
                tasks: TaskTracker::new(),
                accepting: AtomicBool::new(true),
                audit: OnceLock::new(),
            }),
        }
    }

    pub fn with_audit(self, admin: AdminService) -> Self {
        let _ = self.inner.audit.set(admin);
        self
    }

    pub async fn revoke_user(&self, user_id: &UserId) {
        self.inner.revoke_user(user_id).await;
    }

    pub async fn revoke_device(&self, device_id: &DeviceId) {
        self.inner.revoke_device(device_id).await;
    }

    pub fn router(&self, auth: MobileAuthService) -> Router {
        Router::new()
            .route(
                "/v1/mobile/devices/{deviceId}/speech/catalog",
                get(speech_catalog),
            )
            .route("/v1/mobile/speech/asr/start", post(asr_start))
            .route("/v1/mobile/speech/asr/chunk", post(asr_chunk))
            .route("/v1/mobile/speech/asr/finish", post(asr_finish))
            .route("/v1/mobile/speech/asr/cancel", post(asr_cancel))
            .route("/v1/mobile/speech/tts/start", post(tts_start))
            .route("/v1/mobile/speech/tts/next", post(tts_next))
            .route("/v1/mobile/speech/tts/stop", post(tts_stop))
            .layer(DefaultBodyLimit::max(BODY_LIMIT))
            .with_state((self.clone(), auth))
    }

    /// Drains paid Host work before the Connector Hub is closed.
    pub async fn shutdown(&self) {
        self.inner.accepting.store(false, Ordering::SeqCst);
        let operations = {
            let mut registered = lock(&self.inner.operations);
            registered
                .drain()
                .map(|(_, entry)| entry)
                .collect::<Vec<_>>()
        };
        for entry in operations {
            if let Some(watcher) = entry.revocation_watcher {
                watcher.abort();
            }
            self.inner.abort_operation(&entry.operation);
            if entry.completed {
                continue;
            }
            let inner = self.inner.clone();
            self.inner.tasks.spawn(async move {
                let _ = inner.cleanup(entry.operation).await;
            });
        }
        self.inner.tasks.close();
        self.inner.tasks.wait().await;
    }

    async fn catalog(
        &self,
        actor: &MobileActor,
        device_id: DeviceId,
        workspace_id: WorkspaceId,
    ) -> Result<MobileSpeechCatalogResponse, StoredCommandError> {
        let owner_id = speech_owner_key(&actor.user.id, &actor.device.id);
        let params = SpeechCatalogParams {
            workspace_id: workspace_id.as_str().to_owned(),
            owner_id,
        };
        let request_id = random_request_id("req_")?;
        let raw = self
            .inner
            .execute(
                actor,
                CommandMethod::SpeechCatalog,
                &device_id,
                &workspace_id,
                &request_id,
                &params,
                COMMAND_TIMEOUT,
                None,
            )
            .await?;
        let catalog: MobileSpeechCatalogResponse = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned an invalid speech catalog"))?;
        if !valid_catalog(&catalog) {
            return Err(internal_error("desktop returned an invalid speech catalog"));
        }
        Ok(catalog)
    }

    async fn start_asr(
        &self,
        actor: &MobileActor,
        request: MobileSpeechAsrStartRequest,
    ) -> Result<MobileSpeechAsrStartResponse, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        let request_id = valid_request_id(&request.request_id)?;
        if request
            .language
            .as_deref()
            .is_some_and(|value| !valid_text(value, 32))
        {
            return Err(invalid_request(
                "deviceId, workspaceId, requestId and language are invalid",
            ));
        }
        let params = SpeechAsrStartParams {
            workspace_id: workspace_id.as_str().to_owned(),
            owner_id: speech_owner_key(&actor.user.id, &actor.device.id),
            language: request.language,
        };
        let raw = self
            .inner
            .execute(
                actor,
                CommandMethod::SpeechAsrStart,
                &device_id,
                &workspace_id,
                &request_id,
                &params,
                COMMAND_TIMEOUT,
                None,
            )
            .await?;
        let started: MobileSpeechAsrStartResponse = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned invalid speech upload limits"))?;
        if !valid_id(&started.upload_id)
            || !(1..=MAX_CHUNK_BYTES as i64).contains(&started.max_chunk_bytes)
            || started.max_pcm_bytes < 1
            || !started.max_duration_seconds.is_finite()
            || started.max_duration_seconds <= 0.0
            || started.max_duration_seconds > 3600.0
        {
            return Err(internal_error(
                "desktop returned invalid speech upload limits",
            ));
        }
        self.inner
            .register_operation(
                actor,
                SpeechKind::Asr,
                started.upload_id.clone(),
                device_id,
                workspace_id,
                None,
            )
            .await?;
        Ok(started)
    }

    async fn chunk_asr(
        &self,
        actor: &MobileActor,
        request: MobileSpeechAsrChunkRequest,
    ) -> Result<MobileSpeechAsrChunkResponse, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        if !valid_id(&request.upload_id)
            || !(0..=10000).contains(&request.seq)
            || decode_audio(&request.audio_base64, MAX_CHUNK_BYTES).is_none()
        {
            return Err(invalid_request(
                "speech chunk identity, sequence or audio is invalid",
            ));
        }
        let operation = self.inner.owned_operation(
            actor,
            SpeechKind::Asr,
            &request.upload_id,
            &device_id,
            &workspace_id,
        )?;
        if self.inner.operation_completed(&operation) {
            return Err(speech_error(
                "speech_upload_not_found",
                "The speech upload is no longer active",
                false,
            ));
        }
        let params = SpeechAsrChunkParams {
            workspace_id: workspace_id.as_str().to_owned(),
            owner_id: speech_owner_key(&actor.user.id, &actor.device.id),
            upload_id: request.upload_id,
            seq: request.seq,
            audio_base64: request.audio_base64,
        };
        let request_id = random_request_id("req_")?;
        let raw = self
            .inner
            .execute(
                actor,
                CommandMethod::SpeechAsrChunk,
                &device_id,
                &workspace_id,
                &request_id,
                &params,
                COMMAND_TIMEOUT,
                Some(operation),
            )
            .await?;
        let accepted: MobileSpeechAsrChunkResponse =
            serde_json::from_slice(&raw).map_err(|_| {
                internal_error("desktop returned an invalid speech chunk acknowledgement")
            })?;
        if !accepted.accepted
            || accepted.next_seq < request.seq.saturating_add(1)
            || accepted.buffered_bytes < 0
        {
            return Err(internal_error(
                "desktop returned an invalid speech chunk acknowledgement",
            ));
        }
        Ok(accepted)
    }

    async fn finish_asr(
        &self,
        actor: &MobileActor,
        request: MobileSpeechAsrFinishRequest,
    ) -> Result<MobileSpeechAsrTranscript, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        let request_id = valid_request_id(&request.request_id)?;
        if !valid_id(&request.upload_id) {
            return Err(invalid_request(
                "deviceId, workspaceId, uploadId and requestId are required",
            ));
        }
        let operation = self.inner.owned_operation(
            actor,
            SpeechKind::Asr,
            &request.upload_id,
            &device_id,
            &workspace_id,
        )?;
        let upload_id = request.upload_id;
        let params = SpeechAsrFinishParams {
            workspace_id: workspace_id.as_str().to_owned(),
            owner_id: speech_owner_key(&actor.user.id, &actor.device.id),
            upload_id: upload_id.clone(),
        };
        let result = async {
            let raw = self
                .inner
                .execute(
                    actor,
                    CommandMethod::SpeechAsrFinish,
                    &device_id,
                    &workspace_id,
                    &request_id,
                    &params,
                    SPEECH_TIMEOUT,
                    Some(operation.clone()),
                )
                .await?;
            let transcript: MobileSpeechAsrTranscript = serde_json::from_slice(&raw)
                .map_err(|_| internal_error("desktop returned an invalid speech transcript"))?;
            if transcript.upload_id != upload_id
                || transcript.text.len() > 64 * 1024
                || !transcript.audio_seconds.is_finite()
                || !transcript.inference_seconds.is_finite()
                || transcript.audio_seconds < 0.0
                || transcript.inference_seconds < 0.0
            {
                return Err(internal_error(
                    "desktop returned an invalid speech transcript",
                ));
            }
            Ok(transcript)
        }
        .await;
        self.inner.complete_operation(&operation);
        if result.is_err() {
            // Connector normally deletes failed uploads too. A pre-flight error
            // (for example empty audio) may leave one behind, so clean up both cases.
            self.inner.spawn_cleanup(operation);
        }
        result
    }

    async fn cancel_asr(
        &self,
        actor: &MobileActor,
        request: MobileSpeechAsrCancelRequest,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        if !valid_id(&request.upload_id) {
            return Err(invalid_request(
                "deviceId, workspaceId and uploadId are required",
            ));
        }
        let Some(operation) = self.inner.take_owned_operation(
            actor,
            SpeechKind::Asr,
            &request.upload_id,
            &device_id,
            &workspace_id,
        ) else {
            return cleanup_response(SpeechKind::Asr, true);
        };
        match self.inner.cleanup(operation).await {
            Ok(raw) => Ok(raw),
            Err(error) if matches!(error.code.as_str(), "device_offline" | "command_timeout") => {
                cleanup_response(SpeechKind::Asr, true)
            }
            Err(error) => Err(error),
        }
    }

    async fn start_tts(
        &self,
        actor: &MobileActor,
        request: MobileSpeechTtsStartRequest,
    ) -> Result<MobileSpeechTtsStartResponse, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        let request_id = valid_request_id(&request.request_id)?;
        if !valid_id(&request.session_id) || !valid_id(&request.message_id) {
            return Err(invalid_request("speech target and requestId are required"));
        }
        let params = SpeechTtsStartParams {
            workspace_id: workspace_id.as_str().to_owned(),
            owner_id: speech_owner_key(&actor.user.id, &actor.device.id),
            session_id: request.session_id,
            message_id: request.message_id,
        };
        let raw = self
            .inner
            .execute(
                actor,
                CommandMethod::SpeechTtsStart,
                &device_id,
                &workspace_id,
                &request_id,
                &params,
                SPEECH_TIMEOUT,
                None,
            )
            .await?;
        let started: MobileSpeechTtsStartResponse = serde_json::from_slice(&raw)
            .map_err(|_| internal_error("desktop returned an invalid speech playback"))?;
        if !valid_id(&started.playback_id)
            || !(8000..=192000).contains(&started.sample_rate)
            || !(1..=10000).contains(&started.segment_count)
            || started.dispatch_below_ms < 0
            || !valid_text(&started.voice, 128)
        {
            return Err(internal_error(
                "desktop returned an invalid speech playback",
            ));
        }
        let (changed, _) = watch::channel(0_u64);
        let playback = Arc::new(Playback {
            worker: Mutex::new(None),
            client_lock: tokio::sync::Mutex::new(()),
            state: Mutex::new(PlaybackState::default()),
            changed,
        });
        self.inner
            .register_operation(
                actor,
                SpeechKind::Tts,
                started.playback_id.clone(),
                device_id,
                workspace_id,
                Some(playback),
            )
            .await?;
        Ok(started)
    }

    async fn next_tts(
        &self,
        actor: &MobileActor,
        request: MobileSpeechTtsNextRequest,
    ) -> Result<MobileSpeechTtsNextResponse, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        let request_id = valid_request_id(&request.request_id)?;
        if !valid_id(&request.playback_id)
            || request
                .max_frames
                .is_some_and(|value| !(0..=2).contains(&value))
        {
            return Err(invalid_request(
                "speech playback identity or frame limit is invalid",
            ));
        }
        let max_frames = request.max_frames.filter(|value| *value > 0).unwrap_or(1);
        let operation = self.inner.owned_operation(
            actor,
            SpeechKind::Tts,
            &request.playback_id,
            &device_id,
            &workspace_id,
        )?;
        let playback = operation
            .playback
            .clone()
            .ok_or_else(|| internal_error("speech playback state is unavailable"))?;
        let _client = playback.client_lock.lock().await;
        let cached = lock(&playback.state)
            .next_replays
            .get(request_id.as_str())
            .cloned();
        if let Some(cached) = cached {
            let _delivery = self.inner.delivery_permit(actor, &operation).await?;
            if cached.max_frames != max_frames {
                return Err(speech_error(
                    "idempotency_conflict",
                    "requestId was already used with different speech input",
                    false,
                ));
            }
            return cached.result;
        }
        if lock(&playback.state)
            .next_history
            .contains_key(request_id.as_str())
        {
            // The response body may have left the small audio cache, but an old
            // request ID must never consume a newer frame or change its parameters.
            return Err(speech_error(
                "idempotency_conflict",
                "requestId replay is no longer buffered; restart the speech pull",
                false,
            ));
        }
        let mut changed = playback.changed.subscribe();
        let result = loop {
            let delivery = self.inner.delivery_permit(actor, &operation).await?;
            let next = {
                let mut state = lock(&playback.state);
                if !state.batches.is_empty() {
                    let next = pop_frames(&mut state, max_frames);
                    bump(&playback, &mut state);
                    Some(Ok(next))
                } else if let Some(error) = &state.failure {
                    Some(Err(error.clone()))
                } else if state.closed {
                    Some(Err(speech_error(
                        "speech_cancelled",
                        "Speech playback was cancelled",
                        false,
                    )))
                } else if state.finished {
                    Some(Ok(MobileSpeechTtsNextResponse {
                        frames: Vec::new(),
                        done: true,
                        segment_index: state.final_segment_index,
                    }))
                } else {
                    None
                }
            };
            drop(delivery);
            if let Some(result) = next {
                break result;
            }
            if changed.changed().await.is_err() {
                break Err(speech_error(
                    "speech_cancelled",
                    "Speech playback was cancelled",
                    false,
                ));
            }
        };
        remember_next(&playback, request_id, max_frames, result.clone());
        if result.as_ref().is_ok_and(|next| next.done) {
            self.inner.complete_operation(&operation);
        }
        result
    }

    async fn stop_tts(
        &self,
        actor: &MobileActor,
        request: MobileSpeechTtsStopRequest,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let device_id = valid_device_id(&request.device_id)?;
        let workspace_id = valid_workspace_id(&request.workspace_id)?;
        if !valid_id(&request.playback_id) {
            return Err(invalid_request(
                "deviceId, workspaceId and playbackId are required",
            ));
        }
        let Some(operation) = self.inner.take_owned_operation(
            actor,
            SpeechKind::Tts,
            &request.playback_id,
            &device_id,
            &workspace_id,
        ) else {
            return cleanup_response(SpeechKind::Tts, true);
        };
        match self.inner.cleanup(operation).await {
            Ok(raw) => Ok(raw),
            Err(error) if matches!(error.code.as_str(), "device_offline" | "command_timeout") => {
                cleanup_response(SpeechKind::Tts, true)
            }
            Err(error) => Err(error),
        }
    }
}

impl Inner {
    async fn delivery_permit(
        &self,
        actor: &MobileActor,
        operation: &Arc<Operation>,
    ) -> Result<tokio::sync::OwnedRwLockReadGuard<()>, StoredCommandError> {
        let guard = self.gate.lock_submission().await;
        self.authorize(actor, &operation.device_id, &operation.workspace_id)
            .await?;
        let key = OperationKey {
            kind: operation.kind,
            id: operation.id.clone(),
        };
        let current = lock(&self.operations)
            .get(&key)
            .is_some_and(|entry| Arc::ptr_eq(&entry.operation, operation));
        if !current {
            return Err(operation_owner_error(operation.kind));
        }
        Ok(guard)
    }

    async fn authorize(
        &self,
        actor: &MobileActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<(), StoredCommandError> {
        let allowed = self
            .authorizer
            .allow_speech(actor, device_id, workspace_id)
            .await
            .map_err(|_| speech_error("internal_error", "could not authorize speech", true))?;
        if !allowed {
            return Err(speech_error(
                "forbidden",
                "speech is not authorized for this desktop and workspace",
                false,
            ));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute(
        self: &Arc<Self>,
        actor: &MobileActor,
        method: CommandMethod,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        request_id: &RequestId,
        params: &impl Serialize,
        timeout: Duration,
        operation: Option<Arc<Operation>>,
    ) -> Result<Vec<u8>, StoredCommandError> {
        self.authorize(actor, device_id, workspace_id).await?;
        self.execute_fenced(
            actor,
            method,
            device_id,
            workspace_id,
            request_id,
            params,
            timeout,
            operation,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_fenced(
        self: &Arc<Self>,
        actor: &MobileActor,
        method: CommandMethod,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
        request_id: &RequestId,
        params: &impl Serialize,
        timeout: Duration,
        operation: Option<Arc<Operation>>,
    ) -> Result<Vec<u8>, StoredCommandError> {
        let params = encode_params(params)?;
        let transport = self.transports.transport_for(device_id).ok_or_else(|| {
            let mut error = speech_error("device_offline", "desktop Connector is offline", true);
            error.details = Some(br#"{"submitted":false}"#.to_vec());
            error
        })?;
        let fence = Arc::new(SpeechSubmissionFence {
            inner: self.clone(),
            actor: actor.clone(),
            device_id: device_id.clone(),
            workspace_id: workspace_id.clone(),
            operation,
        });
        let raw = transport
            .execute(CommandEnvelope {
                wire_request_id: mobile_wire_request_id(Some(&actor.user.id), request_id),
                method,
                device_id: device_id.clone(),
                params,
                timeout,
                submission_fence: Some(fence),
            })
            .await
            .map_err(|failure| failure.error)?;
        Ok(restore_mobile_request_id(
            raw,
            Some(&actor.user.id),
            request_id,
        ))
    }

    async fn register_operation(
        self: &Arc<Self>,
        actor: &MobileActor,
        kind: SpeechKind,
        id: String,
        device_id: DeviceId,
        workspace_id: WorkspaceId,
        playback: Option<Arc<Playback>>,
    ) -> Result<Arc<Operation>, StoredCommandError> {
        for expired in self.prune_operations() {
            self.spawn_cleanup(expired);
        }
        let operation = Arc::new(Operation {
            kind,
            id: id.clone(),
            user_id: actor.user.id.clone(),
            mobile_device_id: actor.device.id.clone(),
            device_id: device_id.clone(),
            workspace_id: workspace_id.clone(),
            playback,
        });
        let key = OperationKey { kind, id };
        let existing = lock(&self.operations)
            .get(&key)
            .map(|entry| entry.operation.clone());
        if let Some(existing) = existing {
            if operation_matches(&existing, actor, &device_id, &workspace_id) {
                // Connector replays a paid start with the same operation ID. Reuse
                // the registered playback (and its single prefetch loop), never replace
                // it and strand the old worker or revocation watcher. The start may
                // have completed after a concurrent logout, so revalidate first.
                self.authorize(actor, &device_id, &workspace_id).await?;
                return Ok(existing);
            }
            return Err(speech_error(
                "conflict",
                "speech operation identity is already registered",
                false,
            ));
        }
        let subscription = self.events.subscribe(dsh_connect_app::MobileEventIdentity {
            user_id: actor.user.id.clone(),
            mobile_device_id: actor.device.id.clone(),
            device_id: device_id.clone(),
        });
        let Some(mut subscription) = subscription else {
            let _ = self.cleanup(operation).await;
            return Err(speech_error(
                "internal_error",
                "speech operation registry is shutting down",
                true,
            ));
        };
        let registered = {
            let mut operations = lock(&self.operations);
            let active = operations.values().filter(|entry| !entry.completed).count();
            if operations.contains_key(&key)
                || !self.accepting.load(Ordering::SeqCst)
                || active >= MAX_OPERATIONS
            {
                false
            } else {
                let watcher_inner = self.clone();
                let watcher_key = key.clone();
                let watcher_operation = operation.clone();
                let watcher = self.tasks.spawn(async move {
                    let _ = subscription.wait_closed().await;
                    if let Some(operation) = watcher_inner.remove_operation(
                        &watcher_key,
                        Some(&watcher_operation),
                        false,
                    ) {
                        let _ = watcher_inner.cleanup(operation).await;
                    }
                });
                operations.insert(
                    key.clone(),
                    RegisteredOperation {
                        operation: operation.clone(),
                        updated_at: OffsetDateTime::now_utc(),
                        revocation_watcher: Some(watcher.abort_handle()),
                        completed: false,
                    },
                );
                true
            }
        };
        if !registered {
            let existing = lock(&self.operations)
                .get(&key)
                .map(|entry| entry.operation.clone());
            if let Some(existing) = existing {
                if operation_matches(&existing, actor, &device_id, &workspace_id) {
                    self.authorize(actor, &device_id, &workspace_id).await?;
                    return Ok(existing);
                }
                return Err(speech_error(
                    "conflict",
                    "speech operation identity is already registered",
                    false,
                ));
            }
            let _ = self.cleanup(operation).await;
            return Err(speech_error(
                "rate_limited",
                "too many active speech operations",
                true,
            ));
        }

        if let Err(error) = self.authorize(actor, &device_id, &workspace_id).await {
            if let Some(operation) = self.remove_operation(&key, Some(&operation), true) {
                let _ = self.cleanup(operation).await;
            }
            return Err(error);
        }
        if kind == SpeechKind::Tts
            && let Some(playback) = &operation.playback
        {
            let operations = lock(&self.operations);
            let current = operations
                .get(&key)
                .is_some_and(|entry| Arc::ptr_eq(&entry.operation, &operation));
            if current && self.accepting.load(Ordering::SeqCst) {
                let worker_inner = self.clone();
                let worker_operation = operation.clone();
                let worker_playback = playback.clone();
                let worker = self.tasks.spawn(async move {
                    worker_inner
                        .prefetch(worker_operation, worker_playback)
                        .await;
                });
                *lock(&playback.worker) = Some(worker.abort_handle());
            }
        }
        Ok(operation)
    }

    async fn prefetch(self: Arc<Self>, operation: Arc<Operation>, playback: Arc<Playback>) {
        let actor = operation_actor(&operation);
        loop {
            let should_wait = {
                let changed = playback.changed.subscribe();
                let state = lock(&playback.state);
                if state.finished || state.closed || state.failure.is_some() {
                    return;
                }
                // Subscribe before checking state so a buffer-change notification
                // cannot be lost after the short std-mutex critical section.
                (state.buffered_bytes >= TTS_BUFFER_BYTES.saturating_sub(MAX_FRAME_BYTES)
                    || state.batches.len() >= TTS_BUFFER_BATCHES)
                    .then_some(changed)
            };
            if let Some(mut changed) = should_wait {
                if changed.changed().await.is_err() {
                    return;
                }
                continue;
            }
            let request_id = match random_request_id("req_speech_prefetch_") {
                Ok(request_id) => request_id,
                Err(error) => {
                    self.fail_playback(&operation, &playback, error);
                    return;
                }
            };
            let params = SpeechTtsNextParams {
                workspace_id: operation.workspace_id.as_str().to_owned(),
                owner_id: speech_owner_key(&operation.user_id, &operation.mobile_device_id),
                playback_id: operation.id.clone(),
                // A Host frame may already use the full 24 KiB response budget.
                // Prefetch singly and coalesce only within that budget at delivery.
                max_frames: Some(1),
            };
            let result = self
                .execute_fenced(
                    &actor,
                    CommandMethod::SpeechTtsNext,
                    &operation.device_id,
                    &operation.workspace_id,
                    &request_id,
                    &params,
                    SPEECH_TIMEOUT,
                    Some(operation.clone()),
                )
                .await;
            let next = match result {
                Ok(raw) => match decode_next(&raw) {
                    Ok(next) => next,
                    Err(error) => {
                        self.fail_playback(&operation, &playback, error);
                        return;
                    }
                },
                Err(error) => {
                    self.fail_playback(&operation, &playback, error);
                    return;
                }
            };
            let Some(batch) = buffered_batch(next) else {
                self.fail_playback(
                    &operation,
                    &playback,
                    internal_error("desktop returned invalid speech frames"),
                );
                return;
            };
            self.touch_operation(&operation);
            let mut state = lock(&playback.state);
            if state.closed || state.failure.is_some() {
                return;
            }
            state.buffered_bytes = state.buffered_bytes.saturating_add(batch_bytes(&batch));
            let done = batch.done;
            if done {
                state.finished = true;
                state.final_segment_index = batch.segment_index;
            }
            state.batches.push_back(batch);
            bump(&playback, &mut state);
            drop(state);
            if done {
                // The Connector has released its playback even if Mobile has not
                // consumed every buffered frame yet. Keep only bounded replay history.
                self.complete_operation(&operation);
                return;
            }
        }
    }

    fn fail_playback(
        self: &Arc<Self>,
        operation: &Arc<Operation>,
        playback: &Arc<Playback>,
        error: StoredCommandError,
    ) {
        {
            let mut state = lock(&playback.state);
            if state.closed {
                return;
            }
            state.failure = Some(error);
            bump(playback, &mut state);
        }
        self.complete_operation(operation);
        // Some failures happen before Connector removes its playback. Cleanup is
        // idempotent for already-finished ones and prevents the other cases leaking.
        self.spawn_cleanup(operation.clone());
    }

    fn owned_operation(
        &self,
        actor: &MobileActor,
        kind: SpeechKind,
        id: &str,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<Arc<Operation>, StoredCommandError> {
        let key = OperationKey {
            kind,
            id: id.to_owned(),
        };
        let mut operations = lock(&self.operations);
        let Some(entry) = operations.get_mut(&key) else {
            return Err(operation_owner_error(kind));
        };
        if !operation_matches(&entry.operation, actor, device_id, workspace_id) {
            return Err(operation_owner_error(kind));
        }
        entry.updated_at = OffsetDateTime::now_utc();
        Ok(entry.operation.clone())
    }

    fn take_owned_operation(
        &self,
        actor: &MobileActor,
        kind: SpeechKind,
        id: &str,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<Operation>> {
        let key = OperationKey {
            kind,
            id: id.to_owned(),
        };
        let removed = {
            let mut operations = lock(&self.operations);
            let owned = operations.get(&key).is_some_and(|entry| {
                operation_matches(&entry.operation, actor, device_id, workspace_id)
            });
            if owned { operations.remove(&key) } else { None }
        }?;
        if let Some(watcher) = removed.revocation_watcher {
            watcher.abort();
        }
        self.abort_operation(&removed.operation);
        Some(removed.operation)
    }

    /// Removes matching operations and waits for their owner-bound cleanup before
    /// the caller is allowed to close the Connector transport.
    pub async fn revoke_user(&self, user_id: &UserId) {
        self.revoke_matching(|operation| &operation.user_id == user_id)
            .await;
    }

    pub async fn revoke_device(&self, device_id: &DeviceId) {
        self.revoke_matching(|operation| &operation.device_id == device_id)
            .await;
    }

    async fn revoke_matching(&self, matches: impl Fn(&Operation) -> bool) {
        let keys = lock(&self.operations)
            .iter()
            .filter(|(_, entry)| matches(&entry.operation))
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        let mut cleanups = Vec::new();
        for key in keys {
            if let Some(operation) = self.remove_operation(&key, None, true) {
                cleanups.push(self.cleanup(operation));
            }
        }
        for result in futures_util::future::join_all(cleanups).await {
            let _ = result;
        }
    }

    fn remove_operation(
        &self,
        key: &OperationKey,
        expected: Option<&Arc<Operation>>,
        abort_revocation_watcher: bool,
    ) -> Option<Arc<Operation>> {
        let removed = {
            let mut operations = lock(&self.operations);
            if expected.is_some_and(|expected| {
                operations
                    .get(key)
                    .is_none_or(|entry| !Arc::ptr_eq(&entry.operation, expected))
            }) {
                return None;
            }
            operations.remove(key)
        }?;
        if abort_revocation_watcher && let Some(watcher) = removed.revocation_watcher {
            watcher.abort();
        }
        self.abort_operation(&removed.operation);
        Some(removed.operation)
    }

    fn abort_operation(&self, operation: &Arc<Operation>) {
        if let Some(playback) = &operation.playback {
            if let Some(worker) = lock(&playback.worker).take() {
                worker.abort();
            }
            let mut state = lock(&playback.state);
            state.closed = true;
            bump(playback, &mut state);
        }
    }

    fn touch_operation(&self, operation: &Arc<Operation>) {
        let key = OperationKey {
            kind: operation.kind,
            id: operation.id.clone(),
        };
        if let Some(entry) = lock(&self.operations).get_mut(&key)
            && Arc::ptr_eq(&entry.operation, operation)
        {
            entry.updated_at = OffsetDateTime::now_utc();
        }
    }

    fn complete_operation(&self, operation: &Arc<Operation>) {
        let watcher = {
            let key = OperationKey {
                kind: operation.kind,
                id: operation.id.clone(),
            };
            let mut operations = lock(&self.operations);
            let Some(entry) = operations.get_mut(&key) else {
                return;
            };
            if !Arc::ptr_eq(&entry.operation, operation) {
                return;
            }
            entry.completed = true;
            entry.updated_at = OffsetDateTime::now_utc();
            entry.revocation_watcher.take()
        };
        if let Some(watcher) = watcher {
            watcher.abort();
        }
    }

    fn operation_completed(&self, operation: &Arc<Operation>) -> bool {
        let key = OperationKey {
            kind: operation.kind,
            id: operation.id.clone(),
        };
        lock(&self.operations)
            .get(&key)
            .is_some_and(|entry| entry.completed && Arc::ptr_eq(&entry.operation, operation))
    }

    fn prune_operations(&self) -> Vec<Arc<Operation>> {
        let cutoff = OffsetDateTime::now_utc() - OPERATION_IDLE;
        let expired = {
            let mut operations = lock(&self.operations);
            let keys = operations
                .iter()
                .filter(|(_, entry)| entry.updated_at < cutoff)
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            let mut expired = keys
                .into_iter()
                .filter_map(|key| operations.remove(&key))
                .collect::<Vec<_>>();
            while operations.len() > MAX_OPERATION_HISTORY {
                let oldest = operations
                    .iter()
                    .filter(|(_, entry)| entry.completed)
                    .min_by_key(|(_, entry)| entry.updated_at)
                    .map(|(key, _)| key.clone());
                let Some(oldest) = oldest else {
                    break;
                };
                if let Some(entry) = operations.remove(&oldest) {
                    expired.push(entry);
                }
            }
            expired
        };
        for entry in &expired {
            if let Some(watcher) = &entry.revocation_watcher {
                watcher.abort();
            }
            self.abort_operation(&entry.operation);
        }
        expired.into_iter().map(|entry| entry.operation).collect()
    }

    fn spawn_cleanup(self: &Arc<Self>, operation: Arc<Operation>) {
        let inner = self.clone();
        self.tasks.spawn(async move {
            let _ = inner.cleanup(operation).await;
        });
    }

    async fn cleanup(&self, operation: Arc<Operation>) -> Result<Vec<u8>, StoredCommandError> {
        let request_id = random_request_id("req_speech_cleanup_")?;
        let transport = self
            .transports
            .transport_for(&operation.device_id)
            .ok_or_else(|| speech_error("device_offline", "desktop Connector is offline", true))?;
        let owner_id = speech_owner_key(&operation.user_id, &operation.mobile_device_id);
        let method = match operation.kind {
            SpeechKind::Asr => CommandMethod::SpeechAsrCancel,
            SpeechKind::Tts => CommandMethod::SpeechTtsStop,
        };
        let params = match operation.kind {
            SpeechKind::Asr => encode_params(&SpeechAsrCancelParams {
                workspace_id: operation.workspace_id.as_str().to_owned(),
                owner_id,
                upload_id: operation.id.clone(),
            })?,
            SpeechKind::Tts => encode_params(&SpeechTtsStopParams {
                workspace_id: operation.workspace_id.as_str().to_owned(),
                owner_id,
                playback_id: operation.id.clone(),
            })?,
        };
        transport
            .execute(CommandEnvelope {
                wire_request_id: request_id.as_str().to_owned(),
                method,
                device_id: operation.device_id.clone(),
                params,
                timeout: COMMAND_TIMEOUT,
                submission_fence: None,
            })
            .await
            .map_err(|failure| failure.error)
    }
}

struct SpeechSubmissionFence {
    inner: Arc<Inner>,
    actor: MobileActor,
    device_id: DeviceId,
    workspace_id: WorkspaceId,
    operation: Option<Arc<Operation>>,
}

#[async_trait]
impl SubmissionFence for SpeechSubmissionFence {
    async fn acquire(&self) -> Result<Box<dyn SubmissionPermit>, StoredCommandError> {
        let guard = self.inner.gate.lock_submission().await;
        self.inner
            .authorize(&self.actor, &self.device_id, &self.workspace_id)
            .await?;
        if let Some(operation) = &self.operation {
            let key = OperationKey {
                kind: operation.kind,
                id: operation.id.clone(),
            };
            let current = lock(&self.inner.operations)
                .get(&key)
                .is_some_and(|entry| Arc::ptr_eq(&entry.operation, operation));
            if !current {
                return Err(operation_owner_error(operation.kind));
            }
        }
        Ok(Box::new(SpeechSubmissionPermit { _guard: guard }))
    }
}

struct SpeechSubmissionPermit {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SubmissionPermit for SpeechSubmissionPermit {}

async fn speech_catalog(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    Path(device_id): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let workspace_id = query_value(raw.as_deref(), "workspaceId").unwrap_or_default();
    let (Ok(device_id), Ok(workspace_id)) =
        (DeviceId::new(device_id), WorkspaceId::new(workspace_id))
    else {
        return error_response(invalid_request("deviceId and workspaceId are required"));
    };
    result_response(service.catalog(&actor, device_id, workspace_id).await)
}

async fn asr_start(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.start_asr(&actor, request).await },
        Some(SpeechAudit {
            action: "mobile.speech.asr.start",
            source_ip: client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
            target: |request: &MobileSpeechAsrStartRequest| {
                (request.device_id.clone(), None, request.request_id.clone())
            },
        }),
    )
    .await
}

async fn asr_chunk(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.chunk_asr(&actor, request).await },
        None,
    )
    .await
}

async fn asr_finish(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.finish_asr(&actor, request).await },
        Some(SpeechAudit {
            action: "mobile.speech.asr.finish",
            source_ip: client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
            target: |request: &MobileSpeechAsrFinishRequest| {
                (request.device_id.clone(), None, request.request_id.clone())
            },
        }),
    )
    .await
}

async fn asr_cancel(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_raw_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.cancel_asr(&actor, request).await },
    )
    .await
}

async fn tts_start(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    client_ip: Option<ClientIp>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.start_tts(&actor, request).await },
        Some(SpeechAudit {
            action: "mobile.speech.tts.start",
            source_ip: client_ip.map(|ip| ip.to_string()).unwrap_or_default(),
            target: |request: &MobileSpeechTtsStartRequest| {
                (
                    request.device_id.clone(),
                    Some(request.session_id.clone()),
                    request.request_id.clone(),
                )
            },
        }),
    )
    .await
}

async fn tts_next(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.next_tts(&actor, request).await },
        None,
    )
    .await
}

async fn tts_stop(
    State((service, auth)): State<(SpeechService, MobileAuthService)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    speech_raw_handler(
        service,
        auth,
        headers,
        body,
        |service, actor, request| async move { service.stop_tts(&actor, request).await },
    )
    .await
}

struct SpeechAudit<Request> {
    action: &'static str,
    source_ip: String,
    target: fn(&Request) -> (String, Option<String>, String),
}

async fn speech_handler<T, Request, Future>(
    service: SpeechService,
    auth: MobileAuthService,
    headers: HeaderMap,
    body: Bytes,
    handle: impl FnOnce(SpeechService, MobileActor, Request) -> Future,
    audit: Option<SpeechAudit<Request>>,
) -> Response
where
    T: Serialize,
    Request: serde::de::DeserializeOwned + Send,
    Future: std::future::Future<Output = Result<T, StoredCommandError>> + Send,
{
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return error_response(invalid_request("invalid JSON request body")),
    };
    let extracted = match (&audit, service.inner.audit.get()) {
        (Some(spec), Some(_)) => Some((spec.target)(&request)),
        _ => None,
    };
    let result = handle(service.clone(), actor.clone(), request).await;
    if let (Some(spec), Some(target), Some(admin)) = (&audit, extracted, service.inner.audit.get())
    {
        let (device_id, session_id, request_id) = target;
        let mut entry = AuditEntry::new(
            spec.action,
            format!("user:{}", actor.user.id.as_str()),
            if result.is_ok() { "success" } else { "error" },
        )
        .request_id(request_id)
        .device_id(device_id)
        .source_ip(&spec.source_ip);
        if let Some(session_id) = session_id {
            entry = entry.session_id(session_id);
        }
        if let Err(error) = &result {
            entry = entry.error_code(&error.code);
        }
        // Never attach audio, transcripts or PCM frames to speech audit details.
        admin.record_audit(entry).await;
    }
    result_response(result)
}

async fn speech_raw_handler<Request, Future>(
    service: SpeechService,
    auth: MobileAuthService,
    headers: HeaderMap,
    body: Bytes,
    handle: impl FnOnce(SpeechService, MobileActor, Request) -> Future,
) -> Response
where
    Request: serde::de::DeserializeOwned + Send,
    Future: std::future::Future<Output = Result<Vec<u8>, StoredCommandError>> + Send,
{
    let actor = match authenticate(&auth, &headers).await {
        Ok(actor) => actor,
        Err(response) => return response,
    };
    let request = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return error_response(invalid_request("invalid JSON request body")),
    };
    match handle(service, actor, request).await {
        Ok(bytes) => raw_response(StatusCode::OK, bytes),
        Err(error) => error_response(error),
    }
}

async fn authenticate(
    auth: &MobileAuthService,
    headers: &HeaderMap,
) -> Result<MobileActor, Response> {
    let token = bearer_token(headers).ok_or_else(|| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token required",
            false,
            None,
        )
    })?;
    auth.authenticate(token).await.map_err(|_| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "mobile access token is invalid or expired",
            false,
            None,
        )
    })
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}

fn query_value(raw: Option<&str>, wanted: &str) -> Option<String> {
    for pair in raw.unwrap_or_default().split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_encoding::percent_decode_str(key)
            .decode_utf8()
            .ok()?;
        if key == wanted {
            return Some(
                percent_encoding::percent_decode_str(value)
                    .decode_utf8()
                    .ok()?
                    .into_owned(),
            );
        }
    }
    None
}

fn pop_frames(state: &mut PlaybackState, max_frames: i64) -> MobileSpeechTtsNextResponse {
    let mut frames = Vec::new();
    let mut done = false;
    let mut segment_index = state.final_segment_index;
    let mut response_bytes = 0_usize;
    while frames.len() < usize::try_from(max_frames).unwrap_or(1) && !state.batches.is_empty() {
        let mut remove_batch = false;
        {
            let batch = state.batches.front_mut().expect("checked non-empty");
            if let Some(frame) = batch.frames.front() {
                if !frames.is_empty() && response_bytes + frame.bytes > MAX_FRAME_BYTES {
                    break;
                }
                let frame = batch.frames.pop_front().expect("checked front frame");
                response_bytes += frame.bytes;
                state.buffered_bytes = state.buffered_bytes.saturating_sub(frame.bytes);
                segment_index = batch.segment_index;
                frames.push(frame.encoded);
            }
            if batch.frames.is_empty() {
                remove_batch = true;
                if batch.done {
                    segment_index = batch.segment_index;
                    done = true;
                }
            }
        }
        if remove_batch {
            state.batches.pop_front();
        }
        if done {
            break;
        }
    }
    MobileSpeechTtsNextResponse {
        frames,
        done,
        segment_index,
    }
}

fn remember_next(
    playback: &Arc<Playback>,
    request_id: RequestId,
    max_frames: i64,
    result: Result<MobileSpeechTtsNextResponse, StoredCommandError>,
) {
    let mut state = lock(&playback.state);
    if state.next_history.len() >= TTS_REPLAY_HISTORY
        && let Some(oldest) = state.history_order.pop_front()
    {
        state.next_history.remove(&oldest);
    }
    state
        .history_order
        .push_back(request_id.as_str().to_owned());
    state
        .next_history
        .insert(request_id.as_str().to_owned(), max_frames);
    if state.next_replays.len() >= TTS_REPLAYS
        && let Some(oldest) = state.replay_order.pop_front()
    {
        state.next_replays.remove(&oldest);
    }
    state.replay_order.push_back(request_id.as_str().to_owned());
    state.next_replays.insert(
        request_id.as_str().to_owned(),
        CachedNext { max_frames, result },
    );
}

fn decode_next(raw: &[u8]) -> Result<MobileSpeechTtsNextResponse, StoredCommandError> {
    let next: MobileSpeechTtsNextResponse = serde_json::from_slice(raw)
        .map_err(|_| internal_error("desktop returned invalid speech frames"))?;
    if next.frames.len() > 2 || next.segment_index < 0 {
        return Err(internal_error("desktop returned invalid speech frames"));
    }
    let mut bytes = 0_usize;
    for frame in &next.frames {
        let decoded = decode_audio(frame, MAX_FRAME_BYTES)
            .ok_or_else(|| internal_error("desktop returned an invalid speech frame"))?;
        bytes = bytes.saturating_add(decoded);
        if bytes > MAX_FRAME_BYTES {
            return Err(internal_error("desktop returned an invalid speech frame"));
        }
    }
    if next.frames.is_empty() && !next.done {
        return Err(internal_error("desktop returned invalid speech frames"));
    }
    Ok(next)
}

fn buffered_batch(next: MobileSpeechTtsNextResponse) -> Option<BufferedBatch> {
    let frames = next
        .frames
        .into_iter()
        .map(|encoded| {
            Some(BufferedFrame {
                bytes: decode_audio(&encoded, MAX_FRAME_BYTES)?,
                encoded,
            })
        })
        .collect::<Option<VecDeque<_>>>()?;
    Some(BufferedBatch {
        frames,
        done: next.done,
        segment_index: next.segment_index,
    })
}

fn batch_bytes(batch: &BufferedBatch) -> usize {
    batch.frames.iter().map(|frame| frame.bytes).sum()
}

fn bump(playback: &Arc<Playback>, state: &mut PlaybackState) {
    playback.changed.send_modify(|revision| {
        *revision = revision.wrapping_add(1);
    });
    // Keep the borrow scoped so callers can continue mutating the state.
    let _ = state;
}

fn valid_catalog(catalog: &MobileSpeechCatalogResponse) -> bool {
    valid_speech_state(&catalog.asr.state)
        && valid_speech_state(&catalog.tts.state)
        && catalog.asr.max_duration_seconds.is_finite()
        && catalog.asr.max_duration_seconds >= 0.0
        && catalog.asr.max_pcm_bytes >= 0
        && (0..=192000).contains(&catalog.tts.sample_rate)
}

fn valid_speech_state(state: &str) -> bool {
    matches!(
        state,
        "ready" | "preparing" | "sign-in-required" | "unavailable"
    )
}

fn decode_audio(encoded: &str, max_bytes: usize) -> Option<usize> {
    if encoded.is_empty() || encoded.len() > (max_bytes / 3 + 2) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    if bytes.is_empty()
        || bytes.len() > max_bytes
        || bytes.len() % 2 != 0
        || STANDARD.encode(&bytes) != encoded
    {
        return None;
    }
    Some(bytes.len())
}

fn encode_params(params: &impl Serialize) -> Result<Vec<u8>, StoredCommandError> {
    let value = serde_json::to_value(params)
        .map_err(|_| internal_error("could not encode speech command"))?;
    dsh_connect_protocol::to_go_json(&value)
        .map(String::into_bytes)
        .map_err(|_| internal_error("could not encode speech command"))
}

fn cleanup_response(kind: SpeechKind, absent: bool) -> Result<Vec<u8>, StoredCommandError> {
    serde_json::to_vec(&match kind {
        SpeechKind::Asr => serde_json::json!({"cancelled": true, "absent": absent}),
        SpeechKind::Tts => serde_json::json!({"stopped": true, "absent": absent}),
    })
    .map_err(|_| internal_error("could not encode speech cleanup response"))
}

fn operation_actor(operation: &Arc<Operation>) -> MobileActor {
    MobileActor {
        device: dsh_connect_app::MobileDevice {
            id: operation.mobile_device_id.clone(),
            user_id: operation.user_id.clone(),
            device_name: "speech-prefetch".to_owned(),
            platform: dsh_connect_app::MobilePlatform::Ios,
            app_version: "server".to_owned(),
            status: "active".to_owned(),
            created_at: OffsetDateTime::UNIX_EPOCH,
            updated_at: OffsetDateTime::UNIX_EPOCH,
            last_seen_at: None,
            revoked_at: None,
        },
        user: dsh_connect_app::MobileUser {
            id: operation.user_id.clone(),
            email: String::new(),
            display_name: String::new(),
            role: dsh_connect_domain::Role::Member,
        },
    }
}

fn operation_matches(
    operation: &Arc<Operation>,
    actor: &MobileActor,
    device_id: &DeviceId,
    workspace_id: &WorkspaceId,
) -> bool {
    operation.user_id == actor.user.id
        && operation.mobile_device_id == actor.device.id
        && operation.device_id == *device_id
        && operation.workspace_id == *workspace_id
}

fn speech_owner_key(user_id: &UserId, mobile_device_id: &MobileDeviceId) -> String {
    let mut digest = Sha256::new();
    digest.update(user_id.as_str().as_bytes());
    digest.update([0]);
    digest.update(mobile_device_id.as_str().as_bytes());
    hex::encode(digest.finalize())
}

fn operation_owner_error(kind: SpeechKind) -> StoredCommandError {
    speech_error(
        "forbidden",
        match kind {
            SpeechKind::Asr => "speech upload is not owned by this mobile login",
            SpeechKind::Tts => "speech playback is not owned by this mobile login",
        },
        false,
    )
}

fn random_request_id(prefix: &str) -> Result<RequestId, StoredCommandError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| internal_error("could not allocate speech request identity"))?;
    RequestId::new(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
        .map_err(|_| internal_error("could not allocate speech request identity"))
}

fn valid_device_id(value: &str) -> Result<DeviceId, StoredCommandError> {
    DeviceId::new(value.to_owned()).map_err(|_| invalid_request("invalid speech deviceId"))
}

fn valid_workspace_id(value: &str) -> Result<WorkspaceId, StoredCommandError> {
    WorkspaceId::new(value.to_owned()).map_err(|_| invalid_request("invalid speech workspaceId"))
}

fn valid_request_id(value: &str) -> Result<RequestId, StoredCommandError> {
    RequestId::new(value.to_owned()).map_err(|_| invalid_request("invalid speech requestId"))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

fn valid_text(value: &str, max: usize) -> bool {
    valid_id(value) && value.len() <= max
}

fn invalid_request(message: &'static str) -> StoredCommandError {
    speech_error("invalid_request", message, false)
}

fn internal_error(message: &'static str) -> StoredCommandError {
    speech_error("internal_error", message, false)
}

fn speech_error(code: &str, message: &str, retryable: bool) -> StoredCommandError {
    StoredCommandError {
        code: code.to_owned(),
        message: message.to_owned(),
        retryable,
        details: None,
    }
}

fn result_response<T: Serialize>(result: Result<T, StoredCommandError>) -> Response {
    match result {
        Ok(value) => json_response(StatusCode::OK, &value),
        Err(error) => error_response(error),
    }
}

fn error_response(error: StoredCommandError) -> Response {
    let status = match error.code.as_str() {
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "forbidden" => StatusCode::FORBIDDEN,
        "invalid_request" | "unsupported_content" => StatusCode::BAD_REQUEST,
        "method_not_supported" => StatusCode::BAD_GATEWAY,
        "not_found" => StatusCode::NOT_FOUND,
        "payload_too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "conflict" | "idempotency_conflict" | "request_in_flight" => StatusCode::CONFLICT,
        "device_offline" => StatusCode::SERVICE_UNAVAILABLE,
        "command_timeout" => StatusCode::GATEWAY_TIMEOUT,
        "internal_error" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    };
    let details = error.details.and_then(|details| {
        String::from_utf8(details)
            .ok()
            .and_then(|details| RawValue::from_string(details).ok())
    });
    api_error(
        status,
        &error.code,
        &error.message,
        error.retryable,
        details,
    )
}

fn api_error(
    status: StatusCode,
    code: &str,
    message: &str,
    retryable: bool,
    details: Option<Box<RawValue>>,
) -> Response {
    let response = ApiErrorResponse {
        v: VERSION_V1,
        error: ApiError {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable,
            details,
        },
    };
    json_response(status, &response)
}

fn json_response<T: Serialize>(status: StatusCode, value: &T) -> Response {
    match serde_json::to_vec(value) {
        Ok(bytes) => raw_response(status, bytes),
        Err(_) => raw_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            br#"{"v":1,"error":{"code":"internal_error","message":"could not encode response","retryable":true}}"#.to_vec(),
        ),
    }
}

fn raw_response(status: StatusCode, bytes: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use async_trait::async_trait;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use dsh_connect_app::{
        CommandEnvelope, CommandFailure, CommandTransport, MobileDevice, MobilePlatform,
        MobileUser, PromptAccessError, Submission,
    };
    use dsh_connect_domain::{DeviceId, Role, WorkspaceId};
    use serde_json::{Value, json};
    use tokio::sync::Notify;

    use super::*;

    type FakeResults = Arc<Mutex<VecDeque<Result<Vec<u8>, CommandFailure>>>>;

    #[derive(Default)]
    struct FakeTransport {
        commands: Arc<Mutex<Vec<CommandEnvelope>>>,
        results: FakeResults,
        changed: Arc<Notify>,
    }

    impl FakeTransport {
        fn with_results(results: Vec<Value>) -> Self {
            Self {
                commands: Arc::new(Mutex::new(Vec::new())),
                results: Arc::new(Mutex::new(
                    results
                        .into_iter()
                        .map(|value| Ok(serde_json::to_vec(&value).expect("result JSON")))
                        .collect(),
                )),
                changed: Arc::new(Notify::new()),
            }
        }

        fn command_count(&self) -> usize {
            lock(&self.commands).len()
        }

        fn command(&self, index: usize) -> CommandEnvelope {
            lock(&self.commands)[index].clone()
        }
    }

    #[async_trait]
    impl CommandTransport for FakeTransport {
        async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
            let _permit = match &command.submission_fence {
                Some(fence) => Some(fence.acquire().await.map_err(|error| CommandFailure {
                    error,
                    submission: Submission::NotSubmitted,
                })?),
                None => None,
            };
            lock(&self.commands).push(command);
            self.changed.notify_waiters();
            let changed = self.changed.clone();
            loop {
                if let Some(result) = lock(&self.results).pop_front() {
                    return result;
                }
                changed.notified().await;
            }
        }
    }

    struct FakeProvider {
        transport: Arc<FakeTransport>,
    }

    impl CommandTransportProvider for FakeProvider {
        fn transport_for(&self, _: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
            Some(self.transport.clone())
        }
    }

    struct FakeAuthorizer {
        speech: AtomicBool,
        calls: AtomicUsize,
        deny_after: usize,
    }

    #[async_trait]
    impl SpeechAuthorizer for FakeAuthorizer {
        async fn allow_speech(
            &self,
            actor: &MobileActor,
            _: &DeviceId,
            _: &WorkspaceId,
        ) -> Result<bool, PromptAccessError> {
            let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(self.speech.load(Ordering::SeqCst)
                && actor.device.status == "active"
                && call < self.deny_after)
        }
    }

    struct Fixture {
        service: SpeechService,
        transport: Arc<FakeTransport>,
        events: RevocationRegistry,
    }

    fn fixture(results: Vec<Value>) -> Fixture {
        fixture_with_denial(results, usize::MAX)
    }

    fn fixture_with_denial(results: Vec<Value>, deny_after: usize) -> Fixture {
        let transport = Arc::new(FakeTransport::with_results(results));
        let events = RevocationRegistry::new();
        let service = SpeechService::new(
            Arc::new(FakeProvider {
                transport: transport.clone(),
            }),
            Arc::new(FakeAuthorizer {
                speech: AtomicBool::new(true),
                calls: AtomicUsize::new(0),
                deny_after,
            }),
            events.clone(),
            PromptRevocationGate::new(),
        );
        Fixture {
            service,
            transport,
            events,
        }
    }

    fn actor(suffix: &str) -> MobileActor {
        let now = OffsetDateTime::UNIX_EPOCH;
        MobileActor {
            device: MobileDevice {
                id: MobileDeviceId::new(format!("mob-{suffix}")).expect("mobile id"),
                user_id: UserId::new("usr-speech").expect("user id"),
                device_name: "Phone".to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "test".to_owned(),
                status: "active".to_owned(),
                created_at: now,
                updated_at: now,
                last_seen_at: None,
                revoked_at: None,
            },
            user: MobileUser {
                id: UserId::new("usr-speech").expect("user id"),
                email: "owner@example.test".to_owned(),
                display_name: "Owner".to_owned(),
                role: Role::Owner,
            },
        }
    }

    fn asr_start(request_id: &str) -> MobileSpeechAsrStartRequest {
        MobileSpeechAsrStartRequest {
            device_id: "dev-speech".to_owned(),
            workspace_id: "ws-speech".to_owned(),
            request_id: request_id.to_owned(),
            language: Some("auto".to_owned()),
        }
    }

    fn asr_chunk(request: &MobileSpeechAsrStartResponse, seq: i64) -> MobileSpeechAsrChunkRequest {
        MobileSpeechAsrChunkRequest {
            device_id: "dev-speech".to_owned(),
            workspace_id: "ws-speech".to_owned(),
            upload_id: request.upload_id.clone(),
            seq,
            audio_base64: "AQA=".to_owned(),
        }
    }

    fn tts_start(request_id: &str) -> MobileSpeechTtsStartRequest {
        MobileSpeechTtsStartRequest {
            device_id: "dev-speech".to_owned(),
            workspace_id: "ws-speech".to_owned(),
            session_id: "ses-speech".to_owned(),
            message_id: "msg-speech".to_owned(),
            request_id: request_id.to_owned(),
        }
    }

    fn tts_next(request_id: &str, max_frames: Option<i64>) -> MobileSpeechTtsNextRequest {
        MobileSpeechTtsNextRequest {
            device_id: "dev-speech".to_owned(),
            workspace_id: "ws-speech".to_owned(),
            playback_id: "tts-test".to_owned(),
            request_id: request_id.to_owned(),
            max_frames,
        }
    }

    fn started_asr() -> Value {
        json!({
            "uploadId": "asr-test",
            "maxChunkBytes": 16384,
            "maxPcmBytes": 4096,
            "maxDurationSeconds": 120
        })
    }

    fn started_tts() -> Value {
        json!({
            "playbackId": "tts-test",
            "sampleRate": 24000,
            "segmentCount": 1,
            "dispatchBelowMs": 15000,
            "voice": "stella"
        })
    }

    fn pcm(byte: u8) -> String {
        STANDARD.encode([byte, 0])
    }

    async fn wait_commands(transport: &FakeTransport, count: usize) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while transport.command_count() < count {
                transport.changed.notified().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("expected {count} Connector commands"));
    }

    #[tokio::test]
    async fn asr_relay_enforces_login_ownership_and_derives_owner() {
        let fixture = fixture(vec![
            started_asr(),
            json!({"accepted": true, "nextSeq": 1, "bufferedBytes": 2}),
            json!({"uploadId": "asr-test", "text": "识别文本", "audioSeconds": 1, "inferenceSeconds": 0.2}),
            json!({"cancelled": true, "absent": false}),
        ]);
        let phone = actor("one");
        let started = fixture
            .service
            .start_asr(&phone, asr_start("asr-start"))
            .await
            .expect("ASR start");
        let denied = fixture
            .service
            .chunk_asr(&actor("two"), asr_chunk(&started, 0))
            .await;
        assert_eq!(denied.expect_err("other phone").code, "forbidden");
        fixture
            .service
            .chunk_asr(&phone, asr_chunk(&started, 0))
            .await
            .expect("ASR chunk");
        let transcript = fixture
            .service
            .finish_asr(
                &phone,
                MobileSpeechAsrFinishRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    upload_id: started.upload_id.clone(),
                    request_id: "asr-finish".to_owned(),
                },
            )
            .await
            .expect("ASR finish");
        assert_eq!(transcript.text, "识别文本");
        let completed_chunk = fixture
            .service
            .chunk_asr(&phone, asr_chunk(&started, 1))
            .await;
        assert_eq!(
            completed_chunk.expect_err("completed upload").code,
            "speech_upload_not_found"
        );
        assert_eq!(fixture.transport.command_count(), 3);
        fixture
            .service
            .cancel_asr(
                &phone,
                MobileSpeechAsrCancelRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    upload_id: started.upload_id,
                },
            )
            .await
            .expect("ASR cleanup");
        assert_eq!(fixture.transport.command_count(), 4);
        for index in 0..3 {
            let command = fixture.transport.command(index);
            let params: Value = serde_json::from_slice(&command.params).expect("params");
            assert_eq!(
                params["ownerId"],
                speech_owner_key(&phone.user.id, &phone.device.id)
            );
            assert!(params.get("deviceId").is_none());
        }
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn tts_prefetches_before_pull_and_replays_without_duplicate_audio() {
        let fixture = fixture(vec![
            started_tts(),
            json!({"frames": [pcm(1), pcm(2)], "done": true, "segmentIndex": 1}),
            json!({"stopped": true, "absent": false}),
        ]);
        let phone = actor("tts");
        fixture
            .service
            .start_tts(&phone, tts_start("tts-start"))
            .await
            .expect("TTS start");
        // Synthesis starts before the first mobile next request.
        wait_commands(&fixture.transport, 2).await;
        assert_eq!(
            fixture.transport.command(1).method,
            CommandMethod::SpeechTtsNext
        );

        let first = fixture
            .service
            .next_tts(&phone, tts_next("mobile-next-1", Some(1)))
            .await
            .expect("first frame");
        assert_eq!(first.frames, vec![pcm(1)]);
        assert!(!first.done);
        let replay = fixture
            .service
            .next_tts(&phone, tts_next("mobile-next-1", Some(1)))
            .await
            .expect("same request replay");
        assert_eq!(replay, first);
        let second = fixture
            .service
            .next_tts(&phone, tts_next("mobile-next-2", Some(2)))
            .await
            .expect("second frame");
        assert_eq!(second.frames, vec![pcm(2)]);
        assert!(second.done);
        assert_eq!(fixture.transport.command_count(), 2);

        fixture
            .service
            .stop_tts(
                &phone,
                MobileSpeechTtsStopRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    playback_id: "tts-test".to_owned(),
                },
            )
            .await
            .expect("TTS stop");
        assert_eq!(
            fixture.transport.command(2).method,
            CommandMethod::SpeechTtsStop
        );
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn tts_prefetch_pauses_at_batch_watermark_and_resumes_after_consumption() {
        let mut results = vec![started_tts()];
        results
            .extend((0..=TTS_BUFFER_BATCHES).map(|index| {
                json!({"frames": [pcm(u8::try_from(index + 1).expect("small PCM value"))], "done": false, "segmentIndex": 0})
            }));
        results.push(json!({"stopped": true, "absent": false}));
        let fixture = fixture(results);
        let phone = actor("buffer");
        fixture
            .service
            .start_tts(&phone, tts_start("tts-buffer"))
            .await
            .expect("TTS start");
        wait_commands(&fixture.transport, 1 + TTS_BUFFER_BATCHES).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(fixture.transport.command_count(), 1 + TTS_BUFFER_BATCHES);

        fixture
            .service
            .next_tts(&phone, tts_next("consume-one", Some(1)))
            .await
            .expect("consume one buffered frame");
        wait_commands(&fixture.transport, 2 + TTS_BUFFER_BATCHES).await;
        fixture
            .service
            .stop_tts(
                &phone,
                MobileSpeechTtsStopRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    playback_id: "tts-test".to_owned(),
                },
            )
            .await
            .expect("TTS stop");
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn revocation_cancels_only_the_matching_mobile_operation() {
        let fixture = fixture(vec![
            started_asr(),
            json!({"cancelled": true, "absent": false}),
        ]);
        let phone = actor("revoke");
        fixture
            .service
            .start_asr(&phone, asr_start("asr-revoke"))
            .await
            .expect("ASR start");
        fixture.events.close_mobile_device(&phone.device.id);
        wait_commands(&fixture.transport, 2).await;
        let cleanup = fixture.transport.command(1);
        assert_eq!(cleanup.method, CommandMethod::SpeechAsrCancel);
        let params: Value = serde_json::from_slice(&cleanup.params).expect("cleanup params");
        assert_eq!(params["uploadId"], "asr-test");
        assert_eq!(params["workspaceId"], "ws-speech");
        assert_eq!(
            params["ownerId"],
            speech_owner_key(&phone.user.id, &phone.device.id)
        );
        assert!(params.get("deviceId").is_none());
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn invalid_pcm_is_rejected_before_paid_submission() {
        let fixture = fixture(Vec::new());
        let phone = actor("audio");
        let request = MobileSpeechAsrChunkRequest {
            device_id: "dev-speech".to_owned(),
            workspace_id: "ws-speech".to_owned(),
            upload_id: "asr-missing".to_owned(),
            seq: 0,
            audio_base64: "AQ==".to_owned(),
        };
        let error = fixture
            .service
            .chunk_asr(&phone, request)
            .await
            .expect_err("odd PCM");
        assert_eq!(error.code, "invalid_request");
        assert_eq!(fixture.transport.command_count(), 0);
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn replayed_start_reuses_one_registered_operation_and_cleanup() {
        let fixture = fixture(vec![
            started_asr(),
            started_asr(),
            json!({"cancelled": true, "absent": false}),
        ]);
        let phone = actor("replay-start");
        fixture
            .service
            .start_asr(&phone, asr_start("same-start"))
            .await
            .expect("first start");
        fixture
            .service
            .start_asr(&phone, asr_start("same-start"))
            .await
            .expect("replayed start");
        assert_eq!(lock(&fixture.service.inner.operations).len(), 1);
        fixture.events.close_mobile_device(&phone.device.id);
        wait_commands(&fixture.transport, 3).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(fixture.transport.command_count(), 3);
        assert_eq!(
            fixture.transport.command(2).method,
            CommandMethod::SpeechAsrCancel
        );
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_aborts_revocation_watchers_and_finishes_cleanup() {
        let fixture = fixture(vec![
            started_asr(),
            json!({"cancelled": true, "absent": false}),
        ]);
        fixture
            .service
            .start_asr(&actor("shutdown"), asr_start("shutdown-start"))
            .await
            .expect("ASR start");
        tokio::time::timeout(Duration::from_millis(500), fixture.service.shutdown())
            .await
            .expect("shutdown must not wait for an open revocation subscription");
        assert_eq!(fixture.transport.command_count(), 2);
        assert_eq!(
            fixture.transport.command(1).method,
            CommandMethod::SpeechAsrCancel
        );
    }

    #[tokio::test]
    async fn large_pcm_frames_are_prefetched_singly_and_never_overfill_mobile_responses() {
        let large_1 = STANDARD.encode(vec![1_u8; 16 * 1024]);
        let large_2 = STANDARD.encode(vec![2_u8; 16 * 1024]);
        let fixture = fixture(vec![
            started_tts(),
            json!({"frames": [large_1], "done": false, "segmentIndex": 0}),
            json!({"frames": [large_2], "done": true, "segmentIndex": 1}),
            json!({"stopped": true, "absent": false}),
        ]);
        let phone = actor("large-frames");
        fixture
            .service
            .start_tts(&phone, tts_start("large-start"))
            .await
            .expect("TTS start");
        wait_commands(&fixture.transport, 3).await;
        let prefetch: Value =
            serde_json::from_slice(&fixture.transport.command(1).params).expect("prefetch params");
        assert_eq!(prefetch["maxFrames"], 1);
        let first = fixture
            .service
            .next_tts(&phone, tts_next("large-next-1", Some(2)))
            .await
            .expect("first large frame");
        assert_eq!(first.frames, vec![large_1]);
        assert!(!first.done);
        let second = fixture
            .service
            .next_tts(&phone, tts_next("large-next-2", Some(2)))
            .await
            .expect("second large frame");
        assert_eq!(second.frames, vec![large_2]);
        assert!(second.done);
        fixture
            .service
            .stop_tts(
                &phone,
                MobileSpeechTtsStopRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    playback_id: "tts-test".to_owned(),
                },
            )
            .await
            .expect("TTS stop");
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn revocation_between_start_response_and_registration_cleans_without_prefetch() {
        let fixture = fixture_with_denial(
            vec![started_tts(), json!({"stopped": true, "absent": false})],
            3,
        );
        let error = fixture
            .service
            .start_tts(&actor("revoked-start"), tts_start("revoked-start"))
            .await
            .expect_err("registration-time revocation");
        assert_eq!(error.code, "forbidden");
        assert_eq!(fixture.transport.command_count(), 2);
        assert_eq!(
            fixture.transport.command(0).method,
            CommandMethod::SpeechTtsStart
        );
        assert_eq!(
            fixture.transport.command(1).method,
            CommandMethod::SpeechTtsStop
        );
        assert!(lock(&fixture.service.inner.operations).is_empty());
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn evicted_mobile_replay_fails_closed_instead_of_consuming_new_audio() {
        let mut results = vec![started_tts()];
        results.extend((0..=TTS_REPLAYS).map(|index| {
            json!({
                "frames": [pcm(u8::try_from(index + 1).expect("small PCM value"))],
                "done": index == TTS_REPLAYS,
                "segmentIndex": 1
            })
        }));
        results.push(json!({"stopped": true, "absent": false}));
        let fixture = fixture(results);
        let phone = actor("replay-history");
        fixture
            .service
            .start_tts(&phone, tts_start("history-start"))
            .await
            .expect("TTS start");
        wait_commands(&fixture.transport, 2 + TTS_REPLAYS).await;
        for index in 0..=TTS_REPLAYS {
            fixture
                .service
                .next_tts(&phone, tts_next(&format!("history-next-{index}"), Some(1)))
                .await
                .expect("ordered mobile frame");
        }
        let error = fixture
            .service
            .next_tts(&phone, tts_next("history-next-0", Some(1)))
            .await
            .expect_err("evicted replay");
        assert_eq!(error.code, "idempotency_conflict");
        assert_eq!(fixture.transport.command_count(), 2 + TTS_REPLAYS);
        fixture
            .service
            .stop_tts(
                &phone,
                MobileSpeechTtsStopRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    playback_id: "tts-test".to_owned(),
                },
            )
            .await
            .expect("TTS stop");
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn prefetch_done_releases_active_quota_before_mobile_finishes_reading() {
        let fixture = fixture(vec![
            started_tts(),
            json!({"frames": [pcm(9)], "done": true, "segmentIndex": 1}),
            json!({"stopped": true, "absent": false}),
        ]);
        let phone = actor("done-before-pull");
        fixture
            .service
            .start_tts(&phone, tts_start("done-before-pull"))
            .await
            .expect("TTS start");
        wait_commands(&fixture.transport, 2).await;
        assert!(
            lock(&fixture.service.inner.operations)
                .values()
                .all(|entry| entry.completed)
        );
        let next = fixture
            .service
            .next_tts(&phone, tts_next("done-after-prefetch", Some(1)))
            .await
            .expect("buffered terminal frame");
        assert!(next.done);
        fixture
            .service
            .stop_tts(
                &phone,
                MobileSpeechTtsStopRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    playback_id: "tts-test".to_owned(),
                },
            )
            .await
            .expect("TTS stop");
        fixture.service.shutdown().await;
    }

    #[tokio::test]
    async fn terminal_prefetch_failure_releases_quota_and_cleans_playback() {
        let fixture = fixture(vec![
            started_tts(),
            json!({"frames": ["AQ=="], "done": false, "segmentIndex": 0}),
            json!({"stopped": true, "absent": true}),
        ]);
        fixture
            .service
            .start_tts(&actor("failed-prefetch"), tts_start("failed-prefetch"))
            .await
            .expect("TTS start");
        wait_commands(&fixture.transport, 3).await;
        assert!(
            lock(&fixture.service.inner.operations)
                .values()
                .all(|entry| entry.completed)
        );
        let error = fixture
            .service
            .next_tts(&actor("failed-prefetch"), tts_next("failed-next", Some(1)))
            .await
            .expect_err("invalid terminal audio");
        assert_eq!(error.code, "internal_error");
        fixture.service.shutdown().await;
        assert_eq!(fixture.transport.command_count(), 3);
    }

    #[tokio::test]
    async fn failed_asr_finish_releases_quota_and_blocks_later_chunks() {
        let fixture = fixture(vec![
            started_asr(),
            json!({"accepted": true, "nextSeq": 1, "bufferedBytes": 2}),
            json!({"uploadId": "wrong-upload", "text": "", "audioSeconds": 0, "inferenceSeconds": 0}),
            json!({"cancelled": true, "absent": true}),
        ]);
        let phone = actor("failed-finish");
        let started = fixture
            .service
            .start_asr(&phone, asr_start("failed-finish-start"))
            .await
            .expect("ASR start");
        fixture
            .service
            .chunk_asr(&phone, asr_chunk(&started, 0))
            .await
            .expect("ASR chunk");
        let error = fixture
            .service
            .finish_asr(
                &phone,
                MobileSpeechAsrFinishRequest {
                    device_id: "dev-speech".to_owned(),
                    workspace_id: "ws-speech".to_owned(),
                    upload_id: started.upload_id.clone(),
                    request_id: "failed-finish".to_owned(),
                },
            )
            .await
            .expect_err("invalid transcript");
        assert_eq!(error.code, "internal_error");
        wait_commands(&fixture.transport, 4).await;
        assert!(
            lock(&fixture.service.inner.operations)
                .values()
                .all(|entry| entry.completed)
        );
        let chunk = fixture
            .service
            .chunk_asr(&phone, asr_chunk(&started, 1))
            .await;
        assert_eq!(
            chunk.expect_err("finished upload").code,
            "speech_upload_not_found"
        );
        fixture.service.shutdown().await;
        assert_eq!(fixture.transport.command_count(), 4);
    }
}
