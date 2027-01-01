use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use dsh_connect_adapter::{
    attachments::AttachmentService,
    connector::{ConnectorHub, connector_router},
    event_hub::EventHub,
    mobile::mobile_router_with_revoker,
    sessions::MobileSessionService,
};
use dsh_connect_app::{
    CommandTransportProvider, DurableCommandService, MobileAuthService, MobileEventIdentity,
    PromptService, RevocationReason, RevocationRegistry, device_token_hash, mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, RequestId, UserId};
use dsh_connect_infrastructure::{
    attachments::PgAttachmentStore,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    postgres::PgDatabase,
    prompt::PgPromptAuthorizer,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn mobile_login_http_prompt_refresh_and_logout_form_a_real_closed_loop() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_fixtures(&database).await;
    let hub = ConnectorHub::new();
    let events = RevocationRegistry::new();
    let mobile_store = PgMobileAuthStore::new(database.clone());
    let auth = MobileAuthService::new(Arc::new(mobile_store.clone()));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let prompts = PromptService::new(
        DurableCommandService::with_provider(idempotency.clone(), transports.clone()),
        access.clone(),
    );
    let revoker =
        PgMobileSessionRevoker::new(mobile_store, prompts.revocation_gate(), events.clone());
    let attachments = AttachmentService::new(
        Arc::new(PgAttachmentStore::new(database.clone())),
        access.clone(),
        access.clone(),
        devices.clone(),
        transports,
        EventHub::new(),
        PathBuf::from("/unused-mobile-http-attachments"),
        "off",
    );
    let sessions = MobileSessionService::new(
        hub.clone(),
        devices.clone(),
        access,
        prompts.clone(),
        attachments,
        idempotency,
    );
    let app = connector_router(devices, hub.clone())
        .merge(mobile_router_with_revoker(
            auth.clone(),
            prompts.clone(),
            Arc::new(revoker),
        ))
        .merge(sessions.router(auth));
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
    let mut connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-http".parse().expect("authorization"),
    );
    let (mut connector, _) = connect_async(connector_request).await.expect("connector");
    let http = reqwest::Client::new();
    let base_url = format!("http://{address}");

    let login = http
        .post(format!("{base_url}/v1/mobile/auth/login"))
        .json(&json!({
            "email": "mobile@example.test",
            "password": "correct-password",
            "deviceName": "Phone",
            "platform": "ios",
            "appVersion": "1.0.0"
        }))
        .send()
        .await
        .expect("login response");
    assert_eq!(login.status(), 200);
    let login: Value = login.json().await.expect("login JSON");
    let access = login["accessToken"].as_str().expect("access").to_owned();
    let refresh = login["refreshToken"].as_str().expect("refresh").to_owned();
    let me = http
        .get(format!("{base_url}/v1/mobile/me"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("me");
    assert_eq!(me.status(), 200);
    let overview = http
        .get(format!("{base_url}/v1/mobile/access"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("access overview");
    assert_eq!(overview.status(), 200);
    assert_eq!(
        overview
            .json::<Value>()
            .await
            .expect("access overview JSON"),
        json!({"desktops": [{
            "deviceId": "dev-http",
            "deviceName": "HTTP",
            "connectorVersion": "0.3.3",
            "online": true,
            "availableWorkspaces": [
                {
                    "id": "ws-1",
                    "name": "Workspace",
                    "scopes": ["read", "prompt", "cancel"]
                },
                {
                    "id": "ws-2",
                    "name": "Workspace Two",
                    "scopes": ["read", "prompt", "cancel"]
                }
            ],
            "availableScopes": ["read", "prompt", "cancel"]
        }]})
    );

    let directory = http
        .get(format!("{base_url}/v1/mobile/devices"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("owned desktop directory");
    assert_eq!(directory.status(), 200);
    let directory = directory
        .json::<Value>()
        .await
        .expect("owned desktop directory JSON");
    assert_eq!(directory["devices"].as_array().expect("devices").len(), 1);
    assert_eq!(directory["devices"][0]["deviceId"], "dev-http");
    assert_eq!(directory["devices"][0]["deviceName"], "HTTP");
    assert_eq!(directory["devices"][0]["connectorVersion"], "0.3.3");
    assert_eq!(directory["devices"][0]["status"], "online");
    assert_eq!(directory["devices"][0]["online"], true);
    assert_eq!(directory["devices"][0]["visibleWorkspaceCount"], 2);
    assert_eq!(directory["devices"][0]["totalWorkspaceCount"], 2);
    assert!(directory["devices"][0]["lastSeenAt"].is_string());
    let rendered = directory.to_string();
    assert!(!rendered.contains("/workspace"));
    assert!(!rendered.contains("fingerprint"));
    assert!(!rendered.contains("token"));

    sqlx::query(
        "INSERT INTO mobile_workspace_preferences
         (user_id, device_id, workspace_id, visible, updated_at)
         VALUES
         ('usr-mobile', 'dev-http', 'ws-1', false, now()),
         ('usr-mobile', 'dev-http', 'ws-2', false, now())",
    )
    .execute(database.pool())
    .await
    .expect("hide only owned workspace");
    let hidden = http
        .get(format!("{base_url}/v1/mobile/devices"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("all-hidden owned desktop directory");
    assert_eq!(hidden.status(), 200);
    let hidden = hidden.json::<Value>().await.expect("all-hidden JSON");
    assert_eq!(hidden["devices"].as_array().expect("devices").len(), 1);
    assert_eq!(hidden["devices"][0]["visibleWorkspaceCount"], 0);
    assert_eq!(hidden["devices"][0]["totalWorkspaceCount"], 2);
    sqlx::query(
        "UPDATE mobile_workspace_preferences SET visible = true
         WHERE user_id = 'usr-mobile' AND device_id = 'dev-http'
           AND workspace_id IN ('ws-1', 'ws-2')",
    )
    .execute(database.pool())
    .await
    .expect("restore owned workspace");

    const LIST_CURSOR: &str = "0123456789abcdef0123456789abcdef";
    const DUPLICATE_CURSOR: &str = "fedcba9876543210fedcba9876543210";
    assert_eq!(LIST_CURSOR.len(), 32);

    // Unfiltered list spans two pages and must merge, filter and sort by real
    // instant (not string order) while preserving RFC3339 offsets and default status "".
    let listing = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!("{base_url}/v1/mobile/sessions"))
                .bearer_auth(access)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(
        command["params"],
        json!({"workspaceIds": ["ws-1", "ws-2"], "pageBytes": 56 * 1024})
    );
    let first_request_id = command["requestId"].clone();
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command["requestId"],
                "result": {
                    "sessions": [
                        {
                            "sessionId": "ses-offset-older",
                            "title": "Page one older offset",
                            "workspaceId": "ws-1",
                            "status": "running",
                            "updatedAt": "2026-01-01T09:45:00+08:00"
                        },
                        {
                            "sessionId": "ses-unauthorized",
                            "title": "Must be filtered",
                            "workspaceId": "ws-other",
                            "status": "running",
                            "updatedAt": "2026-01-01T23:59:59Z"
                        }
                    ],
                    "nextCursor": LIST_CURSOR
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send session list page 1");

    let page_two_command = next_value(&mut connector).await;
    assert_eq!(page_two_command["method"], "session.list");
    assert_ne!(page_two_command["requestId"], first_request_id);
    assert_eq!(
        page_two_command["params"],
        json!({
            "workspaceIds": ["ws-1", "ws-2"],
            "pageBytes": 56 * 1024,
            "pageCursor": LIST_CURSOR
        })
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": page_two_command["requestId"],
                "result": {"sessions": [
                    {
                        "sessionId": "ses-z-middle",
                        "title": "Page two middle Z",
                        "workspaceId": "ws-2",
                        "status": "idle",
                        "updatedAt": "2026-01-01T02:00:00Z"
                    },
                    {
                        "sessionId": "ses-plus8-newest",
                        "title": "Page two newest status default",
                        "workspaceId": "ws-1",
                        "updatedAt": "2026-01-01T10:30:00+08:00"
                    }
                ]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send session list page 2");
    let listing = listing
        .await
        .expect("session list task")
        .expect("session list response");
    assert_eq!(listing.status(), 200);
    let listing = listing.json::<Value>().await.expect("session list JSON");
    assert_eq!(listing["warnings"], json!([]));
    assert_eq!(
        listing["sessions"],
        json!([
            {
                "sessionId": "ses-plus8-newest",
                "title": "Page two newest status default",
                "workspaceId": "ws-1",
                "workspaceName": "Workspace",
                "deviceId": "dev-http",
                "deviceName": "HTTP",
                "status": "",
                "scopes": ["read", "prompt", "cancel"],
                "updatedAt": "2026-01-01T10:30:00+08:00"
            },
            {
                "sessionId": "ses-z-middle",
                "title": "Page two middle Z",
                "workspaceId": "ws-2",
                "workspaceName": "Workspace Two",
                "deviceId": "dev-http",
                "deviceName": "HTTP",
                "status": "idle",
                "scopes": ["read", "prompt", "cancel"],
                "updatedAt": "2026-01-01T02:00:00Z"
            },
            {
                "sessionId": "ses-offset-older",
                "title": "Page one older offset",
                "workspaceId": "ws-1",
                "workspaceName": "Workspace",
                "deviceId": "dev-http",
                "deviceName": "HTTP",
                "status": "running",
                "scopes": ["read", "prompt", "cancel"],
                "updatedAt": "2026-01-01T09:45:00+08:00"
            }
        ])
    );
    let instants = listing["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .map(|session| {
            OffsetDateTime::parse(
                session["updatedAt"].as_str().expect("updatedAt string"),
                &Rfc3339,
            )
            .expect("RFC3339 updatedAt")
        })
        .collect::<Vec<_>>();
    // Real instants are 02:30Z > 02:00Z > 01:45Z, unlike string order
    // ("09:45+08:00" > "02:00Z"), and the ungranted 23:59:59Z row is absent.
    assert!(instants[0] > instants[1] && instants[1] > instants[2]);

    // workspaceId-only filter narrows both the Connector hint and response rows.
    let workspace_only = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!("{base_url}/v1/mobile/sessions?workspaceId=ws-2"))
                .bearer_auth(access)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(
        command["params"],
        json!({"workspaceIds": ["ws-2"], "pageBytes": 56 * 1024})
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command["requestId"],
                "result": {"sessions": [
                    {
                        "sessionId": "ses-ws1-ignored",
                        "title": "Other workspace",
                        "workspaceId": "ws-1",
                        "status": "running",
                        "updatedAt": "2026-01-02T02:00:00Z"
                    },
                    {
                        "sessionId": "ses-ws2-kept",
                        "title": "Workspace two filter hit",
                        "workspaceId": "ws-2",
                        "status": "idle",
                        "updatedAt": "2026-01-02T01:00:00Z"
                    },
                    {
                        "sessionId": "ses-other-ignored",
                        "title": "Ungranted workspace",
                        "workspaceId": "ws-other",
                        "status": "running",
                        "updatedAt": "2026-01-02T03:00:00Z"
                    }
                ]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send workspace-only filtered session list");
    let workspace_only = workspace_only
        .await
        .expect("workspace-only list task")
        .expect("workspace-only list response");
    assert_eq!(workspace_only.status(), 200);
    let workspace_only = workspace_only
        .json::<Value>()
        .await
        .expect("workspace-only list JSON");
    assert_eq!(workspace_only["warnings"], json!([]));
    assert_eq!(
        workspace_only["sessions"],
        json!([{
            "sessionId": "ses-ws2-kept",
            "title": "Workspace two filter hit",
            "workspaceId": "ws-2",
            "workspaceName": "Workspace Two",
            "deviceId": "dev-http",
            "deviceName": "HTTP",
            "status": "idle",
            "scopes": ["read", "prompt", "cancel"],
            "updatedAt": "2026-01-02T01:00:00Z"
        }])
    );

    // deviceId + workspaceId filter narrows both the hint and returned rows.
    let dual_filter = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!(
                "{base_url}/v1/mobile/sessions?deviceId=dev-http&workspaceId=ws-1"
            ))
            .bearer_auth(access)
            .send()
            .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(
        command["params"],
        json!({"workspaceIds": ["ws-1"], "pageBytes": 56 * 1024})
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command["requestId"],
                "result": {"sessions": [
                    {
                        "sessionId": "ses-dual-ws2-ignored",
                        "title": "Wrong workspace for dual filter",
                        "workspaceId": "ws-2",
                        "status": "idle",
                        "updatedAt": "2026-01-03T02:00:00Z"
                    },
                    {
                        "sessionId": "ses-dual-kept",
                        "title": "Dual filter hit",
                        "workspaceId": "ws-1",
                        "status": "running",
                        "updatedAt": "2026-01-03T01:00:00Z"
                    }
                ]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send dual-filtered session list");
    let dual_filter = dual_filter
        .await
        .expect("dual-filter list task")
        .expect("dual-filter list response");
    assert_eq!(dual_filter.status(), 200);
    let dual_filter = dual_filter
        .json::<Value>()
        .await
        .expect("dual-filter list JSON");
    assert_eq!(dual_filter["warnings"], json!([]));
    assert_eq!(
        dual_filter["sessions"],
        json!([{
            "sessionId": "ses-dual-kept",
            "title": "Dual filter hit",
            "workspaceId": "ws-1",
            "workspaceName": "Workspace",
            "deviceId": "dev-http",
            "deviceName": "HTTP",
            "status": "running",
            "scopes": ["read", "prompt", "cancel"],
            "updatedAt": "2026-01-03T01:00:00Z"
        }])
    );

    // A malformed cursor on page 2 discards page 1 rows for the whole desktop.
    let malformed_page = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!("{base_url}/v1/mobile/sessions?deviceId=dev-http"))
                .bearer_auth(access)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(
        command["params"],
        json!({"workspaceIds": ["ws-1", "ws-2"], "pageBytes": 56 * 1024})
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command["requestId"],
                "result": {
                    "sessions": [{
                        "sessionId": "ses-partial-page-one",
                        "title": "Must not be returned as partial result",
                        "workspaceId": "ws-1",
                        "status": "running",
                        "updatedAt": "2026-01-04T00:00:00Z"
                    }],
                    "nextCursor": LIST_CURSOR
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send valid first page before malformed cursor");
    let bad_cursor_command = next_value(&mut connector).await;
    assert_eq!(bad_cursor_command["method"], "session.list");
    assert_eq!(
        bad_cursor_command["params"],
        json!({
            "workspaceIds": ["ws-1", "ws-2"],
            "pageBytes": 56 * 1024,
            "pageCursor": LIST_CURSOR
        })
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": bad_cursor_command["requestId"],
                "result": {
                    "sessions": [{
                        "sessionId": "ses-bad-cursor-page",
                        "title": "Page with malformed cursor",
                        "workspaceId": "ws-1",
                        "status": "idle",
                        "updatedAt": "2026-01-04T01:00:00Z"
                    }],
                    "nextCursor": "bad"
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send malformed cursor page");
    let malformed_page = malformed_page
        .await
        .expect("malformed cursor list task")
        .expect("malformed cursor list response");
    assert_eq!(malformed_page.status(), 200);
    let malformed_page = malformed_page
        .json::<Value>()
        .await
        .expect("malformed cursor JSON");
    assert_eq!(malformed_page["sessions"], json!([]));
    let warnings = malformed_page["warnings"]
        .as_array()
        .expect("malformed cursor warnings");
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0]["deviceId"], "dev-http");
    assert_eq!(warnings[0]["deviceName"], "HTTP");
    assert_eq!(warnings[0]["code"], "internal_error");
    assert!(
        warnings[0]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty())
    );

    // A duplicate (workspaceId, sessionId) on page 2 also discards page 1 rows.
    let duplicate_page = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!("{base_url}/v1/mobile/sessions?deviceId=dev-http"))
                .bearer_auth(access)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.list");
    assert_eq!(
        command["params"],
        json!({"workspaceIds": ["ws-1", "ws-2"], "pageBytes": 56 * 1024})
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command["requestId"],
                "result": {
                    "sessions": [{
                        "sessionId": "ses-duplicate",
                        "title": "First occurrence",
                        "workspaceId": "ws-1",
                        "status": "idle",
                        "updatedAt": "2026-01-05T00:00:00Z"
                    }],
                    "nextCursor": DUPLICATE_CURSOR
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send valid first page before duplicate");
    let duplicate_command = next_value(&mut connector).await;
    assert_eq!(duplicate_command["method"], "session.list");
    assert_eq!(
        duplicate_command["params"],
        json!({
            "workspaceIds": ["ws-1", "ws-2"],
            "pageBytes": 56 * 1024,
            "pageCursor": DUPLICATE_CURSOR
        })
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": duplicate_command["requestId"],
                "result": {"sessions": [{
                    "sessionId": "ses-duplicate",
                    "title": "Repeated on page 2",
                    "workspaceId": "ws-1",
                    "status": "running",
                    "updatedAt": "2026-01-05T01:00:00Z"
                }]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send duplicate page");
    let duplicate_page = duplicate_page
        .await
        .expect("duplicate list task")
        .expect("duplicate list response");
    assert_eq!(duplicate_page.status(), 200);
    let duplicate_page = duplicate_page
        .json::<Value>()
        .await
        .expect("duplicate list JSON");
    assert_eq!(duplicate_page["sessions"], json!([]));
    let warnings = duplicate_page["warnings"]
        .as_array()
        .expect("duplicate warnings");
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0]["deviceId"], "dev-http");
    assert_eq!(warnings[0]["deviceName"], "HTTP");
    assert_eq!(warnings[0]["code"], "internal_error");
    assert!(
        warnings[0]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty())
    );

    let forbidden = http
        .get(format!(
            "{base_url}/v1/mobile/sessions?deviceId=dev-unauthorized"
        ))
        .bearer_auth(&access)
        .send()
        .await
        .expect("unauthorized desktop filter");
    assert_eq!(forbidden.status(), 403);

    let query_token = http
        .get(format!("{base_url}/v1/mobile/me?accessToken={access}"))
        .send()
        .await
        .expect("query token rejected");
    assert_eq!(query_token.status(), 401);

    let prompt_body = json!({
        "requestId": "req-http",
        "deviceId": "dev-http",
        "workspaceId": "ws-1",
        "mode": "queue",
        "text": "continue",
        "timeoutMs": 2000
    });
    let executing = tokio::spawn({
        let http = http.clone();
        let url = format!("{base_url}/v1/mobile/sessions/ses-1/prompt");
        let access = access.clone();
        let prompt_body = prompt_body.clone();
        async move {
            http.post(url)
                .bearer_auth(access)
                .json(&prompt_body)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    let wire = mobile_wire_request_id(
        Some(&UserId::new("usr-mobile").expect("user")),
        &RequestId::new("req-http").expect("request"),
    );
    assert_eq!(command["requestId"], wire);
    connector
        .send(Message::Text(
            format!(
                r#"{{"v":1,"type":"result","requestId":"{wire}","result":{{"requestId":"{wire}","status":"accepted"}}}}"#
            )
            .into(),
        ))
        .await
        .expect("send prompt result");
    let response = executing
        .await
        .expect("prompt task")
        .expect("prompt response");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.bytes().await.expect("prompt bytes"),
        br#"{"requestId":"req-http","status":"accepted"}"#[..]
    );
    let replay = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&access)
        .json(&prompt_body)
        .send()
        .await
        .expect("replay");
    assert_eq!(replay.status(), 200);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err()
    );

    let queue_path = "/v1/mobile/sessions/ses-1/queue";
    let unauthenticated = http
        .get(format!(
            "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&offset=bad"
        ))
        .send()
        .await
        .expect("unauthenticated queue request");
    assert_eq!(unauthenticated.status(), 401);
    let invalid_cursor = http
        .get(format!(
            "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&itemId=item-1&offset=0"
        ))
        .bearer_auth(&access)
        .send()
        .await
        .expect("invalid queue cursor");
    assert_eq!(invalid_cursor.status(), 400);

    let reading = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!(
                "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1"
            ))
            .bearer_auth(access)
            .send()
            .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.list");
    assert_eq!(
        command["params"],
        json!({"sessionId":"ses-1","workspaceId":"ws-1"})
    );
    assert_eq!(command["timeoutMs"], 15_000);
    let queue_read_wire = command["requestId"].as_str().expect("queue wire id");
    assert_ne!(queue_read_wire, wire);
    let other_wire = mobile_wire_request_id(
        Some(&UserId::new("usr-other").expect("other user")),
        &RequestId::new("req-http").expect("request"),
    );
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": queue_read_wire,
                "result": {
                    "items": [
                        {"id":"item-1","requestId":wire.clone(),"text":"continue"},
                        {"id":"item-2","requestId":other_wire.clone(),"text":"other"}
                    ],
                    "next": {"itemId":"item-2","offset":2,"revision":"rev-1"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("queue result");
    let page = reading
        .await
        .expect("queue read task")
        .expect("queue read response");
    assert_eq!(page.status(), 200);
    let page: Value = page.json().await.expect("queue page");
    assert_eq!(page["items"][0]["requestId"], "req-http");
    assert_eq!(page["items"][1]["requestId"], other_wire);
    assert_eq!(page["next"]["offset"], 2);

    let reading = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!(
                "{base_url}{queue_path}?deviceId=dev-http&workspaceId=ws-1&itemId=item-2&offset=2&revision=rev-1"
            ))
            .bearer_auth(access)
            .send()
            .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.list");
    assert_eq!(
        command["params"],
        json!({
            "itemId":"item-2",
            "offset":2,
            "revision":"rev-1",
            "sessionId":"ses-1",
            "workspaceId":"ws-1"
        })
    );
    connector
        .send(Message::Text(
            json!({
                "v":1,
                "type":"result",
                "requestId":command["requestId"],
                "result":{"items":[]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("empty queue result");
    let empty = reading
        .await
        .expect("empty queue task")
        .expect("empty queue response");
    assert_eq!(empty.status(), 200);
    assert_eq!(
        empty.bytes().await.expect("empty queue body"),
        br#"{"items":[]}"#[..]
    );

    let invalid_action = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-queue-invalid",
            "deviceId":"dev-http",
            "workspaceId":"ws-1",
            "itemId":"item-1",
            "action":"cancel"
        }))
        .send()
        .await
        .expect("invalid queue action");
    assert_eq!(invalid_action.status(), 400);
    let strict = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId":"req-queue-strict",
            "deviceId":"dev-http",
            "workspaceId":"ws-1",
            "itemId":"item-1",
            "action":"steer",
            "text":"not allowed"
        }))
        .send()
        .await
        .expect("strict queue body");
    assert_eq!(strict.status(), 400);

    let update = json!({
        "requestId":"req-queue-steer",
        "deviceId":"dev-http",
        "workspaceId":"ws-1",
        "itemId":"item-1",
        "action":"steer"
    });
    let updating = tokio::spawn({
        let http = http.clone();
        let access = access.clone();
        let update = update.clone();
        let base_url = base_url.clone();
        async move {
            http.post(format!("{base_url}{queue_path}"))
                .bearer_auth(access)
                .json(&update)
                .send()
                .await
        }
    });
    let command = next_value(&mut connector).await;
    assert_eq!(command["method"], "session.queue.update");
    assert_eq!(
        command["params"],
        json!({
            "action":"steer",
            "itemId":"item-1",
            "sessionId":"ses-1",
            "workspaceId":"ws-1"
        })
    );
    assert_eq!(
        command["requestId"],
        mobile_wire_request_id(
            Some(&UserId::new("usr-mobile").expect("user")),
            &RequestId::new("req-queue-steer").expect("request"),
        )
    );
    connector
        .send(Message::Text(
            json!({
                "v":1,
                "type":"result",
                "requestId":command["requestId"],
                "result":{"accepted":true}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("queue update result");
    let updated = updating
        .await
        .expect("queue update task")
        .expect("queue update response");
    assert_eq!(updated.status(), 200);
    assert_eq!(
        updated.bytes().await.expect("update body"),
        br#"{"accepted":true}"#[..]
    );

    let replay = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&update)
        .send()
        .await
        .expect("queue update replay");
    assert_eq!(replay.status(), 200);
    assert_eq!(
        replay.bytes().await.expect("replay body"),
        br#"{"accepted":true}"#[..]
    );
    let mut changed = update.clone();
    changed["itemId"] = Value::String("item-2".to_owned());
    let conflict = http
        .post(format!("{base_url}{queue_path}"))
        .bearer_auth(&access)
        .json(&changed)
        .send()
        .await
        .expect("queue update conflict");
    assert_eq!(conflict.status(), 409);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err(),
        "queue replay and conflict must not send another command"
    );

    let strict = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&access)
        .json(&json!({
            "requestId": "req-strict",
            "deviceId": "dev-http",
            "workspaceId": "ws-1",
            "mode": "queue",
            "text": "continue",
            "shell": "not-allowed"
        }))
        .send()
        .await
        .expect("strict JSON");
    assert_eq!(strict.status(), 400);

    let rotated = http
        .post(format!("{base_url}/v1/mobile/auth/refresh"))
        .json(&json!({"refreshToken": &refresh}))
        .send()
        .await
        .expect("refresh")
        .json::<Value>()
        .await
        .expect("refresh JSON");
    let old_refresh_retry = http
        .post(format!("{base_url}/v1/mobile/auth/refresh"))
        .json(&json!({"refreshToken": &refresh}))
        .send()
        .await
        .expect("refresh retry")
        .json::<Value>()
        .await
        .expect("retry JSON");
    assert_eq!(
        old_refresh_retry["refreshToken"].as_str(),
        Some(refresh.as_str())
    );
    let latest_access = old_refresh_retry["accessToken"]
        .as_str()
        .expect("latest access")
        .to_owned();
    let old_access = http
        .get(format!("{base_url}/v1/mobile/me"))
        .bearer_auth(&access)
        .send()
        .await
        .expect("old access rejected");
    assert_eq!(old_access.status(), 401);
    assert_ne!(
        rotated["accessToken"].as_str(),
        Some(latest_access.as_str())
    );

    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, created_at, updated_at)
         VALUES ('dev-http-two', 'HTTP Two', 'fingerprint-two', '0.3.3', 'usr-mobile', 'offline',
                 '[{"id":"ws-1","name":"Second Workspace","path":"/second-workspace"}]'::jsonb,
                 '["read"]'::jsonb, $1, now(), now())"#,
    )
    .bind(device_token_hash("dct-http-two"))
    .execute(database.pool())
    .await
    .expect("seed second desktop");
    let mut second_connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("second connector request");
    second_connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-http-two".parse().expect("authorization"),
    );
    let (mut second_connector, _) = connect_async(second_connector_request)
        .await
        .expect("second connector");
    let fanout = tokio::spawn({
        let http = http.clone();
        let access = latest_access.clone();
        let base_url = base_url.clone();
        async move {
            http.get(format!("{base_url}/v1/mobile/sessions?workspaceId=ws-1"))
                .bearer_auth(access)
                .send()
                .await
        }
    });
    let first_command = next_value(&mut connector).await;
    let second_command = next_value(&mut second_connector).await;
    for command in [&first_command, &second_command] {
        assert_eq!(command["method"], "session.list");
        assert_eq!(
            command["params"],
            json!({"workspaceIds": ["ws-1"], "pageBytes": 56 * 1024})
        );
    }
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": first_command["requestId"],
                "result": {"sessions": [{
                    "sessionId": "ses-fanout-ok",
                    "title": "Available desktop",
                    "workspaceId": "ws-1",
                    "status": "idle",
                    "updatedAt": "2026-01-06T00:00:00Z"
                }]}
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send available desktop page");
    second_connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": second_command["requestId"],
                "error": {
                    "code": "device_offline",
                    "message": "second desktop unavailable",
                    "retryable": true,
                    "details": {"submitted": false}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send failed desktop error");
    let fanout = fanout
        .await
        .expect("fanout list task")
        .expect("fanout list response");
    assert_eq!(fanout.status(), 200);
    let fanout = fanout.json::<Value>().await.expect("fanout list JSON");
    assert_eq!(fanout["sessions"].as_array().expect("sessions").len(), 1);
    assert_eq!(fanout["sessions"][0]["sessionId"], "ses-fanout-ok");
    assert_eq!(fanout["sessions"][0]["deviceId"], "dev-http");
    assert_eq!(
        fanout["warnings"],
        json!([{
            "deviceId": "dev-http-two",
            "deviceName": "HTTP Two",
            "code": "device_offline",
            "message": "second desktop unavailable"
        }])
    );

    let mut revocation_subscription = events
        .subscribe(MobileEventIdentity {
            user_id: UserId::new("usr-mobile").expect("user"),
            mobile_device_id: MobileDeviceId::new(
                login["mobileDeviceId"].as_str().expect("mobile device id"),
            )
            .expect("mobile device"),
            device_id: DeviceId::new("dev-http").expect("desktop"),
        })
        .expect("revocation subscription");
    let logout = http
        .post(format!("{base_url}/v1/mobile/auth/logout"))
        .bearer_auth(&latest_access)
        .send()
        .await
        .expect("logout");
    assert_eq!(logout.status(), 204);
    assert_eq!(
        tokio::time::timeout(
            Duration::from_secs(2),
            revocation_subscription.wait_closed(),
        )
        .await
        .expect("revocation notification"),
        RevocationReason::MobileDeviceRevoked
    );
    let logged_out = http
        .post(format!("{base_url}/v1/mobile/sessions/ses-1/prompt"))
        .bearer_auth(&latest_access)
        .json(&prompt_body)
        .send()
        .await
        .expect("logged out prompt");
    assert_eq!(logged_out.status(), 401);

    let attempts = (0..20).map(|_| {
        http.post(format!("{base_url}/v1/mobile/auth/login"))
            .json(&json!({
                "email": "mobile@example.test",
                "password": "wrong-password",
                "deviceName": "Phone",
                "platform": "ios",
                "appVersion": "1.0.0"
            }))
            .send()
    });
    let responses = futures_util::future::join_all(attempts).await;
    assert!(
        responses
            .iter()
            .any(|response| { response.as_ref().expect("rate limit response").status() == 429 })
    );

    drop(connector);
    drop(second_connector);
    prompts.shutdown().await;
    server.abort();
    database.close().await;
    test.cleanup().await;
}

async fn next_value(
    connector: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), connector.next())
        .await
        .expect("command timeout")
        .expect("command")
        .expect("command websocket");
    let Message::Text(text) = message else {
        panic!("expected text command");
    };
    serde_json::from_str(text.as_str()).expect("command JSON")
}

async fn seed_fixtures(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id, email, display_name, password_hash, role, status, created_at, updated_at)
         VALUES ('usr-mobile', 'mobile@example.test', 'Mobile', $1, 'member', 'active', now(), now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("seed user");
    sqlx::query(
        r#"INSERT INTO devices
         (id, device_name, fingerprint, connector_version, owner_user_id, status,
          workspaces, scopes, device_token_hash, created_at, updated_at)
         VALUES ('dev-http', 'HTTP', 'fingerprint', '0.3.3', 'usr-mobile', 'offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"},{"id":"ws-2","name":"Workspace Two","path":"/workspace-two"}]'::jsonb,
                 '["read","prompt","cancel"]'::jsonb, $1, now(), now())"#,
    )
    .bind(device_token_hash("dct-http"))
    .execute(database.pool())
    .await
    .expect("seed device");
}

#[tokio::test]
async fn message_content_relays_over_pg_grants_and_fails_closed_on_revocation() {
    use tokio::sync::{mpsc, oneshot};

    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    seed_fixtures(&database).await;
    let hub = ConnectorHub::new();
    let events = RevocationRegistry::new();
    let mobile_store = PgMobileAuthStore::new(database.clone());
    let auth = MobileAuthService::new(Arc::new(mobile_store.clone()));
    let devices = Arc::new(PgDeviceStore::new(database.clone()));
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let prompts = PromptService::new(
        DurableCommandService::with_provider(idempotency.clone(), transports.clone()),
        access.clone(),
    );
    let revoker =
        PgMobileSessionRevoker::new(mobile_store, prompts.revocation_gate(), events.clone());
    let attachments = AttachmentService::new(
        Arc::new(PgAttachmentStore::new(database.clone())),
        access.clone(),
        access.clone(),
        devices.clone(),
        transports,
        EventHub::new(),
        PathBuf::from("/unused-message-content-attachments"),
        "off",
    );
    let sessions = MobileSessionService::new(
        hub.clone(),
        devices.clone(),
        access,
        prompts.clone(),
        attachments,
        idempotency,
    );
    let app = connector_router(devices, hub.clone())
        .merge(mobile_router_with_revoker(
            auth.clone(),
            prompts.clone(),
            Arc::new(revoker),
        ))
        .merge(sessions.router(auth));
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
    let mut connector_request = format!("ws://{address}/v1/connector/ws")
        .into_client_request()
        .expect("request");
    connector_request.headers_mut().insert(
        "Authorization",
        "Bearer dct-http".parse().expect("authorization"),
    );
    let (mut connector, _) = connect_async(connector_request).await.expect("connector");

    // Bridge WS commands to the test body over channels so each HTTP call can
    // inspect/mutate PG before choosing the Connector response.
    let (tx, mut rx) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Value>)>();
    let ws_task = tokio::spawn(async move {
        while let Some(frame) = connector.next().await {
            let frame = frame.expect("ws frame");
            let Message::Text(text) = frame else { continue };
            let command: Value = serde_json::from_str(text.as_str()).expect("command json");
            let request_id = command["requestId"].clone();
            let (reply_tx, reply_rx) = oneshot::channel::<Value>();
            if tx.send((command, reply_tx)).is_err() {
                break;
            }
            let Ok(reply) = reply_rx.await else { break };
            // Replies from tests are full inner payloads unless wrapped with "__error".
            let envelope = if let Some(err) = reply.get("__error") {
                json!({"v": 1, "type": "error", "requestId": request_id, "error": err})
            } else {
                json!({"v": 1, "type": "result", "requestId": request_id, "result": reply})
            };
            if connector
                .send(Message::Text(envelope.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    });

    let http = reqwest::Client::new();
    let base_url = format!("http://{address}");
    let login = http
        .post(format!("{base_url}/v1/mobile/auth/login"))
        .json(&json!({
            "email": "mobile@example.test",
            "password": "correct-password",
            "deviceName": "Content Phone",
            "platform": "ios",
            "appVersion": "1.0.0"
        }))
        .send()
        .await
        .expect("login response");
    assert_eq!(login.status(), 200);
    let login: Value = login.json().await.expect("login json");
    let token = login["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned();

    let url = |query: &str| {
        format!(
            "{base_url}/v1/mobile/sessions/ses-1/message-content?deviceId=dev-http&workspaceId=ws-1&{query}"
        )
    };
    let ok_slice = json!({
        "sessionId": "ses-1", "seq": 42, "offsetBytes": 0, "nextOffsetBytes": 9,
        "fullBytes": 9, "done": true, "text": "中文abc",
    });

    // 1. Valid first slice with default offset/limit forwarded as exact params.
    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=42");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (command, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command channel");
    assert_eq!(command["method"], "session.message.fetch");
    assert_eq!(
        command["params"],
        json!({
            "sessionId": "ses-1", "workspaceId": "ws-1", "seq": 42,
            "offsetBytes": 0, "limitBytes": 32_768,
        })
    );
    assert!(command["params"].get("deviceId").is_none());
    reply.send(ok_slice.clone()).expect("reply slice");
    let response = pending.await.expect("http task");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.expect("slice json"),
        ok_slice
    );

    // 2. Sequential multi-chunk offsets round-trip.
    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=42&offsetBytes=9&limitBytes=1024");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (command, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command channel");
    assert_eq!(command["params"]["offsetBytes"], json!(9));
    assert_eq!(command["params"]["limitBytes"], json!(1024));
    reply
        .send(json!({
            "sessionId": "ses-1", "seq": 42, "offsetBytes": 9, "nextOffsetBytes": 13,
            "fullBytes": 13, "done": true, "text": "defg",
        }))
        .expect("reply");
    assert_eq!(pending.await.expect("http task").status(), 200);

    // 3. Invalid query / unauthenticated requests never emit a WS command.
    for query in [
        "seq=42&unknown=1",
        "seq=-1",
        "seq=1.5",
        "limitBytes=100&seq=42",
        "seq=9007199254740992",
    ] {
        let response = http
            .get(url(query))
            .bearer_auth(&token)
            .send()
            .await
            .expect("invalid request");
        assert_eq!(response.status(), 400, "{query}");
    }
    assert_eq!(
        http.get(url("seq=42"))
            .send()
            .await
            .expect("no auth")
            .status(),
        401
    );
    assert!(
        rx.try_recv().is_err(),
        "rejected requests must not reach Connector"
    );

    // 4. Revocation DURING the RPC must block the response body after RPC completes.
    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=44");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (command, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command channel");
    assert_eq!(command["method"], "session.message.fetch");
    sqlx::query(
        "UPDATE devices SET scopes = '[\"prompt\",\"cancel\"]'::jsonb WHERE id = 'dev-http'",
    )
    .execute(database.pool())
    .await
    .expect("revoke read scope");
    reply
        .send(json!({
            "sessionId": "ses-1", "seq": 44, "offsetBytes": 0, "nextOffsetBytes": 12,
            "fullBytes": 12, "done": true, "text": "SECRET-BODY!",
        }))
        .expect("reply during revocation");
    let response = pending.await.expect("http task");
    assert_eq!(response.status(), 403);
    let body = response.text().await.expect("body");
    assert!(
        !body.contains("SECRET-BODY"),
        "revoked response must not leak text: {body}"
    );

    // Still revoked: pre-RPC check rejects without touching Connector WS.
    assert_eq!(
        http.get(url("seq=44"))
            .bearer_auth(&token)
            .send()
            .await
            .expect("after revocation")
            .status(),
        403
    );
    assert!(
        rx.try_recv().is_err(),
        "revoked request must not reach Connector"
    );

    // Restore read grant for error-mapping checks.
    sqlx::query(
        "UPDATE devices SET scopes = '[\"read\",\"prompt\",\"cancel\"]'::jsonb WHERE id = 'dev-http'",
    )
    .execute(database.pool())
    .await
    .expect("restore read scope");

    // 5. Inconsistent Connector slices fail closed with 500.
    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=45");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (_, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command");
    reply
        .send(json!({
            "sessionId": "ses-1", "seq": 45, "offsetBytes": 0, "nextOffsetBytes": 3,
            "fullBytes": 20, "done": false, "text": "ab",
        }))
        .expect("bad slice");
    assert_eq!(pending.await.expect("http task").status(), 500);

    // 6. Legacy Connector method_not_found -> 502 method_not_supported; scope error -> 403.
    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=46");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (_, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command");
    reply.send(json!({
        "__error": {"code": "method_not_found", "message": "Unsupported method", "retryable": false}
    })).expect("error frame");
    let response = pending.await.expect("http task");
    assert_eq!(response.status(), 502);
    assert_eq!(
        response.json::<Value>().await.expect("error json")["error"]["code"],
        json!("method_not_supported")
    );

    let pending = tokio::spawn({
        let http = http.clone();
        let token = token.clone();
        let target = url("seq=47");
        async move {
            http.get(target)
                .bearer_auth(token)
                .send()
                .await
                .expect("send")
        }
    });
    let (_, reply) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .expect("command timeout")
        .expect("command");
    reply.send(json!({
        "__error": {"code": "workspace_mismatch", "message": "Session not in workspace", "retryable": false}
    })).expect("error frame");
    let response = pending.await.expect("http task");
    assert_eq!(response.status(), 403);

    ws_task.abort();
    server.abort();
    test.cleanup().await;
}
