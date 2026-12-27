//! Process-level durable recovery acceptance scenarios on real PostgreSQL 18.
//!
//! Each scenario starts real Server binaries against an isolated `TestDatabase`
//! and a real authenticated Connector WebSocket. Unix signals (`SIGKILL`, `SIGTERM`)
//! are delivered explicitly with `/bin/kill` using signal numbers shared by macOS
//! (Darwin) and Linux (SIGKILL = 9, SIGTERM = 15); `ExitStatusExt` verifies how the
//! child exited.
//!
//! Environment gating (semantics kept separate):
//! - `DSH_CONNECT_REQUIRE_PG=1`: handled by `support::configured_postgres()` — the
//!   PostgreSQL URL must be present and non-empty, otherwise it panics (never skips PG).
//! - `DSH_CONNECT_REQUIRE_DIFFERENTIAL=1`: all required Server binaries and the
//!   PostgreSQL URL must be configured, otherwise the scenario panics (never skips).
//! - Without `REQUIRE_DIFFERENTIAL=1`: when neither binary variable is set, binary
//!   scenarios report an explicit skip (used by `server_rs` CI jobs that only run
//!   store/migration PG tests). Partial binary configuration (e.g. Rust binary set
//!   without Go binary) always panics instead of silently skipping a Go scenario.

use std::{
    env,
    net::TcpListener as StdTcpListener,
    os::unix::process::ExitStatusExt,
    path::PathBuf,
    process::{Child, Command, ExitStatus, Stdio},
    str::FromStr,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use dsh_connect_app::{
    CommandActor, Completion, DurableClaim, DurableCommandRecord, DurableCommandState,
    DurableStateStore, IdempotencyKey, IdempotencyRecord, IdempotencyStore, StoredOutcome,
    device_token_hash, mobile_wire_request_id, request_hash,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use dsh_connect_infrastructure::{
    durable_state::PgDurableStateStore, idempotency::PgIdempotencyStore, postgres::PgDatabase,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sqlx::{
    PgPool, Row,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use time::OffsetDateTime;
use tokio::{task::JoinHandle, time::Instant};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

use super::{TestDatabase, configured_postgres};

pub const USER_ID: &str = "usr-diff";
pub const DEVICE_ID: &str = "dev-diff";
const WORKSPACE_ID: &str = "ws-1";
const SESSION_ID: &str = "ses-1";
const CONNECTOR_TOKEN: &str = "dct-diff";
const BOOTSTRAP_TOKEN: &str = "differential-only";
const MOBILE_EMAIL: &str = "diff@example.test";
const MOBILE_PASSWORD: &str = "correct-password";
const PROMPT_TIMEOUT_MS: u64 = 15_000;
const ACTOR_USER_ID: &str = USER_ID;

/// POSIX signal numbers identical on macOS (Darwin) and Linux.
const SIGKILL: i32 = 9;
const SIGTERM: i32 = 15;

/// Rust `SHUTDOWN_BUDGET` is 45s; require clean exit strictly inside that budget.
const SIGTERM_BUDGET: Duration = Duration::from_secs(40);
/// Go's internal HTTP shutdown timeout is 10s; allow margin without hanging.
const GO_SIGTERM_BUDGET: Duration = Duration::from_secs(20);

static NEXT_WORK_DIR: AtomicU64 = AtomicU64::new(1);

type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct SidecarRow {
    method: String,
    device_id: String,
    request_hash: String,
    wire_request_id: String,
    state: String,
    owner_instance_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct IdemRow {
    method: String,
    device_id: String,
    request_hash: String,
    result: Option<Vec<u8>>,
    error_code: Option<String>,
    error_retryable: bool,
}

struct RustFixture {
    test: TestDatabase,
    pool: PgPool,
    rust_binary: String,
    database_url: String,
}

struct GoRustFixture {
    test: TestDatabase,
    pool: PgPool,
    rust_binary: String,
    go_binary: String,
    database_url: String,
}

fn env_non_empty(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn flag_enabled(key: &str) -> bool {
    env::var(key).as_deref() == Ok("1")
}

fn configured_database_options() -> Option<PgConnectOptions> {
    let require_diff = flag_enabled("DSH_CONNECT_REQUIRE_DIFFERENTIAL");
    match configured_postgres() {
        Some(options) => Some(options),
        None => {
            assert!(
                !require_diff,
                "DSH_CONNECT_TEST_DATABASE_URL is required when DSH_CONNECT_REQUIRE_DIFFERENTIAL=1"
            );
            None
        }
    }
}

async fn prepare_database(base: &PgConnectOptions) -> (TestDatabase, PgPool, String) {
    let test = TestDatabase::create(base).await;
    let database = test.connect().await;
    database
        .migrate()
        .await
        .expect("apply baseline and durable sidecar migrations");
    seed_user_and_device(&database).await;
    database.close().await;

    let database_url = test.database_url();
    let options = PgConnectOptions::from_str(&database_url).expect("isolated database URL");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .connect_with(options)
        .await
        .expect("connect inspection pool");
    (test, pool, database_url)
}

async fn rust_fixture() -> Option<RustFixture> {
    let require_diff = flag_enabled("DSH_CONNECT_REQUIRE_DIFFERENTIAL");
    let rust_binary = env_non_empty("DSH_CONNECT_RUST_SERVER_BINARY");
    if require_diff && rust_binary.is_none() {
        panic!(
            "DSH_CONNECT_RUST_SERVER_BINARY is required when DSH_CONNECT_REQUIRE_DIFFERENTIAL=1"
        );
    }
    let base = configured_database_options()?;
    let Some(rust_binary) = rust_binary else {
        eprintln!(
            "durable recovery process scenario skipped; set DSH_CONNECT_RUST_SERVER_BINARY to run Rust binary recovery tests"
        );
        return None;
    };
    let (test, pool, database_url) = prepare_database(&base).await;
    Some(RustFixture {
        test,
        pool,
        rust_binary,
        database_url,
    })
}

async fn go_rust_fixture() -> Option<GoRustFixture> {
    let require_diff = flag_enabled("DSH_CONNECT_REQUIRE_DIFFERENTIAL");
    let rust_binary = env_non_empty("DSH_CONNECT_RUST_SERVER_BINARY");
    let go_binary = env_non_empty("DSH_CONNECT_GO_SERVER_BINARY");
    if require_diff {
        assert!(
            rust_binary.is_some() && go_binary.is_some(),
            "DSH_CONNECT_GO_SERVER_BINARY and DSH_CONNECT_RUST_SERVER_BINARY are both required when DSH_CONNECT_REQUIRE_DIFFERENTIAL=1"
        );
    }
    assert_eq!(
        rust_binary.is_some(),
        go_binary.is_some(),
        "Go/Rust takeover scenarios require both DSH_CONNECT_GO_SERVER_BINARY and DSH_CONNECT_RUST_SERVER_BINARY; refusing to skip only because one binary is missing"
    );
    let base = configured_database_options()?;
    let (Some(rust_binary), Some(go_binary)) = (rust_binary, go_binary) else {
        eprintln!(
            "Go/Rust takeover scenario skipped; set both DSH_CONNECT_GO_SERVER_BINARY and DSH_CONNECT_RUST_SERVER_BINARY to run it"
        );
        return None;
    };
    let (test, pool, database_url) = prepare_database(&base).await;
    Some(GoRustFixture {
        test,
        pool,
        rust_binary,
        go_binary,
        database_url,
    })
}

async fn seed_user_and_device(database: &PgDatabase) {
    let password = bcrypt::hash(MOBILE_PASSWORD, bcrypt::DEFAULT_COST).expect("bcrypt hash");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, $2, 'Diff', $3, 'member', 'active', now(), now())",
    )
    .bind(USER_ID)
    .bind(MOBILE_EMAIL)
    .bind(password)
    .execute(database.pool())
    .await
    .expect("insert test user");

    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status, workspaces, scopes,
          device_token_hash, created_at, updated_at)
         VALUES ($1, 'Diff', 'fingerprint', '0.4.0', $2, 'offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt","approve","cancel"]'::jsonb, $3, now(), now())"#,
    )
    .bind(DEVICE_ID)
    .bind(USER_ID)
    .bind(device_token_hash(CONNECTOR_TOKEN))
    .execute(database.pool())
    .await
    .expect("insert test desktop device");
}

struct ServerChild {
    child: Child,
    addr: std::net::SocketAddr,
    url: String,
    work_dir: PathBuf,
    exited: bool,
}

impl ServerChild {
    async fn start_rust(database_url: &str, binary: &str) -> Self {
        let listener = StdTcpListener::bind("127.0.0.1:0").expect("reserve loopback port");
        let addr = listener.local_addr().expect("reserved address");
        drop(listener);

        let work_dir = std::env::temp_dir().join(format!(
            "dsh-connect-durable-recovery-{}-{}",
            std::process::id(),
            NEXT_WORK_DIR.fetch_add(1, Ordering::Relaxed)
        ));
        let attachment_dir = work_dir.join("attachments");
        std::fs::create_dir_all(&attachment_dir).expect("create attachment directory");
        let config_path = work_dir.join("config.toml");
        let quote = |value: &str| serde_json::to_string(value).expect("TOML string literal");
        let config = format!(
            r#"bootstrap_token = "{BOOTSTRAP_TOKEN}"
database_url = {}
listen_addr = "{}"
server_url = "http://{addr}"
api_enabled = true
run_migrations = false
attachments_mode = "readwrite"
attachment_dir = {}
pg_max_connections = 8
"#,
            quote(database_url),
            addr,
            quote(&attachment_dir.to_string_lossy()),
        );
        std::fs::write(&config_path, config).expect("write Rust server TOML config");

        let child = Command::new(binary)
            .arg("--config")
            .arg(&config_path)
            .current_dir(&work_dir)
            .env("RUST_LOG", "info")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn Rust Server binary");

        let mut process = Self {
            child,
            addr,
            url: format!("http://{addr}"),
            work_dir,
            exited: false,
        };
        process.wait_ready().await;
        process
    }

    async fn start_go(database_url: &str, binary: &str) -> Self {
        let listener = StdTcpListener::bind("127.0.0.1:0").expect("reserve loopback port");
        let addr = listener.local_addr().expect("reserved address");
        drop(listener);

        let work_dir = std::env::temp_dir().join(format!(
            "dsh-connect-durable-recovery-{}-{}",
            std::process::id(),
            NEXT_WORK_DIR.fetch_add(1, Ordering::Relaxed)
        ));
        let attachment_dir = work_dir.join("attachments");
        std::fs::create_dir_all(&attachment_dir).expect("create attachment directory");

        let child = Command::new(binary)
            .current_dir(&work_dir)
            .env("DSH_CONNECT_BOOTSTRAP_TOKEN", BOOTSTRAP_TOKEN)
            .env("DSH_CONNECT_ATTACHMENTS", "readwrite")
            .env("DSH_CONNECT_ATTACHMENT_DIR", &attachment_dir)
            .env("DSH_CONNECT_DATABASE_URL", database_url)
            .env("DSH_CONNECT_LISTEN_ADDR", addr.to_string())
            .env("DSH_CONNECT_SERVER_URL", format!("http://{addr}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn Go Server binary");

        let mut process = Self {
            child,
            addr,
            url: format!("http://{addr}"),
            work_dir,
            exited: false,
        };
        process.wait_ready().await;
        process
    }

    async fn wait_ready(&mut self) {
        let client = http_client(Duration::from_secs(2));
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().expect("child try_wait") {
                self.exited = true;
                panic!("Server binary exited before readiness: {status:?}");
            }
            if let Ok(response) = client
                .get(format!("{}/v1/mobile/me", self.url))
                .send()
                .await
                && response.status() == reqwest::StatusCode::UNAUTHORIZED
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("Server binary did not become ready on {}", self.url);
    }

    fn send_signal(&self, signal_number: i32) {
        assert!(
            matches!(signal_number, SIGKILL | SIGTERM),
            "only SIGKILL/SIGTERM are supported by these tests"
        );
        // `/bin/kill` exists on both macOS and Linux; passing the numeric signal
        // avoids shell dependence and external crate requirements.
        let status = Command::new("/bin/kill")
            .arg(format!("-{signal_number}"))
            .arg(self.child.id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("execute /bin/kill");
        assert!(
            status.success(),
            "/bin/kill -{signal_number} {} failed with {status:?}",
            self.child.id()
        );
    }

    async fn wait_exit(&mut self, budget: Duration) -> ExitStatus {
        let deadline = Instant::now() + budget;
        loop {
            if let Some(status) = self.child.try_wait().expect("child try_wait") {
                self.exited = true;
                return status;
            }
            if Instant::now() >= deadline {
                panic!(
                    "Server binary (pid {}) did not exit within {budget:?}",
                    self.child.id()
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn sigkill_and_wait(&mut self) {
        self.send_signal(SIGKILL);
        let status = self.wait_exit(Duration::from_secs(10)).await;
        assert_eq!(
            status.signal(),
            Some(SIGKILL),
            "expected SIGKILL termination, got {status:?}"
        );
    }

    async fn sigterm_and_expect_clean(&mut self, budget: Duration) -> Duration {
        let started = std::time::Instant::now();
        self.send_signal(SIGTERM);
        let status = self.wait_exit(budget).await;
        let elapsed = started.elapsed();
        assert_eq!(
            status.code(),
            Some(0),
            "expected clean exit code 0 after SIGTERM, got {status:?} (signal {:?})",
            status.signal()
        );
        assert_eq!(
            status.signal(),
            None,
            "SIGTERM must not kill the process outright"
        );
        elapsed
    }
}

impl Drop for ServerChild {
    fn drop(&mut self) {
        if !self.exited {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.exited = true;
        }
        let _ = std::fs::remove_dir_all(&self.work_dir);
    }
}

fn http_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .expect("build reqwest client")
}

async fn login_mobile(http: &reqwest::Client, base: &str) -> String {
    let response = http
        .post(format!("{base}/v1/mobile/auth/login"))
        .json(&json!({
            "email": MOBILE_EMAIL,
            "password": MOBILE_PASSWORD,
            "deviceName": "Durable Recovery Phone",
            "platform": "ios",
            "appVersion": "1.0.0",
        }))
        .send()
        .await
        .expect("mobile login request");
    assert_eq!(response.status(), 200, "mobile login must succeed");
    let body: Value = response.json().await.expect("mobile login JSON");
    body["accessToken"]
        .as_str()
        .expect("accessToken in login response")
        .to_owned()
}

fn prompt_body(request_id: &str) -> Value {
    json!({
        "requestId": request_id,
        "deviceId": DEVICE_ID,
        "workspaceId": WORKSPACE_ID,
        "mode": "queue",
        "text": "continue",
        "timeoutMs": PROMPT_TIMEOUT_MS,
    })
}

fn prompt_params_bytes() -> Vec<u8> {
    // Byte-for-byte match of Rust PromptParams and Go prompt params map for
    // prompt_body(...): keys `clientTimeZone`, `content` (`type`, `text`), `mode`,
    // `sessionId`; no `workspaceId` or `expert` for non-expert prompt.
    br#"{"clientTimeZone":"UTC","content":[{"type":"text","text":"continue"}],"mode":"queue","sessionId":"ses-1"}"#
        .to_vec()
}

fn expected_prompt_hash() -> String {
    request_hash(
        DurableMethod::SessionPrompt,
        &device_id(),
        &prompt_params_bytes(),
    )
}

fn user_id() -> UserId {
    UserId::new(USER_ID).expect("user id")
}

fn device_id() -> DeviceId {
    DeviceId::new(DEVICE_ID).expect("device id")
}

fn request_key(request_id: &str) -> IdempotencyKey {
    IdempotencyKey {
        actor: CommandActor::Mobile(user_id()),
        request_id: RequestId::new(request_id).expect("request id"),
    }
}

fn expected_wire_id(request_id: &str) -> String {
    mobile_wire_request_id(
        Some(&user_id()),
        &RequestId::new(request_id).expect("request id"),
    )
}

fn spawn_prompt(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    body: &Value,
) -> JoinHandle<reqwest::Result<reqwest::Response>> {
    let http = http.clone();
    let url = format!("{base}/v1/mobile/sessions/{SESSION_ID}/prompt");
    let access = access.to_owned();
    let body = body.clone();
    tokio::spawn(async move {
        http.post(url)
            .bearer_auth(access)
            .json(&body)
            .timeout(Duration::from_secs(30))
            .send()
            .await
    })
}

async fn send_prompt(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    body: &Value,
) -> reqwest::Response {
    http.post(format!("{base}/v1/mobile/sessions/{SESSION_ID}/prompt"))
        .bearer_auth(access)
        .json(body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .expect("send prompt HTTP request")
}

async fn settle_prompt_task(
    mut task: JoinHandle<reqwest::Result<reqwest::Response>>,
    budget: Duration,
) {
    if tokio::time::timeout(budget, &mut task).await.is_err() {
        task.abort();
        let _ = task.await;
    }
}

async fn connect_connector(base: &str) -> WsClient {
    let address = base.strip_prefix("http://").expect("HTTP base URL");
    let mut request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("connector WS request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {CONNECTOR_TOKEN}")
            .parse()
            .expect("authorization header value"),
    );
    tokio::time::timeout(Duration::from_secs(5), connect_async(request))
        .await
        .expect("connector WS connect timeout")
        .expect("connector WS connect")
        .0
}

async fn wait_device_online(http: &reqwest::Client, base: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let response = http
            .get(format!("{base}/v1/devices"))
            .bearer_auth(BOOTSTRAP_TOKEN)
            .send()
            .await
            .expect("list devices");
        assert_eq!(response.status(), 200, "bootstrap /v1/devices must succeed");
        let body: Value = response.json().await.expect("devices JSON");
        let online = body["devices"].as_array().is_some_and(|devices| {
            devices
                .iter()
                .any(|device| device["deviceId"] == DEVICE_ID && device["status"] == "online")
        });
        if online {
            return;
        }
        assert!(Instant::now() < deadline, "device must be online on {base}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn next_prompt_command(client: &mut WsClient, budget: Duration) -> Value {
    let deadline = Instant::now() + budget;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for session.prompt command"
        );
        let message = tokio::time::timeout(remaining, client.next())
            .await
            .expect("timed out waiting for session.prompt command")
            .expect("connector WS closed before command")
            .expect("connector WS frame error");
        let Message::Text(text) = message else {
            continue;
        };
        let value: Value = serde_json::from_str(text.as_str()).expect("connector JSON frame");
        if value["type"] == "command" {
            assert_eq!(
                value["method"], "session.prompt",
                "unexpected command method"
            );
            return value;
        }
    }
}

async fn respond_prompt_accepted(
    client: &mut WsClient,
    command: &Value,
    marker: Option<&str>,
) -> Result<(), tokio_tungstenite::tungstenite::Error> {
    let wire = command["requestId"]
        .as_str()
        .expect("wire requestId on command")
        .to_owned();
    let mut result = json!({"requestId": wire, "status": "accepted"});
    if let Some(marker) = marker {
        result["origin"] = Value::String(marker.to_owned());
    }
    client
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": wire,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
}

async fn best_effort_respond_prompt_accepted(client: &mut WsClient, command: &Value, marker: &str) {
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        respond_prompt_accepted(client, command, Some(marker)),
    )
    .await;
}

async fn expect_no_frames(client: &mut WsClient, window: Duration) {
    let deadline = Instant::now() + window;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return;
        }
        match tokio::time::timeout(remaining, client.next()).await {
            Err(_) => return,
            Ok(None) => panic!("Connector WS closed while expecting no command frames"),
            Ok(Some(Err(error))) => panic!("Connector WS error: {error}"),
            Ok(Some(Ok(Message::Close(frame)))) => {
                panic!("Connector WS received Close frame: {frame:?}")
            }
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(message))) => {
                panic!("unexpected Connector message during no-replay window: {message:?}")
            }
        }
    }
}

async fn assert_outcome_unknown_replay(
    http: &reqwest::Client,
    base: &str,
    access: &str,
    body: &Value,
    connector: &mut WsClient,
) {
    let response = send_prompt(http, base, access, body).await;
    assert_eq!(
        response.status(),
        reqwest::StatusCode::BAD_GATEWAY,
        "outcome_unknown replay must map to HTTP 502"
    );
    let payload: Value = response.json().await.expect("outcome_unknown error JSON");
    assert_eq!(payload["v"], 1);
    assert_eq!(payload["error"]["code"], "outcome_unknown");
    assert_eq!(payload["error"]["retryable"], true);
    expect_no_frames(connector, Duration::from_millis(300)).await;
}

async fn sidecar_row(pool: &PgPool, request_id: &str) -> Option<SidecarRow> {
    let row = sqlx::query(
        "SELECT method, device_id, request_hash, wire_request_id, state, owner_instance_id
         FROM durable_command_states
         WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(ACTOR_USER_ID)
    .bind(request_id)
    .fetch_optional(pool)
    .await
    .expect("query durable_command_states");
    row.map(|row| SidecarRow {
        method: row.get("method"),
        device_id: row.get("device_id"),
        request_hash: row.get("request_hash"),
        wire_request_id: row.get("wire_request_id"),
        state: row.get("state"),
        owner_instance_id: row.get("owner_instance_id"),
    })
}

async fn sidecar_state(pool: &PgPool, request_id: &str) -> Option<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT state FROM durable_command_states WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(ACTOR_USER_ID)
    .bind(request_id)
    .fetch_optional(pool)
    .await
    .expect("query sidecar state")
}

async fn non_terminal_sidecar_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM durable_command_states WHERE state IN ('started', 'submitted')",
    )
    .fetch_one(pool)
    .await
    .expect("count non-terminal sidecar rows")
}

async fn idem_row(pool: &PgPool, request_id: &str) -> Option<IdemRow> {
    let row = sqlx::query(
        "SELECT method, device_id, request_hash, result, error_code, error_retryable
         FROM idempotency_records
         WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(ACTOR_USER_ID)
    .bind(request_id)
    .fetch_optional(pool)
    .await
    .expect("query idempotency_records");
    row.map(|row| IdemRow {
        method: row.get("method"),
        device_id: row.get("device_id"),
        request_hash: row.get("request_hash"),
        result: row.get("result"),
        error_code: row.get("error_code"),
        error_retryable: row.get("error_retryable"),
    })
}

async fn idem_count(pool: &PgPool, request_id: &str) -> i64 {
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM idempotency_records WHERE actor_user_id = $1 AND request_id = $2",
    )
    .bind(ACTOR_USER_ID)
    .bind(request_id)
    .fetch_one(pool)
    .await
    .expect("count idempotency_records")
}

async fn sidecar_total_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM durable_command_states")
        .fetch_one(pool)
        .await
        .expect("count durable_command_states")
}

async fn wait_sidecar_state(pool: &PgPool, request_id: &str, expected: &str) -> SidecarRow {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(row) = sidecar_row(pool, request_id).await
            && row.state == expected
        {
            return row;
        }
        assert!(
            Instant::now() < deadline,
            "sidecar row for {request_id} did not reach state {expected}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn expected_http_status_for_code(code: &str) -> u16 {
    match code {
        "forbidden" => 403,
        "device_offline" => 503,
        "command_timeout" => 504,
        "internal_error" => 500,
        _ => 502,
    }
}

/// Scenario 1: prompt reaches Connector WS without a response, Server gets SIGKILL,
/// startup sweep on the same database settles sidecar + `idempotency_records` to
/// `outcome_unknown`, and same-requestId retries replay HTTP 502 with zero new frames.
pub async fn sigkill_unknown_prompt_replays_502_without_transport_reexecution() {
    let Some(fixture) = rust_fixture().await else {
        return;
    };
    let RustFixture {
        test,
        pool,
        rust_binary,
        database_url,
    } = fixture;
    let http = http_client(Duration::from_secs(30));

    let mut server1 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let access = login_mobile(&http, &server1.url).await;
    let mut connector1 = connect_connector(&server1.url).await;
    wait_device_online(&http, &server1.url).await;

    let request_id = "req-dur-sigkill-ou";
    let body = prompt_body(request_id);
    let first_http = spawn_prompt(&http, &server1.url, &access, &body);
    let command = next_prompt_command(&mut connector1, Duration::from_secs(5)).await;
    let wire_id = command["requestId"]
        .as_str()
        .expect("wire request id")
        .to_owned();
    assert_eq!(wire_id, expected_wire_id(request_id));

    // Connector intentionally never answers: sidecar must be non-terminal and
    // idempotency_records must still be empty before the crash.
    let before_crash = wait_sidecar_state(&pool, request_id, "submitted").await;
    assert_eq!(before_crash.request_hash, expected_prompt_hash());
    assert_eq!(before_crash.wire_request_id, wire_id);
    assert!(idem_row(&pool, request_id).await.is_none());

    server1.sigkill_and_wait().await;
    settle_prompt_task(first_http, Duration::from_secs(5)).await;
    drop(connector1);

    // Orphaned `submitted` sidecar row and no terminal outcome survived SIGKILL.
    assert_eq!(
        sidecar_state(&pool, request_id).await.as_deref(),
        Some("submitted")
    );
    assert!(idem_row(&pool, request_id).await.is_none());

    // Restart on the same database: startup sweep runs before serving traffic.
    let mut server2 = ServerChild::start_rust(&database_url, &rust_binary).await;

    // Verify sweep outcome in PG before issuing any retry HTTP request.
    let sidecar = sidecar_row(&pool, request_id)
        .await
        .expect("sidecar row after restart");
    assert_eq!(sidecar.state, "outcome_unknown");
    assert_eq!(sidecar.method, "session.prompt");
    assert_eq!(sidecar.device_id, DEVICE_ID);
    assert_eq!(sidecar.request_hash, before_crash.request_hash);
    assert_eq!(sidecar.wire_request_id, wire_id);

    let idem = idem_row(&pool, request_id)
        .await
        .expect("idempotency_records row after startup sweep");
    assert_eq!(idem.error_code.as_deref(), Some("outcome_unknown"));
    assert!(idem.error_retryable);
    assert!(idem.result.is_none());
    assert_eq!(idem.method, sidecar.method);
    assert_eq!(idem.device_id, sidecar.device_id);
    assert_eq!(idem.request_hash, sidecar.request_hash);
    assert_eq!(idem_count(&pool, request_id).await, 1);

    let mut connector2 = connect_connector(&server2.url).await;
    wait_device_online(&http, &server2.url).await;
    expect_no_frames(&mut connector2, Duration::from_millis(200)).await;

    // Same requestId retries must replay 502 outcome_unknown with 0 new frames.
    assert_outcome_unknown_replay(&http, &server2.url, &access, &body, &mut connector2).await;
    assert_outcome_unknown_replay(&http, &server2.url, &access, &body, &mut connector2).await;
    assert_eq!(idem_count(&pool, request_id).await, 1);
    assert_eq!(
        sidecar_state(&pool, request_id).await.as_deref(),
        Some("outcome_unknown")
    );

    server2
        .sigterm_and_expect_clean(Duration::from_secs(20))
        .await;
    drop(connector2);
    pool.close().await;
    test.cleanup().await;
}

async fn insert_sidecar_seed(
    durable: &PgDurableStateStore,
    request_id: &str,
    state: DurableCommandState,
    owner: &str,
) {
    let now = OffsetDateTime::now_utc();
    let record = DurableCommandRecord {
        key: request_key(request_id),
        method: DurableMethod::SessionPrompt,
        device_id: device_id(),
        request_hash: expected_prompt_hash(),
        wire_request_id: expected_wire_id(request_id),
        state: DurableCommandState::Started,
        owner_instance_id: owner.to_owned(),
        created_at: now,
        updated_at: now,
    };
    assert_eq!(
        durable
            .claim_started(&record)
            .await
            .expect("claim seed row"),
        DurableClaim::Claimed
    );
    if state == DurableCommandState::Submitted {
        assert!(
            durable
                .mark_submitted(&record.key, owner)
                .await
                .expect("mark seed submitted")
        );
    }
    assert_eq!(
        durable
            .find(&record.key)
            .await
            .expect("find seeded row")
            .expect("seeded row exists")
            .state,
        state
    );
}

/// Scenario 2: pre-seeded `started`/`submitted` leftovers never execute transport on
/// restart and replay `outcome_unknown`; rows whose `idempotency_records` already has
/// a terminal result are self-healed to sidecar `completed` and replay that result.
pub async fn startup_sweep_settles_orphans_and_repairs_completed_sidecars() {
    let Some(fixture) = rust_fixture().await else {
        return;
    };
    let RustFixture {
        test,
        pool,
        rust_binary,
        database_url,
    } = fixture;
    let http = http_client(Duration::from_secs(30));

    // Real first lifecycle then crash, so restart runs over genuine leftovers.
    let mut server1 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let access = login_mobile(&http, &server1.url).await;
    let connector1 = connect_connector(&server1.url).await;
    wait_device_online(&http, &server1.url).await;
    server1.sigkill_and_wait().await;
    drop(connector1);

    let orphan_started = "req-leftover-started-1";
    let orphan_submitted = "req-leftover-submitted-1";
    let repair_started = "req-repair-started-1";
    let repair_submitted = "req-repair-submitted-1";

    let result_started = json!({
        "requestId": repair_started,
        "status": "accepted",
        "origin": "pre-crash-committed-terminal-started",
    });
    let result_submitted = json!({
        "requestId": repair_submitted,
        "status": "accepted",
        "origin": "pre-crash-committed-terminal-submitted",
    });

    // Seed while no Server process is running (single-writer rule respected).
    let seed_db = test.connect().await;
    let durable = PgDurableStateStore::new(seed_db.clone());
    let idem_store = PgIdempotencyStore::new(seed_db.clone());
    let owner = "inst-crashed-owner-before-restart";

    insert_sidecar_seed(
        &durable,
        orphan_started,
        DurableCommandState::Started,
        owner,
    )
    .await;
    insert_sidecar_seed(
        &durable,
        orphan_submitted,
        DurableCommandState::Submitted,
        owner,
    )
    .await;
    insert_sidecar_seed(
        &durable,
        repair_started,
        DurableCommandState::Started,
        owner,
    )
    .await;
    insert_sidecar_seed(
        &durable,
        repair_submitted,
        DurableCommandState::Submitted,
        owner,
    )
    .await;

    for (request_id, expected) in [
        (repair_started, &result_started),
        (repair_submitted, &result_submitted),
    ] {
        let record = IdempotencyRecord {
            key: request_key(request_id),
            method: DurableMethod::SessionPrompt,
            device_id: device_id(),
            request_hash: expected_prompt_hash(),
            outcome: StoredOutcome::Success(
                serde_json::to_vec(expected).expect("terminal result JSON bytes"),
            ),
            created_at: OffsetDateTime::now_utc(),
            completed_at: OffsetDateTime::now_utc(),
        };
        assert_eq!(
            idem_store
                .complete(&record)
                .await
                .expect("seed terminal idempotency row"),
            Completion::Completed
        );
    }
    assert_eq!(non_terminal_sidecar_count(&pool).await, 4);
    seed_db.close().await;

    // Restart: startup sweep runs before serving traffic.
    let mut server2 = ServerChild::start_rust(&database_url, &rust_binary).await;

    for request_id in [orphan_started, orphan_submitted] {
        assert_eq!(
            sidecar_state(&pool, request_id).await.as_deref(),
            Some("outcome_unknown")
        );
        let idem = idem_row(&pool, request_id)
            .await
            .expect("recovered orphan idempotency row");
        assert_eq!(idem.error_code.as_deref(), Some("outcome_unknown"));
        assert!(idem.error_retryable);
        assert!(idem.result.is_none());
        assert_eq!(idem.request_hash, expected_prompt_hash());
    }

    for (request_id, expected_result) in [
        (repair_started, &result_started),
        (repair_submitted, &result_submitted),
    ] {
        assert_eq!(
            sidecar_state(&pool, request_id).await.as_deref(),
            Some("completed"),
            "non-terminal sidecar with existing idempotency terminal row must self-heal to completed"
        );
        let idem = idem_row(&pool, request_id)
            .await
            .expect("repaired idempotency row");
        assert!(idem.error_code.is_none());
        let stored_result: Value = serde_json::from_slice(
            idem.result
                .as_deref()
                .expect("self-heal must keep result bytes"),
        )
        .expect("stored result JSON");
        assert_eq!(&stored_result, expected_result);
        assert_eq!(idem.request_hash, expected_prompt_hash());
    }
    assert_eq!(non_terminal_sidecar_count(&pool).await, 0);

    let mut connector2 = connect_connector(&server2.url).await;
    wait_device_online(&http, &server2.url).await;
    // Startup sweep itself must have executed zero transport commands.
    expect_no_frames(&mut connector2, Duration::from_millis(200)).await;

    for request_id in [orphan_started, orphan_submitted] {
        let body = prompt_body(request_id);
        assert_outcome_unknown_replay(&http, &server2.url, &access, &body, &mut connector2).await;
        assert_outcome_unknown_replay(&http, &server2.url, &access, &body, &mut connector2).await;
        assert_eq!(idem_count(&pool, request_id).await, 1);
    }

    for (request_id, expected_result) in [
        (repair_started, &result_started),
        (repair_submitted, &result_submitted),
    ] {
        let response = send_prompt(&http, &server2.url, &access, &prompt_body(request_id)).await;
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let body: Value = response.json().await.expect("replayed terminal JSON");
        assert_eq!(&body, expected_result);
    }

    expect_no_frames(&mut connector2, Duration::from_millis(300)).await;
    assert_eq!(non_terminal_sidecar_count(&pool).await, 0);

    server2
        .sigterm_and_expect_clean(Duration::from_secs(20))
        .await;
    drop(connector2);
    pool.close().await;
    test.cleanup().await;
}

/// Scenario 3: SIGTERM closes the listener (stops accept), settles an in-flight
/// command to a durable terminal outcome within the shutdown budget leaving zero
/// non-terminal sidecar rows, exits cleanly, and replays the terminal on restart.
pub async fn sigterm_stops_accept_settles_in_flight_and_replays_on_restart() {
    let Some(fixture) = rust_fixture().await else {
        return;
    };
    let RustFixture {
        test,
        pool,
        rust_binary,
        database_url,
    } = fixture;
    let http = http_client(Duration::from_secs(30));

    let mut server1 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let access = login_mobile(&http, &server1.url).await;
    let mut connector1 = connect_connector(&server1.url).await;
    wait_device_online(&http, &server1.url).await;

    let request_id = "req-sigterm-inflight-1";
    let body = prompt_body(request_id);
    let inflight_http = spawn_prompt(&http, &server1.url, &access, &body);
    let command = next_prompt_command(&mut connector1, Duration::from_secs(5)).await;
    assert_eq!(
        command["requestId"].as_str().expect("wire id"),
        expected_wire_id(request_id)
    );
    wait_sidecar_state(&pool, request_id, "submitted").await;
    assert!(idem_row(&pool, request_id).await.is_none());

    let sigterm_started = std::time::Instant::now();
    server1.send_signal(SIGTERM);

    // 1. Stop accepting new connections promptly while in-flight work is not yet
    //    answered by us. Retry until TCP connect fails (listener socket closed).
    let close_deadline = std::time::Instant::now() + Duration::from_secs(5);
    let listener_closed = loop {
        match tokio::net::TcpStream::connect(server1.addr).await {
            Ok(stream) => {
                drop(stream);
                if std::time::Instant::now() >= close_deadline {
                    break false;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(_) => break true,
        }
    };
    assert!(
        listener_closed,
        "SIGTERM must close the listening socket and refuse new TCP connections within 5s"
    );

    // 2. Let the in-flight command settle through the still-open Hub if the
    //    Connector WS survived SIGTERM so far; if WS teardown already resolved it,
    //    best-effort send is a harmless no-op.
    best_effort_respond_prompt_accepted(&mut connector1, &command, "sigterm-drain").await;

    // 3. Process must exit cleanly within the shared 45s shutdown budget.
    let remaining = SIGTERM_BUDGET
        .saturating_sub(sigterm_started.elapsed())
        .max(Duration::from_secs(5));
    let status = server1.wait_exit(remaining).await;
    let elapsed = sigterm_started.elapsed();
    assert!(
        elapsed < SIGTERM_BUDGET,
        "SIGTERM exit must complete within 40s budget (<45s SHUTDOWN_BUDGET), took {elapsed:?}"
    );
    assert_eq!(
        status.code(),
        Some(0),
        "SIGTERM must exit cleanly, got {status:?}"
    );
    assert_eq!(status.signal(), None);

    // 4. In-flight outcome is durable in idempotency_records and sidecar terminal.
    assert_eq!(non_terminal_sidecar_count(&pool).await, 0);
    assert_eq!(
        sidecar_state(&pool, request_id).await.as_deref(),
        Some("completed")
    );
    let stored = idem_row(&pool, request_id)
        .await
        .expect("in-flight command must have a terminal idempotency row after SIGTERM");
    assert!(stored.result.is_some() ^ stored.error_code.is_some());
    if let Some(bytes) = &stored.result {
        assert!(stored.error_code.is_none());
        let value: Value = serde_json::from_slice(bytes).expect("stored success JSON");
        assert_eq!(value["status"], "accepted");
    } else {
        let code = stored.error_code.as_deref().expect("error code present");
        assert!(
            matches!(code, "device_offline" | "command_timeout"),
            "unexpected transport failure persisted during SIGTERM: {code}"
        );
    }

    settle_prompt_task(inflight_http, Duration::from_secs(5)).await;
    drop(connector1);

    // 5. Restart on the same database and verify verbatim replay without transport.
    let mut server2 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let mut connector2 = connect_connector(&server2.url).await;
    wait_device_online(&http, &server2.url).await;
    expect_no_frames(&mut connector2, Duration::from_millis(200)).await;

    let replay = send_prompt(&http, &server2.url, &access, &body).await;
    if let Some(bytes) = &stored.result {
        assert_eq!(replay.status(), reqwest::StatusCode::OK);
        let body_json: Value = replay.json().await.expect("replayed success JSON");
        let expected_json: Value =
            serde_json::from_slice(bytes).expect("expected stored success JSON");
        assert_eq!(body_json, expected_json);
    } else {
        let code = stored.error_code.as_deref().expect("stored error code");
        assert_eq!(
            replay.status().as_u16(),
            expected_http_status_for_code(code)
        );
        let body_json: Value = replay.json().await.expect("replayed error JSON");
        assert_eq!(body_json["error"]["code"], code);
    }
    expect_no_frames(&mut connector2, Duration::from_millis(300)).await;
    assert_eq!(non_terminal_sidecar_count(&pool).await, 0);
    assert_eq!(idem_count(&pool, request_id).await, 1);

    server2
        .sigterm_and_expect_clean(Duration::from_secs(20))
        .await;
    drop(connector2);
    pool.close().await;
    test.cleanup().await;
}

/// Scenario 4: Rust produces `outcome_unknown` and stops; Go takes over the same
/// database (ent migration preserves sidecar + ledger), replays `outcome_unknown`
/// with 502 and zero frames; Go records a new terminal, then Rust returns and
/// replays both outcomes without executing transport.
pub async fn rust_unknown_go_takeover_then_back_to_rust_replays_terminals() {
    let Some(fixture) = go_rust_fixture().await else {
        return;
    };
    let GoRustFixture {
        test,
        pool,
        rust_binary,
        go_binary,
        database_url,
    } = fixture;
    let http = http_client(Duration::from_secs(30));

    // Phase 1: Rust genuinely produces outcome_unknown from an interrupted prompt.
    let mut rust1 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let access = login_mobile(&http, &rust1.url).await;
    let mut conn1 = connect_connector(&rust1.url).await;
    wait_device_online(&http, &rust1.url).await;

    let unknown_req = "req-rust-ou-for-go-takeover";
    let unknown_body = prompt_body(unknown_req);
    let pending_http = spawn_prompt(&http, &rust1.url, &access, &unknown_body);
    let command1 = next_prompt_command(&mut conn1, Duration::from_secs(5)).await;
    assert_eq!(command1["method"], "session.prompt");
    assert_eq!(
        command1["requestId"].as_str().expect("wire request id"),
        expected_wire_id(unknown_req)
    );
    wait_sidecar_state(&pool, unknown_req, "submitted").await;
    assert!(idem_row(&pool, unknown_req).await.is_none());

    rust1.sigkill_and_wait().await;
    settle_prompt_task(pending_http, Duration::from_secs(5)).await;
    drop(conn1);

    let mut rust2 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let mut conn2 = connect_connector(&rust2.url).await;
    wait_device_online(&http, &rust2.url).await;
    assert_outcome_unknown_replay(&http, &rust2.url, &access, &unknown_body, &mut conn2).await;
    drop(conn2);
    rust2
        .sigterm_and_expect_clean(Duration::from_secs(20))
        .await;

    // Rust produced and persisted outcome_unknown, then stopped before Go starts.
    assert_eq!(
        sidecar_state(&pool, unknown_req).await.as_deref(),
        Some("outcome_unknown")
    );
    let sidecar_before_go = sidecar_row(&pool, unknown_req)
        .await
        .expect("outcome_unknown sidecar row before Go");
    let sidecar_count_before_go = sidecar_total_count(&pool).await;

    // Phase 2: Go binary takes over the same database and runs ent migration.
    let mut go = ServerChild::start_go(&database_url, &go_binary).await;

    let sidecar_table_exists = sqlx::query_scalar::<_, bool>(
        "SELECT to_regclass('public.durable_command_states') IS NOT NULL",
    )
    .fetch_one(&pool)
    .await
    .expect("check sidecar table exists after Go ent migration");
    assert!(
        sidecar_table_exists,
        "Go ent migration must not drop durable_command_states"
    );
    assert_eq!(
        sidecar_total_count(&pool).await,
        sidecar_count_before_go,
        "Go ent migration must not delete sidecar rows"
    );
    let sidecar_after_go = sidecar_row(&pool, unknown_req)
        .await
        .expect("sidecar row still present after Go migration");
    assert_eq!(
        sidecar_after_go, sidecar_before_go,
        "Go ent migration must not alter sidecar row content"
    );
    let ledger_versions = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM _sqlx_migrations WHERE version IN (202612210001, 202612270002)",
    )
    .fetch_one(&pool)
    .await
    .expect("count sqlx migration ledger rows after Go migration");
    assert_eq!(
        ledger_versions, 2,
        "Go ent migration must preserve sqlx ledger"
    );

    let mut go_conn = connect_connector(&go.url).await;
    wait_device_online(&http, &go.url).await;
    assert_outcome_unknown_replay(&http, &go.url, &access, &unknown_body, &mut go_conn).await;
    assert_eq!(idem_count(&pool, unknown_req).await, 1);

    // Phase 3: Go records a brand-new terminal outcome through real transport.
    let go_req = "req-go-new-terminal-for-rust";
    let go_body = prompt_body(go_req);
    let go_http = spawn_prompt(&http, &go.url, &access, &go_body);
    let go_command = next_prompt_command(&mut go_conn, Duration::from_secs(5)).await;
    respond_prompt_accepted(&mut go_conn, &go_command, Some("go-new-terminal"))
        .await
        .expect("respond to Go session.prompt command");

    let go_response = go_http
        .await
        .expect("Go prompt task join")
        .expect("Go prompt HTTP response");
    assert_eq!(go_response.status(), reqwest::StatusCode::OK);
    let go_response_json: Value = go_response.json().await.expect("Go prompt result JSON");
    let expected_go_result = json!({
        "requestId": go_req,
        "status": "accepted",
        "origin": "go-new-terminal",
    });
    assert_eq!(go_response_json, expected_go_result);
    expect_no_frames(&mut go_conn, Duration::from_millis(200)).await;

    let go_idem = idem_row(&pool, go_req)
        .await
        .expect("Go must persist new terminal outcome in idempotency_records");
    assert!(go_idem.error_code.is_none());
    let go_stored_result: Value =
        serde_json::from_slice(go_idem.result.as_deref().expect("Go terminal result bytes"))
            .expect("Go result JSON");
    assert_eq!(go_stored_result, expected_go_result);

    drop(go_conn);
    go.sigterm_and_expect_clean(GO_SIGTERM_BUDGET).await;

    // Phase 4: Rust takes over the same database again (run_migrations=false uses
    // verify_ready, proving Go ent migration kept schema + ledger intact).
    let mut rust3 = ServerChild::start_rust(&database_url, &rust_binary).await;
    let mut conn3 = connect_connector(&rust3.url).await;
    wait_device_online(&http, &rust3.url).await;
    expect_no_frames(&mut conn3, Duration::from_millis(200)).await;

    let replay_go_terminal = send_prompt(&http, &rust3.url, &access, &go_body).await;
    assert_eq!(replay_go_terminal.status(), reqwest::StatusCode::OK);
    let replay_go_json: Value = replay_go_terminal
        .json()
        .await
        .expect("Rust replay of Go terminal JSON");
    assert_eq!(replay_go_json, expected_go_result);
    expect_no_frames(&mut conn3, Duration::from_millis(300)).await;

    assert_outcome_unknown_replay(&http, &rust3.url, &access, &unknown_body, &mut conn3).await;
    assert_eq!(idem_count(&pool, unknown_req).await, 1);
    assert_eq!(idem_count(&pool, go_req).await, 1);
    assert_eq!(
        sidecar_row(&pool, unknown_req).await,
        Some(sidecar_before_go)
    );

    rust3
        .sigterm_and_expect_clean(Duration::from_secs(20))
        .await;
    drop(conn3);
    pool.close().await;
    test.cleanup().await;
}
