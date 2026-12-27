//! Business write commands with unified `--yes` / `--dry-run` gating and idempotency.
//!
//! - No write request is ever sent without `--yes` (missing `--yes` exits `3` with
//!   zero network requests and zero stdin reads).
//! - `--dry-run` produces an offline redacted plan (zero network, zero stdin reads)
//!   and is mutually exclusive with `--yes`.
//! - Writes are never retried automatically. Session writes use a stable
//!   `requestId` (generated once via `getrandom` or supplied via `--request-id`)
//!   echoed in `data.requestId` / `error.requestId` (+ `details.requestId`).
//! - CAS writes require an explicit `--revision` (Server `409` maps to exit `8`).
//! - One-time codes are omitted by default and only printed with explicit
//!   `--print-code`; they never appear on stderr.

use std::io::Read;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Method;
use serde_json::{Map, Value, json};

use crate::{
    cli::{
        ApprovalPolicyCommand, ApprovalPolicyUpdateArgs, Commands, DeviceRenameArgs,
        DeviceTargetArgs, DevicesCommand, GlobalArgs, InvitationCreateArgs, InvitationRevokeArgs,
        InvitationsCommand, MobileDeviceRevokeArgs, MobileDevicesCommand, PairingCodeCreateArgs,
        PairingCodesCommand, PoliciesCommand, PolicyCreateArgs, PolicyDeleteArgs, PolicyUpdateArgs,
        SessionCancelArgs, SessionCreateArgs, SessionPromptArgs, SessionsCommand, UserCreateArgs,
        UserIdWriteArgs, UserUpdateArgs, UsersCommand, WriteGateArgs,
    },
    client::ApiClient,
    commands::{
        CommandSuccess, ExecutionContext, read_password_stdin, resolve_bearer, resolve_dual,
        validate_id,
    },
    config::ServerTarget,
    error::{CliError, ErrorKind, ExitCode},
    redact::Redactor,
};

const REDACTED_PLACEHOLDER: &str = "<redacted>";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResponseKind {
    Standard,
    SessionMerge,
    CodeProtected { print_code: bool },
}

struct PreparedJob {
    method: Method,
    segments: Vec<String>,
    query: Vec<(String, String)>,
    body: Option<Value>,
    kind: ResponseKind,
}

pub fn is_write_command(command: &Commands) -> bool {
    gate_of(command).is_some()
}

fn gate_of(command: &Commands) -> Option<&WriteGateArgs> {
    match command {
        Commands::Users { command } => match command {
            UsersCommand::Create(args) => Some(&args.write),
            UsersCommand::Update(args) => Some(&args.write),
            UsersCommand::Delete(args) => Some(&args.write),
            UsersCommand::List | UsersCommand::AccessPreview(_) => None,
        },
        Commands::Devices { command } => match command {
            DevicesCommand::Rename(args) => Some(&args.write),
            DevicesCommand::Revoke(args) | DevicesCommand::Delete(args) => Some(&args.write),
            DevicesCommand::List => None,
        },
        Commands::MobileDevices { command } => match command {
            MobileDevicesCommand::Revoke(args) => Some(&args.write),
            MobileDevicesCommand::List => None,
        },
        Commands::Sessions { command } => match command {
            SessionsCommand::Create(args) => Some(&args.write),
            SessionsCommand::Prompt(args) => Some(&args.write),
            SessionsCommand::Cancel(args) => Some(&args.write),
            SessionsCommand::List(_) | SessionsCommand::Page(_) => None,
        },
        Commands::Policies { command } => match command {
            PoliciesCommand::Create(args) => Some(&args.write),
            PoliciesCommand::Update(args) => Some(&args.write),
            PoliciesCommand::Delete(args) => Some(&args.write),
            PoliciesCommand::List => None,
        },
        Commands::ApprovalPolicy { command } => match command {
            ApprovalPolicyCommand::Update(args) => Some(&args.write),
            ApprovalPolicyCommand::Get => None,
        },
        Commands::PairingCodes { command } => match command {
            PairingCodesCommand::Create(args) => Some(&args.write),
            PairingCodesCommand::List => None,
        },
        Commands::Invitations { command } => match command {
            InvitationsCommand::Create(args) => Some(&args.write),
            InvitationsCommand::Revoke(args) => Some(&args.write),
            InvitationsCommand::List => None,
        },
        _ => None,
    }
}

pub async fn execute(
    command: &Commands,
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    stdin: &mut dyn Read,
    base_redactor: &Redactor,
) -> Result<CommandSuccess, CliError> {
    let gate = match gate_of(command) {
        Some(gate) => gate,
        None => {
            return Err(CliError::usage(
                "invalid_command",
                "expected a write subcommand",
            ));
        }
    };
    let request_id = match resolve_request_id(gate.request_id.as_deref()) {
        Ok(id) => id,
        Err(error) => return Err(error.redact(base_redactor)),
    };

    // Dry-run: offline plan only. No network, no credential store, no stdin read.
    if gate.dry_run {
        let placeholder = dry_run_password_placeholder(command, ctx.env.password.as_deref());
        let mut job = match prepare_job(command, placeholder, &request_id) {
            Ok(job) => job,
            Err(error) => {
                return Err(error
                    .redact(base_redactor)
                    .with_request_id_echo(&request_id));
            }
        };
        if let Some(body) = job.body.as_mut() {
            redact_password_fields(body);
        }
        let seg_refs: Vec<&str> = job.segments.iter().map(String::as_str).collect();
        let path_string = match target.endpoint_url(&seg_refs, &job.query) {
            Ok(url) => url.path().to_owned(),
            Err(error) => {
                return Err(error
                    .redact(base_redactor)
                    .with_request_id_echo(&request_id));
            }
        };
        let query_object: Map<String, Value> = job
            .query
            .iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect();
        let password_guard = ctx
            .env
            .password
            .as_deref()
            .filter(|password| password.len() >= 3)
            .map(str::to_owned);
        return Ok(CommandSuccess {
            data: json!({
                "dryRun": true,
                "method": job.method.as_str(),
                "path": path_string,
                "query": Value::Object(query_object),
                "body": job.body.unwrap_or(Value::Null),
                "requestId": request_id,
            }),
            forbidden_in_output: password_guard,
        });
    }

    // Confirmation gate BEFORE any stdin read, keyring access or network I/O.
    if !gate.yes {
        return Err(CliError::new(
            ErrorKind::Confirmation,
            ExitCode::Confirmation,
            "confirmation_required",
            "write command requires --yes to send requests (use --dry-run for an offline plan)",
            false,
        )
        .with_hint("pass --yes to execute once, or --dry-run to inspect a redacted offline plan")
        .with_request_id_echo(&request_id));
    }

    execute_confirmed(
        command,
        target,
        global,
        ctx,
        stdin,
        base_redactor,
        &request_id,
    )
    .await
}

async fn execute_confirmed(
    command: &Commands,
    target: &ServerTarget,
    global: &GlobalArgs,
    ctx: &ExecutionContext,
    stdin: &mut dyn Read,
    base_redactor: &Redactor,
    request_id: &str,
) -> Result<CommandSuccess, CliError> {
    let run = async {
        let password = resolve_actual_password(command, ctx.env.password.as_deref(), stdin)?;
        let job = prepare_job(command, password.as_deref(), request_id)?;
        let (token, _source, token_redactor) =
            resolve_bearer(global, target, ctx, base_redactor).await?;
        let mut write_redactor = token_redactor;
        if let Some(password) = &password {
            write_redactor = write_redactor.with_secret(password);
        }
        let client = ApiClient::new(target.clone())?;
        let seg_refs: Vec<&str> = job.segments.iter().map(String::as_str).collect();
        let response = client
            .request(
                job.method,
                &seg_refs,
                &job.query,
                Some(&token),
                job.body.as_ref(),
            )
            .await?;
        let status = response.status();
        let data = response.into_data(&write_redactor)?;
        build_write_data(data, &job.kind, request_id, status, password.as_deref())
    }
    .await;

    match run {
        Ok(success) => Ok(success),
        Err(error) => {
            let mut redactor = base_redactor.clone();
            if let Some(env_password) = &ctx.env.password {
                redactor = redactor.with_secret(env_password);
            }
            Err(error.redact(&redactor).with_request_id_echo(request_id))
        }
    }
}

fn build_write_data(
    data: Value,
    kind: &ResponseKind,
    request_id: &str,
    status: u16,
    password: Option<&str>,
) -> Result<CommandSuccess, CliError> {
    // 204 No Content (or explicit JSON null) -> data: null as documented.
    if data.is_null() {
        return Ok(CommandSuccess {
            data: Value::Null,
            forbidden_in_output: password.map(str::to_owned),
        });
    }

    match kind {
        ResponseKind::Standard => Ok(CommandSuccess {
            data,
            forbidden_in_output: password.map(str::to_owned),
        }),
        ResponseKind::SessionMerge => {
            if let Value::Object(mut map) = data {
                map.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
                Ok(CommandSuccess {
                    data: Value::Object(map),
                    forbidden_in_output: None,
                })
            } else {
                Err(CliError::protocol(
                    "invalid_write_response",
                    "session write response must be a JSON object",
                    Some(status),
                ))
            }
        }
        ResponseKind::CodeProtected { print_code } => {
            let code = data
                .get("code")
                .and_then(Value::as_str)
                .filter(|code| !code.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    CliError::protocol(
                        "invalid_code_response",
                        "create response did not contain a non-empty one-time code",
                        Some(status),
                    )
                })?;
            let Value::Object(mut map) = data else {
                return Err(CliError::protocol(
                    "invalid_code_response",
                    "code create response must be a JSON object",
                    Some(status),
                ));
            };
            if *print_code {
                map.insert("code".to_owned(), Value::String(code));
                map.insert("codePrinted".to_owned(), Value::Bool(true));
                Ok(CommandSuccess {
                    data: Value::Object(map),
                    forbidden_in_output: password.map(str::to_owned),
                })
            } else {
                // Never print plaintext code by default: remove code/hash fields
                // and arm a hard containment guard over serialized output.
                map.remove("code");
                map.remove("codeHash");
                map.insert("codePrinted".to_owned(), Value::Bool(false));
                Ok(CommandSuccess {
                    data: Value::Object(map),
                    forbidden_in_output: Some(code),
                })
            }
        }
    }
}

fn resolve_request_id(explicit: Option<&str>) -> Result<String, CliError> {
    if let Some(raw) = explicit {
        validate_id(raw, "requestId")?;
        return Ok(raw.to_owned());
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| {
        CliError::local(
            "request_id_random_failed",
            "could not generate a cryptographically random requestId",
            true,
        )
    })?;
    Ok(format!("req_{}", URL_SAFE_NO_PAD.encode(bytes)))
}

fn dry_run_password_placeholder(
    command: &Commands,
    env_password: Option<&str>,
) -> Option<&'static str> {
    match command {
        Commands::Users { command } => match command {
            UsersCommand::Create(_) => Some(REDACTED_PLACEHOLDER),
            UsersCommand::Update(args) => {
                if args.password_stdin || env_password.is_some_and(|p| !p.is_empty()) {
                    Some(REDACTED_PLACEHOLDER)
                } else {
                    None
                }
            }
            _ => None,
        },
        _ => None,
    }
}

fn resolve_actual_password(
    command: &Commands,
    env_password: Option<&str>,
    stdin: &mut dyn Read,
) -> Result<Option<String>, CliError> {
    let (password_stdin, required) = match command {
        Commands::Users { command } => match command {
            UsersCommand::Create(args) => (args.password_stdin, true),
            UsersCommand::Update(args) => (args.password_stdin, false),
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };

    if password_stdin {
        let password = read_password_stdin(stdin)?;
        if password.is_empty() {
            return Err(CliError::missing_credential(
                "missing_password",
                "password read from standard input was empty",
                "pipe a non-empty password via stdin or set DSH_CONNECT_PASSWORD",
            ));
        }
        return Ok(Some(password));
    }
    match env_password.filter(|password| !password.is_empty()) {
        Some(password) => Ok(Some(password.to_owned())),
        None if required => Err(CliError::missing_credential(
            "missing_password",
            "password is required via --password-stdin or DSH_CONNECT_PASSWORD",
            "passwords are never accepted via plaintext command-line flags",
        )),
        None => Ok(None),
    }
}

fn redact_password_fields(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if key.eq_ignore_ascii_case("password") {
                    *item = Value::String(REDACTED_PLACEHOLDER.to_owned());
                } else {
                    redact_password_fields(item);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_password_fields(item);
            }
        }
        _ => {}
    }
}

fn prepare_job(
    command: &Commands,
    password: Option<&str>,
    request_id: &str,
) -> Result<PreparedJob, CliError> {
    match command {
        Commands::Sessions { command } => match command {
            SessionsCommand::Create(args) => session_create_job(args, request_id),
            SessionsCommand::Prompt(args) => session_prompt_job(args, request_id),
            SessionsCommand::Cancel(args) => session_cancel_job(args, request_id),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a session write command",
            )),
        },
        Commands::Users { command } => match command {
            UsersCommand::Create(args) => user_create_job(args, password),
            UsersCommand::Update(args) => user_update_job(args, password),
            UsersCommand::Delete(args) => user_delete_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a user write command",
            )),
        },
        Commands::Devices { command } => match command {
            DevicesCommand::Rename(args) => device_rename_job(args),
            DevicesCommand::Revoke(args) => device_revoke_job(args),
            DevicesCommand::Delete(args) => device_delete_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a device write command",
            )),
        },
        Commands::MobileDevices { command } => match command {
            MobileDevicesCommand::Revoke(args) => mobile_device_revoke_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a mobile-devices write command",
            )),
        },
        Commands::Policies { command } => match command {
            PoliciesCommand::Create(args) => policy_create_job(args),
            PoliciesCommand::Update(args) => policy_update_job(args),
            PoliciesCommand::Delete(args) => policy_delete_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a policy write command",
            )),
        },
        Commands::ApprovalPolicy { command } => match command {
            ApprovalPolicyCommand::Update(args) => approval_policy_update_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not an approval-policy write command",
            )),
        },
        Commands::PairingCodes { command } => match command {
            PairingCodesCommand::Create(args) => Ok(pairing_code_create_job(args)),
            _ => Err(CliError::usage(
                "invalid_command",
                "not a pairing-codes write command",
            )),
        },
        Commands::Invitations { command } => match command {
            InvitationsCommand::Create(args) => invitation_create_job(args),
            InvitationsCommand::Revoke(args) => invitation_revoke_job(args),
            _ => Err(CliError::usage(
                "invalid_command",
                "not an invitation write command",
            )),
        },
        _ => Err(CliError::usage("invalid_command", "not a write command")),
    }
}

fn session_create_job(args: &SessionCreateArgs, request_id: &str) -> Result<PreparedJob, CliError> {
    let device = required_id(args.device.as_deref(), "device")?;
    let workspace = required_id(args.workspace.as_deref(), "workspace")?;
    let timeout = validate_command_timeout(args.command_timeout_ms)?;
    let mut body = Map::new();
    body.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
    body.insert("deviceId".to_owned(), Value::String(device));
    body.insert("workspaceId".to_owned(), Value::String(workspace));
    insert_u64(&mut body, "timeoutMs", timeout);
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec!["v1".to_owned(), "sessions".to_owned()],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::SessionMerge,
    })
}

fn session_prompt_job(args: &SessionPromptArgs, request_id: &str) -> Result<PreparedJob, CliError> {
    let session_id = resolve_dual(
        &args.session_id_pos,
        &args.session_id,
        "sessionId",
        "--session-id",
        "SESSION_ID",
    )?;
    validate_id(&session_id, "sessionId")?;
    let device = required_id(args.device.as_deref(), "device")?;
    let mode = required_text(args.mode.as_deref(), "mode", 16)?;
    if !matches!(mode.as_str(), "queue" | "steer") {
        return Err(CliError::usage(
            "invalid_parameter_value",
            "mode must be queue or steer",
        ));
    }
    if args.text.is_empty() || args.text.iter().any(|part| part.is_empty()) {
        return Err(CliError::usage(
            "invalid_parameter_value",
            "at least one non-empty --text prompt part is required",
        ));
    }
    let content: Vec<Value> = args
        .text
        .iter()
        .map(|text| json!({"type": "text", "text": text}))
        .collect();
    let timeout = validate_command_timeout(args.command_timeout_ms)?;
    let client_time_zone = optional_text(args.client_time_zone.as_deref(), "clientTimeZone", 128)?;
    let mut body = Map::new();
    body.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
    body.insert("deviceId".to_owned(), Value::String(device));
    body.insert("mode".to_owned(), Value::String(mode));
    body.insert("content".to_owned(), Value::Array(content));
    if let Some(tz) = client_time_zone.filter(|tz| !tz.is_empty()) {
        body.insert("clientTimeZone".to_owned(), Value::String(tz));
    }
    insert_u64(&mut body, "timeoutMs", timeout);
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec![
            "v1".to_owned(),
            "sessions".to_owned(),
            session_id,
            "prompt".to_owned(),
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::SessionMerge,
    })
}

fn session_cancel_job(args: &SessionCancelArgs, request_id: &str) -> Result<PreparedJob, CliError> {
    let session_id = resolve_dual(
        &args.session_id_pos,
        &args.session_id,
        "sessionId",
        "--session-id",
        "SESSION_ID",
    )?;
    validate_id(&session_id, "sessionId")?;
    let device = required_id(args.device.as_deref(), "device")?;
    let timeout = validate_command_timeout(args.command_timeout_ms)?;
    let mut body = Map::new();
    body.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
    body.insert("deviceId".to_owned(), Value::String(device));
    insert_u64(&mut body, "timeoutMs", timeout);
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec![
            "v1".to_owned(),
            "sessions".to_owned(),
            session_id,
            "cancel".to_owned(),
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::SessionMerge,
    })
}

fn user_create_job(args: &UserCreateArgs, password: Option<&str>) -> Result<PreparedJob, CliError> {
    let email = required_text(args.email.as_deref(), "email", 254)?;
    let display_name = required_text(args.display_name.as_deref(), "displayName", 128)?;
    let password = password
        .filter(|password| !password.is_empty())
        .ok_or_else(|| {
            CliError::missing_credential(
                "missing_password",
                "password is required via --password-stdin or DSH_CONNECT_PASSWORD",
                "passwords are never accepted via plaintext command-line flags",
            )
        })?;
    let role = match optional_text(args.role.as_deref(), "role", 32)? {
        Some(role) => Some(validate_choice(
            &role,
            "role",
            &["owner", "admin", "member", "auditor"],
        )?),
        None => None,
    };
    let mut body = Map::new();
    body.insert("email".to_owned(), Value::String(email));
    body.insert("displayName".to_owned(), Value::String(display_name));
    body.insert("password".to_owned(), Value::String(password.to_owned()));
    insert_string(&mut body, "role", role);
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec!["v1".to_owned(), "admin".to_owned(), "users".to_owned()],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn user_update_job(args: &UserUpdateArgs, password: Option<&str>) -> Result<PreparedJob, CliError> {
    let user_id = resolve_dual(
        &args.user_id_pos,
        &args.user_id,
        "userId",
        "--user-id",
        "USER_ID",
    )?;
    validate_id(&user_id, "userId")?;
    let display_name = optional_text(args.display_name.as_deref(), "displayName", 128)?;
    if display_name.as_deref().is_some_and(str::is_empty) {
        return Err(CliError::usage(
            "invalid_parameter_value",
            "displayName must not be empty when provided",
        ));
    }
    let role = match optional_text(args.role.as_deref(), "role", 32)? {
        Some(role) => Some(validate_choice(
            &role,
            "role",
            &["owner", "admin", "member", "auditor"],
        )?),
        None => None,
    };
    let status = match optional_text(args.status.as_deref(), "status", 32)? {
        Some(status) => Some(validate_choice(&status, "status", &["active", "disabled"])?),
        None => None,
    };
    let mut body = Map::new();
    insert_string(&mut body, "displayName", display_name);
    insert_string(&mut body, "role", role);
    insert_string(&mut body, "status", status);
    if let Some(password) = password.filter(|password| !password.is_empty()) {
        body.insert("password".to_owned(), Value::String(password.to_owned()));
    }
    Ok(PreparedJob {
        method: Method::PATCH,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "users".to_owned(),
            user_id,
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn user_delete_job(args: &UserIdWriteArgs) -> Result<PreparedJob, CliError> {
    let user_id = resolve_dual(
        &args.user_id_pos,
        &args.user_id,
        "userId",
        "--user-id",
        "USER_ID",
    )?;
    validate_id(&user_id, "userId")?;
    Ok(PreparedJob {
        method: Method::DELETE,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "users".to_owned(),
            user_id,
        ],
        query: Vec::new(),
        body: None,
        kind: ResponseKind::Standard,
    })
}

fn resolve_device_id(pos: &Option<String>, flag: &Option<String>) -> Result<String, CliError> {
    let device_id = resolve_dual(pos, flag, "deviceId", "--device-id", "DEVICE_ID")?;
    validate_id(&device_id, "deviceId")?;
    Ok(device_id)
}

fn device_rename_job(args: &DeviceRenameArgs) -> Result<PreparedJob, CliError> {
    let device_id = resolve_device_id(&args.device_id_pos, &args.device_id)?;
    let device_name = required_text(args.device_name.as_deref(), "deviceName", 256)?;
    let mut body = Map::new();
    body.insert("deviceName".to_owned(), Value::String(device_name));
    Ok(PreparedJob {
        method: Method::PATCH,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "devices".to_owned(),
            device_id,
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn device_revoke_job(args: &DeviceTargetArgs) -> Result<PreparedJob, CliError> {
    let device_id = resolve_device_id(&args.device_id_pos, &args.device_id)?;
    let mut segments = vec![
        "v1".to_owned(),
        "admin".to_owned(),
        "devices".to_owned(),
        device_id,
    ];
    segments.push("revoke".to_owned());
    Ok(PreparedJob {
        method: Method::POST,
        segments,
        query: Vec::new(),
        body: None,
        kind: ResponseKind::Standard,
    })
}

fn device_delete_job(args: &DeviceTargetArgs) -> Result<PreparedJob, CliError> {
    let device_id = resolve_device_id(&args.device_id_pos, &args.device_id)?;
    Ok(PreparedJob {
        method: Method::DELETE,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "devices".to_owned(),
            device_id,
        ],
        query: Vec::new(),
        body: None,
        kind: ResponseKind::Standard,
    })
}

fn mobile_device_revoke_job(args: &MobileDeviceRevokeArgs) -> Result<PreparedJob, CliError> {
    let mobile_device_id = resolve_dual(
        &args.mobile_device_id_pos,
        &args.mobile_device_id,
        "mobileDeviceId",
        "--mobile-device-id",
        "MOBILE_DEVICE_ID",
    )?;
    validate_id(&mobile_device_id, "mobileDeviceId")?;
    let segments = vec![
        "v1".to_owned(),
        "admin".to_owned(),
        "mobile-devices".to_owned(),
        mobile_device_id,
        "revoke".to_owned(),
    ];
    Ok(PreparedJob {
        method: Method::POST,
        segments,
        query: Vec::new(),
        body: None,
        kind: ResponseKind::Standard,
    })
}

struct PolicyFieldValues {
    name: Option<String>,
    description: Option<String>,
    member_ids: Vec<String>,
    rules: Option<Value>,
}

fn policy_fields(
    name: &Option<String>,
    description: &Option<String>,
    member_id: &[String],
    rules: &Option<String>,
) -> Result<PolicyFieldValues, CliError> {
    let name = match optional_text(name.as_deref(), "name", 128)? {
        Some(name) if name.is_empty() => {
            return Err(CliError::usage(
                "invalid_parameter_value",
                "name must not be empty",
            ));
        }
        other => other,
    };
    let description = optional_text(description.as_deref(), "description", 1024)?;
    let mut member_ids = Vec::new();
    for member in member_id {
        validate_id(member, "memberId")?;
        member_ids.push(member.clone());
    }
    let rules_value = match rules {
        Some(raw) => {
            let parsed: Vec<Value> = serde_json::from_str::<Vec<Value>>(raw).map_err(|_| {
                CliError::usage(
                    "invalid_rules_json",
                    "rules must be a valid JSON array of rule objects",
                )
            })?;
            if !parsed.iter().all(Value::is_object) {
                return Err(CliError::usage(
                    "invalid_rules_json",
                    "rules must be a JSON array of rule objects",
                ));
            }
            Some(Value::Array(parsed))
        }
        None => None,
    };
    Ok(PolicyFieldValues {
        name,
        description,
        member_ids,
        rules: rules_value,
    })
}

fn policy_create_job(args: &PolicyCreateArgs) -> Result<PreparedJob, CliError> {
    let name = required_text(args.name.as_deref(), "name", 128)?;
    let values = policy_fields(&Some(name), &args.description, &args.member_id, &args.rules)?;
    let mut body = Map::new();
    insert_string(&mut body, "name", values.name);
    insert_string(&mut body, "description", values.description);
    if let Some(enabled) = args.enabled {
        body.insert("enabled".to_owned(), Value::Bool(enabled));
    }
    if !values.member_ids.is_empty() {
        body.insert("memberIds".to_owned(), json!(values.member_ids));
    }
    if let Some(rules_value) = values.rules {
        body.insert("rules".to_owned(), rules_value);
    }
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec!["v1".to_owned(), "admin".to_owned(), "policies".to_owned()],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn policy_update_job(args: &PolicyUpdateArgs) -> Result<PreparedJob, CliError> {
    let policy_id = resolve_dual(
        &args.policy_id_pos,
        &args.policy_id,
        "policyId",
        "--policy-id",
        "POLICY_ID",
    )?;
    validate_id(&policy_id, "policyId")?;
    let revision = require_revision(args.revision)?;
    let values = policy_fields(&args.name, &args.description, &args.member_id, &args.rules)?;
    let mut body = Map::new();
    insert_string(&mut body, "name", values.name);
    insert_string(&mut body, "description", values.description);
    if let Some(enabled) = args.enabled {
        body.insert("enabled".to_owned(), Value::Bool(enabled));
    }
    if !values.member_ids.is_empty() {
        body.insert("memberIds".to_owned(), json!(values.member_ids));
    }
    if let Some(rules_value) = values.rules {
        body.insert("rules".to_owned(), rules_value);
    }
    body.insert("revision".to_owned(), Value::from(revision));
    Ok(PreparedJob {
        method: Method::PATCH,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "policies".to_owned(),
            policy_id,
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn policy_delete_job(args: &PolicyDeleteArgs) -> Result<PreparedJob, CliError> {
    let policy_id = resolve_dual(
        &args.policy_id_pos,
        &args.policy_id,
        "policyId",
        "--policy-id",
        "POLICY_ID",
    )?;
    validate_id(&policy_id, "policyId")?;
    let revision = require_revision(args.revision)?;
    Ok(PreparedJob {
        method: Method::DELETE,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "policies".to_owned(),
            policy_id,
        ],
        query: vec![("revision".to_owned(), revision.to_string())],
        body: None,
        kind: ResponseKind::Standard,
    })
}

fn approval_policy_update_job(args: &ApprovalPolicyUpdateArgs) -> Result<PreparedJob, CliError> {
    let revision = require_revision(args.revision)?;
    let ttl_seconds = match args.ttl_seconds {
        Some(ttl) if (30..=86_400).contains(&ttl) => Some(ttl),
        Some(_) => {
            return Err(CliError::usage(
                "invalid_parameter_value",
                "ttlSeconds must be between 30 and 86400",
            ));
        }
        None => None,
    };
    if args.remote_enabled.is_none() && ttl_seconds.is_none() {
        return Err(CliError::usage(
            "missing_required_argument",
            "approval-policy update requires at least one of --remote-enabled or --ttl-seconds",
        ));
    }
    let mut body = Map::new();
    if let Some(remote_enabled) = args.remote_enabled {
        body.insert("remoteEnabled".to_owned(), Value::Bool(remote_enabled));
    }
    insert_i64(&mut body, "ttlSeconds", ttl_seconds);
    body.insert("revision".to_owned(), Value::from(revision));
    Ok(PreparedJob {
        method: Method::PATCH,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "approval-policy".to_owned(),
        ],
        query: Vec::new(),
        body: Some(Value::Object(body)),
        kind: ResponseKind::Standard,
    })
}

fn pairing_code_create_job(args: &PairingCodeCreateArgs) -> PreparedJob {
    PreparedJob {
        method: Method::POST,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "pairing-codes".to_owned(),
        ],
        query: Vec::new(),
        body: None,
        kind: ResponseKind::CodeProtected {
            print_code: args.print_code,
        },
    }
}

fn invitation_create_job(args: &InvitationCreateArgs) -> Result<PreparedJob, CliError> {
    let mut body = Map::new();
    match args.expires_in_hours {
        Some(hours) if (1..=720).contains(&hours) => {
            body.insert("expiresInHours".to_owned(), Value::from(hours));
        }
        Some(_) => {
            return Err(CliError::usage(
                "invalid_parameter_value",
                "expiresInHours must be between 1 and 720",
            ));
        }
        None => {}
    }
    if let Some(note) = optional_text(args.note.as_deref(), "internalNote", 2048)? {
        body.insert("internalNote".to_owned(), Value::String(note));
    }
    Ok(PreparedJob {
        method: Method::POST,
        segments: vec![
            "v1".to_owned(),
            "admin".to_owned(),
            "invitations".to_owned(),
        ],
        query: Vec::new(),
        // Strict body must be a JSON object; `{}` minimum when no options given.
        body: Some(Value::Object(body)),
        kind: ResponseKind::CodeProtected {
            print_code: args.print_code,
        },
    })
}

fn invitation_revoke_job(args: &InvitationRevokeArgs) -> Result<PreparedJob, CliError> {
    let invitation_id = resolve_dual(
        &args.invitation_id_pos,
        &args.invitation_id,
        "invitationId",
        "--invitation-id",
        "INVITATION_ID",
    )?;
    validate_id(&invitation_id, "invitationId")?;
    let segments = vec![
        "v1".to_owned(),
        "admin".to_owned(),
        "invitations".to_owned(),
        invitation_id,
        "revoke".to_owned(),
    ];
    Ok(PreparedJob {
        method: Method::POST,
        segments,
        query: Vec::new(),
        // Revoke takes no request body per Server contract.
        body: None,
        kind: ResponseKind::Standard,
    })
}

fn required_id(value: Option<&str>, field: &str) -> Result<String, CliError> {
    let value = value.map(str::to_owned).ok_or_else(|| {
        CliError::usage(
            "missing_required_argument",
            &format!("--{field} is required"),
        )
    })?;
    validate_id(&value, field)?;
    Ok(value)
}

fn required_text(value: Option<&str>, field: &str, max_runes: usize) -> Result<String, CliError> {
    let value = value.filter(|value| !value.is_empty()).ok_or_else(|| {
        CliError::usage(
            "missing_required_argument",
            &format!("{field} is required and must be non-empty"),
        )
    })?;
    if value.chars().count() > max_runes || value.contains(['\0', '\r', '\n']) {
        return Err(CliError::usage(
            "invalid_parameter_value",
            &format!("{field} must be at most {max_runes} characters without NUL/CR/LF"),
        ));
    }
    Ok(value.to_owned())
}

fn optional_text(
    value: Option<&str>,
    field: &str,
    max_runes: usize,
) -> Result<Option<String>, CliError> {
    match value {
        Some(value) => {
            if value.chars().count() > max_runes || value.contains(['\0', '\r', '\n']) {
                return Err(CliError::usage(
                    "invalid_parameter_value",
                    &format!("{field} must be at most {max_runes} characters without NUL/CR/LF"),
                ));
            }
            Ok(Some(value.to_owned()))
        }
        None => Ok(None),
    }
}

fn validate_choice(value: &str, field: &str, allowed: &[&str]) -> Result<String, CliError> {
    if allowed.contains(&value) {
        Ok(value.to_owned())
    } else {
        Err(CliError::usage(
            "invalid_parameter_value",
            &format!("{field} must be one of {}", allowed.join(", ")),
        ))
    }
}

fn validate_command_timeout(value: Option<u64>) -> Result<Option<u64>, CliError> {
    match value {
        Some(ms) if (1..=120_000).contains(&ms) => Ok(Some(ms)),
        Some(_) => Err(CliError::usage(
            "invalid_parameter_value",
            "command-timeout-ms must be between 1 and 120000",
        )),
        None => Ok(None),
    }
}

fn require_revision(revision: Option<i64>) -> Result<i64, CliError> {
    match revision {
        Some(revision) if revision >= 1 => Ok(revision),
        _ => Err(CliError::usage(
            "invalid_revision",
            "a positive --revision (>= 1) is required for compare-and-swap writes",
        )),
    }
}

fn insert_string(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), Value::String(value));
    }
}

fn insert_u64(map: &mut Map<String, Value>, key: &str, value: Option<u64>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), Value::from(value));
    }
}

fn insert_i64(map: &mut Map<String, Value>, key: &str, value: Option<i64>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), Value::from(value));
    }
}

#[cfg(test)]
mod tests {
    use super::{prepare_job, redact_password_fields, resolve_request_id};
    use clap::Parser;
    use serde_json::json;

    fn parse_cli(args: &[&str]) -> crate::cli::Cli {
        let mut full = vec!["dsh-connect", "--server", "http://127.0.0.1:8787"];
        full.extend_from_slice(args);
        crate::cli::Cli::try_parse_from(full).expect("valid write CLI parse")
    }

    #[test]
    fn request_id_explicit_or_random_once() {
        let explicit = resolve_request_id(Some("req_explicit_retry_1")).expect("explicit");
        assert_eq!(explicit, "req_explicit_retry_1");
        assert!(resolve_request_id(Some("")).is_err());

        let generated_a = resolve_request_id(None).expect("gen a");
        let generated_b = resolve_request_id(None).expect("gen b");
        assert!(generated_a.starts_with("req_") && generated_a.len() == 47);
        assert_ne!(generated_a, generated_b);
    }

    #[test]
    fn session_write_bodies_and_paths_match_bootstrap_contract() {
        let cli = parse_cli(&[
            "sessions",
            "prompt",
            "sess_1",
            "--device",
            "dev_1",
            "--mode",
            "queue",
            "--text",
            "hello world",
            "--command-timeout-ms",
            "9000",
            "--yes",
        ]);
        let job = prepare_job(&cli.command, None, "req_fixed_123").expect("prompt job");
        assert_eq!(job.method.as_str(), "POST");
        assert_eq!(job.segments, vec!["v1", "sessions", "sess_1", "prompt"]);
        let body = job.body.expect("body");
        assert_eq!(body["requestId"], json!("req_fixed_123"));
        assert_eq!(body["deviceId"], json!("dev_1"));
        assert_eq!(body["mode"], json!("queue"));
        assert_eq!(body["timeoutMs"], json!(9000));
        assert!(
            body.get("sessionId").is_none(),
            "sessionId belongs in path only"
        );
        assert_eq!(
            body["content"],
            json!([{"type": "text", "text": "hello world"}])
        );

        let create_cli = parse_cli(&[
            "sessions",
            "create",
            "--device",
            "dev_1",
            "--workspace",
            "ws_1",
            "--yes",
        ]);
        let create_job =
            prepare_job(&create_cli.command, None, "req_fixed_123").expect("create job");
        assert_eq!(create_job.segments, vec!["v1", "sessions"]);
        assert_eq!(
            create_job.body,
            Some(json!({
                "requestId": "req_fixed_123",
                "deviceId": "dev_1",
                "workspaceId": "ws_1"
            }))
        );

        let cancel_cli = parse_cli(&[
            "sessions",
            "cancel",
            "sess_1",
            "--device",
            "dev_1",
            "--request-id",
            "req_retry_same",
            "--yes",
        ]);
        let cancel_job =
            prepare_job(&cancel_cli.command, None, "req_retry_same").expect("cancel job");
        assert_eq!(
            cancel_job.segments,
            vec!["v1", "sessions", "sess_1", "cancel"]
        );
        assert_eq!(
            cancel_job.body,
            Some(json!({"requestId": "req_retry_same", "deviceId": "dev_1"}))
        );
    }

    #[test]
    fn invitation_and_revoke_body_rules_are_exact() {
        let create_inv = parse_cli(&["invitations", "create", "--yes"]);
        let job = prepare_job(&create_inv.command, None, "req_x").expect("invitation job");
        assert_eq!(
            job.body,
            Some(json!({})),
            "invitations create defaults to {{}}"
        );

        let revoke_inv = parse_cli(&["invitations", "revoke", "inv_1", "--yes"]);
        let revoke_job = prepare_job(&revoke_inv.command, None, "req_x").expect("revoke job");
        assert_eq!(revoke_job.body, None, "revoke must send no body");
        assert_eq!(
            revoke_job.segments.last().map(String::as_str),
            Some("revoke")
        );

        let revoke_pair = parse_cli(&["pairing-codes", "create", "--yes"]);
        let pair_job = prepare_job(&revoke_pair.command, None, "req_x").expect("pair job");
        assert_eq!(pair_job.body, None);
    }

    #[test]
    fn cas_writes_require_positive_revision_and_password_redacts_in_plan() {
        let no_rev = parse_cli(&["policies", "update", "pol_1", "--name", "new"]);
        assert!(prepare_job(&no_rev.command, None, "req_x").is_err());

        let zero_rev = parse_cli(&["policies", "delete", "pol_1", "--revision", "0"]);
        assert!(prepare_job(&zero_rev.command, None, "req_x").is_err());

        let del = parse_cli(&["policies", "delete", "pol_1", "--revision", "4", "--yes"]);
        let del_job = prepare_job(&del.command, None, "req_x").expect("policy delete job");
        assert_eq!(del_job.method.as_str(), "DELETE");
        assert_eq!(del_job.query, vec![("revision".to_owned(), "4".to_owned())]);
        assert_eq!(del_job.body, None);

        let mut body = json!({"email": "a@b.com", "password": "plain-secret"});
        redact_password_fields(&mut body);
        assert_eq!(body["password"], json!("<redacted>"));
        assert_eq!(body["email"], json!("a@b.com"));
    }
}
