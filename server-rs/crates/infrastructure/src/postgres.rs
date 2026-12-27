use std::{borrow::Cow, str::FromStr, time::Duration};

use secrecy::{ExposeSecret, SecretString};
use sqlx::{
    PgPool,
    migrate::{Migration, MigrationType, Migrator},
    postgres::{PgConnectOptions, PgPoolOptions},
};
use thiserror::Error;

pub const BASELINE_VERSION: i64 = 202_612_210_001;
pub const DURABLE_COMMAND_STATES_VERSION: i64 = 202_612_270_002;
pub const DEFAULT_PG_MAX_CONNECTIONS: u32 = 25;
pub const MAX_PG_MAX_CONNECTIONS: u32 = 1_000;
pub const DEFAULT_PG_ACQUIRE_TIMEOUT: Duration = Duration::from_millis(30_000);
pub const DEFAULT_READINESS_TIMEOUT: Duration = Duration::from_secs(2);

/// Pool sizing and checkout timeout applied on top of the PostgreSQL connection URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PgPoolConfig {
    pub max_connections: u32,
    pub acquire_timeout: Duration,
}

impl PgPoolConfig {
    pub fn new(max_connections: u32, acquire_timeout: Duration) -> Result<Self, DatabaseError> {
        if !(1..=MAX_PG_MAX_CONNECTIONS).contains(&max_connections) || acquire_timeout.is_zero() {
            return Err(DatabaseError::InvalidPoolConfig);
        }
        Ok(Self {
            max_connections,
            acquire_timeout,
        })
    }
}

impl Default for PgPoolConfig {
    fn default() -> Self {
        Self {
            max_connections: DEFAULT_PG_MAX_CONNECTIONS,
            acquire_timeout: DEFAULT_PG_ACQUIRE_TIMEOUT,
        }
    }
}

/// PostgreSQL 18 connection owner. There is intentionally no database-dialect abstraction.
#[derive(Debug, Clone)]
pub struct PgDatabase {
    pool: PgPool,
}

impl PgDatabase {
    pub async fn connect(database_url: &SecretString) -> Result<Self, DatabaseError> {
        let options = PgConnectOptions::from_str(database_url.expose_secret())
            .map_err(DatabaseError::InvalidUrl)?;
        Self::connect_with(options).await
    }

    pub async fn connect_with(options: PgConnectOptions) -> Result<Self, DatabaseError> {
        Self::connect_with_pool_options(options, PgPoolConfig::default()).await
    }

    pub async fn connect_with_pool(
        database_url: &SecretString,
        pool_config: PgPoolConfig,
    ) -> Result<Self, DatabaseError> {
        let options = PgConnectOptions::from_str(database_url.expose_secret())
            .map_err(DatabaseError::InvalidUrl)?;
        Self::connect_with_pool_options(options, pool_config).await
    }

    pub async fn connect_with_pool_options(
        options: PgConnectOptions,
        pool_config: PgPoolConfig,
    ) -> Result<Self, DatabaseError> {
        let pool_config =
            PgPoolConfig::new(pool_config.max_connections, pool_config.acquire_timeout)?;
        let pool = PgPoolOptions::new()
            .max_connections(pool_config.max_connections)
            .acquire_timeout(pool_config.acquire_timeout)
            .max_lifetime(Duration::from_secs(30 * 60))
            .connect_with(options)
            .await
            .map_err(DatabaseError::Connect)?;
        Ok(Self { pool })
    }

    /// Applies the explicit, ordered SQLx ledger. Callers control when migration is allowed.
    pub async fn migrate(&self) -> Result<(), DatabaseError> {
        // Use the runtime API instead of sqlx::migrate!: the macro crate pulls every
        // database driver into the build even when their SQLx features are disabled.
        let migrator = Migrator {
            migrations: Cow::Owned(vec![
                Migration::new(
                    BASELINE_VERSION,
                    "ent_baseline".into(),
                    MigrationType::Simple,
                    include_str!("../../../migrations/202612210001_ent_baseline.sql").into(),
                    false,
                ),
                Migration::new(
                    DURABLE_COMMAND_STATES_VERSION,
                    "durable_command_states".into(),
                    MigrationType::Simple,
                    include_str!("../../../migrations/202612270002_durable_command_states.sql")
                        .into(),
                    false,
                ),
            ]),
            ..Migrator::DEFAULT
        };
        migrator
            .run(&self.pool)
            .await
            .map_err(DatabaseError::Migrate)
    }

    /// Requires an already-adopted baseline when startup migration is not authorized.
    pub async fn verify_ready(&self) -> Result<(), DatabaseError> {
        let ledger_exists = sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass('public._sqlx_migrations') IS NOT NULL",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(DatabaseError::Verify)?;
        if !ledger_exists {
            return Err(DatabaseError::NotMigrated);
        }
        let versions = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM _sqlx_migrations WHERE version IN ($1, $2)",
        )
        .bind(BASELINE_VERSION)
        .bind(DURABLE_COMMAND_STATES_VERSION)
        .fetch_one(&self.pool)
        .await
        .map_err(DatabaseError::Verify)?;
        if versions != 2 {
            return Err(DatabaseError::NotMigrated);
        }
        let compatible = sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass('public.devices') IS NOT NULL
                AND to_regclass('public.users') IS NOT NULL
                AND to_regclass('public.mobile_devices') IS NOT NULL
                AND to_regclass('public.idempotency_records') IS NOT NULL
                AND to_regclass('public.access_policies') IS NOT NULL
                AND to_regclass('public.durable_command_states') IS NOT NULL",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(DatabaseError::Verify)?;
        if !compatible {
            return Err(DatabaseError::IncompatibleSchema);
        }
        Ok(())
    }

    /// Minimal readiness probe (`SELECT 1`) bounded by `timeout`. Does not check
    /// migration state and never exposes database URLs or query errors to callers.
    pub async fn check_readiness(&self, timeout: Duration) -> Result<(), DatabaseError> {
        let timeout = if timeout.is_zero() {
            DEFAULT_READINESS_TIMEOUT
        } else {
            timeout
        };
        let query = async {
            sqlx::query_scalar::<_, i32>("SELECT 1")
                .fetch_one(&self.pool)
                .await
                .map(|_| ())
        };
        match tokio::time::timeout(timeout, query).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(DatabaseError::Readiness(error)),
            Err(_) => Err(DatabaseError::ReadinessTimeout),
        }
    }

    pub const fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }
}

#[derive(Debug, Error)]
pub enum DatabaseError {
    #[error("database URL is not valid for PostgreSQL")]
    InvalidUrl(#[source] sqlx::Error),
    #[error("pg_max_connections must be in 1..=1000 and pg_acquire_timeout_ms must be > 0")]
    InvalidPoolConfig,
    #[error("could not connect to PostgreSQL")]
    Connect(#[source] sqlx::Error),
    #[error("could not apply PostgreSQL migrations")]
    Migrate(#[source] sqlx::migrate::MigrateError),
    #[error("could not verify PostgreSQL migration state")]
    Verify(#[source] sqlx::Error),
    #[error(
        "PostgreSQL baseline is not adopted; explicitly set run_migrations = true in the TOML configuration"
    )]
    NotMigrated,
    #[error("PostgreSQL migration ledger does not match the required schema")]
    IncompatibleSchema,
    #[error("PostgreSQL readiness check timed out")]
    ReadinessTimeout,
    #[error("PostgreSQL readiness query failed")]
    Readiness(#[source] sqlx::Error),
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_PG_ACQUIRE_TIMEOUT, DEFAULT_PG_MAX_CONNECTIONS, DatabaseError,
        MAX_PG_MAX_CONNECTIONS, PgDatabase, PgPoolConfig,
    };
    use std::time::Duration;

    use secrecy::SecretString;

    #[test]
    fn pool_config_defaults_preserve_existing_pool_behavior() {
        let default = PgPoolConfig::default();
        assert_eq!(default.max_connections, 25);
        assert_eq!(default.max_connections, DEFAULT_PG_MAX_CONNECTIONS);
        assert_eq!(default.acquire_timeout, Duration::from_millis(30_000));
        assert_eq!(default.acquire_timeout, DEFAULT_PG_ACQUIRE_TIMEOUT);
    }

    #[test]
    fn pool_config_rejects_out_of_range_sizes_and_zero_timeout() {
        for invalid in [0, MAX_PG_MAX_CONNECTIONS + 1, u32::MAX] {
            assert!(matches!(
                PgPoolConfig::new(invalid, Duration::from_secs(1)),
                Err(DatabaseError::InvalidPoolConfig)
            ));
        }
        assert!(matches!(
            PgPoolConfig::new(10, Duration::ZERO),
            Err(DatabaseError::InvalidPoolConfig)
        ));
        assert!(PgPoolConfig::new(1, Duration::from_millis(1)).is_ok());
        assert!(PgPoolConfig::new(MAX_PG_MAX_CONNECTIONS, Duration::from_secs(60)).is_ok());
    }

    #[tokio::test]
    async fn connect_with_pool_rejects_invalid_url_without_network() {
        let result = PgDatabase::connect_with_pool(
            &SecretString::from("not-a-postgres-url"),
            PgPoolConfig::default(),
        )
        .await;
        assert!(matches!(result, Err(DatabaseError::InvalidUrl(_))));
    }
}
