use std::sync::Arc;

use async_trait::async_trait;

use crate::process_metrics::ProcessMetricsSnapshot;

/// Single-instance Preview Worker process metrics and conversion slot counts.
///
/// `uptime_seconds` is derived from `process` (`uptime_seconds()`) at response
/// mapping time rather than duplicated here.
#[derive(Debug, Clone, PartialEq)]
pub struct PreviewWorkerMetricsSnapshot {
    pub process: ProcessMetricsSnapshot,
    pub worker_version: String,
    pub active_jobs: u64,
    pub queued_jobs: u64,
    pub max_concurrency: u64,
}

/// Application outcome for reading Preview Worker metrics.
///
/// - `Available`: Worker returned a validated `ok` / `warming_up` sample.
/// - `NotConfigured`: Server has no Worker URL/token; callers must not perform
///   any upstream HTTP request in this state.
/// - `Unsupported`: configured Worker answered 404 on `/internal/metrics`.
#[derive(Debug, Clone, PartialEq)]
pub enum PreviewWorkerMetricsOutcome {
    Available(PreviewWorkerMetricsSnapshot),
    NotConfigured,
    Unsupported,
}

/// Uniform failure for upstream auth, network, timeout, oversize, or invalid
/// payloads. Never carries upstream URLs, status text, bodies, or tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("preview worker metrics are unavailable")]
pub struct PreviewWorkerMetricsUnavailable;

/// Narrow port for reading Preview Worker process/job metrics across HTTP.
#[async_trait]
pub trait PreviewWorkerMetricsSource: Send + Sync {
    async fn load_preview_worker_metrics(
        &self,
    ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable>;
}

#[async_trait]
impl<T: PreviewWorkerMetricsSource + ?Sized> PreviewWorkerMetricsSource for Arc<T> {
    async fn load_preview_worker_metrics(
        &self,
    ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable> {
        (**self).load_preview_worker_metrics().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StaticSource;

    #[async_trait]
    impl PreviewWorkerMetricsSource for StaticSource {
        async fn load_preview_worker_metrics(
            &self,
        ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable> {
            Ok(PreviewWorkerMetricsOutcome::NotConfigured)
        }
    }

    #[tokio::test]
    async fn arc_of_source_implements_source_port() {
        let source: Arc<dyn PreviewWorkerMetricsSource> = Arc::new(StaticSource);
        assert_eq!(
            source.load_preview_worker_metrics().await,
            Ok(PreviewWorkerMetricsOutcome::NotConfigured)
        );
    }
}
