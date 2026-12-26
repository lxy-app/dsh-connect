use std::{fmt, net::SocketAddr, path::Path, str::FromStr};

use config::{Config, File, FileFormat};
use secrecy::SecretString;
use serde::Deserialize;
use thiserror::Error;

pub struct AppConfig {
    listen_addr: SocketAddr,
    bootstrap_token: SecretString,
    database_url: SecretString,
    api_enabled: bool,
    run_migrations: bool,
    server_url: String,
    attachment_dir: std::path::PathBuf,
    attachments_mode: String,
    owner_email: Option<String>,
    owner_password: Option<SecretString>,
    owner_name: Option<String>,
    preview_worker_url: Option<String>,
    preview_worker_token: Option<SecretString>,
    preview_timeout_ms: u64,
    max_preview_bytes: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAppConfig {
    bootstrap_token: String,
    database_url: String,
    #[serde(default = "default_listen_addr")]
    listen_addr: String,
    #[serde(default, deserialize_with = "strict_bool")]
    api_enabled: bool,
    #[serde(default, deserialize_with = "strict_bool")]
    run_migrations: bool,
    server_url: Option<String>,
    attachment_dir: Option<String>,
    #[serde(default = "default_attachments_mode")]
    attachments_mode: String,
    owner_email: Option<String>,
    owner_password: Option<String>,
    owner_name: Option<String>,
    preview_worker_url: Option<String>,
    preview_worker_token: Option<String>,
    #[serde(default = "default_preview_timeout_ms")]
    preview_timeout_ms: u64,
    #[serde(default = "default_max_preview_bytes")]
    max_preview_bytes: usize,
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
        let database_url = required(raw.database_url, "database_url")?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return Err(ConfigError::UnsupportedDatabase);
        }
        let listen_addr = SocketAddr::from_str(&raw.listen_addr)
            .map_err(|source| ConfigError::InvalidListenAddress { source })?;
        let server_url = raw
            .server_url
            .filter(|url| !url.is_empty())
            .unwrap_or_else(|| format!("http://{listen_addr}"));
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
        if let Some(worker_url) = &raw.preview_worker_url {
            let parsed =
                url::Url::parse(worker_url).map_err(|_| ConfigError::InvalidPreviewWorker)?;
            if !matches!(parsed.scheme(), "http" | "https")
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
                .is_none_or(str::is_empty)
            {
                return Err(ConfigError::InvalidPreviewWorker);
            }
        }
        if raw.preview_timeout_ms == 0 || raw.max_preview_bytes == 0 {
            return Err(ConfigError::InvalidPreviewWorker);
        }

        Ok(Self {
            listen_addr,
            bootstrap_token: SecretString::from(bootstrap_token),
            database_url: SecretString::from(database_url),
            api_enabled: raw.api_enabled,
            run_migrations: raw.run_migrations,
            server_url: server_url.trim_end_matches('/').to_owned(),
            attachment_dir: attachment_dir.into(),
            attachments_mode: raw.attachments_mode,
            owner_email,
            owner_password: owner_password.map(SecretString::from),
            owner_name: Some(owner_name),
            preview_worker_url: raw.preview_worker_url,
            preview_worker_token: raw.preview_worker_token.map(SecretString::from),
            preview_timeout_ms: raw.preview_timeout_ms,
            max_preview_bytes: raw.max_preview_bytes,
        })
    }

    pub const fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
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
            .field("database", &"postgresql")
            .field("api_enabled", &self.api_enabled)
            .field("run_migrations", &self.run_migrations)
            .finish_non_exhaustive()
    }
}

fn default_listen_addr() -> String {
    "127.0.0.1:8787".to_owned()
}

fn default_attachments_mode() -> String {
    "read".to_owned()
}

fn default_preview_timeout_ms() -> u64 {
    90_000
}

fn default_max_preview_bytes() -> usize {
    50 * 1024 * 1024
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
    #[error("run_migrations = true requires api_enabled = true")]
    MigrationRequiresApi,
    #[error(
        "preview Worker requires an absolute HTTP(S) URL without credentials/query/fragment, a non-empty token, and positive timeout/size limits"
    )]
    InvalidPreviewWorker,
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
    use crate::config::ConfigError;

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
}
