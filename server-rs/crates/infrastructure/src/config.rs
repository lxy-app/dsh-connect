use std::{fmt, net::SocketAddr, path::Path, str::FromStr};

use config::{Config, File, FileFormat};
use dsh_connect_app::MobileAuthConfig;
use dsh_connect_domain::{IpCidr, SourceIpResolver};
use secrecy::SecretString;
use serde::Deserialize;
use thiserror::Error;

use crate::{postgres::PgPoolConfig, telemetry::LogFormat};

pub struct AppConfig {
    listen_addr: SocketAddr,
    log_format: LogFormat,
    bootstrap_token: SecretString,
    database_url: SecretString,
    api_enabled: bool,
    run_migrations: bool,
    server_url: String,
    admin_origin: String,
    attachment_dir: std::path::PathBuf,
    attachments_mode: String,
    owner_email: Option<String>,
    owner_password: Option<SecretString>,
    owner_name: Option<String>,
    preview_worker_url: Option<String>,
    preview_worker_token: Option<SecretString>,
    preview_timeout_ms: u64,
    max_preview_bytes: usize,
    max_attachment_bytes: usize,
    attachment_ttl: std::time::Duration,
    mobile_auth: MobileAuthConfig,
    pg_max_connections: u32,
    pg_acquire_timeout_ms: u64,
    invitation_email_mode: String,
    invitation_code_ttl: time::Duration,
    invitation_activation_ttl: time::Duration,
    invitation_smtp_address: String,
    invitation_smtp_username: String,
    invitation_smtp_password: SecretString,
    invitation_smtp_from: String,
    invitation_smtp_tls: String,
    invitation_smtp_timeout_ms: u64,
    source_ip_resolver: SourceIpResolver,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAppConfig {
    bootstrap_token: String,
    database_url: String,
    #[serde(default = "default_listen_addr")]
    listen_addr: String,
    #[serde(default = "default_log_format")]
    log_format: String,
    #[serde(default, deserialize_with = "strict_bool")]
    api_enabled: bool,
    #[serde(default, deserialize_with = "strict_bool")]
    run_migrations: bool,
    server_url: Option<String>,
    #[serde(default)]
    admin_origin: String,
    attachment_dir: Option<String>,
    #[serde(default = "default_attachments_mode")]
    attachments_mode: String,
    owner_email: Option<String>,
    owner_password: Option<String>,
    owner_name: Option<String>,
    preview_worker_url: Option<String>,
    preview_worker_token: Option<String>,
    #[serde(
        default = "default_preview_timeout_ms",
        deserialize_with = "strict_u64"
    )]
    preview_timeout_ms: u64,
    #[serde(default = "default_max_preview_bytes", deserialize_with = "strict_u64")]
    max_preview_bytes: u64,
    #[serde(
        default = "default_max_attachment_bytes",
        deserialize_with = "strict_u64"
    )]
    max_attachment_bytes: u64,
    #[serde(
        default = "default_attachment_ttl_seconds",
        deserialize_with = "strict_u64"
    )]
    attachment_ttl_seconds: u64,
    #[serde(
        default = "default_mobile_access_ttl_seconds",
        deserialize_with = "strict_u64"
    )]
    mobile_access_ttl_seconds: u64,
    #[serde(
        default = "default_mobile_refresh_ttl_seconds",
        deserialize_with = "strict_u64"
    )]
    mobile_refresh_ttl_seconds: u64,
    #[serde(
        default = "default_mobile_refresh_reuse_grace_seconds",
        deserialize_with = "strict_u64"
    )]
    mobile_refresh_reuse_grace_seconds: u64,
    #[serde(
        default = "default_pg_max_connections",
        deserialize_with = "strict_u64"
    )]
    pg_max_connections: u64,
    #[serde(
        default = "default_pg_acquire_timeout_ms",
        deserialize_with = "strict_u64"
    )]
    pg_acquire_timeout_ms: u64,
    #[serde(default = "default_invitation_email_mode")]
    invitation_email_mode: String,
    #[serde(
        default = "default_invitation_ttl_seconds",
        deserialize_with = "strict_u64"
    )]
    invitation_code_ttl_seconds: u64,
    #[serde(
        default = "default_invitation_ttl_seconds",
        deserialize_with = "strict_u64"
    )]
    invitation_activation_ttl_seconds: u64,
    #[serde(default)]
    invitation_smtp_address: String,
    #[serde(default)]
    invitation_smtp_username: String,
    #[serde(default)]
    invitation_smtp_password: String,
    #[serde(default)]
    invitation_smtp_from: String,
    #[serde(default = "default_invitation_smtp_tls")]
    invitation_smtp_tls: String,
    #[serde(
        default = "default_invitation_smtp_timeout_ms",
        deserialize_with = "strict_u64"
    )]
    invitation_smtp_timeout_ms: u64,
    #[serde(default)]
    trusted_proxy_cidrs: Vec<String>,
}

impl AppConfig {
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let path = path.as_ref();
        let settings = Config::builder()
            .add_source(File::from(path).format(FileFormat::Toml).required(true))
            .build()
            .map_err(|source| ConfigError::Load {
                path: path.to_path_buf(),
                source,
            })?;
        Self::deserialize(settings, path)
    }

    fn deserialize(settings: Config, path: &Path) -> Result<Self, ConfigError> {
        let raw = settings
            .try_deserialize::<RawAppConfig>()
            .map_err(|source| ConfigError::Invalid {
                path: path.to_path_buf(),
                source,
            })?;
        Self::from_raw(raw)
    }

    fn from_raw(raw: RawAppConfig) -> Result<Self, ConfigError> {
        let bootstrap_token = required(raw.bootstrap_token, "bootstrap_token")?;
        if !is_bearer_safe_token(&bootstrap_token) {
            return Err(ConfigError::InvalidBootstrapToken);
        }
        let database_url = required(raw.database_url, "database_url")?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return Err(ConfigError::UnsupportedDatabase);
        }
        let listen_addr = SocketAddr::from_str(&raw.listen_addr)
            .map_err(|source| ConfigError::InvalidListenAddress { source })?;
        let log_format = match raw.log_format.as_str() {
            "text" => LogFormat::Text,
            "json" => LogFormat::Json,
            _ => return Err(ConfigError::InvalidLogFormat),
        };
        let server_url = raw
            .server_url
            .filter(|url| !url.is_empty())
            .unwrap_or_else(|| format!("http://{listen_addr}"));
        let parsed_server_url =
            url::Url::parse(&server_url).map_err(|_| ConfigError::InvalidServerUrl)?;
        if !matches!(parsed_server_url.scheme(), "http" | "https")
            || parsed_server_url.host_str().is_none_or(str::is_empty)
            || !parsed_server_url.username().is_empty()
            || parsed_server_url.password().is_some()
            || parsed_server_url.query().is_some()
            || parsed_server_url.fragment().is_some()
        {
            return Err(ConfigError::InvalidServerUrl);
        }
        let attachment_dir = raw
            .attachment_dir
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "dsh-connect-attachments".to_owned());
        let owner_email = raw.owner_email.filter(|value| !value.is_empty());
        let owner_password = raw.owner_password.filter(|value| !value.is_empty());
        if owner_email.is_some() != owner_password.is_some() {
            return Err(ConfigError::OwnerConfigIncomplete);
        }
        let owner_name = raw
            .owner_name
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "Owner".to_owned());
        if !matches!(raw.attachments_mode.as_str(), "off" | "read" | "readwrite") {
            return Err(ConfigError::InvalidAttachmentsMode);
        }
        if raw.run_migrations && !raw.api_enabled {
            return Err(ConfigError::MigrationRequiresApi);
        }
        if raw
            .preview_worker_token
            .as_deref()
            .is_some_and(|token| !is_bearer_safe_token(token))
        {
            return Err(ConfigError::InvalidPreviewWorker);
        }
        if let Some(worker_url) = &raw.preview_worker_url {
            let parsed =
                url::Url::parse(worker_url).map_err(|_| ConfigError::InvalidPreviewWorker)?;
            if parsed.scheme() != "http"
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err(ConfigError::InvalidPreviewWorker);
            }
            if raw
                .preview_worker_token
                .as_deref()
                .is_none_or(|token| !is_bearer_safe_token(token))
            {
                return Err(ConfigError::InvalidPreviewWorker);
            }
        }
        let max_preview_bytes = usize::try_from(raw.max_preview_bytes)
            .map_err(|_| ConfigError::InvalidPreviewWorker)?;
        if raw.preview_timeout_ms == 0 || max_preview_bytes == 0 {
            return Err(ConfigError::InvalidPreviewWorker);
        }

        if raw.max_attachment_bytes == 0 || i64::try_from(raw.max_attachment_bytes).is_err() {
            return Err(ConfigError::InvalidAttachmentLimits);
        }
        let max_attachment_bytes = usize::try_from(raw.max_attachment_bytes)
            .map_err(|_| ConfigError::InvalidAttachmentLimits)?;
        let attachment_ttl = positive_duration(raw.attachment_ttl_seconds)
            .map_err(|()| ConfigError::InvalidAttachmentLimits)?;

        let access_ttl = positive_duration(raw.mobile_access_ttl_seconds)
            .map_err(|()| ConfigError::InvalidMobileAuthTtl)?;
        let refresh_ttl = positive_duration(raw.mobile_refresh_ttl_seconds)
            .map_err(|()| ConfigError::InvalidMobileAuthTtl)?;
        let refresh_reuse_grace = non_negative_duration(raw.mobile_refresh_reuse_grace_seconds)
            .map_err(|()| ConfigError::InvalidMobileAuthTtl)?;
        let mobile_auth = MobileAuthConfig {
            access_ttl,
            refresh_ttl,
            refresh_reuse_grace,
        };

        let pg_max_connections =
            u32::try_from(raw.pg_max_connections).map_err(|_| ConfigError::InvalidPgPool)?;
        let pool_config = PgPoolConfig::new(
            pg_max_connections,
            std::time::Duration::from_millis(raw.pg_acquire_timeout_ms),
        )
        .map_err(|_| ConfigError::InvalidPgPool)?;

        if !matches!(raw.invitation_email_mode.as_str(), "disabled" | "smtp") {
            return Err(ConfigError::InvalidInvitationEmail);
        }
        if raw.invitation_code_ttl_seconds == 0 || raw.invitation_activation_ttl_seconds == 0 {
            return Err(ConfigError::InvalidInvitationEmail);
        }
        let invitation_code_ttl = time::Duration::try_from(std::time::Duration::from_secs(
            raw.invitation_code_ttl_seconds,
        ))
        .map_err(|_| ConfigError::InvalidInvitationEmail)?;
        let invitation_activation_ttl = time::Duration::try_from(std::time::Duration::from_secs(
            raw.invitation_activation_ttl_seconds,
        ))
        .map_err(|_| ConfigError::InvalidInvitationEmail)?;
        if invitation_code_ttl <= time::Duration::ZERO
            || invitation_activation_ttl <= time::Duration::ZERO
        {
            return Err(ConfigError::InvalidInvitationEmail);
        }
        if !matches!(
            raw.invitation_smtp_tls.as_str(),
            "starttls" | "implicit" | "off"
        ) {
            return Err(ConfigError::InvalidInvitationEmail);
        }
        if raw.invitation_smtp_timeout_ms == 0 {
            return Err(ConfigError::InvalidInvitationEmail);
        }
        let invitation_smtp_timeout =
            std::time::Duration::from_millis(raw.invitation_smtp_timeout_ms);
        let smtp_config = crate::invitation_email::SmtpEmailConfig {
            address: raw.invitation_smtp_address.clone(),
            username: raw.invitation_smtp_username.clone(),
            password: SecretString::from(raw.invitation_smtp_password.clone()),
            from: raw.invitation_smtp_from.clone(),
            tls_mode: raw.invitation_smtp_tls.clone(),
            timeout: invitation_smtp_timeout,
        };
        if raw.invitation_email_mode == "smtp" {
            crate::invitation_email::validate_smtp_config(&smtp_config)
                .map_err(|_| ConfigError::InvalidInvitationEmail)?;
        } else if raw.invitation_smtp_username.is_empty() != raw.invitation_smtp_password.is_empty()
        {
            return Err(ConfigError::InvalidInvitationEmail);
        }

        let mut proxy_cidrs = Vec::with_capacity(raw.trusted_proxy_cidrs.len());
        for cidr in &raw.trusted_proxy_cidrs {
            proxy_cidrs.push(IpCidr::from_str(cidr).map_err(|_| ConfigError::InvalidTrustedProxy)?);
        }
        let source_ip_resolver = SourceIpResolver::new(proxy_cidrs);

        Ok(Self {
            listen_addr,
            log_format,
            bootstrap_token: SecretString::from(bootstrap_token),
            database_url: SecretString::from(database_url),
            api_enabled: raw.api_enabled,
            run_migrations: raw.run_migrations,
            server_url: server_url.trim_end_matches('/').to_owned(),
            admin_origin: raw.admin_origin,
            attachment_dir: attachment_dir.into(),
            attachments_mode: raw.attachments_mode,
            owner_email,
            owner_password: owner_password.map(SecretString::from),
            owner_name: Some(owner_name),
            preview_worker_url: raw.preview_worker_url,
            preview_worker_token: raw.preview_worker_token.map(SecretString::from),
            preview_timeout_ms: raw.preview_timeout_ms,
            max_preview_bytes,
            max_attachment_bytes,
            attachment_ttl,
            mobile_auth,
            pg_max_connections: pool_config.max_connections,
            pg_acquire_timeout_ms: raw.pg_acquire_timeout_ms,
            invitation_email_mode: raw.invitation_email_mode,
            invitation_code_ttl,
            invitation_activation_ttl,
            invitation_smtp_address: raw.invitation_smtp_address,
            invitation_smtp_username: raw.invitation_smtp_username,
            invitation_smtp_password: SecretString::from(raw.invitation_smtp_password),
            invitation_smtp_from: raw.invitation_smtp_from,
            invitation_smtp_tls: raw.invitation_smtp_tls,
            invitation_smtp_timeout_ms: raw.invitation_smtp_timeout_ms,
            source_ip_resolver,
        })
    }

    pub const fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
    }

    pub const fn log_format(&self) -> LogFormat {
        self.log_format
    }

    pub const fn bootstrap_token(&self) -> &SecretString {
        &self.bootstrap_token
    }

    pub const fn database_url(&self) -> &SecretString {
        &self.database_url
    }

    pub const fn api_enabled(&self) -> bool {
        self.api_enabled
    }

    pub fn server_url(&self) -> &str {
        &self.server_url
    }

    /// Raw TOML `admin_origin`; empty means the loopback development defaults.
    pub fn admin_origin(&self) -> &str {
        &self.admin_origin
    }

    pub fn attachment_dir(&self) -> &std::path::Path {
        &self.attachment_dir
    }

    pub fn attachments_mode(&self) -> &str {
        &self.attachments_mode
    }

    pub fn owner_email(&self) -> Option<&str> {
        self.owner_email.as_deref()
    }

    pub fn owner_password(&self) -> Option<&SecretString> {
        self.owner_password.as_ref()
    }

    pub fn owner_name(&self) -> &str {
        self.owner_name.as_deref().unwrap_or("Owner")
    }

    pub const fn run_migrations(&self) -> bool {
        self.run_migrations
    }

    pub fn preview_worker_url(&self) -> Option<&str> {
        self.preview_worker_url.as_deref()
    }

    pub fn preview_worker_token(&self) -> Option<&SecretString> {
        self.preview_worker_token.as_ref()
    }

    pub const fn preview_timeout_ms(&self) -> u64 {
        self.preview_timeout_ms
    }

    pub const fn max_preview_bytes(&self) -> usize {
        self.max_preview_bytes
    }

    pub const fn max_attachment_bytes(&self) -> usize {
        self.max_attachment_bytes
    }

    pub const fn attachment_ttl_seconds(&self) -> u64 {
        self.attachment_ttl.as_secs()
    }

    pub const fn attachment_ttl(&self) -> std::time::Duration {
        self.attachment_ttl
    }

    pub const fn mobile_auth_config(&self) -> MobileAuthConfig {
        self.mobile_auth
    }

    pub const fn pg_max_connections(&self) -> u32 {
        self.pg_max_connections
    }

    pub const fn pg_acquire_timeout_ms(&self) -> u64 {
        self.pg_acquire_timeout_ms
    }

    pub fn invitation_email_mode(&self) -> &str {
        &self.invitation_email_mode
    }

    pub const fn invitation_code_ttl(&self) -> time::Duration {
        self.invitation_code_ttl
    }

    pub const fn invitation_activation_ttl(&self) -> time::Duration {
        self.invitation_activation_ttl
    }

    pub fn source_ip_resolver(&self) -> SourceIpResolver {
        self.source_ip_resolver.clone()
    }

    pub fn trusted_proxy_cidrs(&self) -> &[IpCidr] {
        self.source_ip_resolver.cidrs()
    }

    pub fn invitation_smtp_config(&self) -> crate::invitation_email::SmtpEmailConfig {
        crate::invitation_email::SmtpEmailConfig {
            address: self.invitation_smtp_address.clone(),
            username: self.invitation_smtp_username.clone(),
            password: self.invitation_smtp_password.clone(),
            from: self.invitation_smtp_from.clone(),
            tls_mode: self.invitation_smtp_tls.clone(),
            timeout: std::time::Duration::from_millis(self.invitation_smtp_timeout_ms),
        }
    }

    #[cfg(test)]
    fn from_toml_str(input: &str) -> Result<Self, ConfigError> {
        let path = Path::new("<inline>");
        let settings = Config::builder()
            .add_source(File::from_str(input, FileFormat::Toml))
            .build()
            .map_err(|source| ConfigError::Load {
                path: path.to_path_buf(),
                source,
            })?;
        Self::deserialize(settings, path)
    }
}

impl fmt::Debug for AppConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppConfig")
            .field("listen_addr", &self.listen_addr)
            .field("log_format", &self.log_format)
            .field("database", &"postgresql")
            .field("api_enabled", &self.api_enabled)
            .field("run_migrations", &self.run_migrations)
            .finish_non_exhaustive()
    }
}

fn default_listen_addr() -> String {
    "127.0.0.1:8787".to_owned()
}

fn default_log_format() -> String {
    "text".to_owned()
}

fn default_attachments_mode() -> String {
    "read".to_owned()
}

fn default_preview_timeout_ms() -> u64 {
    90_000
}

fn default_max_preview_bytes() -> u64 {
    50 * 1024 * 1024
}

fn default_max_attachment_bytes() -> u64 {
    20 * 1024 * 1024
}

fn default_attachment_ttl_seconds() -> u64 {
    7 * 24 * 60 * 60
}

fn default_mobile_access_ttl_seconds() -> u64 {
    MobileAuthConfig::default().access_ttl.as_secs()
}

fn default_mobile_refresh_ttl_seconds() -> u64 {
    MobileAuthConfig::default().refresh_ttl.as_secs()
}

fn default_mobile_refresh_reuse_grace_seconds() -> u64 {
    MobileAuthConfig::default().refresh_reuse_grace.as_secs()
}

fn default_pg_max_connections() -> u64 {
    25
}

fn default_pg_acquire_timeout_ms() -> u64 {
    30_000
}

fn default_invitation_email_mode() -> String {
    "disabled".to_owned()
}

fn default_invitation_ttl_seconds() -> u64 {
    15 * 60
}

fn default_invitation_smtp_tls() -> String {
    "starttls".to_owned()
}

fn default_invitation_smtp_timeout_ms() -> u64 {
    15_000
}

fn strict_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct StrictBoolVisitor;

    impl<'de> serde::de::Visitor<'de> for StrictBoolVisitor {
        type Value = bool;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a boolean")
        }

        fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
            Ok(value)
        }
    }

    deserializer.deserialize_any(StrictBoolVisitor)
}

fn strict_u64<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct StrictU64Visitor;

    impl<'de> serde::de::Visitor<'de> for StrictU64Visitor {
        type Value = u64;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a non-negative integer")
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
            Ok(value)
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            u64::try_from(value).map_err(|_| E::custom("integer must be non-negative"))
        }
    }

    deserializer.deserialize_any(StrictU64Visitor)
}

fn is_bearer_safe_token(value: &str) -> bool {
    !value.is_empty()
        && !value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        && reqwest::header::HeaderValue::from_str(&format!("Bearer {value}")).is_ok()
}

fn positive_duration(seconds: u64) -> Result<std::time::Duration, ()> {
    if seconds == 0 {
        return Err(());
    }
    non_negative_duration(seconds)
}

fn non_negative_duration(seconds: u64) -> Result<std::time::Duration, ()> {
    let duration = std::time::Duration::from_secs(seconds);
    let signed = time::Duration::try_from(duration).map_err(|_| ())?;
    time::OffsetDateTime::now_utc()
        .checked_add(signed)
        .ok_or(())?;
    Ok(duration)
}

fn required(value: String, name: &'static str) -> Result<String, ConfigError> {
    if value.is_empty() {
        Err(ConfigError::MissingValue(name))
    } else {
        Ok(value)
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("bootstrap owner email and password must be configured together")]
    OwnerConfigIncomplete,
    #[error("bootstrap_token must be non-empty and contain no whitespace or control characters")]
    InvalidBootstrapToken,
    #[error(
        "server_url must be an absolute http:// or https:// URL with a host and without userinfo, query, or fragment"
    )]
    InvalidServerUrl,
    #[error("attachments_mode must be off, read, or readwrite")]
    InvalidAttachmentsMode,
    #[error("{0} must be set and non-empty")]
    MissingValue(&'static str),
    #[error(
        "database_url must use postgres:// or postgresql://; SQLite is not supported by the Rust Server"
    )]
    UnsupportedDatabase,
    #[error("listen_addr must be a valid socket address")]
    InvalidListenAddress {
        #[source]
        source: std::net::AddrParseError,
    },
    #[error("log_format must be \"text\" or \"json\"")]
    InvalidLogFormat,
    #[error("run_migrations = true requires api_enabled = true")]
    MigrationRequiresApi,
    #[error(
        "preview Worker requires an absolute HTTP URL without credentials/query/fragment, a non-whitespace header-safe token, and positive timeout/size limits"
    )]
    InvalidPreviewWorker,
    #[error(
        "max_attachment_bytes and attachment_ttl_seconds must be > 0 and within supported range"
    )]
    InvalidAttachmentLimits,
    #[error(
        "mobile_access_ttl_seconds and mobile_refresh_ttl_seconds must be > 0, mobile_refresh_reuse_grace_seconds must be >= 0, and all must be within supported range"
    )]
    InvalidMobileAuthTtl,
    #[error("pg_max_connections must be in 1..=1000 and pg_acquire_timeout_ms must be > 0")]
    InvalidPgPool,
    #[error(
        "invalid invitation email/SMTP configuration: invitation_email_mode must be disabled or smtp, TTLs and SMTP timeout must be > 0, and SMTP mode requires valid address/from/TLS and paired credentials"
    )]
    InvalidInvitationEmail,
    #[error(
        "trusted_proxy_cidrs must be an array of valid CIDR strings (IPv4/prefix 0..=32 or IPv6/prefix 0..=128, e.g. \"127.0.0.1/32\" or \"10.0.0.0/8\")"
    )]
    InvalidTrustedProxy,
    #[error("failed to load TOML configuration from {path}")]
    Load {
        path: std::path::PathBuf,
        #[source]
        source: config::ConfigError,
    },
    #[error("invalid TOML configuration in {path}")]
    Invalid {
        path: std::path::PathBuf,
        #[source]
        source: config::ConfigError,
    },
}

#[cfg(test)]
mod tests {
    use super::AppConfig;
    use crate::{config::ConfigError, telemetry::LogFormat};

    fn base_config() -> &'static str {
        r#"
bootstrap_token = "test-secret"
database_url = "postgres://user:password@localhost:5432/dsh_connect"
"#
    }

    #[test]
    fn accepts_postgresql_and_defaults_optional_values() {
        let config = AppConfig::from_toml_str(base_config()).expect("valid configuration");
        assert_eq!(config.listen_addr().to_string(), "127.0.0.1:8787");
        assert_eq!(config.server_url(), "http://127.0.0.1:8787");
        assert_eq!(config.attachments_mode(), "read");
        assert_eq!(
            config.attachment_dir().to_str(),
            Some("dsh-connect-attachments")
        );
        assert_eq!(config.owner_name(), "Owner");
        assert!(config.trusted_proxy_cidrs().is_empty());
        assert!(config.source_ip_resolver().cidrs().is_empty());
        let debug = format!("{config:?}");
        assert!(!debug.contains("test-secret"));
        assert!(!debug.contains("password"));
    }

    #[test]
    fn loads_a_toml_file() {
        let path =
            std::env::temp_dir().join(format!("dsh-connect-config-{}.toml", std::process::id()));
        std::fs::write(&path, base_config()).expect("write test configuration");
        let result = AppConfig::from_file(&path);
        std::fs::remove_file(&path).expect("remove test configuration");
        let config = result.expect("file configuration");
        assert_eq!(config.listen_addr().to_string(), "127.0.0.1:8787");
    }

    #[test]
    fn rejects_sqlite_without_a_compatibility_branch() {
        let error = AppConfig::from_toml_str(
            r#"
bootstrap_token = "test-secret"
database_url = "sqlite://./data/server.db"
"#,
        )
        .expect_err("SQLite must be rejected");
        assert!(matches!(error, ConfigError::UnsupportedDatabase));
    }

    #[test]
    fn requires_both_secret_bearing_values() {
        assert!(AppConfig::from_toml_str("").is_err());
        assert!(AppConfig::from_toml_str("bootstrap_token = \"test-secret\"").is_err());
        assert!(
            AppConfig::from_toml_str("database_url = \"postgres://localhost/dsh_connect\"")
                .is_err()
        );
    }

    #[test]
    fn rust_api_and_migrations_require_explicit_flags() {
        let config = AppConfig::from_toml_str(base_config()).expect("defaults");
        assert!(!config.api_enabled());
        assert!(!config.run_migrations());
        let config = AppConfig::from_toml_str(&format!(
            "{base}\napi_enabled = true\nrun_migrations = true\n",
            base = base_config()
        ))
        .expect("enabled");
        assert!(config.api_enabled());
        assert!(config.run_migrations());
        assert!(matches!(
            AppConfig::from_toml_str(&format!(
                "{base}\nrun_migrations = true\n",
                base = base_config()
            )),
            Err(ConfigError::MigrationRequiresApi)
        ));
    }

    #[test]
    fn rejects_unknown_fields_and_invalid_toml() {
        let unknown = format!("{}\nlisten_address = \"127.0.0.1:8787\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&unknown),
            Err(ConfigError::Invalid { .. })
        ));
        assert!(AppConfig::from_toml_str("bootstrap_token = [").is_err());
    }

    #[test]
    fn rejects_invalid_scalar_values() {
        let invalid_address = format!("{}\nlisten_addr = \"not-a-socket\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&invalid_address),
            Err(ConfigError::InvalidListenAddress { .. })
        ));
        let invalid_boolean = format!("{}\napi_enabled = \"yes\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&invalid_boolean),
            Err(ConfigError::Invalid { .. })
        ));
    }

    #[test]
    fn validates_owner_and_attachment_settings() {
        let incomplete_owner = format!("{}\nowner_email = \"owner@example.com\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&incomplete_owner),
            Err(ConfigError::OwnerConfigIncomplete)
        ));
        let invalid_attachments = format!("{}\nattachments_mode = \"write\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&invalid_attachments),
            Err(ConfigError::InvalidAttachmentsMode)
        ));
    }

    #[test]
    fn validates_preview_worker_configuration() {
        let valid = format!(
            "{}\npreview_worker_url = \"http://127.0.0.1:8790\"\npreview_worker_token = \"preview-secret\"",
            base_config()
        );
        let config = AppConfig::from_toml_str(&valid).expect("preview config");
        assert_eq!(config.preview_worker_url(), Some("http://127.0.0.1:8790"));
        assert_eq!(config.preview_timeout_ms(), 90_000);
        assert_eq!(config.max_preview_bytes(), 50 * 1024 * 1024);

        let missing_token = format!(
            "{}\npreview_worker_url = \"http://127.0.0.1:8790\"",
            base_config()
        );
        assert!(matches!(
            AppConfig::from_toml_str(&missing_token),
            Err(ConfigError::InvalidPreviewWorker)
        ));
        let credentials = format!(
            "{}\npreview_worker_url = \"http://user:pass@127.0.0.1:8790\"\npreview_worker_token = \"preview-secret\"",
            base_config()
        );
        assert!(matches!(
            AppConfig::from_toml_str(&credentials),
            Err(ConfigError::InvalidPreviewWorker)
        ));
        let zero_timeout = format!(
            "{}\npreview_worker_url = \"http://127.0.0.1:8790\"\npreview_worker_token = \"preview-secret\"\npreview_timeout_ms = 0",
            base_config()
        );
        assert!(matches!(
            AppConfig::from_toml_str(&zero_timeout),
            Err(ConfigError::InvalidPreviewWorker)
        ));
    }

    #[test]
    fn invitation_email_config_defaults_and_strict_validation() {
        let defaults = AppConfig::from_toml_str(base_config()).expect("defaults");
        assert_eq!(defaults.invitation_email_mode(), "disabled");
        assert_eq!(defaults.invitation_code_ttl(), time::Duration::minutes(15));
        assert_eq!(
            defaults.invitation_activation_ttl(),
            time::Duration::minutes(15)
        );
        assert_eq!(defaults.invitation_smtp_config().tls_mode, "starttls");
        assert_eq!(
            defaults.invitation_smtp_config().timeout.as_millis(),
            15_000
        );

        let valid_smtp = format!(
            "{}\ninvitation_email_mode = \"smtp\"\ninvitation_smtp_address = \"127.0.0.1:2525\"\ninvitation_smtp_from = \"invites@example.com\"\ninvitation_smtp_tls = \"off\"\ninvitation_smtp_username = \"smtp-user\"\ninvitation_smtp_password = \"smtp-super-secret-pw\"\ninvitation_code_ttl_seconds = 600\ninvitation_activation_ttl_seconds = 1200\n",
            base_config()
        );
        let config = AppConfig::from_toml_str(&valid_smtp).expect("valid smtp config");
        assert_eq!(config.invitation_email_mode(), "smtp");
        assert_eq!(config.invitation_code_ttl(), time::Duration::seconds(600));
        assert_eq!(
            config.invitation_activation_ttl(),
            time::Duration::seconds(1200)
        );
        let debug = format!("{config:?}");
        let smtp = config.invitation_smtp_config();
        let smtp_debug = format!("{smtp:?}");
        assert!(!debug.contains("smtp-super-secret-pw"));
        assert!(!smtp_debug.contains("smtp-super-secret-pw"));

        let invalid_cases = [
            "invitation_email_mode = \"custom\"",
            "invitation_email_mode = \"SMTP\"",
            "invitation_code_ttl_seconds = 0",
            "invitation_activation_ttl_seconds = 0",
            "invitation_smtp_timeout_ms = 0",
            "invitation_smtp_tls = \"tls\"",
            "invitation_smtp_tls = \"STARTTLS\"",
            "invitation_email_mode = \"smtp\"",
            "invitation_email_mode = \"smtp\"\ninvitation_smtp_address = \"localhost\"",
            "invitation_email_mode = \"smtp\"\ninvitation_smtp_address = \"127.0.0.1:2525\"\ninvitation_smtp_from = \"Invites <invites@example.com>\"",
            "invitation_email_mode = \"smtp\"\ninvitation_smtp_address = \"127.0.0.1:2525\"\ninvitation_smtp_from = \"invites@example.com\"\ninvitation_smtp_username = \"u\"",
            "invitation_smtp_username = \"u\"",
            "invitation_smtp_password = \"p\"",
            "invitation_code_ttl_seconds = \"900\"",
            "invitation_ttl = 900",
        ];
        for case in invalid_cases {
            let toml = format!("{}\n{case}", base_config());
            assert!(
                AppConfig::from_toml_str(&toml).is_err(),
                "expected rejection for {case:?}"
            );
        }
    }

    #[test]
    fn trusted_proxy_cidrs_strict_toml_validation() {
        let valid = format!(
            "{}\ntrusted_proxy_cidrs = [\"127.0.0.1/32\", \"10.0.0.0/8\", \"2001:db8::/32\"]",
            base_config()
        );
        let config = AppConfig::from_toml_str(&valid).expect("valid proxy cidrs");
        assert_eq!(config.trusted_proxy_cidrs().len(), 3);
        assert_eq!(
            config.source_ip_resolver().resolve(
                "127.0.0.1".parse::<std::net::IpAddr>().expect("ip"),
                &["203.0.113.5"]
            ),
            "203.0.113.5".parse::<std::net::IpAddr>().expect("ip")
        );

        for case in [
            "trusted_proxy_cidrs = \"127.0.0.1/32\"",
            "trusted_proxy_cidrs = [127]",
            "trusted_proxy_cidrs = [\"127.0.0.1\"]",
            "trusted_proxy_cidrs = [\"10.0.0.0/33\"]",
            "trusted_proxy_cidrs = [\"2001:db8::/129\"]",
            "trusted_proxy_cidrs = [\"10.0.0.0/8 \" ]",
            "trusted_proxy_cidrs = [\"10.0.0.0/+8\"]",
            "trusted_proxy_cidrs = [\"\"]",
            "trusted_proxy_cidrs = [] \ntrusted_proxy = \"x\"",
        ] {
            let toml = format!("{}\n{case}", base_config());
            assert!(
                AppConfig::from_toml_str(&toml).is_err(),
                "expected rejection for {case:?}"
            );
        }
        let wrong_error = AppConfig::from_toml_str(&format!(
            "{}\ntrusted_proxy_cidrs = [\"bad/24\"]",
            base_config()
        ))
        .expect_err("bad cidr must fail");
        assert!(matches!(wrong_error, ConfigError::InvalidTrustedProxy));
    }

    #[test]
    fn hardened_defaults_match_go_and_application_defaults() {
        let config = AppConfig::from_toml_str(base_config()).expect("defaults");
        assert_eq!(config.max_attachment_bytes(), 20 * 1024 * 1024);
        assert_eq!(config.attachment_ttl_seconds(), 604_800);
        assert_eq!(
            config.attachment_ttl(),
            std::time::Duration::from_secs(604_800)
        );
        let mobile_auth_default = dsh_connect_app::MobileAuthConfig::default();
        let mobile_auth = config.mobile_auth_config();
        assert_eq!(mobile_auth.access_ttl, mobile_auth_default.access_ttl);
        assert_eq!(mobile_auth.refresh_ttl, mobile_auth_default.refresh_ttl);
        assert_eq!(
            mobile_auth.refresh_reuse_grace,
            mobile_auth_default.refresh_reuse_grace
        );
        assert_eq!(config.mobile_auth_config().access_ttl.as_secs(), 900);
        assert_eq!(
            config.mobile_auth_config().refresh_ttl.as_secs(),
            30 * 24 * 60 * 60
        );
        assert_eq!(
            config.mobile_auth_config().refresh_reuse_grace.as_secs(),
            24 * 60 * 60
        );
        assert_eq!(config.pg_max_connections(), 25);
        assert_eq!(config.pg_acquire_timeout_ms(), 30_000);
    }

    #[test]
    fn admin_origin_defaults_to_empty_and_preserves_configured_string() {
        let defaults = AppConfig::from_toml_str(base_config()).expect("defaults");
        assert_eq!(defaults.admin_origin(), "");

        let configured = format!(
            "{}\nadmin_origin = \" https://admin.example.com , HTTPS://Ops.Example.com \"\n",
            base_config()
        );
        let config = AppConfig::from_toml_str(&configured).expect("admin_origin");
        assert_eq!(
            config.admin_origin(),
            " https://admin.example.com , HTTPS://Ops.Example.com "
        );

        let whitespace_only = format!("{}\nadmin_origin = \"  \"\n", base_config());
        let config = AppConfig::from_toml_str(&whitespace_only).expect("whitespace admin_origin");
        assert_eq!(config.admin_origin(), "  ");

        let unknown_plural = format!("{}\nadmin_origins = \"https://a.example\"\n", base_config());
        assert!(AppConfig::from_toml_str(&unknown_plural).is_err());
    }

    #[test]
    fn numeric_limits_reject_coercion_and_non_positive_values() {
        for field in [
            "preview_timeout_ms",
            "max_preview_bytes",
            "max_attachment_bytes",
            "attachment_ttl_seconds",
            "mobile_access_ttl_seconds",
            "mobile_refresh_ttl_seconds",
            "mobile_refresh_reuse_grace_seconds",
            "pg_max_connections",
            "pg_acquire_timeout_ms",
        ] {
            for value in ["\"1000\"", "1.5", "1000.0", "true", "false", "-1", "[]"] {
                let toml = format!("{}\n{field} = {value}", base_config());
                assert!(
                    AppConfig::from_toml_str(&toml).is_err(),
                    "expected {field} = {value} to be rejected"
                );
            }
        }

        for case in [
            "preview_timeout_ms = 0",
            "max_preview_bytes = 0",
            "max_attachment_bytes = 0",
            "attachment_ttl_seconds = 0",
            "mobile_access_ttl_seconds = 0",
            "mobile_refresh_ttl_seconds = 0",
            "pg_max_connections = 0",
            "pg_max_connections = 1001",
            "pg_acquire_timeout_ms = 0",
        ] {
            let toml = format!("{}\n{case}", base_config());
            assert!(
                AppConfig::from_toml_str(&toml).is_err(),
                "expected rejection for {case}"
            );
        }

        let valid = format!(
            "{}\nmax_attachment_bytes = 4096\nattachment_ttl_seconds = 60\nmobile_access_ttl_seconds = 120\nmobile_refresh_ttl_seconds = 3600\nmobile_refresh_reuse_grace_seconds = 0\npg_max_connections = 1000\npg_acquire_timeout_ms = 5000\npreview_timeout_ms = 1000\nmax_preview_bytes = 1024",
            base_config()
        );
        let config = AppConfig::from_toml_str(&valid).expect("custom positive limits");
        assert_eq!(config.max_attachment_bytes(), 4096);
        assert_eq!(config.attachment_ttl_seconds(), 60);
        assert_eq!(config.mobile_auth_config().access_ttl.as_secs(), 120);
        assert_eq!(config.mobile_auth_config().refresh_ttl.as_secs(), 3600);
        assert_eq!(
            config.mobile_auth_config().refresh_reuse_grace,
            std::time::Duration::ZERO
        );
        assert_eq!(config.pg_max_connections(), 1000);
        assert_eq!(config.pg_acquire_timeout_ms(), 5000);
        assert_eq!(config.preview_timeout_ms(), 1000);
        assert_eq!(config.max_preview_bytes(), 1024);
    }

    #[test]
    fn bearer_tokens_reject_whitespace_and_control_characters() {
        for bad_token in [
            "\" secret\"",
            "\"secret \"",
            "\"se cret\"",
            "\"se\\tcret\"",
            "\"se\\ncret\"",
            "\"se\\rcret\"",
            "\"se\\u0000cret\"",
            "\"secret\\u00A0value\"",
        ] {
            let toml = format!(
                "{}\n",
                base_config().replace(
                    "bootstrap_token = \"test-secret\"",
                    &format!("bootstrap_token = {bad_token}")
                )
            );
            assert!(
                matches!(
                    AppConfig::from_toml_str(&toml),
                    Err(ConfigError::InvalidBootstrapToken)
                ),
                "expected bootstrap_token {bad_token} to be rejected"
            );

            let preview_toml = format!(
                "{}\npreview_worker_url = \"http://127.0.0.1:8788\"\npreview_worker_token = {bad_token}",
                base_config()
            );
            assert!(
                matches!(
                    AppConfig::from_toml_str(&preview_toml),
                    Err(ConfigError::InvalidPreviewWorker)
                ),
                "expected preview_worker_token {bad_token} to be rejected"
            );
        }

        let orphan_token = format!("{}\npreview_worker_token = \"bad token\"", base_config());
        assert!(matches!(
            AppConfig::from_toml_str(&orphan_token),
            Err(ConfigError::InvalidPreviewWorker)
        ));

        let valid = format!(
            "{}\npreview_worker_url = \"http://127.0.0.1:8788\"\npreview_worker_token = \"preview_~!token-123\"",
            base_config()
        );
        let config = AppConfig::from_toml_str(&valid).expect("header-safe tokens");
        assert_eq!(config.preview_worker_url(), Some("http://127.0.0.1:8788"));
    }

    #[test]
    fn server_url_requires_http_https_host_and_no_credentials_query_or_fragment() {
        for url in [
            "https://connect.example.com",
            "http://127.0.0.1:8787",
            "https://connect.example.com/nested/base",
        ] {
            let toml = format!("{}\nserver_url = \"{url}\"", base_config());
            let config = AppConfig::from_toml_str(&toml).expect("valid server_url");
            assert_eq!(config.server_url(), url);
        }

        for url in [
            "ftp://connect.example.com",
            "ws://connect.example.com",
            "wss://connect.example.com",
            "connect.example.com",
            "/relative/path",
            "http://",
            "http://user:pass@connect.example.com",
            "http://user@connect.example.com",
            "https://connect.example.com?tenant=a",
            "https://connect.example.com#section",
            "not a url",
            "https://connect.example.com:99999",
            "file:///tmp/server",
        ] {
            let toml = format!("{}\nserver_url = \"{url}\"", base_config());
            assert!(
                matches!(
                    AppConfig::from_toml_str(&toml),
                    Err(ConfigError::InvalidServerUrl)
                ),
                "expected server_url {url:?} to be rejected"
            );
        }
    }

    #[test]
    fn preview_worker_url_requires_plain_http_for_main_server() {
        let https = format!(
            "{}\npreview_worker_url = \"https://127.0.0.1:8788\"\npreview_worker_token = \"preview-secret\"",
            base_config()
        );
        assert!(matches!(
            AppConfig::from_toml_str(&https),
            Err(ConfigError::InvalidPreviewWorker)
        ));

        let http = format!(
            "{}\npreview_worker_url = \"http://127.0.0.1:8788/\"",
            base_config()
        ) + "\npreview_worker_token = \"preview-secret\"";
        assert!(AppConfig::from_toml_str(&http).is_ok());
    }

    #[test]
    fn debug_never_leaks_configured_tokens_or_passwords() {
        let toml = format!(
            "{}\nowner_email = \"owner@example.com\"\nowner_password = \"owner-super-secret\"\npreview_worker_url = \"http://127.0.0.1:8788\"\npreview_worker_token = \"worker-super-secret\"",
            base_config().replace("test-secret", "bootstrap-super-secret")
        );
        let config = AppConfig::from_toml_str(&toml).expect("valid config with secrets");
        let debug = format!("{config:?}");
        for secret in [
            "bootstrap-super-secret",
            "owner-super-secret",
            "worker-super-secret",
            "password",
        ] {
            assert!(!debug.contains(secret), "Debug leaked {secret}: {debug}");
        }
    }

    #[test]
    fn log_format_defaults_to_text_and_accepts_lowercase_json_and_text() {
        let defaults = AppConfig::from_toml_str(base_config()).expect("defaults");
        assert_eq!(defaults.log_format(), LogFormat::Text);
        assert_eq!(LogFormat::default(), LogFormat::Text);

        let json = AppConfig::from_toml_str(&format!("{}\nlog_format = \"json\"\n", base_config()))
            .expect("explicit json log_format");
        assert_eq!(json.log_format(), LogFormat::Json);
        assert_eq!(json.log_format().as_str(), "json");
        assert!(format!("{json:?}").contains("log_format: Json"));

        let text = AppConfig::from_toml_str(&format!("{}\nlog_format = \"text\"\n", base_config()))
            .expect("explicit text log_format");
        assert_eq!(text.log_format(), LogFormat::Text);
    }

    #[test]
    fn log_format_rejects_unknown_case_and_non_string_values_without_echoing_raw_value() {
        for value in [
            "\"JSON\"",
            "\"Text\"",
            "\"plain\"",
            "\"\"",
            "\" json\"",
            "\"json \"",
            "\"log-secret-canary-format\"",
            "123",
            "true",
            "false",
            "[]",
        ] {
            let toml = format!("{}\nlog_format = {value}\n", base_config());
            let error = AppConfig::from_toml_str(&toml)
                .expect_err("invalid log_format value must be rejected");
            assert!(
                !error.to_string().contains("log-secret-canary-format"),
                "error leaked raw log_format: {error}"
            );
            assert!(
                !format!("{error:?}").contains("log-secret-canary-format"),
                "error Debug leaked raw log_format: {error:?}"
            );
        }
        for value in [
            "\"JSON\"",
            "\"Text\"",
            "\"plain\"",
            "\" json\"",
            "\"json \"",
        ] {
            let toml = format!("{}\nlog_format = {value}\n", base_config());
            assert!(matches!(
                AppConfig::from_toml_str(&toml),
                Err(ConfigError::InvalidLogFormat)
            ));
        }

        for invalid in ["\"YAML\"", "\"yaml-secret-canary\""] {
            let toml = format!("{}\nlog_format = {invalid}\n", base_config());
            let error =
                AppConfig::from_toml_str(&toml).expect_err("non-lowercase format must be rejected");
            assert!(matches!(error, ConfigError::InvalidLogFormat));
            assert!(!error.to_string().contains("yaml-secret-canary"));
            assert!(!format!("{error:?}").contains("yaml-secret-canary"));
        }

        // Competing TOML log level keys are rejected by `deny_unknown_fields`.
        let competing = format!("{}\nlog_level = \"debug\"\n", base_config());
        assert!(AppConfig::from_toml_str(&competing).is_err());
    }

    #[test]
    fn config_example_explicitly_selects_json_and_parses_strictly() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("config.example.toml");
        let config = AppConfig::from_file(&path).expect("config.example.toml must be valid");
        assert_eq!(config.log_format(), LogFormat::Json);
    }
}
