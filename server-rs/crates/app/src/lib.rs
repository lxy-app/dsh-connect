//! Application use cases and ports. No HTTP or SQL types cross this boundary.

mod health;

pub use health::{HealthReport, HealthService, HealthStatus};
