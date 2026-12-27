use serde::{Deserialize, Serialize};

/// Sampling state of a Preview Worker metrics snapshot (`GET /internal/metrics`
/// on Worker, full branch of `GET /v1/admin/preview-worker/metrics` on Server).
///
/// Only describes CPU sample readiness, not conversion success rate or overall
/// service health. Sampling failures and stale snapshots use error responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewWorkerMetricsStatus {
    Ok,
    WarmingUp,
}

/// Full Preview Worker process and job metrics payload.
///
/// Invariants:
/// - `status` is `warming_up` iff `cpuUsagePercent` is `null`, and then
///   `sampleWindowMs` is also `null`; `threadCount` may be `null` on platforms
///   without thread counting without changing `status`.
/// - `activeJobs <= maxConcurrency` and `maxConcurrency >= 1`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWorkerMetrics {
    pub status: PreviewWorkerMetricsStatus,
    pub worker_version: String,
    pub sampled_at: String,
    pub process_started_at: String,
    pub uptime_seconds: u64,
    pub cpu_usage_percent: Option<f32>,
    pub logical_cpu_count: usize,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
    pub sample_window_ms: Option<u64>,
    pub active_jobs: u64,
    pub queued_jobs: u64,
    pub max_concurrency: u64,
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{PreviewWorkerMetrics, PreviewWorkerMetricsStatus};

    #[test]
    fn status_serializes_and_deserializes_snake_case() {
        assert_eq!(
            serde_json::to_value(PreviewWorkerMetricsStatus::Ok).expect("serialize ok"),
            "ok"
        );
        assert_eq!(
            serde_json::to_value(PreviewWorkerMetricsStatus::WarmingUp)
                .expect("serialize warming_up"),
            "warming_up"
        );
        assert_eq!(
            serde_json::from_value::<PreviewWorkerMetricsStatus>(json!("ok"))
                .expect("deserialize ok"),
            PreviewWorkerMetricsStatus::Ok
        );
        assert_eq!(
            serde_json::from_value::<PreviewWorkerMetricsStatus>(json!("warming_up"))
                .expect("deserialize warming_up"),
            PreviewWorkerMetricsStatus::WarmingUp
        );
        assert!(serde_json::from_value::<PreviewWorkerMetricsStatus>(json!("Ok")).is_err());
        assert!(
            serde_json::from_value::<PreviewWorkerMetricsStatus>(json!("unavailable")).is_err()
        );
    }

    #[test]
    fn metrics_roundtrip_uses_camel_case_and_emits_nullable_fields() {
        let dto = PreviewWorkerMetrics {
            status: PreviewWorkerMetricsStatus::WarmingUp,
            worker_version: "0.4.1".to_owned(),
            sampled_at: "2026-12-27T04:34:08Z".to_owned(),
            process_started_at: "2026-12-27T04:34:03Z".to_owned(),
            uptime_seconds: 5,
            cpu_usage_percent: None,
            logical_cpu_count: 8,
            memory_rss_bytes: 90_177_536,
            thread_count: None,
            sample_window_ms: None,
            active_jobs: 1,
            queued_jobs: 0,
            max_concurrency: 2,
        };
        let value = serde_json::to_value(&dto).expect("serialize dto");
        assert_eq!(
            value,
            json!({
                "status": "warming_up",
                "workerVersion": "0.4.1",
                "sampledAt": "2026-12-27T04:34:08Z",
                "processStartedAt": "2026-12-27T04:34:03Z",
                "uptimeSeconds": 5,
                "cpuUsagePercent": null,
                "logicalCpuCount": 8,
                "memoryRssBytes": 90177536,
                "threadCount": null,
                "sampleWindowMs": null,
                "activeJobs": 1,
                "queuedJobs": 0,
                "maxConcurrency": 2,
            })
        );
        assert_eq!(value.as_object().expect("object").len(), 13);

        let decoded: PreviewWorkerMetrics = serde_json::from_value(value).expect("deserialize dto");
        assert_eq!(decoded, dto);

        let mut ok = dto.clone();
        ok.status = PreviewWorkerMetricsStatus::Ok;
        ok.cpu_usage_percent = Some(6.4);
        ok.sample_window_ms = Some(5_002);
        let encoded = serde_json::to_string(&ok).expect("serialize ok dto");
        assert!(encoded.contains("\"cpuUsagePercent\":6.4"), "{encoded}");
        let decoded_ok: PreviewWorkerMetrics =
            serde_json::from_str(&encoded).expect("deserialize ok dto");
        assert_eq!(decoded_ok, ok);
    }

    #[test]
    fn status_field_rejects_unknown_values() {
        let mut value: Value = json!({
            "status": "degraded",
            "workerVersion": "0.4.1",
            "sampledAt": "2026-12-27T04:34:08Z",
            "processStartedAt": "2026-12-27T04:34:03Z",
            "uptimeSeconds": 5,
            "cpuUsagePercent": null,
            "logicalCpuCount": 8,
            "memoryRssBytes": 90177536,
            "threadCount": 4,
            "sampleWindowMs": null,
            "activeJobs": 0,
            "queuedJobs": 0,
            "maxConcurrency": 2,
        });
        assert!(serde_json::from_value::<PreviewWorkerMetrics>(value.clone()).is_err());
        value["status"] = json!("warming_up");
        assert!(serde_json::from_value::<PreviewWorkerMetrics>(value).is_ok());
    }
}
