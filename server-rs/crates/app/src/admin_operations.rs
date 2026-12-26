use std::error::Error;

use async_trait::async_trait;
use thiserror::Error;
use time::OffsetDateTime;

/// One local calendar-day bucket in a prompt admission trend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptTrendDay {
    pub date: String,
    pub count: i64,
}

#[derive(Debug, Error)]
pub enum AdminOperationsError {
    #[error("invalid IANA time zone")]
    InvalidTimeZone,
    #[error("admin operations storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl AdminOperationsError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}

/// Narrow persistence and time-zone port for Admin prompt trend metrics.
#[async_trait]
pub trait AdminOperationsStore: Send + Sync {
    /// Validates the IANA `timezone` and returns exactly seven local calendar-day
    /// buckets `[today - 6 days, ..., today]` in that zone, oldest first.
    ///
    /// Counts deduplicate successful `session.prompt` completions by
    /// `(actor_user_id, request_id)` and bucket their `completed_at` timestamps.
    /// Invalid zones (including `Local` and empty strings) return
    /// [`AdminOperationsError::InvalidTimeZone`] before any SQL or RPC runs.
    async fn prompt_trend(
        &self,
        timezone: &str,
        now: OffsetDateTime,
    ) -> Result<Vec<PromptTrendDay>, AdminOperationsError>;
}
