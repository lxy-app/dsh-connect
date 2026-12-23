use std::{borrow::Cow, str::FromStr, time::Duration};

use secrecy::{ExposeSecret, SecretString};
use sqlx::{
    PgPool,
    migrate::{Migration, MigrationType, Migrator},
    postgres::{PgConnectOptions, PgPoolOptions},
};
use thiserror::Error;

pub const BASELINE_VERSION: i64 = 202_612_210_001;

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
        let pool = PgPoolOptions::new()
            .max_connections(25)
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
            migrations: Cow::Owned(vec![Migration::new(
                BASELINE_VERSION,
                "ent_baseline".into(),
                MigrationType::Simple,
                include_str!("../../../migrations/202612210001_ent_baseline.sql").into(),
                false,
            )]),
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
        let version = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM _sqlx_migrations WHERE version = $1",
        )
        .bind(BASELINE_VERSION)
        .fetch_one(&self.pool)
        .await
        .map_err(DatabaseError::Verify)?;
        if version != 1 {
            return Err(DatabaseError::NotMigrated);
        }
        let compatible = sqlx::query_scalar::<_, bool>(
            "SELECT to_regclass('public.devices') IS NOT NULL
                AND to_regclass('public.users') IS NOT NULL
                AND to_regclass('public.mobile_devices') IS NOT NULL
                AND to_regclass('public.idempotency_records') IS NOT NULL
                AND to_regclass('public.access_policies') IS NOT NULL",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(DatabaseError::Verify)?;
        if !compatible {
            return Err(DatabaseError::IncompatibleSchema);
        }
        Ok(())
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
}
