use std::{env, error::Error};

use thiserror::Error;
use tracing_subscriber::EnvFilter;

/// Default `RUST_LOG` directives when the variable is unset or empty.
pub const DEFAULT_LOG_FILTER: &str = "info,sqlx::query=warn";

/// Main Server log output format (`log_format` in TOML).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    /// Human-readable `tracing-subscriber` text lines (compatibility default).
    #[default]
    Text,
    /// Structured single-line JSON on stdout (`flatten_event`, `current_span`).
    Json,
}

impl LogFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Json => "json",
        }
    }
}

/// Pure `RUST_LOG` filter resolution so tests never mutate process environment.
///
/// `None` and `Some("")` use [`DEFAULT_LOG_FILTER`]. Non-empty input must parse as
/// valid `EnvFilter` directives; errors never include the original value.
pub fn resolve_env_filter(rust_log: Option<&str>) -> Result<EnvFilter, TelemetryError> {
    match rust_log {
        None | Some("") => {
            EnvFilter::try_new(DEFAULT_LOG_FILTER).map_err(|_| TelemetryError::InvalidFilter)
        }
        Some(raw) if raw.trim().is_empty() => Err(TelemetryError::InvalidFilter),
        Some(raw) => EnvFilter::try_new(raw).map_err(|_| TelemetryError::InvalidFilter),
    }
}

/// Installs the global `tracing` subscriber writing synchronously to stdout.
///
/// Text mode keeps `target` enabled. JSON mode uses the standard formatter with
/// `flatten_event(true)`, `with_target(true)`, `with_current_span(true)` and
/// `with_span_list(false)`, disabled ANSI, and the default UTC RFC3339 `SystemTime`
/// timer (no `time` feature). Filtering comes from `RUST_LOG` (`RUST_LOG` unset or
/// empty falls back to [`DEFAULT_LOG_FILTER`]; non-empty invalid values fail before
/// installing any subscriber).
pub fn init_tracing(log_format: LogFormat) -> Result<(), TelemetryError> {
    let rust_log = match env::var("RUST_LOG") {
        Ok(value) => Some(value),
        Err(env::VarError::NotPresent) => None,
        Err(env::VarError::NotUnicode(_)) => return Err(TelemetryError::InvalidFilter),
    };
    let filter = resolve_env_filter(rust_log.as_deref())?;

    match log_format {
        LogFormat::Text => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_target(true)
            .with_writer(std::io::stdout)
            .try_init()
            .map_err(TelemetryError::Init),
        LogFormat::Json => tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .flatten_event(true)
            .with_target(true)
            .with_current_span(true)
            .with_span_list(false)
            .with_ansi(false)
            .with_writer(std::io::stdout)
            .try_init()
            .map_err(TelemetryError::Init),
    }
}

#[derive(Debug, Error)]
pub enum TelemetryError {
    /// `RUST_LOG` was non-empty but invalid (or non-Unicode); raw value is omitted.
    #[error("RUST_LOG contains invalid filter directives")]
    InvalidFilter,
    #[error("could not initialize tracing")]
    Init(#[source] Box<dyn Error + Send + Sync>),
}

#[cfg(test)]
mod tests {
    use std::{
        ffi::OsStr,
        process::{Command, Stdio},
        sync::{Arc, Mutex},
    };

    use super::{DEFAULT_LOG_FILTER, LogFormat, TelemetryError, init_tracing, resolve_env_filter};

    const CHILD_MODE_ENV: &str = "DSH_CONNECT_TEST_TELEMETRY_MODE";
    const CHILD_CANARY_ENV: &str = "DSH_CONNECT_TEST_TELEMETRY_CANARY";
    const CHILD_BEGIN_MARKER: &str = "===DSH_TELEMETRY_LOGS_BEGIN===";
    const CHILD_END_MARKER: &str = "===DSH_TELEMETRY_LOGS_END===";
    const SECRET_CANARY: &str = "canary-rust-log-secret-9f8e7d";

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for LogBuffer {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log buffer").extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn default_filter_matches_info_and_sql_query_warn() {
        for rust_log in [None, Some("")] {
            let filter = resolve_env_filter(rust_log).expect("default filter");
            let output = LogBuffer::default();
            let writer = output.clone();
            let subscriber = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .with_target(true)
                .with_writer(move || writer.clone())
                .finish();
            let _guard = tracing::subscriber::set_default(subscriber);

            tracing::info!(target: "dsh_connect_app", "app info enabled");
            tracing::debug!(target: "dsh_connect_app", "app debug disabled");
            tracing::info!(target: "sqlx::query", "sql query info disabled");
            tracing::warn!(target: "sqlx::query", "sql query warn enabled");

            let logs = String::from_utf8(output.0.lock().expect("log buffer").clone())
                .expect("UTF-8 logs");
            assert!(logs.contains("app info enabled"), "{logs}");
            assert!(logs.contains("sql query warn enabled"), "{logs}");
            assert!(!logs.contains("app debug disabled"), "{logs}");
            assert!(!logs.contains("sql query info disabled"), "{logs}");
        }
        assert_eq!(DEFAULT_LOG_FILTER, "info,sqlx::query=warn");
    }

    #[test]
    fn explicit_valid_filter_overrides_default_levels() {
        let filter = resolve_env_filter(Some("debug,sqlx::query=off")).expect("valid filter");
        let output = LogBuffer::default();
        let writer = output.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_target(true)
            .with_writer(move || writer.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        tracing::debug!(target: "dsh_connect_adapter::http", "adapter debug enabled");
        tracing::error!(target: "sqlx::query", "sql error disabled by off");

        let logs =
            String::from_utf8(output.0.lock().expect("log buffer").clone()).expect("UTF-8 logs");
        assert!(logs.contains("adapter debug enabled"), "{logs}");
        assert!(!logs.contains("sql error disabled by off"), "{logs}");
    }

    #[test]
    fn non_empty_invalid_filter_is_rejected_without_echoing_input() {
        let invalid_cases = [
            "info=boguslevel",
            "a=b=c",
            "foo[{bar]=info",
            "   ",
            "info,warn=bogus",
        ];
        for raw in invalid_cases {
            let error = resolve_env_filter(Some(raw)).expect_err("must reject invalid filter");
            assert!(matches!(error, TelemetryError::InvalidFilter), "{error:?}");
            assert!(!error.to_string().contains(raw));
        }

        let canary_directive = format!("{SECRET_CANARY}=notalevel");
        let error = resolve_env_filter(Some(&canary_directive)).expect_err("canary must fail");
        assert!(!error.to_string().contains(SECRET_CANARY));
        assert!(!format!("{error:?}").contains(SECRET_CANARY));
    }

    fn begin_child_logs() {
        // Terminate libtest's `test <name> ... ` prefix line so marker lines are standalone.
        println!();
        println!("{CHILD_BEGIN_MARKER}");
        std::io::Write::flush(&mut std::io::stdout()).expect("flush stdout");
    }

    fn end_child_and_exit() -> ! {
        println!("{CHILD_END_MARKER}");
        std::io::Write::flush(&mut std::io::stdout()).expect("flush stdout");
        std::io::Write::flush(&mut std::io::stderr()).expect("flush stderr");
        std::process::exit(0);
    }

    fn emit_default_sample_logs() {
        let request_id = "0123456789abcdef0123456789abcdef";
        let span = tracing::info_span!(
            "http_request",
            http_request_id = %request_id,
            method = "GET",
            route = ""
        );
        span.record(
            "route",
            tracing::field::display("/v1/sessions/{sessionId}/page"),
        );
        span.in_scope(|| {
            tracing::info!(marker = "inner-request-log", "inside request span");
            tracing::info!(
                event = "http_request",
                http_request_id = %request_id,
                method = "GET",
                kind = "http",
                status = 200u16,
                class = "success",
                duration_ms = 1.37_f64,
                "HTTP request"
            );
        });
        tracing::info!(target: "sqlx::query", marker = "sql-info-hidden", "SELECT secret");
        tracing::warn!(target: "sqlx::query", marker = "sql-warn-shown", "slow query");
        tracing::debug!(marker = "debug-hidden", "debug hidden by default");
    }

    /// Subprocess entry point. It only runs child logic when `CHILD_MODE_ENV` is
    /// injected by the parent test through `Command::env` (never `env::set_var`).
    #[test]
    fn init_tracing_subprocess_entry() {
        let Ok(mode) = std::env::var(CHILD_MODE_ENV) else {
            return;
        };

        match mode.as_str() {
            "json_default" => {
                assert!(std::env::var_os("RUST_LOG").is_none());
                init_tracing(LogFormat::Json).expect("init json tracing");
                begin_child_logs();
                emit_default_sample_logs();
            }
            "json_empty_env" => {
                assert_eq!(
                    std::env::var_os("RUST_LOG").as_deref(),
                    Some(OsStr::new(""))
                );
                init_tracing(LogFormat::Json).expect("init json tracing with empty RUST_LOG");
                begin_child_logs();
                emit_default_sample_logs();
            }
            "json_custom_filter" => {
                init_tracing(LogFormat::Json).expect("init json tracing with custom RUST_LOG");
                begin_child_logs();
                tracing::debug!(marker = "debug-visible", "debug enabled by custom filter");
                tracing::info!(marker = "custom-info-visible", "info visible");
            }
            "text_default" => {
                assert!(std::env::var_os("RUST_LOG").is_none());
                init_tracing(LogFormat::Text).expect("init text tracing");
                begin_child_logs();
                tracing::info!(
                    listen_addr = %"127.0.0.1:12345",
                    "DSH Connect Rust Server listening"
                );
            }
            "expect_invalid_rust_log" => {
                let canary = std::env::var(CHILD_CANARY_ENV).unwrap_or_default();
                let error = init_tracing(LogFormat::Json).expect_err("invalid RUST_LOG must fail");
                assert!(matches!(error, TelemetryError::InvalidFilter));
                assert!(!error.to_string().contains(&canary));
                assert!(!format!("{error:?}").contains(&canary));

                let text_error = init_tracing(LogFormat::Text)
                    .expect_err("invalid RUST_LOG must fail in text too");
                assert!(matches!(text_error, TelemetryError::InvalidFilter));
                assert!(!text_error.to_string().contains(&canary));
            }
            "init_twice_fails" => {
                init_tracing(LogFormat::Json).expect("first init succeeds");
                let error = init_tracing(LogFormat::Json).expect_err("second init must fail");
                assert!(matches!(error, TelemetryError::Init(_)), "{error:?}");
            }
            other => panic!("unknown child telemetry mode: {other}"),
        }

        end_child_and_exit();
    }

    fn run_child(mode: &str, rust_log: Option<&OsStr>, canary: &str) -> String {
        let exe = std::env::current_exe().expect("current test executable");
        let mut command = Command::new(exe);
        command
            .args([
                "--exact",
                "telemetry::tests::init_tracing_subprocess_entry",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD_MODE_ENV, mode)
            .env(CHILD_CANARY_ENV, canary)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        match rust_log {
            Some(value) => command.env("RUST_LOG", value),
            None => command.env_remove("RUST_LOG"),
        };
        let output = command.output().expect("run telemetry child process");
        let stdout = String::from_utf8(output.stdout).expect("UTF-8 child stdout");
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        assert!(
            output.status.success(),
            "telemetry child ({mode}) failed with {:?}\nstdout:\n{stdout}\nstderr:\n{stderr}",
            output.status
        );
        stdout
    }

    fn extract_marked_lines(stdout: &str) -> Vec<&str> {
        let lines: Vec<&str> = stdout.lines().collect();
        let begin = lines
            .iter()
            .position(|line| *line == CHILD_BEGIN_MARKER)
            .expect("begin marker in child stdout");
        let end = lines[begin + 1..]
            .iter()
            .position(|line| *line == CHILD_END_MARKER)
            .map(|offset| begin + 1 + offset)
            .expect("end marker in child stdout");
        lines[begin + 1..end]
            .iter()
            .copied()
            .filter(|line| !line.is_empty())
            .collect()
    }

    fn assert_json_lines(stdout: &str) -> Vec<serde_json::Value> {
        let lines = extract_marked_lines(stdout);
        assert!(!lines.is_empty(), "expected JSON log lines, got none");
        lines
            .iter()
            .map(|line| {
                assert!(!line.contains('\u{1b}'), "JSON line contains ANSI: {line}");
                serde_json::from_str::<serde_json::Value>(line)
                    .unwrap_or_else(|err| panic!("line is not valid JSON ({err}): {line}"))
            })
            .collect()
    }

    fn assert_default_sample_json(stdout: &str) {
        let events = assert_json_lines(stdout);
        for event in &events {
            assert!(event.is_object(), "expected JSON object: {event}");
            assert!(
                event.get("fields").is_none(),
                "event must be flattened: {event}"
            );
            assert!(
                event.get("spans").is_none(),
                "span_list must be off: {event}"
            );
            let timestamp = event["timestamp"].as_str().expect("timestamp string");
            assert!(
                timestamp.contains('T') && timestamp.ends_with('Z'),
                "{timestamp}"
            );
            assert!(event["level"].is_string(), "level string: {event}");
            let target = event["target"].as_str().expect("target string");
            assert!(
                target.starts_with("dsh_connect_infrastructure") || target == "sqlx::query",
                "unexpected target: {target}"
            );
        }

        let markers: Vec<&str> = events
            .iter()
            .filter_map(|event| event.get("marker").and_then(|m| m.as_str()))
            .collect();
        assert!(markers.contains(&"inner-request-log"), "{markers:?}");
        assert!(markers.contains(&"sql-warn-shown"), "{markers:?}");
        assert!(!markers.contains(&"sql-info-hidden"), "{markers:?}");
        assert!(!markers.contains(&"debug-hidden"), "{markers:?}");
        assert!(stdout.contains("\"target\":\"sqlx::query\""), "{stdout}");

        let access = events
            .iter()
            .find(|event| event.get("event").and_then(|v| v.as_str()) == Some("http_request"))
            .expect("access event present");
        assert_eq!(access["level"], "INFO");
        assert_eq!(access["event"], "http_request");
        assert_eq!(
            access["http_request_id"],
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(access["method"], "GET");
        assert_eq!(access["kind"], "http");
        assert_eq!(access["status"], 200);
        assert_eq!(access["class"], "success");
        assert!(access["duration_ms"].is_number(), "{access}");
        assert_eq!(
            access["span"]["http_request_id"],
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(access["span"]["route"], "/v1/sessions/{sessionId}/page");
        assert_eq!(access["span"]["method"], "GET");
        assert_eq!(access["span"]["name"], "http_request");

        let inner = events
            .iter()
            .find(|event| event.get("marker").and_then(|m| m.as_str()) == Some("inner-request-log"))
            .expect("inner request log present");
        assert_eq!(
            inner["span"]["http_request_id"],
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(inner["span"]["route"], "/v1/sessions/{sessionId}/page");
    }

    #[test]
    fn json_subprocess_default_filter_has_flattened_structured_lines() {
        let stdout = run_child("json_default", None, SECRET_CANARY);
        assert_default_sample_json(&stdout);
        assert!(!stdout.contains(SECRET_CANARY));
    }

    #[test]
    fn json_subprocess_empty_rust_log_uses_default_filter() {
        let stdout = run_child("json_empty_env", Some(OsStr::new("")), SECRET_CANARY);
        assert_default_sample_json(&stdout);
    }

    #[test]
    fn log_format_names_are_lowercase() {
        assert_eq!(LogFormat::default(), LogFormat::Text);
        assert_eq!(LogFormat::Text.as_str(), "text");
        assert_eq!(LogFormat::Json.as_str(), "json");
    }

    #[test]
    fn json_subprocess_honors_valid_non_empty_rust_log() {
        let stdout = run_child(
            "json_custom_filter",
            Some(OsStr::new("info,sqlx::query=debug")),
            SECRET_CANARY,
        );
        let events = assert_json_lines(&stdout);
        assert!(
            events
                .iter()
                .all(|event| event.get("marker").and_then(|m| m.as_str()) != Some("debug-visible"))
        );
        assert!(events.iter().any(
            |event| event.get("marker").and_then(|m| m.as_str()) == Some("custom-info-visible")
        ));

        let debug_stdout = run_child(
            "json_custom_filter",
            Some(OsStr::new("debug")),
            SECRET_CANARY,
        );
        let debug_events = assert_json_lines(&debug_stdout);
        assert!(debug_events.iter().any(|event| event["level"] == "DEBUG"));
    }

    #[test]
    fn text_subprocess_keeps_token_parseable_fields_and_target() {
        let stdout = run_child("text_default", None, SECRET_CANARY);
        let lines = extract_marked_lines(&stdout);
        assert_eq!(lines.len(), 1, "{lines:?}");
        let line = lines[0];
        assert!(
            !line.trim_start().starts_with('{'),
            "text mode must not emit JSON: {line}"
        );
        assert!(
            line.contains("dsh_connect_infrastructure"),
            "target enabled: {line}"
        );
        let clean = strip_ansi(line);
        assert!(
            clean
                .split_whitespace()
                .any(|token| token == "listen_addr=127.0.0.1:12345"),
            "listen_addr token missing: {clean}"
        );
    }

    fn strip_ansi(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        let mut chars = input.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\u{1b}' && chars.peek() == Some(&'[') {
                chars.next();
                for code in chars.by_ref() {
                    if ('@'..='~').contains(&code) {
                        break;
                    }
                }
            } else {
                out.push(ch);
            }
        }
        out
    }

    #[test]
    fn init_tracing_subprocess_rejects_invalid_non_empty_rust_log_without_leaking_it() {
        for (value, canary) in [
            (
                format!("{SECRET_CANARY}=notalevel"),
                SECRET_CANARY.to_owned(),
            ),
            ("info,foo=bar=baz".to_owned(), "foo=bar=baz".to_owned()),
            (
                format!("{SECRET_CANARY}[{{unclosed=info"),
                SECRET_CANARY.to_owned(),
            ),
        ] {
            let stdout = run_child("expect_invalid_rust_log", Some(OsStr::new(&value)), &canary);
            assert!(!stdout.contains(&canary));
            assert!(!stdout.contains(SECRET_CANARY));
        }
    }

    #[cfg(unix)]
    #[test]
    fn init_tracing_subprocess_rejects_non_unicode_rust_log() {
        use std::os::unix::ffi::OsStrExt;
        let raw = OsStr::from_bytes(b"info\xffsecret");
        let stdout = run_child("expect_invalid_rust_log", Some(raw), "info");
        assert!(!stdout.contains("secret"));
    }

    #[test]
    fn init_tracing_subprocess_fails_fast_when_subscriber_already_set() {
        let stdout = run_child("init_twice_fails", None, SECRET_CANARY);
        assert!(!stdout.contains(CHILD_BEGIN_MARKER));
    }
}
