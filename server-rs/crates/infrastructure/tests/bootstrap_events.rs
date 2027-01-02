use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router_with_events},
    event_hub::EventHub,
    events::FollowService,
};
use dsh_connect_app::{
    MobileAuthService, MobileLoginInput, MobilePlatform, RevocationRegistry, device_token_hash,
};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore, mobile_auth::PgMobileAuthStore, postgres::PgDatabase,
    prompt::PgPromptAuthorizer,
};
use dsh_connect_protocol::EventFrame;
use futures_util::{SinkExt, StreamExt};
use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    task::JoinHandle,
    time::{Instant, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const BOOTSTRAP_TOKEN: &str = "bootstrap-events-secret";
const DEVICE_TOKEN: &str = "dct-events";
const DEVICE_ID: &str = "dev-events";

struct Harness {
    address: std::net::SocketAddr,
    database: PgDatabase,
    test: TestDatabase,
    follow: FollowService,
    revocations: RevocationRegistry,
    auth: MobileAuthService,
    server: JoinHandle<()>,
}

impl Harness {
    async fn start() -> Option<Self> {
        let base = configured_postgres()?;
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate");
        seed(&database).await;

        let hub = ConnectorHub::new();
        let revocations = RevocationRegistry::new();
        let follow = FollowService::new(
            hub.clone(),
            EventHub::new(),
            Arc::new(PgPromptAuthorizer::new(database.clone())),
            revocations.clone(),
        );
        let auth = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(database.clone())));
        let devices = Arc::new(PgDeviceStore::new(database.clone()));
        let app = connector_router_with_events(devices.clone(), hub, follow.event_hub())
            .merge(follow.bootstrap_router(devices, SecretString::from(BOOTSTRAP_TOKEN)))
            .merge(follow.router(auth.clone()));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("server");
        });
        Some(Self {
            address,
            database,
            test,
            follow,
            revocations,
            auth,
            server,
        })
    }

    fn ws_base(&self) -> String {
        format!("ws://{}", self.address)
    }

    fn http_base(&self) -> String {
        format!("http://{}", self.address)
    }

    async fn connect_connector(&self) -> Client {
        ws_connect(&self.ws_base(), "/v1/connector/ws", Some(DEVICE_TOKEN))
            .await
            .expect("connector websocket")
    }

    async fn connect_bootstrap(&self, query: &str) -> Client {
        ws_connect(
            &self.ws_base(),
            &format!("/v1/events/ws?{query}"),
            Some(BOOTSTRAP_TOKEN),
        )
        .await
        .expect("bootstrap websocket")
    }

    async fn shutdown(self) {
        self.follow.shutdown().await;
        self.server.abort();
        self.database.close().await;
        self.test.cleanup().await;
    }
}

#[tokio::test]
async fn bootstrap_follow_is_compact_false_ordered_and_forwards_raw_tool_events() {
    let Some(env) = Harness::start().await else {
        return;
    };
    // Closing the revocation registry and having zero entries must not affect
    // Bootstrap streams: they have no RevocationRegistry identity requirement.
    env.revocations.close_all();
    let mut connector = env.connect_connector().await;
    let mut stream = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1&cursor=cursor-42&timeoutMs=2500")
        .await;

    let follow = next_json(&mut connector).await;
    assert_eq!(follow["method"], "session.follow");
    assert_eq!(follow["params"]["stream"], true);
    assert_eq!(follow["params"]["compact"], false);
    assert_eq!(follow["params"]["sessionId"], "ses-1");
    assert_eq!(follow["params"]["cursor"], "cursor-42");
    assert_eq!(follow["timeoutMs"], 2500);
    assert!(follow["params"].get("workspaceId").is_none());
    let follow_id = follow["params"]["followId"]
        .as_str()
        .expect("follow id")
        .to_owned();
    assert!(!follow_id.is_empty());
    let wire_id = follow["requestId"].as_str().expect("wire id").to_owned();

    // A live raw tool event arrives before the opening snapshot completes.
    send_event(
        &mut connector,
        "ses-1",
        "evt-early-tool",
        10,
        "session.event",
        json!({"type": "tool/start", "name": "bash", "input": {"command": "printf hi"}}),
    )
    .await;
    send_result(
        &mut connector,
        &wire_id,
        json!({
            "sessionId": "ses-1",
            "events": [{"seq": 9, "type": "turn/start"}],
            "messages": [{"role": "assistant", "content": "opening-body"}],
        }),
    )
    .await;

    // follow.result must be the first frame even though a live event was buffered first.
    let opening = next_json(&mut stream).await;
    assert_eq!(opening["v"], 1);
    assert_eq!(opening["type"], "follow.result");
    assert_eq!(opening["requestId"], wire_id);
    assert_eq!(opening["result"]["sessionId"], "ses-1");
    assert_eq!(opening["result"]["events"][0]["seq"], 9);
    assert_eq!(
        opening["result"]["messages"][0]["content"],
        json!("opening-body")
    );

    let early = next_json(&mut stream).await;
    assert_eq!(early["type"], "event");
    assert_eq!(early["eventId"], "evt-early-tool");
    assert_eq!(early["seq"], 10);
    assert_eq!(early["kind"], "session.event");
    assert_eq!(early["data"]["type"], "tool/start");
    assert_eq!(early["data"]["name"], "bash");

    // Tool and non-mobile event kinds must be forwarded verbatim without mobile_event_allowed.
    send_event(
        &mut connector,
        "ses-1",
        "evt-tool-call",
        11,
        "session.event",
        json!({"type": "tool/call", "toolCallId": "call-1", "arguments": {"path": "/tmp/a"}}),
    )
    .await;
    send_event(
        &mut connector,
        "ses-1",
        "evt-tool-result",
        12,
        "session.event",
        json!({"type": "tool/result", "toolCallId": "call-1", "content": [{"type": "text", "text": "raw-bytes"}]}),
    )
    .await;
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": "evt-custom",
                "deviceId": DEVICE_ID,
                "sessionId": "ses-1",
                "kind": "connector.debug",
                "occurredAt": "2026-01-01T00:00:00Z",
                "data": {"opaque": [1, 2, 3], "flag": true},
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("custom event");

    let tool_call = next_json(&mut stream).await;
    assert_eq!(tool_call["eventId"], "evt-tool-call");
    assert_eq!(tool_call["seq"], 11);
    assert_eq!(tool_call["data"]["type"], "tool/call");
    assert_eq!(tool_call["data"]["arguments"]["path"], json!("/tmp/a"));

    let tool_result = next_json(&mut stream).await;
    assert_eq!(tool_result["eventId"], "evt-tool-result");
    assert_eq!(tool_result["seq"], 12);
    assert_eq!(
        tool_result["data"]["content"][0]["text"],
        json!("raw-bytes")
    );

    let custom = next_json(&mut stream).await;
    assert_eq!(custom["eventId"], "evt-custom");
    assert_eq!(custom["kind"], "connector.debug");
    assert!(custom.get("seq").is_none());
    assert_eq!(custom["data"], json!({"opaque": [1, 2, 3], "flag": true}));

    assert!(env.revocations.is_empty());

    // Clean client disconnect triggers exact unfollow on the original connector with its followId.
    stream.close(None).await.expect("close bootstrap ws");
    let unfollow = next_json(&mut connector).await;
    assert_eq!(unfollow["method"], "session.unfollow");
    assert_eq!(unfollow["params"]["sessionId"], "ses-1");
    assert_eq!(unfollow["params"]["followId"], follow_id);
    let unfollow_request_id = unfollow["requestId"].as_str().expect("unfollow wire id");
    assert!(unfollow_request_id.starts_with("req_unfollow_"));
    send_result(
        &mut connector,
        unfollow_request_id,
        json!({"unfollowed": true}),
    )
    .await;

    connector.close(None).await.ok();
    env.shutdown().await;
}

#[tokio::test]
async fn bootstrap_auth_and_strict_query_errors_are_v1_json_before_upgrade() {
    let Some(env) = Harness::start().await else {
        return;
    };
    let mut connector = env.connect_connector().await;
    let mobile = env
        .auth
        .login(MobileLoginInput {
            email: "events@example.test".to_owned(),
            password: "correct-password".to_owned(),
            device_name: "Phone".to_owned(),
            platform: MobilePlatform::Ios,
            app_version: "1.0.0".to_owned(),
        })
        .await
        .expect("mobile login");

    let valid_query = "deviceId=dev-events&sessionId=ses-1";

    // Missing header, query accessToken, wrong token, non-Bearer scheme and Mobile token -> 401 v1 JSON.
    expect_ws_reject(
        &env.ws_base(),
        &format!("/v1/events/ws?{valid_query}"),
        None,
        401,
        "unauthorized",
    )
    .await;
    expect_ws_reject(
        &env.ws_base(),
        &format!("/v1/events/ws?{valid_query}&accessToken={BOOTSTRAP_TOKEN}"),
        None,
        401,
        "unauthorized",
    )
    .await;
    expect_ws_reject(
        &env.ws_base(),
        &format!("/v1/events/ws?{valid_query}&accessToken={BOOTSTRAP_TOKEN}"),
        Some("wrong-token"),
        401,
        "unauthorized",
    )
    .await;
    expect_ws_reject(
        &env.ws_base(),
        &format!("/v1/events/ws?{valid_query}"),
        Some(&mobile.access_token),
        401,
        "unauthorized",
    )
    .await;

    // Plain HTTP requests (no WebSocket upgrade headers) must also get v1 JSON errors.
    http_expect_error(
        &format!(
            "{}/v1/events/ws?{valid_query}&accessToken={BOOTSTRAP_TOKEN}",
            env.http_base()
        ),
        None,
        401,
        "unauthorized",
    )
    .await;
    http_expect_error(
        &format!("{}/v1/events/ws?{valid_query}", env.http_base()),
        Some(BOOTSTRAP_TOKEN),
        400,
        "invalid_request",
    )
    .await;

    // Non-Bearer Authorization header.
    let mut basic_request = format!("{}/v1/events/ws?{valid_query}", env.ws_base())
        .into_client_request()
        .expect("request");
    basic_request.headers_mut().insert(
        "Authorization",
        "Basic Zm9vOmJhcg==".parse().expect("header value"),
    );
    let basic_error = connect_async(basic_request)
        .await
        .expect_err("basic rejected");
    let tungstenite::Error::Http(basic_response) = basic_error else {
        panic!("expected HTTP error for Basic auth");
    };
    assert_eq!(basic_response.status().as_u16(), 401);

    // Strict deviceId/sessionId/cursor validation.
    let long_id = "x".repeat(129);
    let long_cursor = "c".repeat(4097);
    for query in [
        "sessionId=ses-1".to_owned(),
        "deviceId=dev-events".to_owned(),
        "deviceId=&sessionId=ses-1".to_owned(),
        "deviceId=dev-events&sessionId=".to_owned(),
        format!("deviceId={long_id}&sessionId=ses-1"),
        format!("deviceId=dev-events&sessionId={long_id}"),
        "deviceId=dev%0Aevents&sessionId=ses-1".to_owned(),
        format!("deviceId=dev-events&sessionId=ses-1&cursor={long_cursor}"),
    ] {
        expect_ws_reject(
            &env.ws_base(),
            &format!("/v1/events/ws?{query}"),
            Some(BOOTSTRAP_TOKEN),
            400,
            "invalid_request",
        )
        .await;
    }

    // Strict timeoutMs validation (1..=120000 integer only).
    for timeout_ms in [
        "0",
        "-1",
        "120001",
        "abc",
        "1.5",
        "+5",
        "%205",
        "5%20",
        "999999999999999999999",
        "0x10",
    ] {
        http_expect_error(
            &format!(
                "{}/v1/events/ws?{valid_query}&timeoutMs={timeout_ms}",
                env.http_base()
            ),
            Some(BOOTSTRAP_TOKEN),
            400,
            "invalid_request",
        )
        .await;
    }

    // A short timeoutMs actually bounds the in-flight session.follow command.
    let mut short_stream = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1&timeoutMs=150")
        .await;
    let short_follow = next_json(&mut connector).await;
    assert_eq!(short_follow["method"], "session.follow");
    assert_eq!(short_follow["params"]["compact"], false);
    assert_eq!(short_follow["timeoutMs"], 150);
    assert_eq!(short_follow["params"].get("cursor"), None);
    let timeout_error = next_json(&mut short_stream).await;
    assert_eq!(timeout_error["type"], "error");
    assert_eq!(timeout_error["error"]["code"], "command_timeout");
    let short_unfollow = next_json(&mut connector).await;
    assert_eq!(short_unfollow["method"], "session.unfollow");
    assert_eq!(
        short_unfollow["params"]["followId"],
        short_follow["params"]["followId"]
    );
    let short_unfollow_wire = short_unfollow["requestId"].as_str().expect("unfollow id");
    send_result(
        &mut connector,
        short_unfollow_wire,
        json!({"unfollowed": true}),
    )
    .await;
    short_stream.close(None).await.ok();

    // Default timeoutMs is 15000 ms (15s) and upper bound 120000 is accepted; workspaceId is not needed.
    let mut default_stream = env.connect_bootstrap(valid_query).await;
    let default_follow = next_json(&mut connector).await;
    assert_eq!(default_follow["timeoutMs"], 15_000);
    assert_eq!(default_follow["params"]["compact"], false);
    let default_follow_id = default_follow["params"]["followId"]
        .as_str()
        .expect("follow id")
        .to_owned();
    send_result(
        &mut connector,
        default_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-1", "events": [], "messages": []}),
    )
    .await;
    let opening = next_json(&mut default_stream).await;
    assert_eq!(opening["type"], "follow.result");
    assert_eq!(opening["result"]["sessionId"], "ses-1");
    default_stream.close(None).await.ok();
    let default_unfollow = next_json(&mut connector).await;
    assert_eq!(default_unfollow["method"], "session.unfollow");
    assert_eq!(default_unfollow["params"]["followId"], default_follow_id);
    send_result(
        &mut connector,
        default_unfollow["requestId"]
            .as_str()
            .expect("unfollow wire"),
        json!({"unfollowed": true}),
    )
    .await;

    let mut max_stream = env
        .connect_bootstrap(
            "deviceId=dev-events&sessionId=ses-1&timeoutMs=120000&workspaceId=ignored-ws",
        )
        .await;
    let max_follow = next_json(&mut connector).await;
    assert_eq!(max_follow["timeoutMs"], 120_000);
    send_result(
        &mut connector,
        max_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-1"}),
    )
    .await;
    let opening = next_json(&mut max_stream).await;
    assert_eq!(opening["type"], "follow.result");
    max_stream.close(None).await.ok();
    let max_unfollow = next_json(&mut connector).await;
    assert_eq!(max_unfollow["method"], "session.unfollow");
    assert_eq!(
        max_unfollow["params"]["followId"],
        max_follow["params"]["followId"]
    );
    send_result(
        &mut connector,
        max_unfollow["requestId"].as_str().expect("unfollow wire"),
        json!({"unfollowed": true}),
    )
    .await;

    // Lower bound timeoutMs=1 also passes strict validation and completes upgrade.
    let mut min_stream = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1&timeoutMs=1")
        .await;
    min_stream.close(None).await.ok();

    connector.close(None).await.ok();
    env.shutdown().await;
}

#[tokio::test]
async fn bootstrap_supersede_slow_consumer_and_reconnect_unfollow_are_exact() {
    let Some(env) = Harness::start().await else {
        return;
    };
    let mut connector = env.connect_connector().await;

    // First follower on (dev-events, ses-1).
    let mut first = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1&cursor=42")
        .await;
    let first_follow = next_json(&mut connector).await;
    assert_eq!(first_follow["params"]["compact"], false);
    let first_follow_id = first_follow["params"]["followId"]
        .as_str()
        .expect("follow id")
        .to_owned();
    send_result(
        &mut connector,
        first_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-1", "events": [], "messages": []}),
    )
    .await;
    assert_eq!(next_json(&mut first).await["type"], "follow.result");

    // Second follower on the same (deviceId, sessionId) supersedes the first.
    let mut second = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1&cursor=99")
        .await;
    let superseded = next_json(&mut first).await;
    assert_eq!(superseded["type"], "error");
    assert_eq!(superseded["error"]["code"], "follow_superseded");
    assert_eq!(superseded["error"]["retryable"], false);

    // Collect replacement follow and old cleanup unfollow in either arrival order.
    let mut second_follow_id = None;
    let mut old_unfollow_seen = false;
    for _ in 0..2 {
        let command = next_json(&mut connector).await;
        let wire = command["requestId"].as_str().expect("wire id").to_owned();
        match command["method"].as_str().expect("method") {
            "session.follow" => {
                assert_eq!(command["params"]["cursor"], "99");
                assert_eq!(command["params"]["compact"], false);
                let id = command["params"]["followId"]
                    .as_str()
                    .expect("second follow id")
                    .to_owned();
                assert_ne!(id, first_follow_id);
                second_follow_id = Some(id);
            }
            "session.unfollow" => {
                assert_eq!(command["params"]["sessionId"], "ses-1");
                assert_eq!(command["params"]["followId"], first_follow_id);
                old_unfollow_seen = true;
            }
            other => panic!("unexpected command {other}"),
        }
        send_result(&mut connector, &wire, json!({"ok": true})).await;
    }
    assert!(old_unfollow_seen);
    let second_follow_id = second_follow_id.expect("second follow id");
    assert_eq!(next_json(&mut second).await["type"], "follow.result");

    // A third follower on another session of the same device does NOT supersede ses-1.
    let mut other_session = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-2")
        .await;
    let other_follow = next_json(&mut connector).await;
    let other_follow_id = other_follow["params"]["followId"]
        .as_str()
        .expect("other follow id")
        .to_owned();
    send_result(
        &mut connector,
        other_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-2"}),
    )
    .await;
    assert_eq!(next_json(&mut other_session).await["type"], "follow.result");

    send_event(
        &mut connector,
        "ses-1",
        "evt-s1",
        1,
        "assistant.stream",
        json!({"t": 1}),
    )
    .await;
    assert_eq!(next_json(&mut second).await["eventId"], "evt-s1");
    send_event(
        &mut connector,
        "ses-2",
        "evt-s2",
        1,
        "assistant.stream",
        json!({"t": 2}),
    )
    .await;
    assert_eq!(next_json(&mut other_session).await["eventId"], "evt-s2");

    // Closing second only unfollows second's exact followId; other_session stays alive.
    second.close(None).await.ok();
    let second_unfollow = next_json(&mut connector).await;
    assert_eq!(second_unfollow["method"], "session.unfollow");
    assert_eq!(second_unfollow["params"]["followId"], second_follow_id);
    assert_ne!(second_unfollow["params"]["followId"], first_follow_id);
    send_result(
        &mut connector,
        second_unfollow["requestId"].as_str().expect("wire id"),
        json!({"unfollowed": true}),
    )
    .await;
    send_event(
        &mut connector,
        "ses-2",
        "evt-s2-after",
        2,
        "assistant.stream",
        json!({"t": 3}),
    )
    .await;
    assert_eq!(
        next_json(&mut other_session).await["eventId"],
        "evt-s2-after"
    );
    other_session.close(None).await.ok();
    let other_unfollow = next_json(&mut connector).await;
    assert_eq!(other_unfollow["method"], "session.unfollow");
    assert_eq!(other_unfollow["params"]["followId"], other_follow_id);
    send_result(
        &mut connector,
        other_unfollow["requestId"].as_str().expect("wire id"),
        json!({"unfollowed": true}),
    )
    .await;

    // Bounded slow consumer: exceed EventHub buffer (64) while follow is still in flight.
    let mut slow_client = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-slow")
        .await;
    let slow_follow = next_json(&mut connector).await;
    assert_eq!(slow_follow["params"]["sessionId"], "ses-slow");
    let slow_follow_id = slow_follow["params"]["followId"]
        .as_str()
        .expect("slow follow id")
        .to_owned();
    let event_hub = env.follow.event_hub();
    for seq in 0..70_u64 {
        event_hub.broadcast(slow_event(seq));
    }
    // Stream is closed and cleaned up with its own followId.
    let slow_unfollow = next_json(&mut connector).await;
    assert_eq!(slow_unfollow["method"], "session.unfollow");
    assert_eq!(slow_unfollow["params"]["sessionId"], "ses-slow");
    assert_eq!(slow_unfollow["params"]["followId"], slow_follow_id);
    send_result(
        &mut connector,
        slow_unfollow["requestId"].as_str().expect("wire id"),
        json!({"unfollowed": true}),
    )
    .await;
    assert_stream_closed(&mut slow_client).await;

    // Connector reconnect: cleanup uses original transport, never the replacement transport.
    let mut before_reconnect = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-reconnect")
        .await;
    let reconnect_follow = next_json(&mut connector).await;
    let reconnect_follow_id = reconnect_follow["params"]["followId"]
        .as_str()
        .expect("reconnect follow id")
        .to_owned();
    send_result(
        &mut connector,
        reconnect_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-reconnect"}),
    )
    .await;
    assert_eq!(
        next_json(&mut before_reconnect).await["type"],
        "follow.result"
    );

    let mut replacement_connector = env.connect_connector().await;
    let offline = next_json(&mut before_reconnect).await;
    assert_eq!(offline["type"], "error");
    assert_eq!(offline["error"]["code"], "device_offline");
    assert_stream_closed(&mut before_reconnect).await;

    // New connector must never receive the old stream's unfollow.
    let unexpected = timeout(Duration::from_millis(250), replacement_connector.next()).await;
    assert!(
        unexpected.is_err(),
        "replacement connector received stale traffic: {unexpected:?}"
    );

    let mut on_new = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-reconnect")
        .await;
    let new_follow = next_json(&mut replacement_connector).await;
    assert_eq!(new_follow["method"], "session.follow");
    let new_follow_id = new_follow["params"]["followId"]
        .as_str()
        .expect("new follow id")
        .to_owned();
    assert_ne!(new_follow_id, reconnect_follow_id);
    send_result(
        &mut replacement_connector,
        new_follow["requestId"].as_str().expect("wire id"),
        json!({"sessionId": "ses-reconnect"}),
    )
    .await;
    assert_eq!(next_json(&mut on_new).await["type"], "follow.result");
    on_new.close(None).await.ok();
    let new_unfollow = next_json(&mut replacement_connector).await;
    assert_eq!(new_unfollow["method"], "session.unfollow");
    assert_eq!(new_unfollow["params"]["followId"], new_follow_id);
    send_result(
        &mut replacement_connector,
        new_unfollow["requestId"].as_str().expect("wire id"),
        json!({"unfollowed": true}),
    )
    .await;

    connector.close(None).await.ok();
    replacement_connector.close(None).await.ok();
    env.shutdown().await;
}

async fn ws_connect(
    base: &str,
    path_query: &str,
    token: Option<&str>,
) -> Result<Client, tungstenite::Error> {
    let mut request = format!("{base}{path_query}")
        .into_client_request()
        .expect("websocket request");
    if let Some(token) = token {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}")
                .parse()
                .expect("authorization header"),
        );
    }
    connect_async(request).await.map(|(client, _)| client)
}

async fn expect_ws_reject(
    base: &str,
    path_query: &str,
    token: Option<&str>,
    expected_status: u16,
    expected_code: &str,
) {
    let error = ws_connect(base, path_query, token)
        .await
        .expect_err("expected pre-upgrade rejection");
    let tungstenite::Error::Http(response) = error else {
        panic!("expected HTTP rejection, got {error:?}");
    };
    assert_eq!(response.status().as_u16(), expected_status);
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let body = response.into_body().expect("error body");
    let value: Value = serde_json::from_slice(&body).expect("v1 JSON error body");
    assert_eq!(value["v"], 1);
    assert_eq!(value["error"]["code"], expected_code);
    assert_eq!(value["error"]["retryable"], false);
    assert!(
        value["error"]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty())
    );
}

async fn http_expect_error(
    url: &str,
    token: Option<&str>,
    expected_status: u16,
    expected_code: &str,
) -> Value {
    let client = reqwest::Client::new();
    let mut request = client.get(url).timeout(Duration::from_secs(5));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.expect("http response");
    assert_eq!(response.status().as_u16(), expected_status);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let value: Value = response.json().await.expect("json error body");
    assert_eq!(value["v"], 1);
    assert_eq!(value["error"]["code"], expected_code);
    assert_eq!(value["error"]["retryable"], false);
    value
}

async fn send_event(
    connector: &mut Client,
    session_id: &str,
    event_id: &str,
    seq: u64,
    kind: &str,
    data: Value,
) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "event",
                "eventId": event_id,
                "deviceId": DEVICE_ID,
                "sessionId": session_id,
                "seq": seq,
                "kind": kind,
                "occurredAt": "2026-01-01T00:00:00Z",
                "data": data,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send connector event");
}

#[tokio::test]
async fn bootstrap_follow_requires_desktop_read_grant() {
    let Some(env) = Harness::start().await else {
        return;
    };
    let mut connector = env.connect_connector().await;
    sqlx::query("UPDATE devices SET scopes = '[\"prompt\"]'::jsonb WHERE id = 'dev-events'")
        .execute(env.database.pool())
        .await
        .expect("remove read grant");
    let mut stream = env
        .connect_bootstrap("deviceId=dev-events&sessionId=ses-1")
        .await;
    let error = next_json(&mut stream).await;
    assert_eq!(error["type"], "error");
    assert_eq!(error["error"]["code"], "forbidden");
    assert!(
        timeout(Duration::from_millis(100), connector.next())
            .await
            .is_err(),
        "unauthorized session.follow reached Connector"
    );
    env.shutdown().await;
}

fn slow_event(seq: u64) -> EventFrame {
    EventFrame {
        v: 1,
        kind_envelope: "event".to_owned(),
        event_id: format!("slow-{seq}"),
        device_id: DEVICE_ID.to_owned(),
        session_id: "ses-slow".to_owned(),
        workspace_id: None,
        seq: Some(seq),
        kind: "session.event".to_owned(),
        occurred_at: "2026-01-01T00:00:00Z".to_owned(),
        data: serde_json::value::RawValue::from_string(
            json!({"type": "tool/result", "seq": seq}).to_string(),
        )
        .expect("raw data"),
    }
}

async fn send_result(connector: &mut Client, request_id: &str, result: Value) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": request_id,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send result");
}

async fn next_json(client: &mut Client) -> Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for JSON frame");
        let message = timeout(remaining, client.next())
            .await
            .expect("frame timeout")
            .expect("stream ended while expecting JSON")
            .expect("websocket frame");
        if let Message::Text(text) = message {
            return serde_json::from_str(text.as_str()).expect("JSON frame");
        }
    }
}

async fn assert_stream_closed(client: &mut Client) {
    let closed = timeout(Duration::from_secs(3), async {
        loop {
            match client.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "stream did not close");
}

async fn seed(database: &PgDatabase) {
    let password = bcrypt::hash("correct-password", bcrypt::DEFAULT_COST).expect("password");
    sqlx::query(
        "INSERT INTO users
         (id,email,display_name,password_hash,role,status,created_at,updated_at)
         VALUES ('usr-events','events@example.test','Events',$1,'member','active',now(),now())",
    )
    .bind(password)
    .execute(database.pool())
    .await
    .expect("user");
    sqlx::query(
        r#"INSERT INTO devices
         (id,device_name,fingerprint,connector_version,owner_user_id,status,workspaces,scopes,
          device_token_hash,created_at,updated_at)
         VALUES ('dev-events','Events','fingerprint','0.3.3','usr-events','offline',
                 '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                 '["read","prompt"]'::jsonb,$1,now(),now())"#,
    )
    .bind(device_token_hash(DEVICE_TOKEN))
    .execute(database.pool())
    .await
    .expect("device");
}
