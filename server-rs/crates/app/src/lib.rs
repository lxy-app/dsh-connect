//! Application use cases and ports. No HTTP or SQL types cross this boundary.

mod access_policy;
mod admin;
pub mod admin_access;
mod admin_operations;
pub use admin_operations::{AdminOperationsError, AdminOperationsStore, PromptTrendDay};
mod admin_settings;
mod attachment;
mod desktop_grants;
mod device;
mod durable_command;
mod durable_state;
mod event;
mod health;
mod idempotency;
mod idempotency_store;
mod invitation;
mod mobile_auth;
mod pairing;
pub mod preview_worker_metrics;
pub mod process_metrics;
mod prompt;
mod revocation;

pub use access_policy::{
    AccessPolicy, AccessPolicyChange, AccessPolicyError, AccessPolicyRule, AccessPolicyService,
    AccessPolicyStore, CreateAccessPolicy, UpdateAccessPolicy,
};
pub use admin::{
    AdminError, AdminService, AdminSession, AdminStore, AdminUser, ApprovalPolicy, AuditEntry,
    AuditOverview, AuditPage, AuditQuery, CreateUserInput, UpdateUserInput, UserUpdateOutcome,
};
pub use admin_settings::AdminSettingsStore;
pub use attachment::{
    AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentPart, AttachmentRecord,
    AttachmentStore,
};
pub use desktop_grants::{DesktopGrantError, DesktopGrantService, DesktopGrantStore};
pub use device::{
    AdminDevice, DeviceIdentity, DeviceStore, DeviceStoreError, MobileVisibilityRevoker,
    device_token_hash,
};
pub use durable_command::{
    CommandAuthorization, CommandEnvelope, CommandFailure, CommandIdentity, CommandRequest,
    CommandResult, CommandServiceError, CommandTransport, CommandTransportProvider,
    DurableCommandService, Submission, SubmissionFence, SubmissionPermit,
};
pub use durable_state::{
    DurableClaim, DurableCommandRecord, DurableCommandState, DurableStateStore,
    MemoryDurableStateStore,
};
pub use event::{CancelAuthorizer, EventAuthorizer, SpeechAuthorizer};
pub use health::{HealthReport, HealthService, HealthStatus};
pub use idempotency::{mobile_wire_request_id, request_hash, restore_mobile_request_id};
pub use idempotency_store::{
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    IdempotencyStoreError, PromptRequestIdStore, StoredCommandError, StoredOutcome,
};
pub use invitation::{
    ActivateInvitationInput, ActivateRequestInput, ActivatedInvitationUser, ActivatedSession,
    ActivationSessionInput, ConfirmEmailVerification, ConfirmedEmailVerification,
    CreatedEmailVerification, CreatedInvitation, EmailVerificationInfo, Invitation,
    InvitationAuditEntry, InvitationEmailSendError, InvitationEmailSender, InvitationError,
    InvitationService, InvitationStatus, InvitationStore, InvitationUserView, NewEmailVerification,
    NewInvitation,
};
pub use mobile_auth::{
    MobileActor, MobileAuthConfig, MobileAuthError, MobileAuthService, MobileAuthStore,
    MobileCredential, MobileDevice, MobileLoginInput, MobileLoginUser, MobilePlatform,
    MobileSession, MobileSessionRevoker, MobileStoreError, MobileUser, RefreshRotation,
    normalize_mobile_email,
};
pub(crate) use pairing::validate_grants;
pub use pairing::{
    NewPairingDevice, PairingChallenge, PairingCode, PairingCodeView, PairingComplete,
    PairingError, PairingService, PairingStore, Workspace,
};
pub use preview_worker_metrics::{
    PreviewWorkerMetricsOutcome, PreviewWorkerMetricsSnapshot, PreviewWorkerMetricsSource,
    PreviewWorkerMetricsUnavailable,
};
pub use process_metrics::{
    ProcessMetricsReading, ProcessMetricsSnapshot, ProcessMetricsSource,
    SYSTEM_METRICS_MAX_SNAPSHOT_AGE,
};
pub use prompt::{
    GeneratedExpertRef, ModelSelection, PromptAccessError, PromptAuthorizer, PromptError,
    PromptMode, PromptRequest, PromptRevocationGate, PromptService, SessionCreateRequest,
};
pub use revocation::{
    MobileEventIdentity, RevocationReason, RevocationRegistry, RevocationState,
    RevocationSubscription,
};
