use std::{net::SocketAddr, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    admin::admin_router,
    admin_operations::{AdminOperationsParts, admin_operations_router},
    admin_sessions::admin_session_router,
    bootstrap_sessions::bootstrap_rest_router,
    connector::{ConnectorHub, connector_router_with_interactions},
    event_hub::EventHub,
    interactions::InteractionService,
};
use dsh_connect_app::{
    AdminOperationsError, AdminOperationsStore, AdminService, CommandActor,
    CommandTransportProvider, Completion, CreateUserInput, DesktopGrantService,
    DurableCommandService, IdempotencyKey, IdempotencyRecord, IdempotencyStore, PairingService,
    PromptRevocationGate, RevocationRegistry, StoredOutcome, device_token_hash,
};
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, Role, UserId};
use dsh_connect_infrastructure::{
    admin::PgAdminStore,
    admin_operations::PgAdminOperationsStore,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::PgMobileAuthStore,
    pairing::PgPairingStore,
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use futures_util::{SinkExt, StreamExt};
use secrecy::SecretString;
use serde_json::{Value, json};
use sqlx::Row;
use time::{Duration as TimeDuration, OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const BOOTSTRAP_TOKEN: &str = "bootstrap-ops-secret";
const OWNER_PASSWORD: &str = "owner-password";

struct Harness {
    address: SocketAddr,
    http: reqwest::Client,
    database: PgDatabase,
    owner_token: String,
    connector: Client,
}

impl Harness {
    async fn next_json(&mut self) -> Value {
        let text = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let message = self
                    .connector
                    .next()
                    .await
                    .expect("ws open")
                    .expect("ws frame");
                if let Message::Text(text) = message {
                    break text;
                }
            }
        })
        .await
        .expect("ws frame timeout");
        serde_json::from_str(text.as_str()).expect("ws json")
    }

    async fn respond(&mut self, command: &Value, result: Value) {
        let response = json!({
            "v": 1,
            "type": "result",
            "requestId": command["requestId"],
            "result": result
        });
        self.connector
            .send(Message::Text(response.to_string().into()))
            .await
            .expect("send result");
    }

    async fn assert_no_connector_command(&mut self, wait_ms: u64) {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return;
            }
            if let Ok(message) = tokio::time::timeout(remaining, self.connector.next()).await {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        panic!("unexpected Connector text frame: {text}");
                    }
                    Some(Ok(_)) => continue,
                    other => panic!("Connector closed unexpectedly: {other:?}"),
                }
            } else {
                return;
            }
        }
    }

    async fn real_prompt(&mut self, request_id: &str) {
        let body = json!({
            "requestId": request_id,
            "deviceId": "dev-alpha",
            "mode": "queue",
            "content": [{"type": "text", "text": "real prompt text"}],
            "clientTimeZone": "UTC",
            "timeoutMs": 5000
        });
        let task = tokio::spawn(
            self.http
                .post(format!(
                    "http://{}/v1/sessions/sess-live-1/prompt",
                    self.address
                ))
                .bearer_auth(BOOTSTRAP_TOKEN)
                .json(&body)
                .send(),
        );
        let command = self.next_json().await;
        assert_eq!(command["method"], "session.prompt", "{command}");
        self.respond(
            &command,
            json!({
                "sessionId": "sess-live-1",
                "requestId": request_id,
                "status": "accepted"
            }),
        )
        .await;
        let response = task.await.expect("prompt task").expect("prompt http");
        let status = response.status();
        let text = response.text().await.expect("prompt body");
        assert_eq!(status, 200, "{text}");
    }

    async fn overview_with_ws(
        &mut self,
        token: &str,
        query: &str,
        sessions_payload: &Value,
    ) -> (u16, Value) {
        let task = tokio::spawn(
            self.http
                .get(format!("http://{}/v1/admin/overview{query}", self.address))
                .bearer_auth(token)
                .send(),
        );
        let mut task = task;
        loop {
            tokio::select! {
                completed = &mut task => {
                    let response = completed.expect("overview task").expect("overview http");
                    let status = response.status().as_u16();
                    let body = response.json::<Value>().await.expect("overview json");
                    return (status, body);
                }
                frame = tokio::time::timeout(Duration::from_secs(5), self.connector.next()) => {
                    match frame {
                        Ok(Some(Ok(Message::Text(text)))) => {
                            let value: Value = serde_json::from_str(text.as_str()).expect("ws json");
                            if value["method"] == "session.list" {
                                self.respond(&value, sessions_payload.clone()).await;
                            }
                        }
                        Ok(Some(Ok(_))) => {}
                        other => panic!("Connector WS closed before session.list: {other:?}"),
                    }
                }
            }
        }
    }

    async fn local_dates(&self, tz: &str) -> Vec<String> {
        let rows = sqlx::query(
            "SELECT to_char(b.start_date + g.i, 'YYYY-MM-DD') AS date
             FROM (SELECT date_trunc('day', $1::timestamptz AT TIME ZONE $2::text)::date - 6 AS start_date) b
             CROSS JOIN generate_series(0, 6) AS g(i)
             ORDER BY g.i",
        )
        .bind(OffsetDateTime::now_utc())
        .bind(tz)
        .fetch_all(self.database.pool())
        .await
        .expect("local dates");
        rows.into_iter()
            .map(|row| row.get::<String, _>("date"))
            .collect()
    }
}

async fn connect_ws(address: SocketAddr, token: &str) -> Client {
    let url = format!("ws://{address}/v1/connector/ws");
    let mut request = url.into_client_request().expect("request");
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {token}").parse().expect("authorization"),
    );
    let (client, _) = connect_async(request).await.expect("connector ws");
    client
}

async fn seed_device(
    database: &PgDatabase,
    id: &str,
    name: &str,
    status: &str,
    token: Option<&str>,
    scopes: &str,
) {
    sqlx::query(
        "INSERT INTO devices
         (id,device_name,fingerprint,connector_version,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ($1,$2,'fp','0.3.3',$3,
                 '[{\"id\":\"ws-1\",\"name\":\"Project\",\"path\":\"/private/alpha/path\"}]'::jsonb,
                 $4::jsonb,$5,now(),now())",
    )
    .bind(id)
    .bind(name)
    .bind(status)
    .bind(scopes)
    .bind(token.map(device_token_hash))
    .execute(database.pool())
    .await
    .expect("seed device");
}

fn assert_exact_fields(value: &Value, expected: &[&str]) {
    let object = value.as_object().expect("object");
    assert_eq!(
        object.len(),
        expected.len(),
        "unexpected fields in {object:?}; want {expected:?}"
    );
    for field in expected {
        assert!(object.contains_key(*field), "missing {field} in {object:?}");
    }
}

#[tokio::test]
async fn overview_end_to_end_real_pg_ws_trend_pending_warnings_and_tz() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");

    let admin_store = PgAdminStore::new(database.clone());
    admin_store.ensure_approval_policy().await.expect("policy");
    admin_store
        .ensure_owner("owner@example.test", "Owner", OWNER_PASSWORD)
        .await
        .expect("owner");
    sqlx::query(
        "INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-disabled','disabled@example.test','Disabled','hash','member','disabled',now(),now())",
    )
    .execute(database.pool())
    .await
    .expect("seed disabled user");

    seed_device(
        &database,
        "dev-alpha",
        "Alpha Desktop",
        "offline",
        Some("dct-alpha"),
        "[\"read\",\"prompt\"]",
    )
    .await;
    seed_device(
        &database,
        "dev-offline",
        "Offline Desktop",
        "offline",
        Some("dct-offline"),
        "[\"read\"]",
    )
    .await;
    seed_device(
        &database,
        "dev-revoked",
        "Revoked Desktop",
        "revoked",
        None,
        "[\"read\"]",
    )
    .await;
    seed_device(
        &database,
        "dev-waiting",
        "Waiting Desktop",
        "waiting_desktop_authorization",
        None,
        "[\"read\"]",
    )
    .await;

    let admin = AdminService::new_with_bootstrap(
        Arc::new(admin_store),
        SecretString::from(BOOTSTRAP_TOKEN.to_owned()),
    );
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
    let commands = DurableCommandService::with_provider(idempotency.clone(), transports.clone());
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let gate = PromptRevocationGate::new();
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let interactions = InteractionService::new(
        commands.clone(),
        access,
        devices.clone(),
        mobile_store,
        gate.clone(),
    );
    let events = RevocationRegistry::new();
    let grants = DesktopGrantService::new(Arc::new(PgPromptRevoker::new(
        database.clone(),
        gate.clone(),
        events,
    )));
    let operations = Arc::new(PgAdminOperationsStore::new(database.clone()));
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));

    let app = admin_router(admin.clone(), interactions.clone())
        .merge(admin_session_router(
            admin.clone(),
            devices.clone(),
            transports.clone(),
            SecretString::from(BOOTSTRAP_TOKEN.to_owned()),
        ))
        .merge(connector_router_with_interactions(
            devices.clone(),
            hub.clone(),
            EventHub::new(),
            pairing,
            interactions.clone(),
            grants,
        ))
        .merge(bootstrap_rest_router(
            hub.clone(),
            commands.clone(),
            devices.clone(),
            gate,
            SecretString::from(BOOTSTRAP_TOKEN.to_owned()),
        ))
        .merge(admin_operations_router(AdminOperationsParts {
            admin: admin.clone(),
            devices: devices.clone(),
            transports: transports.clone(),
            interactions: interactions.clone(),
            operations: operations.clone(),
            bootstrap_token: SecretString::from(BOOTSTRAP_TOKEN.to_owned()),
        }));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .expect("server");
    });

    let http = reqwest::Client::new();
    let connector = connect_ws(address, "dct-alpha").await;
    let mut harness = Harness {
        address,
        http: http.clone(),
        database: database.clone(),
        owner_token: String::new(),
        connector,
    };

    let alpha_id = DeviceId::new("dev-alpha").expect("device id");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if transports.transport_for(&alpha_id).is_some() {
                let online: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM devices WHERE id = 'dev-alpha' AND status = 'online'",
                )
                .fetch_one(database.pool())
                .await
                .expect("online count");
                if online == 1 {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("alpha connector registered online");

    let owner_login = admin
        .login("owner@example.test", OWNER_PASSWORD, "127.0.0.1", "test")
        .await
        .expect("owner login");
    harness.owner_token = owner_login.token.clone();
    let actor_user = owner_login.user;

    let unauth = http
        .get(format!("http://{address}/v1/admin/overview"))
        .send()
        .await
        .expect("unauth");
    assert_eq!(unauth.status(), 401);

    // Active member can log in but is forbidden from global admin overview.
    admin
        .create_user(
            &actor_user,
            CreateUserInput {
                email: "member@example.test".to_owned(),
                display_name: "Member".to_owned(),
                password: "member-password".to_owned(),
                role: Role::Member,
            },
        )
        .await
        .expect("create member");
    let member_token = admin
        .login(
            "member@example.test",
            "member-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("member login")
        .token;
    let member_overview = http
        .get(format!("http://{address}/v1/admin/overview"))
        .bearer_auth(&member_token)
        .send()
        .await
        .expect("member overview");
    assert_eq!(member_overview.status(), 403);

    // Auditor can read overview through a real admin session token.
    admin
        .create_user(
            &actor_user,
            CreateUserInput {
                email: "auditor@example.test".to_owned(),
                display_name: "Auditor".to_owned(),
                password: "auditor-password".to_owned(),
                role: Role::Auditor,
            },
        )
        .await
        .expect("create auditor");
    let auditor_token = admin
        .login(
            "auditor@example.test",
            "auditor-password",
            "127.0.0.1",
            "test",
        )
        .await
        .expect("auditor login")
        .token;

    // Total users now 4: owner (active), member (active), auditor (active), disabled user.
    // Ingest 6 live interactions over the real authenticated Connector WS and one expired.
    // PostgreSQL timestamps are microsecond-precision. Use a finer fixture so
    // the stored-value assertion below covers truncation on every host clock.
    let now = OffsetDateTime::now_utc()
        .replace_nanosecond(123_456_789)
        .expect("valid test timestamp");
    for index in 0..7 {
        let expired = index == 6;
        let created = now - TimeDuration::seconds(60 - index);
        let expires = if expired {
            now - TimeDuration::seconds(10)
        } else {
            now + TimeDuration::minutes(10)
        };
        let data = json!({
            "interactionId": format!("int_{index}"),
            "kind": if index % 2 == 0 { "approval" } else { "question" },
            "sessionId": "sess-live-1",
            "workspaceId": "ws-1",
            "title": format!("Approval {index}"),
            "toolName": "bash",
            "reason": "sensitive approval reason",
            "questions": [{"id": "q1", "question": "sensitive question"}],
            "createdAt": format_rfc3339(created),
            "expiresAt": format_rfc3339(expires),
        });
        let frame = json!({
            "v": 1,
            "type": "event",
            "eventId": format!("evt-int-{index}"),
            "deviceId": "dev-alpha",
            "sessionId": "sess-live-1",
            "kind": "interaction.request",
            "occurredAt": format_rfc3339(created),
            "data": data,
        });
        harness
            .connector
            .send(Message::Text(frame.to_string().into()))
            .await
            .expect("send interaction event");
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while interactions.pending_count() != 6 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("six pending interactions ingested over WS");

    // Real durable session.prompt completions through WS and PG idempotency.
    for id in [
        "req-p-today-a",
        "req-p-yesterday",
        "req-p-six",
        "req-p-old",
        "req-p-future",
    ] {
        harness.real_prompt(id).await;
    }
    let replay = http
        .post(format!("http://{address}/v1/sessions/sess-live-1/prompt"))
        .bearer_auth(BOOTSTRAP_TOKEN)
        .json(&json!({
            "requestId": "req-p-today-a",
            "deviceId": "dev-alpha",
            "mode": "queue",
            "content": [{"type": "text", "text": "real prompt text"}],
            "clientTimeZone": "UTC",
            "timeoutMs": 5000
        }))
        .send()
        .await
        .expect("replay");
    assert_eq!(replay.status(), 200);
    harness.assert_no_connector_command(150).await;

    let failed_task = tokio::spawn(
        http.post(format!("http://{address}/v1/sessions/sess-live-1/prompt"))
            .bearer_auth(BOOTSTRAP_TOKEN)
            .json(&json!({
                "requestId": "req-p-failed",
                "deviceId": "dev-alpha",
                "mode": "queue",
                "content": [{"type": "text", "text": "will fail"}],
                "clientTimeZone": "UTC",
                "timeoutMs": 5000
            }))
            .send(),
    );
    let failed_command = harness.next_json().await;
    let error_frame = json!({
        "v": 1,
        "type": "error",
        "requestId": failed_command["requestId"],
        "error": {"code": "command_timeout", "message": "timed out", "retryable": true}
    });
    harness
        .connector
        .send(Message::Text(error_frame.to_string().into()))
        .await
        .expect("send error");
    let failed_response = failed_task
        .await
        .expect("failed task")
        .expect("failed http");
    assert!(!failed_response.status().is_success());

    // Same requestId under a different Mobile actor is a distinct idempotency key;
    // repeating that actor+requestId preserves the first completed_at.
    let idem = PgIdempotencyStore::new(database.clone());
    let mobile_key = IdempotencyKey {
        actor: CommandActor::Mobile(UserId::new("usr-member-mobile").expect("user id")),
        request_id: RequestId::new("req-p-today-a").expect("request id"),
    };
    let first_completed = now + TimeDuration::hours(3);
    let make_record = |completed_at: OffsetDateTime| IdempotencyRecord {
        key: mobile_key.clone(),
        method: DurableMethod::SessionPrompt,
        device_id: DeviceId::new("dev-alpha").expect("device"),
        request_hash: "hash-mobile".to_owned(),
        outcome: StoredOutcome::Success(b"{\"status\":\"accepted\"}".to_vec()),
        created_at: completed_at - TimeDuration::seconds(1),
        completed_at,
    };
    assert_eq!(
        idem.complete(&make_record(first_completed))
            .await
            .expect("complete"),
        Completion::Completed
    );
    assert_eq!(
        idem.complete(&make_record(first_completed + TimeDuration::hours(1)))
            .await
            .expect("duplicate complete"),
        Completion::AlreadyExists
    );
    let stored_completed: OffsetDateTime = sqlx::query_scalar(
        "SELECT completed_at FROM idempotency_records WHERE actor_user_id = 'usr-member-mobile' AND request_id = 'req-p-today-a'",
    )
    .fetch_one(database.pool())
    .await
    .expect("stored completed_at");
    let expected_completed = first_completed
        .replace_nanosecond((first_completed.nanosecond() / 1_000) * 1_000)
        .expect("microsecond timestamp");
    assert_eq!(stored_completed, expected_completed);
    let same_wire_id_rows: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM idempotency_records WHERE request_id = 'req-p-today-a'",
    )
    .fetch_one(database.pool())
    .await
    .expect("count wire id");
    assert_eq!(
        same_wire_id_rows, 2,
        "bootstrap and mobile actor rows coexist"
    );

    // Position completed_at on the Asia/Shanghai calendar.
    let today_start: OffsetDateTime = sqlx::query_scalar(
        "SELECT (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai')::date)::timestamp AT TIME ZONE 'Asia/Shanghai'",
    )
    .fetch_one(database.pool())
    .await
    .expect("today_start");
    let start_6d: OffsetDateTime = sqlx::query_scalar(
        "SELECT ((date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai')::date - 6)::timestamp AT TIME ZONE 'Asia/Shanghai')",
    )
    .fetch_one(database.pool())
    .await
    .expect("start_6d");
    let tomorrow_start: OffsetDateTime = sqlx::query_scalar(
        "SELECT ((date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai')::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')",
    )
    .fetch_one(database.pool())
    .await
    .expect("tomorrow_start");

    let placements = [
        ("req-p-today-a", "", today_start + TimeDuration::hours(2)),
        (
            "req-p-today-a",
            "usr-member-mobile",
            today_start + TimeDuration::hours(3),
        ),
        ("req-p-yesterday", "", today_start - TimeDuration::hours(1)),
        ("req-p-six", "", start_6d),
        ("req-p-old", "", start_6d - TimeDuration::seconds(1)),
        ("req-p-future", "", tomorrow_start),
        ("req-p-failed", "", today_start + TimeDuration::hours(4)),
    ];
    for (request_id, actor, completed_at) in placements {
        sqlx::query(
            "UPDATE idempotency_records SET completed_at = $1
             WHERE request_id = $2 AND COALESCE(actor_user_id, '') = $3",
        )
        .bind(completed_at)
        .bind(request_id)
        .bind(actor)
        .execute(database.pool())
        .await
        .expect("place completion");
    }
    // Explicit empty error_code counts as success (matches Go); non-prompt method never counts.
    sqlx::query(
        "UPDATE idempotency_records SET error_code = '' WHERE request_id = 'req-p-yesterday'",
    )
    .execute(database.pool())
    .await
    .expect("empty error code row");
    sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, result, error_code, error_retryable, created_at, completed_at)
         VALUES ('req-create-method', '', 'session.create', 'dev-alpha', 'h', '{}', '', false, $1, $1)",
    )
    .bind(today_start + TimeDuration::hours(1))
    .execute(database.pool())
    .await
    .expect("seed session.create row");

    for index in 0..12 {
        admin
            .audit(
                &format!("admin.ops.test.{index}"),
                "user:usr-owner",
                "success",
                None,
                "127.0.0.1",
            )
            .await
            .expect("audit append");
    }
    let audit_total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_entries")
        .fetch_one(database.pool())
        .await
        .expect("audit total");

    let sessions_payload = sample_sessions();
    let owner_token = harness.owner_token.clone();
    let (status, body) = harness
        .overview_with_ws(&owner_token, "?tz=Asia/Shanghai", &sessions_payload)
        .await;
    assert_eq!(status, 200, "{body}");

    assert_eq!(
        body["devices"],
        json!({"total": 4, "online": 1, "offline": 1, "waiting": 1, "revoked": 1}),
        "{body}"
    );
    assert_eq!(
        body["users"],
        json!({"total": 4, "active": 3, "disabled": 1}),
        "{body}"
    );
    assert_eq!(body["auditEntries"], audit_total);
    let recent = body["recentActivity"].as_array().expect("recentActivity");
    assert_eq!(recent.len(), 8);
    for entry in recent {
        for key in ["occurredAt", "actor", "action", "result"] {
            assert!(entry.get(key).is_some(), "audit entry missing {key}");
        }
    }
    assert_eq!(body["activeSessions"], 3, "{body}");
    assert_eq!(body["todayPrompts"], 2, "{body}");
    assert_eq!(body["pendingInteractions"], 6, "{body}");

    let expected_dates = harness.local_dates("Asia/Shanghai").await;
    let trend = body["promptTrend"].as_array().expect("promptTrend");
    assert_eq!(trend.len(), 7);
    let expected_counts = [1, 0, 0, 0, 0, 1, 2];
    for (index, point) in trend.iter().enumerate() {
        assert_eq!(
            point,
            &json!({"date": expected_dates[index], "count": expected_counts[index]}),
            "trend mismatch at {index}: {trend:?}"
        );
    }

    let sessions = body["sessions"].as_array().expect("sessions");
    assert_eq!(sessions.len(), 5);
    for (index, expected_id) in ["sess-6", "sess-5", "sess-4", "sess-3", "sess-2"]
        .iter()
        .enumerate()
    {
        assert_eq!(sessions[index]["sessionId"], *expected_id);
        assert_exact_fields(
            &sessions[index],
            &[
                "sessionId",
                "title",
                "deviceId",
                "deviceName",
                "workspaceId",
                "workspaceName",
                "status",
                "updatedAt",
            ],
        );
    }

    let pending_requests = body["pendingRequests"].as_array().expect("pendingRequests");
    assert_eq!(pending_requests.len(), 5);
    assert_eq!(pending_requests[0]["interactionId"], "int_0");
    assert_eq!(pending_requests[0]["deviceName"], "Alpha Desktop");
    for item in pending_requests {
        assert_exact_fields(
            item,
            &[
                "interactionId",
                "kind",
                "title",
                "toolName",
                "deviceId",
                "deviceName",
                "sessionId",
                "workspaceId",
                "createdAt",
                "expiresAt",
            ],
        );
    }

    let warnings = body["warnings"].as_array().expect("warnings");
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(
        warnings[0],
        json!({
            "deviceId": "dev-offline",
            "deviceName": "Offline Desktop",
            "code": "device_offline",
            "message": "desktop Connector is offline"
        })
    );

    let raw = body.to_string();
    for secret in [
        "sensitive approval reason",
        "sensitive question",
        "/private/alpha/path",
        "private transcript",
        "/secret/session/path",
        "real prompt text",
    ] {
        assert!(!raw.contains(secret), "overview leaked {secret}: {raw}");
    }

    // Auditor token can read overview (respond to its session.list first).
    let (auditor_status, auditor_body) = harness
        .overview_with_ws(&auditor_token, "", &sessions_payload)
        .await;
    assert_eq!(auditor_status, 200, "{auditor_body}");

    // Bootstrap token also works consistently with admin_sessions.
    let (bootstrap_status, bootstrap_body) = harness
        .overview_with_ws(BOOTSTRAP_TOKEN, "", &sessions_payload)
        .await;
    assert_eq!(bootstrap_status, 200, "{bootstrap_body}");

    // Shared /v1/admin/sessions aggregation is unchanged after refactor.
    let admin_sessions_task = tokio::spawn(
        http.get(format!("http://{address}/v1/admin/sessions"))
            .bearer_auth(&owner_token)
            .send(),
    );
    loop {
        if let Ok(Some(Ok(Message::Text(text)))) =
            tokio::time::timeout(Duration::from_secs(3), harness.connector.next()).await
        {
            let value: Value = serde_json::from_str(text.as_str()).expect("ws json");
            if value["method"] == "session.list" {
                harness.respond(&value, sessions_payload.clone()).await;
                break;
            }
        } else {
            panic!("expected session.list for admin sessions");
        }
    }
    let admin_sessions = admin_sessions_task
        .await
        .expect("admin sessions task")
        .expect("admin sessions");
    assert_eq!(admin_sessions.status(), 200);
    let admin_sessions: Value = admin_sessions.json().await.expect("admin sessions json");
    assert_eq!(
        admin_sessions["sessions"]
            .as_array()
            .expect("sessions")
            .len(),
        7
    );
    assert_eq!(
        admin_sessions["warnings"]
            .as_array()
            .expect("warnings")
            .len(),
        1
    );

    // UTC default and two zones whose local dates are always one day apart (UTC+14 vs UTC-12).
    let (_, utc_body) = harness
        .overview_with_ws(&owner_token, "", &sessions_payload)
        .await;
    let utc_today: String =
        sqlx::query_scalar("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')")
            .fetch_one(database.pool())
            .await
            .expect("utc today");
    assert_eq!(utc_body["promptTrend"][6]["date"], utc_today);

    let (_, kiritimati) = harness
        .overview_with_ws(&owner_token, "?tz=Pacific/Kiritimati", &sessions_payload)
        .await;
    let (_, minus_twelve) = harness
        .overview_with_ws(&owner_token, "?tz=Etc/GMT%2B12", &sessions_payload)
        .await;
    assert_ne!(
        kiritimati["promptTrend"][6]["date"], minus_twelve["promptTrend"][6]["date"],
        "UTC+14 and UTC-12 must always fall on different local dates"
    );
    for (tz, value) in [
        ("Pacific/Kiritimati", &kiritimati),
        ("Etc/GMT+12", &minus_twelve),
    ] {
        let dates = harness.local_dates(tz).await;
        for (index, point) in value["promptTrend"]
            .as_array()
            .expect("trend")
            .iter()
            .enumerate()
        {
            assert_eq!(point["date"], dates[index]);
        }
        // Independent expected today count (dedup by actor+request_id).
        let expected_today: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM (
               SELECT DISTINCT COALESCE(actor_user_id, ''), request_id
               FROM idempotency_records
               WHERE method = 'session.prompt' AND (error_code IS NULL OR error_code = '')
                 AND (completed_at AT TIME ZONE $1::text)::date = (now() AT TIME ZONE $1::text)::date
             ) AS dedup",
        )
        .bind(tz)
        .fetch_one(database.pool())
        .await
        .expect("expected today count");
        assert_eq!(
            value["todayPrompts"], expected_today,
            "tz={tz} todayPrompts"
        );
    }

    // Invalid IANA zones fail 400 before any Connector request is issued.
    for query in [
        "?tz=Not%2FAZone",
        "?tz=Local",
        "?tz=local",
        "?tz=%20",
        "?tz=Asia%2FShanghai%20",
    ] {
        let response = http
            .get(format!("http://{address}/v1/admin/overview{query}"))
            .bearer_auth(&owner_token)
            .send()
            .await
            .expect("invalid tz response");
        assert_eq!(response.status(), 400, "query={query}");
        let body: Value = response.json().await.expect("error json");
        assert_eq!(body["error"]["code"], "invalid_request", "{body}");
        harness.assert_no_connector_command(100).await;
    }

    server.abort();
    database.close().await;
    test.cleanup().await;
}

#[tokio::test]
async fn prompt_trend_dst_boundaries_dedup_and_storage_errors_are_real() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");

    let store = PgAdminOperationsStore::new(database.clone());

    for invalid in ["", "Local", "Not/AZone", "Asia/Shanghai "] {
        let error = store
            .prompt_trend(invalid, OffsetDateTime::now_utc())
            .await
            .expect_err("invalid timezone rejected");
        assert!(
            matches!(error, AdminOperationsError::InvalidTimeZone),
            "{invalid}"
        );
    }

    // 2026-03-08 was a 23-hour day in America/New_York (EST -05:00 -> EDT -04:00).
    // now = 2026-03-09 00:30 local EDT; local today is 2026-03-09.
    let fixed_now: OffsetDateTime = sqlx::query_scalar(
        "SELECT '2026-03-09 00:30:00'::timestamp AT TIME ZONE 'America/New_York'",
    )
    .fetch_one(database.pool())
    .await
    .expect("fixed now");

    let samples = [
        // Before local March 3 midnight EST (still March 2 23:30 EST) -> excluded.
        ("dst-before-window", "2026-03-03 04:30:00+00"),
        // Exact March 3 00:00 EST start -> March 3 bucket.
        ("dst-start-inclusive", "2026-03-03 05:00:00+00"),
        // March 8 01:30 EST before spring-forward -> March 8.
        ("dst-before-jump", "2026-03-08 06:30:00+00"),
        // March 8 03:30 EDT after spring-forward (same 23h local day) -> March 8.
        ("dst-after-jump", "2026-03-08 07:30:00+00"),
        // March 8 23:59:59 EDT -> still March 8.
        ("dst-end-day", "2026-03-09 03:59:59+00"),
        // Exact March 9 00:00 EDT midnight -> today March 9.
        ("dst-today-midnight", "2026-03-09 04:00:00+00"),
    ];
    for (id, timestamp) in samples {
        sqlx::query(
            "INSERT INTO idempotency_records
             (request_id, actor_user_id, method, device_id, request_hash, result, error_code, error_retryable, created_at, completed_at)
             VALUES ($1, 'usr-dst', 'session.prompt', 'dev-alpha', 'h', '{}', NULL, false, $2::timestamptz, $2::timestamptz)",
        )
        .bind(id)
        .bind(timestamp)
        .execute(database.pool())
        .await
        .expect("insert dst completion");
    }
    // Legacy NULL actor_user_id rows with the same request_id are deduplicated by actor+requestId
    // (PostgreSQL's default NULLS DISTINCT unique index permits duplicate NULL keys).
    for timestamp in ["2026-03-09 05:00:00+00", "2026-03-09 06:00:00+00"] {
        sqlx::query(
            "INSERT INTO idempotency_records
             (request_id, actor_user_id, method, device_id, request_hash, result, error_code, error_retryable, created_at, completed_at)
             VALUES ('req-null-actor-dup', NULL, 'session.prompt', 'dev-alpha', 'h', '{}', NULL, false, $1::timestamptz, $1::timestamptz)",
        )
        .bind(timestamp)
        .execute(database.pool())
        .await
        .expect("insert duplicate null actor row");
    }
    sqlx::query(
        "INSERT INTO idempotency_records
         (request_id, actor_user_id, method, device_id, request_hash, error_code, error_message, error_retryable, created_at, completed_at)
         VALUES ('req-dst-failed', 'usr-dst', 'session.prompt', 'dev-alpha', 'h', 'command_timeout', 'timeout', true, '2026-03-09 05:30:00+00', '2026-03-09 05:30:00+00')",
    )
    .execute(database.pool())
    .await
    .expect("insert failed prompt");

    let trend = store
        .prompt_trend("America/New_York", fixed_now)
        .await
        .expect("dst prompt trend");
    assert_eq!(trend.len(), 7);
    let expected_dates = [
        "2026-03-03",
        "2026-03-04",
        "2026-03-05",
        "2026-03-06",
        "2026-03-07",
        "2026-03-08",
        "2026-03-09",
    ];
    let expected_counts = [1, 0, 0, 0, 0, 3, 2];
    for index in 0..7 {
        assert_eq!(trend[index].date, expected_dates[index]);
        assert_eq!(
            trend[index].count, expected_counts[index],
            "bucket {index}: {trend:?}"
        );
    }

    let closed_database = test.connect().await;
    closed_database.close().await;
    let closed_store = PgAdminOperationsStore::new(closed_database);
    let storage_error = closed_store
        .prompt_trend("UTC", fixed_now)
        .await
        .expect_err("closed pool fails trend query");
    assert!(matches!(storage_error, AdminOperationsError::Storage(_)));

    database.close().await;
    test.cleanup().await;
}

fn format_rfc3339(value: OffsetDateTime) -> String {
    value.format(&Rfc3339).expect("format timestamp")
}

fn sample_sessions() -> Value {
    let base = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("base timestamp");
    let mut list = Vec::new();
    for index in 0..7 {
        let status = if matches!(index, 0 | 1 | 6) {
            "running"
        } else {
            "idle"
        };
        let updated = base + TimeDuration::minutes(index);
        list.push(json!({
            "sessionId": format!("sess-{index}"),
            "title": format!("Session {index}"),
            "workspaceId": "ws-1",
            "status": status,
            "updatedAt": format_rfc3339(updated),
            "path": "/secret/session/path",
            "messages": [{"text": "private transcript"}],
        }));
    }
    list.push(json!({
        "sessionId": "sess-foreign",
        "title": "Foreign workspace",
        "workspaceId": "ws-foreign",
        "status": "running",
        "updatedAt": format_rfc3339(base + TimeDuration::hours(2)),
    }));
    list.push(json!({
        "sessionId": "sess-archived",
        "title": "Archived",
        "workspaceId": "ws-1",
        "status": "archived",
        "updatedAt": format_rfc3339(base + TimeDuration::hours(3)),
    }));
    json!({"sessions": list})
}
