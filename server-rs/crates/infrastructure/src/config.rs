use std::{collections::HashMap, env, fmt, net::SocketAddr, str::FromStr};

use secrecy::SecretString;
use thiserror::Error;

const BOOTSTRAP_TOKEN: &str = "DSH_CONNECT_BOOTSTRAP_TOKEN";
const DATABASE_URL: &str = "DSH_CONNECT_DATABASE_URL";
const LISTEN_ADDR: &str = "DSH_CONNECT_LISTEN_ADDR";
const ENABLE_API: &str = "DSH_CONNECT_RUST_ENABLE_API";
const RUN_MIGRATIONS: &str = "DSH_CONNECT_RUST_RUN_MIGRATIONS";
const SERVER_URL: &str = "DSH_CONNECT_SERVER_URL";
const ATTACHMENT_DIR: &str = "DSH_CONNECT_ATTACHMENT_DIR";
const ATTACHMENTS_MODE: &str = "DSH_CONNECT_ATTACHMENTS";
const OWNER_EMAIL: &str = "DSH_CONNECT_BOOTSTRAP_OWNER_EMAIL";
const OWNER_PASSWORD: &str = "DSH_CONNECT_BOOTSTRAP_OWNER_PASSWORD";
const OWNER_NAME: &str = "DSH_CONNECT_BOOTSTRAP_OWNER_NAME";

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
}

impl AppConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_values(env::vars())
    }

    pub fn from_values<I, K, V>(values: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        let values: HashMap<String, String> = values
            .into_iter()
            .map(|(key, value)| (key.into(), value.into()))
            .collect();

        let bootstrap_token = required(&values, BOOTSTRAP_TOKEN)?;
        let database_url = required(&values, DATABASE_URL)?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return Err(ConfigError::UnsupportedDatabase);
        }
        let listen_addr = values
            .get(LISTEN_ADDR)
            .map_or("127.0.0.1:8787", String::as_str);
        let listen_addr = SocketAddr::from_str(listen_addr)
            .map_err(|source| ConfigError::InvalidListenAddress { source })?;
        let api_enabled = boolean(&values, ENABLE_API)?;
        let run_migrations = boolean(&values, RUN_MIGRATIONS)?;
        let server_url = values
            .get(SERVER_URL)
            .filter(|url| !url.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("http://{listen_addr}"));
        let attachment_dir = values
            .get(ATTACHMENT_DIR)
            .filter(|value| !value.is_empty())
            .cloned()
            .unwrap_or_else(|| "dsh-connect-attachments".to_owned());
        let attachments_mode = values
            .get(ATTACHMENTS_MODE)
            .map_or("read", String::as_str)
            .to_owned();
        let owner_email = values
            .get(OWNER_EMAIL)
            .filter(|value| !value.is_empty())
            .cloned();
        let owner_password = values
            .get(OWNER_PASSWORD)
            .filter(|value| !value.is_empty())
            .cloned();
        if owner_email.is_some() != owner_password.is_some() {
            return Err(ConfigError::OwnerConfigIncomplete);
        }
        let owner_name = values
            .get(OWNER_NAME)
            .filter(|value| !value.is_empty())
            .cloned()
            .unwrap_or_else(|| "Owner".to_owned());
        if !matches!(attachments_mode.as_str(), "off" | "read" | "readwrite") {
            return Err(ConfigError::InvalidAttachmentsMode);
        }
        if run_migrations && !api_enabled {
            return Err(ConfigError::MigrationRequiresApi);
        }

        Ok(Self {
            listen_addr,
            bootstrap_token: SecretString::from(bootstrap_token.to_owned()),
            database_url: SecretString::from(database_url.to_owned()),
            api_enabled,
            run_migrations,
            server_url: server_url.trim_end_matches('/').to_owned(),
            attachment_dir: attachment_dir.into(),
            attachments_mode,
            owner_email,
            owner_password: owner_password.map(SecretString::from),
            owner_name: Some(owner_name),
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

fn boolean(values: &HashMap<String, String>, name: &'static str) -> Result<bool, ConfigError> {
    match values.get(name).map(String::as_str) {
        None | Some("") | Some("false") => Ok(false),
        Some("true") => Ok(true),
        _ => Err(ConfigError::InvalidBoolean(name)),
    }
}

fn required<'a>(
    values: &'a HashMap<String, String>,
    name: &'static str,
) -> Result<&'a str, ConfigError> {
    values
        .get(name)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(ConfigError::MissingValue(name))
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("bootstrap owner email and password must be configured together")]
    OwnerConfigIncomplete,
    #[error("DSH_CONNECT_ATTACHMENTS must be off, read, or readwrite")]
    InvalidAttachmentsMode,
    #[error("{0} must be set and non-empty")]
    MissingValue(&'static str),
    #[error(
        "DSH_CONNECT_DATABASE_URL must use postgres:// or postgresql://; SQLite is not supported by the Rust Server"
    )]
    UnsupportedDatabase,
    #[error("DSH_CONNECT_LISTEN_ADDR must be a valid socket address")]
    InvalidListenAddress {
        #[source]
        source: std::net::AddrParseError,
    },
    #[error("{0} must be true or false")]
    InvalidBoolean(&'static str),
    #[error("DSH_CONNECT_RUST_RUN_MIGRATIONS=true requires DSH_CONNECT_RUST_ENABLE_API=true")]
    MigrationRequiresApi,
}

#[cfg(test)]
mod tests {
    use super::AppConfig;
    use crate::config::ConfigError;

    fn base_values() -> [(&'static str, &'static str); 2] {
        [
            ("DSH_CONNECT_BOOTSTRAP_TOKEN", "test-secret"),
            (
                "DSH_CONNECT_DATABASE_URL",
                "postgres://user:password@localhost:5432/dsh_connect",
            ),
        ]
    }

    #[test]
    fn accepts_postgresql_and_defaults_the_listen_address() {
        let config = AppConfig::from_values(base_values()).expect("valid configuration");
        assert_eq!(config.listen_addr().to_string(), "127.0.0.1:8787");
        let debug = format!("{config:?}");
        assert!(!debug.contains("test-secret"));
        assert!(!debug.contains("password"));
    }

    #[test]
    fn rejects_sqlite_without_a_compatibility_branch() {
        let error = AppConfig::from_values([
            ("DSH_CONNECT_BOOTSTRAP_TOKEN", "test-secret"),
            ("DSH_CONNECT_DATABASE_URL", "sqlite://./data/server.db"),
        ])
        .expect_err("SQLite must be rejected");
        assert!(matches!(error, ConfigError::UnsupportedDatabase));
    }

    #[test]
    fn requires_both_secret_bearing_values() {
        assert!(AppConfig::from_values(std::iter::empty::<(&str, &str)>()).is_err());
        assert!(AppConfig::from_values([("DSH_CONNECT_BOOTSTRAP_TOKEN", "test-secret")]).is_err());
    }

    #[test]
    fn rust_api_and_migrations_require_explicit_flags() {
        let config = AppConfig::from_values(base_values()).expect("defaults");
        assert!(!config.api_enabled());
        assert!(!config.run_migrations());
        let config = AppConfig::from_values([
            ("DSH_CONNECT_BOOTSTRAP_TOKEN", "test-secret"),
            (
                "DSH_CONNECT_DATABASE_URL",
                "postgres://localhost/dsh_connect",
            ),
            ("DSH_CONNECT_RUST_ENABLE_API", "true"),
            ("DSH_CONNECT_RUST_RUN_MIGRATIONS", "true"),
        ])
        .expect("enabled");
        assert!(config.api_enabled());
        assert!(config.run_migrations());
        assert!(
            AppConfig::from_values([
                ("DSH_CONNECT_BOOTSTRAP_TOKEN", "test-secret"),
                (
                    "DSH_CONNECT_DATABASE_URL",
                    "postgres://localhost/dsh_connect"
                ),
                ("DSH_CONNECT_RUST_RUN_MIGRATIONS", "true"),
            ])
            .is_err()
        );
    }
}
