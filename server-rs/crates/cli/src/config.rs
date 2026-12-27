//! Runtime environment snapshot and Server target / TLS transport policy validation.

use std::{path::PathBuf, time::Duration};

use url::{Host, Url};

use crate::{cli::GlobalArgs, error::CliError};

#[derive(Clone, Default)]
pub struct EnvSnapshot {
    /// `DSH_CONNECT_URL`
    pub server_url: Option<String>,
    /// `DSH_CONNECT_TOKEN`
    pub token: Option<String>,
    /// `DSH_CONNECT_PASSWORD`
    pub password: Option<String>,
    /// Process `HOME`, used only to bound test-support credential files.
    pub home_dir: Option<PathBuf>,
    /// Only read under `test-support`; never read by default/release builds.
    #[cfg(feature = "test-support")]
    pub test_keyring_file: Option<PathBuf>,
}

impl EnvSnapshot {
    pub fn from_process() -> Self {
        Self {
            server_url: std::env::var("DSH_CONNECT_URL").ok(),
            token: std::env::var("DSH_CONNECT_TOKEN").ok(),
            password: std::env::var("DSH_CONNECT_PASSWORD").ok(),
            home_dir: std::env::var_os("HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
            #[cfg(feature = "test-support")]
            test_keyring_file: std::env::var_os("DSH_CONNECT_TEST_KEYRING_FILE")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
        }
    }
}

impl std::fmt::Debug for EnvSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut debug = formatter.debug_struct("EnvSnapshot");
        debug.field("server_url", &self.server_url);
        debug.field("token", &self.token.as_ref().map(|_| "<redacted>"));
        debug.field("password", &self.password.as_ref().map(|_| "<redacted>"));
        debug.field("home_dir", &self.home_dir);
        #[cfg(feature = "test-support")]
        debug.field("test_keyring_file", &self.test_keyring_file);
        debug.finish()
    }
}

/// Validated HTTPS or loopback/explicitly-allowed HTTP Server base URL.
#[derive(Clone, Debug)]
pub struct ServerTarget {
    pub base_url: Url,
    /// Canonical base URL string without trailing slash, safe for the envelope.
    pub canonical_base_url: String,
    /// Canonical tuple origin (`scheme://host[:port]`) used in keyring usernames.
    pub origin: String,
    pub timeout: Duration,
    pub ca_cert_path: Option<PathBuf>,
}

impl ServerTarget {
    pub fn from_global(
        global: &GlobalArgs,
        env_server_url: Option<&str>,
    ) -> Result<Self, CliError> {
        let raw = global
            .server
            .as_deref()
            .or(env_server_url)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                CliError::usage(
                    "missing_server_url",
                    "server URL is required; pass --server or set DSH_CONNECT_URL (no default production server)",
                )
            })?;

        let mut url = Url::parse(raw).map_err(|_| {
            CliError::usage(
                "invalid_server_url",
                "server URL must be a valid absolute http:// or https:// URL",
            )
        })?;

        if !url.username().is_empty() || url.password().is_some() {
            return Err(CliError::usage(
                "server_url_credentials_forbidden",
                "server URL must not embed username/password; use keyring or DSH_CONNECT_TOKEN",
            ));
        }
        if url.query().is_some() || url.fragment().is_some() {
            return Err(CliError::usage(
                "server_url_query_forbidden",
                "server URL must not include a query string or fragment",
            ));
        }
        match url.scheme() {
            "https" => {}
            "http" => {
                let host = url.host().ok_or_else(|| {
                    CliError::usage("invalid_server_url", "server URL must include a host")
                })?;
                if !is_loopback_host(host) && !global.allow_insecure_http {
                    return Err(CliError::usage(
                        "insecure_http_forbidden",
                        "plain HTTP is only allowed for loopback hosts; use HTTPS or pass --allow-insecure-http",
                    )
                    .with_hint("prefer https:// for non-loopback servers; loopback examples: http://127.0.0.1:8787"));
                }
            }
            _ => {
                return Err(CliError::usage(
                    "unsupported_server_scheme",
                    "server URL scheme must be https or http",
                ));
            }
        }
        if url.host().is_none() {
            return Err(CliError::usage(
                "invalid_server_url",
                "server URL must include a host",
            ));
        }

        validate_account(&global.account)?;
        let normalized_path = url.path().trim_end_matches('/').to_owned();
        url.set_path(&normalized_path);
        let origin = url.origin().ascii_serialization();
        let canonical_base_url = url.as_str().trim_end_matches('/').to_owned();

        Ok(Self {
            base_url: url,
            canonical_base_url,
            origin,
            timeout: Duration::from_millis(global.timeout_ms),
            ca_cert_path: global.ca_cert.clone(),
        })
    }

    /// Builds a versioned endpoint URL by appending percent-encoded path segments
    /// and form-encoded query pairs onto the validated base URL.
    pub fn endpoint_url(
        &self,
        path_segments: &[&str],
        query: &[(String, String)],
    ) -> Result<Url, CliError> {
        let mut url = self.base_url.clone();
        {
            let mut segments = url.path_segments_mut().map_err(|_| {
                CliError::local(
                    "url_build_failed",
                    "server base URL cannot be a base URL",
                    false,
                )
            })?;
            segments.pop_if_empty();
            for segment in path_segments {
                segments.push(segment);
            }
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        Ok(url)
    }
}

pub fn is_loopback_host(host: Host<&str>) -> bool {
    match host {
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback() || ip.to_ipv4().is_some_and(|v4| v4.is_loopback()),
        Host::Domain(domain) => {
            domain.eq_ignore_ascii_case("localhost") || domain.eq_ignore_ascii_case("localhost.")
        }
    }
}

pub fn validate_account(account: &str) -> Result<(), CliError> {
    if account.is_empty()
        || account.len() > 128
        || account.trim() != account
        || account.chars().any(char::is_control)
        || account.contains('|')
    {
        return Err(CliError::usage(
            "invalid_account",
            "account name must be 1..=128 bytes, without leading/trailing whitespace, control characters or '|'",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{EnvSnapshot, ServerTarget, is_loopback_host, validate_account};
    use crate::cli::{GlobalArgs, OutputFormat};

    fn global_with_server(server: Option<&str>) -> GlobalArgs {
        GlobalArgs {
            server: server.map(str::to_owned),
            account: "default".to_owned(),
            timeout_ms: 30_000,
            ca_cert: None,
            allow_insecure_http: false,
            output: OutputFormat::Json,
        }
    }

    #[test]
    fn flag_server_wins_over_env_and_no_default_server_exists() {
        let global = global_with_server(Some("http://127.0.0.1:9001"));
        let target =
            ServerTarget::from_global(&global, Some("http://127.0.0.1:9002")).expect("target");
        assert_eq!(target.canonical_base_url, "http://127.0.0.1:9001");
        assert_eq!(target.origin, "http://127.0.0.1:9001");

        let env_only = global_with_server(None);
        let target = ServerTarget::from_global(&env_only, Some("https://example.com:443/base/"))
            .expect("env target");
        assert_eq!(target.canonical_base_url, "https://example.com/base");
        assert_eq!(target.origin, "https://example.com");

        let missing = global_with_server(None);
        let error = ServerTarget::from_global(&missing, None).expect_err("missing server");
        assert_eq!(error.exit_code().code(), 2);
        assert_eq!(error.code(), "missing_server_url");
        assert_eq!(error.http_status(), None);
    }

    #[test]
    fn url_safety_rejects_credentials_queries_and_non_loopback_http() {
        let cred_url = "https://operator:supersecret@example.com";
        let error = ServerTarget::from_global(&global_with_server(Some(cred_url)), None)
            .expect_err("embedded credentials must fail");
        assert_eq!(error.exit_code().code(), 2);
        assert!(!format!("{error:?}").contains("supersecret"));
        assert_eq!(error.http_status(), None);

        let http_error = ServerTarget::from_global(
            &global_with_server(Some("http://server.example.com:8787")),
            None,
        )
        .expect_err("non-loopback http must fail closed");
        assert_eq!(http_error.code(), "insecure_http_forbidden");

        let mut allowed = global_with_server(Some("http://server.example.com:8787/"));
        allowed.allow_insecure_http = true;
        let target = ServerTarget::from_global(&allowed, None).expect("explicit http allowed");
        assert_eq!(target.canonical_base_url, "http://server.example.com:8787");

        for bad in [
            "ftp://example.com",
            "http://127.0.0.1:8787?accessToken=secret",
            "http://127.0.0.1:8787#frag",
            "not-a-url",
            "",
            "   ",
        ] {
            assert!(
                ServerTarget::from_global(&global_with_server(Some(bad)), None).is_err(),
                "must reject {bad:?}"
            );
        }
    }

    #[test]
    fn loopback_detection_handles_ipv4_ipv6_mapped_and_numeric_forms() {
        for url in [
            "http://127.0.0.1:8787",
            "http://127.8.9.10:8787",
            "http://[::1]:8787",
            "http://[::ffff:127.0.0.1]:8787",
            "http://localhost:8787",
            "http://2130706433:8787",
        ] {
            let target = ServerTarget::from_global(&global_with_server(Some(url)), None)
                .unwrap_or_else(|err| panic!("expected {url} loopback to be allowed: {err:?}"));
            assert_eq!(target.base_url.scheme(), "http");
        }
        assert!(!is_loopback_host(url::Host::Domain("example.com")));
        assert!(!is_loopback_host(url::Host::Domain("0.0.0.0")));
    }

    #[test]
    fn endpoint_url_encodes_path_segments_and_query_pairs() {
        let target =
            ServerTarget::from_global(&global_with_server(Some("http://127.0.0.1:8787")), None)
                .expect("target");
        let url = target
            .endpoint_url(
                &["v1", "admin", "users", "用户/a?b#c", "access-preview"],
                &[("tz".to_owned(), "Asia/Shanghai +1".to_owned())],
            )
            .expect("endpoint url");
        assert_eq!(
            url.path(),
            "/v1/admin/users/%E7%94%A8%E6%88%B7%2Fa%3Fb%23c/access-preview"
        );
        assert_eq!(url.query(), Some("tz=Asia%2FShanghai+%2B1"));
        let pairs: Vec<_> = url.query_pairs().into_owned().collect();
        assert_eq!(
            pairs,
            vec![("tz".to_owned(), "Asia/Shanghai +1".to_owned())]
        );

        let prefixed = ServerTarget::from_global(
            &global_with_server(Some("https://example.com/prefix/")),
            None,
        )
        .expect("prefixed target");
        let prefixed_url = prefixed
            .endpoint_url(&["v1", "admin", "auth", "me"], &[])
            .expect("prefixed url");
        assert_eq!(
            prefixed_url.as_str(),
            "https://example.com/prefix/v1/admin/auth/me"
        );
    }

    #[test]
    fn account_validation_and_env_debug_redaction() {
        for bad in ["", " leading", "trailing ", "a|b", "bad\nname"] {
            assert!(validate_account(bad).is_err(), "accepted {bad:?}");
        }
        assert!(validate_account("default").is_ok());
        assert!(validate_account("team-ops_2").is_ok());

        let env = EnvSnapshot {
            token: Some("adm_supersecret".to_owned()),
            password: Some("password-123".to_owned()),
            ..EnvSnapshot::default()
        };
        let debug = format!("{env:?}");
        assert!(!debug.contains("adm_supersecret"));
        assert!(!debug.contains("password-123"));
    }
}
