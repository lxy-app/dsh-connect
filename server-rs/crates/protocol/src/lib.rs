//! Stable wire contracts owned by the repository's versioned protocol files.

use serde::Serialize;

pub mod admin_access;
mod admin_interactions;
mod admin_operations;
mod attachment;
pub use admin_operations::{
    AdminAccessWarning, AdminAuditEntry, AdminDeviceCounts, AdminOverviewResponse,
    AdminPendingRequest, AdminPromptTrendPoint, AdminSessionMetadata, AdminUserCounts,
};
mod admin_settings;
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
pub use attachment::{MobileAttachment, MobileAttachmentUploadResult, MobilePromptAttachment};
pub use connector::{
    CommandFrame, ConnectorError, ConnectorErrorFrame, ConnectorHeader, ConnectorRequestFrame,
    ConnectorResultFrame,
};
pub use events::{
    EventErrorFrame, EventFrame, FollowResultFrame, SessionFollowParams, SessionListParams,
    SessionTranscriptParams, SessionUnfollowParams,
};
pub use expert::{
    MobileGeneratedExpert, MobileGeneratedExpertListResponse, MobileGeneratedExpertRef,
    MobileSessionExpertResponse, SessionExpertGetParams, SessionExpertRef,
};
pub use go_json::to_go_json;
pub use interaction::{
    InteractionAnswer, InteractionAudienceParams, InteractionAudienceResponse, InteractionQuestion,
    InteractionQuestionOption, InteractionRequestData, InteractionResolvedData,
    InteractionRespondParams, MobileInteraction, MobileInteractionDecisionRequest,
    MobileInteractionListResponse,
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
    ConnectorTranscript, MobileExpertRejection, MobileMessage, MobileTranscriptResponse,
};

/// Current WebSocket and REST error-envelope version.
pub const VERSION_V1: u32 = 1;

/// Versioned REST error used by the authenticated Connector entry point.
#[derive(Debug, Clone, Serialize)]
pub struct ApiErrorResponse {
    pub v: u32,
    pub error: ApiError,
}

#[derive(Debug, Clone, Serialize)]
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
