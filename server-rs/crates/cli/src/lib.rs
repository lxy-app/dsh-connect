//! `dsh-connect` CLI library: versioned API client, OS keyring credentials,
//! structured errors, exit codes and stable single-line JSON envelopes.

use std::{
    ffi::OsString,
    io::{Read, Write},
};

use clap::{Parser, error::ErrorKind as ClapErrorKind};

pub mod cli;
pub mod client;
pub mod commands;
pub mod config;
pub mod credentials;
pub mod error;
pub mod output;
pub mod redact;
pub mod write;

pub use cli::Cli;
pub use commands::ExecutionContext;
pub use config::EnvSnapshot;
pub use error::{CliError, ErrorKind, ExitCode};
pub use redact::Redactor;

/// Result of `clap::try_parse_from` failure, routed without leaking argument values.
#[derive(Debug)]
pub enum ParseFailure {
    /// Explicit `--help` / `-h` / `--version` / `-V` or `help` subcommand: stdout, exit 0.
    HelpOrVersion(String),
    /// Usage failure: JSON error envelope on stderr, stdout empty, exit 2.
    Usage { command: String, error: CliError },
}

pub fn parse_args<I, T>(args: I) -> Result<Cli, ParseFailure>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString>,
{
    let raw: Vec<OsString> = args.into_iter().map(Into::into).collect();
    match Cli::try_parse_from(raw.clone()) {
        Ok(cli) => Ok(cli),
        Err(error) => {
            let kind = error.kind();
            if matches!(
                kind,
                ClapErrorKind::DisplayHelp | ClapErrorKind::DisplayVersion
            ) {
                return Err(ParseFailure::HelpOrVersion(error.to_string()));
            }
            let command = best_effort_command(&raw);
            Err(ParseFailure::Usage {
                command,
                error: clap_error_to_cli_error(kind, &raw),
            })
        }
    }
}

fn clap_error_to_cli_error(kind: ClapErrorKind, raw: &[OsString]) -> CliError {
    let has_token_flag = raw
        .iter()
        .filter_map(|arg| arg.to_str())
        .any(|arg| arg == "--token" || arg.starts_with("--token="));
    if has_token_flag {
        return CliError::usage(
            "plaintext_token_forbidden",
            "plaintext --token is not supported; use DSH_CONNECT_TOKEN or OS keyring via auth login",
        )
        .with_hint("tokens in argv leak through shell history and process lists");
    }
    let (code, message) = match kind {
        ClapErrorKind::UnknownArgument => (
            "unknown_argument",
            "unrecognized argument or disallowed flag (check --help for supported flags)",
        ),
        ClapErrorKind::InvalidSubcommand => (
            "invalid_subcommand",
            "unknown subcommand (this build exposes read-only and auth commands only)",
        ),
        ClapErrorKind::MissingRequiredArgument => (
            "missing_required_argument",
            "missing required argument (check command --help)",
        ),
        ClapErrorKind::InvalidValue | ClapErrorKind::ValueValidation => (
            "invalid_argument_value",
            "an option received an invalid value (check allowed types/ranges in --help)",
        ),
        ClapErrorKind::TooManyValues
        | ClapErrorKind::TooFewValues
        | ClapErrorKind::WrongNumberOfValues
        | ClapErrorKind::NoEquals => (
            "invalid_value_count",
            "wrong number or format of values for an option",
        ),
        ClapErrorKind::ArgumentConflict => (
            "argument_conflict",
            "conflicting or duplicate command-line arguments were provided",
        ),
        ClapErrorKind::InvalidUtf8 => {
            ("invalid_utf8", "command-line arguments must be valid UTF-8")
        }
        ClapErrorKind::MissingSubcommand
        | ClapErrorKind::DisplayHelpOnMissingArgumentOrSubcommand => (
            "missing_subcommand",
            "a subcommand is required (run 'dsh-connect --help')",
        ),
        _ => (
            "invalid_arguments",
            "invalid command-line arguments (check --help)",
        ),
    };
    CliError::usage(code, message)
}

const KNOWN_COMMAND_WORDS: &[&str] = &[
    "auth",
    "status",
    "login",
    "logout",
    "overview",
    "users",
    "list",
    "access-preview",
    "devices",
    "mobile-devices",
    "sessions",
    "page",
    "interactions",
    "policies",
    "approval-policy",
    "get",
    "pairing-codes",
    "invitations",
    "audit",
    "settings",
    "create",
    "update",
    "delete",
    "rename",
    "revoke",
    "prompt",
    "cancel",
];

fn best_effort_command(raw: &[OsString]) -> String {
    let mut words = Vec::new();
    for arg in raw.iter().skip(1) {
        let Some(text) = arg.to_str() else { continue };
        if text.starts_with('-') {
            continue;
        }
        if KNOWN_COMMAND_WORDS.contains(&text) {
            words.push(text);
        }
    }
    if words.is_empty() {
        "unknown".to_owned()
    } else {
        words.join(".")
    }
}

/// Full library entry used by `src/main.rs` (and in-process tests).
pub async fn run_with_io(
    cli: &Cli,
    env: EnvSnapshot,
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> u8 {
    let command = cli.command.name();
    let base_redactor = base_redactor_from_env(&env);
    match credentials::default_store(&env) {
        Ok(store) => {
            let ctx = ExecutionContext { env, store };
            run_with_context(cli, &ctx, stdin, stdout, stderr).await
        }
        Err(error) => {
            let server_url =
                config::ServerTarget::from_global(&cli.global, env.server_url.as_deref())
                    .ok()
                    .map(|target| target.canonical_base_url);
            let error = error.redact(&base_redactor);
            let code = error.exit_code().code();
            let _ = output::write_failure(stderr, command, server_url.as_deref(), &error);
            code
        }
    }
}

pub async fn run_with_context(
    cli: &Cli,
    ctx: &ExecutionContext,
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> u8 {
    let command = cli.command.name();
    let base_redactor = base_redactor_from_env(&ctx.env);
    let target = match config::ServerTarget::from_global(&cli.global, ctx.env.server_url.as_deref())
    {
        Ok(target) => target,
        Err(error) => {
            let error = error.redact(&base_redactor);
            let code = error.exit_code().code();
            let _ = output::write_failure(stderr, command, None, &error);
            return code;
        }
    };
    let server_url = target.canonical_base_url.clone();

    match commands::execute(
        &cli.command,
        &cli.global,
        &target,
        ctx,
        stdin,
        &base_redactor,
    )
    .await
    {
        Ok(success) => {
            if let Some(forbidden) = &success.forbidden_in_output {
                let serialized = serde_json::to_string(&success.data).unwrap_or_default();
                if serialized.contains(forbidden.as_str()) {
                    let error = CliError::local(
                        "credential_output_guard",
                        "refused to write an output containing the unprinted credential",
                        false,
                    );
                    let _ = output::write_failure(stderr, command, Some(&server_url), &error);
                    return error.exit_code().code();
                }
            }
            if let Err(io_error) = output::write_success(
                stdout,
                command,
                Some(&server_url),
                success.data,
                cli.global.output,
            ) {
                if io_error.kind() == std::io::ErrorKind::BrokenPipe {
                    return 0;
                }
                let error = CliError::local(
                    "stdout_write_failed",
                    "could not write output to standard output",
                    false,
                );
                let _ = output::write_failure(stderr, command, Some(&server_url), &error);
                return error.exit_code().code();
            }
            0
        }
        Err(error) => {
            let error = error.redact(&base_redactor);
            let code = error.exit_code().code();
            let _ = output::write_failure(stderr, command, Some(&server_url), &error);
            code
        }
    }
}

fn base_redactor_from_env(env: &EnvSnapshot) -> Redactor {
    let mut redactor = Redactor::new();
    if let Some(token) = &env.token {
        redactor = redactor.with_secret(token.clone());
    }
    if let Some(password) = &env.password {
        redactor = redactor.with_secret(password.clone());
    }
    redactor
}

/// Helper for tests checking whether test backend is compiled in.
pub const fn test_backend_compiled() -> bool {
    credentials::test_keyring_backend_compiled()
}

#[cfg(test)]
mod tests {
    use clap::{CommandFactory, Parser};

    use super::{Cli, ParseFailure, best_effort_command, parse_args, test_backend_compiled};

    #[test]
    fn clap_definition_is_valid_and_has_no_token_flag() {
        Cli::command().debug_assert();
        let mut stack = vec![Cli::command()];
        while let Some(command) = stack.pop() {
            for arg in command.get_arguments() {
                let longs = arg
                    .get_long()
                    .into_iter()
                    .chain(arg.get_all_aliases().into_iter().flatten());
                for long in longs {
                    assert_ne!(long, "token", "plaintext --token must not exist");
                    assert_ne!(long, "password", "plaintext --password must not exist");
                }
            }
            stack.extend(command.get_subcommands().cloned());
        }
    }

    #[test]
    fn plaintext_token_flag_rejected_without_leaking_secret() {
        for args in [
            vec![
                "dsh-connect",
                "--token",
                "adm_supersecret_value_123",
                "overview",
            ],
            vec![
                "dsh-connect",
                "overview",
                "--token=adm_supersecret_value_123",
            ],
            vec![
                "dsh-connect",
                "login",
                "--token",
                "adm_supersecret_value_123",
            ],
        ] {
            let failure = parse_args(args).expect_err("plaintext token must be rejected");
            let ParseFailure::Usage { command, error } = failure else {
                panic!("expected usage error");
            };
            assert_eq!(error.exit_code().code(), 2);
            assert_eq!(error.code(), "plaintext_token_forbidden");
            let serialized = error.to_error_json().to_string();
            assert!(!serialized.contains("adm_supersecret_value_123"));
            assert!(!command.contains("adm_supersecret_value_123"));
        }
    }

    #[test]
    fn help_and_version_go_to_help_outcome_not_usage_error() {
        for args in [
            vec!["dsh-connect", "--help"],
            vec!["dsh-connect", "-V"],
            vec!["dsh-connect", "help"],
        ] {
            assert!(matches!(
                parse_args(args),
                Err(ParseFailure::HelpOrVersion(_))
            ));
        }
        match parse_args(["dsh-connect"]) {
            Err(ParseFailure::Usage { error, .. }) => {
                assert_eq!(error.exit_code().code(), 2);
            }
            other => panic!("expected usage error for no args, got {other:?}"),
        }
    }

    #[test]
    fn retired_admin_answer_and_personal_write_commands_are_not_declared() {
        for args in [
            vec!["dsh-connect", "prompt", "sess_1"],
            vec!["dsh-connect", "interactions", "decide"],
            vec!["dsh-connect", "interactions", "respond"],
            vec!["dsh-connect", "experts", "approve"],
            vec!["dsh-connect", "experts", "reject"],
            vec!["dsh-connect", "me", "pairing-codes", "create"],
        ] {
            assert!(
                Cli::try_parse_from(&args).is_err(),
                "must not declare {args:?}"
            );
        }

        // Phase-2 business writes exist, and their gate defaults to unconfirmed.
        let parsed = Cli::try_parse_from(["dsh-connect", "users", "create"])
            .expect("users create is declared");
        assert!(crate::write::is_write_command(&parsed.command));
    }

    #[test]
    fn best_effort_command_never_echoes_unknown_values() {
        use std::ffi::OsString;
        let args = [
            OsString::from("dsh-connect"),
            OsString::from("--token"),
            OsString::from("supersecret"),
            OsString::from("users"),
            OsString::from("list"),
        ];
        assert_eq!(best_effort_command(&args), "users.list");
    }

    #[test]
    #[cfg(not(feature = "test-support"))]
    fn default_feature_build_has_no_test_keyring_backend() {
        assert!(!test_backend_compiled());
        let env = super::EnvSnapshot::default();
        let store = crate::credentials::default_store(&env).expect("os store");
        let _ = store;
        assert_eq!(crate::credentials::test_keyring_backend_compiled(), false);
    }

    #[test]
    #[cfg(feature = "test-support")]
    fn test_support_build_reports_compiled_backend() {
        assert!(test_backend_compiled());
    }
}
