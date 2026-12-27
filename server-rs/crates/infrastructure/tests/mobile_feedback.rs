use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use dsh_connect_adapter::{
    connector::{ConnectorHub, connector_router},
    mobile_feedback::{MOBILE_FEEDBACK_BODY_LIMIT, MobileFeedbackService, mobile_feedback_router},
};
use dsh_connect_app::{
    MobileAuthService, MobileLoginInput, MobilePlatform, MobileSession, PromptAuthorizer,
    PromptRevocationGate, device_token_hash, mobile_wire_request_id,
};
use dsh_connect_domain::RequestId;
use dsh_connect_infrastructure::{
    admin::PgAdminStore, devices::PgDeviceStore, mobile_auth::PgMobileAuthStore,
    postgres::PgDatabase, prompt::PgPromptAuthorizer,
};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde::Deserialize;
use serde_json::{Map, Value, json, value::RawValue};
use sqlx::postgres::PgConnectOptions;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Mutex as TokioMutex, OnceCell},
    task::{JoinHandle, JoinSet},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;
type WsSink = SplitSink<Client, Message>;
type WsStream = SplitStream<Client>;

const DEVICE_ID: &str = "dev-feedback";
const PROMPT_ONLY_DEVICE_ID: &str = "dev-promptonly";
const NO_PROMPT_DEVICE_ID: &str = "dev-noprompt";
const OFFLINE_DEVICE_ID: &str = "dev-offline";
const WORKSPACE_ID: &str = "ws-1";
const SESSION_ID: &str = "sess-1";
const MESSAGE_ID: &str = "assistant-1";
const OWNER_EMAIL: &str = "feedback-owner@example.test";
const MEMBER_EMAIL: &str = "feedback-member@example.test";
const PROMPT_ONLY_EMAIL: &str = "feedback-promptonly@example.test";
const READ_ONLY_EMAIL: &str = "feedback-readonly@example.test";
const PASSWORD: &str = "correct-password";
const NOTE_TEXT: &str = "遗漏了用户约束";

fn feedback_url(device_id: &str, workspace_id: &str) -> String {
    format!(
        "/v1/mobile/sessions/{SESSION_ID}/feedback?deviceId={device_id}&workspaceId={workspace_id}"
    )
}

fn message_feedback_url(device_id: &str, workspace_id: &str) -> String {
    format!(
        "/v1/mobile/sessions/{SESSION_ID}/messages/{MESSAGE_ID}/feedback?deviceId={device_id}&workspaceId={workspace_id}"
    )
}

#[tokio::test]
async fn list_put_delete_host_cas_dedup_and_no_pg_copy_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base, FixtureRouter::ServiceMethod).await;
    let connector = fixture.connect_connector("dct-feedback").await;
    let sim = spawn_host_sim(connector);
    wait_for_hub(&fixture.hub, 1).await;

    let phone = fixture.login(OWNER_EMAIL, "Feedback iPhone").await;
    let member = fixture.login(MEMBER_EMAIL, "Member Feedback iPhone").await;
    let token = phone.access_token.as_str();
    let member_token = member.access_token.as_str();

    // Initial list: params contain only sessionId and workspaceId.
    let list1 = fixture
        .get(&feedback_url(DEVICE_ID, WORKSPACE_ID), Some(token))
        .await;
    assert_ok_json(&list1);
    assert_eq!(list1.json(), json!({"items": []}));
    wait_for(|| sim.received_count() >= 1).await;
    {
        let received = sim.received();
        assert_eq!(received[0].method, "session.feedback.list");
        assert_eq!(received[0].timeout_ms, 15_000);
        assert!(received[0].request_id.starts_with("mob_"));
        assert_params_exact(
            &received[0],
            &json!({"sessionId": SESSION_ID, "workspaceId": WORKSPACE_ID}),
        );
    }

    // PUT create with explicit ifVersion=null.
    let create_body = json!({
        "requestId": "fb-put-create-1",
        "rating": "negative",
        "category": "instruction-following",
        "note": NOTE_TEXT,
        "ifVersion": null
    });
    let url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);
    let put1 = fixture.put(&url, Some(token), &create_body).await;
    assert_ok_json(&put1);
    let item: Value = put1.json();
    assert_eq!(item["messageId"], MESSAGE_ID);
    assert_eq!(item["rating"], "negative");
    assert_eq!(item["note"], NOTE_TEXT);
    assert_eq!(item["category"], "instruction-following");
    assert_eq!(item["version"], "v1");
    assert!(item["createdAt"].as_i64().is_some_and(|value| value > 0));
    assert_eq!(item["createdAt"], item["updatedAt"]);
    let wire_put1 = mobile_wire(&phone, "fb-put-create-1");
    assert_eq!(
        sim.command_for_wire(&wire_put1).map(|cmd| cmd.method),
        Some("session.feedback.put".to_owned())
    );
    assert_eq!(
        sim.params_for_wire(&wire_put1),
        Some(json!({
            "sessionId": SESSION_ID,
            "workspaceId": WORKSPACE_ID,
            "messageId": MESSAGE_ID,
            "rating": "negative",
            "category": "instruction-following",
            "note": NOTE_TEXT,
            "ifVersion": null
        }))
    );

    // Duplicate retry with identical original requestId and identical input:
    // same wire requestId, identical response, and Host is NOT executed again.
    let calls_before_retry = sim.host_calls();
    let put1_retry = fixture.put(&url, Some(token), &create_body).await;
    assert_ok_json(&put1_retry);
    assert_eq!(put1.body, put1_retry.body, "duplicate response must match");
    assert_eq!(
        sim.host_calls(),
        calls_before_retry,
        "Connector in-memory requestId cache must absorb identical retry"
    );

    // Reusing the same original requestId with different input -> 409 idempotency_conflict.
    let mut different_input = create_body.clone();
    different_input["note"] = json!("different note");
    let conflict_reuse = fixture.put(&url, Some(token), &different_input).await;
    assert_error(&conflict_reuse, 409, "idempotency_conflict");
    assert_eq!(sim.host_calls(), calls_before_retry);

    // Host CAS: another create requiring absence with a new requestId -> 409 conflict.
    let cas_create = fixture
        .put(
            &url,
            Some(token),
            &json!({"requestId": "fb-cas-other", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&cas_create, 409, "conflict");
    assert!(cas_create.json()["error"].get("current").is_none());
    assert!(cas_create.json().get("current").is_none());

    // Replace with matching observed version; omitted optionals are omitted from
    // Host params (not sent as null) and from response JSON (empty fields omitted).
    let put_replace = fixture
        .put(
            &url,
            Some(token),
            &json!({
                "requestId": "fb-put-replace",
                "rating": "positive",
                "ifVersion": "v1"
            }),
        )
        .await;
    assert_ok_json(&put_replace);
    let replaced: Value = put_replace.json();
    assert_eq!(replaced["version"], "v2");
    assert_eq!(replaced["rating"], "positive");
    assert!(replaced.get("note").is_none(), "note omitted: {replaced}");
    assert!(
        replaced.get("category").is_none(),
        "category omitted: {replaced}"
    );
    let wire_replace = mobile_wire(&phone, "fb-put-replace");
    assert_eq!(
        sim.params_for_wire(&wire_replace),
        Some(json!({
            "sessionId": SESSION_ID,
            "workspaceId": WORKSPACE_ID,
            "messageId": MESSAGE_ID,
            "rating": "positive",
            "ifVersion": "v1"
        }))
    );

    // Stale observed version -> 409 conflict from Host CAS.
    let stale = fixture
        .put(
            &url,
            Some(token),
            &json!({
                "requestId": "fb-stale",
                "rating": "negative",
                "ifVersion": "v1"
            }),
        )
        .await;
    assert_error(&stale, 409, "conflict");

    // Target and Session not-found travel over real WS and map to 404 not_found.
    let missing_message_url = format!(
        "/v1/mobile/sessions/{SESSION_ID}/messages/msg-missing/feedback?deviceId={DEVICE_ID}&workspaceId={WORKSPACE_ID}"
    );
    let missing_message = fixture
        .put(
            &missing_message_url,
            Some(token),
            &json!({"requestId": "fb-missing-msg", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&missing_message, 404, "not_found");

    let missing_session_url = format!(
        "/v1/mobile/sessions/sess-missing/feedback?deviceId={DEVICE_ID}&workspaceId={WORKSPACE_ID}"
    );
    let missing_session_list = fixture.get(&missing_session_url, Some(token)).await;
    assert_error(&missing_session_list, 404, "not_found");

    // DELETE requires string ifVersion and confirms exact {absent:true}.
    let delete_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);
    let bad_delete = fixture
        .raw_request(
            "DELETE",
            &delete_url,
            Some(token),
            r#"{"requestId":"fb-delete-null","ifVersion":null}"#,
        )
        .await;
    assert_error(&bad_delete, 400, "invalid_request");

    let deleted = fixture
        .delete(
            &delete_url,
            Some(token),
            &json!({"requestId": "fb-delete-1", "ifVersion": "v2"}),
        )
        .await;
    assert_ok_json(&deleted);
    assert_eq!(deleted.json(), json!({"absent": true}));
    assert_eq!(deleted.body, b"{\"absent\":true}\n".to_vec());
    let wire_delete = mobile_wire(&phone, "fb-delete-1");
    assert_eq!(
        sim.params_for_wire(&wire_delete),
        Some(json!({
            "sessionId": SESSION_ID,
            "workspaceId": WORKSPACE_ID,
            "messageId": MESSAGE_ID,
            "ifVersion": "v2"
        }))
    );

    // Deleting an already-absent item keeps Host absent postcondition -> 200.
    let deleted_again = fixture
        .delete(
            &delete_url,
            Some(token),
            &json!({"requestId": "fb-delete-2", "ifVersion": "v2"}),
        )
        .await;
    assert_ok_json(&deleted_again);
    assert_eq!(deleted_again.json(), json!({"absent": true}));

    // A different user reusing the same original requestId gets an isolated wire
    // namespace and never replays phone A's cached outcome.
    let member_put = fixture.put(&url, Some(member_token), &create_body).await;
    assert_ok_json(&member_put);
    assert_eq!(member_put.json()["note"], NOTE_TEXT);
    let member_wire = mobile_wire(&member, "fb-put-create-1");
    assert_ne!(member_wire, wire_put1);
    assert_eq!(
        sim.command_for_wire(&member_wire).map(|cmd| cmd.method),
        Some("session.feedback.put".to_owned())
    );

    // No feedback copy or idempotency record is written to PostgreSQL.
    let idem_count: i64 = sqlx::query_scalar("SELECT count(*) FROM idempotency_records")
        .fetch_one(fixture.database.pool())
        .await
        .expect("idempotency count");
    assert_eq!(idem_count, 0, "feedback must never write PG idempotency");

    type AuditRow = (
        String,
        Option<String>,
        String,
        Option<String>,
        Option<Vec<u8>>,
    );
    let audit_rows: Vec<AuditRow> = sqlx::query_as(
        "SELECT action, request_id, result, error_code, details FROM audit_entries
             WHERE action IN ('mobile.session.feedback.put', 'mobile.session.feedback.delete')
             ORDER BY id",
    )
    .fetch_all(fixture.database.pool())
    .await
    .expect("feedback audit rows");
    assert!(!audit_rows.is_empty(), "feedback mutations are audited");
    assert!(audit_rows.iter().any(|(action, request_id, result, _, _)| {
        action == "mobile.session.feedback.put"
            && request_id.as_deref() == Some("fb-put-create-1")
            && result == "success"
    }));
    assert!(
        audit_rows
            .iter()
            .any(|(action, request_id, result, error_code, _)| {
                action == "mobile.session.feedback.put"
                    && request_id.as_deref() == Some("fb-cas-other")
                    && result == "error"
                    && error_code.as_deref() == Some("conflict")
            })
    );
    for (action, request_id, _, _, details) in &audit_rows {
        assert!(!action.contains(NOTE_TEXT));
        if let Some(request_id) = request_id {
            assert!(
                !request_id.starts_with("mob_"),
                "audit keeps original requestId"
            );
        }
        if let Some(details) = details {
            let text = String::from_utf8_lossy(details);
            assert!(
                !text.contains(NOTE_TEXT),
                "audit details must not contain note"
            );
        }
    }

    // LIST reflects the current Host state (member's item).
    let list_after = fixture
        .get(&feedback_url(DEVICE_ID, WORKSPACE_ID), Some(token))
        .await;
    assert_ok_json(&list_after);
    let items = list_after.json()["items"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["note"], NOTE_TEXT);

    sim.abort();
    fixture.cleanup().await;
}

#[tokio::test]
async fn prompt_scope_required_without_session_list_preflight_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base, FixtureRouter::FreeFunction).await;
    let mut connector = fixture.connect_connector("dct-feedback").await;
    let mut prompt_only_connector = fixture.connect_connector("dct-promptonly").await;
    wait_for_hub(&fixture.hub, 2).await;

    // Member whose policy only grants `prompt` (not `read`) can read feedback.
    let prompt_only = fixture.login(PROMPT_ONLY_EMAIL, "Prompt Only Phone").await;
    let list_task = fixture.spawn_request(
        "GET",
        &feedback_url(DEVICE_ID, WORKSPACE_ID),
        Some(prompt_only.access_token.as_str().to_owned()),
        None,
    );
    let cmd = next_command(&mut connector).await;
    assert_eq!(cmd.method, "session.feedback.list");
    assert_params_exact(
        &cmd,
        &json!({"sessionId": SESSION_ID, "workspaceId": WORKSPACE_ID}),
    );
    respond(&mut connector, &cmd, json!({"items": []})).await;
    let reply = list_task.await.expect("prompt-only list task");
    assert_ok_json(&reply);
    assert_eq!(reply.body, b"{\"items\":[]}\n".to_vec());

    // Desktop grant with only `prompt` (no `read`) also works without preflight.
    let owner = fixture.login(OWNER_EMAIL, "Owner Phone").await;
    let owner_token = owner.access_token.as_str();
    let owner_list_task = fixture.spawn_request(
        "GET",
        &feedback_url(PROMPT_ONLY_DEVICE_ID, WORKSPACE_ID),
        Some(owner_token.to_owned()),
        None,
    );
    let cmd = next_command(&mut prompt_only_connector).await;
    assert_eq!(cmd.method, "session.feedback.list");
    respond(&mut prompt_only_connector, &cmd, json!({"items": []})).await;
    let reply = owner_list_task.await.expect("desktop prompt-only list");
    assert_ok_json(&reply);
    assert_eq!(reply.body, b"{\"items\":[]}\n".to_vec());

    // Read-only user policy is denied before any Connector frame on all 3 routes.
    let read_only = fixture.login(READ_ONLY_EMAIL, "Read Only Phone").await;
    let ro_token = read_only.access_token.as_str();
    let ro_get = fixture
        .get(&feedback_url(DEVICE_ID, WORKSPACE_ID), Some(ro_token))
        .await;
    assert_error(&ro_get, 403, "forbidden");
    let ro_put = fixture
        .put(
            &message_feedback_url(DEVICE_ID, WORKSPACE_ID),
            Some(ro_token),
            &json!({"requestId": "ro-put", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&ro_put, 403, "forbidden");
    let ro_delete = fixture
        .delete(
            &message_feedback_url(DEVICE_ID, WORKSPACE_ID),
            Some(ro_token),
            &json!({"requestId": "ro-delete", "ifVersion": "v1"}),
        )
        .await;
    assert_error(&ro_delete, 403, "forbidden");

    // Desktop without `prompt` scope is also denied before Connector even for owner.
    let np_get = fixture
        .get(
            &feedback_url(NO_PROMPT_DEVICE_ID, WORKSPACE_ID),
            Some(owner_token),
        )
        .await;
    assert_error(&np_get, 403, "forbidden");
    let np_put = fixture
        .put(
            &message_feedback_url(NO_PROMPT_DEVICE_ID, WORKSPACE_ID),
            Some(owner_token),
            &json!({"requestId": "np-put", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&np_put, 403, "forbidden");

    // Offline desktop (authorized in PG, absent from Hub) -> 503 device_offline + details.
    let offline = fixture
        .get(
            &feedback_url(OFFLINE_DEVICE_ID, WORKSPACE_ID),
            Some(owner_token),
        )
        .await;
    assert_error(&offline, 503, "device_offline");
    assert_eq!(offline.json()["error"]["retryable"], true);
    assert_eq!(offline.json()["error"]["details"]["submitted"], false);

    assert_no_frame(&mut connector).await;
    assert_no_frame(&mut prompt_only_connector).await;

    drop(connector);
    drop(prompt_only_connector);
    fixture.cleanup().await;
}

#[tokio::test]
async fn strict_dto_and_field_rules_reject_invalid_input_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base, FixtureRouter::ServiceMethod).await;
    let mut connector = fixture.connect_connector("dct-feedback").await;
    wait_for_hub(&fixture.hub, 1).await;
    let owner = fixture.login(OWNER_EMAIL, "Strict Phone").await;
    let token = owner.access_token.as_str();
    let put_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);
    let delete_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);

    let put_invalid: Vec<String> = vec![
        json!({"requestId":"r","rating":"positive","ifVersion":null,"deviceId":DEVICE_ID})
            .to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"workspaceId":WORKSPACE_ID})
            .to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"ownerId":"x"}).to_string(),
        json!({"requestId":"r","rating":"neutral","ifVersion":null}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"category":null}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"note":null}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"note":"   "}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"note":""}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"note":"\t\n"}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"note":123}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"category":"bogus"})
            .to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":null,"category":""}).to_string(),
        json!({"requestId":"r","rating":"positive"}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":1}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":""}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":"x".repeat(513)}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":"bad\0version"}).to_string(),
        json!({"requestId":"r","rating":"positive","ifVersion":true}).to_string(),
        json!({"rating":"positive","ifVersion":null}).to_string(),
        json!({"requestId":"","rating":"positive","ifVersion":null}).to_string(),
        json!({"requestId":"x".repeat(129),"rating":"positive","ifVersion":null}).to_string(),
        r#"{"requestId":"r","rating":"positive","ifVersion":null} {}"#.to_owned(),
        r#"{"requestId":"r","rating":"positive","ifVersion":null} trailing"#.to_owned(),
        "{not json".to_owned(),
    ];
    for body in &put_invalid {
        let reply = fixture
            .raw_request("PUT", &put_url, Some(token), body)
            .await;
        assert_error(&reply, 400, "invalid_request");
    }

    let delete_invalid = [
        json!({"requestId":"r","ifVersion":"v","rating":"positive"}).to_string(),
        json!({"requestId":"r","ifVersion":"v","category":"other"}).to_string(),
        json!({"requestId":"r","ifVersion":null}).to_string(),
        json!({"requestId":"r"}).to_string(),
        json!({"ifVersion":"v"}).to_string(),
        json!({"requestId":"r","ifVersion":""}).to_string(),
        json!({"requestId":"r","ifVersion":"v".repeat(513)}).to_string(),
        json!({"requestId":"r","ifVersion":1}).to_string(),
    ];
    for body in &delete_invalid {
        let reply = fixture
            .raw_request("DELETE", &delete_url, Some(token), body)
            .await;
        assert_error(&reply, 400, "invalid_request");
    }

    // Invalid query or path IDs fail locally with 400 invalid_request.
    let missing_query = fixture
        .put(
            &format!(
                "/v1/mobile/sessions/{SESSION_ID}/messages/{MESSAGE_ID}/feedback?deviceId={DEVICE_ID}"
            ),
            Some(token),
            &json!({"requestId": "q1", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&missing_query, 400, "invalid_request");
    let long_session = fixture
        .get(
            &format!(
                "/v1/mobile/sessions/{}/feedback?deviceId={DEVICE_ID}&workspaceId={WORKSPACE_ID}",
                "s".repeat(129)
            ),
            Some(token),
        )
        .await;
    assert_error(&long_session, 400, "invalid_request");
    let long_message = fixture
        .put(
            &format!(
                "/v1/mobile/sessions/{SESSION_ID}/messages/{}/feedback?deviceId={DEVICE_ID}&workspaceId={WORKSPACE_ID}",
                "m".repeat(129)
            ),
            Some(token),
            &json!({"requestId": "m1", "rating": "positive", "ifVersion": null}),
        )
        .await;
    assert_error(&long_message, 400, "invalid_request");

    // Oversized HTTP body maps to 413 payload_too_large in JSON (not plain text).
    let huge_note = "字".repeat(MOBILE_FEEDBACK_BODY_LIMIT);
    let too_large = fixture
        .put(
            &put_url,
            Some(token),
            &json!({"requestId": "big", "rating": "positive", "note": huge_note, "ifVersion": null}),
        )
        .await;
    assert_error(&too_large, 413, "payload_too_large");

    // Nothing above reached the Connector.
    assert_no_frame(&mut connector).await;

    // Unauthenticated header-only rules: missing token, query token, bad token all 401.
    let no_token = fixture
        .get(&feedback_url(DEVICE_ID, WORKSPACE_ID), None)
        .await;
    assert_error(&no_token, 401, "unauthorized");
    let query_token = fixture
        .get(
            &format!(
                "{}&accessToken={token}",
                feedback_url(DEVICE_ID, WORKSPACE_ID)
            ),
            None,
        )
        .await;
    assert_error(&query_token, 401, "unauthorized");
    let bad_token = fixture
        .put(
            &put_url,
            Some("invalid-token"),
            &json!({"requestId":"r","rating":"positive","ifVersion":null}),
        )
        .await;
    assert_error(&bad_token, 401, "unauthorized");
    assert_no_frame(&mut connector).await;

    // JSON whitespace around explicit null preserves PUT create semantics.
    let ws_null = fixture.spawn_request(
        "PUT",
        &put_url,
        Some(token.to_owned()),
        Some(
            r#"{"requestId":"fb-space-null","rating":"positive","ifVersion":   null }"#.to_owned(),
        ),
    );
    let cmd = next_command(&mut connector).await;
    assert_eq!(cmd.method, "session.feedback.put");
    assert_eq!(cmd.request_id, mobile_wire(&owner, "fb-space-null"));
    let params = params_value(&cmd);
    assert_eq!(params["ifVersion"], Value::Null);
    assert_eq!(params.as_object().map(Map::len), Some(5));
    respond(
        &mut connector,
        &cmd,
        json!({
            "messageId": MESSAGE_ID, "rating": "positive", "version": "v1",
            "createdAt": 10, "updatedAt": 10
        }),
    )
    .await;
    let reply = ws_null.await.expect("whitespace null task");
    assert_ok_json(&reply);

    drop(connector);
    fixture.cleanup().await;
}

#[tokio::test]
async fn host_error_mapping_matches_go_contract_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base, FixtureRouter::FreeFunction).await;
    let mut connector = fixture.connect_connector("dct-feedback").await;
    wait_for_hub(&fixture.hub, 1).await;
    let owner = fixture.login(OWNER_EMAIL, "Error Phone").await;
    let token = owner.access_token.as_str();
    let put_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);

    let cases = [
        ("method_not_found", false, 502, "method_not_supported"),
        ("method_not_supported", false, 502, "method_not_supported"),
        ("permission_denied", false, 403, "forbidden"),
        ("workspace_forbidden", false, 403, "forbidden"),
        ("workspace_mismatch", false, 403, "forbidden"),
        ("version-conflict", false, 409, "conflict"),
        ("conflict", false, 409, "conflict"),
        ("session-not-found", false, 404, "not_found"),
        ("target-not-found", false, 404, "not_found"),
        ("not_found", false, 404, "not_found"),
        ("note-blank", false, 400, "invalid_request"),
        ("note-too-large", false, 413, "payload_too_large"),
        ("invalid_request", false, 400, "invalid_request"),
        ("payload_too_large", false, 413, "payload_too_large"),
        ("device_offline", true, 503, "device_offline"),
        ("command_timeout", true, 504, "command_timeout"),
        ("idempotency_conflict", false, 409, "idempotency_conflict"),
    ];
    for (index, (wire_code, retryable, want_status, want_code)) in cases.iter().enumerate() {
        let request_id = format!("fb-err-{index}");
        let task = fixture.spawn_request(
            "PUT",
            &put_url,
            Some(token.to_owned()),
            Some(
                json!({"requestId": request_id, "rating": "positive", "ifVersion": null})
                    .to_string(),
            ),
        );
        let cmd = next_command(&mut connector).await;
        assert_eq!(cmd.method, "session.feedback.put");
        respond_error(
            &mut connector,
            &cmd,
            wire_code,
            "upstream failure",
            *retryable,
        )
        .await;
        let reply = task.await.expect("error mapping task");
        assert_error(&reply, *want_status, want_code);
        if *wire_code == "method_not_found" {
            assert_eq!(reply.json()["error"]["retryable"], false);
            assert_eq!(
                reply.json()["error"]["message"],
                "Connector does not support message feedback"
            );
        }
    }

    // Mapping applies to LIST and DELETE too.
    let list_task = fixture.spawn_request(
        "GET",
        &feedback_url(DEVICE_ID, WORKSPACE_ID),
        Some(token.to_owned()),
        None,
    );
    let list_cmd = next_command(&mut connector).await;
    respond_error(
        &mut connector,
        &list_cmd,
        "method_not_found",
        "old connector",
        false,
    )
    .await;
    assert_error(
        &list_task.await.expect("list task"),
        502,
        "method_not_supported",
    );

    let del_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);
    let del_task = fixture.spawn_request(
        "DELETE",
        &del_url,
        Some(token.to_owned()),
        Some(json!({"requestId": "fb-del-ver", "ifVersion": "v9"}).to_string()),
    );
    let del_cmd = next_command(&mut connector).await;
    respond_error(
        &mut connector,
        &del_cmd,
        "version-conflict",
        "cas mismatch",
        false,
    )
    .await;
    assert_error(&del_task.await.expect("delete task"), 409, "conflict");

    drop(connector);
    fixture.cleanup().await;
}

#[tokio::test]
async fn desktop_response_validation_and_inconsistency_rejection_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base, FixtureRouter::ServiceMethod).await;
    let mut connector = fixture.connect_connector("dct-feedback").await;
    wait_for_hub(&fixture.hub, 1).await;
    let owner = fixture.login(OWNER_EMAIL, "Strict Host Phone").await;
    let token = owner.access_token.as_str();
    let list_url = feedback_url(DEVICE_ID, WORKSPACE_ID);
    let put_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);
    let delete_url = message_feedback_url(DEVICE_ID, WORKSPACE_ID);

    let base_item = json!({
        "messageId": MESSAGE_ID, "rating": "positive", "version": "v1",
        "createdAt": 100, "updatedAt": 101
    });

    let mut invalid_list_results: Vec<Value> = vec![
        json!({}),
        json!({"items": null}),
        json!({"items": [], "extra": true}),
        json!({"items": "not-an-array"}),
    ];
    let mut item_with_session = base_item.clone();
    item_with_session["sessionId"] = json!(SESSION_ID);
    invalid_list_results.push(json!({"items": [item_with_session]}));
    for field_value in [
        json!({"rating": "neutral"}),
        json!({"version": ""}),
        json!({"version": "x".repeat(513)}),
        json!({"createdAt": -1}),
        json!({"updatedAt": 50, "createdAt": 100}),
        json!({"note": "   "}),
        json!({"note": "\u{00a0}"}),
        json!({"category": "not-a-category"}),
        json!({"messageId": ""}),
        json!({"messageId": "m\n1"}),
        json!({"note": 123}),
    ] {
        let mut item = base_item.clone();
        for (key, value) in field_value.as_object().expect("object") {
            item[key] = value.clone();
        }
        invalid_list_results.push(json!({"items": [item]}));
    }

    for result in invalid_list_results {
        let task = fixture.spawn_request("GET", &list_url, Some(token.to_owned()), None);
        let cmd = next_command(&mut connector).await;
        assert_eq!(cmd.method, "session.feedback.list");
        respond(&mut connector, &cmd, result).await;
        let reply = task.await.expect("invalid list task");
        assert_error(&reply, 500, "internal_error");
    }

    // PUT inconsistency matrix: (request body, Host result) -> 500 internal_error.
    let put_cases = vec![
        (
            json!({"requestId": "c1", "rating": "positive", "ifVersion": null}),
            {
                let mut item = base_item.clone();
                item["messageId"] = json!("assistant-other");
                item
            },
        ),
        (
            json!({"requestId": "c2", "rating": "positive", "ifVersion": null}),
            {
                let mut item = base_item.clone();
                item["rating"] = json!("negative");
                item
            },
        ),
        (
            json!({"requestId": "c3", "rating": "positive", "ifVersion": null}),
            {
                let mut item = base_item.clone();
                item["note"] = json!("unexpected note");
                item
            },
        ),
        (
            json!({"requestId": "c4", "rating": "positive", "ifVersion": null}),
            {
                let mut item = base_item.clone();
                item["category"] = json!("other");
                item
            },
        ),
        (
            json!({"requestId": "c5", "rating": "negative", "note": NOTE_TEXT, "category": "other", "ifVersion": "v0"}),
            {
                let mut item = base_item.clone();
                item["rating"] = json!("negative");
                item
            },
        ),
        (
            json!({"requestId": "c6", "rating": "positive", "note": "abc", "ifVersion": null}),
            {
                let mut item = base_item.clone();
                item["note"] = json!("abcd");
                item
            },
        ),
        (
            json!({"requestId": "c7", "rating": "positive", "ifVersion": null}),
            json!({"messageId": MESSAGE_ID, "rating": "positive", "version": "v1", "createdAt": 10, "updatedAt": 5}),
        ),
        (
            json!({"requestId": "c8", "rating": "positive", "ifVersion": null}),
            item_with_session_for_put(&base_item),
        ),
    ];
    for (body, result) in put_cases {
        let task = fixture.spawn_request(
            "PUT",
            &put_url,
            Some(token.to_owned()),
            Some(body.to_string()),
        );
        let cmd = next_command(&mut connector).await;
        assert_eq!(cmd.method, "session.feedback.put");
        respond(&mut connector, &cmd, result).await;
        let reply = task.await.expect("inconsistent put task");
        assert_error(&reply, 500, "internal_error");
    }

    // An omitted note in the request matches an empty note in the Host result, and
    // response serialization omits empty strings so `note` is omitted.
    let empty_note_ok = fixture.spawn_request(
        "PUT",
        &put_url,
        Some(token.to_owned()),
        Some(
            json!({"requestId": "c-empty-note", "rating": "positive", "ifVersion": null})
                .to_string(),
        ),
    );
    let cmd = next_command(&mut connector).await;
    respond(
        &mut connector,
        &cmd,
        json!({
            "messageId": MESSAGE_ID, "rating": "positive", "note": "", "category": "",
            "version": "v2", "createdAt": 100, "updatedAt": 200
        }),
    )
    .await;
    let ok_reply = empty_note_ok.await.expect("empty note put");
    assert_ok_json(&ok_reply);
    assert!(ok_reply.json().get("note").is_none());
    assert!(ok_reply.json().get("category").is_none());

    // DELETE non-confirmation responses are rejected with 500 internal_error.
    for result in [
        json!({"absent": false}),
        json!({}),
        json!({"absent": true, "extra": 1}),
        json!("absent"),
    ] {
        let task = fixture.spawn_request(
            "DELETE",
            &delete_url,
            Some(token.to_owned()),
            Some(json!({"requestId": "del-bad", "ifVersion": "v2"}).to_string()),
        );
        let cmd = next_command(&mut connector).await;
        assert_eq!(cmd.method, "session.feedback.delete");
        respond(&mut connector, &cmd, result).await;
        let reply = task.await.expect("bad delete task");
        assert_error(&reply, 500, "internal_error");
    }

    drop(connector);
    fixture.cleanup().await;
}

fn item_with_session_for_put(base: &Value) -> Value {
    let mut item = base.clone();
    item["sessionId"] = json!(SESSION_ID);
    item
}

// ---------- Fixture ----------

#[derive(Clone, Copy)]
enum FixtureRouter {
    ServiceMethod,
    FreeFunction,
}

struct Fixture {
    test: TestDatabase,
    database: PgDatabase,
    authority: String,
    base_url: String,
    http: reqwest::Client,
    auth: MobileAuthService,
    hub: ConnectorHub,
    server: JoinHandle<()>,
}

impl Fixture {
    async fn start(base: PgConnectOptions, mode: FixtureRouter) -> Self {
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate");
        seed(&database).await;

        let hub = ConnectorHub::new();
        let gate = PromptRevocationGate::new();
        let auth = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(database.clone())));
        let authorizer: Arc<PgPromptAuthorizer> =
            Arc::new(PgPromptAuthorizer::new(database.clone()));
        let service = MobileFeedbackService::new(
            hub.clone(),
            authorizer.clone() as Arc<dyn PromptAuthorizer>,
            gate.clone(),
        )
        .with_audit_store(Arc::new(PgAdminStore::new(database.clone())));

        let feedback_router = match mode {
            FixtureRouter::ServiceMethod => service.router(auth.clone()),
            FixtureRouter::FreeFunction => mobile_feedback_router(
                hub.clone(),
                authorizer as Arc<dyn PromptAuthorizer>,
                gate,
                auth.clone(),
            ),
        };
        let app = connector_router(Arc::new(PgDeviceStore::new(database.clone())), hub.clone())
            .merge(feedback_router);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("local address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("HTTP server");
        });
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("HTTP client");
        Self {
            test,
            database,
            authority: address.to_string(),
            base_url: format!("http://{address}"),
            http,
            auth,
            hub,
            server,
        }
    }

    async fn connect_connector(&self, token: &str) -> Client {
        let mut request = format!("ws://{}/v1/connector/ws", self.authority)
            .into_client_request()
            .expect("connector request");
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}").parse().expect("auth header"),
        );
        let (client, _) = connect_async(request).await.expect("connector websocket");
        client
    }

    async fn login(&self, email: &str, device_name: &str) -> MobileSession {
        self.auth
            .login(MobileLoginInput {
                email: email.to_owned(),
                password: PASSWORD.to_owned(),
                device_name: device_name.to_owned(),
                platform: MobilePlatform::Ios,
                app_version: "1.0.0".to_owned(),
            })
            .await
            .expect("real MobileAuthService login")
    }

    async fn get(&self, path: &str, token: Option<&str>) -> Reply {
        let mut request = self.http.get(format!("{}{path}", self.base_url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        reply(request.send().await.expect("HTTP GET")).await
    }

    async fn put(&self, path: &str, token: Option<&str>, body: &Value) -> Reply {
        self.raw_request("PUT", path, token, &body.to_string())
            .await
    }

    async fn delete(&self, path: &str, token: Option<&str>, body: &Value) -> Reply {
        self.raw_request("DELETE", path, token, &body.to_string())
            .await
    }

    async fn raw_request(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        raw_body: &str,
    ) -> Reply {
        let mut request = self
            .http
            .request(
                reqwest::Method::from_bytes(method.as_bytes()).expect("method"),
                format!("{}{path}", self.base_url),
            )
            .header("content-type", "application/json")
            .body(raw_body.to_owned());
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        reply(request.send().await.expect("HTTP request")).await
    }

    fn spawn_request(
        &self,
        method: &str,
        path: &str,
        token: Option<String>,
        raw_body: Option<String>,
    ) -> JoinHandle<Reply> {
        let http = self.http.clone();
        let url = format!("{}{path}", self.base_url);
        let method = reqwest::Method::from_bytes(method.as_bytes()).expect("method");
        tokio::spawn(async move {
            let mut request = http.request(method, url);
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
            if let Some(body) = raw_body {
                request = request
                    .header("content-type", "application/json")
                    .body(body);
            }
            reply(request.send().await.expect("HTTP request")).await
        })
    }

    async fn cleanup(self) {
        self.hub.close_all().await;
        self.server.abort();
        self.database.close().await;
        self.test.cleanup().await;
    }
}

struct Reply {
    status: u16,
    content_type: Option<String>,
    cache_control: Option<String>,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("response JSON")
    }
}

async fn reply(response: reqwest::Response) -> Reply {
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let cache_control = response
        .headers()
        .get("cache-control")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response.bytes().await.expect("response body").to_vec();
    Reply {
        status,
        content_type,
        cache_control,
        body,
    }
}

fn assert_ok_json(reply: &Reply) {
    assert_eq!(
        reply.status,
        200,
        "expected 200, got body {}",
        String::from_utf8_lossy(&reply.body)
    );
    assert_eq!(reply.cache_control.as_deref(), Some("no-store"));
    assert!(
        reply
            .content_type
            .as_deref()
            .is_some_and(|value| value.starts_with("application/json")),
        "expected JSON content type, got {:?}",
        reply.content_type
    );
}

fn assert_error(reply: &Reply, status: u16, code: &str) {
    assert_eq!(
        reply.status,
        status,
        "expected HTTP {status} ({code}), got {} with body {}",
        reply.status,
        String::from_utf8_lossy(&reply.body)
    );
    assert_eq!(reply.cache_control.as_deref(), Some("no-store"));
    let body = reply.json();
    assert_eq!(body["v"], 1);
    assert_eq!(body["error"]["code"], code, "body {body}");
    assert!(body["error"]["message"].is_string());
    assert!(body["error"]["retryable"].is_boolean());
}

#[derive(Deserialize, Clone)]
struct TestCommand {
    v: u32,
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "requestId")]
    request_id: String,
    method: String,
    params: Box<RawValue>,
    #[serde(rename = "timeoutMs")]
    timeout_ms: u64,
}

fn params_value(command: &TestCommand) -> Value {
    serde_json::from_str(command.params.get()).expect("params JSON")
}

fn assert_params_exact(command: &TestCommand, expected: &Value) {
    let params = params_value(command);
    assert_eq!(&params, expected, "method {}", command.method);
    assert!(params.get("deviceId").is_none());
}

async fn next_command(client: &mut Client) -> TestCommand {
    let message = tokio::time::timeout(Duration::from_secs(3), client.next())
        .await
        .expect("Connector command timeout")
        .expect("Connector closed before command")
        .expect("Connector websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text command frame, got {message:?}");
    };
    let command: TestCommand = serde_json::from_str(text.as_str()).expect("command JSON");
    assert_eq!(command.v, 1);
    assert_eq!(command.kind, "command");
    command
}

async fn respond(connector: &mut Client, command: &TestCommand, result: Value) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "result",
                "requestId": command.request_id,
                "result": result,
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send Connector result");
}

async fn respond_error(
    connector: &mut Client,
    command: &TestCommand,
    code: &str,
    message: &str,
    retryable: bool,
) {
    connector
        .send(Message::Text(
            json!({
                "v": 1,
                "type": "error",
                "requestId": command.request_id,
                "error": {
                    "code": code,
                    "message": message,
                    "retryable": retryable,
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .expect("send Connector error");
}

async fn assert_no_frame(client: &mut Client) {
    assert!(
        tokio::time::timeout(Duration::from_millis(150), client.next())
            .await
            .is_err(),
        "expected no Connector command frame"
    );
}

fn mobile_wire(session: &MobileSession, request_id: &str) -> String {
    mobile_wire_request_id(
        Some(&session.actor.user.id),
        &RequestId::new(request_id).expect("valid request id"),
    )
}

async fn wait_for_hub(hub: &ConnectorHub, expected: usize) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while hub.len() < expected {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("hub presence timeout");
}

async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("condition timeout");
}

// ---------- Stateful Host CAS + Connector RequestCache simulator ----------

type SimReply = Result<Value, (String, String)>;
type SharedSink = Arc<TokioMutex<WsSink>>;

struct CacheSlot {
    method: String,
    params: Value,
    cell: OnceCell<SimReply>,
}

struct HostState {
    items: Vec<Value>,
    next_version: u64,
    clock: i64,
}

struct HostSimState {
    received: Mutex<Vec<TestCommand>>,
    host_calls: AtomicUsize,
}

struct HostSimHandle {
    state: Arc<HostSimState>,
    task: JoinHandle<()>,
}

impl HostSimHandle {
    fn received(&self) -> Vec<TestCommand> {
        self.state
            .received
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn received_count(&self) -> usize {
        self.state
            .received
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }

    fn host_calls(&self) -> usize {
        self.state.host_calls.load(Ordering::SeqCst)
    }

    fn command_for_wire(&self, wire: &str) -> Option<TestCommand> {
        self.received()
            .into_iter()
            .find(|cmd| cmd.request_id == wire)
    }

    fn params_for_wire(&self, wire: &str) -> Option<Value> {
        self.command_for_wire(wire).map(|cmd| params_value(&cmd))
    }

    fn abort(self) {
        self.task.abort();
    }
}

fn spawn_host_sim(client: Client) -> HostSimHandle {
    let state = Arc::new(HostSimState {
        received: Mutex::new(Vec::new()),
        host_calls: AtomicUsize::new(0),
    });
    let task = tokio::spawn(run_host_sim(client, state.clone()));
    HostSimHandle { state, task }
}

async fn run_host_sim(client: Client, state: Arc<HostSimState>) {
    let (sink, mut stream): (WsSink, WsStream) = client.split();
    let sink: SharedSink = Arc::new(TokioMutex::new(sink));
    let host = Arc::new(Mutex::new(HostState {
        items: Vec::new(),
        next_version: 1,
        clock: 1_700_000_000_000,
    }));
    let cache: Arc<Mutex<HashMap<String, Arc<CacheSlot>>>> = Arc::new(Mutex::new(HashMap::new()));
    let mut tasks = JoinSet::new();

    enum Decision {
        Shared(Arc<CacheSlot>),
        Conflict,
    }

    loop {
        tokio::select! {
            Some(_) = tasks.join_next(), if !tasks.is_empty() => {}
            message = stream.next() => {
                let Some(Ok(Message::Text(text))) = message else {
                    break;
                };
                let Ok(command) = serde_json::from_str::<TestCommand>(text.as_str()) else {
                    continue;
                };
                state
                    .received
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(command.clone());

                let params = params_value(&command);
                let decision = {
                    let mut entries = cache.lock().unwrap_or_else(PoisonError::into_inner);
                    match entries.get(&command.request_id) {
                        Some(existing)
                            if existing.method == command.method && existing.params == params =>
                        {
                            Decision::Shared(existing.clone())
                        }
                        Some(_) => Decision::Conflict,
                        None => {
                            let slot = Arc::new(CacheSlot {
                                method: command.method.clone(),
                                params,
                                cell: OnceCell::new(),
                            });
                            entries.insert(command.request_id.clone(), slot.clone());
                            Decision::Shared(slot)
                        }
                    }
                };
                let sink = sink.clone();
                let host = host.clone();
                let state = state.clone();
                match decision {
                    Decision::Conflict => {
                        tasks.spawn(async move {
                            let frame = json!({
                                "v": 1,
                                "type": "error",
                                "requestId": command.request_id,
                                "error": {
                                    "code": "idempotency_conflict",
                                    "message": "requestId was already used with a different method or params",
                                    "retryable": false,
                                }
                            });
                            let _ = sink
                                .lock()
                                .await
                                .send(Message::Text(frame.to_string().into()))
                                .await;
                        });
                    }
                    Decision::Shared(slot) => {
                        tasks.spawn(async move {
                            let reply = slot
                                .cell
                                .get_or_init(|| {
                                    execute_sim_host(&host, &state, &slot.method, &slot.params)
                                })
                                .await;
                            let frame = match reply {
                                Ok(value) => json!({
                                    "v": 1,
                                    "type": "result",
                                    "requestId": command.request_id,
                                    "result": value,
                                }),
                                Err((code, message)) => json!({
                                    "v": 1,
                                    "type": "error",
                                    "requestId": command.request_id,
                                    "error": {"code": code, "message": message, "retryable": false},
                                }),
                            };
                            let _ = sink
                                .lock()
                                .await
                                .send(Message::Text(frame.to_string().into()))
                                .await;
                        });
                    }
                }
            }
        }
    }
    tasks.abort_all();
}

async fn execute_sim_host(
    host: &Arc<Mutex<HostState>>,
    state: &Arc<HostSimState>,
    method: &str,
    params: &Value,
) -> SimReply {
    state.host_calls.fetch_add(1, Ordering::SeqCst);
    let Some(object) = params.as_object() else {
        return Err((
            "invalid_request".to_owned(),
            "params must be an object".to_owned(),
        ));
    };
    let session_id = object
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let workspace_id = object
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");

    match method {
        "session.feedback.list" => {
            if object.len() != 2 || session_id != SESSION_ID || workspace_id != WORKSPACE_ID {
                return Err(("not_found".to_owned(), "Session was not found".to_owned()));
            }
            let host = host.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(json!({"items": host.items}))
        }
        "session.feedback.put" => {
            if session_id != SESSION_ID || workspace_id != WORKSPACE_ID {
                return Err(("not_found".to_owned(), "Session was not found".to_owned()));
            }
            let message_id = object
                .get("messageId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if message_id.is_empty() || message_id == "msg-missing" {
                return Err((
                    "not_found".to_owned(),
                    "The Session or assistant message was not found".to_owned(),
                ));
            }
            let rating = object.get("rating").and_then(Value::as_str).unwrap_or("");
            if !matches!(rating, "positive" | "negative") {
                return Err(("invalid_request".to_owned(), "invalid rating".to_owned()));
            }
            let Some(if_version_value) = object.get("ifVersion") else {
                return Err((
                    "invalid_request".to_owned(),
                    "ifVersion required".to_owned(),
                ));
            };
            let if_version = match if_version_value {
                Value::Null => None,
                Value::String(value) if !value.is_empty() => Some(value.as_str()),
                _ => {
                    return Err(("invalid_request".to_owned(), "invalid ifVersion".to_owned()));
                }
            };
            let note = match object.get("note") {
                None => None,
                Some(Value::String(value)) if !value.trim().is_empty() => Some(value.as_str()),
                _ => return Err(("invalid_request".to_owned(), "invalid note".to_owned())),
            };
            let category = match object.get("category") {
                None => None,
                Some(Value::String(value)) if !value.is_empty() => Some(value.as_str()),
                _ => return Err(("invalid_request".to_owned(), "invalid category".to_owned())),
            };
            if object.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "sessionId"
                        | "workspaceId"
                        | "messageId"
                        | "rating"
                        | "category"
                        | "note"
                        | "ifVersion"
                )
            }) {
                return Err(("invalid_request".to_owned(), "unknown param".to_owned()));
            }

            let mut host = host.lock().unwrap_or_else(PoisonError::into_inner);
            let existing_index = host
                .items
                .iter()
                .position(|item| item["messageId"] == message_id);
            let cas_ok = match (existing_index, if_version) {
                (Some(index), Some(version)) => host.items[index]["version"] == version,
                (None, None) => true,
                _ => false,
            };
            if !cas_ok {
                return Err((
                    "conflict".to_owned(),
                    "Message feedback changed; reload the current version".to_owned(),
                ));
            }
            let version = format!("v{}", host.next_version);
            host.next_version += 1;
            let now = host.clock;
            host.clock += 10;
            let mut item = Map::new();
            item.insert("messageId".to_owned(), json!(message_id));
            item.insert("rating".to_owned(), json!(rating));
            if let Some(note) = note {
                item.insert("note".to_owned(), json!(note));
            }
            if let Some(category) = category {
                item.insert("category".to_owned(), json!(category));
            }
            item.insert("version".to_owned(), json!(version));
            if let Some(index) = existing_index {
                let created_at = host.items[index]["createdAt"].clone();
                item.insert("createdAt".to_owned(), created_at);
                item.insert("updatedAt".to_owned(), json!(now));
                host.items[index] = Value::Object(item.clone());
            } else {
                item.insert("createdAt".to_owned(), json!(now));
                item.insert("updatedAt".to_owned(), json!(now));
                host.items.push(Value::Object(item.clone()));
            }
            Ok(Value::Object(item))
        }
        "session.feedback.delete" => {
            if session_id != SESSION_ID || workspace_id != WORKSPACE_ID {
                return Err(("not_found".to_owned(), "Session was not found".to_owned()));
            }
            let message_id = object
                .get("messageId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(if_version) = object.get("ifVersion").and_then(Value::as_str) else {
                return Err((
                    "invalid_request".to_owned(),
                    "ifVersion string required".to_owned(),
                ));
            };
            let mut host = host.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(index) = host
                .items
                .iter()
                .position(|item| item["messageId"] == message_id)
            {
                if host.items[index]["version"] != if_version {
                    return Err((
                        "conflict".to_owned(),
                        "Message feedback changed; reload the current version".to_owned(),
                    ));
                }
                host.items.remove(index);
            }
            Ok(json!({"absent": true}))
        }
        _ => Err(("method_not_found".to_owned(), "unknown method".to_owned())),
    }
}

async fn seed(database: &PgDatabase) {
    let password_hash = bcrypt::hash(PASSWORD, bcrypt::DEFAULT_COST).expect("bcrypt hash");
    for (id, email, role) in [
        ("usr-owner", OWNER_EMAIL, "owner"),
        ("usr-member", MEMBER_EMAIL, "member"),
        ("usr-promptonly", PROMPT_ONLY_EMAIL, "member"),
        ("usr-readonly", READ_ONLY_EMAIL, "member"),
    ] {
        sqlx::query(
            "INSERT INTO users
             (id, email, display_name, password_hash, role, status, created_at, updated_at)
             VALUES ($1, $2, 'Feedback User', $3, $4, 'active', now(), now())",
        )
        .bind(id)
        .bind(email)
        .bind(&password_hash)
        .bind(role)
        .execute(database.pool())
        .await
        .expect("seed user");
    }

    for (id, token, scopes) in [
        (DEVICE_ID, "dct-feedback", json!(["read", "prompt"])),
        (PROMPT_ONLY_DEVICE_ID, "dct-promptonly", json!(["prompt"])),
        (NO_PROMPT_DEVICE_ID, "dct-noprompt", json!(["read"])),
        (OFFLINE_DEVICE_ID, "dct-offline", json!(["read", "prompt"])),
    ] {
        sqlx::query(
            r#"INSERT INTO devices
             (id, device_name, fingerprint, connector_version, owner_user_id, status, workspaces, scopes,
              device_token_hash, created_at, updated_at)
             VALUES ($1, 'Feedback Desktop', $1, '0.3.3', 'usr-owner', 'offline',
                     '[{"id":"ws-1","name":"Workspace","path":"/workspace"}]'::jsonb,
                     $2::jsonb, $3, now(), now())"#,
        )
        .bind(id)
        .bind(scopes.to_string())
        .bind(device_token_hash(token))
        .execute(database.pool())
        .await
        .expect("seed device");
    }

    for (id, member, device, scopes) in [
        (
            "ap-member",
            "usr-member",
            DEVICE_ID,
            json!(["read", "prompt"]),
        ),
        (
            "ap-promptonly",
            "usr-promptonly",
            DEVICE_ID,
            json!(["prompt"]),
        ),
        ("ap-readonly", "usr-readonly", DEVICE_ID, json!(["read"])),
    ] {
        let rules = json!([{
            "deviceId": device,
            "workspaceIds": [WORKSPACE_ID],
            "scopes": scopes,
        }]);
        sqlx::query(
            r#"INSERT INTO access_policies
             (id, name, enabled, member_ids, rules, revision, created_at, updated_at)
             VALUES ($1, $1, true, $2::jsonb, $3::jsonb, 1, now(), now())"#,
        )
        .bind(id)
        .bind(json!([member]).to_string())
        .bind(rules.to_string())
        .execute(database.pool())
        .await
        .expect("seed access policy");
    }
}
