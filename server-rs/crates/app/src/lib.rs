//! Application use cases and ports. No HTTP or SQL types cross this boundary.

mod access_policy;
mod admin;
mod attachment;
mod device;
mod durable_command;
mod event;
mod health;
mod idempotency;
mod idempotency_store;
mod mobile_auth;
mod pairing;
mod prompt;
mod revocation;

pub use access_policy::{
    AccessPolicy, AccessPolicyChange, AccessPolicyError, AccessPolicyRule, AccessPolicyService,
    AccessPolicyStore, CreateAccessPolicy, UpdateAccessPolicy,
};
pub use admin::{
    AdminError, AdminService, AdminSession, AdminStore, AdminUser, ApprovalPolicy, AuditEntry,
    AuditOverview, AuditPage, AuditQuery,
};
pub use attachment::{
    AttachmentBlob, AttachmentError, AttachmentPart, AttachmentRecord, AttachmentStore,
};
pub use device::{AdminDevice, DeviceIdentity, DeviceStore, DeviceStoreError, device_token_hash};
pub use durable_command::{
    CommandEnvelope, CommandFailure, CommandIdentity, CommandRequest, CommandResult,
    CommandServiceError, CommandTransport, CommandTransportProvider, DurableCommandService,
    Submission, SubmissionFence, SubmissionPermit,
};
pub use event::{EventAuthorizer, SpeechAuthorizer};
pub use health::{HealthReport, HealthService, HealthStatus};
pub use idempotency::{mobile_wire_request_id, request_hash, restore_mobile_request_id};
pub use idempotency_store::{
    CommandActor, Completion, IdempotencyKey, IdempotencyRecord, IdempotencyStore,
    IdempotencyStoreError, PromptRequestIdStore, StoredCommandError, StoredOutcome,
};
pub use mobile_auth::{
    MobileActor, MobileAuthConfig, MobileAuthError, MobileAuthService, MobileAuthStore,
    MobileCredential, MobileDevice, MobileLoginInput, MobileLoginUser, MobilePlatform,
    MobileSession, MobileSessionRevoker, MobileStoreError, MobileUser, RefreshRotation,
    normalize_mobile_email,
};
pub use pairing::{
    NewPairingDevice, PairingChallenge, PairingCode, PairingCodeView, PairingComplete,
    PairingError, PairingService, PairingStore, Workspace,
};
pub use prompt::{
    GeneratedExpertRef, ModelSelection, PromptAccessError, PromptAuthorizer, PromptError,
    PromptMode, PromptRequest, PromptRevocationGate, PromptService,
};
pub use revocation::{
    MobileEventIdentity, RevocationReason, RevocationRegistry, RevocationState,
    RevocationSubscription,
};
