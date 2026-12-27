use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_app::{
    AdminDevice, DeviceIdentity, DeviceStore, DeviceStoreError, device_token_hash,
};
use dsh_connect_domain::{DeviceId, UserId};
use futures_util::{SinkExt, StreamExt};
use time::OffsetDateTime;
use tokio::{net::TcpListener, sync::Semaphore, task::JoinHandle};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};

use super::{
    ConnectorHub,
    route::{ConnectorRouteConfig, connector_router_with_config},
};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn missing_and_invalid_device_tokens_are_unauthorized() {
    let store = Arc::new(MemoryDeviceStore::default());
    store.seed("dct-valid", "dev-1");
    let server = TestServer::start(store, Duration::from_secs(20)).await;
    for token in [None, Some("dct-invalid")] {
        let error = connect(server.address, token)
            .await
            .expect_err("unauthorized");
        match error {
            tungstenite::Error::Http(response) => {
                assert_eq!(response.status(), 401);
            }
            other => panic!("unexpected connection error: {other}"),
        }
    }
    assert!(server.hub.is_empty());
}

#[tokio::test]
async fn replacement_preserves_new_generation_until_it_closes() {
    let store = Arc::new(MemoryDeviceStore::default());
    store.seed("dct-valid", "dev-1");
    let server = TestServer::start(store.clone(), Duration::from_secs(20)).await;
    let device_id = DeviceId::new("dev-1").expect("device");
    let mut first = connect(server.address, Some("dct-valid"))
        .await
        .expect("first connection");
    wait_for(|| server.hub.len() == 1).await;
    let second = connect(server.address, Some("dct-valid"))
        .await
        .expect("replacement connection");
    let closed = tokio::time::timeout(Duration::from_secs(2), first.next())
        .await
        .expect("old connection closes");
    assert!(matches!(
        closed,
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None
    ));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(server.hub.len(), 1);
    assert_eq!(
        store.offline_calls(),
        0,
        "old generation must not clear presence"
    );
    assert!(!server.hub.get(&device_id).expect("current").is_closed());

    drop(second);
    wait_for(|| server.hub.is_empty()).await;
    assert_eq!(store.offline_calls(), 1);
}

#[tokio::test]
async fn presence_transition_blocks_new_authentication_until_old_offline_finishes() {
    let store = Arc::new(MemoryDeviceStore::default());
    store.seed("dct-valid", "dev-1");
    let server = TestServer::start(store.clone(), Duration::from_secs(20)).await;
    let first = connect(server.address, Some("dct-valid"))
        .await
        .expect("first connection");
    wait_for(|| server.hub.len() == 1).await;
    let (offline_started, offline_finish) = store.gate_offline();
    drop(first);
    offline_started
        .acquire()
        .await
        .expect("offline started")
        .forget();

    let replacement = tokio::spawn(connect(server.address, Some("dct-valid")));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !replacement.is_finished(),
        "authentication must wait for old presence cleanup"
    );
    assert!(server.hub.is_empty());
    offline_finish.add_permits(1);
    let second = replacement
        .await
        .expect("replacement task")
        .expect("replacement connection");
    wait_for(|| server.hub.len() == 1).await;
    assert_eq!(store.offline_calls(), 1);
    drop(second);
    wait_for(|| server.hub.is_empty()).await;
}

#[tokio::test]
async fn failed_post_registration_revalidation_closes_connection() {
    let store = Arc::new(MemoryDeviceStore::default());
    store.seed("dct-valid", "dev-1");
    store.reject_revalidate.store(true, Ordering::SeqCst);
    let server = TestServer::start(store, Duration::from_secs(20)).await;
    let mut client = connect(server.address, Some("dct-valid"))
        .await
        .expect("upgrade before revalidation");
    let _ = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("close after revalidation");
    wait_for(|| server.hub.is_empty()).await;
}

#[tokio::test]
async fn heartbeat_and_read_limit_are_enforced() {
    let store = Arc::new(MemoryDeviceStore::default());
    store.seed("dct-valid", "dev-1");
    let server = TestServer::start(store, Duration::from_millis(50)).await;
    let mut client = connect(server.address, Some("dct-valid"))
        .await
        .expect("connection");
    let ping = tokio::time::timeout(Duration::from_secs(2), client.next())
        .await
        .expect("heartbeat")
        .expect("frame")
        .expect("ping");
    assert!(matches!(ping, Message::Ping(_)));

    client
        .send(Message::Text("x".repeat(2048).into()))
        .await
        .expect("oversize frame");
    wait_for(|| server.hub.is_empty()).await;
}

struct TestServer {
    address: SocketAddr,
    hub: ConnectorHub,
    server: JoinHandle<()>,
}

impl TestServer {
    async fn start(store: Arc<MemoryDeviceStore>, heartbeat: Duration) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let hub = ConnectorHub::new();
        let app = connector_router_with_config(
            store,
            hub.clone(),
            ConnectorRouteConfig {
                read_limit: 1024,
                heartbeat,
            },
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("server");
        });
        Self {
            address,
            hub,
            server,
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn connect(address: SocketAddr, token: Option<&str>) -> Result<Client, tungstenite::Error> {
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    if let Some(token) = token {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}").parse().expect("authorization"),
        );
    }
    connect_async(request).await.map(|(client, _)| client)
}

async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("condition");
}

#[derive(Default)]
struct MemoryDeviceStore {
    records: Mutex<HashMap<String, DeviceId>>,
    reject_revalidate: AtomicBool,
    offline_calls: AtomicUsize,
    offline_gate: Mutex<Option<(Arc<Semaphore>, Arc<Semaphore>)>>,
}

impl MemoryDeviceStore {
    fn seed(&self, token: &str, device_id: &str) {
        self.lock().insert(
            device_token_hash(token),
            DeviceId::new(device_id).expect("device"),
        );
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, DeviceId>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn offline_calls(&self) -> usize {
        self.offline_calls.load(Ordering::SeqCst)
    }

    fn gate_offline(&self) -> (Arc<Semaphore>, Arc<Semaphore>) {
        let started = Arc::new(Semaphore::new(0));
        let finish = Arc::new(Semaphore::new(0));
        *self
            .offline_gate
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some((started.clone(), finish.clone()));
        (started, finish)
    }
}

#[async_trait]
impl DeviceStore for MemoryDeviceStore {
    async fn authenticate(
        &self,
        token_hash: &str,
        _: OffsetDateTime,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        Ok(self
            .lock()
            .get(token_hash)
            .cloned()
            .map(|device_id| DeviceIdentity { device_id }))
    }

    async fn revalidate(
        &self,
        device_id: &DeviceId,
        token_hash: &str,
    ) -> Result<Option<DeviceIdentity>, DeviceStoreError> {
        if self.reject_revalidate.load(Ordering::SeqCst) {
            return Ok(None);
        }
        Ok(self
            .lock()
            .get(token_hash)
            .filter(|candidate| *candidate == device_id)
            .cloned()
            .map(|device_id| DeviceIdentity { device_id }))
    }

    async fn mark_offline(&self, _: &DeviceId, _: OffsetDateTime) -> Result<(), DeviceStoreError> {
        self.offline_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self
            .offline_gate
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some((started, finish)) = gate {
            started.add_permits(1);
            finish.acquire().await.expect("finish offline").forget();
        }
        Ok(())
    }

    async fn revoke(
        &self,
        device_id: &DeviceId,
        _: OffsetDateTime,
    ) -> Result<bool, DeviceStoreError> {
        let mut records = self.lock();
        let before = records.len();
        records.retain(|_, candidate| candidate != device_id);
        Ok(records.len() != before)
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

    async fn delete(&self, device_id: &DeviceId) -> Result<bool, DeviceStoreError> {
        self.revoke(device_id, OffsetDateTime::now_utc()).await
    }

    async fn workspace_names(
        &self,
        _: &DeviceId,
        _: &dsh_connect_domain::WorkspaceId,
    ) -> Result<Option<(String, String)>, DeviceStoreError> {
        Ok(None)
    }
}
