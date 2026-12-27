//! End-to-end HTTP tests for attachment preview using real Axum servers, a local
//! mock preview Worker over TCP, temporary directories, and in-memory store/auth
//! ports. No PostgreSQL and no real LibreOffice execution are involved; these tests
//! do not claim real Office rendering acceptance.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::post,
};
use dsh_connect_adapter::{
    attachment_preview::{
        OfficePreviewError as AdapterPreviewError, OfficePreviewOutcome as AdapterPreviewOutcome,
        OfficePreviewPort, PreviewService as AdapterPreviewService,
    },
    attachments::AttachmentService,
    event_hub::EventHub,
};
use dsh_connect_app::{
    AdminDevice, AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentRecord,
    AttachmentStore, CommandActor, CommandEnvelope, CommandFailure, CommandTransport,
    CommandTransportProvider, DeviceIdentity, DeviceStore, DeviceStoreError, EventAuthorizer,
    MobileActor, MobileAuthService, MobileAuthStore, MobileCredential, MobileDevice,
    MobileLoginUser, MobilePlatform, MobileStoreError, MobileUser, PromptAccessError,
    PromptAuthorizer, RefreshRotation, device_token_hash,
};
use dsh_connect_domain::{
    CommandMethod, DeviceId, MobileDeviceId, Role, Scope, SessionId, UserId, WorkspaceId,
};
use dsh_connect_infrastructure::preview::{
    CONVERTER_VERSION, EXTENSION_HEADER, MAX_PREVIEW_CONCURRENCY,
    OfficePreview as CoreOfficePreview, PreviewConfig as CorePreviewConfig, PreviewConfigError,
    PreviewError as CorePreviewError, PreviewService as CorePreviewService, preview_cache_key,
};
use reqwest::Client;
use secrecy::SecretString;
use sha2::{Digest, Sha256};
use time::{Duration as TimeDuration, OffsetDateTime};
use tokio::{
    sync::{Semaphore, mpsc},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

const PHONE_TOKEN_A: &str = "mobile-access-token-a";
const PHONE_TOKEN_B: &str = "mobile-access-token-b";
const DEVICE_TOKEN: &str = "connector-device-token";
const WORKER_TOKEN: &str = "preview-worker-secret-token";

const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME: &str = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now() -> OffsetDateTime {
    OffsetDateTime::now_utc()
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn expected_preview_key(original_sha: &str) -> String {
    sha256_hex(format!("{original_sha}\x00{CONVERTER_VERSION}").as_bytes())
}

fn expected_device_id() -> DeviceId {
    DeviceId::new("dev-preview").expect("device id")
}

fn expected_workspace_id() -> WorkspaceId {
    WorkspaceId::new("ws-preview").expect("workspace id")
}

fn expected_session_id() -> SessionId {
    SessionId::new("sess-preview").expect("session id")
}

fn user_a_id() -> UserId {
    UserId::new("user-preview-a").expect("user id")
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static SEQUENCE: AtomicU64 = AtomicU64::new(1);
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "dsh-preview-rs-test-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temporary preview directory");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct HttpServer {
    address: std::net::SocketAddr,
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl HttpServer {
    async fn start(router: Router) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let address = listener.local_addr().expect("local address");
        let cancel = CancellationToken::new();
        let shutdown = cancel.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async move { shutdown.cancelled().await })
                .await
                .expect("serve local test router");
        });
        Self {
            address,
            cancel,
            task: Some(task),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{}", self.address, path)
    }

    async fn stop(mut self) {
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for HttpServer {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[derive(Default)]
struct MemoryAttachmentStore {
    records: Mutex<HashMap<String, AttachmentRecord>>,
    blobs: Mutex<HashMap<String, AttachmentBlob>>,
    touches: Mutex<Vec<(String, OffsetDateTime)>>,
}

impl MemoryAttachmentStore {
    fn insert(&self, record: AttachmentRecord) {
        lock(&self.records).insert(record.id.clone(), record);
    }

    fn get_sync(&self, id: &str) -> Option<AttachmentRecord> {
        lock(&self.records).get(id).cloned()
    }

    fn state(&self, id: &str) -> String {
        self.get_sync(id)
            .map(|record| record.state)
            .unwrap_or_default()
    }

    fn touch_count(&self, sha256: &str) -> usize {
        lock(&self.touches)
            .iter()
            .filter(|(id, _)| id == sha256)
            .count()
    }
}

#[async_trait]
impl AttachmentStore for MemoryAttachmentStore {
    async fn put_blob(&self, blob: &AttachmentBlob) -> Result<(), AttachmentError> {
        lock(&self.blobs).insert(blob.sha256.clone(), blob.clone());
        Ok(())
    }

    async fn touch_blob(&self, sha256: &str, now: OffsetDateTime) -> Result<(), AttachmentError> {
        lock(&self.touches).push((sha256.to_owned(), now));
        Ok(())
    }

    async fn create_upload(
        &self,
        record: &AttachmentRecord,
        _now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        self.insert(record.clone());
        Ok(())
    }

    async fn get(&self, attachment_id: &str) -> Result<Option<AttachmentRecord>, AttachmentError> {
        Ok(self.get_sync(attachment_id))
    }

    async fn learn_declarations(
        &self,
        _declarations: &[AttachmentDeclaration],
        _now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        Ok(())
    }

    async fn begin_fetch(
        &self,
        attachment_id: &str,
        _now: OffsetDateTime,
    ) -> Result<bool, AttachmentError> {
        let mut records = lock(&self.records);
        let Some(record) = records.get_mut(attachment_id) else {
            return Ok(false);
        };
        if matches!(record.state.as_str(), "known" | "failed" | "unavailable") {
            record.state = "fetching".to_owned();
            record.error_code = None;
            return Ok(true);
        }
        Ok(false)
    }

    async fn complete_fetch(
        &self,
        attachment_id: &str,
        sha256: &str,
        bytes: i64,
        _now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        let mut records = lock(&self.records);
        let record = records
            .get_mut(attachment_id)
            .ok_or(AttachmentError::NotFound)?;
        record.state = "ready".to_owned();
        record.sha256 = Some(sha256.to_owned());
        record.bytes = bytes;
        record.error_code = None;
        Ok(())
    }

    async fn fail_fetch(
        &self,
        attachment_id: &str,
        error_code: &str,
        _now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        let mut records = lock(&self.records);
        let record = records
            .get_mut(attachment_id)
            .ok_or(AttachmentError::NotFound)?;
        record.state = "failed".to_owned();
        record.error_code = Some(error_code.to_owned());
        Ok(())
    }

    async fn fail_fetch_if_fetching(
        &self,
        attachment_id: &str,
        error_code: &str,
        _now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        let mut records = lock(&self.records);
        if let Some(record) = records.get_mut(attachment_id)
            && record.state == "fetching"
        {
            record.state = "failed".to_owned();
            record.error_code = Some(error_code.to_owned());
        }
        Ok(())
    }

    async fn recover_fetches(&self, _now: OffsetDateTime) -> Result<(), AttachmentError> {
        let mut records = lock(&self.records);
        for record in records.values_mut() {
            if record.state == "fetching" {
                record.state = "known".to_owned();
                record.error_code = None;
            }
        }
        Ok(())
    }
}

struct FakeMobileAuthStore {
    actors_by_token_hash: HashMap<String, MobileActor>,
}

#[async_trait]
impl MobileAuthStore for FakeMobileAuthStore {
    async fn user_for_login(
        &self,
        _normalized_email: &str,
    ) -> Result<Option<MobileLoginUser>, MobileStoreError> {
        Ok(None)
    }

    async fn register_device(
        &self,
        _device: &MobileDevice,
        _credential: &MobileCredential,
    ) -> Result<Option<MobileActor>, MobileStoreError> {
        Ok(None)
    }

    async fn list_devices(&self) -> Result<Vec<MobileDevice>, MobileStoreError> {
        Ok(Vec::new())
    }

    async fn list_devices_for_user(
        &self,
        _user_id: &UserId,
    ) -> Result<Vec<MobileDevice>, MobileStoreError> {
        Ok(Vec::new())
    }

    async fn authenticate_access(
        &self,
        token_hash: &str,
        _now: OffsetDateTime,
    ) -> Result<Option<MobileActor>, MobileStoreError> {
        Ok(self.actors_by_token_hash.get(token_hash).cloned())
    }

    async fn rotate_refresh(
        &self,
        _presented_hash: &str,
        _credential: &MobileCredential,
        _reuse_grace: Duration,
        _now: OffsetDateTime,
    ) -> Result<Option<RefreshRotation>, MobileStoreError> {
        Ok(None)
    }

    async fn revoke_device(
        &self,
        _device_id: &MobileDeviceId,
        _now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError> {
        Ok(false)
    }

    async fn revoke_device_for_user(
        &self,
        _user_id: &UserId,
        _device_id: &MobileDeviceId,
        _now: OffsetDateTime,
    ) -> Result<bool, MobileStoreError> {
        Ok(false)
    }
}

fn mobile_actor(user_suffix: &str) -> MobileActor {
    let now = now();
    let user_id = UserId::new(format!("user-preview-{user_suffix}")).expect("user id");
    MobileActor {
        user: MobileUser {
            id: user_id.clone(),
            email: format!("{user_suffix}@example.test"),
            display_name: user_suffix.to_owned(),
            role: Role::Owner,
        },
        device: MobileDevice {
            id: MobileDeviceId::new(format!("mob-{user_suffix}")).expect("mobile device id"),
            user_id,
            device_name: "Preview Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
            status: "active".to_owned(),
            created_at: now,
            updated_at: now,
            last_seen_at: Some(now),
            revoked_at: None,
        },
    }
}

struct FakeAccess {
    allow: AtomicBool,
}

#[async_trait]
impl EventAuthorizer for FakeAccess {
    async fn allow_read(
        &self,
        actor: &CommandActor,
        device_id: &DeviceId,
        workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        Ok(self.allow.load(Ordering::SeqCst)
            && actor == &CommandActor::Mobile(user_a_id())
            && device_id == &expected_device_id()
            && workspace_id == &expected_workspace_id())
    }

    async fn effective_scopes(
        &self,
        _actor: &CommandActor,
        _device_id: &DeviceId,
        _workspace_id: &WorkspaceId,
    ) -> Result<Vec<Scope>, PromptAccessError> {
        Ok(vec![Scope::Read])
    }

    async fn allow_approve(
        &self,
        _actor: &CommandActor,
        _device_id: &DeviceId,
        _workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        Ok(false)
    }
}

#[async_trait]
impl PromptAuthorizer for FakeAccess {
    async fn allow_prompt(
        &self,
        _actor: &CommandActor,
        _device_id: &DeviceId,
        _workspace_id: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        Ok(true)
    }
}

struct FakeDeviceStore;

#[async_trait]
impl DeviceStore for FakeDeviceStore {
    async fn authenticate(
        &self,
        token_hash: &str,
        _now: OffsetDateTime,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        if token_hash == device_token_hash(DEVICE_TOKEN) {
            Ok(Some(DeviceIdentity {
                device_id: expected_device_id(),
            }))
        } else {
            Ok(None)
        }
    }

    async fn revalidate(
        &self,
        _device_id: &DeviceId,
        _token_hash: &str,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        Ok(None)
    }

    async fn mark_offline(
        &self,
        _device_id: &DeviceId,
        _now: OffsetDateTime,
    ) -> Result<(), DeviceStoreError> {
        Ok(())
    }

    async fn revoke(
        &self,
        _device_id: &DeviceId,
        _now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError> {
        Ok(false)
    }

    async fn revoke_for_owner(
        &self,
        _device_id: &DeviceId,
        _owner_user_id: &UserId,
        _now: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError> {
        Ok(false)
    }

    async fn list(&self) -> Result<Vec<AdminDevice>, DeviceStoreError> {
        Ok(Vec::new())
    }

    async fn rename(
        &self,
        _device_id: &DeviceId,
        _device_name: &str,
        _now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError> {
        Ok(None)
    }

    async fn rename_for_owner(
        &self,
        _device_id: &DeviceId,
        _owner_user_id: &UserId,
        _device_name: &str,
        _now: OffsetDateTime,
    ) -> Result<Option<AdminDevice>, DeviceStoreError> {
        Ok(None)
    }

    async fn delete(&self, _device_id: &DeviceId) -> Result<bool, DeviceStoreError> {
        Ok(false)
    }

    async fn workspace_names(
        &self,
        _device_id: &DeviceId,
        _workspace_id: &WorkspaceId,
    ) -> Result<Option<(String, String)>, DeviceStoreError> {
        Ok(None)
    }
}

struct FakeTransport {
    started_tx: mpsc::UnboundedSender<String>,
    gate: Arc<Semaphore>,
    hold: AtomicBool,
    commands: Mutex<Vec<serde_json::Value>>,
}

#[async_trait]
impl CommandTransport for FakeTransport {
    async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        assert_eq!(command.method, CommandMethod::SessionAttachmentFetch);
        let params: serde_json::Value =
            serde_json::from_slice(&command.params).expect("fetch params JSON");
        assert_eq!(
            params.get("deviceId").and_then(|value| value.as_str()),
            None,
            "fetch params do not need extra deviceId"
        );
        assert_eq!(
            params.get("sessionId").and_then(|value| value.as_str()),
            Some(expected_session_id().as_str())
        );
        assert_eq!(
            params.get("workspaceId").and_then(|value| value.as_str()),
            Some(expected_workspace_id().as_str())
        );
        let attachment_id = params
            .get("attachmentId")
            .and_then(|value| value.as_str())
            .expect("attachmentId param")
            .to_owned();
        lock(&self.commands).push(params);
        let _ = self.started_tx.send(attachment_id);
        if self.hold.load(Ordering::SeqCst)
            && let Ok(permit) = self.gate.clone().acquire_owned().await
        {
            permit.forget();
        }
        Ok(b"{\"status\":\"ready\"}".to_vec())
    }
}

struct FakeTransports {
    transport: Arc<FakeTransport>,
}

impl CommandTransportProvider for FakeTransports {
    fn transport_for(&self, _device_id: &DeviceId) -> Option<Arc<dyn CommandTransport>> {
        Some(self.transport.clone())
    }
}

#[derive(Clone)]
struct WorkerRequest {
    authorization: Option<String>,
    extension: Option<String>,
    content_type: Option<String>,
    body: Vec<u8>,
}

type WorkerResponder = dyn Fn(WorkerRequest, usize) -> Pin<Box<dyn Future<Output = (StatusCode, Vec<u8>)> + Send>>
    + Send
    + Sync;

struct WorkerState {
    calls: AtomicUsize,
    active: AtomicUsize,
    max_active: AtomicUsize,
    requests: Mutex<Vec<WorkerRequest>>,
    responder: Arc<WorkerResponder>,
}

async fn worker_convert(
    State(state): State<Arc<WorkerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let index = state.calls.fetch_add(1, Ordering::SeqCst) + 1;
    let active = state.active.fetch_add(1, Ordering::SeqCst) + 1;
    state.max_active.fetch_max(active, Ordering::SeqCst);
    let request = WorkerRequest {
        authorization: headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        extension: headers
            .get(EXTENSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        content_type: headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        body: body.to_vec(),
    };
    lock(&state.requests).push(request.clone());
    let (status, bytes) = (state.responder)(request, index).await;
    state.active.fetch_sub(1, Ordering::SeqCst);
    let mut response = (status, bytes).into_response();
    response
        .headers_mut()
        .insert(CONTENT_TYPE, "application/pdf".parse().expect("header"));
    response
}

async fn start_worker<F, Fut>(responder: F) -> (HttpServer, Arc<WorkerState>)
where
    F: Fn(WorkerRequest, usize) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = (StatusCode, Vec<u8>)> + Send + 'static,
{
    let responder = Arc::new(move |request: WorkerRequest, index: usize| {
        Box::pin(responder(request, index))
            as Pin<Box<dyn Future<Output = (StatusCode, Vec<u8>)> + Send>>
    });
    let state = Arc::new(WorkerState {
        calls: AtomicUsize::new(0),
        active: AtomicUsize::new(0),
        max_active: AtomicUsize::new(0),
        requests: Mutex::new(Vec::new()),
        responder,
    });
    let router = Router::new()
        .route("/convert", post(worker_convert))
        .route("/base/convert", post(worker_convert))
        .layer(DefaultBodyLimit::max(16 << 20))
        .with_state(state.clone());
    (HttpServer::start(router).await, state)
}

struct HarnessOptions {
    mode: &'static str,
    worker_url: Option<String>,
    worker_token: Option<&'static str>,
    timeout: Duration,
    max_preview_bytes: usize,
}

impl Default for HarnessOptions {
    fn default() -> Self {
        Self {
            mode: "read",
            worker_url: None,
            worker_token: Some(WORKER_TOKEN),
            timeout: Duration::from_secs(3),
            max_preview_bytes: 50 << 20,
        }
    }
}

struct Harness {
    temp: TempDir,
    store: Arc<MemoryAttachmentStore>,
    access: Arc<FakeAccess>,
    transport: Arc<FakeTransport>,
    started_rx: mpsc::UnboundedReceiver<String>,
    core: CorePreviewService,
    attachments: AttachmentService,
    server: HttpServer,
    client: Client,
}

impl Harness {
    async fn new(options: HarnessOptions) -> Self {
        let temp = TempDir::new();
        let store = Arc::new(MemoryAttachmentStore::default());
        let access = Arc::new(FakeAccess {
            allow: AtomicBool::new(true),
        });
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        let transport = Arc::new(FakeTransport {
            started_tx,
            gate: Arc::new(Semaphore::new(0)),
            hold: AtomicBool::new(true),
            commands: Mutex::new(Vec::new()),
        });

        let mut auth_tokens = HashMap::new();
        auth_tokens.insert(sha256_hex(PHONE_TOKEN_A.as_bytes()), mobile_actor("a"));
        auth_tokens.insert(sha256_hex(PHONE_TOKEN_B.as_bytes()), mobile_actor("b"));
        let auth = MobileAuthService::new(Arc::new(FakeMobileAuthStore {
            actors_by_token_hash: auth_tokens,
        }));

        let attachments = AttachmentService::new(
            store.clone(),
            access.clone(),
            access.clone(),
            Arc::new(FakeDeviceStore),
            Arc::new(FakeTransports {
                transport: transport.clone(),
            }),
            EventHub::new(),
            temp.path().to_path_buf(),
            options.mode,
        );

        let core = CorePreviewService::new(
            CorePreviewConfig::new(
                options.worker_url.clone(),
                options
                    .worker_token
                    .map(|token| SecretString::from(token.to_owned())),
                options.timeout,
                options.max_preview_bytes,
                temp.path().to_path_buf(),
            )
            .with_attachment_store(store.clone()),
        )
        .expect("valid preview config");

        let port =
            OfficePreviewPort::new(core.is_worker_configured(), options.max_preview_bytes, {
                let core = core.clone();
                move |original_sha256, extension| {
                    let core = core.clone();
                    async move {
                        match core.office_preview(&original_sha256, &extension).await {
                            Ok(CoreOfficePreview::Converting) => {
                                Ok(AdapterPreviewOutcome::Converting)
                            }
                            Ok(CoreOfficePreview::Ready { bytes, key }) => {
                                Ok(AdapterPreviewOutcome::Ready { bytes, key })
                            }
                            Err(CorePreviewError::WorkerNotConfigured) => {
                                Err(AdapterPreviewError::WorkerNotConfigured)
                            }
                            Err(CorePreviewError::Unavailable) => {
                                Err(AdapterPreviewError::Unavailable)
                            }
                            Err(CorePreviewError::TooLarge) => Err(AdapterPreviewError::TooLarge),
                            Err(CorePreviewError::Failed) => Err(AdapterPreviewError::Failed),
                            Err(CorePreviewError::Internal) => Err(AdapterPreviewError::Internal),
                        }
                    }
                }
            });
        let preview = AdapterPreviewService::new(attachments.clone(), Some(port));
        let router = attachments.router(auth.clone()).merge(preview.router(auth));
        let server = HttpServer::start(router).await;

        Self {
            temp,
            store,
            access,
            transport,
            started_rx,
            core,
            attachments,
            server,
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .expect("test HTTP client"),
        }
    }

    fn blob_path(&self, sha256: &str) -> PathBuf {
        self.temp.path().join(&sha256[..2]).join(sha256)
    }

    async fn seed_ready(&self, id: &str, name: &str, mime: &str, data: &[u8]) -> String {
        self.seed_ready_with_device(id, name, mime, data).await
    }

    async fn seed_ready_with_device(
        &self,
        id: &str,
        name: &str,
        mime: &str,
        data: &[u8],
    ) -> String {
        let sha256 = sha256_hex(data);
        let path = self.blob_path(&sha256);
        tokio::fs::create_dir_all(path.parent().expect("parent"))
            .await
            .expect("create blob dir");
        tokio::fs::write(&path, data).await.expect("write blob");
        let timestamp = now();
        self.store
            .put_blob(&AttachmentBlob {
                sha256: sha256.clone(),
                mime: mime.to_owned(),
                bytes: data.len() as i64,
                storage_path: path.to_string_lossy().into_owned(),
                created_at: timestamp,
            })
            .await
            .expect("put blob");
        self.store.insert(AttachmentRecord {
            id: id.to_owned(),
            device_id: expected_device_id(),
            mobile_device_id: None,
            session_id: expected_session_id(),
            workspace_id: expected_workspace_id(),
            source: "deliverable".to_owned(),
            kind: "file".to_owned(),
            display_name: name.to_owned(),
            mime: mime.to_owned(),
            bytes: data.len() as i64,
            sha256: Some(sha256.clone()),
            description: None,
            state: "ready".to_owned(),
            error_code: None,
            expires_at: timestamp + TimeDuration::hours(1),
        });
        sha256
    }

    fn seed_known(&self, id: &str, name: &str, mime: &str, bytes: usize) {
        self.store.insert(AttachmentRecord {
            id: id.to_owned(),
            device_id: expected_device_id(),
            mobile_device_id: None,
            session_id: expected_session_id(),
            workspace_id: expected_workspace_id(),
            source: "deliverable".to_owned(),
            kind: "file".to_owned(),
            display_name: name.to_owned(),
            mime: mime.to_owned(),
            bytes: bytes as i64,
            sha256: None,
            description: None,
            state: "known".to_owned(),
            error_code: None,
            expires_at: now() + TimeDuration::hours(1),
        });
    }

    async fn get_preview_with(
        &self,
        id: &str,
        token: Option<&str>,
        if_none_match: Option<&str>,
        extra_query: &str,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut url = self
            .server
            .url(&format!("/v1/mobile/attachments/{id}/preview"));
        if !extra_query.is_empty() {
            url.push('?');
            url.push_str(extra_query);
        }
        let mut request = self.client.get(url);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(value) = if_none_match {
            request = request.header("If-None-Match", value);
        }
        let response = request.send().await.expect("preview request");
        let status = response.status();
        let headers = response.headers().clone();
        let body = response.bytes().await.expect("preview body").to_vec();
        (status, headers, body)
    }

    async fn get_preview(&self, id: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
        self.get_preview_with(id, Some(PHONE_TOKEN_A), None, "")
            .await
    }

    async fn wait_terminal(&self, id: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            let result = self.get_preview(id).await;
            if result.0 != StatusCode::ACCEPTED {
                return result;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "preview for {id} stayed pending beyond deadline"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    async fn connector_upload(&self, id: &str, data: &[u8]) {
        let response = self
            .client
            .post(self.server.url(&format!("/v1/connector/attachments/{id}")))
            .bearer_auth(DEVICE_TOKEN)
            .header("X-DSH-Attachment-Session", expected_session_id().as_str())
            .header("X-DSH-Attachment-Bytes", data.len().to_string())
            .header("X-DSH-Attachment-Sha256", sha256_hex(data))
            .body(data.to_vec())
            .send()
            .await
            .expect("connector upload");
        let status = response.status();
        let body = response.bytes().await.expect("upload body");
        assert_eq!(status, StatusCode::OK, "connector upload body={body:?}");
    }
}

fn assert_pending(response: &(StatusCode, HeaderMap, Vec<u8>), expected_state: &str) {
    assert_eq!(response.0, StatusCode::ACCEPTED, "body={:?}", response.2);
    assert_eq!(
        response.1.get("Retry-After").and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let value: serde_json::Value = serde_json::from_slice(&response.2).expect("pending JSON");
    assert_eq!(
        value.get("state").and_then(|v| v.as_str()),
        Some(expected_state)
    );
    assert_eq!(
        value.get("retryAfterMs").and_then(|v| v.as_u64()),
        Some(1000)
    );
}

fn assert_api_error(response: &(StatusCode, HeaderMap, Vec<u8>), status: u16, code: &str) {
    assert_eq!(response.0.as_u16(), status, "body={:?}", response.2);
    let value: serde_json::Value = serde_json::from_slice(&response.2).expect("error JSON");
    assert_eq!(
        value
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(|v| v.as_str()),
        Some(code),
        "unexpected error body {:?}",
        response.2
    );
}

fn assert_pdf_response(
    response: &(StatusCode, HeaderMap, Vec<u8>),
    expected_body: &[u8],
    expected_tag: &str,
) {
    assert_eq!(response.0, StatusCode::OK, "body={:?}", response.2);
    assert_eq!(response.2, expected_body);
    assert_eq!(
        response.1.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("application/pdf")
    );
    assert_eq!(
        response
            .1
            .get("Content-Disposition")
            .and_then(|v| v.to_str().ok()),
        Some("inline")
    );
    assert_eq!(
        response
            .1
            .get("X-Content-Type-Options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        response.1.get("ETag").and_then(|v| v.to_str().ok()),
        Some(format!("\"{expected_tag}\"").as_str())
    );
    assert_eq!(
        response
            .1
            .get("Cache-Control")
            .and_then(|v| v.to_str().ok()),
        Some("private, max-age=300")
    );
}

#[test]
fn cache_key_formula_and_format_helpers() {
    let sha = "0123456789abcdef".repeat(4);
    let mut hasher = Sha256::new();
    hasher.update(sha.as_bytes());
    hasher.update(b"\x00libreoffice-pdf-v1");
    let expected = hex::encode(hasher.finalize());
    assert_eq!(preview_cache_key(&sha), expected);
    assert_eq!(
        dsh_connect_adapter::attachment_preview::office_extension("a.DOCX", "text/plain")
            .as_deref(),
        Some("docx")
    );
    assert_eq!(
        dsh_connect_adapter::attachment_preview::office_extension(
            "noext",
            "application/msword; charset=x"
        )
        .as_deref(),
        Some("doc")
    );
    assert_eq!(
        dsh_connect_adapter::attachment_preview::office_extension("evil.docx.exe", DOCX_MIME),
        None
    );
    assert!(dsh_connect_adapter::attachment_preview::is_pdf(
        "misleading.docx",
        "application/pdf; charset=utf-8"
    ));
}

#[test]
fn preview_config_rejects_invalid_urls_tokens_and_limits() {
    let dir = std::env::temp_dir().join("preview-config-test");
    let token = || Some(SecretString::from(WORKER_TOKEN.to_owned()));
    for bad in [
        "ftp://127.0.0.1:8788",
        "http://user:pw@127.0.0.1:8788",
        "http://127.0.0.1:8788?token=x",
        "http://127.0.0.1:8788#frag",
        "not-a-url",
        "",
    ] {
        let result = CorePreviewService::new(CorePreviewConfig::new(
            Some(bad.to_owned()),
            token(),
            Duration::from_secs(1),
            1024,
            dir.clone(),
        ));
        if bad.is_empty() {
            assert!(result.is_ok(), "blank URL means disabled worker");
        } else {
            assert!(
                matches!(result, Err(PreviewConfigError::InvalidWorkerUrl)),
                "accepted {bad}"
            );
        }
    }
    assert!(matches!(
        CorePreviewService::new(CorePreviewConfig::new(
            Some("http://127.0.0.1:8788".to_owned()),
            None,
            Duration::from_secs(1),
            1024,
            dir.clone(),
        )),
        Err(PreviewConfigError::InvalidWorkerToken)
    ));
    assert!(matches!(
        CorePreviewService::new(CorePreviewConfig::new(
            Some("http://127.0.0.1:8788".to_owned()),
            Some(SecretString::from("bad\ntoken".to_owned())),
            Duration::from_secs(1),
            1024,
            dir.clone(),
        )),
        Err(PreviewConfigError::InvalidWorkerToken)
    ));
    assert!(matches!(
        CorePreviewService::new(CorePreviewConfig::new(
            None,
            None,
            Duration::ZERO,
            1024,
            dir,
        )),
        Err(PreviewConfigError::InvalidLimits)
    ));
}

#[tokio::test]
async fn pdf_preview_direct_headers_etag_304_and_authorization_gates() {
    let (worker, worker_state) =
        start_worker(|_, _| async { (StatusCode::OK, b"%PDF-should-not-be-called".to_vec()) })
            .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;

    let pdf = b"%PDF-1.7\noriginal-pdf-body".to_vec();
    let sha = harness
        .seed_ready(
            "att_pdfpreview111111",
            "report.pdf",
            "application/pdf",
            &pdf,
        )
        .await;
    let sha_mime = harness
        .seed_ready(
            "att_pdfmime11111111",
            "misleading.docx",
            "application/pdf; charset=binary",
            &pdf,
        )
        .await;
    assert_eq!(sha, sha_mime);

    let first = harness.get_preview("att_pdfpreview111111").await;
    assert_pdf_response(&first, &pdf, &sha);
    let etag = format!("\"{sha}\"");
    for candidate in [etag.as_str(), "*", "\"unrelated\""] {
        let response = harness
            .get_preview_with(
                "att_pdfpreview111111",
                Some(PHONE_TOKEN_A),
                Some(candidate),
                "",
            )
            .await;
        if candidate == "\"unrelated\"" {
            assert_eq!(response.0, StatusCode::OK);
        } else {
            assert_eq!(response.0, StatusCode::NOT_MODIFIED);
            assert!(response.2.is_empty());
            assert_eq!(
                response.1.get("ETag").and_then(|v| v.to_str().ok()),
                Some(etag.as_str())
            );
        }
    }
    let weak = format!("W/{etag}");
    let weak_304 = harness
        .get_preview_with("att_pdfpreview111111", Some(PHONE_TOKEN_A), Some(&weak), "")
        .await;
    assert_eq!(weak_304.0, StatusCode::NOT_MODIFIED);
    let list_304 = harness
        .get_preview_with(
            "att_pdfpreview111111",
            Some(PHONE_TOKEN_A),
            Some(&format!("\"other-tag\", {etag}")),
            "",
        )
        .await;
    assert_eq!(list_304.0, StatusCode::NOT_MODIFIED);

    let mime_pdf = harness.get_preview("att_pdfmime11111111").await;
    assert_pdf_response(&mime_pdf, &pdf, &sha);

    // Original download route remains unchanged and independent of preview cache.
    let original = harness
        .client
        .get(
            harness
                .server
                .url("/v1/mobile/attachments/att_pdfpreview111111"),
        )
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("original download");
    assert_eq!(original.status(), StatusCode::OK);
    assert_eq!(
        original.bytes().await.expect("original bytes").as_ref(),
        pdf.as_slice()
    );

    // Revocation is checked before If-None-Match can turn into a 304.
    harness.access.allow.store(false, Ordering::SeqCst);
    let revoked = harness
        .get_preview_with("att_pdfpreview111111", Some(PHONE_TOKEN_A), Some(&etag), "")
        .await;
    assert_api_error(&revoked, 403, "forbidden");
    harness.access.allow.store(true, Ordering::SeqCst);

    // Another user's token and phone-supplied ownership query cannot bypass row grants.
    let other_user = harness
        .get_preview_with("att_pdfpreview111111", Some(PHONE_TOKEN_B), Some(&etag), "")
        .await;
    assert_api_error(&other_user, 403, "forbidden");
    let forged_query = harness
        .get_preview_with(
            "att_pdfpreview111111",
            Some(PHONE_TOKEN_A),
            None,
            "deviceId=other&workspaceId=other",
        )
        .await;
    assert_pdf_response(&forged_query, &pdf, &sha);

    let no_token = harness
        .get_preview_with(
            "att_pdfpreview111111",
            None,
            None,
            "accessToken=mobile-access-token-a",
        )
        .await;
    assert_api_error(&no_token, 401, "unauthorized");
    let bad_token = harness
        .get_preview_with("att_pdfpreview111111", Some("wrong-token"), None, "")
        .await;
    assert_api_error(&bad_token, 401, "unauthorized");
    let bad_id = harness.get_preview("bad").await;
    assert_api_error(&bad_id, 400, "invalid_request");
    let missing = harness.get_preview("att_missing12345").await;
    assert_api_error(&missing, 404, "not_found");

    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 0);
    worker.stop().await;

    let disabled = Harness::new(HarnessOptions {
        mode: "off",
        ..HarnessOptions::default()
    })
    .await;
    disabled
        .seed_ready("att_offpreview11111", "a.pdf", "application/pdf", &pdf)
        .await;
    let off = disabled.get_preview("att_offpreview11111").await;
    assert_api_error(&off, 404, "not_found");
}

#[tokio::test]
async fn office_extensions_and_mime_mapping_convert_via_worker() {
    let (worker, worker_state) = start_worker(|request, _| async move {
        let extension = request.extension.unwrap_or_default();
        let mut pdf = b"%PDF-1.4\next=".to_vec();
        pdf.extend_from_slice(extension.as_bytes());
        (StatusCode::OK, pdf)
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;

    let cases: Vec<(&str, &str, &str, &str)> = vec![
        (
            "att_extdoc111111111",
            "a.doc",
            "application/octet-stream",
            "doc",
        ),
        ("att_extdocx11111111", "a.DOCX", DOCX_MIME, "docx"),
        (
            "att_extppt111111111",
            "a.ppt",
            "application/octet-stream",
            "ppt",
        ),
        ("att_extpptx11111111", "a.pptx", PPTX_MIME, "pptx"),
        (
            "att_extxls111111111",
            "a.xls",
            "application/octet-stream",
            "xls",
        ),
        ("att_extxlsx11111111", "a.xlsx", XLSX_MIME, "xlsx"),
        (
            "att_mimedoc11111111",
            "noext-doc",
            "application/msword",
            "doc",
        ),
        (
            "att_mimedocx1111111",
            "noext-docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "docx",
        ),
        (
            "att_mimeppt11111111",
            "slides",
            "application/vnd.ms-powerpoint; charset=x",
            "ppt",
        ),
        ("att_mimepptx1111111", "slides2", PPTX_MIME, "pptx"),
        (
            "att_mimexls11111111",
            "sheet",
            "application/vnd.ms-excel",
            "xls",
        ),
        ("att_mimexlsx1111111", "book", XLSX_MIME, "xlsx"),
    ];
    for (index, (id, name, mime, expected_ext)) in cases.iter().enumerate() {
        let data = format!("office-source-bytes-{index}-{expected_ext}").into_bytes();
        harness.seed_ready(id, name, mime, &data).await;
        let pending = harness.get_preview(id).await;
        assert_pending(&pending, "converting");
        let done = harness.wait_terminal(id).await;
        let mut expected_pdf = b"%PDF-1.4\next=".to_vec();
        expected_pdf.extend_from_slice(expected_ext.as_bytes());
        assert_eq!(done.0, StatusCode::OK, "case {name}: {:?}", done.2);
        assert_eq!(done.2, expected_pdf);
    }

    assert_eq!(worker_state.calls.load(Ordering::SeqCst), cases.len());
    let requests = lock(&worker_state.requests);
    for (index, (request, case)) in requests.iter().zip(cases.iter()).enumerate() {
        assert_eq!(
            request.authorization.as_deref(),
            Some("Bearer preview-worker-secret-token")
        );
        assert_eq!(request.extension.as_deref(), Some(case.3));
        assert_eq!(
            request.content_type.as_deref(),
            Some("application/octet-stream")
        );
        assert!(
            request
                .body
                .starts_with(format!("office-source-bytes-{index}-").as_bytes())
        );
    }
}

#[tokio::test]
async fn unsupported_format_returns_415_without_fetching_or_calling_worker() {
    let (worker, worker_state) =
        start_worker(|_, _| async { (StatusCode::OK, b"%PDF-unexpected".to_vec()) }).await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;

    harness.seed_known("att_plaintext111111", "notes.txt", "text/plain", 5);
    harness.seed_known("att_zipformat111111", "bundle.zip", "application/zip", 12);
    harness.seed_known("att_fakeoffice11111", "payload.docx.exe", DOCX_MIME, 12);
    for id in [
        "att_plaintext111111",
        "att_zipformat111111",
        "att_fakeoffice11111",
    ] {
        let response = harness.get_preview(id).await;
        assert_api_error(&response, 415, "preview_unsupported");
        assert_eq!(
            harness.store.state(id),
            "known",
            "unsupported format must not fetch"
        );
    }
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 0);
    assert_eq!(lock(&harness.transport.commands).len(), 0);
}

#[tokio::test]
async fn unconfigured_worker_returns_503_before_fetch_and_pdf_still_works() {
    let harness = Harness::new(HarnessOptions {
        worker_url: None,
        worker_token: None,
        ..HarnessOptions::default()
    })
    .await;
    let pdf = b"%PDF-1.7\nstandalone-pdf".to_vec();
    let sha = harness
        .seed_ready("att_pdfnoworker1111", "a.pdf", "application/pdf", &pdf)
        .await;
    let pdf_response = harness.get_preview("att_pdfnoworker1111").await;
    assert_pdf_response(&pdf_response, &pdf, &sha);

    harness.seed_known("att_pptxnoworker111", "deck.pptx", PPTX_MIME, 10);
    let unavailable = harness.get_preview("att_pptxnoworker111").await;
    assert_api_error(&unavailable, 503, "preview_unavailable");
    assert_eq!(harness.store.state("att_pptxnoworker111"), "known");

    let office = b"cached-office-body".to_vec();
    let office_sha = harness
        .seed_ready("att_docxnoworker111", "a.docx", DOCX_MIME, &office)
        .await;
    let key = expected_preview_key(&office_sha);
    let cached_etag = format!("\"{key}\"");
    let cached_unavailable = harness
        .get_preview_with(
            "att_docxnoworker111",
            Some(PHONE_TOKEN_A),
            Some(&cached_etag),
            "",
        )
        .await;
    assert_api_error(&cached_unavailable, 503, "preview_unavailable");
    assert_eq!(lock(&harness.transport.commands).len(), 0);
}

#[tokio::test]
async fn preview_size_limits_return_413_and_leave_rows_unchanged() {
    let (worker, worker_state) = start_worker(|_, _| async {
        // 2 KiB PDF, larger than max_preview_bytes=1024 below.
        let mut pdf = b"%PDF-1.7\n".to_vec();
        pdf.resize(2048, b'x');
        (StatusCode::OK, pdf)
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        max_preview_bytes: 1024,
        ..HarnessOptions::default()
    })
    .await;

    let mut big_pdf = b"%PDF-1.7\n".to_vec();
    big_pdf.resize(2048, b'a');
    harness
        .seed_ready(
            "att_bigpdf111111111",
            "big.pdf",
            "application/pdf",
            &big_pdf,
        )
        .await;
    let pdf_too_large = harness.get_preview("att_bigpdf111111111").await;
    assert_api_error(&pdf_too_large, 413, "payload_too_large");

    let mut big_office = b"PK".to_vec();
    big_office.resize(2048, b'b');
    harness
        .seed_ready("att_bigdocx11111111", "big.docx", DOCX_MIME, &big_office)
        .await;
    let office_too_large = harness.get_preview("att_bigdocx11111111").await;
    assert_api_error(&office_too_large, 413, "payload_too_large");
    assert_eq!(harness.store.state("att_bigdocx11111111"), "ready");

    harness.seed_known("att_knownbig111111", "known.docx", DOCX_MIME, 4096);
    let known_too_large = harness.get_preview("att_knownbig111111").await;
    assert_api_error(&known_too_large, 413, "payload_too_large");
    assert_eq!(harness.store.state("att_knownbig111111"), "known");

    // Small original input but oversized Worker output is also rejected cleanly.
    let small = b"tiny-office-source".to_vec();
    harness
        .seed_ready(
            "att_outbig111111111",
            "small.xls",
            "application/vnd.ms-excel",
            &small,
        )
        .await;
    assert_pending(
        &harness.get_preview("att_outbig111111111").await,
        "converting",
    );
    let output_too_large = harness.wait_terminal("att_outbig111111111").await;
    assert_api_error(&output_too_large, 413, "payload_too_large");
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);

    assert_eq!(lock(&harness.transport.commands).len(), 0);
}

#[tokio::test]
async fn office_fetch_lifecycle_singleflight_cache_304_and_original_state() {
    let office = b"authorized-docx-original-bytes".to_vec();
    let converted = b"%PDF-1.7\nconverted-office-preview".to_vec();
    let worker_hold = Arc::new(Semaphore::new(0));
    let (worker_started_tx, mut worker_started_rx) = mpsc::unbounded_channel::<()>();

    let (worker, worker_state) = {
        let worker_hold = worker_hold.clone();
        let converted_for_worker = converted.clone();
        start_worker(move |_, _| {
            let worker_hold = worker_hold.clone();
            let started = worker_started_tx.clone();
            let converted = converted_for_worker.clone();
            async move {
                let _ = started.send(());
                if let Ok(permit) = worker_hold.acquire().await {
                    permit.forget();
                }
                (StatusCode::OK, converted)
            }
        })
        .await
    };

    let mut harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;
    let id = "att_docxpreview11111";
    harness.seed_known(id, "roadmap.docx", DOCX_MIME, office.len());

    // 1. Original fetch lifecycle: fetching → connector upload → ready.
    assert_pending(&harness.get_preview(id).await, "fetching");
    let started_id = tokio::time::timeout(Duration::from_secs(2), harness.started_rx.recv())
        .await
        .expect("fetch command started")
        .expect("fetch channel");
    assert_eq!(started_id, id);
    assert_pending(&harness.get_preview(id).await, "fetching");
    assert_eq!(lock(&harness.transport.commands).len(), 1);

    harness.connector_upload(id, &office).await;
    harness.transport.gate.add_permits(1);

    // 2. Conversion starts via Worker, concurrent polls share one flight.
    assert_pending(&harness.get_preview(id).await, "converting");
    tokio::time::timeout(Duration::from_secs(2), worker_started_rx.recv())
        .await
        .expect("worker called")
        .expect("worker started channel");
    assert_eq!(
        worker_state.requests.lock().map(|r| r.len()).unwrap_or(0),
        1
    );

    let concurrent = futures_util::future::join_all((0..5).map(|_| harness.get_preview(id))).await;
    for response in &concurrent {
        assert_pending(response, "converting");
    }
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);

    worker_hold.add_permits(1);
    let done = harness.wait_terminal(id).await;
    let sha = sha256_hex(&office);
    let key = expected_preview_key(&sha);
    assert_eq!(key, harness.core.cache_key(&sha));
    assert_pdf_response(&done, &converted, &key);
    assert_eq!(harness.store.touch_count(&sha), 1);

    let cached_path = harness
        .temp
        .path()
        .join("previews")
        .join(&key[..2])
        .join(format!("{key}.pdf"));
    let cached = tokio::fs::read(&cached_path)
        .await
        .expect("cached preview file");
    assert_eq!(cached, converted);
    let prefix_dir = cached_path.parent().expect("cache prefix dir");
    let mut entries = tokio::fs::read_dir(prefix_dir)
        .await
        .expect("read cache dir");
    while let Some(entry) = entries.next_entry().await.expect("entry") {
        assert_eq!(
            entry.file_name().to_string_lossy(),
            format!("{key}.pdf"),
            "no leftover temporary files after atomic publish"
        );
    }

    // 3. Cache hits, 304 revalidation, and untouched original row/download.
    let again = harness.get_preview(id).await;
    assert_pdf_response(&again, &converted, &key);
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);

    let etag = format!("\"{key}\"");
    let not_modified = harness
        .get_preview_with(id, Some(PHONE_TOKEN_A), Some(&etag), "")
        .await;
    assert_eq!(not_modified.0, StatusCode::NOT_MODIFIED);
    assert!(not_modified.2.is_empty());
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);
    assert_eq!(harness.store.touch_count(&sha), 1);

    let row = harness.store.get_sync(id).expect("row exists");
    assert_eq!(row.state, "ready");
    assert_eq!(row.sha256.as_deref(), Some(sha.as_str()));
    assert_eq!(row.error_code, None);

    let original_download = harness
        .client
        .get(harness.server.url(&format!("/v1/mobile/attachments/{id}")))
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("download original");
    assert_eq!(original_download.status(), StatusCode::OK);
    assert_eq!(
        original_download.bytes().await.expect("bytes").as_ref(),
        office.as_slice()
    );
    assert_eq!(harness.store.touch_count(&sha), 2);
    worker.stop().await;
}

#[tokio::test]
async fn office_cache_is_shared_across_ids_survives_recreate_and_heals_corruption() {
    let (worker, worker_state) = start_worker(|request, _| async move {
        let mut pdf = b"%PDF-1.7\nlen=".to_vec();
        pdf.extend_from_slice(request.body.len().to_string().as_bytes());
        (StatusCode::OK, pdf)
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;
    let source = b"shared-xlsx-bytes".to_vec();
    let sha = harness
        .seed_ready("att_cacheone111111", "report.xlsx", XLSX_MIME, &source)
        .await;
    harness
        .seed_ready("att_cachetwo111111", "copy.xlsx", XLSX_MIME, &source)
        .await;

    assert_pending(
        &harness.get_preview("att_cacheone111111").await,
        "converting",
    );
    let first = harness.wait_terminal("att_cacheone111111").await;
    assert_eq!(first.0, StatusCode::OK);
    let key = expected_preview_key(&sha);

    // Different opaque attachment ID, same content digest → same derived cache key.
    let second = harness.get_preview("att_cachetwo111111").await;
    assert_pdf_response(&second, &first.2, &key);
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);

    // Recreate PreviewService and HTTP router over the same directory.
    let core2 = CorePreviewService::new(CorePreviewConfig::new(
        Some(worker.url("")),
        Some(SecretString::from(WORKER_TOKEN.to_owned())),
        Duration::from_secs(3),
        50 << 20,
        harness.temp.path().to_path_buf(),
    ))
    .expect("recreate core preview");
    let port = OfficePreviewPort::new(true, 50 << 20, {
        let core2 = core2.clone();
        move |sha256, extension| {
            let core2 = core2.clone();
            async move {
                match core2.office_preview(&sha256, &extension).await {
                    Ok(CoreOfficePreview::Converting) => Ok(AdapterPreviewOutcome::Converting),
                    Ok(CoreOfficePreview::Ready { bytes, key }) => {
                        Ok(AdapterPreviewOutcome::Ready { bytes, key })
                    }
                    Err(_) => Err(AdapterPreviewError::Failed),
                }
            }
        }
    });
    let adapter2 = AdapterPreviewService::new(harness.attachments.clone(), Some(port));
    let auth = {
        // Reuse the same router state construction path as main.
        let tokens = HashMap::from([(sha256_hex(PHONE_TOKEN_A.as_bytes()), mobile_actor("a"))]);
        MobileAuthService::new(Arc::new(FakeMobileAuthStore {
            actors_by_token_hash: tokens,
        }))
    };
    let server2 = HttpServer::start(
        harness
            .attachments
            .router(auth.clone())
            .merge(adapter2.router(auth)),
    )
    .await;

    let response = harness
        .client
        .get(server2.url("/v1/mobile/attachments/att_cacheone111111/preview"))
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("request after recreate");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.bytes().await.expect("bytes").as_ref(),
        &first.2[..]
    );
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);

    // Corrupt on-disk cache is never served and is regenerated by a fresh conversion.
    let cache_path = harness
        .temp
        .path()
        .join("previews")
        .join(&key[..2])
        .join(format!("{key}.pdf"));
    tokio::fs::write(&cache_path, b"corrupted-not-a-pdf")
        .await
        .expect("overwrite cache");
    let regen = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            let response = harness
                .client
                .get(server2.url("/v1/mobile/attachments/att_cacheone111111/preview"))
                .bearer_auth(PHONE_TOKEN_A)
                .send()
                .await
                .expect("regen request");
            let status = response.status();
            let body = response.bytes().await.expect("body").to_vec();
            if status != StatusCode::ACCEPTED {
                assert_eq!(status, StatusCode::OK, "body={body:?}");
                break body;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    };
    assert_eq!(regen, first.2);
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 2);
    server2.stop().await;
    core2.shutdown().await;
    worker.stop().await;
}

#[tokio::test]
async fn worker_failure_is_generic_surface_once_and_manual_retry_succeeds() {
    let (worker, worker_state) = start_worker(|_, call| async move {
        if call == 1 {
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                b"private Worker failure details".to_vec(),
            )
        } else {
            (StatusCode::OK, b"%PDF-retry-success".to_vec())
        }
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;
    let source = b"xlsx-source".to_vec();
    let sha = harness
        .seed_ready("att_failedpreview111", "sheet.xlsx", XLSX_MIME, &source)
        .await;

    assert_pending(
        &harness.get_preview("att_failedpreview111").await,
        "converting",
    );
    let failed = harness.wait_terminal("att_failedpreview111").await;
    assert_api_error(&failed, 409, "preview_failed");
    assert!(!String::from_utf8_lossy(&failed.2).contains("private Worker failure details"));
    assert_eq!(
        failed.1.get("Cache-Control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        worker_state.calls.load(Ordering::SeqCst),
        1,
        "failed conversion must not retry in background"
    );
    let row = harness.store.get_sync("att_failedpreview111").expect("row");
    assert_eq!(row.state, "ready");
    assert_eq!(row.sha256.as_deref(), Some(sha.as_str()));
    assert_eq!(row.error_code, None);

    assert_pending(
        &harness.get_preview("att_failedpreview111").await,
        "converting",
    );
    let retried = harness.wait_terminal("att_failedpreview111").await;
    assert_eq!(retried.0, StatusCode::OK);
    assert_eq!(retried.2, b"%PDF-retry-success");
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 2);

    // Non-PDF 200 response from Worker is also rejected as preview_failed.
    let (bad_worker, _bad_state) =
        start_worker(|_, _| async { (StatusCode::OK, b"this is not a PDF".to_vec()) }).await;
    let harness2 = Harness::new(HarnessOptions {
        worker_url: Some(bad_worker.url("")),
        ..HarnessOptions::default()
    })
    .await;
    harness2
        .seed_ready("att_nonpdfworker111", "a.doc", "application/msword", b"doc")
        .await;
    assert_pending(
        &harness2.get_preview("att_nonpdfworker111").await,
        "converting",
    );
    let nonpdf = harness2.wait_terminal("att_nonpdfworker111").await;
    assert_api_error(&nonpdf, 409, "preview_failed");

    // Unreachable Worker connection is mapped to preview_failed without leaking details.
    let dead_server = HttpServer::start(Router::new()).await;
    let dead_url = dead_server.url("");
    dead_server.stop().await;
    let harness3 = Harness::new(HarnessOptions {
        worker_url: Some(dead_url),
        timeout: Duration::from_millis(500),
        ..HarnessOptions::default()
    })
    .await;
    harness3
        .seed_ready(
            "att_deadworker11111",
            "a.ppt",
            "application/vnd.ms-powerpoint",
            b"ppt",
        )
        .await;
    assert_pending(
        &harness3.get_preview("att_deadworker11111").await,
        "converting",
    );
    let unreachable = harness3.wait_terminal("att_deadworker11111").await;
    assert_api_error(&unreachable, 409, "preview_failed");
}

#[tokio::test]
async fn worker_timeout_is_bounded_and_shutdown_cancels_inflight_conversion() {
    // Timeout bound: hanging worker cannot wedge a flight beyond configured timeout.
    let (slow_worker, _) = start_worker(|_, _| async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        (StatusCode::OK, b"%PDF-too-late".to_vec())
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(slow_worker.url("")),
        timeout: Duration::from_millis(200),
        ..HarnessOptions::default()
    })
    .await;
    harness
        .seed_ready("att_timeout11111111", "a.docx", DOCX_MIME, b"slow-doc")
        .await;
    assert_pending(
        &harness.get_preview("att_timeout11111111").await,
        "converting",
    );
    let timed_out = harness.wait_terminal("att_timeout11111111").await;
    assert_api_error(&timed_out, 409, "preview_failed");

    // Shutdown cancels an in-flight HTTP conversion immediately (well before its 30s timeout).
    let (hanging_worker, hanging_state) = start_worker(|_, _| async {
        std::future::pending::<()>().await;
        unreachable!()
    })
    .await;
    let harness2 = Harness::new(HarnessOptions {
        worker_url: Some(hanging_worker.url("")),
        timeout: Duration::from_secs(30),
        ..HarnessOptions::default()
    })
    .await;
    harness2
        .seed_ready("att_shutdown111111", "a.pptx", PPTX_MIME, b"pptx-source")
        .await;
    assert_pending(
        &harness2.get_preview("att_shutdown111111").await,
        "converting",
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while hanging_state.calls.load(Ordering::SeqCst) == 0 {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::timeout(Duration::from_secs(2), harness2.core.shutdown())
        .await
        .expect("shutdown cancels in-flight worker call promptly");

    let after = harness2.get_preview("att_shutdown111111").await;
    assert_api_error(&after, 503, "preview_unavailable");
    assert_eq!(hanging_state.calls.load(Ordering::SeqCst), 1);
    harness2.attachments.shutdown().await;
}

#[tokio::test]
async fn office_concurrency_is_bounded_and_one_key_failure_is_isolated() {
    let (worker, worker_state) = start_worker(|request, _| async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        if request.body.starts_with(b"FAIL") {
            return (StatusCode::INTERNAL_SERVER_ERROR, b"secret".to_vec());
        }
        (StatusCode::OK, b"%PDF-1.7\nbounded".to_vec())
    })
    .await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("")),
        ..HarnessOptions::default()
    })
    .await;
    let ids: Vec<String> = (0..10)
        .map(|index| format!("att_concurrency{index:04}"))
        .collect();
    for (index, id) in ids.iter().enumerate() {
        let mut source = if index == 4 {
            b"FAIL".to_vec()
        } else {
            b"OK".to_vec()
        };
        source.extend_from_slice(format!("-{index}").as_bytes());
        harness
            .seed_ready(id, &format!("file{index}.docx"), DOCX_MIME, &source)
            .await;
    }

    let initial =
        futures_util::future::join_all(ids.iter().map(|id| harness.get_preview(id))).await;
    for response in &initial {
        assert_pending(response, "converting");
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut remaining: Vec<String> = ids.clone();
    let mut successes = 0;
    let mut failures = 0;
    while !remaining.is_empty() {
        assert!(tokio::time::Instant::now() < deadline);
        let mut next = Vec::new();
        for id in remaining {
            let response = harness.get_preview(&id).await;
            match response.0 {
                StatusCode::ACCEPTED => next.push(id),
                StatusCode::OK => successes += 1,
                StatusCode::CONFLICT => {
                    assert_api_error(&response, 409, "preview_failed");
                    failures += 1;
                }
                status => panic!("unexpected status {status} body {:?}", response.2),
            }
        }
        remaining = next;
        if !remaining.is_empty() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }
    assert_eq!(successes, 9);
    assert_eq!(failures, 1);
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 10);
    let max_active = worker_state.max_active.load(Ordering::SeqCst);
    assert!(
        max_active <= MAX_PREVIEW_CONCURRENCY && max_active > 1,
        "expected bounded parallelism, observed max_active={max_active}"
    );
}

#[tokio::test]
async fn worker_url_path_prefix_is_preserved_for_convert_endpoint() {
    let (worker, worker_state) =
        start_worker(|_, _| async { (StatusCode::OK, b"%PDF-path-prefix".to_vec()) }).await;
    let harness = Harness::new(HarnessOptions {
        worker_url: Some(worker.url("/base/")),
        ..HarnessOptions::default()
    })
    .await;
    harness
        .seed_ready("att_prefix11111111", "a.xlsx", XLSX_MIME, b"prefix")
        .await;
    assert_pending(
        &harness.get_preview("att_prefix11111111").await,
        "converting",
    );
    let done = harness.wait_terminal("att_prefix11111111").await;
    assert_eq!(done.0, StatusCode::OK);
    assert_eq!(done.2, b"%PDF-path-prefix");
    assert_eq!(worker_state.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn sticky_attachment_errors_and_missing_blob_match_download_semantics() {
    let harness = Harness::new(HarnessOptions::default()).await;

    // Sticky desktop verdict returns 409 state/errorCode like original download.
    harness.seed_known("att_denied11111111", "secret.docx", DOCX_MIME, 10);
    let mut denied = harness
        .store
        .get_sync("att_denied11111111")
        .expect("denied row");
    denied.state = "unavailable".to_owned();
    denied.error_code = Some("attachment_denied".to_owned());
    harness.store.insert(denied);
    let denied_response = harness.get_preview("att_denied11111111").await;
    assert_eq!(denied_response.0, StatusCode::CONFLICT);
    let denied_json: serde_json::Value = serde_json::from_slice(&denied_response.2).expect("json");
    assert_eq!(
        denied_json.get("errorCode").and_then(|v| v.as_str()),
        Some("attachment_denied")
    );
    assert_eq!(harness.store.state("att_denied11111111"), "unavailable");

    // Ready row whose blob disappeared is marked expired and reported gone (404).
    let pdf = b"%PDF-1.7\nwill-delete".to_vec();
    let sha = harness
        .seed_ready("att_gonepdf1111111", "gone.pdf", "application/pdf", &pdf)
        .await;
    tokio::fs::remove_file(harness.blob_path(&sha))
        .await
        .expect("remove blob");
    let gone = harness.get_preview("att_gonepdf1111111").await;
    assert_eq!(gone.0, StatusCode::NOT_FOUND);
    let gone_json: serde_json::Value = serde_json::from_slice(&gone.2).expect("gone json");
    assert_eq!(
        gone_json.get("errorCode").and_then(|v| v.as_str()),
        Some("attachment_expired")
    );
    let row = harness.store.get_sync("att_gonepdf1111111").expect("row");
    assert_eq!(row.error_code.as_deref(), Some("attachment_expired"));
}

#[tokio::test]
async fn original_download_lifecycle_response_is_unchanged_by_shared_helpers() {
    let mut harness = Harness::new(HarnessOptions {
        mode: "readwrite",
        ..HarnessOptions::default()
    })
    .await;
    let data = b"\x89PNG\r\n\x1a\noriginal-image-bytes".to_vec();
    harness.seed_known("att_downloadknown11", "photo.png", "image/png", data.len());

    let first = harness
        .client
        .get(
            harness
                .server
                .url("/v1/mobile/attachments/att_downloadknown11"),
        )
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("first download");
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    assert_eq!(
        first
            .headers()
            .get("Retry-After")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let pending_json: serde_json::Value =
        serde_json::from_slice(&first.bytes().await.expect("pending body")).expect("pending json");
    assert_eq!(
        pending_json.get("state").and_then(|v| v.as_str()),
        Some("fetching")
    );
    assert_eq!(
        pending_json.get("retryAfterMs").and_then(|v| v.as_u64()),
        Some(800),
        "original download keeps its exact retryAfterMs=800 body"
    );

    let started = tokio::time::timeout(Duration::from_secs(2), harness.started_rx.recv())
        .await
        .expect("fetch started")
        .expect("fetch id");
    assert_eq!(started, "att_downloadknown11");
    harness.connector_upload(&started, &data).await;
    harness.transport.gate.add_permits(1);

    let sha = sha256_hex(&data);
    let done = harness
        .client
        .get(
            harness
                .server
                .url("/v1/mobile/attachments/att_downloadknown11"),
        )
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("download after ready");
    assert_eq!(done.status(), StatusCode::OK);
    assert_eq!(
        done.headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        done.headers().get("ETag").and_then(|v| v.to_str().ok()),
        Some(format!("\"{sha}\"").as_str())
    );
    assert_eq!(done.bytes().await.expect("bytes").as_ref(), data.as_slice());
}

#[tokio::test]
async fn original_download_unknown_failure_can_refetch_after_connector_recovery() {
    let mut harness = Harness::new(HarnessOptions::default()).await;
    let id = "att_unknownrecover1";
    let data = b"# recovered markdown\n".to_vec();
    harness.seed_known(id, "recovered.md", "text/markdown", data.len());
    let mut failed = harness.store.get_sync(id).expect("known row");
    failed.state = "failed".to_owned();
    failed.error_code = Some("attachment_unknown".to_owned());
    harness.store.insert(failed);

    let url = harness.server.url(&format!("/v1/mobile/attachments/{id}"));
    let first = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("refetch after unknown verdict");
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    let started = tokio::time::timeout(Duration::from_secs(2), harness.started_rx.recv())
        .await
        .expect("refetch started")
        .expect("refetch id");
    assert_eq!(started, id);
    harness.connector_upload(&started, &data).await;
    harness.transport.gate.add_permits(1);

    let done = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("download after recovery");
    assert_eq!(done.status(), StatusCode::OK);
    assert_eq!(done.bytes().await.expect("bytes").as_ref(), data.as_slice());
}

#[tokio::test]
async fn original_download_missing_blob_marks_expired_and_refetches() {
    let mut harness = Harness::new(HarnessOptions::default()).await;
    let id = "att_goneorig111111";
    let data = b"\x89PNG\r\n\x1a\nmissing-then-refetch".to_vec();
    let sha = harness.seed_ready(id, "gone.png", "image/png", &data).await;
    tokio::fs::remove_file(harness.blob_path(&sha))
        .await
        .expect("remove ready blob");
    let url = harness.server.url(&format!("/v1/mobile/attachments/{id}"));

    let expired = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .header("If-None-Match", format!("\"{sha}\""))
        .send()
        .await
        .expect("expired response");
    assert_eq!(expired.status(), StatusCode::NOT_FOUND);
    assert_eq!(expired.headers()["Cache-Control"], "no-store");
    assert_eq!(
        expired
            .json::<serde_json::Value>()
            .await
            .expect("expired JSON"),
        serde_json::json!({"state": "unavailable", "errorCode": "attachment_expired"})
    );
    let row = harness.store.get_sync(id).expect("expired row");
    assert_eq!(row.state, "failed");
    assert_eq!(row.error_code.as_deref(), Some("attachment_expired"));
    assert_eq!(row.sha256.as_deref(), Some(sha.as_str()));
    assert!(harness.started_rx.try_recv().is_err());
    assert!(lock(&harness.transport.commands).is_empty());

    let retry = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("retry response");
    assert_eq!(retry.status(), StatusCode::ACCEPTED);
    assert_eq!(retry.headers()["Retry-After"], "1");
    assert_eq!(
        retry.json::<serde_json::Value>().await.expect("retry JSON"),
        serde_json::json!({"state": "fetching", "retryAfterMs": 800})
    );
    let row = harness.store.get_sync(id).expect("fetching row");
    assert_eq!(row.state, "fetching");
    assert!(row.error_code.is_none());
    let started = tokio::time::timeout(Duration::from_secs(2), harness.started_rx.recv())
        .await
        .expect("refetch started")
        .expect("refetch id");
    assert_eq!(started, id);

    harness.connector_upload(id, &data).await;
    assert_eq!(
        tokio::fs::read(harness.blob_path(&sha))
            .await
            .expect("restored blob"),
        data
    );
    harness.transport.gate.add_permits(1);
    let restored = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("restored response");
    assert_eq!(restored.status(), StatusCode::OK);
    assert_eq!(restored.headers()["ETag"], format!("\"{sha}\""));
    assert_eq!(restored.bytes().await.expect("restored bytes"), data);
    let row = harness.store.get_sync(id).expect("ready row");
    assert_eq!(row.state, "ready");
    assert!(row.error_code.is_none());
}

#[tokio::test]
async fn successful_mobile_blob_reads_touch_but_connector_reads_do_not() {
    let harness = Harness::new(HarnessOptions::default()).await;
    let id = "att_touchread11111";
    let data = b"\x89PNG\r\n\x1a\nretention-read".to_vec();
    let sha = harness.seed_ready(id, "read.png", "image/png", &data).await;
    let url = harness.server.url(&format!("/v1/mobile/attachments/{id}"));
    let etag = format!("\"{sha}\"");
    let cases = [
        (reqwest::Method::GET, None, StatusCode::OK),
        (
            reqwest::Method::GET,
            Some(("Range", "bytes=0-3".to_owned())),
            StatusCode::PARTIAL_CONTENT,
        ),
        (
            reqwest::Method::GET,
            Some(("If-None-Match", etag.clone())),
            StatusCode::NOT_MODIFIED,
        ),
        (
            reqwest::Method::GET,
            Some(("Range", "bytes=99-".to_owned())),
            StatusCode::RANGE_NOT_SATISFIABLE,
        ),
        (
            reqwest::Method::GET,
            Some(("If-Match", "\"other\"".to_owned())),
            StatusCode::PRECONDITION_FAILED,
        ),
        (reqwest::Method::HEAD, None, StatusCode::OK),
    ];
    for (index, (method, header, expected)) in cases.into_iter().enumerate() {
        let mut request = harness
            .client
            .request(method, &url)
            .bearer_auth(PHONE_TOKEN_A);
        if let Some((name, value)) = header {
            request = request.header(name, value);
        }
        let response = request.send().await.expect("mobile read");
        assert_eq!(response.status(), expected);
        assert_eq!(harness.store.touch_count(&sha), index + 1);
    }

    let mut upload = harness.store.get_sync(id).expect("record");
    upload.source = "upload".to_owned();
    harness.store.insert(upload);
    let connector_url = harness.server.url(&format!("/v1/connector/uploads/{id}"));
    for headers in [None, Some(etag.clone())] {
        let mut request = harness.client.get(&connector_url).bearer_auth(DEVICE_TOKEN);
        if let Some(etag) = headers {
            request = request.header("If-None-Match", etag);
        }
        let response = request.send().await.expect("connector read");
        assert!(response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED);
        assert_eq!(harness.store.touch_count(&sha), 6);
    }
    tokio::fs::remove_file(harness.blob_path(&sha))
        .await
        .expect("remove blob");
    let missing = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("missing read");
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(harness.store.touch_count(&sha), 6);
}

#[tokio::test]
async fn pdf_preview_reads_touch_on_success_and_304_only() {
    let harness = Harness::new(HarnessOptions::default()).await;
    let id = "att_touchpdf111111";
    let data = b"%PDF-1.7\nretention-preview".to_vec();
    let sha = harness
        .seed_ready(id, "read.pdf", "application/pdf", &data)
        .await;
    let url = harness
        .server
        .url(&format!("/v1/mobile/attachments/{id}/preview"));
    let response = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("PDF preview");
    assert_eq!(response.status(), StatusCode::OK);
    let etag = response.headers()["ETag"]
        .to_str()
        .expect("ETag")
        .to_owned();
    assert_eq!(harness.store.touch_count(&sha), 1);
    let cached = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .header("If-None-Match", etag)
        .send()
        .await
        .expect("PDF 304");
    assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(harness.store.touch_count(&sha), 2);
    tokio::fs::remove_file(harness.blob_path(&sha))
        .await
        .expect("remove PDF blob");
    let missing = harness
        .client
        .get(&url)
        .bearer_auth(PHONE_TOKEN_A)
        .send()
        .await
        .expect("missing PDF");
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(harness.store.touch_count(&sha), 2);
}
