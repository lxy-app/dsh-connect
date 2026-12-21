use std::error::Error;

use thiserror::Error;
use tracing_subscriber::EnvFilter;

pub fn init_tracing() -> Result<(), TelemetryError> {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init()
        .map_err(TelemetryError::Init)
}

#[derive(Debug, Error)]
pub enum TelemetryError {
    #[error("could not initialize tracing")]
    Init(#[source] Box<dyn Error + Send + Sync>),
}
