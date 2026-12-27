//! Server-side composition wrapper around the shared process metrics sampler.

use dsh_connect_app::ProcessMetricsSource;
pub use dsh_connect_process_metrics::{
    PROCESS_METRICS_SAMPLE_INTERVAL, ProcessMetricsReading, ProcessMetricsSnapshot,
};

/// Capacity-1 latest-state reader implementing the Server app narrow read port.
#[derive(Clone)]
pub struct ProcessMetricsReader(dsh_connect_process_metrics::ProcessMetricsReader);

impl ProcessMetricsReader {
    pub fn is_closed(&self) -> bool {
        self.0.is_closed()
    }
}

impl ProcessMetricsSource for ProcessMetricsReader {
    fn current_metrics(&self) -> ProcessMetricsReading {
        self.0.current_metrics()
    }
}

/// Owner of the shared background sampler, retained by the Server `ApiRuntime`.
pub struct ProcessMetricsSamplerHandle {
    inner: dsh_connect_process_metrics::ProcessMetricsSamplerHandle,
}

impl ProcessMetricsSamplerHandle {
    pub fn reader(&self) -> ProcessMetricsReader {
        ProcessMetricsReader(self.inner.reader())
    }

    pub async fn shutdown(&self) {
        self.inner.shutdown().await;
    }

    pub fn current_metrics(&self) -> ProcessMetricsReading {
        self.inner.current_metrics()
    }
}

/// Starts the shared current-process sampler without changing Server composition.
pub fn spawn_process_metrics_sampler(
    shutdown: tokio_util::sync::CancellationToken,
) -> ProcessMetricsSamplerHandle {
    ProcessMetricsSamplerHandle {
        inner: dsh_connect_process_metrics::spawn_process_metrics_sampler(shutdown),
    }
}
