import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Role = 'owner' | 'admin' | 'member' | 'auditor';

interface MockUser {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: 'active';
  createdAt: string;
  updatedAt: string;
}

interface MockPolicy {
  policyId: string;
  name: string;
  description: string;
  enabled: boolean;
  memberIds: string[];
  rules: Array<{ deviceId: string; workspaceIds: string[]; scopes: string[] }>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface MockApprovalPolicy {
  remoteEnabled: boolean;
  ttlSeconds: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface ApprovalPolicyPatch {
  remoteEnabled?: boolean;
  ttlSeconds?: number;
  revision: number;
}

type WorkerMetricsMode =
  | 'ok'
  | 'warming_up'
  | 'queued'
  | 'not_configured'
  | 'unsupported'
  | 'unavailable'
  | 'forbidden'
  | 'unauthorized'
  | 'route_404'
  | 'invalid';

interface Scenario {
  pairingState: 'active' | 'waiting_desktop_authorization' | 'used' | 'expired';
  deviceLoads: number;
  personalDeviceLoads: number;
  sessionLoads: number;
  settingsLoads: number;
  metricsLoads: number;
  metricsStatus: number;
  workerMetricsLoads: number;
  workerMetricsMode: WorkerMetricsMode;
  goVersion: string;
  policies: MockPolicy[];
  createdPolicies: Array<Omit<MockPolicy, 'policyId' | 'revision' | 'createdAt' | 'updatedAt'>>;
  approvalPolicy: MockApprovalPolicy;
  approvalPolicyPatches: ApprovalPolicyPatch[];
  unexpectedRequests: string[];
}

const owner: MockUser = {
  id: 'usr-owner-e2e',
  email: 'owner@example.com',
  displayName: 'E2E Owner',
  role: 'owner',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

async function mockAdminApi(page: Page, user: MockUser = owner): Promise<Scenario> {
  const scenario: Scenario = {
    pairingState: 'active',
    deviceLoads: 0,
    personalDeviceLoads: 0,
    sessionLoads: 0,
    settingsLoads: 0,
    metricsLoads: 0,
    metricsStatus: 200,
    workerMetricsLoads: 0,
    workerMetricsMode: 'ok',
    goVersion: 'rustc 1.100.1',
    policies: [],
    createdPolicies: [],
    approvalPolicy: {
      remoteEnabled: true,
      ttlSeconds: 600,
      revision: 4,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    approvalPolicyPatches: [],
    unexpectedRequests: [],
  };
  await page.addInitScript(() => {
    localStorage.setItem('dsh-connect.admin.session', 'e2e-browser-session');
  });
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });

    if (path === '/v1/admin/auth/me') return json(user);
    if (path === '/v1/admin/overview') {
      return json({ devices: {}, users: {}, auditEntries: 0, recentActivity: [] });
    }
    if (path === '/v1/admin/users') return json({ users: [user] });
    if (path === '/v1/admin/sessions' && method === 'GET') {
      scenario.sessionLoads += 1;
      return json({
        sessions: [{
          sessionId: 'session-e2e-1',
          title: 'E2E Running Session',
          deviceId: 'dev-e2e-1',
          deviceName: 'E2E MacBook',
          workspaceId: 'ws-1',
          workspaceName: 'dsh-connect',
          status: 'running',
          updatedAt: '2026-01-01T00:00:00Z',
        }],
        warnings: [{
          deviceId: 'dev-e2e-2',
          deviceName: 'E2E Windows',
          code: 'snapshot_delayed',
          message: 'Desktop snapshot is delayed',
        }],
      });
    }
    if (path === '/v1/admin/interactions' && method === 'GET') {
      return json({
        interactions: [{
          interactionId: 'interaction-e2e-approval',
          kind: 'approval',
          title: 'E2E production approval',
          toolName: 'bash',
          reason: 'The command modifies the production deployment',
          callId: 'call-e2e-42',
          questions: [],
          deviceId: 'dev-e2e-1',
          deviceName: 'E2E MacBook',
          sessionId: 'session-e2e-1',
          workspaceId: 'ws-1',
          workspaceName: 'dsh-connect',
          createdAt: '2026-01-01T00:00:00Z',
          expiresAt: '2026-01-01T00:02:00Z',
        }],
      });
    }
    if (path === '/v1/admin/approval-policy' && method === 'GET') return json(scenario.approvalPolicy);
    if (path === '/v1/admin/approval-policy' && method === 'PATCH') {
      const input = request.postDataJSON() as ApprovalPolicyPatch;
      scenario.approvalPolicyPatches.push(input);
      scenario.approvalPolicy = {
        ...scenario.approvalPolicy,
        ...input,
        revision: scenario.approvalPolicy.revision + 1,
        updatedAt: '2026-01-01T00:05:00Z',
      };
      return json(scenario.approvalPolicy);
    }
    if (path === '/v1/admin/settings' && method === 'GET') {
      scenario.settingsLoads += 1;
      return json({
        serverUrl: 'https://connect.example.com',
        pairingCodeTTLSeconds: 300,
        mobileAccessTokenTTLSeconds: 900,
        adminSessionTTLSeconds: 43200,
        commandTimeoutSeconds: 30,
        attachmentsMode: 'read',
        maxAttachmentBytes: 20971520,
        attachmentTTLSeconds: 604800,
        goVersion: scenario.goVersion,
        databaseDialect: 'postgres',
        databaseConnected: true,
        generatedAt: '2026-01-03T04:05:06Z',
        databaseUrl: 'postgres://secret-database-password@internal/db',
        bootstrapToken: 'secret-e2e-bootstrap-token',
      });
    }
    if (path === '/v1/admin/system-metrics' && method === 'GET') {
      scenario.metricsLoads += 1;
      if (scenario.metricsStatus === 404) {
        return route.fulfill({
          status: 404,
          contentType: 'text/plain',
          body: '404 page not found\n',
        });
      }
      if (scenario.metricsStatus !== 200) {
        return json({
          error: { code: 'metrics_unavailable', message: 'Process metrics unavailable', retryable: true },
        }, scenario.metricsStatus);
      }
      return json({
        status: 'ok',
        sampledAt: '2026-12-27T04:34:08Z',
        sampleWindowMs: 5003,
        processStartedAt: '2026-12-21T00:16:42Z',
        uptimeSeconds: 533846,
        cpuUsagePercent: 3.8,
        logicalCpuCount: 8,
        memoryRssBytes: 90602291,
        threadCount: 16,
      });
    }
    if (path === '/v1/admin/preview-worker/metrics' && method === 'GET') {
      scenario.workerMetricsLoads += 1;
      if (scenario.workerMetricsMode === 'route_404') {
        return route.fulfill({
          status: 404,
          contentType: 'text/plain',
          body: '404 page not found\n',
        });
      }
      if (scenario.workerMetricsMode === 'unavailable') {
        return json({
          v: 1,
          error: {
            code: 'preview_worker_metrics_unavailable',
            message: 'preview Worker metrics are temporarily unavailable',
            retryable: true,
          },
        }, 503);
      }
      if (scenario.workerMetricsMode === 'forbidden') {
        return json({ v: 1, error: { code: 'forbidden', message: 'Forbidden', retryable: false } }, 403);
      }
      if (scenario.workerMetricsMode === 'unauthorized') {
        return json({ v: 1, error: { code: 'unauthorized', message: 'Invalid session', retryable: false } }, 401);
      }
      if (scenario.workerMetricsMode === 'not_configured') return json({ status: 'not_configured' });
      if (scenario.workerMetricsMode === 'unsupported') return json({ status: 'unsupported' });
      if (scenario.workerMetricsMode === 'invalid') {
        return json({
          status: 'ok',
          workerVersion: '',
          sampledAt: 'not-a-timestamp',
          processStartedAt: '2026-12-24T20:16:42Z',
          uptimeSeconds: -5,
          cpuUsagePercent: 140,
          logicalCpuCount: 0,
          memoryRssBytes: 134846669,
          threadCount: 18,
          sampleWindowMs: 5002,
          activeJobs: 9,
          queuedJobs: -1,
          maxConcurrency: 2,
        });
      }
      const baseWorkerMetrics = {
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
      if (scenario.workerMetricsMode === 'warming_up') {
        return json({
          ...baseWorkerMetrics,
          status: 'warming_up',
          cpuUsagePercent: null,
          sampleWindowMs: null,
          uptimeSeconds: 4,
        });
      }
      if (scenario.workerMetricsMode === 'queued') {
        return json({ ...baseWorkerMetrics, activeJobs: 2, maxConcurrency: 2, queuedJobs: 3 });
      }
      return json(baseWorkerMetrics);
    }
    if (path === '/v1/admin/policies' && method === 'GET') return json({ policies: scenario.policies });
    if (path === '/v1/admin/policies' && method === 'POST') {
      const input = request.postDataJSON() as Scenario['createdPolicies'][number];
      scenario.createdPolicies.push(input);
      const created: MockPolicy = {
        ...input,
        policyId: `policy-e2e-${scenario.createdPolicies.length}`,
        revision: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      };
      scenario.policies.push(created);
      return json(created, 201);
    }
    if (path === '/v1/admin/devices' && method === 'GET') {
      scenario.deviceLoads += 1;
      return json({
        devices: [{
          deviceId: 'dev-e2e-1',
          deviceName: 'E2E MacBook',
          fingerprint: 'AA:BB:CC:DD',
          connectorVersion: '1.0.0',
          status: 'online',
          workspaces: [{ id: 'ws-1', name: 'dsh-connect', path: '/tmp/dsh-connect' }],
          scopes: ['read', 'prompt'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          lastSeenAt: '2026-01-01T00:00:00Z',
          hasToken: true,
        }],
      });
    }
    if (path === '/v1/me/desktop-devices' && method === 'GET') {
      scenario.personalDeviceLoads += 1;
      return json({
        devices: [{
          deviceId: 'dev-member-e2e-1',
          deviceName: 'Member MacBook',
          fingerprint: 'AA:BB:CC:DD',
          connectorVersion: '1.0.0',
          status: 'online',
          workspaces: [{ id: 'ws-1', name: 'dsh-connect', path: '/tmp/dsh-connect' }],
          scopes: ['read'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          hasToken: true,
          ownerUserId: user.id,
        }],
      });
    }
    if (path === '/v1/me/pairing-codes' && method === 'GET') return json({ codes: [] });
    if (path === '/v1/me/mobile-devices' && method === 'GET') return json({ devices: [] });
    if (path === '/v1/admin/mobile-devices') {
      return json({
        devices: [{
          mobileDeviceId: 'mob-e2e-1',
          userId: user.id,
          deviceName: 'E2E iPhone',
          platform: 'ios',
          appVersion: '1.0.0',
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          lastSeenAt: '2026-01-01T00:00:00Z',
        }],
      });
    }
    if (path === '/v1/admin/pairing-codes' && method === 'POST') {
      return json({
        pairingId: 42,
        code: 'DC-TEST-1234',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        serverUrl: 'https://connect.example.com',
      }, 201);
    }
    if (path === '/v1/admin/pairing-codes' && method === 'GET') {
      return json({
        codes: [{
          pairingId: 42,
          state: scenario.pairingState,
          createdAt: '2026-01-01T00:00:00Z',
          expiresAt: '2026-01-01T00:10:00Z',
          deviceId: scenario.pairingState === 'active' ? undefined : 'dev-e2e-1',
        }],
      });
    }
    if (path === '/v1/admin/audit') return json({ entries: [], total: 0, limit: 20, offset: 0 });

    scenario.unexpectedRequests.push(`${method} ${path}`);
    return json({ error: { code: 'unexpected_test_request', message: 'Unexpected mocked request' } }, 500);
  });
  return scenario;
}

test('integrates device tabs and preserves legacy deep links', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/devices');
  await expect(page.getByRole('heading', { name: '设备管理' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '桌面 Connector' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('E2E MacBook', { exact: true })).toBeVisible();

  await page.getByRole('tab', { name: '手机设备' }).click();
  await expect(page).toHaveURL(/\/devices\?tab=mobile$/);
  await expect(page.getByText('E2E iPhone', { exact: true })).toBeVisible();
  await expect(page.getByText('登录设备', { exact: true })).toBeVisible();
  await expect(page.getByText('添加手机', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /生成二维码/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /复制配对码|复制配对链接/ })).toHaveCount(0);

  await page.goto('/pairing');
  await expect(page).toHaveURL(/\/devices$/);
  await expect(page.getByRole('tab', { name: '桌面 Connector' })).toHaveAttribute('aria-selected', 'true');
  await page.goto('/mobile');
  await expect(page).toHaveURL(/\/devices\?tab=mobile$/);
  await expect(page.getByText('E2E iPhone', { exact: true })).toBeVisible();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('tracks the real pairing lifecycle and refreshes devices after completion', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/devices');
  await page.getByRole('button', { name: '添加桌面' }).click();
  await page.getByRole('button', { name: /生成配对码/ }).click();
  await expect(page.getByText('DC-TEST-1234', { exact: true })).toBeVisible();
  await expect(page.getByText('等待桌面 Connector 建立连接', { exact: true })).toBeVisible();

  scenario.pairingState = 'waiting_desktop_authorization';
  await expect(page.getByText('Connector 已连接，等待桌面用户确认', { exact: true })).toBeVisible();
  scenario.pairingState = 'used';
  await expect(page.getByText('桌面已授权并上线', { exact: true })).toBeVisible();
  await expect.poll(() => scenario.deviceLoads).toBeGreaterThanOrEqual(2);

  await page.locator('.ant-modal-footer').getByRole('button', { name: /关\s*闭/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('DC-TEST-1234', { exact: true })).toHaveCount(0);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('creates an access policy with members, desktop workspaces and scopes', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/policies');
  await expect(page.getByRole('heading', { name: '访问策略' })).toBeVisible();
  await page.getByRole('button', { name: '新建策略' }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByLabel('策略名称').fill('E2E Engineering Policy');
  await drawer.getByLabel('策略描述').fill('Created through the mocked Admin API');
  await drawer.getByRole('combobox', { name: '关联成员' }).click();
  await page.getByText('E2E Owner (owner@example.com)', { exact: true }).click();
  await drawer.getByRole('combobox', { name: '关联成员' }).press('Escape');
  await drawer.getByRole('button', { name: '添加规则' }).click();
  await drawer.getByRole('combobox', { name: '规则 1 桌面' }).click();
  await page.getByText('E2E MacBook (dev-e2e-1)', { exact: true }).click();
  await drawer.getByRole('combobox', { name: '规则 1 工作区' }).click();
  await page.getByText('dsh-connect (/tmp/dsh-connect)', { exact: true }).click();
  await drawer.getByRole('combobox', { name: '规则 1 工作区' }).press('Escape');
  await drawer.getByRole('checkbox', { name: 'read', exact: true }).check();
  await drawer.getByRole('checkbox', { name: 'prompt', exact: true }).check();
  await drawer.getByRole('button', { name: '保存策略' }).click();

  await expect(drawer).toHaveCount(0);
  await expect(page.getByText('E2E Engineering Policy', { exact: true })).toBeVisible();
  expect(scenario.createdPolicies).toEqual([{
    name: 'E2E Engineering Policy',
    description: 'Created through the mocked Admin API',
    enabled: true,
    memberIds: [owner.id],
    rules: [{ deviceId: 'dev-e2e-1', workspaceIds: ['ws-1'], scopes: ['read', 'prompt'] }],
  }]);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('loads running session metadata and warnings with manual refresh', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/running');
  await expect(page.getByRole('heading', { name: '运行会话' })).toBeVisible();
  await expect(page.getByText('E2E Running Session', { exact: true })).toBeVisible();
  await expect(page.getByText('session-e2e-1', { exact: true })).toBeVisible();
  await expect(page.getByText('dsh-connect', { exact: true })).toBeVisible();
  await expect(page.getByText('部分桌面未返回，当前为部分快照', { exact: true })).toBeVisible();
  await expect(page.getByText(/Desktop snapshot is delayed/)).toBeVisible();

  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect.poll(() => scenario.sessionLoads).toBeGreaterThanOrEqual(2);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('saves approval policy with revision and refreshes the remote switch', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/approvals');
  await expect(page.getByRole('heading', { name: '远程审批' })).toBeVisible();
  await expect(page.getByText('E2E production approval', { exact: true })).toBeVisible();
  await expect(page.getByText('一次性、超时失败关闭，桌面链保留', { exact: true })).toBeVisible();
  await expect(page.getByText('移动端待接入', { exact: true })).toBeVisible();

  await page.getByRole('switch', { name: '远程审批' }).click();
  const ttlInput = page.getByRole('spinbutton', { name: '审批 TTL（秒）' });
  await ttlInput.click();
  await ttlInput.press('ControlOrMeta+A');
  await ttlInput.pressSequentially('86400');
  await page.getByRole('button', { name: '保存审批策略' }).click();

  await expect.poll(() => scenario.approvalPolicyPatches.length).toBe(1);
  expect(scenario.approvalPolicyPatches).toEqual([{ remoteEnabled: false, ttlSeconds: 86400, revision: 4 }]);
  await expect(page.getByRole('switch', { name: '远程审批' })).not.toBeChecked();
  await expect(page.getByRole('spinbutton', { name: '审批 TTL（秒）' })).toHaveValue('86400');
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('reads runtime settings without rendering unexpected secret fields', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '系统设置' })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('Rust 版本', { exact: true })).toBeVisible();
  await expect(page.getByText('rustc 1.100.1', { exact: true })).toBeVisible();
  await expect(page.getByText('postgres', { exact: true })).toBeVisible();
  await expect(page.getByText('postgresql', { exact: true })).toHaveCount(0);
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.getByText('APNs / FCM 推送', { exact: true })).toBeVisible();
  await expect(page.getByText('锁屏通知隐私', { exact: true })).toBeVisible();
  await expect(page.getByText('未接入', { exact: true })).toHaveCount(2);
  await expect(page.getByText(/secret-database-password/)).toHaveCount(0);
  await expect(page.getByText('secret-e2e-bootstrap-token', { exact: true })).toHaveCount(0);

  const serverMetricsCard = page.getByTestId('system-metrics-card');
  const workerMetricsCard = page.getByTestId('preview-worker-card');
  await expect(serverMetricsCard.getByText('Server 资源占用', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('当前 Server 进程', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('86.4 MiB', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('6 天 4 小时', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('16', { exact: true })).toBeVisible();

  await expect(workerMetricsCard.getByText('Preview Worker 资源与任务', { exact: true })).toBeVisible();
  await expect(workerMetricsCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(workerMetricsCard.getByText('6.4%', { exact: true })).toBeVisible();
  await expect(workerMetricsCard.getByText('128.6 MiB', { exact: true })).toBeVisible();
  await expect(workerMetricsCard.getByTestId('preview-worker-version')).toHaveText('0.4.1');
  await expect(page.getByText(/演示数据/)).toHaveCount(0);

  expect(scenario.settingsLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.metricsLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.workerMetricsLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('labels rustc goVersion as Rust 版本 and renders process metrics', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.goVersion = 'rustc 1.100.1';
  await page.goto('/settings');

  await expect(page.getByText('Rust 版本', { exact: true })).toBeVisible();
  await expect(page.getByText('rustc 1.100.1', { exact: true })).toBeVisible();
  await expect(page.getByText('Go 版本', { exact: true })).toHaveCount(0);
  const serverMetricsCard = page.getByTestId('system-metrics-card');
  await expect(serverMetricsCard.getByText('Server 资源占用', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('3.8%', { exact: true })).toBeVisible();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('treats plain-text 404 system-metrics as unsupported while keeping settings healthy and allowing manual re-probe', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.metricsStatus = 404;
  await page.goto('/settings');

  const serverMetricsCard = page.getByTestId('system-metrics-card');
  await expect(serverMetricsCard.getByText('当前后端不支持进程资源指标', { exact: true })).toBeVisible();
  await expect(
    serverMetricsCard.getByText('当前 Server 未提供进程资源指标接口；可能为未启用 API 模式、较早版本或未开放该扩展的后端', { exact: true }),
  ).toBeVisible();
  await expect(serverMetricsCard.getByText('当前 Server 进程', { exact: true })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('指标可用', { exact: true })).toHaveCount(0);

  // Dev StrictMode may abort and replay the initial effect; once settled, 404 stops auto polling.
  await expect.poll(() => scenario.metricsLoads).toBeGreaterThanOrEqual(1);
  const settledLoads = scenario.metricsLoads;
  await page.waitForTimeout(1_500);
  expect(scenario.metricsLoads).toBe(settledLoads);

  // Manual refresh re-probes the endpoint; repeated 404 keeps the neutral unsupported state.
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect.poll(() => scenario.metricsLoads).toBe(settledLoads + 1);
  await expect(serverMetricsCard.getByText('当前后端不支持进程资源指标', { exact: true })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();

  // Once the backend provides metrics, manual re-probe restores live cards.
  scenario.metricsStatus = 200;
  await serverMetricsCard.getByRole('button', { name: /重新检测/ }).click();
  await expect(serverMetricsCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(serverMetricsCard.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('当前后端不支持进程资源指标', { exact: true })).toHaveCount(0);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('renders Preview Worker main and secondary metrics, queue pressure and warming_up without overflow', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('Preview Worker 资源与任务', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('独立服务 · 当前 Worker 进程', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(workerCard.getByTestId('preview-worker-metric-cpu')).toContainText('6.4%');
  await expect(workerCard.getByTestId('preview-worker-metric-memory')).toContainText('128.6 MiB');
  await expect(workerCard.getByTestId('preview-worker-metric-active')).toContainText('1 / 2 个槽位');
  await expect(workerCard.getByTestId('preview-worker-metric-queued')).toContainText('0 个');
  await expect(workerCard.getByTestId('preview-worker-version')).toHaveText('0.4.1');
  await expect(workerCard.getByTestId('preview-worker-uptime')).toHaveText('2 天 8 小时');
  await expect(workerCard.getByTestId('preview-worker-threads')).toHaveText('18 个');
  await expect(workerCard.getByText(/CPU\/RSS 仅统计 Worker 主进程，不含 LibreOffice 子进程/)).toBeVisible();
  await expect(workerCard.getByText(/指标可用不代表每一次文档转换均成功/)).toBeVisible();

  const serverBox = await serverCard.boundingBox();
  const workerBox = await workerCard.boundingBox();
  expect(serverBox).not.toBeNull();
  expect(workerBox).not.toBeNull();
  expect(workerBox!.y).toBeGreaterThan(serverBox!.y);

  // Full slots + queued jobs highlight task pressure while keeping metrics status separate.
  scenario.workerMetricsMode = 'queued';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(workerCard.getByTestId('preview-worker-metric-active')).toContainText('2 / 2 个槽位');
  await expect(workerCard.getByTestId('preview-worker-metric-queued')).toContainText('3 个');
  await expect(workerCard.getByText('排队中', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();

  scenario.workerMetricsMode = 'warming_up';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(workerCard.getByText('正在建立 CPU 采样窗口，其余可用指标正常显示', { exact: true })).toBeVisible();
  await expect(workerCard.getByTestId('preview-worker-metric-cpu')).toContainText('—');
  await expect(workerCard.getByTestId('preview-worker-metric-cpu')).toContainText('采样中');
  await expect(workerCard.getByTestId('preview-worker-metric-cpu')).not.toContainText('0%');
  await expect(workerCard.getByTestId('preview-worker-metric-memory')).toContainText('128.6 MiB');
  await expect(workerCard.getByTestId('preview-worker-uptime')).toHaveText('4 秒');

  for (const viewport of [{ width: 800, height: 960 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect(workerCard.getByText('Preview Worker 资源与任务', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('stops Preview Worker polling on not_configured including 60s timers and foreground catch-up, then resumes on ok', async ({ page }) => {
  await page.clock.install();
  const scenario = await mockAdminApi(page);
  scenario.workerMetricsMode = 'not_configured';
  await page.goto('/settings');

  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('未配置 Office 转换 Worker；PDF 原文件预览不受影响', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('未配置', { exact: true })).toBeVisible();
  await expect(page.getByTestId('system-metrics-card').getByText('指标可用', { exact: true })).toBeVisible();

  await expect.poll(() => scenario.workerMetricsLoads).toBeGreaterThanOrEqual(1);
  await page.clock.runFor(1_000);
  const settledLoads = scenario.workerMetricsLoads;
  await page.clock.runFor(60_000);
  expect(scenario.workerMetricsLoads).toBe(settledLoads);

  // Visibility hidden -> visible triggers Server catch-up but never Worker auto catch-up.
  const serverLoadsBefore = scenario.metricsLoads;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(100);
  expect(scenario.workerMetricsLoads).toBe(settledLoads);
  expect(scenario.metricsLoads).toBeGreaterThan(serverLoadsBefore);

  // Manual refresh re-probes once but stays stopped when still not_configured.
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect.poll(() => scenario.workerMetricsLoads).toBe(settledLoads + 1);
  await page.clock.runFor(30_000);
  expect(scenario.workerMetricsLoads).toBe(settledLoads + 1);
  await expect(workerCard.getByText('未配置 Office 转换 Worker；PDF 原文件预览不受影响', { exact: true })).toBeVisible();

  // Worker becomes configured: card manual re-probe restores metrics and auto polling.
  scenario.workerMetricsMode = 'ok';
  await workerCard.getByRole('button', { name: /重新检测/ }).click();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();

  const recoveredLoads = scenario.workerMetricsLoads;
  await page.clock.runFor(10_000);
  await expect.poll(() => scenario.workerMetricsLoads).toBeGreaterThan(recoveredLoads);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('treats Preview Worker unsupported 200 and plain-text route 404 as stopped unsupported while Server stays healthy', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.workerMetricsMode = 'unsupported';
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('当前 Server 或 Worker 不支持进程资源监控，可手动重新检测', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('不支持', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('独立服务 · 当前 Worker 进程', { exact: true })).toBeVisible();
  await expect(serverCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(serverCard.getByText('3.8%', { exact: true })).toBeVisible();

  await expect.poll(() => scenario.workerMetricsLoads).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(300);
  const settledLoads = scenario.workerMetricsLoads;
  await page.waitForTimeout(1_200);
  expect(scenario.workerMetricsLoads).toBe(settledLoads);

  // Route-level plain-text 404 from old Server also maps to unsupported on manual re-probe.
  scenario.workerMetricsMode = 'route_404';
  await workerCard.getByRole('button', { name: /重新检测/ }).click();
  await expect.poll(() => scenario.workerMetricsLoads).toBe(settledLoads + 1);
  await expect(workerCard.getByText('当前 Server 或 Worker 不支持进程资源监控，可手动重新检测', { exact: true })).toBeVisible();
  await expect(serverCard.getByText('指标可用', { exact: true })).toBeVisible();

  scenario.workerMetricsMode = 'ok';
  await workerCard.getByRole('button', { name: /重新检测/ }).click();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('keeps old Worker values on preview_worker_metrics_unavailable 503 without logout or Server/DB impact', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();

  scenario.workerMetricsMode = 'unavailable';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(workerCard.getByText('Worker 监控暂时不可用；Server 指标与数据库状态不受影响', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('刷新失败', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();
  await expect(workerCard.getByTestId('preview-worker-metrics-grid')).toHaveAttribute('data-stale', 'false');

  // Server metrics and DB health are untouched; Admin session is NOT logged out by Worker 503.
  await expect(serverCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(serverCard.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /登\s*录/ })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('dsh-connect.admin.session'))).toBe('e2e-browser-session');

  scenario.workerMetricsMode = 'ok';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('handles initial Worker 503 retry and rejects invalid 200 payloads without overwriting good values', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.workerMetricsMode = 'unavailable';
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('暂不可用', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('Worker 监控暂时不可用；Server 指标与数据库状态不受影响', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('检查 office-preview profile、Server–Worker 内网连通和 Token 配置', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('6.4%', { exact: true })).toHaveCount(0);
  await expect(serverCard.getByText('指标可用', { exact: true })).toBeVisible();

  scenario.workerMetricsMode = 'ok';
  await workerCard.getByRole('button', { name: /重\s*试/ }).click();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();

  // Invalid runtime payload keeps last good values and shows failure warning instead.
  scenario.workerMetricsMode = 'invalid';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(workerCard.getByText('刷新失败', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();
  await expect(workerCard.getByTestId('preview-worker-version')).toHaveText('0.4.1');
  await expect(workerCard.getByText('140%', { exact: true })).toHaveCount(0);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('handles Worker 403 locally while Admin 401 from Worker endpoint follows existing global sign-out', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.workerMetricsMode = 'forbidden';
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  await expect(workerCard.getByText('当前账号无权限查看 Preview Worker 指标', { exact: true })).toBeVisible();
  await expect(workerCard.getByText('无权限', { exact: true })).toBeVisible();
  await expect(serverCard.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /登\s*录/ })).toHaveCount(0);

  scenario.workerMetricsMode = 'ok';
  await workerCard.getByRole('button', { name: /重\s*试/ }).click();
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();

  // A real Admin 401 (expired Admin token) still follows existing global unauthorized rules.
  scenario.workerMetricsMode = 'unauthorized';
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect(page.getByRole('button', { name: /登\s*录/ })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('dsh-connect.admin.session'))).toBeNull();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('marks Preview Worker stale after 30s without success in browser and recovers on next poll', async ({ page }) => {
  await page.clock.install();
  const scenario = await mockAdminApi(page);
  await page.goto('/settings');

  const serverCard = page.getByTestId('system-metrics-card');
  const workerCard = page.getByTestId('preview-worker-card');
  const grid = workerCard.getByTestId('preview-worker-metrics-grid');
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();

  scenario.workerMetricsMode = 'unavailable';
  await page.clock.runFor(10_000);
  await expect(workerCard.getByText('刷新失败', { exact: true })).toBeVisible();
  await expect(grid).toHaveAttribute('data-stale', 'false');

  await page.clock.runFor(19_000); // 29s since last success
  await expect(grid).toHaveAttribute('data-stale', 'false');
  await expect(workerCard.getByText('数据可能已过期', { exact: true })).toHaveCount(0);

  await page.clock.runFor(2_000); // 31s since last success
  await expect(workerCard.getByText('数据可能已过期', { exact: true })).toBeVisible();
  await expect(grid).toHaveAttribute('data-stale', 'true');
  await expect(workerCard.getByText('6.4%', { exact: true })).toBeVisible();
  // Server metrics stayed fresh on their own independent success timestamps.
  await expect(serverCard.getByText('指标可用', { exact: true })).toBeVisible();

  // Hide aborts and pauses timers; returning visible while failing still skips stopped flags only.
  scenario.workerMetricsMode = 'ok';
  await page.clock.runFor(9_000); // next 10s poll at t=40s
  await expect(workerCard.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(grid).toHaveAttribute('data-stale', 'false');
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('shows grouped navigation without changing routes or role visibility', async ({ page }) => {
  await mockAdminApi(page);
  await page.goto('/overview');
  const nav = page.locator('.admin-sidebar-nav');
  await expect(nav.locator('.ant-menu-item-group-title')).toHaveText(['工作台', '资源与权限', '系统']);
  await expect(nav.locator('.ant-menu-item')).toHaveText([
    '概览', '运行会话', '远程审批', '用户与角色', '内测邀请', '设备管理', '访问策略', '审计日志', '系统设置',
  ]);
  await nav.getByText('运行会话', { exact: true }).click();
  await expect(page).toHaveURL(/\/running$/);
  await expect(nav.locator('.ant-menu-item-selected')).toContainText('运行会话');

  const auditor: MockUser = { ...owner, id: 'usr-auditor-e2e', role: 'auditor' };
  const auditorPage = await page.context().newPage();
  await mockAdminApi(auditorPage, auditor);
  await auditorPage.goto('/overview');
  await expect(auditorPage.locator('.admin-sidebar-nav .ant-menu-item-group-title')).toHaveText(['工作台', '资源与权限', '系统']);
  await expect(auditorPage.locator('.admin-sidebar-nav .ant-menu-item')).toHaveCount(8);
  await expect(auditorPage.locator('.admin-sidebar-nav')).not.toContainText('系统设置');
  await auditorPage.close();
});

test('redirects member management routes to the personal workbench without global requests', async ({ page }) => {
  const member: MockUser = { ...owner, id: 'usr-member-e2e', displayName: 'E2E Member', role: 'member' };
  const scenario = await mockAdminApi(page, member);
  await page.goto('/devices');
  await expect(page).toHaveURL(/\/my\/devices$/);
  await expect(page.getByRole('heading', { name: '我的设备' })).toBeVisible();
  await expect(page.getByText('Member MacBook', { exact: true })).toBeVisible();
  await expect(page.locator('.admin-sidebar-nav .ant-menu-item')).toHaveText(['我的设备', '登录设备']);
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加桌面' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /添加设备/ })).toBeVisible();
  await expect(page.getByText('当前账号没有全局管理权限', { exact: true })).toHaveCount(0);
  expect(scenario.deviceLoads).toBe(0);
  expect(scenario.personalDeviceLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.unexpectedRequests).toEqual([]);

  await page.locator('.admin-sidebar-nav').getByText('登录设备', { exact: true }).click();
  await expect(page).toHaveURL(/\/my\/mobile-devices$/);
  await expect(page.getByRole('heading', { name: '登录设备' })).toBeVisible();
  await expect(page.getByText(/不标记“当前设备”/)).toBeVisible();
  expect(scenario.deviceLoads).toBe(0);
  expect(scenario.unexpectedRequests).toEqual([]);
});
