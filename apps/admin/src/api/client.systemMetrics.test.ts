import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, adminApi, setUnauthorizedHandler } from './client';

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

const snapshot = {
  status: 'ok',
  sampledAt: '2026-12-27T04:34:08Z',
  sampleWindowMs: 5003,
  processStartedAt: '2026-12-21T00:16:42Z',
  uptimeSeconds: 533846,
  cpuUsagePercent: 3.8,
  logicalCpuCount: 8,
  memoryRssBytes: 90602291,
  threadCount: 16,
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

it('requests system-metrics with GET and forwards the caller AbortSignal', async () => {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(snapshot),
  } as Response);
  const controller = new AbortController();

  await expect(adminApi.systemMetrics(controller.signal)).resolves.toEqual(snapshot);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith(
    url('/v1/admin/system-metrics'),
    expect.objectContaining({ method: 'GET', signal: controller.signal }),
  );
});

it('rejects plain-text route 404 as ApiError with status 404 instead of relying on error code', async () => {
  fetchMock.mockResolvedValue({
    ok: false,
    status: 404,
    text: async () => '404 page not found\n',
  } as Response);

  const promise = adminApi.systemMetrics();
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  await expect(promise).rejects.toMatchObject({ status: 404, code: 'unknown_error' });
});

it('routes system-metrics 401 responses to the global unauthorized handler', async () => {
  const onUnauthorized = vi.fn();
  setUnauthorizedHandler(onUnauthorized);
  fetchMock.mockResolvedValue({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid session' } }),
  } as Response);

  await expect(adminApi.systemMetrics()).rejects.toMatchObject({ status: 401 });
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
});
