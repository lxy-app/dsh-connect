use std::{
    env, process,
    str::FromStr,
    sync::atomic::{AtomicU64, Ordering},
};

use dsh_connect_infrastructure::postgres::PgDatabase;
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

#[cfg(unix)]
#[allow(dead_code)] // Shared by `durable_recovery`, `go_differential` and other test targets.
pub mod durable_recovery;

static NEXT_DATABASE: AtomicU64 = AtomicU64::new(1);

pub fn configured_postgres() -> Option<PgConnectOptions> {
    let url = match env::var("DSH_CONNECT_TEST_DATABASE_URL") {
        Ok(url) if url.trim().is_empty() => {
            if env::var("DSH_CONNECT_REQUIRE_PG").as_deref() == Ok("1") {
                panic!(
                    "DSH_CONNECT_TEST_DATABASE_URL must not be empty when DSH_CONNECT_REQUIRE_PG=1"
                );
            }
            eprintln!(
                "PostgreSQL 18 integration test skipped; DSH_CONNECT_TEST_DATABASE_URL is empty"
            );
            return None;
        }
        Ok(url) => url,
        Err(error) if env::var("DSH_CONNECT_REQUIRE_PG").as_deref() == Ok("1") => {
            panic!(
                "DSH_CONNECT_TEST_DATABASE_URL is required when DSH_CONNECT_REQUIRE_PG=1: {error}"
            )
        }
        Err(_) => {
            eprintln!(
                "PostgreSQL 18 integration test skipped; set DSH_CONNECT_TEST_DATABASE_URL to run it"
            );
            return None;
        }
    };
    Some(PgConnectOptions::from_str(&url).expect("valid PostgreSQL test URL"))
}

pub struct TestDatabase {
    admin: PgPool,
    name: String,
    options: PgConnectOptions,
}

impl TestDatabase {
    #[allow(dead_code)] // Only the process-level differential suite needs URL reconstruction.
    pub fn database_url(&self) -> String {
        let configured = env::var("DSH_CONNECT_TEST_DATABASE_URL").expect("configured base URL");
        let mut url = url::Url::parse(&configured).expect("base URL");
        url.set_path(&self.name);
        url.into()
    }

    pub async fn create(base: &PgConnectOptions) -> Self {
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(base.clone().database("postgres"))
            .await
            .expect("connect to PostgreSQL administration database");
        let sequence = NEXT_DATABASE.fetch_add(1, Ordering::Relaxed);
        let name = format!("dshc_rs_test_{}_{}", process::id(), sequence);
        sqlx::query(&format!("CREATE DATABASE {name}"))
            .execute(&admin)
            .await
            .expect("create isolated integration test database");
        Self {
            admin,
            options: base.clone().database(&name),
            name,
        }
    }

    pub async fn connect(&self) -> PgDatabase {
        PgDatabase::connect_with(self.options.clone())
            .await
            .expect("connect to isolated integration test database")
    }

    pub async fn cleanup(self) {
        sqlx::query(&format!("DROP DATABASE {} WITH (FORCE)", self.name))
            .execute(&self.admin)
            .await
            .expect("drop isolated integration test database");
        self.admin.close().await;
    }
}
