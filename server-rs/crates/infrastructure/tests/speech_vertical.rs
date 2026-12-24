use std::{sync::Arc, time::Duration};

use dsh_connect_adapter::{
    connector::{ConnectorHub, ConnectorTransport, connector_router},
    speech::SpeechService,
};
use dsh_connect_app::{
    CommandTransportProvider, MobileAuthError, MobileAuthService, MobileLoginInput, MobilePlatform,
    MobileSession, MobileSessionRevoker, PromptRevocationGate, RevocationRegistry,
    SpeechAuthorizer, device_token_hash, mobile_wire_request_id,
};
use dsh_connect_domain::{DeviceId, RequestId, WorkspaceId};
use dsh_connect_infrastructure::{
    devices::PgDeviceStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    postgres::PgDatabase,
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
};
use dsh_connect_protocol::{
    MobileSpeechAsrCancelResponse, MobileSpeechAsrChunkResponse, MobileSpeechAsrStartResponse,
    MobileSpeechAsrTranscript, MobileSpeechCatalogResponse, MobileSpeechTtsNextResponse,
    MobileSpeechTtsStartResponse, MobileSpeechTtsStopResponse,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnectOptions;
use tokio::{net::TcpListener, task::JoinHandle};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

mod support;
use support::{TestDatabase, configured_postgres};

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const DEVICE_ID: &str = "dev-speech";
const NO_SPEECH_DEVICE_ID: &str = "dev-nospeech";
const WORKSPACE_ID: &str = "ws-1";
const OWNER_EMAIL: &str = "speech-owner@example.test";
const NO_SCOPE_EMAIL: &str = "speech-noscope@example.test";
const PASSWORD: &str = "correct-password";
// Canonical base64 PCM16 samples: [1, 0], [2, 0], [3, 0].
const PCM_1: &str = "AQA=";
const PCM_2: &str = "AgA=";
const PCM_3: &str = "AwA=";

#[tokio::test]
async fn asr_real_login_strict_json_scope_ownership_and_cancel_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base).await;
    let mut connector = fixture.connect_connector("dct-speech").await;
    let mut connector_nospeech = fixture.connect_connector("dct-nospeech").await;
    wait_for(|| fixture.hub.len() == 2).await;
    assert_connector_transport(&fixture.hub, DEVICE_ID);
    assert_connector_transport(&fixture.hub, NO_SPEECH_DEVICE_ID);

    let phone1 = fixture.login(OWNER_EMAIL, "Phone 1").await;
    let phone2 = fixture.login(OWNER_EMAIL, "Phone 2").await;
    let no_scope = fixture.login(NO_SCOPE_EMAIL, "Shared Phone").await;
    assert_ne!(
        phone1.actor.device.id, phone2.actor.device.id,
        "each real login creates its own mobile device"
    );
    assert_eq!(phone1.actor.user.id, phone2.actor.user.id);
    assert_ne!(owner_key(&phone1), owner_key(&phone2));
    assert!(matches!(
        fixture
            .auth
            .login(MobileLoginInput {
                email: OWNER_EMAIL.to_owned(),
                password: "wrong-password".to_owned(),
                device_name: "Bad Phone".to_owned(),
                platform: MobilePlatform::Android,
                app_version: "1.0.0".to_owned(),
            })
            .await,
        Err(MobileAuthError::Unauthorized)
    ));
    // Only password hashes and token hashes may be persisted.
    let plaintext_tokens: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mobile_devices
         WHERE access_token_hash IN ($1, $2, $3) OR refresh_token_hash IN ($1, $2, $3)",
    )
    .bind(&phone1.access_token)
    .bind(&phone2.access_token)
    .bind(&no_scope.access_token)
    .fetch_one(fixture.database.pool())
    .await
    .expect("mobile token hash query");
    assert_eq!(plaintext_tokens, 0);

    let token1 = phone1.access_token.as_str();
    let token2 = phone2.access_token.as_str();
    let no_scope_token = no_scope.access_token.as_str();
    let start_body = json!({
        "deviceId": DEVICE_ID,
        "workspaceId": WORKSPACE_ID,
        "requestId": "req-asr-p1-start",
        "language": "zh-CN"
    });

    // Unauthenticated and query-string tokens are rejected before touching the Hub.
    let unauthenticated = fixture
        .post("/v1/mobile/speech/asr/start", None, &start_body)
        .await;
    assert_error(&unauthenticated, 401, "unauthorized");
    let query_token = fixture
        .get(
            &format!(
                "/v1/mobile/devices/{DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}&accessToken={token1}"
            ),
            None,
        )
        .await;
    assert_error(&query_token, 401, "unauthorized");
    let bad_bearer = fixture
        .post(
            "/v1/mobile/speech/asr/start",
            Some("not-a-real-token"),
            &start_body,
        )
        .await;
    assert_error(&bad_bearer, 401, "unauthorized");

    // Every POST DTO strictly rejects ownerId injection and any unknown field.
    let post_targets = [
        ("/v1/mobile/speech/asr/start", start_body.clone()),
        (
            "/v1/mobile/speech/asr/chunk",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p1",
                "seq": 0,
                "audioBase64": PCM_1
            }),
        ),
        (
            "/v1/mobile/speech/asr/finish",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p1",
                "requestId": "req-strict-finish"
            }),
        ),
        (
            "/v1/mobile/speech/asr/cancel",
            json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "uploadId": "upl-p1"}),
        ),
        (
            "/v1/mobile/speech/tts/start",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "sessionId": "ses-1",
                "messageId": "msg-1",
                "requestId": "req-strict-tts-start"
            }),
        ),
        (
            "/v1/mobile/speech/tts/next",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "req-strict-tts-next"
            }),
        ),
        (
            "/v1/mobile/speech/tts/stop",
            json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "playbackId": "tts-pb-1"}),
        ),
    ];
    for (path, base_body) in &post_targets {
        let mut with_owner = base_body.clone();
        with_owner["ownerId"] = Value::String("forged-owner".to_owned());
        let reply = fixture.post(path, Some(token1), &with_owner).await;
        assert_error(&reply, 400, "invalid_request");

        let mut with_extra = base_body.clone();
        with_extra["unexpectedField"] = Value::Bool(true);
        let reply = fixture.post(path, Some(token1), &with_extra).await;
        assert_error(&reply, 400, "invalid_request");
    }
    assert_no_frame(&mut connector).await;
    assert_no_frame(&mut connector_nospeech).await;

    // Member without `speech` policy scope gets 403 even though desktop and Hub are online.
    let no_scope_catalog = fixture
        .get(
            &format!("/v1/mobile/devices/{DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}"),
            Some(no_scope_token),
        )
        .await;
    assert_error(&no_scope_catalog, 403, "forbidden");
    for (path, body) in [
        ("/v1/mobile/speech/asr/start", start_body.clone()),
        (
            "/v1/mobile/speech/tts/start",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "sessionId": "ses-1",
                "messageId": "msg-1",
                "requestId": "req-noscope-tts"
            }),
        ),
        (
            "/v1/mobile/speech/tts/next",
            json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-any",
                "requestId": "req-noscope-next"
            }),
        ),
    ] {
        let reply = fixture.post(path, Some(no_scope_token), &body).await;
        assert_error(&reply, 403, "forbidden");
    }

    // Desktop grant lacking `speech` also yields 403 (never dispatched to its online Connector).
    let nospeech_start = fixture
        .post(
            "/v1/mobile/speech/asr/start",
            Some(token1),
            &json!({
                "deviceId": NO_SPEECH_DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "requestId": "req-nospeech-grant"
            }),
        )
        .await;
    assert_error(&nospeech_start, 403, "forbidden");
    let nospeech_catalog = fixture
        .get(
            &format!(
                "/v1/mobile/devices/{NO_SPEECH_DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}"
            ),
            Some(token1),
        )
        .await;
    assert_error(&nospeech_catalog, 403, "forbidden");
    assert_no_frame(&mut connector).await;
    assert_no_frame(&mut connector_nospeech).await;

    // Catalog relay carries derived ownerId and omits deviceId in Connector params.
    let catalog_task = fixture.spawn_get(
        &format!("/v1/mobile/devices/{DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}"),
        token1,
    );
    let catalog_command = next_command(&mut connector).await;
    assert_eq!(catalog_command.method, "speech.catalog");
    assert_eq!(catalog_command.timeout_ms, 15_000);
    assert_params(
        &catalog_command,
        json!({"workspaceId": WORKSPACE_ID, "ownerId": owner_key(&phone1)}),
    );
    respond(
        &mut connector,
        &catalog_command,
        json!({
            "asr": {"state": "ready", "maxPcmBytes": 4194304, "maxDurationSeconds": 120, "providerId": "native"},
            "tts": {"state": "ready", "voices": ["stella"], "voice": "stella", "sampleRate": 24000}
        }),
    )
    .await;
    let catalog_reply = catalog_task.await.expect("catalog task");
    assert_ok_json(&catalog_reply);
    let catalog: MobileSpeechCatalogResponse = catalog_reply.typed();
    assert_eq!(catalog.asr.state, "ready");
    assert_eq!(catalog.tts.voice, "stella");
    assert_eq!(catalog.tts.sample_rate, 24_000);

    // Phone 1 ASR start uses actor-isolated wire requestId and Server-derived ownerId.
    let start_task = fixture.spawn_post("/v1/mobile/speech/asr/start", token1, start_body.clone());
    let asr_start_cmd = next_command(&mut connector).await;
    assert_eq!(asr_start_cmd.method, "speech.asr.start");
    assert_eq!(asr_start_cmd.timeout_ms, 15_000);
    assert_eq!(
        asr_start_cmd.request_id,
        mobile_wire(&phone1, "req-asr-p1-start")
    );
    assert_ne!(asr_start_cmd.request_id, "req-asr-p1-start");
    assert_params(
        &asr_start_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "language": "zh-CN"
        }),
    );
    respond(
        &mut connector,
        &asr_start_cmd,
        json!({
            "uploadId": "upl-p1",
            "maxChunkBytes": 16384,
            "maxPcmBytes": 4194304,
            "maxDurationSeconds": 120
        }),
    )
    .await;
    let started_reply = start_task.await.expect("asr start task");
    assert_ok_json(&started_reply);
    let started: MobileSpeechAsrStartResponse = started_reply.typed();
    assert_eq!(started.upload_id, "upl-p1");
    assert_eq!(started.max_chunk_bytes, 16_384);

    // A second phone of the SAME user has `speech` scope but cannot consume or cancel Phone 1's upload.
    let p2_chunk = fixture
        .post(
            "/v1/mobile/speech/asr/chunk",
            Some(token2),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p1",
                "seq": 0,
                "audioBase64": PCM_1
            }),
        )
        .await;
    assert_error(&p2_chunk, 403, "forbidden");
    let p2_finish = fixture
        .post(
            "/v1/mobile/speech/asr/finish",
            Some(token2),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p1",
                "requestId": "req-p2-steal-finish"
            }),
        )
        .await;
    assert_error(&p2_finish, 403, "forbidden");
    let p2_cancel = fixture
        .post(
            "/v1/mobile/speech/asr/cancel",
            Some(token2),
            &json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "uploadId": "upl-p1"}),
        )
        .await;
    assert_ok_json(&p2_cancel);
    assert_eq!(
        p2_cancel.json(),
        json!({"cancelled": true, "absent": true}),
        "non-owner cancel is idempotent-absent and must not cancel Host work"
    );
    assert_no_frame(&mut connector).await;

    // Phone 2's own upload binds Phone 2's ownerId (not Phone 1's), omits absent language,
    // and is symmetrically protected from Phone 1.
    let p2_start_task = fixture.spawn_post(
        "/v1/mobile/speech/asr/start",
        token2,
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "requestId": "req-asr-p2-start"
        }),
    );
    let p2_start_cmd = next_command(&mut connector).await;
    assert_eq!(p2_start_cmd.method, "speech.asr.start");
    assert_params(
        &p2_start_cmd,
        json!({"workspaceId": WORKSPACE_ID, "ownerId": owner_key(&phone2)}),
    );
    respond(
        &mut connector,
        &p2_start_cmd,
        json!({
            "uploadId": "upl-p2",
            "maxChunkBytes": 16384,
            "maxPcmBytes": 4194304,
            "maxDurationSeconds": 120
        }),
    )
    .await;
    assert_ok_json(&p2_start_task.await.expect("p2 start task"));

    let p1_cross_chunk = fixture
        .post(
            "/v1/mobile/speech/asr/chunk",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p2",
                "seq": 0,
                "audioBase64": PCM_1
            }),
        )
        .await;
    assert_error(&p1_cross_chunk, 403, "forbidden");
    assert_no_frame(&mut connector).await;

    // Phone 1 chunks and finishes its own upload over real ConnectorTransport WebSocket.
    let chunk_task = fixture.spawn_post(
        "/v1/mobile/speech/asr/chunk",
        token1,
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "uploadId": "upl-p1",
            "seq": 0,
            "audioBase64": PCM_1
        }),
    );
    let chunk_cmd = next_command(&mut connector).await;
    assert_eq!(chunk_cmd.method, "speech.asr.chunk");
    assert_eq!(chunk_cmd.timeout_ms, 15_000);
    assert!(
        chunk_cmd.request_id.starts_with("mob_"),
        "chunk command uses actor-isolated wire requestId"
    );
    assert_params(
        &chunk_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "uploadId": "upl-p1",
            "seq": 0,
            "audioBase64": PCM_1
        }),
    );
    respond(
        &mut connector,
        &chunk_cmd,
        json!({"accepted": true, "nextSeq": 1, "bufferedBytes": 2}),
    )
    .await;
    let chunk_reply = chunk_task.await.expect("chunk task");
    assert_ok_json(&chunk_reply);
    let chunk: MobileSpeechAsrChunkResponse = chunk_reply.typed();
    assert!(chunk.accepted);
    assert_eq!(chunk.next_seq, 1);
    assert_eq!(chunk.buffered_bytes, 2);

    // Non-canonical/odd PCM is rejected before submission.
    let odd_pcm = fixture
        .post(
            "/v1/mobile/speech/asr/chunk",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p1",
                "seq": 1,
                "audioBase64": "AQ=="
            }),
        )
        .await;
    assert_error(&odd_pcm, 400, "invalid_request");
    assert_no_frame(&mut connector).await;

    let finish_task = fixture.spawn_post(
        "/v1/mobile/speech/asr/finish",
        token1,
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "uploadId": "upl-p1",
            "requestId": "req-asr-p1-finish"
        }),
    );
    let finish_cmd = next_command(&mut connector).await;
    assert_eq!(finish_cmd.method, "speech.asr.finish");
    assert_eq!(finish_cmd.timeout_ms, 120_000);
    assert_eq!(
        finish_cmd.request_id,
        mobile_wire(&phone1, "req-asr-p1-finish")
    );
    assert_params(
        &finish_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "uploadId": "upl-p1"
        }),
    );
    respond(
        &mut connector,
        &finish_cmd,
        json!({
            "uploadId": "upl-p1",
            "text": "你好，DSH",
            "audioSeconds": 1.5,
            "inferenceSeconds": 0.2
        }),
    )
    .await;
    let finish_reply = finish_task.await.expect("finish task");
    assert_ok_json(&finish_reply);
    let transcript: MobileSpeechAsrTranscript = finish_reply.typed();
    assert_eq!(transcript.upload_id, "upl-p1");
    assert_eq!(transcript.text, "你好，DSH");
    assert_eq!(transcript.audio_seconds, 1.5);

    // cancel JSON: owned active upload returns Connector's raw cancel JSON; repeat is absent.
    let p1_cancel_task = fixture.spawn_post(
        "/v1/mobile/speech/asr/cancel",
        token1,
        json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "uploadId": "upl-p1"}),
    );
    let p1_cancel_cmd = next_command(&mut connector).await;
    assert_eq!(p1_cancel_cmd.method, "speech.asr.cancel");
    assert_eq!(p1_cancel_cmd.timeout_ms, 15_000);
    assert!(p1_cancel_cmd.request_id.starts_with("req_speech_cleanup_"));
    assert_params(
        &p1_cancel_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "uploadId": "upl-p1"
        }),
    );
    respond_raw(
        &mut connector,
        &p1_cancel_cmd,
        r#"{"cancelled":true,"absent":false}"#,
    )
    .await;
    let p1_cancel_reply = p1_cancel_task.await.expect("p1 cancel task");
    assert_ok_json(&p1_cancel_reply);
    assert_eq!(
        p1_cancel_reply.body,
        br#"{"cancelled":true,"absent":false}"#.to_vec()
    );
    let cancel: MobileSpeechAsrCancelResponse = p1_cancel_reply.typed();
    assert!(cancel.cancelled && !cancel.absent);

    let repeat_cancel = fixture
        .post(
            "/v1/mobile/speech/asr/cancel",
            Some(token1),
            &json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "uploadId": "upl-p1"}),
        )
        .await;
    assert_ok_json(&repeat_cancel);
    assert_eq!(
        repeat_cancel.typed::<MobileSpeechAsrCancelResponse>(),
        MobileSpeechAsrCancelResponse {
            cancelled: true,
            absent: true,
        }
    );
    assert_no_frame(&mut connector).await;

    // Phone 2 cleanup still reaches Host with Phone 2's ownerId, leaving nothing behind.
    let p2_cancel_own = fixture.spawn_post(
        "/v1/mobile/speech/asr/cancel",
        token2,
        json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "uploadId": "upl-p2"}),
    );
    let p2_cancel_cmd = next_command(&mut connector).await;
    assert_eq!(p2_cancel_cmd.method, "speech.asr.cancel");
    assert_params(
        &p2_cancel_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone2),
            "uploadId": "upl-p2"
        }),
    );
    respond(
        &mut connector,
        &p2_cancel_cmd,
        json!({"cancelled": true, "absent": false}),
    )
    .await;
    let p2_cancel_reply = p2_cancel_own.await.expect("p2 cancel own task");
    assert_ok_json(&p2_cancel_reply);
    assert_eq!(
        p2_cancel_reply.json(),
        json!({"cancelled": true, "absent": false})
    );

    // Speech commands are non-durable: nothing may land in PG idempotency_records.
    let durable_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM idempotency_records")
        .fetch_one(fixture.database.pool())
        .await
        .expect("idempotency count");
    assert_eq!(durable_rows, 0);

    drop(connector);
    drop(connector_nospeech);
    fixture.cleanup().await;
}

#[tokio::test]
async fn tts_background_prefetch_replay_isolation_and_stop_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base).await;
    let mut connector = fixture.connect_connector("dct-speech").await;
    wait_for(|| fixture.hub.len() == 1).await;
    assert_connector_transport(&fixture.hub, DEVICE_ID);

    let phone1 = fixture.login(OWNER_EMAIL, "TTS Phone 1").await;
    let phone2 = fixture.login(OWNER_EMAIL, "TTS Phone 2").await;
    let token1 = phone1.access_token.as_str();
    let token2 = phone2.access_token.as_str();

    // A known `speech` scope alone does not allow pulling an unregistered playbackId.
    let unknown_next = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-never-started",
                "requestId": "req-unknown-playback"
            }),
        )
        .await;
    assert_error(&unknown_next, 403, "forbidden");

    let start_task = fixture.spawn_post(
        "/v1/mobile/speech/tts/start",
        token1,
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "sessionId": "ses-tts-1",
            "messageId": "msg-tts-1",
            "requestId": "req-tts-start-1"
        }),
    );
    let tts_start_cmd = next_command(&mut connector).await;
    assert_eq!(tts_start_cmd.method, "speech.tts.start");
    assert_eq!(tts_start_cmd.timeout_ms, 120_000);
    assert_eq!(
        tts_start_cmd.request_id,
        mobile_wire(&phone1, "req-tts-start-1")
    );
    assert_params(
        &tts_start_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "sessionId": "ses-tts-1",
            "messageId": "msg-tts-1"
        }),
    );
    respond(
        &mut connector,
        &tts_start_cmd,
        json!({
            "playbackId": "tts-pb-1",
            "sampleRate": 24000,
            "segmentCount": 2,
            "dispatchBelowMs": 15000,
            "voice": "stella"
        }),
    )
    .await;
    let start_reply = start_task.await.expect("tts start task");
    assert_ok_json(&start_reply);
    let started: MobileSpeechTtsStartResponse = start_reply.typed();
    assert_eq!(started.playback_id, "tts-pb-1");
    assert_eq!(started.voice, "stella");

    // Background prefetch synthesizes from the Host BEFORE any mobile `tts/next` request exists.
    let prefetch_1 = next_command(&mut connector).await;
    assert_prefetch_command(&prefetch_1, &phone1, "tts-pb-1");
    respond(
        &mut connector,
        &prefetch_1,
        json!({"frames": [PCM_1], "done": false, "segmentIndex": 0}),
    )
    .await;
    // Once frame 1 is buffered, the background loop immediately issues a second
    // single-frame prefetch while mobile has still not called `tts/next`.
    let prefetch_2 = next_command(&mut connector).await;
    assert_prefetch_command(&prefetch_2, &phone1, "tts-pb-1");
    assert_ne!(prefetch_1.request_id, prefetch_2.request_id);

    // Another mobile login (same user, so still has `speech` scope) cannot pull or stop playback 1.
    let p2_next = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token2),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "p2-steal-next"
            }),
        )
        .await;
    assert_error(&p2_next, 403, "forbidden");
    let p2_stop = fixture
        .post(
            "/v1/mobile/speech/tts/stop",
            Some(token2),
            &json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "playbackId": "tts-pb-1"}),
        )
        .await;
    assert_ok_json(&p2_stop);
    assert_eq!(
        p2_stop.typed::<MobileSpeechTtsStopResponse>(),
        MobileSpeechTtsStopResponse {
            stopped: true,
            absent: true,
        }
    );

    // Mobile next is served from the prefetched buffer without touching Host.
    let next_1_body = json!({
        "deviceId": DEVICE_ID,
        "workspaceId": WORKSPACE_ID,
        "playbackId": "tts-pb-1",
        "requestId": "mobile-next-1",
        "maxFrames": 1
    });
    let first = fixture
        .post("/v1/mobile/speech/tts/next", Some(token1), &next_1_body)
        .await;
    assert_ok_json(&first);
    assert_eq!(
        first.typed::<MobileSpeechTtsNextResponse>(),
        MobileSpeechTtsNextResponse {
            frames: vec![PCM_1.to_owned()],
            done: false,
            segment_index: 0,
        }
    );

    // Replaying the mobile requestId returns the exact cached response and consumes no new audio.
    let replay = fixture
        .post("/v1/mobile/speech/tts/next", Some(token1), &next_1_body)
        .await;
    assert_ok_json(&replay);
    assert_eq!(
        replay.body, first.body,
        "requestId replay must be byte-identical"
    );

    // Same requestId with a different maxFrames fails closed and also consumes nothing.
    let mut conflict_body = next_1_body.clone();
    conflict_body["maxFrames"] = Value::from(2);
    let conflict = fixture
        .post("/v1/mobile/speech/tts/next", Some(token1), &conflict_body)
        .await;
    assert_error(&conflict, 409, "idempotency_conflict");

    respond(
        &mut connector,
        &prefetch_2,
        json!({"frames": [PCM_2], "done": false, "segmentIndex": 0}),
    )
    .await;
    let prefetch_3 = next_command(&mut connector).await;
    assert_prefetch_command(&prefetch_3, &phone1, "tts-pb-1");
    assert_ne!(prefetch_2.request_id, prefetch_3.request_id);

    let second = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "mobile-next-2",
                "maxFrames": 2
            }),
        )
        .await;
    assert_ok_json(&second);
    assert_eq!(
        second.typed::<MobileSpeechTtsNextResponse>(),
        MobileSpeechTtsNextResponse {
            frames: vec![PCM_2.to_owned()],
            done: false,
            segment_index: 0,
        },
        "pcm(2) must survive replays/conflicts and arrive exactly once"
    );
    assert_no_frame(&mut connector).await;

    // Complete the third in-flight background prefetch with the terminal segment.
    respond(
        &mut connector,
        &prefetch_3,
        json!({"frames": [PCM_3], "done": true, "segmentIndex": 1}),
    )
    .await;

    // Revoking desktop `speech` grant in PG blocks `tts/next` immediately, even though
    // Phone 1 owns the playback and prefetched audio is buffered.
    set_device_speech_scope(&fixture.database, false).await;
    let revoked_next = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "mobile-next-3",
                "maxFrames": 2
            }),
        )
        .await;
    assert_error(&revoked_next, 403, "forbidden");
    set_device_speech_scope(&fixture.database, true).await;

    let third = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "mobile-next-3",
                "maxFrames": 2
            }),
        )
        .await;
    assert_ok_json(&third);
    assert_eq!(
        third.typed::<MobileSpeechTtsNextResponse>(),
        MobileSpeechTtsNextResponse {
            frames: vec![PCM_3.to_owned()],
            done: true,
            segment_index: 1,
        }
    );

    // Omitted maxFrames defaults cleanly and finished playback returns empty done frame batch.
    let end = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "mobile-next-4"
            }),
        )
        .await;
    assert_ok_json(&end);
    assert_eq!(
        end.typed::<MobileSpeechTtsNextResponse>(),
        MobileSpeechTtsNextResponse {
            frames: Vec::new(),
            done: true,
            segment_index: 1,
        }
    );
    assert_no_frame(&mut connector).await;

    // stop JSON: owner stop relays `speech.tts.stop` and returns raw Host JSON.
    let stop_task = fixture.spawn_post(
        "/v1/mobile/speech/tts/stop",
        token1,
        json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "playbackId": "tts-pb-1"}),
    );
    let stop_cmd = next_command(&mut connector).await;
    assert_eq!(stop_cmd.method, "speech.tts.stop");
    assert_eq!(stop_cmd.timeout_ms, 15_000);
    assert!(stop_cmd.request_id.starts_with("req_speech_cleanup_"));
    assert_params(
        &stop_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "playbackId": "tts-pb-1"
        }),
    );
    respond_raw(
        &mut connector,
        &stop_cmd,
        r#"{"stopped":true,"absent":false}"#,
    )
    .await;
    let stop_reply = stop_task.await.expect("stop task");
    assert_ok_json(&stop_reply);
    assert_eq!(
        stop_reply.body,
        br#"{"stopped":true,"absent":false}"#.to_vec()
    );
    assert!(stop_reply.typed::<MobileSpeechTtsStopResponse>().stopped);

    let repeat_stop = fixture
        .post(
            "/v1/mobile/speech/tts/stop",
            Some(token1),
            &json!({"deviceId": DEVICE_ID, "workspaceId": WORKSPACE_ID, "playbackId": "tts-pb-1"}),
        )
        .await;
    assert_ok_json(&repeat_stop);
    assert_eq!(
        repeat_stop.json(),
        json!({"stopped": true, "absent": true}),
        "repeat stop is idempotent absent without a Host call"
    );
    let after_stop_next = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": "tts-pb-1",
                "requestId": "mobile-next-after-stop"
            }),
        )
        .await;
    assert_error(&after_stop_next, 403, "forbidden");
    assert_no_frame(&mut connector).await;

    let durable_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM idempotency_records")
        .fetch_one(fixture.database.pool())
        .await
        .expect("idempotency count");
    assert_eq!(durable_rows, 0);

    drop(connector);
    fixture.cleanup().await;
}

#[tokio::test]
async fn speech_revocation_cleans_matching_operations_and_tokens_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base).await;
    let mut connector = fixture.connect_connector("dct-speech").await;
    wait_for(|| fixture.hub.len() == 1).await;

    let phone1 = fixture.login(OWNER_EMAIL, "Revoke Phone 1").await;
    let phone2 = fixture.login(OWNER_EMAIL, "Revoke Phone 2").await;
    let token1 = phone1.access_token.as_str();
    let token2 = phone2.access_token.as_str();

    // Phone 1 owns one TTS playback (prefetch drained to a terminal frame) and one ASR upload.
    let p1_tts = start_tts_for(
        &fixture,
        &mut connector,
        &phone1,
        "req-revoke-tts-1",
        "tts-revoke-1",
    )
    .await;
    assert_eq!(p1_tts.playback_id, "tts-revoke-1");
    let tts_drain = next_command(&mut connector).await;
    assert_prefetch_command(&tts_drain, &phone1, "tts-revoke-1");
    respond(
        &mut connector,
        &tts_drain,
        json!({"frames": [PCM_1], "done": true, "segmentIndex": 0}),
    )
    .await;
    start_asr_for(
        &fixture,
        &mut connector,
        &phone1,
        "req-revoke-asr-1",
        "upl-revoke-1",
    )
    .await;

    // Phone 2 owns an ASR upload on the same desktop and workspace.
    start_asr_for(
        &fixture,
        &mut connector,
        &phone2,
        "req-revoke-asr-2",
        "upl-p2-revoke",
    )
    .await;

    // Revoking Phone 2's mobile session in PG via PgMobileSessionRevoker closes its
    // RevocationRegistry subscriptions: only Phone 2's upload is cleaned up on Host,
    // and Phone 2's access token immediately stops authenticating on SpeechService.router.
    let session_revoker = PgMobileSessionRevoker::new(
        PgMobileAuthStore::new(fixture.database.clone()),
        fixture.gate.clone(),
        fixture.events.clone(),
    );
    assert!(
        session_revoker
            .revoke_device(&phone2.actor.device.id)
            .await
            .expect("revoke phone2 mobile session")
    );
    let p2_cleanup = next_command(&mut connector).await;
    assert_eq!(p2_cleanup.method, "speech.asr.cancel");
    assert_params(
        &p2_cleanup,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone2),
            "uploadId": "upl-p2-revoke"
        }),
    );
    respond(
        &mut connector,
        &p2_cleanup,
        json!({"cancelled": true, "absent": false}),
    )
    .await;

    let revoked_phone2_call = fixture
        .post(
            "/v1/mobile/speech/asr/chunk",
            Some(token2),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-p2-revoke",
                "seq": 0,
                "audioBase64": PCM_1
            }),
        )
        .await;
    assert_error(&revoked_phone2_call, 401, "unauthorized");
    assert_no_frame(&mut connector).await;

    // The TTS prefetch already reached `done`, so its Host playback and active quota
    // were released before revocation. Only Phone 1's still-active ASR needs cleanup.
    let revoker = PgPromptRevoker::new(
        fixture.database.clone(),
        fixture.gate.clone(),
        fixture.events.clone(),
    );
    let device_id = DeviceId::new(DEVICE_ID).expect("device id");
    let workspace_id = WorkspaceId::new(WORKSPACE_ID).expect("workspace id");
    revoker
        .set_workspace_visibility("usr-speech", &device_id, &workspace_id, false)
        .await
        .expect("hide workspace");

    let cleanup_1 = next_command(&mut connector).await;
    assert_eq!(cleanup_1.method, "speech.asr.cancel");
    assert_params(
        &cleanup_1,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone1),
            "uploadId": "upl-revoke-1"
        }),
    );
    respond(
        &mut connector,
        &cleanup_1,
        json!({"cancelled": true, "absent": false}),
    )
    .await;
    assert_no_frame(&mut connector).await;

    // Phone 1's access token is still a valid login token, but speech scope is gone in PG.
    let hidden = fixture
        .get(
            &format!("/v1/mobile/devices/{DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}"),
            Some(token1),
        )
        .await;
    assert_error(&hidden, 403, "forbidden");

    // Restoring visibility re-opens scope but never resurrects cleaned-up speech operations.
    revoker
        .set_workspace_visibility("usr-speech", &device_id, &workspace_id, true)
        .await
        .expect("restore workspace visibility");
    let stale_chunk = fixture
        .post(
            "/v1/mobile/speech/asr/chunk",
            Some(token1),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "uploadId": "upl-revoke-1",
                "seq": 0,
                "audioBase64": PCM_1
            }),
        )
        .await;
    assert_error(&stale_chunk, 403, "forbidden");
    assert_no_frame(&mut connector).await;

    drop(connector);
    fixture.cleanup().await;
}

#[tokio::test]
async fn tts_start_revoked_in_flight_cleans_playback_without_prefetch_over_pg_and_ws() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let fixture = Fixture::start(base).await;
    let mut connector = fixture.connect_connector("dct-speech").await;
    wait_for(|| fixture.hub.len() == 1).await;
    assert_connector_transport(&fixture.hub, DEVICE_ID);

    let phone = fixture.login(OWNER_EMAIL, "Revoked Mid-Start Phone").await;
    let token = phone.access_token.as_str();
    let playback_id = "tts-inflight-revoke";

    // Start TTS and hold the Connector's `speech.tts.start` result so the HTTP
    // request stays suspended inside execute() before register_operation() runs.
    let start_task = fixture.spawn_post(
        "/v1/mobile/speech/tts/start",
        token,
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "sessionId": "ses-inflight",
            "messageId": "msg-inflight",
            "requestId": "req-tts-inflight-revoke"
        }),
    );
    let start_cmd = next_command(&mut connector).await;
    assert_eq!(start_cmd.method, "speech.tts.start");
    assert_eq!(start_cmd.timeout_ms, 120_000);
    assert_eq!(
        start_cmd.request_id,
        mobile_wire(&phone, "req-tts-inflight-revoke")
    );
    assert_params(
        &start_cmd,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone),
            "sessionId": "ses-inflight",
            "messageId": "msg-inflight"
        }),
    );

    // While the Connector response is suspended, revoke the mobile session in PG
    // and send the RevocationRegistry close signal. No speech operation has
    // subscribed yet, exercising the subscribe-after-close race window.
    let revoker = PgMobileSessionRevoker::new(
        PgMobileAuthStore::new(fixture.database.clone()),
        fixture.gate.clone(),
        fixture.events.clone(),
    );
    assert!(
        revoker
            .revoke_device(&phone.actor.device.id)
            .await
            .expect("revoke mobile session during tts start")
    );
    fixture.events.close_mobile_device(&phone.actor.device.id);
    let device_status: String =
        sqlx::query_scalar("SELECT status FROM mobile_devices WHERE id = $1")
            .bind(phone.actor.device.id.as_str())
            .fetch_one(fixture.database.pool())
            .await
            .expect("mobile device status in PG");
    assert_eq!(device_status, "revoked");
    assert!(
        !start_task.is_finished(),
        "tts start must still be waiting for the held Connector response"
    );

    // Release the Connector with a completely valid playbackId. Registration-time
    // allow_speech re-check (PgPromptAuthorizer.allow_speech checking mobile_devices
    // status in PG) must reject the revoked phone, emit speech.tts.stop cleanup for
    // the already-created Host playback, and never spawn speech.tts.next prefetch.
    respond(
        &mut connector,
        &start_cmd,
        json!({
            "playbackId": playback_id,
            "sampleRate": 24000,
            "segmentCount": 1,
            "dispatchBelowMs": 15000,
            "voice": "stella"
        }),
    )
    .await;

    let cleanup = next_command(&mut connector).await;
    assert_eq!(
        cleanup.method, "speech.tts.stop",
        "expected cleanup stop first, never a speech.tts.next prefetch"
    );
    assert_eq!(cleanup.timeout_ms, 15_000);
    assert!(cleanup.request_id.starts_with("req_speech_cleanup_"));
    assert_ne!(cleanup.request_id, start_cmd.request_id);
    assert_params(
        &cleanup,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(&phone),
            "playbackId": playback_id
        }),
    );
    respond_raw(
        &mut connector,
        &cleanup,
        r#"{"stopped":true,"absent":false}"#,
    )
    .await;

    let start_reply = start_task.await.expect("tts start task");
    assert_ne!(
        start_reply.status, 200,
        "revoked in-flight tts start must not return success"
    );
    assert_error(&start_reply, 403, "forbidden");

    // No background prefetch or duplicate cleanup may reach the Connector.
    assert_no_frame(&mut connector).await;

    // The revoked access token itself is rejected with 401 by SpeechService.router.
    let old_token_next = fixture
        .post(
            "/v1/mobile/speech/tts/next",
            Some(token),
            &json!({
                "deviceId": DEVICE_ID,
                "workspaceId": WORKSPACE_ID,
                "playbackId": playback_id,
                "requestId": "req-old-token-after-revoke"
            }),
        )
        .await;
    assert_error(&old_token_next, 401, "unauthorized");
    let old_token_catalog = fixture
        .get(
            &format!("/v1/mobile/devices/{DEVICE_ID}/speech/catalog?workspaceId={WORKSPACE_ID}"),
            Some(token),
        )
        .await;
    assert_error(&old_token_catalog, 401, "unauthorized");
    assert_no_frame(&mut connector).await;

    drop(connector);
    fixture.cleanup().await;
}

struct Fixture {
    test: TestDatabase,
    database: PgDatabase,
    authority: String,
    base_url: String,
    http: reqwest::Client,
    auth: MobileAuthService,
    hub: ConnectorHub,
    speech: SpeechService,
    gate: PromptRevocationGate,
    events: RevocationRegistry,
    server: JoinHandle<()>,
}

impl Fixture {
    async fn start(base: PgConnectOptions) -> Self {
        let test = TestDatabase::create(&base).await;
        let database = test.connect().await;
        database.migrate().await.expect("migrate");
        seed(&database).await;

        let hub = ConnectorHub::new();
        let events = RevocationRegistry::new();
        let gate = PromptRevocationGate::new();
        let auth = MobileAuthService::new(Arc::new(PgMobileAuthStore::new(database.clone())));
        let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
        let authorizer: Arc<dyn SpeechAuthorizer> =
            Arc::new(PgPromptAuthorizer::new(database.clone()));
        let speech = SpeechService::new(transports, authorizer, events.clone(), gate.clone());

        let app = connector_router(Arc::new(PgDeviceStore::new(database.clone())), hub.clone())
            .merge(speech.router(auth.clone()));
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
            speech,
            gate,
            events,
            server,
        }
    }

    async fn connect_connector(&self, token: &str) -> Client {
        let mut request = format!("ws://{}/v1/connector/ws", self.authority)
            .into_client_request()
            .expect("connector request");
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}")
                .parse()
                .expect("authorization header"),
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

    async fn post(&self, path: &str, token: Option<&str>, body: &Value) -> Reply {
        let mut request = self
            .http
            .post(format!("{}{path}", self.base_url))
            .json(body);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        reply(request.send().await.expect("HTTP POST")).await
    }

    async fn get(&self, path: &str, token: Option<&str>) -> Reply {
        let mut request = self.http.get(format!("{}{path}", self.base_url));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        reply(request.send().await.expect("HTTP GET")).await
    }

    fn spawn_post(&self, path: &str, token: &str, body: Value) -> JoinHandle<Reply> {
        let http = self.http.clone();
        let url = format!("{}{path}", self.base_url);
        let token = token.to_owned();
        tokio::spawn(async move {
            let response = http
                .post(url)
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .expect("HTTP POST");
            reply(response).await
        })
    }

    fn spawn_get(&self, path: &str, token: &str) -> JoinHandle<Reply> {
        let http = self.http.clone();
        let url = format!("{}{path}", self.base_url);
        let token = token.to_owned();
        tokio::spawn(async move {
            let response = http
                .get(url)
                .bearer_auth(token)
                .send()
                .await
                .expect("HTTP GET");
            reply(response).await
        })
    }

    async fn cleanup(self) {
        self.speech.shutdown().await;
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

    fn typed<T: DeserializeOwned>(&self) -> T {
        serde_json::from_slice(&self.body).expect("typed response")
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
        "expected 200 OK, got body {}",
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
    assert_eq!(body["error"]["code"], code);
    assert!(body["error"]["message"].is_string());
    assert!(body["error"]["retryable"].is_boolean());
}

#[derive(Deserialize)]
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

async fn next_command(client: &mut Client) -> TestCommand {
    let message = tokio::time::timeout(Duration::from_secs(3), client.next())
        .await
        .expect("Connector command timeout")
        .expect("Connector closed before command")
        .expect("Connector websocket frame");
    let Message::Text(text) = message else {
        panic!("expected text command frame");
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

async fn respond_raw(connector: &mut Client, command: &TestCommand, raw_result: &str) {
    #[derive(Serialize)]
    struct RawResultFrame<'a> {
        v: u32,
        #[serde(rename = "type")]
        kind: &'static str,
        #[serde(rename = "requestId")]
        request_id: &'a str,
        result: &'a RawValue,
    }

    let result = RawValue::from_string(raw_result.to_owned()).expect("raw result JSON");
    let frame = RawResultFrame {
        v: 1,
        kind: "result",
        request_id: &command.request_id,
        result: &result,
    };
    connector
        .send(Message::Text(
            serde_json::to_string(&frame)
                .expect("serialize raw result frame")
                .into(),
        ))
        .await
        .expect("send raw Connector result");
}

async fn assert_no_frame(client: &mut Client) {
    assert!(
        tokio::time::timeout(Duration::from_millis(150), client.next())
            .await
            .is_err(),
        "expected no Connector command frame"
    );
}

fn assert_params(command: &TestCommand, expected: Value) {
    let params: Value = serde_json::from_str(command.params.get()).expect("params JSON");
    assert_eq!(params, expected, "method {}", command.method);
    assert!(
        params.get("deviceId").is_none(),
        "deviceId must not be relayed in speech Host params"
    );
    assert!(
        params["ownerId"].as_str().is_some_and(|owner| {
            owner.len() == 64 && owner.bytes().all(|byte| byte.is_ascii_hexdigit())
        }),
        "ownerId must be a 64-character hex key"
    );
}

fn assert_prefetch_command(command: &TestCommand, phone: &MobileSession, playback_id: &str) {
    assert_eq!(command.method, "speech.tts.next");
    assert_eq!(command.timeout_ms, 120_000);
    assert!(command.request_id.starts_with("mob_"));
    assert_params(
        command,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(phone),
            "playbackId": playback_id,
            "maxFrames": 1
        }),
    );
}

fn assert_connector_transport(hub: &ConnectorHub, device_id: &str) {
    let device_id = DeviceId::new(device_id).expect("device id");
    let transport: ConnectorTransport = hub.get(&device_id).expect("ConnectorTransport in Hub");
    assert!(!transport.is_closed());
}

fn owner_key(session: &MobileSession) -> String {
    let mut digest = Sha256::new();
    digest.update(session.actor.user.id.as_str().as_bytes());
    digest.update([0]);
    digest.update(session.actor.device.id.as_str().as_bytes());
    hex::encode(digest.finalize())
}

fn mobile_wire(session: &MobileSession, request_id: &str) -> String {
    mobile_wire_request_id(
        Some(&session.actor.user.id),
        &RequestId::new(request_id).expect("valid request id"),
    )
}

async fn set_device_speech_scope(database: &PgDatabase, allowed: bool) {
    let scopes = if allowed {
        r#"["read","prompt","speech"]"#
    } else {
        r#"["read","prompt"]"#
    };
    sqlx::query("UPDATE devices SET scopes = $1::jsonb, updated_at = now() WHERE id = $2")
        .bind(scopes)
        .bind(DEVICE_ID)
        .execute(database.pool())
        .await
        .expect("update desktop scopes");
}

async fn start_asr_for(
    fixture: &Fixture,
    connector: &mut Client,
    session: &MobileSession,
    request_id: &str,
    upload_id: &str,
) {
    let task = fixture.spawn_post(
        "/v1/mobile/speech/asr/start",
        session.access_token.as_str(),
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "requestId": request_id
        }),
    );
    let command = next_command(connector).await;
    assert_eq!(command.method, "speech.asr.start");
    assert_eq!(command.timeout_ms, 15_000);
    assert_eq!(command.request_id, mobile_wire(session, request_id));
    assert_params(
        &command,
        json!({"workspaceId": WORKSPACE_ID, "ownerId": owner_key(session)}),
    );
    respond(
        connector,
        &command,
        json!({
            "uploadId": upload_id,
            "maxChunkBytes": 16384,
            "maxPcmBytes": 4194304,
            "maxDurationSeconds": 120
        }),
    )
    .await;
    let reply = task.await.expect("asr start task");
    assert_ok_json(&reply);
    assert_eq!(
        reply.typed::<MobileSpeechAsrStartResponse>().upload_id,
        upload_id
    );
}

async fn start_tts_for(
    fixture: &Fixture,
    connector: &mut Client,
    session: &MobileSession,
    request_id: &str,
    playback_id: &str,
) -> MobileSpeechTtsStartResponse {
    let task = fixture.spawn_post(
        "/v1/mobile/speech/tts/start",
        session.access_token.as_str(),
        json!({
            "deviceId": DEVICE_ID,
            "workspaceId": WORKSPACE_ID,
            "sessionId": "ses-tts-1",
            "messageId": "msg-tts-1",
            "requestId": request_id
        }),
    );
    let command = next_command(connector).await;
    assert_eq!(command.method, "speech.tts.start");
    assert_eq!(command.timeout_ms, 120_000);
    assert_eq!(command.request_id, mobile_wire(session, request_id));
    assert_params(
        &command,
        json!({
            "workspaceId": WORKSPACE_ID,
            "ownerId": owner_key(session),
            "sessionId": "ses-tts-1",
            "messageId": "msg-tts-1"
        }),
    );
    respond(
        connector,
        &command,
        json!({
            "playbackId": playback_id,
            "sampleRate": 24000,
            "segmentCount": 1,
            "dispatchBelowMs": 15000,
            "voice": "stella"
        }),
    )
    .await;
    let reply = task.await.expect("tts start task");
    assert_ok_json(&reply);
    reply.typed()
}

async fn seed(database: &PgDatabase) {
    let password_hash = bcrypt::hash(PASSWORD, bcrypt::DEFAULT_COST).expect("bcrypt hash");
    for (id, email, role) in [
        ("usr-speech", OWNER_EMAIL, "owner"),
        ("usr-noscope", NO_SCOPE_EMAIL, "member"),
    ] {
        sqlx::query(
            "INSERT INTO users
             (id, email, display_name, password_hash, role, status, created_at, updated_at)
             VALUES ($1, $2, 'Speech User', $3, $4, 'active', now(), now())",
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
        (
            DEVICE_ID,
            "dct-speech",
            serde_json::json!(["read", "prompt", "speech"]),
        ),
        (
            NO_SPEECH_DEVICE_ID,
            "dct-nospeech",
            serde_json::json!(["read", "prompt"]),
        ),
    ] {
        sqlx::query(
            r#"INSERT INTO devices
             (id, device_name, fingerprint, connector_version, owner_user_id, status, workspaces, scopes,
              device_token_hash, created_at, updated_at)
             VALUES ($1, 'Speech Desktop', $1, '0.3.3', 'usr-speech', 'offline',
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

    sqlx::query(
        r#"INSERT INTO access_policies
         (id, name, enabled, member_ids, rules, revision, created_at, updated_at)
         VALUES ('ap-noscope', 'Read and prompt only', true, '["usr-noscope"]'::jsonb,
                 '[{"deviceId":"dev-speech","workspaceIds":["ws-1"],"scopes":["read","prompt"]}]'::jsonb,
                 1, now(), now())"#,
    )
    .execute(database.pool())
    .await
    .expect("seed access policy");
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
