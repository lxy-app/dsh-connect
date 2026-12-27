//! Stable error model, machine error kinds and documented process exit codes.

use serde::Serialize;
use serde_json::Value;

use crate::redact::Redactor;

/// Process exit codes for `dsh-connect`.
///
/// Codes `0`, `2`, `4`..`15` are used by this phase. Code `3` is reserved for
/// phase-two write confirmation so scripts can rely on the full table today.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ExitCode {
    Success = 0,
    Usage = 2,
    Confirmation = 3,
    MissingCredential = 4,
    Unauthorized = 5,
    Forbidden = 6,
    NotFound = 7,
    Conflict = 8,
    RateLimited = 9,
    Unavailable = 10,
    Timeout = 11,
    Api = 12,
    Transport = 13,
    Local = 14,
    Protocol = 15,
}

impl ExitCode {
    pub const fn code(self) -> u8 {
        self as u8
    }
}

/// Machine-readable category serialized as `error.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    Usage,
    Confirmation,
    Credential,
    Auth,
    Forbidden,
    NotFound,
    Conflict,
    Rate,
    Unavailable,
    Timeout,
    Api,
    Transport,
    Local,
    Protocol,
}

impl ErrorKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Usage => "usage",
            Self::Confirmation => "confirmation",
            Self::Credential => "credential",
            Self::Auth => "auth",
            Self::Forbidden => "forbidden",
            Self::NotFound => "notfound",
            Self::Conflict => "conflict",
            Self::Rate => "rate",
            Self::Unavailable => "unavailable",
            Self::Timeout => "timeout",
            Self::Api => "api",
            Self::Transport => "transport",
            Self::Local => "local",
            Self::Protocol => "protocol",
        }
    }
}

impl Serialize for ErrorKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

#[derive(Debug, Default)]
pub struct ErrorExtras {
    pub http_status: Option<u16>,
    pub details: Option<Value>,
    pub request_id: Option<String>,
    pub hint: Option<String>,
}

/// Structured CLI error. Never stores raw response bodies or plaintext secrets.
#[derive(Debug)]
pub struct CliError {
    kind: ErrorKind,
    exit_code: ExitCode,
    code: String,
    message: String,
    retryable: bool,
    extras: Box<ErrorExtras>,
}

impl CliError {
    pub fn new(
        kind: ErrorKind,
        exit_code: ExitCode,
        code: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            kind,
            exit_code,
            code: code.into(),
            message: message.into(),
            retryable,
            extras: Box::default(),
        }
    }

    pub fn usage(code: &str, message: &str) -> Self {
        Self::new(ErrorKind::Usage, ExitCode::Usage, code, message, false)
    }

    pub fn missing_credential(code: &str, message: &str, hint: &str) -> Self {
        Self::new(
            ErrorKind::Credential,
            ExitCode::MissingCredential,
            code,
            message,
            false,
        )
        .with_hint(hint)
    }

    pub fn local(code: &str, message: &str, retryable: bool) -> Self {
        Self::new(ErrorKind::Local, ExitCode::Local, code, message, retryable)
    }

    pub fn protocol(code: &str, message: &str, http_status: Option<u16>) -> Self {
        Self::new(
            ErrorKind::Protocol,
            ExitCode::Protocol,
            code,
            message,
            false,
        )
        .with_http_status_opt(http_status)
    }

    pub fn transport(code: &str, message: &str, retryable: bool) -> Self {
        Self::new(
            ErrorKind::Transport,
            ExitCode::Transport,
            code,
            message,
            retryable,
        )
    }

    pub fn timeout(code: &str, message: &str, retryable: bool) -> Self {
        Self::new(
            ErrorKind::Timeout,
            ExitCode::Timeout,
            code,
            message,
            retryable,
        )
    }

    pub const fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub const fn exit_code(&self) -> ExitCode {
        self.exit_code
    }

    pub fn code(&self) -> &str {
        &self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub const fn retryable(&self) -> bool {
        self.retryable
    }

    pub fn http_status(&self) -> Option<u16> {
        self.extras.http_status
    }

    pub fn details(&self) -> Option<&Value> {
        self.extras.details.as_ref()
    }

    pub fn hint(&self) -> Option<&str> {
        self.extras.hint.as_deref()
    }

    pub fn request_id(&self) -> Option<&str> {
        self.extras.request_id.as_deref()
    }

    pub fn with_http_status(mut self, status: u16) -> Self {
        self.extras.http_status = Some(status);
        self
    }

    fn with_http_status_opt(mut self, status: Option<u16>) -> Self {
        if let Some(status) = status {
            self.extras.http_status = Some(status);
        }
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.extras.details = Some(details);
        self
    }

    pub fn with_request_id(mut self, request_id: Option<String>) -> Self {
        self.extras.request_id = request_id.filter(|value| valid_request_id(value));
        self
    }

    /// Echoes the CLI's stable write `requestId` in both `error.requestId` and
    /// `error.details.requestId` (preserving other redacted `details` keys).
    pub fn with_request_id_echo(mut self, request_id: &str) -> Self {
        self.extras.request_id = Some(request_id.to_owned());
        let mut map = match self.extras.details.take() {
            Some(Value::Object(map)) => map,
            Some(other) => {
                let mut map = serde_json::Map::new();
                map.insert("serverDetails".to_owned(), other);
                map
            }
            None => serde_json::Map::new(),
        };
        map.insert("requestId".to_owned(), Value::String(request_id.to_owned()));
        self.extras.details = Some(Value::Object(map));
        self
    }

    pub fn with_hint(mut self, hint: &str) -> Self {
        self.extras.hint = Some(hint.to_owned());
        self
    }

    /// Attaches `details.clearedLocalCredential` while preserving any redacted
    /// server `details` fields. Used by `auth logout` remote-failure paths.
    pub fn with_cleared_local_credential(mut self, cleared: bool) -> Self {
        let mut object = match self.extras.details.take() {
            Some(Value::Object(map)) => map,
            Some(other) => {
                let mut map = serde_json::Map::new();
                map.insert("serverDetails".to_owned(), other);
                map
            }
            None => serde_json::Map::new(),
        };
        object.insert("clearedLocalCredential".to_owned(), Value::Bool(cleared));
        self.extras.details = Some(Value::Object(object));
        self
    }

    /// Redacts all string fields and sensitive object keys in place.
    pub fn redact(mut self, redactor: &Redactor) -> Self {
        self.message = redactor.redact_str(&self.message);
        if let Some(details) = self.extras.details.take() {
            self.extras.details = Some(redactor.redact_value(&details));
        }
        if let Some(hint) = self.extras.hint.take() {
            self.extras.hint = Some(redactor.redact_str(&hint));
        }
        if let Some(request_id) = self.extras.request_id.take() {
            self.extras.request_id =
                Some(redactor.redact_str(&request_id)).filter(|value| valid_request_id(value));
        }
        self
    }

    pub fn to_error_json(&self) -> Value {
        let mut object = serde_json::Map::new();
        object.insert(
            "kind".to_owned(),
            Value::String(self.kind.as_str().to_owned()),
        );
        object.insert("code".to_owned(), Value::String(self.code.clone()));
        object.insert("message".to_owned(), Value::String(self.message.clone()));
        object.insert("retryable".to_owned(), Value::Bool(self.retryable));
        match self.extras.http_status {
            Some(status) => {
                object.insert("httpStatus".to_owned(), Value::from(status));
            }
            None => {
                object.insert("httpStatus".to_owned(), Value::Null);
            }
        }
        object.insert(
            "details".to_owned(),
            self.extras.details.clone().unwrap_or(Value::Null),
        );
        if let Some(request_id) = &self.extras.request_id {
            object.insert("requestId".to_owned(), Value::String(request_id.clone()));
        }
        if let Some(hint) = &self.extras.hint {
            object.insert("hint".to_owned(), Value::String(hint.clone()));
        }
        Value::Object(object)
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{} ({})", self.code, self.kind.as_str())
    }
}

impl std::error::Error for CliError {}

pub fn valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{ErrorKind, ExitCode};

    #[test]
    fn exit_codes_match_documented_contract() {
        assert_eq!(ExitCode::Success.code(), 0);
        assert_eq!(ExitCode::Usage.code(), 2);
        assert_eq!(ExitCode::Confirmation.code(), 3);
        assert_eq!(ExitCode::MissingCredential.code(), 4);
        assert_eq!(ExitCode::Unauthorized.code(), 5);
        assert_eq!(ExitCode::Forbidden.code(), 6);
        assert_eq!(ExitCode::NotFound.code(), 7);
        assert_eq!(ExitCode::Conflict.code(), 8);
        assert_eq!(ExitCode::RateLimited.code(), 9);
        assert_eq!(ExitCode::Unavailable.code(), 10);
        assert_eq!(ExitCode::Timeout.code(), 11);
        assert_eq!(ExitCode::Api.code(), 12);
        assert_eq!(ExitCode::Transport.code(), 13);
        assert_eq!(ExitCode::Local.code(), 14);
        assert_eq!(ExitCode::Protocol.code(), 15);
        assert_eq!(
            serde_json::to_value(ErrorKind::NotFound).expect("serialize kind"),
            json!("notfound")
        );
        assert_eq!(
            serde_json::to_value(ErrorKind::Rate).expect("serialize kind"),
            json!("rate")
        );
    }
}
