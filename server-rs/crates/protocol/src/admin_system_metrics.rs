use serde::Serialize;

/// Snapshot state returned by `GET /v1/admin/system-metrics`.
///
/// Sampling failures, terminated samplers, and stale snapshots use the v1 error
/// envelope (`503 metrics_unavailable`) instead of this DTO.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum AdminSystemMetricsStatus {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "warming_up")]
    WarmingUp,
}

/// Bare JSON response for `GET /v1/admin/system-metrics` (Rust Server extension).
///
/// All nine fields are always serialized (`None` becomes JSON `null`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminSystemMetrics {
    pub status: AdminSystemMetricsStatus,
    pub sampled_at: String,
    pub sample_window_ms: Option<u64>,
    pub process_started_at: String,
    pub uptime_seconds: u64,
    pub cpu_usage_percent: Option<f32>,
    pub logical_cpu_count: usize,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{AdminSystemMetrics, AdminSystemMetricsStatus};

    #[test]
    fn ok_snapshot_serializes_all_nine_fields_as_bare_camel_case_json() {
        let dto = AdminSystemMetrics {
            status: AdminSystemMetricsStatus::Ok,
            sampled_at: "2026-12-27T04:34:08Z".to_owned(),
            sample_window_ms: Some(5003),
            process_started_at: "2026-12-21T00:16:42Z".to_owned(),
            uptime_seconds: 533_846,
            cpu_usage_percent: Some(3.8),
            logical_cpu_count: 8,
            memory_rss_bytes: 90_602_291,
            thread_count: Some(16),
        };
        let encoded = serde_json::to_string(&dto).expect("serialize dto");
        let value: Value = serde_json::from_str(&encoded).expect("parse wire json");
        assert_eq!(
            value,
            json!({
                "status": "ok",
                "sampledAt": "2026-12-27T04:34:08Z",
                "sampleWindowMs": 5003,
                "processStartedAt": "2026-12-21T00:16:42Z",
                "uptimeSeconds": 533846,
                "cpuUsagePercent": 3.8,
                "logicalCpuCount": 8,
                "memoryRssBytes": 90602291,
                "threadCount": 16,
            })
        );
        assert!(value.get("data").is_none());
        assert!(encoded.contains("\"cpuUsagePercent\":3.8"), "{encoded}");
    }

    #[test]
    fn nullable_fields_are_emitted_as_null_without_omission() {
        let warming_up = AdminSystemMetrics {
            status: AdminSystemMetricsStatus::WarmingUp,
            sampled_at: "2026-12-27T04:34:08Z".to_owned(),
            sample_window_ms: None,
            process_started_at: "2026-12-27T04:34:03Z".to_owned(),
            uptime_seconds: 5,
            cpu_usage_percent: None,
            logical_cpu_count: 8,
            memory_rss_bytes: 90_177_536,
            thread_count: None,
        };
        let encoded = serde_json::to_string(&warming_up).expect("serialize warming_up");
        let value: Value = serde_json::from_str(&encoded).expect("json");
        assert_eq!(value["status"], "warming_up");
        assert_eq!(value["sampleWindowMs"], Value::Null);
        assert_eq!(value["cpuUsagePercent"], Value::Null);
        assert_eq!(value["threadCount"], Value::Null);
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 9);
        for key in [
            "status",
            "sampledAt",
            "sampleWindowMs",
            "processStartedAt",
            "uptimeSeconds",
            "cpuUsagePercent",
            "logicalCpuCount",
            "memoryRssBytes",
            "threadCount",
        ] {
            assert!(object.contains_key(key), "missing field {key}");
        }
        assert_eq!(
            serde_json::to_value(AdminSystemMetricsStatus::Ok).expect("ok"),
            "ok"
        );
        assert_eq!(
            serde_json::to_value(AdminSystemMetricsStatus::WarmingUp).expect("warming_up"),
            "warming_up"
        );
    }

    #[test]
    fn non_integral_f32_values_keep_compact_json_numbers() {
        let dto = AdminSystemMetrics {
            status: AdminSystemMetricsStatus::Ok,
            sampled_at: "2026-12-27T04:34:08Z".to_owned(),
            sample_window_ms: Some(5000),
            process_started_at: "2026-12-27T04:34:03Z".to_owned(),
            uptime_seconds: 5,
            cpu_usage_percent: Some(3.8),
            logical_cpu_count: 8,
            memory_rss_bytes: 1,
            thread_count: Some(1),
        };
        let text = serde_json::to_string(&dto).expect("serialize");
        assert!(text.contains("\"cpuUsagePercent\":3.8"), "{text}");
    }
}
