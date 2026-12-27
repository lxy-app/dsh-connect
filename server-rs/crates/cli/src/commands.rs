//! Read-only management commands and `auth login` / `logout` / `status` flows.
//!
//! Every command calls only versioned Server REST endpoints. Business write
//! commands are implemented in [`crate::write`] and share the credential gate.

use std::{
    io::{Read, Take},
    sync::Arc,
};

use reqwest::Method;
use secrecy::{ExposeSecret, SecretString};
use serde_json::{Value, json};

use crate::{
    cli::{Commands, GlobalArgs, SessionsCommand, UsersCommand},
    client::ApiClient,
    config::{EnvSnapshot, ServerTarget},
    credentials::{
        CredentialKey, CredentialSource, CredentialStore, delete_token, is_safe_bearer_token,
        load_token, store_token,
    },
    error::CliError,
    redact::Redactor,
};

const MAX_PASSWORD_STDIN_BYTES: u64 = 64 * 1024;

pub struct ExecutionContext {
    pub env: EnvSnapshot,
    pub store: Arc<dyn CredentialStore>,
}

pub struct CommandSuccess {
    pub data: Value,
    /// When set, serialized success output must never contain this plaintext.
    pub forbidden_in_output: Option<String>,
}

pub async fn execute(
    command: &Commands,
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    stdin: &mut dyn Read,
    base_redactor: &Redactor,
) -> Result<CommandSuccess, CliError> {
    if crate::write::is_write_command(command) {
        return crate::write::execute(command, global, target, ctx, stdin, base_redactor).await;
    }
    match command {
        Commands::Auth { command } => match command {
            crate::cli::AuthCommand::Status => {
                auth_status(global, target, ctx, base_redactor).await
            }
            crate::cli::AuthCommand::Login(args) => {
                auth_login(args, global, target, ctx, stdin, base_redactor).await
            }
            crate::cli::AuthCommand::Logout => {
                auth_logout(global, target, ctx, base_redactor).await
            }
        },
        Commands::Overview { tz } => {
            let mut query = Vec::new();
            if let Some(tz) = tz {
                validate_short_text(tz, "tz", 128)?;
                query.push(("tz".to_owned(), tz.clone()));
            }
            let data = fetch_get(
                target,
                &["v1", "admin", "overview"],
                &query,
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::Users { command } => match command {
            UsersCommand::List => {
                let data = fetch_get(
                    target,
                    &["v1", "admin", "users"],
                    &[],
                    global,
                    ctx,
                    base_redactor,
                )
                .await?;
                Ok(data_only(data))
            }
            UsersCommand::AccessPreview(selector) => {
                let user_id = resolve_dual(
                    &selector.user_id_pos,
                    &selector.user_id,
                    "userId",
                    "--user-id",
                    "USER_ID",
                )?;
                validate_id(&user_id, "userId")?;
                let data = fetch_get(
                    target,
                    &["v1", "admin", "users", &user_id, "access-preview"],
                    &[],
                    global,
                    ctx,
                    base_redactor,
                )
                .await?;
                Ok(data_only(data))
            }
            _ => Err(CliError::usage(
                "unsupported_command",
                "unsupported users subcommand",
            )),
        },
        Commands::Devices { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "devices"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::MobileDevices { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "mobile-devices"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::Sessions { command } => match command {
            SessionsCommand::List(args) => {
                if let Some(device) = &args.device {
                    validate_id(device, "device")?;
                }
                if let Some(workspace) = &args.workspace {
                    validate_id(workspace, "workspace")?;
                }
                // Always call /v1/admin/sessions without deviceId/workspaceId query
                // params; filters are strictly local post-filters.
                let mut data = fetch_get(
                    target,
                    &["v1", "admin", "sessions"],
                    &[],
                    global,
                    ctx,
                    base_redactor,
                )
                .await?;
                if args.device.is_some() || args.workspace.is_some() {
                    filter_sessions_locally(
                        &mut data,
                        args.device.as_deref(),
                        args.workspace.as_deref(),
                    )?;
                }
                Ok(data_only(data))
            }
            SessionsCommand::Page(args) => {
                let session_id = resolve_dual(
                    &args.session_id_pos,
                    &args.session_id,
                    "sessionId",
                    "--session-id",
                    "SESSION_ID",
                )?;
                validate_id(&session_id, "sessionId")?;
                validate_id(&args.device, "device")?;
                if let Some(cursor) = &args.cursor
                    && (cursor.len() > 4096 || cursor.contains('\0'))
                {
                    return Err(CliError::usage(
                        "invalid_cursor",
                        "cursor must be at most 4096 bytes and contain no NUL characters",
                    ));
                }
                let mut query = vec![("deviceId".to_owned(), args.device.clone())];
                if let Some(cursor) = args.cursor.as_ref().filter(|cursor| !cursor.is_empty()) {
                    query.push(("cursor".to_owned(), cursor.clone()));
                }
                if let Some(limit) = args.limit {
                    query.push(("limit".to_owned(), limit.to_string()));
                }
                if let Some(timeout_ms) = args.command_timeout_ms {
                    query.push(("timeoutMs".to_owned(), timeout_ms.to_string()));
                }
                let data = fetch_get(
                    target,
                    &["v1", "sessions", &session_id, "page"],
                    &query,
                    global,
                    ctx,
                    base_redactor,
                )
                .await?;
                Ok(data_only(data))
            }
            _ => Err(CliError::usage(
                "unsupported_command",
                "unsupported sessions subcommand",
            )),
        },
        Commands::Interactions { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "interactions"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::Policies { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "policies"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::ApprovalPolicy { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "approval-policy"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::PairingCodes { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "pairing-codes"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::Invitations { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "invitations"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
        Commands::Audit { command } => match command {
            crate::cli::AuditCommand::List(args) => {
                let mut query = Vec::new();
                for (key, value) in [
                    ("actor", &args.actor),
                    ("action", &args.action),
                    ("deviceId", &args.device_id),
                    ("result", &args.result),
                    ("from", &args.from),
                    ("to", &args.to),
                ] {
                    if let Some(value) = value.as_deref().filter(|value| !value.is_empty()) {
                        validate_short_text(value, key, 1024)?;
                        query.push((key.to_owned(), value.to_owned()));
                    }
                }
                if let Some(limit) = args.limit {
                    query.push(("limit".to_owned(), limit.to_string()));
                }
                if let Some(offset) = args.offset {
                    query.push(("offset".to_owned(), offset.to_string()));
                }
                let data = fetch_get(
                    target,
                    &["v1", "admin", "audit"],
                    &query,
                    global,
                    ctx,
                    base_redactor,
                )
                .await?;
                Ok(data_only(data))
            }
        },
        Commands::Settings { .. } => {
            let data = fetch_get(
                target,
                &["v1", "admin", "settings"],
                &[],
                global,
                ctx,
                base_redactor,
            )
            .await?;
            Ok(data_only(data))
        }
    }
}

fn data_only(data: Value) -> CommandSuccess {
    CommandSuccess {
        data,
        forbidden_in_output: None,
    }
}

pub(crate) async fn resolve_bearer(
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    base_redactor: &Redactor,
) -> Result<(SecretString, CredentialSource, Redactor), CliError> {
    let key = CredentialKey::from_target(target, &global.account)?;
    match load_token(&ctx.store, &key, ctx.env.token.as_deref()).await? {
        Some((token, source)) => {
            let redactor = base_redactor.with_secret(token.expose_secret());
            Ok((token, source, redactor))
        }
        None => Err(CliError::missing_credential(
            "missing_credential",
            "no credential found for this server; set DSH_CONNECT_TOKEN or run 'dsh-connect auth login'",
            "auth login stores a session token in the OS keyring; DSH_CONNECT_TOKEN overrides keyring",
        )),
    }
}

async fn fetch_get(
    target: &ServerTarget,
    path_segments: &[&str],
    query: &[(String, String)],
    global: &GlobalArgs,
    ctx: &ExecutionContext,
    base_redactor: &Redactor,
) -> Result<Value, CliError> {
    let (token, _source, redactor) = resolve_bearer(global, target, ctx, base_redactor).await?;
    let client = ApiClient::new(target.clone())?;
    let response = client
        .request(Method::GET, path_segments, query, Some(&token), None)
        .await?;
    response.into_data(&redactor)
}

async fn auth_status(
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    base_redactor: &Redactor,
) -> Result<CommandSuccess, CliError> {
    let (token, source, redactor) = resolve_bearer(global, target, ctx, base_redactor).await?;
    let client = ApiClient::new(target.clone())?;
    let user = client
        .request(
            Method::GET,
            &["v1", "admin", "auth", "me"],
            &[],
            Some(&token),
            None,
        )
        .await?
        .into_data(&redactor)?;
    Ok(data_only(json!({
        "user": user,
        "credentialSource": source.as_str(),
        "account": global.account,
    })))
}

async fn auth_login(
    args: &crate::cli::AuthLoginArgs,
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    stdin: &mut dyn Read,
    base_redactor: &Redactor,
) -> Result<CommandSuccess, CliError> {
    let email = args.email.trim();
    if email.is_empty()
        || email.len() > 254
        || email.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n'))
    {
        return Err(CliError::usage(
            "invalid_email",
            "email must be non-empty, at most 254 bytes and free of NUL/CR/LF",
        ));
    }

    let password = if args.password_stdin {
        read_password_stdin(stdin)?
    } else {
        ctx.env.password.clone().unwrap_or_default()
    };
    if password.is_empty() {
        return Err(CliError::missing_credential(
            "missing_password",
            "password is required; pass --password-stdin or set DSH_CONNECT_PASSWORD",
            "passwords are never accepted via a plaintext command-line flag",
        ));
    }

    let login_redactor = base_redactor.with_secret(&password);
    let client = ApiClient::new(target.clone())?;
    let body = json!({ "email": email, "password": password });
    let response = client
        .request(
            Method::POST,
            &["v1", "admin", "auth", "login"],
            &[],
            None,
            Some(&body),
        )
        .await?;
    let status = response.status();
    let value = response.into_data(&login_redactor)?;

    let token_str = value
        .get("token")
        .and_then(Value::as_str)
        .filter(|token| {
            token.starts_with("adm_") && token.len() >= 8 && is_safe_bearer_token(token)
        })
        .ok_or_else(|| {
            CliError::protocol(
                "invalid_login_response",
                "login response did not contain a valid adm_ token",
                Some(status),
            )
        })?;
    let expires_at = value
        .get("expiresAt")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            CliError::protocol(
                "invalid_login_response",
                "login response is missing expiresAt",
                Some(status),
            )
        })?;
    let user = value
        .get("user")
        .filter(|value| value.is_object())
        .cloned()
        .ok_or_else(|| {
            CliError::protocol(
                "invalid_login_response",
                "login response is missing the user object",
                Some(status),
            )
        })?;

    let secret_token = SecretString::from(token_str.to_owned());
    if args.print_token {
        // Explicit --print-token never touches keyring.
        return Ok(CommandSuccess {
            data: json!({
                "token": token_str,
                "tokenPrinted": true,
                "credentialStored": false,
                "expiresAt": expires_at,
                "user": user,
                "account": global.account,
            }),
            forbidden_in_output: None,
        });
    }

    let key = CredentialKey::from_target(target, &global.account)?;
    store_token(&ctx.store, &key, &secret_token)
        .await
        .map_err(|error| {
            CliError::local(
                "credential_store_write_failed",
                &format!(
                    "login succeeded on the server, but storing the token failed: {}",
                    error.message
                ),
                error.retryable,
            )
            .with_details(json!({ "credentialStored": false }))
            .with_hint("retry auth login, or use auth login --print-token to print without storing")
            .redact(&login_redactor.with_secret(token_str))
        })?;

    Ok(CommandSuccess {
        data: json!({
            "tokenPrinted": false,
            "credentialStored": true,
            "credentialSource": "keyring",
            "expiresAt": expires_at,
            "user": user,
            "account": global.account,
        }),
        forbidden_in_output: Some(token_str.to_owned()),
    })
}

pub(crate) fn read_password_stdin(stdin: &mut dyn Read) -> Result<String, CliError> {
    let mut limited: Take<&mut dyn Read> = stdin.take(MAX_PASSWORD_STDIN_BYTES + 1);
    let mut buffer = Vec::new();
    limited.read_to_end(&mut buffer).map_err(|_| {
        CliError::local(
            "stdin_read_failed",
            "could not read password from standard input",
            false,
        )
    })?;
    if buffer.len() as u64 > MAX_PASSWORD_STDIN_BYTES {
        return Err(CliError::usage(
            "password_too_long",
            "password from standard input exceeds the 64 KiB limit",
        ));
    }
    let text = String::from_utf8(buffer).map_err(|_| {
        CliError::usage(
            "password_not_utf8",
            "password from standard input must be valid UTF-8",
        )
    })?;
    let without_lf = text.strip_suffix('\n').unwrap_or(&text);
    let without_crlf = without_lf.strip_suffix('\r').unwrap_or(without_lf);
    Ok(without_crlf.to_owned())
}

async fn auth_logout(
    global: &GlobalArgs,
    target: &ServerTarget,
    ctx: &ExecutionContext,
    base_redactor: &Redactor,
) -> Result<CommandSuccess, CliError> {
    let key = CredentialKey::from_target(target, &global.account)?;
    let loaded = load_token(&ctx.store, &key, ctx.env.token.as_deref()).await;
    let (bearer, source_label, had_credential, load_error) = match loaded {
        Ok(Some((token, source))) => {
            let label = source.as_str();
            (Some(token), label, true, None)
        }
        Ok(None) => (None, "none", false, None),
        Err(error) => (None, "none", false, Some(error)),
    };

    let delete_result = delete_token(&ctx.store, &key).await;
    let cleared_local = delete_result.is_ok();

    if !cleared_local {
        let store_error = delete_result
            .err()
            .map(|error| error.message)
            .unwrap_or_else(|| "unknown local store error".to_owned());
        return Err(CliError::local(
            "credential_store_delete_failed",
            &format!("could not clear local keyring credential: {store_error}"),
            true,
        )
        .with_details(json!({ "clearedLocalCredential": false })));
    }

    if let Some(error) = load_error {
        // Local delete succeeded even though the earlier read failed; surface the read error.
        return Err(error.with_details(json!({
            "clearedLocalCredential": true,
        })));
    }

    if !had_credential {
        return Ok(data_only(json!({
            "localCleared": true,
            "clearedLocalCredential": true,
            "serverRevoked": false,
            "serverStatus": null,
            "hadCredential": false,
            "credentialSource": source_label,
            "account": global.account,
        })));
    }

    let Some(token) = bearer else {
        return Err(CliError::local(
            "credential_state_inconsistent",
            "credential disappeared during logout before server request",
            false,
        )
        .with_details(json!({ "clearedLocalCredential": cleared_local })));
    };
    let redactor = base_redactor.with_secret(token.expose_secret());
    let client = ApiClient::new(target.clone())?;
    let send_result = client
        .request(
            Method::POST,
            &["v1", "admin", "auth", "logout"],
            &[],
            Some(&token),
            None,
        )
        .await;

    match send_result {
        Err(error) => {
            // Network / TLS / timeout failure: propagate the real error (exit 11/13)
            // with clearedLocalCredential: true and stdout empty.
            Err(error.with_cleared_local_credential(true))
        }
        Ok(raw) => match raw.status() {
            204 => Ok(data_only(json!({
                "localCleared": true,
                "clearedLocalCredential": true,
                "serverRevoked": true,
                "serverStatus": 204,
                "hadCredential": true,
                "credentialSource": source_label,
                "account": global.account,
            }))),
            401 => Ok(data_only(json!({
                "localCleared": true,
                "clearedLocalCredential": true,
                "serverRevoked": false,
                "serverStatus": 401,
                "hadCredential": true,
                "credentialSource": source_label,
                "account": global.account,
            }))),
            _ => Err(raw
                .into_api_error(&redactor)
                .with_cleared_local_credential(true)),
        },
    }
}

fn filter_sessions_locally(
    data: &mut Value,
    device: Option<&str>,
    workspace: Option<&str>,
) -> Result<(), CliError> {
    let object = data.as_object_mut().ok_or_else(|| {
        CliError::protocol(
            "invalid_response_shape",
            "expected an object from /v1/admin/sessions",
            None,
        )
    })?;
    if let Some(sessions_value) = object.get_mut("sessions") {
        let sessions = sessions_value.as_array_mut().ok_or_else(|| {
            CliError::protocol(
                "invalid_response_shape",
                "expected sessions to be an array from /v1/admin/sessions",
                None,
            )
        })?;
        sessions.retain(|item| {
            let device_ok = device.is_none_or(|expected| {
                item.get("deviceId").and_then(Value::as_str) == Some(expected)
            });
            let workspace_ok = workspace.is_none_or(|expected| {
                item.get("workspaceId").and_then(Value::as_str) == Some(expected)
            });
            device_ok && workspace_ok
        });
    } else {
        return Err(CliError::protocol(
            "invalid_response_shape",
            "response from /v1/admin/sessions is missing sessions",
            None,
        ));
    }
    if let Some(device) = device
        && let Some(warnings) = object.get_mut("warnings").and_then(Value::as_array_mut)
    {
        warnings.retain(|warning| warning.get("deviceId").and_then(Value::as_str) == Some(device));
    }
    Ok(())
}

pub(crate) fn resolve_dual(
    pos: &Option<String>,
    flag: &Option<String>,
    field: &str,
    flag_name: &str,
    value_name: &str,
) -> Result<String, CliError> {
    match (pos, flag) {
        (Some(left), Some(right)) if left != right => Err(CliError::usage(
            "argument_conflict",
            &format!("positional {field} and {flag_name} specify different values"),
        )),
        (Some(value), _) | (None, Some(value)) => Ok(value.clone()),
        (None, None) => Err(CliError::usage(
            "missing_required_argument",
            &format!("{field} is required (positional {value_name} or {flag_name})"),
        )),
    }
}

pub fn validate_id(value: &str, field: &str) -> Result<(), CliError> {
    if value.is_empty()
        || value.len() > 128
        || value == "."
        || value == ".."
        || value.contains(['\0', '\r', '\n'])
    {
        return Err(CliError::usage(
            "invalid_identifier",
            &format!("{field} must be 1..=128 bytes, not '.' or '..', without NUL/CR/LF"),
        ));
    }
    Ok(())
}

fn validate_short_text(value: &str, field: &str, max_bytes: usize) -> Result<(), CliError> {
    if value.is_empty()
        || value.len() > max_bytes
        || value
            .chars()
            .any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
    {
        return Err(CliError::usage(
            "invalid_parameter",
            &format!("{field} must be non-empty, at most {max_bytes} bytes, without NUL/CR/LF"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{filter_sessions_locally, resolve_dual, validate_id};
    use serde_json::json;

    #[test]
    fn sessions_local_filter_matches_exact_device_and_workspace() {
        let mut data = json!({
            "sessions": [
                {"sessionId": "s1", "deviceId": "dev_1", "workspaceId": "ws_1"},
                {"sessionId": "s2", "deviceId": "dev_1", "workspaceId": "ws_2"},
                {"sessionId": "s3", "deviceId": "dev_2", "workspaceId": "ws_1"}
            ],
            "warnings": [
                {"deviceId": "dev_1", "code": "device_offline"},
                {"deviceId": "dev_2", "code": "command_timeout"}
            ]
        });
        filter_sessions_locally(&mut data, Some("dev_1"), Some("ws_1")).expect("filter");
        assert_eq!(
            data["sessions"],
            json!([
                {"sessionId": "s1", "deviceId": "dev_1", "workspaceId": "ws_1"}
            ])
        );
        assert_eq!(
            data["warnings"],
            json!([
                {"deviceId": "dev_1", "code": "device_offline"}
            ])
        );
    }

    #[test]
    fn dual_argument_resolution_and_id_validation() {
        assert_eq!(
            resolve_dual(
                &Some("u1".to_owned()),
                &Some("u1".to_owned()),
                "userId",
                "--user-id",
                "USER_ID"
            )
            .expect("same values"),
            "u1"
        );
        assert!(
            resolve_dual(
                &Some("u1".to_owned()),
                &Some("u2".to_owned()),
                "userId",
                "--user-id",
                "USER_ID"
            )
            .is_err()
        );
        assert!(resolve_dual(&None, &None, "userId", "--user-id", "USER_ID").is_err());
        for bad in ["", ".", "..", "a\nb", "a\0b"] {
            assert!(validate_id(bad, "id").is_err());
        }
        assert!(validate_id("用户 / 1", "id").is_ok());
    }
}
