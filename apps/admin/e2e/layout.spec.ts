import { expect, test } from '@playwright/test';

test('keeps navigation and header fixed while only the main content scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.addInitScript(() => {
    localStorage.setItem('dsh-connect.admin.session', 'layout-e2e-session');
    localStorage.setItem('dsh-connect.admin.theme', 'light');
  });
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path === '/v1/admin/auth/me' ? {
      id: 'usr-layout-owner', email: 'owner@example.com', displayName: 'Layout Owner', role: 'owner', status: 'active',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } : {
      devices: { total: 0, online: 0, offline: 0, waiting: 0, revoked: 0 },
      users: { total: 1, active: 1, disabled: 0 }, auditEntries: 0, recentActivity: [],
      activeSessions: 0, todayPrompts: 0, pendingInteractions: 0,
      promptTrend: [], sessions: [], pendingRequests: [], warnings: [],
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.goto('/overview');
  await expect(page.locator('.admin-content .ant-spin-spinning')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '概览', exact: true })).toBeVisible();

  await page.locator('.admin-content').evaluate((content) => {
    const filler = document.createElement('div');
    filler.className = 'layout-e2e-filler';
    filler.style.height = '1600px';
    content.appendChild(filler);
  });

  const content = page.locator('.admin-content');
  await expect(content).toHaveCSS('overflow-y', 'auto');
  expect(await page.locator('.admin-shell').evaluate((shell) => Math.round(shell.getBoundingClientRect().height))).toBe(700);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  expect(await content.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

  const sidebarBefore = await page.locator('.admin-sidebar').boundingBox();
  const headerBefore = await page.locator('.admin-header').boundingBox();
  await content.evaluate((element) => { element.scrollTop = 400; });
  await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBe(400);
  expect(await page.locator('.admin-sidebar').boundingBox()).toEqual(sidebarBefore);
  expect(await page.locator('.admin-header').boundingBox()).toEqual(headerBefore);
  expect(await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(0);

  await page.getByRole('menuitem', { name: /运行会话/ }).click();
  await expect(page.locator('.admin-header').getByText('运行会话', { exact: true })).toBeVisible();
  await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
});
