use std::time::{Duration, Instant};

/// Maximum age of an accepted snapshot before reads become unavailable.
pub const PROCESS_METRICS_MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(15);

/// Immutable current-process resource snapshot produced by the background sampler.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcessMetricsSnapshot {
    pub sampled_at: OffsetDateTime,
    pub process_started_at: OffsetDateTime,
    pub cpu_usage_percent: Option<f32>,
    pub logical_cpu_count: usize,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
    pub sample_window_ms: Option<u64>,
}

impl ProcessMetricsSnapshot {
    pub fn is_warming_up(&self) -> bool {
        self.cpu_usage_percent.is_none()
    }

    pub fn uptime_seconds(&self) -> u64 {
        u64::try_from((self.sampled_at - self.process_started_at).whole_seconds()).unwrap_or(0)
    }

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
use sysinfo::{CpuRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use time::OffsetDateTime;
use tokio::{
    sync::watch,
    task::{AbortHandle, JoinHandle},
    time::MissedTickBehavior,
};
use tokio_util::sync::CancellationToken;

/// Fixed background sampling period (5s). Must stay above `MINIMUM_CPU_UPDATE_INTERVAL`.
pub const PROCESS_METRICS_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

const _: () = assert!(
    PROCESS_METRICS_SAMPLE_INTERVAL.as_millis() > sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.as_millis(),
    "process metrics sampling interval must exceed sysinfo MINIMUM_CPU_UPDATE_INTERVAL"
);

/// Whitelisted failure categories used for logs; never carries OS strings or paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleFailureKind {
    ProcessNotFound,
    CpuCountZero,
    CpuNotFinite,
    WindowTooShort,
    TimestampOutOfRange,
}

impl SampleFailureKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ProcessNotFound => "process_not_found",
            Self::CpuCountZero => "cpu_count_zero",
            Self::CpuNotFinite => "cpu_not_finite",
            Self::WindowTooShort => "window_too_short",
            Self::TimestampOutOfRange => "timestamp_out_of_range",
        }
    }
}

/// Raw counters collected during one sampling pass before window normalization.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawProcessSample {
    pub logical_cpu_count: usize,
    /// `Process::cpu_usage()` single-core-scale percentage (may exceed 100 before normalization).
    pub process_cpu_usage: f32,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
    pub process_started_at: OffsetDateTime,
    pub sampled_at: OffsetDateTime,
}

/// Builds an immutable snapshot from raw counters and the monotonic completion clock.
///
/// - `previous_sample_mono == None` yields the first accepted (`warming_up`) baseline:
///   `cpu_usage_percent` and `sample_window_ms` are both `None`.
/// - Later samples compute `sampleWindowMs` from the `Instant` delta between completed
///   sample points (must be >= 1 ms) and clamp `process_cpu_usage / logical_cpu_count`
///   into `0..=100` after checking `is_finite()` and non-zero denominator.
pub fn build_process_snapshot(
    previous_sample_mono: Option<Instant>,
    completed_mono: Instant,
    sample: RawProcessSample,
) -> Result<ProcessMetricsSnapshot, SampleFailureKind> {
    if sample.logical_cpu_count == 0 {
        return Err(SampleFailureKind::CpuCountZero);
    }
    let (cpu_usage_percent, sample_window_ms) = match previous_sample_mono {
        None => (None, None),
        Some(previous_mono) => {
            let elapsed = completed_mono.saturating_duration_since(previous_mono);
            let window_ms = u64::try_from(elapsed.as_millis())
                .map_err(|_| SampleFailureKind::WindowTooShort)?;
            if window_ms < 1 {
                return Err(SampleFailureKind::WindowTooShort);
            }
            if !sample.process_cpu_usage.is_finite() {
                return Err(SampleFailureKind::CpuNotFinite);
            }
            let normalized = sample.process_cpu_usage / sample.logical_cpu_count as f32;
            if !normalized.is_finite() {
                return Err(SampleFailureKind::CpuNotFinite);
            }
            (Some(normalized.clamp(0.0, 100.0)), Some(window_ms))
        }
    };

    Ok(ProcessMetricsSnapshot {
        sampled_at: sample.sampled_at,
        process_started_at: sample.process_started_at,
        cpu_usage_percent,
        logical_cpu_count: sample.logical_cpu_count,
        memory_rss_bytes: sample.memory_rss_bytes,
        thread_count: sample.thread_count,
        sample_window_ms,
    })
}

/// Latest sampler health state published through the capacity-1 `watch` channel.
///
/// Only the sampler task mutates and publishes this value; readers never lock a mutex
/// or wait for sampling. `latest`/`sampled_mono` retain the last accepted snapshot for
/// diagnostics, but `evaluate_at` never serves it while a failure is active.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SamplerState {
    pub latest: Option<ProcessMetricsSnapshot>,
    pub sampled_mono: Option<Instant>,
    pub last_sample_failed: bool,
    pub terminated: bool,
    pub consecutive_failures: u32,
}

impl SamplerState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records an accepted snapshot and returns `true` iff recovering from a failure.
    pub fn record_success(
        &mut self,
        snapshot: ProcessMetricsSnapshot,
        sampled_mono: Instant,
    ) -> bool {
        let recovered = self.last_sample_failed;
        self.latest = Some(snapshot);
        self.sampled_mono = Some(sampled_mono);
        self.last_sample_failed = false;
        self.consecutive_failures = 0;
        recovered
    }

    /// Marks the latest sample as failed and returns the consecutive failure count.
    pub fn record_failure(&mut self) -> u32 {
        self.last_sample_failed = true;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.consecutive_failures
    }

    pub fn mark_terminated(&mut self) {
        self.terminated = true;
    }

    /// Pure health evaluation against an injected monotonic `now` (for fake-clock tests).
    ///
    /// Returns `Unavailable` when terminated/shutting down, latest sample failed, no
    /// snapshot exists, or snapshot age exceeds `PROCESS_METRICS_MAX_SNAPSHOT_AGE` (>15s).
    pub fn evaluate_at(&self, now: Instant) -> ProcessMetricsReading {
        if self.terminated || self.last_sample_failed {
            return ProcessMetricsReading::Unavailable;
        }
        let (Some(snapshot), Some(sampled_mono)) = (&self.latest, self.sampled_mono) else {
            return ProcessMetricsReading::Unavailable;
        };
        if now.saturating_duration_since(sampled_mono) > PROCESS_METRICS_MAX_SNAPSHOT_AGE {
            return ProcessMetricsReading::Unavailable;
        }
        ProcessMetricsReading::Available(snapshot.clone())
    }
}

/// Capacity-1 latest-state reader implementing the app narrow read port.
#[derive(Clone)]
pub struct ProcessMetricsReader {
    rx: watch::Receiver<SamplerState>,
}

impl ProcessMetricsReader {
    /// Returns a reader backed by a closed channel, useful for explicit no-metrics construction.
    pub fn unavailable() -> Self {
        let (tx, rx) = watch::channel(SamplerState::new());
        drop(tx);
        Self { rx }
    }

    /// Whether the sampler task has dropped its publisher handle.
    pub fn is_closed(&self) -> bool {
        self.rx.is_closed()
    }
}

impl ProcessMetricsReader {
    pub fn current_metrics(&self) -> ProcessMetricsReading {
        if self.rx.is_closed() {
            return ProcessMetricsReading::Unavailable;
        }
        self.rx.borrow().evaluate_at(Instant::now())
    }
}

/// Owner of the background process metrics task, held in `main`'s `ApiRuntime`.
///
/// - Created with a parent `CancellationToken` (the server main `shutdown` token); it
///   listens on a child token so `shutdown()` stops only this sampler.
/// - `Drop` cancels and aborts the task so it can never outlive its owner.
/// - `shutdown(&self)` is safe to wrap in `main`'s
///   `run_bounded(deadline, "process metrics sampler", handle.shutdown())`.
pub struct ProcessMetricsSamplerHandle {
    cancel: CancellationToken,
    abort_handle: AbortHandle,
    task: tokio::sync::Mutex<Option<JoinHandle<()>>>,
    reader: ProcessMetricsReader,
}

impl ProcessMetricsSamplerHandle {
    pub fn reader(&self) -> ProcessMetricsReader {
        self.reader.clone()
    }

    /// Cancels the sampler and waits for task exit (bounded by the caller's `run_bounded`).
    pub async fn shutdown(&self) {
        self.cancel.cancel();
        let mut task_slot = self.task.lock().await;
        if let Some(task) = task_slot.take()
            && let Err(error) = task.await
            && !error.is_cancelled()
        {
            tracing::warn!(
                failure_kind = "task_join",
                consecutive_failures = 1_u32,
                "process metrics sampler task exited abnormally"
            );
        }
    }
}

impl ProcessMetricsSamplerHandle {
    pub fn current_metrics(&self) -> ProcessMetricsReading {
        self.reader.current_metrics()
    }
}

impl Drop for ProcessMetricsSamplerHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.abort_handle.abort();
    }
}

/// Spawns the managed process metrics sampler using one long-lived `System`.
///
/// The first published sample establishes the CPU window baseline (`warming_up`) and
/// completes immediately; subsequent samples run every 5s with `MissedTickBehavior::Skip`.
pub fn spawn_process_metrics_sampler(shutdown: CancellationToken) -> ProcessMetricsSamplerHandle {
    let cancel = shutdown.child_token();
    let (tx, rx) = watch::channel(SamplerState::new());
    let reader = ProcessMetricsReader { rx };
    let task_cancel = cancel.clone();
    let join = tokio::spawn(async move {
        run_sampler(task_cancel, tx).await;
    });
    let abort_handle = join.abort_handle();
    ProcessMetricsSamplerHandle {
        cancel,
        abort_handle,
        task: tokio::sync::Mutex::new(Some(join)),
        reader,
    }
}

fn process_refresh_kind() -> ProcessRefreshKind {
    // `UpdateKind` defaults to `Never`: cmd, environ, cwd, root and exe are never read.
    ProcessRefreshKind::nothing()
        .with_cpu()
        .with_memory()
        .with_tasks()
}

struct SysinfoProcessSource {
    system: System,
    pid: Pid,
    previous_sample_mono: Option<Instant>,
}

impl SysinfoProcessSource {
    fn new() -> Self {
        let pid = Pid::from_u32(std::process::id());
        let mut system = System::new();
        // Initialize CPU list and first system CPU baseline on this single System.
        system.refresh_cpu_list(CpuRefreshKind::nothing().with_cpu_usage());
        // Establish the current PID's initial CPU baseline before the first published window.
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            false,
            process_refresh_kind(),
        );
        Self {
            system,
            pid,
            previous_sample_mono: None,
        }
    }

    fn sample_once(&mut self) -> Result<(ProcessMetricsSnapshot, Instant), SampleFailureKind> {
        self.system.refresh_cpu_usage();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[self.pid]),
            false,
            process_refresh_kind(),
        );
        // Denominator and reported `logicalCpuCount` are read from the same `cpus().len()`.
        let logical_cpu_count = self.system.cpus().len();
        let Some(process) = self.system.process(self.pid) else {
            return Err(SampleFailureKind::ProcessNotFound);
        };
        let started_secs = i64::try_from(process.start_time())
            .map_err(|_| SampleFailureKind::TimestampOutOfRange)?;
        let process_started_at = OffsetDateTime::from_unix_timestamp(started_secs)
            .map_err(|_| SampleFailureKind::TimestampOutOfRange)?;
        // sysinfo 0.34.2 `tasks()` excludes the main thread (tid == pid) and is populated
        // only on Linux/Android; adding 1 yields total OS thread count on those platforms.
        let thread_count = process.tasks().map(|tasks| {
            u64::try_from(tasks.len())
                .unwrap_or(u64::MAX - 1)
                .saturating_add(1)
        });
        // `Process::memory()` in sysinfo 0.34.2 is resident set size in bytes.
        let memory_rss_bytes = process.memory();
        let process_cpu_usage = process.cpu_usage();
        let completed_mono = Instant::now();
        let sampled_at = OffsetDateTime::now_utc();

        let snapshot = build_process_snapshot(
            self.previous_sample_mono,
            completed_mono,
            RawProcessSample {
                logical_cpu_count,
                process_cpu_usage,
                memory_rss_bytes,
                thread_count,
                process_started_at,
                sampled_at,
            },
        )?;
        self.previous_sample_mono = Some(completed_mono);
        Ok((snapshot, completed_mono))
    }
}

/// Marks `SamplerState.terminated = true` on normal exit, cancellation, or panic unwind.
struct TerminationGuard {
    tx: watch::Sender<SamplerState>,
}

impl Drop for TerminationGuard {
    fn drop(&mut self) {
        self.tx.send_modify(SamplerState::mark_terminated);
    }
}

async fn run_sampler(shutdown: CancellationToken, tx: watch::Sender<SamplerState>) {
    let mut state = SamplerState::new();
    let _termination_guard = TerminationGuard { tx: tx.clone() };
    let mut source = SysinfoProcessSource::new();
    let mut ticker = tokio::time::interval(PROCESS_METRICS_SAMPLE_INTERVAL);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            _ = ticker.tick() => {
                match source.sample_once() {
                    Ok((snapshot, completed_mono)) => {
                        let previous_consecutive_failures = state.consecutive_failures;
                        let recovered = state.record_success(snapshot, completed_mono);
                        tx.send_replace(state.clone());
                        if recovered {
                            tracing::info!(
                                previous_consecutive_failures,
                                "process metrics sampling recovered"
                            );
                        }
                    }
                    Err(kind) => {
                        let consecutive_failures = state.record_failure();
                        tx.send_replace(state.clone());
                        // WARN once on transition into failure; INFO once on recovery; no
                        // per-tick INFO on healthy samples and no repeated WARN spam.
                        if consecutive_failures == 1 {
                            tracing::warn!(
                                failure_kind = kind.as_str(),
                                consecutive_failures,
                                "process metrics sampling failed"
                            );
                        }
                    }
                }
            }
        }
    }

    state.mark_terminated();
    tx.send_replace(state);
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use crate::{PROCESS_METRICS_MAX_SNAPSHOT_AGE, ProcessMetricsReading};
    use time::OffsetDateTime;
    use tokio_util::sync::CancellationToken;

    use super::{
        PROCESS_METRICS_SAMPLE_INTERVAL, RawProcessSample, SampleFailureKind, SamplerState,
        SysinfoProcessSource, build_process_snapshot, spawn_process_metrics_sampler,
    };

    fn raw_sample(cpu: f32, cpus: usize) -> RawProcessSample {
        let started = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("started");
        RawProcessSample {
            logical_cpu_count: cpus,
            process_cpu_usage: cpu,
            memory_rss_bytes: 90_177_536,
            thread_count: Some(16),
            process_started_at: started,
            sampled_at: started + time::Duration::seconds(10),
        }
    }

    #[test]
    fn sampling_interval_exceeds_sysinfo_minimum() {
        assert!(PROCESS_METRICS_SAMPLE_INTERVAL > sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
        assert_eq!(PROCESS_METRICS_SAMPLE_INTERVAL, Duration::from_secs(5));
    }

    #[test]
    fn first_sample_is_warming_up_and_next_sample_uses_measured_window_and_formula() {
        let t0 = Instant::now();
        let warming = build_process_snapshot(None, t0, raw_sample(42.0, 8)).expect("warming_up");
        assert!(warming.is_warming_up());
        assert_eq!(warming.cpu_usage_percent, None);
        assert_eq!(warming.sample_window_ms, None);
        assert_eq!(warming.logical_cpu_count, 8);
        assert_eq!(warming.memory_rss_bytes, 90_177_536);
        assert_eq!(warming.uptime_seconds(), 10);
        assert!(warming.is_consistent());

        let next_mono = t0 + Duration::from_millis(5003);
        let ok = build_process_snapshot(Some(t0), next_mono, raw_sample(30.4, 8)).expect("ok");
        assert!(!ok.is_warming_up());
        assert_eq!(ok.cpu_usage_percent, Some(30.4_f32 / 8.0));
        assert_eq!(ok.sample_window_ms, Some(5003));
        assert_eq!(ok.logical_cpu_count, 8);
        assert!(ok.is_consistent());

        let high =
            build_process_snapshot(Some(t0), next_mono, raw_sample(1600.0, 8)).expect("high");
        assert_eq!(high.cpu_usage_percent, Some(100.0));
        let negative =
            build_process_snapshot(Some(t0), next_mono, raw_sample(-4.0, 8)).expect("neg");
        assert_eq!(negative.cpu_usage_percent, Some(0.0));
    }

    #[test]
    fn thread_count_none_does_not_affect_snapshot_status() {
        let mut raw = raw_sample(12.0, 4);
        raw.thread_count = None;
        let t0 = Instant::now();
        let ok = build_process_snapshot(Some(t0 - Duration::from_secs(5)), t0, raw).expect("ok");
        assert_eq!(ok.thread_count, None);
        assert!(!ok.is_warming_up());
        assert!(ok.is_consistent());
    }

    #[test]
    fn zero_denominator_non_finite_cpu_and_sub_millisecond_windows_fail_closed() {
        let t0 = Instant::now();
        assert_eq!(
            build_process_snapshot(None, t0, raw_sample(10.0, 0)),
            Err(SampleFailureKind::CpuCountZero)
        );
        assert_eq!(
            build_process_snapshot(Some(t0), t0 + Duration::from_secs(5), raw_sample(10.0, 0)),
            Err(SampleFailureKind::CpuCountZero)
        );
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(
                build_process_snapshot(Some(t0), t0 + Duration::from_secs(5), raw_sample(bad, 8)),
                Err(SampleFailureKind::CpuNotFinite)
            );
        }
        assert_eq!(
            build_process_snapshot(Some(t0), t0, raw_sample(10.0, 8)),
            Err(SampleFailureKind::WindowTooShort)
        );
        assert_eq!(
            build_process_snapshot(
                Some(t0),
                t0 + Duration::from_micros(999),
                raw_sample(10.0, 8)
            ),
            Err(SampleFailureKind::WindowTooShort)
        );
        let one_ms =
            build_process_snapshot(Some(t0), t0 + Duration::from_millis(1), raw_sample(10.0, 8))
                .expect("1ms window");
        assert_eq!(one_ms.sample_window_ms, Some(1));
    }

    #[test]
    fn sampler_state_maps_latest_failure_stale_over_15s_and_termination_to_unavailable() {
        let t0 = Instant::now();
        let mut state = SamplerState::new();
        assert_eq!(state.evaluate_at(t0), ProcessMetricsReading::Unavailable);

        let warming = build_process_snapshot(None, t0, raw_sample(1.0, 4)).expect("warming");
        assert!(!state.record_success(warming.clone(), t0));
        assert_eq!(
            state.evaluate_at(t0 + PROCESS_METRICS_MAX_SNAPSHOT_AGE),
            ProcessMetricsReading::Available(warming.clone())
        );
        assert_eq!(
            state.evaluate_at(t0 + PROCESS_METRICS_MAX_SNAPSHOT_AGE + Duration::from_millis(1)),
            ProcessMetricsReading::Unavailable
        );

        assert_eq!(state.record_failure(), 1);
        assert_eq!(state.record_failure(), 2);
        assert_eq!(state.evaluate_at(t0), ProcessMetricsReading::Unavailable);
        assert!(
            state.latest.is_some(),
            "last good snapshot retained for diagnostics only"
        );

        let ok = build_process_snapshot(Some(t0), t0 + Duration::from_secs(20), raw_sample(8.0, 4))
            .expect("ok");
        assert!(state.record_success(ok.clone(), t0 + Duration::from_secs(20)));
        assert_eq!(state.consecutive_failures, 0);
        assert_eq!(
            state.evaluate_at(t0 + Duration::from_secs(20)),
            ProcessMetricsReading::Available(ok)
        );

        state.mark_terminated();
        assert_eq!(
            state.evaluate_at(t0 + Duration::from_secs(20)),
            ProcessMetricsReading::Unavailable
        );
    }

    #[tokio::test]
    async fn sysinfo_source_samples_current_process_with_shared_system_cpu_count() {
        let mut source = SysinfoProcessSource::new();
        let (first, _) = source.sample_once().expect("first sample");
        assert!(first.is_warming_up());
        assert!(first.logical_cpu_count > 0);
        assert!(first.memory_rss_bytes > 0);
        assert!(first.is_consistent());
        assert!(first.process_started_at <= first.sampled_at);
        if let Some(threads) = first.thread_count {
            assert!(threads >= 1);
        }
        #[cfg(target_os = "linux")]
        assert!(first.thread_count.is_some_and(|count| count >= 1));

        tokio::time::sleep(Duration::from_millis(50)).await;
        let (second, _) = source.sample_once().expect("second sample");
        assert_eq!(second.logical_cpu_count, first.logical_cpu_count);
        let percent = second.cpu_usage_percent.expect("window formed");
        assert!(percent.is_finite() && (0.0..=100.0).contains(&percent));
        assert!(second.sample_window_ms.is_some_and(|ms| ms >= 50));
        assert!(second.memory_rss_bytes > 0);
        assert!(second.is_consistent());
    }

    async fn wait_until_unavailable(reader: &super::ProcessMetricsReader) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if reader.current_metrics() == ProcessMetricsReading::Unavailable {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("reader became unavailable before timeout");
    }

    #[tokio::test]
    async fn spawned_sampler_publishes_warming_up_and_shuts_down_without_cancelling_parent() {
        let parent = CancellationToken::new();
        let handle = spawn_process_metrics_sampler(parent.clone());
        let reader = handle.reader();

        let first_available = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let ProcessMetricsReading::Available(snapshot) = reader.current_metrics() {
                    break snapshot;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("first snapshot published");
        assert!(first_available.is_warming_up());
        assert!(first_available.logical_cpu_count > 0);

        tokio::time::timeout(Duration::from_secs(2), handle.shutdown())
            .await
            .expect("bounded handle shutdown");
        tokio::time::timeout(Duration::from_secs(1), handle.shutdown())
            .await
            .expect("idempotent second shutdown");
        assert!(
            !parent.is_cancelled(),
            "child shutdown must not cancel main token"
        );
        assert_eq!(reader.current_metrics(), ProcessMetricsReading::Unavailable);
        assert!(reader.is_closed());
    }

    #[tokio::test]
    async fn parent_token_cancellation_and_owner_drop_both_stop_sampling() {
        let parent = CancellationToken::new();
        let handle = spawn_process_metrics_sampler(parent.clone());
        let reader = handle.reader();
        parent.cancel();
        wait_until_unavailable(&reader).await;
        handle.shutdown().await;

        let parent2 = CancellationToken::new();
        let reader2 = {
            let handle2 = spawn_process_metrics_sampler(parent2);
            handle2.reader()
        };
        wait_until_unavailable(&reader2).await;
        wait_until_closed(&reader2).await;
    }

    async fn wait_until_closed(reader: &super::ProcessMetricsReader) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !reader.is_closed() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("watch channel closed after sender dropped");
    }

    #[tokio::test]
    async fn panic_in_sampler_future_still_marks_terminated_via_guard() {
        let (tx, rx) = tokio::sync::watch::channel(SamplerState::new());
        let reader = super::ProcessMetricsReader { rx };
        let join = tokio::spawn(async move {
            let _guard = super::TerminationGuard { tx: tx.clone() };
            panic!("simulated sampler panic");
        });
        let join_err = join.await.expect_err("task must panic");
        assert!(join_err.is_panic());
        assert_eq!(reader.current_metrics(), ProcessMetricsReading::Unavailable);
        assert!(reader.is_closed());
    }
}
