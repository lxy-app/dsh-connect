import { App as AntApp } from 'antd';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type {
  AdminPreviewWorkerMetrics,
  AdminPreviewWorkerMetricsResponse,
  AdminSettings,
  AdminSystemMetrics,
  AdminUser,
} from '../api/client';
import { formatDateTime } from '../utils/format';
import { SettingsPage } from './SettingsPage';

const apiMocks = vi.hoisted(() => ({
  settings: vi.fn(),
  systemMetrics: vi.fn(),
  previewWorkerMetrics: vi.fn(),
}));
const useAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    adminApi: {
      ...actual.adminApi,
      settings: apiMocks.settings,
      systemMetrics: apiMocks.systemMetrics,
      previewWorkerMetrics: apiMocks.previewWorkerMetrics,
    },
  };
});

vi.mock('../auth/AuthProvider', () => ({ useAuth: useAuthMock }));

const admin: AdminUser = {
  id: 'admin-id',
  email: 'admin@example.com',
  displayName: 'Admin One',
  role: 'admin',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const settings: AdminSettings = {
  serverUrl: 'https://connect.example.com',
  pairingCodeTTLSeconds: 300,
  mobileAccessTokenTTLSeconds: 900,
  adminSessionTTLSeconds: 43200,
  commandTimeoutSeconds: 30,
  attachmentsMode: 'read',
  maxAttachmentBytes: 20 * 1024 * 1024,
  attachmentTTLSeconds: 604800,
  goVersion: 'rustc 1.100.1',
  databaseDialect: 'postgres',
  databaseConnected: true,
  generatedAt: '2026-01-03T04:05:06Z',
};

const serverMetrics: AdminSystemMetrics = {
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

const workerMetrics: AdminPreviewWorkerMetrics = {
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

const UNAVAILABLE_MESSAGE = 'Worker 监控暂时不可用；Server 指标与数据库状态不受影响';
const RECOVERY_HINT = '检查 office-preview profile、Server–Worker 内网连通和 Token 配置';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function useFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
}

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function lastSignal(mock: ReturnType<typeof vi.fn>, callIndex: number): AbortSignal {
  const call = mock.mock.calls[callIndex] as [AbortSignal?] | undefined;
  const signal = call?.[0];
  expect(signal).toBeInstanceOf(AbortSignal);
  return signal as AbortSignal;
}

function workerCard(): HTMLElement {
  return screen.getByTestId('preview-worker-card');
}

function serverCard(): HTMLElement {
  return screen.getByTestId('system-metrics-card');
}

function renderSettingsPage() {
  return render(
    <AntApp>
      <SettingsPage />
    </AntApp>,
  );
}

function hangUntilAbort(signal?: AbortSignal): Promise<AdminPreviewWorkerMetricsResponse> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'visibilityState');
});

beforeEach(() => {
  apiMocks.settings.mockReset();
  apiMocks.systemMetrics.mockReset();
  apiMocks.previewWorkerMetrics.mockReset();
  useAuthMock.mockReset();
  useAuthMock.mockReturnValue({
    user: admin,
    loading: false,
    error: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
  });
  apiMocks.settings.mockResolvedValue(settings);
  apiMocks.systemMetrics.mockResolvedValue(serverMetrics);
  apiMocks.previewWorkerMetrics.mockResolvedValue(workerMetrics);
});

describe('SettingsPage Preview Worker metrics card', () => {
  it('renders main CPU/RSS/active/queued and secondary version/uptime/threads/startedAt with scope notes', async () => {
    renderSettingsPage();
    await within(workerCard()).findByText('指标可用');

    expect(within(workerCard()).getByText('Preview Worker 资源与任务')).toBeInTheDocument();
    expect(within(workerCard()).getByText('独立服务 · 当前 Worker 进程')).toBeInTheDocument();
    expect(within(workerCard()).getByText('每 10 秒自动刷新')).toBeInTheDocument();
    expect(within(workerCard()).getByText(`采样于 ${formatDateTime(workerMetrics.sampledAt)}`)).toBeInTheDocument();

    expect(within(workerCard()).getByTestId('preview-worker-metric-cpu')).toHaveTextContent('6.4%');
    expect(within(workerCard()).getByTestId('preview-worker-metric-memory')).toHaveTextContent('128.6 MiB');
    expect(within(workerCard()).getByTestId('preview-worker-metric-memory')).toHaveTextContent('Worker 主进程 · 不含 LibreOffice');
    expect(within(workerCard()).getByTestId('preview-worker-metric-active')).toHaveTextContent('1 / 2 个槽位');
    expect(within(workerCard()).getByTestId('preview-worker-metric-queued')).toHaveTextContent('0 个');
    expect(within(workerCard()).queryByText('排队中')).not.toBeInTheDocument();
    // Never rename active jobs to "LibreOffice 转换中".
    expect(within(workerCard()).queryByText(/LibreOffice 转换中/)).not.toBeInTheDocument();

    expect(within(workerCard()).getByTestId('preview-worker-version')).toHaveTextContent('0.4.1');
    expect(within(workerCard()).getByTestId('preview-worker-uptime')).toHaveTextContent('2 天 8 小时');
    expect(within(workerCard()).getByTestId('preview-worker-threads')).toHaveTextContent('18 个');
    expect(within(workerCard()).getByTestId('preview-worker-started-at')).toHaveTextContent(
      formatDateTime(workerMetrics.processStartedAt),
    );

    expect(within(workerCard()).getByText(/CPU\/RSS 仅统计 Worker 主进程，不含 LibreOffice 子进程/)).toBeInTheDocument();
    expect(within(workerCard()).getByText(/指标可用不代表每一次文档转换均成功/)).toBeInTheDocument();
    expect(within(workerCard()).queryByText(/演示数据/)).not.toBeInTheDocument();

    // Ordered after Server card and before DB health card.
    expect(screen.getByTestId('preview-worker-card').compareDocumentPosition(screen.getByTestId('system-metrics-card')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('renders threadCount null as — while keeping ok status', async () => {
    apiMocks.previewWorkerMetrics.mockResolvedValue({ ...workerMetrics, threadCount: null });
    renderSettingsPage();
    await within(workerCard()).findByText('指标可用');

    expect(within(workerCard()).getByTestId('preview-worker-threads')).toHaveTextContent('—');
    expect(within(workerCard()).getByText('（当前平台不支持采集）')).toBeInTheDocument();
  });

  it('polls Worker metrics every 10s on its own timer chain and stays live when Server metrics stop on 404', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(404, 'unknown_error', 'Request failed'));
    renderSettingsPage();
    await flush();

    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(serverCard()).getByText('当前后端不支持进程资源指标')).toBeInTheDocument();

    await advance(9_999);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);

    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    // Server remains stopped after its 404 and settings never auto-polls.
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(within(serverCard()).getByText('当前后端不支持进程资源指标')).toBeInTheDocument();
  });

  it('reuses in-flight Worker promise between manual and automatic triggers and never overlaps', async () => {
    useFakeClock();
    const firstDef = deferred<AdminPreviewWorkerMetricsResponse>();
    apiMocks.previewWorkerMetrics.mockReturnValueOnce(firstDef.promise);

    renderSettingsPage();
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    // Timer does not fire a second overlapping request while the first is pending.
    await advance(9_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    // Manual refresh reuses the same in-flight promise.
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.settings).toHaveBeenCalledTimes(2);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);

    await act(async () => {
      firstDef.resolve(workerMetrics);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    // Only one 10s chain continues from settlement.
    await advance(9_999);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
  });

  it('aborts hung requests after the 5s frontend fallback and keeps old values without blocking future polls', async () => {
    useFakeClock();
    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    apiMocks.previewWorkerMetrics.mockImplementationOnce(hangUntilAbort);
    await advance(10_000); // t=10s: second poll starts and hangs
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    const hungSignal = lastSignal(apiMocks.previewWorkerMetrics, 1);
    expect(hungSignal.aborted).toBe(false);

    await advance(4_999); // t=14.999s: still within 5s budget
    expect(hungSignal.aborted).toBe(false);
    expect(within(workerCard()).queryByText(UNAVAILABLE_MESSAGE)).not.toBeInTheDocument();

    await advance(1); // t=15s: 5s timeout aborts
    expect(hungSignal.aborted).toBe(true);
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    // Next poll is still scheduled and recovers.
    await advance(9_999);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    await advance(1); // t=25s
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
  });

  it('shows unavailable + retry when the initial request times out at 5s instead of staying on skeleton', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics.mockImplementationOnce(hangUntilAbort);
    renderSettingsPage();
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(lastSignal(apiMocks.previewWorkerMetrics, 0).aborted).toBe(true);
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(within(workerCard()).getByRole('button', { name: /重\s*试/ })).toBeInTheDocument();

    fireEvent.click(within(workerCard()).getByRole('button', { name: /重\s*试/ }));
    await flush();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
  });

  it('renders warming_up with real non-CPU values and counts warming_up as a successful response for staleness', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics
      .mockResolvedValueOnce(workerMetrics) // t=0 ok
      .mockResolvedValueOnce({ // t=10s warming_up
        ...workerMetrics,
        status: 'warming_up',
        cpuUsagePercent: null,
        sampleWindowMs: null,
        uptimeSeconds: 15,
        memoryRssBytes: 135000000,
      })
      .mockRejectedValue(new ApiError(503, 'preview_worker_metrics_unavailable', 'unavailable', true));

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(10_000); // t=10s warming_up
    expect(within(workerCard()).getByText('正在建立 CPU 采样窗口，其余可用指标正常显示')).toBeInTheDocument();
    const cpu = within(workerCard()).getByTestId('preview-worker-metric-cpu');
    expect(within(cpu).getByText('—')).toBeInTheDocument();
    expect(within(cpu).getByText('采样中')).toBeInTheDocument();
    expect(within(cpu).queryByText('0%')).not.toBeInTheDocument();
    expect(within(workerCard()).getByTestId('preview-worker-metric-memory')).toHaveTextContent('128.7 MiB');
    expect(within(workerCard()).getByTestId('preview-worker-uptime')).toHaveTextContent('15 秒');
    expect(within(workerCard()).getByTestId('preview-worker-version')).toHaveTextContent('0.4.1');

    // t=35s is 25s after warming_up (but 35s after the first ok): must NOT be stale.
    await advance(25_000);
    expect(within(workerCard()).getByTestId('preview-worker-metrics-grid').getAttribute('data-stale')).toBe('false');
    expect(within(workerCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();

    // Cross 30s after warming_up (t=41s -> 31s elapsed).
    await advance(6_000);
    expect(within(workerCard()).getByTestId('preview-worker-metrics-grid').getAttribute('data-stale')).toBe('true');
    expect(within(workerCard()).getByText('数据可能已过期')).toBeInTheDocument();
  });

  it('highlights queue pressure separately from the green metrics status tag', async () => {
    apiMocks.previewWorkerMetrics.mockResolvedValue({
      ...workerMetrics,
      activeJobs: 2,
      maxConcurrency: 2,
      queuedJobs: 5,
    });
    renderSettingsPage();
    await within(workerCard()).findByText('指标可用');

    expect(within(workerCard()).getByTestId('preview-worker-metric-active')).toHaveTextContent('2 / 2 个槽位');
    expect(within(workerCard()).getByTestId('preview-worker-metric-queued')).toHaveTextContent('5 个');
    expect(within(workerCard()).getByTestId('preview-worker-metric-queued')).toHaveTextContent('并发槽位已满');
    expect(within(workerCard()).getByText('排队中')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
  });

  it('not_configured stops auto polling and foreground re-fetch, allows manual re-probe, and resumes on ok', async () => {
    useFakeClock();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    apiMocks.previewWorkerMetrics.mockResolvedValue({ status: 'not_configured' });

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('未配置', { exact: true })).toBeInTheDocument();
    expect(within(workerCard()).getByText('未配置 Office 转换 Worker；PDF 原文件预览不受影响')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('6.4%')).not.toBeInTheDocument();
    expect(workerCard().querySelector('.ant-skeleton')).toBeNull();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    // No periodic polling and no automatic foreground catch-up when stopped.
    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    // Server still catches up on foreground, proving the event fired while Worker skipped.
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.systemMetrics.mock.calls.length).toBeGreaterThan(1);

    // Manual re-probe from card button is allowed even while still not_configured.
    apiMocks.previewWorkerMetrics.mockResolvedValueOnce({ status: 'not_configured' });
    fireEvent.click(within(workerCard()).getByRole('button', { name: /重新检测/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);

    // Only ok/warming_up clears stop flag and restores auto polling.
    apiMocks.previewWorkerMetrics.mockResolvedValue(workerMetrics);
    fireEvent.click(within(workerCard()).getByRole('button', { name: /重新检测/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(4);
  });

  it('unsupported (200 branch) stops auto polling and visibility catch-up, recovers via manual re-probe', async () => {
    useFakeClock();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    apiMocks.previewWorkerMetrics.mockResolvedValue({ status: 'unsupported' });

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('不支持', { exact: true })).toBeInTheDocument();
    expect(within(workerCard()).getByText('当前 Server 或 Worker 不支持进程资源监控，可手动重新检测')).toBeInTheDocument();
    expect(within(workerCard()).getByText('独立服务 · 当前 Worker 进程')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('6.4%')).not.toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    // A 503 from manual re-probe must NOT clear the stop flag.
    apiMocks.previewWorkerMetrics.mockRejectedValueOnce(
      new ApiError(503, 'preview_worker_metrics_unavailable', 'unavailable', true),
    );
    fireEvent.click(within(workerCard()).getByRole('button', { name: /重新检测/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);

    // Page-level manual refresh also re-probes and recovers on ok.
    apiMocks.previewWorkerMetrics.mockResolvedValue(workerMetrics);
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(4);
  });

  it('treats plain-text HTTP 404 (old Server / health-only) as unsupported and stops polling', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics.mockRejectedValue(new ApiError(404, 'unknown_error', 'Request failed'));
    renderSettingsPage();
    await flush();

    expect(within(workerCard()).getByText('不支持', { exact: true })).toBeInTheDocument();
    expect(within(workerCard()).getByText('当前 Server 或 Worker 不支持进程资源监控，可手动重新检测')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
  });

  it('keeps old values with yellow warning on 503, marks stale only after 30s monotonic, and recovers', async () => {
    useFakeClock();
    const skewed = { ...workerMetrics, sampledAt: '2020-01-01T00:00:00Z', processStartedAt: '2019-12-31T23:59:00Z' };
    apiMocks.previewWorkerMetrics
      .mockResolvedValueOnce(skewed)
      .mockRejectedValue(new ApiError(503, 'preview_worker_metrics_unavailable', 'unavailable', true));

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(10_000); // first failed poll at t=10s
    expect(within(workerCard()).getByText('刷新失败')).toBeInTheDocument();
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(within(workerCard()).getByText(RECOVERY_HINT)).toBeInTheDocument();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(workerCard()).getByTestId('preview-worker-metrics-grid').getAttribute('data-stale')).toBe('false');

    await advance(19_000); // 29s since last success
    expect(within(workerCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();
    expect(within(workerCard()).getByTestId('preview-worker-metrics-grid').getAttribute('data-stale')).toBe('false');

    await advance(2_000); // 31s since last success
    expect(within(workerCard()).getByText('数据可能已过期')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('指标可用')).not.toBeInTheDocument();
    const grid = within(workerCard()).getByTestId('preview-worker-metrics-grid');
    expect(grid.getAttribute('data-stale')).toBe('true');
    expect(grid.style.opacity).toBe('0.6');
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    // Worker staleness never contaminates Server card freshness.
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(screen.getByTestId('system-metrics-grid').getAttribute('data-stale')).toBe('false');

    // Recovery via warming_up / ok restores freshness and values.
    apiMocks.previewWorkerMetrics.mockResolvedValue({ ...workerMetrics, cpuUsagePercent: 9.2 });
    await advance(9_000); // t=40s poll
    expect(within(workerCard()).getByText('9.2%')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
    expect(grid.getAttribute('data-stale')).toBe('false');
  });

  it('shows unavailable and working retry when first load fails with 503, and auto retries continue', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics
      .mockRejectedValueOnce(new ApiError(503, 'preview_worker_metrics_unavailable', 'unavailable', true))
      .mockRejectedValueOnce(new ApiError(503, 'preview_worker_metrics_unavailable', 'unavailable', true))
      .mockResolvedValue(workerMetrics);

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('暂不可用', { exact: true })).toBeInTheDocument();
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(within(workerCard()).getByText(RECOVERY_HINT)).toBeInTheDocument();
    expect(within(workerCard()).queryByText('6.4%')).not.toBeInTheDocument();
    // Server card is unaffected.
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();

    // Auto polling continues on 503 (does not stop like not_configured).
    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();

    // Manual retry also works without waiting for the timer.
    fireEvent.click(within(workerCard()).getByRole('button', { name: /重\s*试/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
  });

  it('rejects invalid 200 payloads at runtime and never lets bad values enter card state', async () => {
    useFakeClock();
    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    apiMocks.previewWorkerMetrics
      .mockResolvedValueOnce({ ...workerMetrics, cpuUsagePercent: 88.8, workerVersion: '0.5.0' }) // valid at t=10
      .mockResolvedValueOnce({ ...workerMetrics, cpuUsagePercent: 99.9, activeJobs: 10, maxConcurrency: 2 } as unknown as AdminPreviewWorkerMetrics)
      .mockResolvedValueOnce({ ...workerMetrics, cpuUsagePercent: 77.7, workerVersion: 123 } as unknown as AdminPreviewWorkerMetrics)
      .mockResolvedValueOnce({ status: 'warming_up', workerVersion: '0.5.0' } as unknown as AdminPreviewWorkerMetrics)
      .mockResolvedValue(workerMetrics);

    await advance(10_000);
    expect(within(workerCard()).getByText('88.8%')).toBeInTheDocument();
    expect(within(workerCard()).getByTestId('preview-worker-version')).toHaveTextContent('0.5.0');

    // t=20s: activeJobs > maxConcurrency rejected, keeps 88.8% and 0.5.0.
    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
    expect(within(workerCard()).getByText('88.8%')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('99.9%')).not.toBeInTheDocument();
    expect(within(workerCard()).getByText('刷新失败')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('指标可用')).not.toBeInTheDocument();

    // t=30s: non-string workerVersion rejected.
    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(4);
    expect(within(workerCard()).getByText('88.8%')).toBeInTheDocument();

    // t=40s: status=warming_up without full required fields rejected; elapsed is exactly 30s (not yet >30s).
    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(5);
    expect(within(workerCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();

    // t=41s: stale timer ticks past 30s monotonic without an extra poll.
    await advance(1_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(5);
    expect(within(workerCard()).getByText('数据可能已过期')).toBeInTheDocument();

    // t=50s: valid response restores live data.
    await advance(9_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(6);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
  });

  it('shows unavailable on first-load invalid payload rather than skeleton or fake metrics', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics.mockResolvedValueOnce({ status: 'ok', cpuUsagePercent: 'bad' });
    renderSettingsPage();
    await flush();

    expect(workerCard().querySelector('.ant-skeleton')).toBeNull();
    expect(within(workerCard()).getByText(UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(within(workerCard()).queryByText('6.4%')).not.toBeInTheDocument();

    // Invalid payload is treated as failure, not terminal stop: polling continues.
    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
  });

  it('handles Admin 401 by stopping Worker polling without local retry loop while Server mock stays unaffected', async () => {
    useFakeClock();
    apiMocks.previewWorkerMetrics.mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'Invalid session'));
    renderSettingsPage();
    await flush();

    expect(within(workerCard()).getByText('登录状态已失效，请重新登录')).toBeInTheDocument();
    expect(within(workerCard()).queryByText(UNAVAILABLE_MESSAGE)).not.toBeInTheDocument();
    expect(within(workerCard()).queryByRole('button')).not.toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
  });

  it('handles Admin 403 with local forbidden notice, stops polling/visibility catch-up, and allows manual retry', async () => {
    useFakeClock();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    apiMocks.previewWorkerMetrics.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'Forbidden'));

    renderSettingsPage();
    await flush();
    expect(within(workerCard()).getByText('当前账号无权限查看 Preview Worker 指标')).toBeInTheDocument();
    expect(within(workerCard()).getByText('无权限', { exact: true })).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(screen.getByText('已连接')).toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    fireEvent.click(within(workerCard()).getByRole('button', { name: /重\s*试/ }));
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    await advance(10_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(3);
  });

  it('aborts in-flight Worker request on hide/unmount and re-fetches on visible independently', async () => {
    useFakeClock();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    apiMocks.previewWorkerMetrics.mockImplementation(hangUntilAbort);

    const view = renderSettingsPage();
    await flush();
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    const initialSignal = lastSignal(apiMocks.previewWorkerMetrics, 0);
    expect(initialSignal.aborted).toBe(false);

    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(initialSignal.aborted).toBe(true);

    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
    const visibleSignal = lastSignal(apiMocks.previewWorkerMetrics, 1);
    expect(visibleSignal.aborted).toBe(false);

    view.unmount();
    expect(visibleSignal.aborted).toBe(true);
    await advance(60_000);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(2);
  });
});
