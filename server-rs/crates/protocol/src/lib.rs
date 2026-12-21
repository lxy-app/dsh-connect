//! Stable wire contracts owned by the repository's versioned protocol files.

use serde::Serialize;

/// Current WebSocket and REST error-envelope version.
pub const VERSION_V1: u32 = 1;

/// Process-local health response. This is not part of the public v1 API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HealthResponse {
    pub status: String,
}

impl HealthResponse {
    pub fn new(status: impl Into<String>) -> Self {
        Self {
            status: status.into(),
        }
    }
}
