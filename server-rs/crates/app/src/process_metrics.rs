use std::{sync::Arc, time::Duration};
use time::OffsetDateTime;

/// Maximum age of the latest accepted server-side sample before metrics are unavailable.
pub const SYSTEM_METRICS_MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(15);

/// Immutable current-process resource snapshot produced by the background sampler.
///
/// Pure application data: no sysinfo, HTTP, or wire DTO types cross this boundary.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcessMetricsSnapshot {
    /// Wall-clock timestamp written by the sampler when this sample completed.
    pub sampled_at: OffsetDateTime,
    /// Current process start time reported by the OS.
    pub process_started_at: OffsetDateTime,
    /// Process CPU usage normalized to `0..=100`; `None` iff warming up.
    pub cpu_usage_percent: Option<f32>,
    /// Number of logical CPUs in the sampler `System` (`cpus().len()`), always >= 1.
    pub logical_cpu_count: usize,
    /// Resident set size in bytes (excluding swap).
    pub memory_rss_bytes: u64,
    /// Current process thread count, or `None` when unsupported on this platform.
    pub thread_count: Option<u64>,
    /// Monotonic milliseconds between completed sample points; `None` iff warming up.
    pub sample_window_ms: Option<u64>,
}

impl ProcessMetricsSnapshot {
    pub fn is_warming_up(&self) -> bool {
        self.cpu_usage_percent.is_none()
    }

    /// `floor(sampledAt - processStartedAt)` in whole seconds, clamped to >= 0.
    pub fn uptime_seconds(&self) -> u64 {
        u64::try_from((self.sampled_at - self.process_started_at).whole_seconds()).unwrap_or(0)
    }

    /// Wire invariants that must hold before a snapshot is serialized.
    pub fn is_consistent(&self) -> bool {
        if self.logical_cpu_count == 0 {
            return false;
        }
        match (self.cpu_usage_percent, self.sample_window_ms) {
            (None, None) => true,
            (Some(percent), Some(window_ms)) => {
                percent.is_finite() && (0.0..=100.0).contains(&percent) && window_ms >= 1
            }
            _ => false,
        }
    }
}

/// Health-aware read result for current-process metrics.
#[derive(Debug, Clone, PartialEq)]
pub enum ProcessMetricsReading {
    Available(ProcessMetricsSnapshot),
    Unavailable,
}

/// Narrow, non-blocking port for inbound adapters to read cached process metrics.
///
/// Implementations must never wait for the next sample, access PostgreSQL, or
/// trigger a fresh OS sample on the caller thread.
pub trait ProcessMetricsSource: Send + Sync {
    fn current_metrics(&self) -> ProcessMetricsReading;
}

impl<T: ProcessMetricsSource + ?Sized> ProcessMetricsSource for Arc<T> {
    fn current_metrics(&self) -> ProcessMetricsReading {
        (**self).current_metrics()
    }
}

#[cfg(test)]
mod tests {
    use time::{Duration as TimeDuration, OffsetDateTime};

    use super::{ProcessMetricsReading, ProcessMetricsSnapshot, ProcessMetricsSource};
    use std::sync::Arc;

    fn base_snapshot() -> ProcessMetricsSnapshot {
        let started = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("started");
        ProcessMetricsSnapshot {
            sampled_at: started + TimeDuration::milliseconds(5_900),
            process_started_at: started,
            cpu_usage_percent: Some(3.8),
            logical_cpu_count: 8,
            memory_rss_bytes: 90_602_291,
            thread_count: Some(16),
            sample_window_ms: Some(5_003),
        }
    }

    #[test]
    fn uptime_is_floor_of_wall_clock_difference_and_never_negative() {
        let mut snapshot = base_snapshot();
        assert_eq!(snapshot.uptime_seconds(), 5);

        snapshot.process_started_at = snapshot.sampled_at + TimeDuration::seconds(2);
        assert_eq!(snapshot.uptime_seconds(), 0);
    }

    #[test]
    fn consistency_enforces_warming_up_null_invariant_and_ranges() {
        let mut snapshot = base_snapshot();
        assert!(snapshot.is_consistent());

        snapshot.cpu_usage_percent = None;
        assert!(!snapshot.is_consistent());
        snapshot.sample_window_ms = None;
        assert!(snapshot.is_consistent());
        assert!(snapshot.is_warming_up());

        snapshot.thread_count = None;
        assert!(snapshot.is_consistent());

        snapshot.sample_window_ms = Some(5_000);
        assert!(!snapshot.is_consistent());
        snapshot.cpu_usage_percent = Some(0.0);
        assert!(snapshot.is_consistent());

        snapshot.cpu_usage_percent = Some(f32::NAN);
        assert!(!snapshot.is_consistent());
        snapshot.cpu_usage_percent = Some(f32::INFINITY);
        assert!(!snapshot.is_consistent());
        snapshot.cpu_usage_percent = Some(100.5);
        assert!(!snapshot.is_consistent());
        snapshot.cpu_usage_percent = Some(-0.1);
        assert!(!snapshot.is_consistent());

        snapshot.cpu_usage_percent = Some(10.0);
        snapshot.sample_window_ms = Some(0);
        assert!(!snapshot.is_consistent());
        snapshot.sample_window_ms = Some(1);
        snapshot.logical_cpu_count = 0;
        assert!(!snapshot.is_consistent());
    }

    struct StaticSource(ProcessMetricsReading);

    impl ProcessMetricsSource for StaticSource {
        fn current_metrics(&self) -> ProcessMetricsReading {
            self.0.clone()
        }
    }

    #[test]
    fn arc_of_source_implements_source_port() {
        let source: Arc<dyn ProcessMetricsSource> =
            Arc::new(StaticSource(ProcessMetricsReading::Unavailable));
        assert_eq!(source.current_metrics(), ProcessMetricsReading::Unavailable);
    }
}
