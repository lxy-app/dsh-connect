use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, SessionId, WorkspaceId};
use tokio::sync::Semaphore;

use crate::{
    CommandActor, CommandEnvelope, CommandFailure, Completion, DurableCommandService,
    IdempotencyKey, IdempotencyRecord, IdempotencyStore, IdempotencyStoreError, PromptMode,
    PromptRequest, Submission, request_hash,
};

use super::{
    PromptAccessError, PromptAuthorizer, PromptService, SessionCreateParams,
    SessionModelSelectParams, SessionQueueUpdateParams, encode_params,
};

#[test]
fn session_create_params_match_go_golden_and_preserve_explicit_preset() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../protocol/fixtures/v1/server_compat.json"
    ))
    .expect("fixture");
    let case = fixture["requestHash"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "session create")
        .expect("session create");
    let omitted = encode_params(&SessionCreateParams {
        agent_preset: None,
        workspace_id: "ws_1".to_owned(),
    })
    .expect("omitted params");
    assert_eq!(
        String::from_utf8(omitted.clone()).expect("UTF-8"),
        case["paramsJson"]
    );
    assert_eq!(
        request_hash(
            DurableMethod::SessionCreate,
            &DeviceId::new("dev_alice").expect("device"),
            &omitted,
        ),
        case["sha256"]
    );
    let explicit = encode_params(&SessionCreateParams {
        agent_preset: Some("standard".to_owned()),
        workspace_id: "ws_1".to_owned(),
    })
    .expect("explicit params");
    assert_eq!(
        String::from_utf8(explicit.clone()).expect("UTF-8"),
        r#"{"agentPreset":"standard","workspaceId":"ws_1"}"#
    );
    assert_ne!(
        request_hash(
            DurableMethod::SessionCreate,
            &DeviceId::new("dev_alice").expect("device"),
            &explicit,
        ),
        request_hash(
            DurableMethod::SessionCreate,
            &DeviceId::new("dev_alice").expect("device"),
            &omitted,
        )
    );
}

#[test]
fn model_select_params_match_go_golden() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../protocol/fixtures/v1/server_compat.json"
    ))
    .expect("fixture");
    let case = fixture["requestHash"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "model selection")
        .expect("model selection");
    let params = encode_params(&SessionModelSelectParams {
        model: "model-a".to_owned(),
        provider: "provider-a".to_owned(),
        reasoning_effort: Some("high".to_owned()),
        session_id: "ses_1".to_owned(),
        workspace_id: "ws_1".to_owned(),
    })
    .expect("params");
    assert_eq!(
        String::from_utf8(params.clone()).expect("UTF-8"),
        case["paramsJson"]
    );
    assert_eq!(
        request_hash(
            DurableMethod::SessionModelSelect,
            &DeviceId::new("dev_model").expect("device"),
            &params,
        ),
        case["sha256"]
    );
}

#[test]
fn queue_update_params_use_go_map_order_and_html_escaping() {
    let params = encode_params(&SessionQueueUpdateParams {
        action: "steer".to_owned(),
        item_id: "item<&>".to_owned(),
        session_id: "ses_1".to_owned(),
        workspace_id: "ws_1".to_owned(),
    })
    .expect("params");
    assert_eq!(
        String::from_utf8(params).expect("UTF-8"),
        r#"{"action":"steer","itemId":"item\u003c\u0026\u003e","sessionId":"ses_1","workspaceId":"ws_1"}"#
    );
}

#[tokio::test]
async fn permission_change_at_the_write_point_is_not_submitted() {
    let store = Arc::new(TestStore::default());
    let transport = Arc::new(FenceTransport::new());
    let authorizer = Arc::new(SequenceAuthorizer::new(true));
    let prompts = PromptService::new(
        DurableCommandService::new(store.clone(), transport.clone()),
        authorizer,
    );
    let result = prompts
        .execute(prompt_request("req-revoked"))
        .await
        .expect("prompt result");
    let error = result.as_ref().as_ref().expect_err("forbidden");
    assert_eq!(error.code, "forbidden");
    assert_eq!(transport.writes.load(Ordering::SeqCst), 0);
    assert_eq!(store.completions.load(Ordering::SeqCst), 0);
    prompts.shutdown().await;
}

#[tokio::test]
async fn revocation_waits_until_the_submission_permit_releases() {
    let store = Arc::new(TestStore::default());
    let transport = Arc::new(FenceTransport::new());
    let prompts = PromptService::new(
        DurableCommandService::new(store, transport.clone()),
        Arc::new(SequenceAuthorizer::new(false)),
    );
    let revocation = prompts.revocation_gate();
    let executing = tokio::spawn({
        let prompts = prompts.clone();
        async move { prompts.execute(prompt_request("req-fence")).await }
    });
    transport
        .started
        .clone()
        .acquire()
        .await
        .expect("write started")
        .forget();
    let revoking = tokio::spawn(async move {
        let _guard = revocation.lock_revocation().await;
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !revoking.is_finished(),
        "revocation must wait for the socket write"
    );
    transport.finish.add_permits(1);
    let result = executing
        .await
        .expect("prompt task")
        .expect("prompt service");
    assert!(result.as_ref().is_ok());
    revoking.await.expect("revocation completed");
    assert_eq!(transport.writes.load(Ordering::SeqCst), 1);
    prompts.shutdown().await;
}

fn prompt_request(request_id: &str) -> PromptRequest {
    PromptRequest {
        actor: CommandActor::Bootstrap,
        request_id: RequestId::new(request_id).expect("request"),
        device_id: DeviceId::new("dev-1").expect("device"),
        workspace_id: WorkspaceId::new("ws-1").expect("workspace"),
        session_id: SessionId::new("ses-1").expect("session"),
        mode: PromptMode::Queue,
        text: "continue".to_owned(),
        timeout: Duration::from_secs(2),
        attachments: Vec::new(),
        expert: None,
    }
}

struct SequenceAuthorizer {
    calls: AtomicUsize,
    deny_second: AtomicBool,
}

impl SequenceAuthorizer {
    fn new(deny_second: bool) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            deny_second: AtomicBool::new(deny_second),
        }
    }
}

#[async_trait]
impl PromptAuthorizer for SequenceAuthorizer {
    async fn allow_prompt(
        &self,
        _: &CommandActor,
        _: &DeviceId,
        _: &WorkspaceId,
    ) -> Result<bool, PromptAccessError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(!(self.deny_second.load(Ordering::SeqCst) && call == 1))
    }
}

#[derive(Default)]
struct TestStore {
    completions: AtomicUsize,
}

#[async_trait]
impl IdempotencyStore for TestStore {
    async fn find(
        &self,
        _: &IdempotencyKey,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        Ok(None)
    }

    async fn complete(&self, _: &IdempotencyRecord) -> Result<Completion, IdempotencyStoreError> {
        self.completions.fetch_add(1, Ordering::SeqCst);
        Ok(Completion::Completed)
    }
}

struct FenceTransport {
    started: Arc<Semaphore>,
    finish: Arc<Semaphore>,
    writes: AtomicUsize,
}

impl FenceTransport {
    fn new() -> Self {
        Self {
            started: Arc::new(Semaphore::new(0)),
            finish: Arc::new(Semaphore::new(0)),
            writes: AtomicUsize::new(0),
        }
    }
}

#[async_trait]
impl crate::CommandTransport for FenceTransport {
    async fn execute(&self, command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
        let permit = match command.submission_fence {
            Some(fence) => Some(fence.acquire().await.map_err(|error| CommandFailure {
                error,
                submission: Submission::NotSubmitted,
            })?),
            None => None,
        };
        self.started.add_permits(1);
        self.finish.acquire().await.expect("finish write").forget();
        self.writes.fetch_add(1, Ordering::SeqCst);
        drop(permit);
        Ok(br#"{"status":"accepted"}"#.to_vec())
    }
}
