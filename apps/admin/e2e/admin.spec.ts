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

interface Scenario {
  pairingState: 'active' | 'waiting_desktop_authorization' | 'used' | 'expired';
  deviceLoads: number;
  personalDeviceLoads: number;
  sessionLoads: number;
  settingsLoads: number;
  metricsLoads: number;
  metricsStatus: number;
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
    goVersion: 'go1.26.0',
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
  await expect(page.getByText('Go 版本', { exact: true })).toBeVisible();
  await expect(page.getByText('go1.26.0', { exact: true })).toBeVisible();
  await expect(page.getByText('Rust 版本', { exact: true })).toHaveCount(0);
  await expect(page.getByText('postgres', { exact: true })).toBeVisible();
  await expect(page.getByText('postgresql', { exact: true })).toHaveCount(0);
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.getByText('APNs / FCM 推送', { exact: true })).toBeVisible();
  await expect(page.getByText('锁屏通知隐私', { exact: true })).toBeVisible();
  await expect(page.getByText('未接入', { exact: true })).toHaveCount(2);
  await expect(page.getByText(/secret-database-password/)).toHaveCount(0);
  await expect(page.getByText('secret-e2e-bootstrap-token', { exact: true })).toHaveCount(0);

  await expect(page.getByText('Server 资源占用', { exact: true })).toBeVisible();
  await expect(page.getByText('当前 Server 进程', { exact: true })).toBeVisible();
  await expect(page.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(page.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('86.4 MiB', { exact: true })).toBeVisible();
  await expect(page.getByText('6 天 4 小时', { exact: true })).toBeVisible();
  await expect(page.getByText('16', { exact: true })).toBeVisible();
  await expect(page.getByText(/演示数据/)).toHaveCount(0);

  expect(scenario.settingsLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.metricsLoads).toBeGreaterThanOrEqual(1);
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('labels rustc goVersion as Rust 版本 and renders process metrics', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.goVersion = 'rustc 1.100.1';
  await page.goto('/settings');

  await expect(page.getByText('Rust 版本', { exact: true })).toBeVisible();
  await expect(page.getByText('rustc 1.100.1', { exact: true })).toBeVisible();
  await expect(page.getByText('Go 版本', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Server 资源占用', { exact: true })).toBeVisible();
  await expect(page.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(page.getByText('3.8%', { exact: true })).toBeVisible();
  expect(scenario.unexpectedRequests).toEqual([]);
});

test('treats plain-text 404 system-metrics as unsupported while keeping settings healthy and allowing manual re-probe', async ({ page }) => {
  const scenario = await mockAdminApi(page);
  scenario.metricsStatus = 404;
  await page.goto('/settings');

  await expect(page.getByText('当前后端不支持进程资源指标', { exact: true })).toBeVisible();
  await expect(
    page.getByText('当前 Server 未提供进程资源指标接口；可能为未启用 API 模式、较早版本或未开放该扩展的后端', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('当前 Server 进程', { exact: true })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.getByText('指标可用', { exact: true })).toHaveCount(0);

  // Dev StrictMode may abort and replay the initial effect; once settled, 404 stops auto polling.
  await expect.poll(() => scenario.metricsLoads).toBeGreaterThanOrEqual(1);
  const settledLoads = scenario.metricsLoads;
  await page.waitForTimeout(1_500);
  expect(scenario.metricsLoads).toBe(settledLoads);

  // Manual refresh re-probes the endpoint; repeated 404 keeps the neutral unsupported state.
  await page.getByRole('button', { name: /刷\s*新/ }).click();
  await expect.poll(() => scenario.metricsLoads).toBe(settledLoads + 1);
  await expect(page.getByText('当前后端不支持进程资源指标', { exact: true })).toBeVisible();
  await expect(page.getByText('https://connect.example.com', { exact: true })).toBeVisible();

  // Once the backend provides metrics, manual re-probe restores live cards.
  scenario.metricsStatus = 200;
  await page.getByRole('button', { name: '重新检测' }).click();
  await expect(page.getByText('指标可用', { exact: true })).toBeVisible();
  await expect(page.getByText('3.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('当前后端不支持进程资源指标', { exact: true })).toHaveCount(0);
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
