//! Stable wire contracts owned by the repository's versioned protocol files.

use serde::{Deserialize, Serialize};

pub mod admin_access;
mod admin_interactions;
mod admin_operations;
mod admin_preview_worker_metrics;
mod attachment;
mod invitation;
pub use admin_operations::{
    AdminAccessWarning, AdminAuditEntry, AdminDeviceCounts, AdminOverviewResponse,
    AdminPendingRequest, AdminPromptTrendPoint, AdminSessionMetadata, AdminUserCounts,
};
pub use admin_preview_worker_metrics::{PreviewWorkerMetrics, PreviewWorkerMetricsStatus};
mod admin_settings;
pub mod admin_system_metrics;
mod connector;
mod events;
mod expert;
mod go_json;
mod interaction;
mod mobile;
mod mobile_controls;
mod mobile_feedback;
mod model;
mod pairing;
mod rest;
mod speech;
mod transcript;

pub use admin_interactions::{AdminInteractionDetail, AdminInteractionListResponse};
pub use admin_settings::AdminRuntimeSettings;
pub use admin_system_metrics::{AdminSystemMetrics, AdminSystemMetricsStatus};
pub use attachment::{MobileAttachment, MobileAttachmentUploadResult, MobilePromptAttachment};
pub use connector::{
    CommandFrame, ConnectorError, ConnectorErrorFrame, ConnectorHeader, ConnectorRequestFrame,
    ConnectorResultFrame,
};
pub use events::{
    EventErrorFrame, EventFrame, FollowResultFrame, SessionFollowParams, SessionListParams,
    SessionMessageFetchParams, SessionSyncParams, SessionTranscriptParams, SessionUnfollowParams,
};
pub use expert::{
    MobileGeneratedExpert, MobileGeneratedExpertListResponse, MobileGeneratedExpertRef,
};
pub use go_json::to_go_json;
pub use interaction::{
    InteractionAnswer, InteractionAudienceParams, InteractionAudienceResponse, InteractionQuestion,
    InteractionQuestionApproval, InteractionQuestionApprovalRemember, InteractionQuestionOption,
    InteractionRequestData, InteractionResolvedData, InteractionRespondParams, MobileInteraction,
    MobileInteractionDecisionRequest, MobileInteractionListResponse,
};
pub use invitation::{
    AdminCreateInvitationRequest, AdminCreateInvitationResponse, AdminInvitation,
    AdminInvitationListResponse, AdminInvitationUser, InvitationActivateRequest,
    InvitationActivateResponse, InvitationActivatedUser, InvitationEmailVerificationConfirmRequest,
    InvitationEmailVerificationConfirmResponse, InvitationEmailVerificationCreateRequest,
    InvitationEmailVerificationResponse, InvitationValidateRequest, InvitationValidateResponse,
};
pub use mobile::{
    MobileDeviceResponse, MobileLoginRequest, MobileMeResponse, MobilePromptRequest,
    MobileQueueAck, MobileQueueCursor, MobileQueueItem, MobileQueuePage, MobileQueueUpdateRequest,
    MobileRefreshRequest, MobileSessionCreateRequest, MobileSessionResponse, MobileUserResponse,
    SessionCreateResult, SessionQueueListParams,
};
pub use mobile_controls::{
    MobileCancelRequest, MobileSessionPresetResponse, MobileWorkspaceListResponse,
    MobileWorkspaceSummary, MobileWorkspaceView, SessionPresetGetParams,
};
pub use mobile_feedback::{
    MOBILE_FEEDBACK_CATEGORIES, MobileMessageFeedback, MobileMessageFeedbackDeleteRequest,
    MobileMessageFeedbackDeleteResponse, MobileMessageFeedbackListResponse,
    MobileMessageFeedbackPutRequest, SessionFeedbackDeleteParams, SessionFeedbackListParams,
    SessionFeedbackPutParams, is_mobile_feedback_category,
};
pub use model::{
    MobileModelCatalogResponse, MobileModelSelectRequest, MobileModelSelectResponse,
    ModelSelection, SessionModelCatalogParams, SessionModelSelectParams,
};
pub use pairing::{
    DesktopCodeResponse, PairAuthorize, PairChallenge, PairComplete, PairStart,
    PairUpdateGrantsParams, PairWorkspace,
};
pub use rest::{ContentPart, SessionCancelRequest, SessionCreateRequest, SessionPromptRequest};
pub use speech::{
    MobileSpeechAsrCancelRequest, MobileSpeechAsrCancelResponse, MobileSpeechAsrCatalog,
    MobileSpeechAsrChunkRequest, MobileSpeechAsrChunkResponse, MobileSpeechAsrFinishRequest,
    MobileSpeechAsrStartRequest, MobileSpeechAsrStartResponse, MobileSpeechAsrTranscript,
    MobileSpeechCatalogResponse, MobileSpeechTtsCatalog, MobileSpeechTtsNextRequest,
    MobileSpeechTtsNextResponse, MobileSpeechTtsStartRequest, MobileSpeechTtsStartResponse,
    MobileSpeechTtsStopRequest, MobileSpeechTtsStopResponse, SpeechAsrCancelParams,
    SpeechAsrChunkParams, SpeechAsrFinishParams, SpeechAsrStartParams, SpeechCatalogParams,
    SpeechTtsNextParams, SpeechTtsStartParams, SpeechTtsStopParams,
};
pub use transcript::{
    ConnectorSessionSync, ConnectorTranscript, MobileExpertDisplay, MobileExpertRejection,
    MobileMessage, MobileMessageContent, MobileSessionSyncResponse, MobileTranscriptResponse,
    MobileTurnInfo,
};

/// Current WebSocket and REST error-envelope version.
pub const VERSION_V1: u32 = 1;

/// Versioned REST error used by the authenticated Connector entry point.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiErrorResponse {
    pub v: u32,
    pub error: ApiError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<serde_json::value::RawValue>>,
}

impl ApiErrorResponse {
    pub fn new(code: &str, message: &str, retryable: bool) -> Self {
        Self {
            v: VERSION_V1,
            error: ApiError {
                code: code.to_owned(),
                message: message.to_owned(),
                retryable,
                details: None,
            },
        }
    }

    pub fn with_details(mut self, details: Box<serde_json::value::RawValue>) -> Self {
        self.error.details = Some(details);
        self
    }
}

#[cfg(test)]
mod error_wire_tests {
    use serde_json::json;

    use super::{ApiErrorResponse, VERSION_V1};

    #[test]
    fn api_error_response_roundtrips_and_keeps_omitempty_details() {
        let without_details = ApiErrorResponse::new("not_found", "user not found", false);
        let encoded = serde_json::to_string(&without_details).expect("serialize error");
        assert_eq!(
            encoded,
            r#"{"v":1,"error":{"code":"not_found","message":"user not found","retryable":false}}"#
        );
        assert!(
            !encoded.contains("details"),
            "omitempty must omit nil details"
        );
        let decoded: ApiErrorResponse = serde_json::from_str(&encoded).expect("deserialize error");
        assert_eq!(decoded.v, VERSION_V1);
        assert_eq!(decoded.error.code, "not_found");
        assert_eq!(decoded.error.message, "user not found");
        assert!(!decoded.error.retryable);
        assert!(decoded.error.details.is_none());

        let raw = serde_json::value::RawValue::from_string(
            json!({"deviceId": "dev_1", "submitted": false}).to_string(),
        )
        .expect("raw details");
        let with_details = without_details.clone().with_details(raw);
        let reencoded = serde_json::to_value(&with_details).expect("serialize with details");
        assert_eq!(
            reencoded["error"]["details"],
            json!({"deviceId": "dev_1", "submitted": false})
        );
        let decoded_with_details: ApiErrorResponse =
            serde_json::from_value(reencoded).expect("deserialize with details");
        let details: serde_json::Value = serde_json::from_str(
            decoded_with_details
                .error
                .details
                .as_deref()
                .map(serde_json::value::RawValue::get)
                .expect("details present"),
        )
        .expect("parse details");
        assert_eq!(details, json!({"deviceId": "dev_1", "submitted": false}));
        assert!(
            serde_json::to_value(&without_details).expect("reencode")["error"]
                .get("details")
                .is_none()
        );
    }
}

/// Process-local health response. This is not part of the public v1 API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HealthResponse {
    pub status: String,
}

impl HealthResponse {
    pub fn new(status: impl Into<String>) -> Self {
        Self {
            status: status.into(),
        }
    }
}
