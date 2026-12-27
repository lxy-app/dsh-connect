import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, adminApi, setUnauthorizedHandler } from './client';
import type { AdminPreviewWorkerMetrics } from './client';
import { isPreviewWorkerMetricsResponse } from './previewWorkerMetrics';

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

const fullMetrics: AdminPreviewWorkerMetrics = {
  status: 'ok',
  workerVersion: '0.4.1',
  sampledAt: '2026-12-27T04:34:08Z',
  processStartedAt: '2026-12-24T20:16:42Z',
  uptimeSeconds: 202646,
  cpuUsagePercent: 6.4,
  logicalCpuCount: 8,
  memoryRssBytes: 134846669,
  threadCount: 18,
  sampleWindowMs: 5002,
  activeJobs: 1,
  queuedJobs: 0,
  maxConcurrency: 2,
};

function url(path: string): string {
  return new URL(path, window.location.origin).toString();
}

afterEach(() => {
  setUnauthorizedHandler(() => {});
});

beforeEach(() => {
  fetchMock.mockReset();
});

describe('adminApi.previewWorkerMetrics', () => {
  it('requests /v1/admin/preview-worker/metrics with GET and forwards the caller AbortSignal', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(fullMetrics),
    } as Response);
    const controller = new AbortController();

    await expect(adminApi.previewWorkerMetrics(controller.signal)).resolves.toEqual(fullMetrics);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      url('/v1/admin/preview-worker/metrics'),
      expect.objectContaining({ method: 'GET', signal: controller.signal }),
    );
  });

  it.each([{ status: 'not_configured' as const }, { status: 'unsupported' as const }])(
    'returns the $status 200 branch',
    async (branch) => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(branch),
      } as Response);

      await expect(adminApi.previewWorkerMetrics()).resolves.toEqual(branch);
    },
  );

  it('surfaces 503 preview_worker_metrics_unavailable without triggering global unauthorized', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({
        v: 1,
        error: {
          code: 'preview_worker_metrics_unavailable',
          message: 'preview Worker metrics are temporarily unavailable',
          retryable: true,
        },
      }),
    } as Response);

    await expect(adminApi.previewWorkerMetrics()).rejects.toMatchObject({
      status: 503,
      code: 'preview_worker_metrics_unavailable',
      retryable: true,
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('rejects plain-text route 404 with status 404 for client-side unsupported fallback', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => '404 page not found\n',
    } as Response);

    await expect(adminApi.previewWorkerMetrics()).rejects.toBeInstanceOf(ApiError);
    await expect(adminApi.previewWorkerMetrics()).rejects.toMatchObject({ status: 404 });
  });

  it('routes Admin 401 responses to the global unauthorized handler per existing rules', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid session' } }),
    } as Response);

    await expect(adminApi.previewWorkerMetrics()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('isPreviewWorkerMetricsResponse', () => {
  it('accepts ok, warming_up and the two minimal terminal branches', () => {
    expect(isPreviewWorkerMetricsResponse(fullMetrics)).toBe(true);
    expect(isPreviewWorkerMetricsResponse({ ...fullMetrics, threadCount: null, activeJobs: 2, queuedJobs: 3 })).toBe(true);
    expect(isPreviewWorkerMetricsResponse({
      ...fullMetrics,
      status: 'warming_up',
      cpuUsagePercent: null,
      sampleWindowMs: null,
    })).toBe(true);
    expect(isPreviewWorkerMetricsResponse({ status: 'not_configured' })).toBe(true);
    expect(isPreviewWorkerMetricsResponse({ status: 'unsupported' })).toBe(true);
  });

  it('does not assert atomic active+queued sum while still enforcing activeJobs <= maxConcurrency', () => {
    // activeJobs == maxConcurrency and queuedJobs > 0 is valid; sum can transiently exceed slots.
    expect(isPreviewWorkerMetricsResponse({ ...fullMetrics, activeJobs: 2, maxConcurrency: 2, queuedJobs: 7 })).toBe(true);
    expect(isPreviewWorkerMetricsResponse({ ...fullMetrics, activeJobs: 3, maxConcurrency: 2 })).toBe(false);
  });

  it.each([
    ['null payload', null],
    ['array payload', [fullMetrics]],
    ['unknown status', { ...fullMetrics, status: 'unavailable' }],
    ['missing workerVersion', (() => { const { workerVersion: _ignored, ...rest } = fullMetrics; return rest; })()],
    ['empty workerVersion', { ...fullMetrics, workerVersion: '' }],
    ['whitespace workerVersion', { ...fullMetrics, workerVersion: '   ' }],
    ['overlong workerVersion', { ...fullMetrics, workerVersion: 'x'.repeat(129) }],
    ['non-RFC3339 sampledAt', { ...fullMetrics, sampledAt: '2026-12-27 04:34:08' }],
    ['invalid processStartedAt', { ...fullMetrics, processStartedAt: 'not-a-date' }],
    ['negative uptimeSeconds', { ...fullMetrics, uptimeSeconds: -1 }],
    ['float uptimeSeconds', { ...fullMetrics, uptimeSeconds: 1.5 }],
    ['negative memoryRssBytes', { ...fullMetrics, memoryRssBytes: -1 }],
    ['zero logicalCpuCount', { ...fullMetrics, logicalCpuCount: 0 }],
    ['negative threadCount', { ...fullMetrics, threadCount: -1 }],
    ['string threadCount', { ...fullMetrics, threadCount: '18' }],
    ['NaN cpuUsagePercent', { ...fullMetrics, cpuUsagePercent: Number.NaN }],
    ['Infinity cpuUsagePercent', { ...fullMetrics, cpuUsagePercent: Number.POSITIVE_INFINITY }],
    ['over 100 cpuUsagePercent', { ...fullMetrics, cpuUsagePercent: 100.1 }],
    ['negative cpuUsagePercent', { ...fullMetrics, cpuUsagePercent: -0.1 }],
    ['zero sampleWindowMs on ok', { ...fullMetrics, sampleWindowMs: 0 }],
    ['ok with null cpuUsagePercent', { ...fullMetrics, cpuUsagePercent: null, sampleWindowMs: null }],
    ['ok with null sampleWindowMs', { ...fullMetrics, sampleWindowMs: null }],
    ['warming_up with non-null cpu', { ...fullMetrics, status: 'warming_up', sampleWindowMs: null }],
    ['warming_up with non-null sampleWindowMs', { ...fullMetrics, status: 'warming_up', cpuUsagePercent: null }],
    ['negative activeJobs', { ...fullMetrics, activeJobs: -1 }],
    ['zero maxConcurrency', { ...fullMetrics, maxConcurrency: 0 }],
    ['negative queuedJobs', { ...fullMetrics, queuedJobs: -1 }],
  ])('rejects invalid payload: %s', (_label, value) => {
    expect(isPreviewWorkerMetricsResponse(value)).toBe(false);
  });
});
