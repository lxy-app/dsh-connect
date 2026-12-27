import { App as AntApp } from 'antd';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { AdminPreviewWorkerMetrics, AdminSettings, AdminSystemMetrics, AdminUser, Role } from '../api/client';
import { formatDateTime } from '../utils/format';
import { SettingsPage } from './SettingsPage';

const apiMocks = vi.hoisted(() => ({ settings: vi.fn(), systemMetrics: vi.fn(), previewWorkerMetrics: vi.fn() }));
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

const metrics: AdminSystemMetrics = {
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

function setRole(role: Role) {
  useAuthMock.mockReturnValue({
    user: role ? { ...admin, role } : null,
    loading: false,
    error: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
  });
}

function renderSettingsPage() {
  return render(
    <AntApp>
      <SettingsPage />
    </AntApp>,
  );
}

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

function metricCard(testId: string): HTMLElement {
  return screen.getByTestId(testId);
}

function serverCard(): HTMLElement {
  return screen.getByTestId('system-metrics-card');
}

function workerCard(): HTMLElement {
  return screen.getByTestId('preview-worker-card');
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
  setRole('admin');
  apiMocks.settings.mockResolvedValue(settings);
  apiMocks.systemMetrics.mockResolvedValue(metrics);
  apiMocks.previewWorkerMetrics.mockResolvedValue(workerMetrics);
});

describe('SettingsPage', () => {
  it('renders only real runtime configuration, metrics, health and unavailable capability status', async () => {
    apiMocks.settings.mockResolvedValue({
      ...settings,
      databaseUrl: 'postgres://admin:secret-database-password@internal/db',
      bootstrapToken: 'super-secret-bootstrap-token',
      apnsPrivateKey: 'secret-apns-private-key',
    });
    renderSettingsPage();

    await screen.findByText('https://connect.example.com');
    await screen.findByText('3.8%');
    expect(screen.getByText('Rust 版本')).toBeInTheDocument();
    expect(screen.getByText('300 秒')).toBeInTheDocument();
    expect(screen.getByText('900 秒')).toBeInTheDocument();
    expect(screen.getByText('30 秒')).toBeInTheDocument();
    expect(screen.getByText('read')).toBeInTheDocument();
    expect(screen.getByText(/20 MiB/)).toBeInTheDocument();
    expect(screen.getByText('rustc 1.100.1')).toBeInTheDocument();
    expect(screen.getByText('postgres')).toBeInTheDocument();
    expect(screen.queryByText('postgresql')).not.toBeInTheDocument();
    expect(screen.getByText('已连接')).toBeInTheDocument();
    expect(screen.getByText(formatDateTime(settings.generatedAt))).toBeInTheDocument();
    expect(screen.getByText('随页面加载/手动刷新，不自动轮询')).toBeInTheDocument();
    expect(screen.getAllByText('未接入')).toHaveLength(2);
    expect(screen.getAllByText(/由部署配置管理/)).toHaveLength(2);

    expect(screen.getByText('Server 资源占用')).toBeInTheDocument();
    expect(screen.getByText('当前 Server 进程')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(screen.getByText('Preview Worker 资源与任务')).toBeInTheDocument();
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(within(serverCard()).getByText(`采样于 ${formatDateTime(metrics.sampledAt)}`)).toBeInTheDocument();
    expect(within(metricCard('metric-cpu')).getByText('3.8%')).toBeInTheDocument();
    expect(within(metricCard('metric-memory')).getByText('86.4 MiB')).toBeInTheDocument();
    expect(within(metricCard('metric-uptime')).getByText('6 天 4 小时')).toBeInTheDocument();
    expect(within(metricCard('metric-uptime')).getByText(`启动于 ${formatDateTime(metrics.processStartedAt)}`)).toBeInTheDocument();
    expect(within(metricCard('metric-threads')).getByText('16')).toBeInTheDocument();
    expect(screen.getByText(/Rust 实现仅统计当前 Server 主进程，不含数据库、Connector 与 preview-worker/)).toBeInTheDocument();

    expect(screen.queryByText(/演示数据/)).not.toBeInTheDocument();
    expect(screen.queryByText(/secret-database-password/)).not.toBeInTheDocument();
    expect(screen.queryByText('super-secret-bootstrap-token')).not.toBeInTheDocument();
    expect(screen.queryByText('secret-apns-private-key')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it.each([
    'rustc 1.100.1',
    'rustc 1.100.1 (0123456789abcdef 2026-12-01)',
  ])('labels the runtime toolchain value %s as Rust', async (goVersion) => {
    apiMocks.settings.mockResolvedValue({ ...settings, goVersion });
    renderSettingsPage();

    await screen.findByText('Rust 版本');
    expect(screen.getByText(goVersion)).toBeInTheDocument();
  });

  it.each(['auditor', 'member'] as const)('blocks %s before requesting settings or system-metrics', async (role) => {
    setRole(role);
    renderSettingsPage();

    await screen.findByText('当前账号没有系统设置权限');
    expect(apiMocks.settings).not.toHaveBeenCalled();
    expect(apiMocks.systemMetrics).not.toHaveBeenCalled();
    expect(apiMocks.previewWorkerMetrics).not.toHaveBeenCalled();
    expect(screen.queryByText('https://connect.example.com')).not.toBeInTheDocument();
    expect(screen.queryByText('Server 资源占用')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview Worker 资源与任务')).not.toBeInTheDocument();
  });

  it('starts settings, system-metrics and preview-worker metrics in parallel with independent loading states', async () => {
    useFakeClock();
    const settingsDef = deferred<AdminSettings>();
    const metricsDef = deferred<AdminSystemMetrics>();
    const workerDef = deferred<AdminPreviewWorkerMetrics>();
    apiMocks.settings.mockReturnValue(settingsDef.promise);
    apiMocks.systemMetrics.mockReturnValue(metricsDef.promise);
    apiMocks.previewWorkerMetrics.mockReturnValue(workerDef.promise);

    renderSettingsPage();
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
    expect(lastSignal(apiMocks.settings, 0).aborted).toBe(false);
    expect(lastSignal(apiMocks.systemMetrics, 0).aborted).toBe(false);
    expect(lastSignal(apiMocks.previewWorkerMetrics, 0).aborted).toBe(false);

    await act(async () => {
      metricsDef.resolve(metrics);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();
    expect(within(workerCard()).queryByText('6.4%')).not.toBeInTheDocument();
    expect(screen.queryByText('https://connect.example.com')).not.toBeInTheDocument();

    await act(async () => {
      workerDef.resolve(workerMetrics);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();

    await act(async () => {
      settingsDef.resolve(settings);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();
  });

  it('shows warming_up as CPU sampling without faking 0% and keeps other metrics visible', async () => {
    apiMocks.systemMetrics.mockResolvedValue({
      ...metrics,
      status: 'warming_up',
      cpuUsagePercent: null,
      sampleWindowMs: null,
      uptimeSeconds: 5,
    });
    renderSettingsPage();

    await within(serverCard()).findByText('正在建立 CPU 采样窗口，其余可用指标正常显示');
    const cpu = metricCard('metric-cpu');
    expect(within(cpu).getByText('—')).toBeInTheDocument();
    expect(within(cpu).getByText('采样中')).toBeInTheDocument();
    expect(within(cpu).queryByText(/0%/)).not.toBeInTheDocument();
    expect(within(metricCard('metric-memory')).getByText('86.4 MiB')).toBeInTheDocument();
    expect(within(metricCard('metric-uptime')).getByText('5 秒')).toBeInTheDocument();
    expect(within(metricCard('metric-threads')).getByText('16')).toBeInTheDocument();
  });

  it('shows threadCount null as — and platform unsupported note without warming_up', async () => {
    apiMocks.systemMetrics.mockResolvedValue({ ...metrics, threadCount: null });
    renderSettingsPage();

    await within(serverCard()).findByText('指标可用');
    const threads = metricCard('metric-threads');
    expect(within(threads).getByText('—')).toBeInTheDocument();
    expect(within(threads).getByText('当前平台不支持线程数采集')).toBeInTheDocument();
    expect(within(threads).queryByText('0')).not.toBeInTheDocument();
    expect(within(threads).queryByText('采样中')).not.toBeInTheDocument();
    expect(within(metricCard('metric-cpu')).getByText('3.8%')).toBeInTheDocument();
  });

  it.each([
    [0, '0 秒'],
    [45, '45 秒'],
    [65, '1 分 5 秒'],
    [3665, '1 小时 1 分'],
    [90061, '1 天 1 小时'],
  ])('formats uptimeSeconds %s as %s', async (uptimeSeconds, label) => {
    apiMocks.systemMetrics.mockResolvedValue({ ...metrics, uptimeSeconds });
    renderSettingsPage();

    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it('polls system-metrics every 10s via setTimeout chain without triggering settings/DB probes', async () => {
    useFakeClock();
    renderSettingsPage();
    await flush();
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);

    await advance(9_999);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(screen.getByText('随页面加载/手动刷新，不自动轮询')).toBeInTheDocument();

    await advance(10_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
  });

  it('never overlaps manual and automatic metrics requests and passes signal to manual calls', async () => {
    useFakeClock();
    const firstMetrics = deferred<AdminSystemMetrics>();
    apiMocks.systemMetrics.mockReturnValueOnce(firstMetrics.promise);

    renderSettingsPage();
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);

    // Manual refresh while the initial metrics request is still in flight reuses it.
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.settings).toHaveBeenCalledTimes(2);
    expect(lastSignal(apiMocks.settings, 1).aborted).toBe(false);

    // No timer fires while the previous metrics request is still unresolved.
    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstMetrics.resolve(metrics);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('3.8%')).toBeInTheDocument();

    // After the shared request settles, only one 10s chain continues.
    await advance(10_000);
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);

    // Manual refresh when idle starts a new request carrying a live signal.
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
    expect(lastSignal(apiMocks.systemMetrics, 2).aborted).toBe(false);
  });

  it('aborts on page hide, pauses hidden polling, refreshes metrics immediately on visible, and aborts on unmount', async () => {
    useFakeClock();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

    const view = renderSettingsPage();
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);

    const secondDef = deferred<AdminSystemMetrics>();
    apiMocks.systemMetrics.mockImplementationOnce(() => secondDef.promise);
    await advance(10_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);
    const hiddenSignal = lastSignal(apiMocks.systemMetrics, 1);
    expect(hiddenSignal.aborted).toBe(false);

    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(hiddenSignal.aborted).toBe(true);
    await act(async () => {
      secondDef.reject(new DOMException('Aborted', 'AbortError'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(screen.getByText('3.8%')).toBeInTheDocument();

    // Unmount while a poll is in flight aborts it and stops future polls.
    const pendingDef = deferred<AdminSystemMetrics>();
    apiMocks.systemMetrics.mockImplementationOnce(() => pendingDef.promise);
    await advance(10_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(4);
    const unmountSignal = lastSignal(apiMocks.systemMetrics, 3);
    expect(unmountSignal.aborted).toBe(false);

    view.unmount();
    expect(unmountSignal.aborted).toBe(true);
    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(4);
  });

  it('aborts in-flight metrics when unmounted during an active request', async () => {
    useFakeClock();
    const pending = deferred<AdminSystemMetrics>();
    apiMocks.systemMetrics.mockReturnValue(pending.promise);
    const view = renderSettingsPage();
    await flush();
    const signal = lastSignal(apiMocks.systemMetrics, 0);
    expect(signal.aborted).toBe(false);

    view.unmount();
    expect(signal.aborted).toBe(true);
    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
  });

  it('aborts settings and metrics and stops polling when role loses settings permission', async () => {
    useFakeClock();
    const settingsDef = deferred<AdminSettings>();
    const metricsDef = deferred<AdminSystemMetrics>();
    const workerDef = deferred<AdminPreviewWorkerMetrics>();
    apiMocks.settings.mockReturnValue(settingsDef.promise);
    apiMocks.systemMetrics.mockReturnValue(metricsDef.promise);
    apiMocks.previewWorkerMetrics.mockReturnValue(workerDef.promise);

    const view = render(
      <AntApp>
        <SettingsPage />
      </AntApp>,
    );
    await flush();
    const settingsSignal = lastSignal(apiMocks.settings, 0);
    const metricsSignal = lastSignal(apiMocks.systemMetrics, 0);

    setRole('auditor');
    view.rerender(
      <AntApp>
        <SettingsPage />
      </AntApp>,
    );
    expect(screen.getByText('当前账号没有系统设置权限')).toBeInTheDocument();
    expect(settingsSignal.aborted).toBe(true);
    expect(metricsSignal.aborted).toBe(true);
    expect(lastSignal(apiMocks.previewWorkerMetrics, 0).aborted).toBe(true);

    await advance(60_000);
    expect(apiMocks.settings).toHaveBeenCalledTimes(1);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    expect(apiMocks.previewWorkerMetrics).toHaveBeenCalledTimes(1);
  });

  it('keeps last successful metrics with warning on 503 and keeps settings and DB unaffected', async () => {
    useFakeClock();
    renderSettingsPage();
    await flush();
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();

    apiMocks.systemMetrics.mockRejectedValue(new ApiError(503, 'metrics_unavailable', 'Process metrics unavailable', true));
    await advance(10_000);
    expect(within(serverCard()).getByText('资源指标暂时不可用；配置与数据库状态不受影响')).toBeInTheDocument();
    expect(
      within(serverCard()).getByText(`当前显示最后一次成功响应中的数据，采样于 ${formatDateTime(metrics.sampledAt)}`),
    ).toBeInTheDocument();
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();
    expect(within(serverCard()).getByText('刷新失败')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('指标可用')).not.toBeInTheDocument();
    expect(within(serverCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();
    expect(screen.getByText('已连接')).toBeInTheDocument();
    // Worker metrics remain completely independent and healthy.
    expect(within(workerCard()).getByText('指标可用')).toBeInTheDocument();
    expect(within(workerCard()).getByText('6.4%')).toBeInTheDocument();
    expect(screen.getByTestId('system-metrics-grid').getAttribute('data-stale')).toBe('false');

    // Transient 503 does not stop background metrics retries.
    await advance(10_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
  });

  it('shows unavailable and a working retry button when metrics never succeeded', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(503, 'metrics_unavailable', 'unavailable', true));
    renderSettingsPage();
    await flush();

    expect(within(serverCard()).getByText('资源指标暂不可用')).toBeInTheDocument();
    expect(within(serverCard()).getByText('资源指标暂时不可用；配置与数据库状态不受影响')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('3.8%')).not.toBeInTheDocument();
    expect(within(serverCard()).queryByText('指标可用')).not.toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();

    fireEvent.click(within(serverCard()).getByRole('button', { name: /重\s*试/ }));
    await flush();
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
  });

  it('marks data stale only after 30s of monotonic time without success, not wall-clock skew', async () => {
    useFakeClock();
    const skewed = { ...metrics, sampledAt: '2020-01-01T00:00:00Z', processStartedAt: '2019-12-31T23:59:00Z' };
    apiMocks.systemMetrics.mockResolvedValueOnce(skewed).mockRejectedValue(new ApiError(503, 'metrics_unavailable', 'unavailable', true));

    renderSettingsPage();
    await flush();
    // Old server wall clock alone must not mark data stale.
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();

    await advance(10_000); // first failed poll
    expect(within(serverCard()).getByText('刷新失败')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();

    await advance(19_000); // 29s elapsed since last success
    expect(within(serverCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();
    expect(screen.getByTestId('system-metrics-grid').getAttribute('data-stale')).toBe('false');

    await advance(2_000); // 31s elapsed since last success
    expect(within(serverCard()).getByText('数据可能已过期')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('指标可用')).not.toBeInTheDocument();
    const grid = screen.getByTestId('system-metrics-grid');
    expect(grid.getAttribute('data-stale')).toBe('true');
    expect(grid.style.opacity).toBe('0.6');
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();

    // Recovery restores live values and freshness.
    apiMocks.systemMetrics.mockResolvedValueOnce({ ...metrics, cpuUsagePercent: 5.2 });
    await advance(9_000); // t=40s poll fires
    expect(within(serverCard()).getByText('5.2%')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('数据可能已过期')).not.toBeInTheDocument();
    expect(grid.getAttribute('data-stale')).toBe('false');
  });

  it('handles plain route 404 by ApiError.status, stops auto polling, and re-probes manually or on re-entry', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(404, 'unknown_error', 'Request failed'));
    const first = renderSettingsPage();
    await flush();

    expect(within(serverCard()).getByText('当前后端不支持进程资源指标')).toBeInTheDocument();
    expect(
      within(serverCard()).getByText('当前 Server 未提供进程资源指标接口；可能为未启用 API 模式、较早版本或未开放该扩展的后端'),
    ).toBeInTheDocument();
    expect(screen.getByText('当前 Server 进程')).toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();
    expect(screen.getByText('已连接')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('指标可用')).not.toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
    // Worker polling is independent from Server unsupported stop.
    expect(apiMocks.previewWorkerMetrics.mock.calls.length).toBeGreaterThan(1);

    // Manual refresh probes again even though endpoint was 404.
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(404, 'unknown_error', 'Request failed'));
    fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);
    expect(apiMocks.settings).toHaveBeenCalledTimes(2);
    await advance(35_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(2);

    // Re-entering the page probes again.
    first.unmount();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(404, 'unknown_error', 'Request failed'));
    renderSettingsPage();
    await flush();
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
    expect(screen.getByText('当前后端不支持进程资源指标')).toBeInTheDocument();
  });

  it('recovers from 404 after manual re-probe succeeds and resumes auto polling', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(404, 'unknown_error', 'Request failed'));
    renderSettingsPage();
    await flush();
    expect(within(serverCard()).getByText('当前后端不支持进程资源指标')).toBeInTheDocument();

    fireEvent.click(within(serverCard()).getByRole('button', { name: '重新检测' }));
    await flush();
    expect(within(serverCard()).getByText('3.8%')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(screen.queryByText('当前后端不支持进程资源指标')).not.toBeInTheDocument();

    await advance(10_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(3);
  });

  it('stops retrying metrics on 401 without local error loop while leaving settings intact', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'Invalid session'));
    renderSettingsPage();
    await flush();

    expect(within(serverCard()).getByText('登录状态已失效，请重新登录')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('资源指标暂时不可用；配置与数据库状态不受影响')).not.toBeInTheDocument();
    expect(within(serverCard()).queryByText('资源指标暂不可用')).not.toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
  });

  it('shows local 403 notice in resource card while settings and DB stay available', async () => {
    useFakeClock();
    apiMocks.systemMetrics.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'Forbidden'));
    renderSettingsPage();
    await flush();

    expect(within(serverCard()).getByText('当前账号无权限查看进程资源指标')).toBeInTheDocument();
    expect(within(serverCard()).getByText('无权限')).toBeInTheDocument();
    expect(screen.getByText('https://connect.example.com')).toBeInTheDocument();
    expect(screen.getByText('已连接')).toBeInTheDocument();
    expect(within(serverCard()).queryByText('指标可用')).not.toBeInTheDocument();

    await advance(60_000);
    expect(apiMocks.systemMetrics).toHaveBeenCalledTimes(1);
  });

  it('keeps resource metrics independent from database connection failure', async () => {
    apiMocks.settings.mockResolvedValue({ ...settings, databaseConnected: false });
    renderSettingsPage();

    await screen.findByText('Server 当前无法连接数据库，请检查部署与数据库状态');
    expect(screen.getByText('连接失败')).toBeInTheDocument();
    expect(within(serverCard()).getByText('指标可用')).toBeInTheDocument();
    expect(screen.getByText('3.8%')).toBeInTheDocument();
  });
});
