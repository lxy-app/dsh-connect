import type { AdminPreviewWorkerMetricsResponse } from './client';

const MAX_WORKER_VERSION_LENGTH = 128;
const RFC3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isDateTimeString(value: unknown): value is string {
  return typeof value === 'string' && RFC3339_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Runtime guard for GET /v1/admin/preview-worker/metrics responses.
 * `request<T>` only casts JSON, so untrusted payloads must pass this guard
 * before they are allowed into component state.
 */
export function isPreviewWorkerMetricsResponse(value: unknown): value is AdminPreviewWorkerMetricsResponse {
  if (!isRecord(value)) return false;

  if (value.status === 'not_configured' || value.status === 'unsupported') {
    return true;
  }
  if (value.status !== 'ok' && value.status !== 'warming_up') return false;

  if (
    typeof value.workerVersion !== 'string'
    || value.workerVersion.trim().length === 0
    || value.workerVersion.length > MAX_WORKER_VERSION_LENGTH
  ) {
    return false;
  }
  if (!isDateTimeString(value.sampledAt) || !isDateTimeString(value.processStartedAt)) return false;
  if (!isNonNegativeInteger(value.uptimeSeconds)) return false;
  if (!isNonNegativeInteger(value.memoryRssBytes)) return false;
  if (typeof value.logicalCpuCount !== 'number' || !Number.isInteger(value.logicalCpuCount) || value.logicalCpuCount < 1) {
    return false;
  }
  if (value.threadCount !== null && !isNonNegativeInteger(value.threadCount)) return false;

  if (!isNonNegativeInteger(value.activeJobs) || !isNonNegativeInteger(value.queuedJobs)) return false;
  if (typeof value.maxConcurrency !== 'number' || !Number.isInteger(value.maxConcurrency) || value.maxConcurrency < 1) {
    return false;
  }
  if (value.activeJobs > value.maxConcurrency) return false;

  // Invariant: status is warming_up iff cpuUsagePercent is null, and sampleWindowMs
  // is null exactly while the CPU window is not formed (same as is_consistent()).
  if (value.status === 'warming_up') {
    return value.cpuUsagePercent === null && value.sampleWindowMs === null;
  }
  return (
    typeof value.cpuUsagePercent === 'number'
    && Number.isFinite(value.cpuUsagePercent)
    && value.cpuUsagePercent >= 0
    && value.cpuUsagePercent <= 100
    && typeof value.sampleWindowMs === 'number'
    && Number.isInteger(value.sampleWindowMs)
    && value.sampleWindowMs >= 1
  );
}
