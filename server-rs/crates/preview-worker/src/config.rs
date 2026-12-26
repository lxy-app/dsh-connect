use std::time::Duration;

use secrecy::SecretString;
use thiserror::Error;

const TOKEN: &str = "DSH_CONNECT_PREVIEW_WORKER_TOKEN";
const MAX_BYTES: &str = "DSH_CONNECT_MAX_PREVIEW_BYTES";
const TIMEOUT: &str = "DSH_CONNECT_PREVIEW_TIMEOUT";
const CONCURRENCY: &str = "DSH_CONNECT_PREVIEW_CONCURRENCY";
const SOFFICE: &str = "DSH_CONNECT_PREVIEW_SOFFICE";
const LISTEN_ADDR: &str = "DSH_CONNECT_PREVIEW_LISTEN_ADDR";

const DEFAULT_MAX_BYTES: usize = 50 << 20;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(90);
const DEFAULT_CONCURRENCY: usize = 2;
const MAX_CONCURRENCY: usize = 64;
const ENVIRONMENT_VARIABLES: [&str; 6] =
    [TOKEN, MAX_BYTES, TIMEOUT, CONCURRENCY, SOFFICE, LISTEN_ADDR];

#[derive(Clone)]
pub struct WorkerConfig {
    pub(crate) token: SecretString,
    pub(crate) max_bytes: usize,
    pub(crate) timeout: Duration,
    pub(crate) concurrency: usize,
    pub(crate) soffice: Option<String>,
    listen_addr: String,
}

impl std::fmt::Debug for WorkerConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkerConfig")
            .field("max_bytes", &self.max_bytes)
            .field("timeout", &self.timeout)
            .field("concurrency", &self.concurrency)
            .field("soffice_configured", &self.soffice.is_some())
            .field("listen_addr", &self.listen_addr)
            .finish_non_exhaustive()
    }
}

impl WorkerConfig {
    /// Loads the same environment variables as the Go Worker. Empty optional
    /// values use the Go defaults; malformed or non-positive limits fail closed.
    pub fn from_env() -> Result<Self, ConfigError> {
        for name in ENVIRONMENT_VARIABLES {
            if let Err(std::env::VarError::NotUnicode(_)) = std::env::var(name) {
                return Err(ConfigError::NonUnicodeEnvironment(name));
            }
        }
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    pub(crate) fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let token = lookup(TOKEN).unwrap_or_default();
        if token.is_empty() {
            return Err(ConfigError::MissingToken);
        }
        let max_bytes = match lookup(MAX_BYTES).filter(|value| !value.is_empty()) {
            Some(value) => value
                .parse::<i64>()
                .ok()
                .filter(|value| *value > 0)
                .and_then(|value| usize::try_from(value).ok())
                .ok_or(ConfigError::InvalidMaxBytes)?,
            None => DEFAULT_MAX_BYTES,
        };
        let timeout = match lookup(TIMEOUT).filter(|value| !value.is_empty()) {
            Some(value) => parse_go_duration(&value)
                .filter(|duration| !duration.is_zero())
                .ok_or(ConfigError::InvalidTimeout)?,
            None => DEFAULT_TIMEOUT,
        };
        let concurrency = match lookup(CONCURRENCY).filter(|value| !value.is_empty()) {
            Some(value) => value
                .parse::<usize>()
                .ok()
                .filter(|value| (1..=MAX_CONCURRENCY).contains(value))
                .ok_or(ConfigError::InvalidConcurrency)?,
            None => DEFAULT_CONCURRENCY,
        };
        let listen_addr = lookup(LISTEN_ADDR)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "127.0.0.1:8788".to_owned());
        Ok(Self {
            token: SecretString::from(token),
            max_bytes,
            timeout,
            concurrency,
            soffice: lookup(SOFFICE).filter(|value| !value.is_empty()),
            listen_addr,
        })
    }

    pub fn listen_addr(&self) -> &str {
        &self.listen_addr
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("DSH_CONNECT_PREVIEW_WORKER_TOKEN must be set")]
    MissingToken,
    #[error("DSH_CONNECT_MAX_PREVIEW_BYTES must be a positive integer")]
    InvalidMaxBytes,
    #[error("DSH_CONNECT_PREVIEW_TIMEOUT must be a positive Go duration")]
    InvalidTimeout,
    #[error("DSH_CONNECT_PREVIEW_CONCURRENCY must be an integer between 1 and 64")]
    InvalidConcurrency,
    #[error("{0} must contain valid UTF-8")]
    NonUnicodeEnvironment(&'static str),
}

/// Parses Go `time.ParseDuration` syntax with the same nanosecond units and
/// int64-nanosecond range. The configuration layer additionally rejects zero.
fn parse_go_duration(raw: &str) -> Option<Duration> {
    let raw = raw.strip_prefix('+').unwrap_or(raw);
    if raw.starts_with('-') {
        return None;
    }
    if raw == "0" {
        return Some(Duration::ZERO);
    }
    let mut rest = raw;
    let mut total_nanos = 0_u128;
    while !rest.is_empty() {
        let integer_digits = rest
            .as_bytes()
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        let whole_text = &rest[..integer_digits];
        let whole = if whole_text.is_empty() {
            0_u128
        } else {
            whole_text.parse::<u128>().ok()?
        };
        rest = &rest[integer_digits..];
        let mut fraction_text = "";
        if let Some(after_dot) = rest.strip_prefix('.') {
            let fraction_digits = after_dot
                .as_bytes()
                .iter()
                .take_while(|byte| byte.is_ascii_digit())
                .count();
            fraction_text = &after_dot[..fraction_digits];
            rest = &after_dot[fraction_digits..];
        }
        if whole_text.is_empty() && fraction_text.is_empty() {
            return None;
        }
        let (remainder, unit_nanos) = [
            ("ms", 1_000_000_u128),
            ("us", 1_000),
            ("µs", 1_000),
            ("μs", 1_000),
            ("ns", 1),
            ("s", 1_000_000_000),
            ("m", 60 * 1_000_000_000),
            ("h", 60 * 60 * 1_000_000_000),
        ]
        .into_iter()
        .find_map(|(unit, nanos)| rest.strip_prefix(unit).map(|remainder| (remainder, nanos)))?;
        rest = remainder;
        let part = whole.checked_mul(unit_nanos)?;
        let fraction_nanos = if fraction_text.is_empty() {
            0
        } else {
            fraction_nanos(fraction_text, unit_nanos)
        };
        total_nanos = total_nanos.checked_add(part.checked_add(fraction_nanos)?)?;
        if total_nanos > i64::MAX as u128 {
            return None;
        }
    }
    Some(Duration::from_nanos(total_nanos as u64))
}

/// Mirrors Go's bounded float64 fraction accumulation. In particular, very
/// long fractions stop accumulating instead of becoming `inf / inf = NaN`.
fn fraction_nanos(digits: &str, unit_nanos: u128) -> u128 {
    let mut value = 0_f64;
    let mut scale = 1_f64;
    let mut overflow = false;
    for digit in digits.bytes() {
        if overflow {
            continue;
        }
        if value > (i64::MAX as f64 / 10.0) {
            overflow = true;
            continue;
        }
        value = value * 10.0 + f64::from(digit - b'0');
        scale *= 10.0;
    }
    (value * (unit_nanos as f64 / scale)) as u128
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use secrecy::ExposeSecret;

    use super::*;

    fn config(values: &[(&str, &str)]) -> Result<WorkerConfig, ConfigError> {
        let values = values
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect::<HashMap<_, _>>();
        WorkerConfig::from_lookup(|name| values.get(name).cloned())
    }

    #[test]
    fn token_is_required_and_defaults_match_go() {
        assert!(matches!(config(&[]), Err(ConfigError::MissingToken)));
        let parsed = config(&[(TOKEN, "shared-secret")]).expect("valid default config");
        assert_eq!(parsed.token.expose_secret(), "shared-secret");
        assert_eq!(parsed.max_bytes, 50 << 20);
        assert_eq!(parsed.timeout, Duration::from_secs(90));
        assert_eq!(parsed.concurrency, 2);
        assert_eq!(parsed.listen_addr(), "127.0.0.1:8788");
        assert!(!format!("{parsed:?}").contains("shared-secret"));
    }

    #[test]
    fn invalid_limits_fail_closed() {
        for value in ["0", "-1", "not-a-number", "9223372036854775808"] {
            assert!(matches!(
                config(&[(TOKEN, "secret"), (MAX_BYTES, value)]),
                Err(ConfigError::InvalidMaxBytes)
            ));
        }
        for value in ["0", "0s", "-1s", "90", "1d", "invalid"] {
            assert!(matches!(
                config(&[(TOKEN, "secret"), (TIMEOUT, value)]),
                Err(ConfigError::InvalidTimeout)
            ));
        }
        for value in ["0", "-1", "65", "invalid"] {
            assert!(matches!(
                config(&[(TOKEN, "secret"), (CONCURRENCY, value)]),
                Err(ConfigError::InvalidConcurrency)
            ));
        }
    }

    #[test]
    fn go_duration_syntax_and_custom_values_are_supported() {
        for (raw, expected) in [
            ("500ms", Duration::from_millis(500)),
            ("1m30s", Duration::from_secs(90)),
            (".5s", Duration::from_millis(500)),
            ("1.s", Duration::from_secs(1)),
            ("+1s", Duration::from_secs(1)),
            ("1.5s", Duration::from_millis(1500)),
            ("2h45m", Duration::from_secs(9900)),
            ("10us", Duration::from_micros(10)),
            ("10µs", Duration::from_micros(10)),
            ("10μs", Duration::from_micros(10)),
            ("10ns", Duration::from_nanos(10)),
        ] {
            assert_eq!(parse_go_duration(raw), Some(expected), "duration {raw}");
        }
        let long_fraction = parse_go_duration(&format!("0.{}s", "9".repeat(1000)))
            .expect("long fractions must not become NaN");
        assert!((Duration::from_millis(999)..=Duration::from_secs(1)).contains(&long_fraction));
        let parsed = config(&[
            (TOKEN, "secret"),
            (MAX_BYTES, "1024"),
            (TIMEOUT, "1m30s"),
            (CONCURRENCY, "4"),
            (SOFFICE, "/opt/LibreOffice/soffice"),
            (LISTEN_ADDR, ":8790"),
        ])
        .expect("valid custom config");
        assert_eq!(parsed.max_bytes, 1024);
        assert_eq!(parsed.timeout, Duration::from_secs(90));
        assert_eq!(parsed.concurrency, 4);
        assert_eq!(parsed.soffice.as_deref(), Some("/opt/LibreOffice/soffice"));
        assert_eq!(parsed.listen_addr(), ":8790");
        assert_eq!(
            config(&[(TOKEN, "secret"), (LISTEN_ADDR, "localhost:8788")])
                .expect("hostname listen address")
                .listen_addr(),
            "localhost:8788"
        );
    }
}
