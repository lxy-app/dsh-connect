use std::{collections::HashMap, env, fmt, net::SocketAddr, str::FromStr};

use secrecy::SecretString;
use thiserror::Error;

const BOOTSTRAP_TOKEN: &str = "DSH_CONNECT_BOOTSTRAP_TOKEN";
const DATABASE_URL: &str = "DSH_CONNECT_DATABASE_URL";
const LISTEN_ADDR: &str = "DSH_CONNECT_LISTEN_ADDR";

pub struct AppConfig {
    listen_addr: SocketAddr,
    bootstrap_token: SecretString,
    database_url: SecretString,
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

        Ok(Self {
            listen_addr,
            bootstrap_token: SecretString::from(bootstrap_token.to_owned()),
            database_url: SecretString::from(database_url.to_owned()),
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
}

impl fmt::Debug for AppConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AppConfig")
            .field("listen_addr", &self.listen_addr)
            .field("database", &"postgresql")
            .finish_non_exhaustive()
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
}
