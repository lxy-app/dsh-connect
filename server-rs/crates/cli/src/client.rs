//! Versioned HTTP API client (pure rustls, no redirects, strict JSON envelopes).

use std::time::Duration;

use reqwest::{
    Method,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue, RETRY_AFTER},
};
use secrecy::{ExposeSecret, SecretString};
use serde_json::{Value, json};

use dsh_connect_protocol::ApiErrorResponse;

use crate::{
    config::ServerTarget,
    credentials::is_safe_bearer_token,
    error::{CliError, ErrorKind, ExitCode, valid_request_id},
    redact::Redactor,
};

const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const REQUEST_ID_HEADER: &str = "x-request-id";

pub struct ApiClient {
    http: reqwest::Client,
    target: ServerTarget,
}

impl ApiClient {
    pub fn new(target: ServerTarget) -> Result<Self, CliError> {
        let mut builder = reqwest::Client::builder()
            .use_rustls_tls()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(target.timeout)
            .connect_timeout(target.timeout.min(Duration::from_secs(10)))
            .user_agent(concat!("dsh-connect/", env!("CARGO_PKG_VERSION")))
            .tls_built_in_webpki_certs(true)
            .danger_accept_invalid_certs(false)
            .danger_accept_invalid_hostnames(false);

        if let Some(ca_path) = &target.ca_cert_path {
            let pem = std::fs::read(ca_path).map_err(|_| {
                CliError::local(
                    "ca_cert_unreadable",
                    "could not read the file passed to --ca-cert",
                    false,
                )
            })?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem).map_err(|_| {
                CliError::local(
                    "ca_cert_invalid",
                    "--ca-cert file does not contain a valid PEM X.509 certificate bundle",
                    false,
                )
            })?;
            if certs.is_empty() {
                return Err(CliError::local(
                    "ca_cert_invalid",
                    "--ca-cert file contained no certificates",
                    false,
                ));
            }
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }

        let http = builder.build().map_err(|_| {
            CliError::local(
                "http_client_init_failed",
                "failed to initialize the rustls HTTP client",
                false,
            )
        })?;
        Ok(Self { http, target })
    }

    pub async fn request(
        &self,
        method: Method,
        path_segments: &[&str],
        query: &[(String, String)],
        bearer: Option<&SecretString>,
        json_body: Option<&Value>,
    ) -> Result<RawResponse, CliError> {
        let url = self.target.endpoint_url(path_segments, query)?;
        let mut request = self
            .http
            .request(method, url)
            .header(ACCEPT, HeaderValue::from_static("application/json"));

        if let Some(token) = bearer {
            let secret = token.expose_secret();
            if !is_safe_bearer_token(secret) {
                return Err(CliError::missing_credential(
                    "invalid_credential",
                    "credential cannot be placed in an Authorization header",
                    "check DSH_CONNECT_TOKEN or run auth login",
                ));
            }
            let mut value = HeaderValue::from_str(&format!("Bearer {secret}")).map_err(|_| {
                CliError::missing_credential(
                    "invalid_credential",
                    "credential cannot be encoded in an Authorization header",
                    "check DSH_CONNECT_TOKEN or run auth login",
                )
            })?;
            value.set_sensitive(true);
            request = request.header(AUTHORIZATION, value);
        }

        if let Some(body) = json_body {
            request = request.json(body);
        }

        let mut response = request
            .send()
            .await
            .map_err(|error| map_transport_error(&error))?;
        let status = response.status();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 256 && !value.chars().any(char::is_control))
            .map(str::to_owned);
        let retry_after_seconds = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok());
        let request_id = response
            .headers()
            .get(REQUEST_ID_HEADER)
            .and_then(|value| value.to_str().ok())
            .filter(|value| valid_request_id(value))
            .map(str::to_owned);

        let mut body = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                        return Err(CliError::protocol(
                            "response_too_large",
                            "server response exceeded the 16 MiB client limit",
                            Some(status.as_u16()),
                        ));
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(error) => {
                    return Err(map_transport_error(&error).with_http_status(status.as_u16()));
                }
            }
        }

        Ok(RawResponse {
            status: status.as_u16(),
            content_type,
            retry_after_seconds,
            request_id,
            body,
        })
    }
}

pub struct RawResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub retry_after_seconds: Option<u64>,
    pub request_id: Option<String>,
    pub body: Vec<u8>,
}

impl RawResponse {
    pub const fn status(&self) -> u16 {
        self.status
    }

    /// Converts a read/login response into CLI `data`:
    /// - 204 -> `null`
    /// - 3xx -> transport redirect refusal (exit 13)
    /// - other 2xx -> parsed JSON value, or protocol error (exit 15)
    /// - non-2xx -> mapped Server API error
    pub fn into_data(self, redactor: &Redactor) -> Result<Value, CliError> {
        if self.status == 204 {
            return Ok(Value::Null);
        }
        if (300..400).contains(&self.status) {
            return Err(redirect_error(self.status));
        }
        if (200..300).contains(&self.status) {
            return serde_json::from_slice::<Value>(&self.body).map_err(|_| {
                CliError::protocol(
                    "invalid_response_json",
                    "server returned a non-JSON body for a 2xx response",
                    Some(self.status),
                )
                .with_details(json!({
                    "httpStatus": self.status,
                    "contentType": self.content_type.as_deref(),
                    "bodyBytes": self.body.len(),
                }))
            });
        }
        Err(self.into_api_error(redactor))
    }

    /// Maps a non-2xx `RawResponse` (or redirect status) into a structured `CliError`.
    pub fn into_api_error(self, redactor: &Redactor) -> CliError {
        if (300..400).contains(&self.status) {
            return redirect_error(self.status);
        }

        let parsed = serde_json::from_slice::<ApiErrorResponse>(&self.body)
            .ok()
            .filter(|envelope| envelope.v == 1);

        let (code, message, retryable, details) = match &parsed {
            Some(envelope) => {
                let details = envelope
                    .error
                    .details
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
                    .map(|value| redactor.redact_value(&value));
                (
                    envelope.error.code.clone(),
                    redactor.redact_str(&envelope.error.message),
                    envelope.error.retryable,
                    details,
                )
            }
            None => (
                status_fallback_code(self.status),
                format!("server returned HTTP {}", self.status),
                self.status == 429 || self.status >= 500,
                None,
            ),
        };

        let details_value = match (details.unwrap_or(Value::Null), self.retry_after_seconds) {
            (existing, Some(seconds)) => {
                let mut map = match existing {
                    Value::Object(map) => map,
                    other => {
                        let mut map = serde_json::Map::new();
                        if !other.is_null() {
                            map.insert("serverDetails".to_owned(), other);
                        }
                        map
                    }
                };
                map.entry("retryAfterSeconds".to_owned())
                    .or_insert_with(|| Value::from(seconds));
                Value::Object(map)
            }
            (existing, None) => existing,
        };

        self.finish_error(code, message, retryable, details_value, &self.request_id)
    }

    fn finish_error(
        &self,
        code: String,
        message: String,
        retryable: bool,
        details: Value,
        request_id: &Option<String>,
    ) -> CliError {
        let classification = classify_server_error(self.status, &code, &details, retryable);
        let mut error = CliError::new(
            classification.kind,
            classification.exit_code,
            code,
            message,
            classification.retryable,
        )
        .with_http_status(self.status)
        .with_details(details)
        .with_request_id(request_id.clone());
        if let Some(hint) = classification.hint {
            error = error.with_hint(hint);
        }
        error
    }
}

fn redirect_error(status: u16) -> CliError {
    CliError::transport(
        "redirect_rejected",
        "server attempted an HTTP redirect; redirects are disabled to protect credentials",
        false,
    )
    .with_http_status(status)
    .with_details(json!({ "status": status }))
}

struct ErrorClassification {
    kind: ErrorKind,
    exit_code: ExitCode,
    retryable: bool,
    hint: Option<&'static str>,
}

fn classify_server_error(
    status: u16,
    code: &str,
    details: &Value,
    retryable: bool,
) -> ErrorClassification {
    if status == 401 || code == "unauthorized" {
        return ErrorClassification {
            kind: ErrorKind::Auth,
            exit_code: ExitCode::Unauthorized,
            retryable: false,
            hint: Some("check DSH_CONNECT_TOKEN or run 'dsh-connect auth login'"),
        };
    }
    if status == 403 || code == "forbidden" {
        return ErrorClassification {
            kind: ErrorKind::Forbidden,
            exit_code: ExitCode::Forbidden,
            retryable: false,
            hint: Some("the current credential role cannot call this endpoint"),
        };
    }
    if status == 404 || code == "not_found" {
        return ErrorClassification {
            kind: ErrorKind::NotFound,
            exit_code: ExitCode::NotFound,
            retryable: false,
            hint: None,
        };
    }
    if status == 429 || code == "rate_limited" || code == "email_verification_attempts_exceeded" {
        return ErrorClassification {
            kind: ErrorKind::Rate,
            exit_code: ExitCode::RateLimited,
            retryable: true,
            hint: Some("back off before retrying; see details.retryAfterSeconds when present"),
        };
    }
    if status == 504 || code == "command_timeout" || code == "outcome_unknown" {
        return ErrorClassification {
            kind: ErrorKind::Timeout,
            exit_code: ExitCode::Timeout,
            retryable,
            hint: Some(
                "timeout/uncertain outcome; do not blindly retry writes with a new requestId",
            ),
        };
    }
    if code == "device_offline"
        || details.get("submitted") == Some(&Value::Bool(false))
        || matches!(code, "invitation_email_unavailable" | "preview_unavailable")
    {
        return ErrorClassification {
            kind: ErrorKind::Unavailable,
            exit_code: ExitCode::Unavailable,
            retryable,
            hint: Some(
                "target desktop or dependency is unavailable; verify device/Connector state",
            ),
        };
    }
    if status == 409
        || matches!(
            code,
            "conflict" | "idempotency_conflict" | "request_in_flight"
        )
    {
        return ErrorClassification {
            kind: ErrorKind::Conflict,
            exit_code: ExitCode::Conflict,
            retryable: false,
            hint: Some("re-read current state/revision before deciding how to proceed"),
        };
    }
    ErrorClassification {
        kind: ErrorKind::Api,
        exit_code: ExitCode::Api,
        retryable,
        hint: None,
    }
}

fn status_fallback_code(status: u16) -> String {
    match status {
        400 => "invalid_request".to_owned(),
        401 => "unauthorized".to_owned(),
        403 => "forbidden".to_owned(),
        404 => "not_found".to_owned(),
        409 => "conflict".to_owned(),
        413 => "payload_too_large".to_owned(),
        429 => "rate_limited".to_owned(),
        503 => "service_unavailable".to_owned(),
        504 => "command_timeout".to_owned(),
        other => format!("http_{other}"),
    }
}

fn map_transport_error(error: &reqwest::Error) -> CliError {
    if error.is_timeout() {
        return CliError::timeout(
            "request_timeout",
            "HTTP request timed out before completion",
            true,
        )
        .with_hint("increase --timeout-ms or narrow the query; read-only requests can be retried");
    }
    if error.is_connect() {
        let lower = format!("{error:#}").to_ascii_lowercase();
        let is_tls =
            lower.contains("certificate") || lower.contains("rustls") || lower.contains("tls");
        if is_tls {
            return CliError::transport(
                "tls_error",
                "TLS handshake or server certificate verification failed",
                false,
            )
            .with_hint("check HTTPS certificates or supply the issuing CA via --ca-cert");
        }
        return CliError::transport(
            "connect_failed",
            "could not connect to server (DNS or TCP connection failed)",
            true,
        );
    }
    CliError::transport(
        "transport_error",
        "HTTP transport failed while exchanging data with the server",
        true,
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{ApiClient, RawResponse};
    use crate::{
        cli::{GlobalArgs, OutputFormat},
        config::ServerTarget,
        redact::Redactor,
    };

    fn raw(status: u16, body: &str) -> RawResponse {
        RawResponse {
            status,
            content_type: Some("application/json; charset=utf-8".to_owned()),
            retry_after_seconds: None,
            request_id: None,
            body: body.as_bytes().to_vec(),
        }
    }

    #[test]
    fn maps_v1_error_envelopes_to_exit_codes_and_redacts_secrets() {
        let secret = "adm_secret_token_echoed_12345";
        let password = "echoed-password-987654";
        let redactor = Redactor::new().with_secret(secret).with_secret(password);

        let cases = [
            (401, "unauthorized", 5, "auth"),
            (403, "forbidden", 6, "forbidden"),
            (404, "not_found", 7, "notfound"),
            (409, "conflict", 8, "conflict"),
            (429, "rate_limited", 9, "rate"),
            (503, "device_offline", 10, "unavailable"),
            (504, "command_timeout", 11, "timeout"),
            (400, "invalid_request", 12, "api"),
            (500, "internal_error", 12, "api"),
        ];
        for (status, code, exit, kind) in cases {
            let body = format!(
                r#"{{"v":1,"error":{{"code":"{code}","message":"echo {secret} {password}","retryable":false,"details":{{"password":"{password}","accessToken":"{secret}","submitted":true}}}}}}"#
            );
            let err = raw(status, &body)
                .into_data(&redactor)
                .expect_err("non-2xx");
            assert_eq!(err.exit_code().code(), exit, "status {status}");
            assert_eq!(err.kind().as_str(), kind);
            let serialized = err.to_error_json().to_string();
            assert!(!serialized.contains(secret), "token leaked: {serialized}");
            assert!(
                !serialized.contains(password),
                "password leaked: {serialized}"
            );
            assert_eq!(err.http_status(), Some(status));
        }
    }

    #[test]
    fn handles_204_redirect_non_json_and_missing_details_omitempty() {
        assert_eq!(
            raw(204, "").into_data(&Redactor::new()).expect("204 ok"),
            serde_json::Value::Null
        );

        let redirect = raw(302, "")
            .into_data(&Redactor::new())
            .expect_err("redirect");
        assert_eq!(redirect.exit_code().code(), 13);
        assert_eq!(redirect.code(), "redirect_rejected");

        let bad_json = raw(200, "<html>adm_shouldneverleak999</html>")
            .into_data(&Redactor::new())
            .expect_err("bad json");
        assert_eq!(bad_json.exit_code().code(), 15);
        assert!(
            !bad_json
                .to_error_json()
                .to_string()
                .contains("adm_shouldneverleak999")
        );

        let non_json_500 = raw(502, "Bad Gateway secret-html")
            .into_data(&Redactor::new())
            .expect_err("502");
        assert_eq!(non_json_500.exit_code().code(), 12);
        assert!(
            !non_json_500
                .to_error_json()
                .to_string()
                .contains("secret-html")
        );
        assert_eq!(non_json_500.code(), "http_502");

        let device_offline = raw(
            503,
            r#"{"v":1,"error":{"code":"device_offline","message":"offline","retryable":true,"details":{"submitted":false}}}"#,
        )
        .into_api_error(&Redactor::new());
        assert_eq!(device_offline.exit_code().code(), 10);

        let outcome_unknown = raw(
            502,
            r#"{"v":1,"error":{"code":"outcome_unknown","message":"unknown","retryable":false}}"#,
        )
        .into_api_error(&Redactor::new());
        assert_eq!(outcome_unknown.exit_code().code(), 11);

        let retry = RawResponse {
            retry_after_seconds: Some(17),
            ..raw(
                429,
                r#"{"v":1,"error":{"code":"rate_limited","message":"slow down","retryable":true}}"#,
            )
        }
        .into_api_error(&Redactor::new());
        assert_eq!(retry.exit_code().code(), 9);
        assert_eq!(
            retry.details().expect("details")["retryAfterSeconds"],
            json!(17)
        );
    }

    #[test]
    fn client_rejects_invalid_or_missing_ca_cert_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("missing.pem");
        let mut global = GlobalArgs {
            server: Some("https://example.com".to_owned()),
            account: "default".to_owned(),
            timeout_ms: 30_000,
            ca_cert: Some(missing.clone()),
            allow_insecure_http: false,
            output: OutputFormat::Json,
        };
        let target = ServerTarget::from_global(&global, None).expect("target");
        let error = match ApiClient::new(target) {
            Ok(_) => panic!("missing CA file must fail"),
            Err(error) => error,
        };
        assert_eq!(error.exit_code().code(), 14);
        assert_eq!(error.code(), "ca_cert_unreadable");

        let bad = dir.path().join("bad.pem");
        std::fs::write(&bad, b"not a pem certificate").expect("write bad pem");
        global.ca_cert = Some(bad);
        let target = ServerTarget::from_global(&global, None).expect("target");
        let error = match ApiClient::new(target) {
            Ok(_) => panic!("invalid CA PEM must fail"),
            Err(error) => error,
        };
        assert_eq!(error.exit_code().code(), 14);
        assert_eq!(error.code(), "ca_cert_invalid");
    }
}
