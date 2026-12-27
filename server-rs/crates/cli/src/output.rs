//! Single-line JSON envelopes and optional human-readable success summaries.

use std::io::{self, Write};

use serde_json::{Value, json};

use crate::{cli::OutputFormat, error::CliError};

/// Schema version of the CLI machine envelope (distinct from protocol `v`).
pub const ENVELOPE_SCHEMA_VERSION: u32 = 1;

pub fn write_success(
    stdout: &mut dyn Write,
    command: &str,
    server_url: Option<&str>,
    data: Value,
    format: OutputFormat,
) -> io::Result<()> {
    match format {
        OutputFormat::Json => {
            let envelope = json!({
                "schemaVersion": ENVELOPE_SCHEMA_VERSION,
                "ok": true,
                "command": command,
                "serverUrl": server_url,
                "data": data,
            });
            write_single_line(stdout, &envelope)
        }
        OutputFormat::Text => {
            let server_label = server_url.unwrap_or("(unresolved)");
            let pretty = serde_json::to_string_pretty(&data).map_err(io::Error::other)?;
            writeln!(stdout, "{command} ok ({server_label})")?;
            writeln!(stdout, "{pretty}")
        }
    }
}

pub fn write_failure(
    stderr: &mut dyn Write,
    command: &str,
    server_url: Option<&str>,
    error: &CliError,
) -> io::Result<()> {
    let envelope = json!({
        "schemaVersion": ENVELOPE_SCHEMA_VERSION,
        "ok": false,
        "command": command,
        "serverUrl": server_url,
        "error": error.to_error_json(),
    });
    write_single_line(stderr, &envelope)
}

fn write_single_line(writer: &mut dyn Write, value: &Value) -> io::Result<()> {
    let serialized = serde_json::to_string(value).map_err(io::Error::other)?;
    writer.write_all(serialized.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{write_failure, write_success};
    use crate::{cli::OutputFormat, error::CliError};

    #[test]
    fn success_envelope_is_single_line_with_all_keys() {
        let mut out = Vec::new();
        let data = json!({"items": ["line\nbreak", "quote\"x"], "count": 1});
        write_success(
            &mut out,
            "users.list",
            Some("http://127.0.0.1:8787"),
            data.clone(),
            OutputFormat::Json,
        )
        .expect("write success");
        let text = String::from_utf8(out).expect("utf8");
        assert!(text.ends_with('\n'));
        assert_eq!(
            text.matches('\n').count(),
            1,
            "must be exactly one line: {text:?}"
        );
        let value: Value = serde_json::from_str(text.trim_end()).expect("parse envelope");
        assert_eq!(value["schemaVersion"], json!(1));
        assert_eq!(value["ok"], json!(true));
        assert_eq!(value["command"], json!("users.list"));
        assert_eq!(value["serverUrl"], json!("http://127.0.0.1:8787"));
        assert_eq!(value["data"], data);
        assert!(value.get("error").is_none());
    }

    #[test]
    fn failure_envelope_uses_stderr_shape_and_null_server_url() {
        let mut out = Vec::new();
        let error = CliError::usage("invalid_arguments", "bad flag");
        write_failure(&mut out, "unknown", None, &error).expect("write failure");
        let text = String::from_utf8(out).expect("utf8");
        assert_eq!(text.matches('\n').count(), 1);
        let value: Value = serde_json::from_str(text.trim_end()).expect("parse envelope");
        assert_eq!(value["ok"], json!(false));
        assert_eq!(value["serverUrl"], Value::Null);
        assert_eq!(value["error"]["kind"], json!("usage"));
        assert_eq!(value["error"]["code"], json!("invalid_arguments"));
        assert_eq!(value["error"]["httpStatus"], Value::Null);
        assert_eq!(value["error"]["details"], Value::Null);
        assert!(value.get("data").is_none());
    }
}
