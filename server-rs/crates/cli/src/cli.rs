//! Command-line argument definitions (`clap` derive, parsed with `try_parse_from`).
//!
//! Plaintext `--token` and `--password` flags intentionally do not exist.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "dsh-connect",
    version,
    about = "Manage DSH Connect through its versioned Server API",
    subcommand_required = true,
    arg_required_else_help = false
)]
pub struct Cli {
    #[command(flatten)]
    pub global: GlobalArgs,
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum OutputFormat {
    Json,
    Text,
}

#[derive(Debug, Args)]
pub struct GlobalArgs {
    /// Server base URL (overrides DSH_CONNECT_URL; no production default).
    #[arg(long = "server", value_name = "URL", global = true)]
    pub server: Option<String>,

    /// Account profile name used for the OS keyring entry.
    #[arg(
        long = "account",
        value_name = "NAME",
        global = true,
        default_value = "default"
    )]
    pub account: String,

    /// Total HTTP request timeout in milliseconds (1..=600000).
    #[arg(
        long = "timeout-ms",
        value_name = "MS",
        global = true,
        default_value_t = 30_000,
        value_parser = clap::value_parser!(u64).range(1..=600_000)
    )]
    pub timeout_ms: u64,

    /// Additional PEM CA certificate bundle for HTTPS (verification stays on).
    #[arg(long = "ca-cert", value_name = "PEM_FILE", global = true)]
    pub ca_cert: Option<PathBuf>,

    /// Allow plain HTTP to non-loopback hosts (loopback HTTP is always allowed).
    #[arg(long = "allow-insecure-http", global = true)]
    pub allow_insecure_http: bool,

    /// Output format for successful responses (errors are always JSON).
    #[arg(
        long = "output",
        value_enum,
        global = true,
        default_value_t = OutputFormat::Json
    )]
    pub output: OutputFormat,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Manage authentication sessions and credentials.
    Auth {
        #[command(subcommand)]
        command: AuthCommand,
    },
    /// Read management overview counts and activity.
    Overview {
        /// IANA time zone for todayPrompts/promptTrend (query `tz`).
        #[arg(long = "tz", value_name = "IANA")]
        tz: Option<String>,
    },
    /// User administration reads and writes.
    Users {
        #[command(subcommand)]
        command: UsersCommand,
    },
    /// Desktop device reads and writes.
    Devices {
        #[command(subcommand)]
        command: DevicesCommand,
    },
    /// Mobile login device reads and revoke.
    #[command(name = "mobile-devices")]
    MobileDevices {
        #[command(subcommand)]
        command: MobileDevicesCommand,
    },
    /// Session metadata, history page reads and session writes (writes: bootstrap API).
    Sessions {
        #[command(subcommand)]
        command: SessionsCommand,
    },
    /// Pending approval/question reads (Admin proxy-answer intentionally never exists).
    Interactions {
        #[command(subcommand)]
        command: ListSubcommand,
    },
    /// Access policy reads and writes.
    Policies {
        #[command(subcommand)]
        command: PoliciesCommand,
    },
    /// Remote approval policy reads and update.
    #[command(name = "approval-policy")]
    ApprovalPolicy {
        #[command(subcommand)]
        command: ApprovalPolicyCommand,
    },
    /// Desktop pairing-code lifecycle reads and create.
    #[command(name = "pairing-codes")]
    PairingCodes {
        #[command(subcommand)]
        command: PairingCodesCommand,
    },
    /// Invitation lifecycle reads and create/revoke.
    Invitations {
        #[command(subcommand)]
        command: InvitationsCommand,
    },
    /// Audit entry reads.
    Audit {
        #[command(subcommand)]
        command: AuditCommand,
    },
    /// Runtime settings reads.
    Settings {
        #[command(subcommand)]
        command: GetSubcommand,
    },
}

#[derive(Debug, Subcommand)]
pub enum ListSubcommand {
    List,
}

#[derive(Debug, Subcommand)]
pub enum GetSubcommand {
    Get,
}

#[derive(Debug, Subcommand)]
pub enum AuthCommand {
    /// Verify current credential with `GET /v1/admin/auth/me`.
    Status,
    /// Log in via `POST /v1/admin/auth/login` (password via stdin or env).
    Login(AuthLoginArgs),
    /// Revoke session and clear local keyring credential.
    Logout,
}

#[derive(Debug, Args)]
pub struct AuthLoginArgs {
    /// Admin account email.
    #[arg(long = "email", value_name = "EMAIL")]
    pub email: String,

    /// Read password from standard input (takes precedence over DSH_CONNECT_PASSWORD).
    #[arg(long = "password-stdin")]
    pub password_stdin: bool,

    /// Print the issued token in `data.token` instead of storing it in keyring.
    #[arg(long = "print-token")]
    pub print_token: bool,
}

#[derive(Debug, Subcommand)]
pub enum UsersCommand {
    List,
    #[command(name = "access-preview")]
    AccessPreview(UserIdArgs),
    /// Create an Admin user (password via stdin/env; requires --yes or --dry-run).
    Create(UserCreateArgs),
    /// Partially update a user (requires --yes or --dry-run).
    Update(UserUpdateArgs),
    /// Delete a user (owner only on Server; 204; requires --yes or --dry-run).
    Delete(UserIdWriteArgs),
}

#[derive(Debug, Args)]
pub struct UserIdArgs {
    /// User ID positional form.
    #[arg(value_name = "USER_ID")]
    pub user_id_pos: Option<String>,

    /// User ID flag form (alternative to positional USER_ID).
    #[arg(long = "user-id", value_name = "USER_ID")]
    pub user_id: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum DevicesCommand {
    List,
    /// Rename a desktop device (requires --yes or --dry-run).
    Rename(DeviceRenameArgs),
    /// Revoke a desktop device credential (requires --yes or --dry-run).
    Revoke(DeviceTargetArgs),
    /// Delete a desktop device record (204; requires --yes or --dry-run).
    Delete(DeviceTargetArgs),
}

#[derive(Debug, Subcommand)]
pub enum MobileDevicesCommand {
    List,
    /// Revoke a mobile login device (requires --yes or --dry-run).
    Revoke(MobileDeviceRevokeArgs),
}

#[derive(Debug, Subcommand)]
pub enum PoliciesCommand {
    List,
    /// Create an access policy (requires --yes or --dry-run).
    Create(PolicyCreateArgs),
    /// Update an access policy with revision CAS (requires --revision and --yes/--dry-run).
    Update(PolicyUpdateArgs),
    /// Delete an access policy at a revision (204; query revision).
    Delete(PolicyDeleteArgs),
}

#[derive(Debug, Subcommand)]
pub enum ApprovalPolicyCommand {
    Get,
    /// Update remote approval settings with revision CAS (requires --revision).
    Update(ApprovalPolicyUpdateArgs),
}

#[derive(Debug, Subcommand)]
pub enum PairingCodesCommand {
    List,
    /// Issue a one-time desktop pairing code (code hidden unless --print-code).
    Create(PairingCodeCreateArgs),
}

#[derive(Debug, Subcommand)]
pub enum InvitationsCommand {
    List,
    /// Create an invitation (code hidden unless --print-code; body at least {}).
    Create(InvitationCreateArgs),
    /// Revoke an invitation (no request body; requires --yes or --dry-run).
    Revoke(InvitationRevokeArgs),
}

// Shared write gates: `--yes` or `--dry-run` (mutually exclusive) and `--request-id`.
#[derive(Debug, Clone, Args)]
pub struct WriteGateArgs {
    /// Execute the write once; required to send any write HTTP request.
    #[arg(long = "yes", conflicts_with = "dry_run")]
    pub yes: bool,

    /// Print an offline redacted request plan (zero network and zero stdin reads).
    #[arg(long = "dry-run")]
    pub dry_run: bool,

    /// Explicit stable requestId for idempotent retry (default: generated once via getrandom).
    #[arg(long = "request-id", value_name = "ID")]
    pub request_id: Option<String>,
}

#[derive(Debug, Args)]
pub struct UserCreateArgs {
    #[arg(long = "email", value_name = "EMAIL")]
    pub email: Option<String>,

    #[arg(long = "display-name", alias = "name", value_name = "NAME")]
    pub display_name: Option<String>,

    #[arg(long = "role", value_name = "ROLE")]
    pub role: Option<String>,

    #[arg(long = "password-stdin")]
    pub password_stdin: bool,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct UserUpdateArgs {
    #[arg(value_name = "USER_ID")]
    pub user_id_pos: Option<String>,

    #[arg(long = "user-id", value_name = "USER_ID")]
    pub user_id: Option<String>,

    #[arg(long = "display-name", alias = "name", value_name = "NAME")]
    pub display_name: Option<String>,

    #[arg(long = "role", value_name = "ROLE")]
    pub role: Option<String>,

    #[arg(long = "status", value_name = "STATUS")]
    pub status: Option<String>,

    #[arg(long = "password-stdin")]
    pub password_stdin: bool,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct UserIdWriteArgs {
    #[arg(value_name = "USER_ID")]
    pub user_id_pos: Option<String>,

    #[arg(long = "user-id", value_name = "USER_ID")]
    pub user_id: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct DeviceRenameArgs {
    #[arg(value_name = "DEVICE_ID")]
    pub device_id_pos: Option<String>,

    #[arg(long = "device-id", alias = "device", value_name = "DEVICE_ID")]
    pub device_id: Option<String>,

    #[arg(long = "device-name", alias = "name", value_name = "NAME")]
    pub device_name: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct DeviceTargetArgs {
    #[arg(value_name = "DEVICE_ID")]
    pub device_id_pos: Option<String>,

    #[arg(long = "device-id", alias = "device", value_name = "DEVICE_ID")]
    pub device_id: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct MobileDeviceRevokeArgs {
    #[arg(value_name = "MOBILE_DEVICE_ID")]
    pub mobile_device_id_pos: Option<String>,

    #[arg(
        long = "mobile-device-id",
        alias = "device-id",
        value_name = "MOBILE_DEVICE_ID"
    )]
    pub mobile_device_id: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct PolicyCreateArgs {
    #[arg(long = "name", value_name = "NAME")]
    pub name: Option<String>,

    #[arg(long = "description", value_name = "TEXT")]
    pub description: Option<String>,

    #[arg(
        long = "enabled",
        value_name = "BOOL",
        num_args = 0..=1,
        default_missing_value = "true",
        value_parser = clap::builder::BoolishValueParser::new()
    )]
    pub enabled: Option<bool>,

    #[arg(long = "member-id", value_name = "USER_ID")]
    pub member_id: Vec<String>,

    /// JSON array of policy rules: `[{"deviceId":"dev_1","workspaceIds":["ws_1"],"scopes":["read"]}]`.
    #[arg(long = "rules", value_name = "JSON_ARRAY")]
    pub rules: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct PolicyUpdateArgs {
    #[arg(value_name = "POLICY_ID")]
    pub policy_id_pos: Option<String>,

    #[arg(long = "policy-id", value_name = "POLICY_ID")]
    pub policy_id: Option<String>,

    /// Current policy revision for optimistic concurrency (required, >= 1).
    #[arg(long = "revision", value_name = "N")]
    pub revision: Option<i64>,

    #[arg(long = "name", value_name = "NAME")]
    pub name: Option<String>,

    #[arg(long = "description", value_name = "TEXT")]
    pub description: Option<String>,

    #[arg(
        long = "enabled",
        value_name = "BOOL",
        num_args = 0..=1,
        default_missing_value = "true",
        value_parser = clap::builder::BoolishValueParser::new()
    )]
    pub enabled: Option<bool>,

    #[arg(long = "member-id", value_name = "USER_ID")]
    pub member_id: Vec<String>,

    #[arg(long = "rules", value_name = "JSON_ARRAY")]
    pub rules: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct PolicyDeleteArgs {
    #[arg(value_name = "POLICY_ID")]
    pub policy_id_pos: Option<String>,

    #[arg(long = "policy-id", value_name = "POLICY_ID")]
    pub policy_id: Option<String>,

    /// Current policy revision for optimistic concurrency (required, query `revision`).
    #[arg(long = "revision", value_name = "N")]
    pub revision: Option<i64>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct ApprovalPolicyUpdateArgs {
    #[arg(
        long = "remote-enabled",
        value_name = "BOOL",
        num_args = 0..=1,
        default_missing_value = "true",
        value_parser = clap::builder::BoolishValueParser::new()
    )]
    pub remote_enabled: Option<bool>,

    #[arg(long = "ttl-seconds", value_name = "SEC")]
    pub ttl_seconds: Option<i64>,

    /// Current approval policy revision (required, >= 1).
    #[arg(long = "revision", value_name = "N")]
    pub revision: Option<i64>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct PairingCodeCreateArgs {
    /// Print the one-time plaintext pairing code in `data.code` (default omits it).
    #[arg(long = "print-code")]
    pub print_code: bool,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct InvitationCreateArgs {
    #[arg(long = "expires-in-hours", value_name = "HOURS")]
    pub expires_in_hours: Option<i64>,

    #[arg(long = "note", alias = "internal-note", value_name = "TEXT")]
    pub note: Option<String>,

    /// Print the one-time plaintext invitation code in `data.code` (default omits it).
    #[arg(long = "print-code")]
    pub print_code: bool,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct InvitationRevokeArgs {
    #[arg(value_name = "INVITATION_ID")]
    pub invitation_id_pos: Option<String>,

    #[arg(long = "invitation-id", value_name = "INVITATION_ID")]
    pub invitation_id: Option<String>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct SessionCreateArgs {
    #[arg(long = "device", alias = "device-id", value_name = "DEVICE_ID")]
    pub device: Option<String>,

    #[arg(
        long = "workspace",
        alias = "workspace-id",
        value_name = "WORKSPACE_ID"
    )]
    pub workspace: Option<String>,

    /// Connector command timeout in ms 1..=120000 (body `timeoutMs`).
    #[arg(long = "command-timeout-ms", value_name = "MS")]
    pub command_timeout_ms: Option<u64>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct SessionPromptArgs {
    #[arg(value_name = "SESSION_ID")]
    pub session_id_pos: Option<String>,

    #[arg(long = "session-id", value_name = "SESSION_ID")]
    pub session_id: Option<String>,

    #[arg(long = "device", alias = "device-id", value_name = "DEVICE_ID")]
    pub device: Option<String>,

    /// `queue` or `steer` (required for session prompt).
    #[arg(long = "mode", value_name = "MODE")]
    pub mode: Option<String>,

    /// Non-empty text prompt part (repeatable `--text` produces multiple parts).
    #[arg(long = "text", alias = "content", value_name = "TEXT")]
    pub text: Vec<String>,

    #[arg(long = "client-time-zone", value_name = "TZ")]
    pub client_time_zone: Option<String>,

    #[arg(long = "command-timeout-ms", value_name = "MS")]
    pub command_timeout_ms: Option<u64>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Args)]
pub struct SessionCancelArgs {
    #[arg(value_name = "SESSION_ID")]
    pub session_id_pos: Option<String>,

    #[arg(long = "session-id", value_name = "SESSION_ID")]
    pub session_id: Option<String>,

    #[arg(long = "device", alias = "device-id", value_name = "DEVICE_ID")]
    pub device: Option<String>,

    #[arg(long = "command-timeout-ms", value_name = "MS")]
    pub command_timeout_ms: Option<u64>,

    #[command(flatten)]
    pub write: WriteGateArgs,
}

#[derive(Debug, Subcommand)]
pub enum SessionsCommand {
    /// `GET /v1/admin/sessions`; `--device`/`--workspace` filter locally only.
    List(SessionListArgs),
    /// `GET /v1/sessions/{sessionId}/page` (bootstrap token only; requires `--device`).
    Page(SessionPageArgs),
    /// `POST /v1/sessions` (bootstrap API; durable `requestId`).
    Create(SessionCreateArgs),
    /// `POST /v1/sessions/{sessionId}/prompt` (bootstrap API; durable `requestId`).
    Prompt(SessionPromptArgs),
    /// `POST /v1/sessions/{sessionId}/cancel` (bootstrap API; `requestId`).
    Cancel(SessionCancelArgs),
}

#[derive(Debug, Args)]
pub struct SessionListArgs {
    /// Filter returned sessions by exact deviceId locally (not sent as query).
    #[arg(long = "device", alias = "device-id", value_name = "DEVICE_ID")]
    pub device: Option<String>,

    /// Filter returned sessions by exact workspaceId locally (not sent as query).
    #[arg(
        long = "workspace",
        alias = "workspace-id",
        value_name = "WORKSPACE_ID"
    )]
    pub workspace: Option<String>,
}

#[derive(Debug, Args)]
pub struct SessionPageArgs {
    /// Session ID positional form.
    #[arg(value_name = "SESSION_ID")]
    pub session_id_pos: Option<String>,

    /// Session ID flag form (alternative to positional SESSION_ID).
    #[arg(long = "session-id", value_name = "SESSION_ID")]
    pub session_id: Option<String>,

    /// Desktop device ID (required query `deviceId`; bootstrap token only).
    #[arg(
        long = "device",
        alias = "device-id",
        value_name = "DEVICE_ID",
        required = true
    )]
    pub device: String,

    /// Exclusive history cursor (max 4096 bytes).
    #[arg(long = "cursor", value_name = "CURSOR")]
    pub cursor: Option<String>,

    /// Page size 1..=200 (server default 50 when omitted).
    #[arg(
        long = "limit",
        value_name = "N",
        value_parser = clap::value_parser!(u64).range(1..=200)
    )]
    pub limit: Option<u64>,

    /// Connector command timeout in ms 1..=120000 (query `timeoutMs`).
    #[arg(
        long = "command-timeout-ms",
        alias = "query-timeout-ms",
        value_name = "MS",
        value_parser = clap::value_parser!(u64).range(1..=120_000)
    )]
    pub command_timeout_ms: Option<u64>,
}

#[derive(Debug, Subcommand)]
pub enum AuditCommand {
    List(AuditListArgs),
}

#[derive(Debug, Args)]
pub struct AuditListArgs {
    #[arg(long = "actor", value_name = "ACTOR")]
    pub actor: Option<String>,

    #[arg(long = "action", value_name = "ACTION")]
    pub action: Option<String>,

    #[arg(long = "device-id", alias = "device", value_name = "DEVICE_ID")]
    pub device_id: Option<String>,

    #[arg(long = "result", value_name = "RESULT")]
    pub result: Option<String>,

    #[arg(long = "from", value_name = "RFC3339")]
    pub from: Option<String>,

    #[arg(long = "to", value_name = "RFC3339")]
    pub to: Option<String>,

    #[arg(
        long = "limit",
        value_name = "N",
        value_parser = clap::value_parser!(u64).range(1..=500)
    )]
    pub limit: Option<u64>,

    #[arg(
        long = "offset",
        value_name = "N",
        value_parser = clap::value_parser!(u64).range(0..)
    )]
    pub offset: Option<u64>,
}

impl Commands {
    pub const fn name(&self) -> &'static str {
        match self {
            Self::Auth { command } => match command {
                AuthCommand::Status => "auth.status",
                AuthCommand::Login(_) => "auth.login",
                AuthCommand::Logout => "auth.logout",
            },
            Self::Overview { .. } => "overview",
            Self::Users { command } => match command {
                UsersCommand::List => "users.list",
                UsersCommand::AccessPreview(_) => "users.access-preview",
                UsersCommand::Create(_) => "users.create",
                UsersCommand::Update(_) => "users.update",
                UsersCommand::Delete(_) => "users.delete",
            },
            Self::Devices { command } => match command {
                DevicesCommand::List => "devices.list",
                DevicesCommand::Rename(_) => "devices.rename",
                DevicesCommand::Revoke(_) => "devices.revoke",
                DevicesCommand::Delete(_) => "devices.delete",
            },
            Self::MobileDevices { command } => match command {
                MobileDevicesCommand::List => "mobile-devices.list",
                MobileDevicesCommand::Revoke(_) => "mobile-devices.revoke",
            },
            Self::Sessions { command } => match command {
                SessionsCommand::List(_) => "sessions.list",
                SessionsCommand::Page(_) => "sessions.page",
                SessionsCommand::Create(_) => "sessions.create",
                SessionsCommand::Prompt(_) => "sessions.prompt",
                SessionsCommand::Cancel(_) => "sessions.cancel",
            },
            Self::Interactions { .. } => "interactions.list",
            Self::Policies { command } => match command {
                PoliciesCommand::List => "policies.list",
                PoliciesCommand::Create(_) => "policies.create",
                PoliciesCommand::Update(_) => "policies.update",
                PoliciesCommand::Delete(_) => "policies.delete",
            },
            Self::ApprovalPolicy { command } => match command {
                ApprovalPolicyCommand::Get => "approval-policy.get",
                ApprovalPolicyCommand::Update(_) => "approval-policy.update",
            },
            Self::PairingCodes { command } => match command {
                PairingCodesCommand::List => "pairing-codes.list",
                PairingCodesCommand::Create(_) => "pairing-codes.create",
            },
            Self::Invitations { command } => match command {
                InvitationsCommand::List => "invitations.list",
                InvitationsCommand::Create(_) => "invitations.create",
                InvitationsCommand::Revoke(_) => "invitations.revoke",
            },
            Self::Audit { .. } => "audit.list",
            Self::Settings { .. } => "settings.get",
        }
    }
}
