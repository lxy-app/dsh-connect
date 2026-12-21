import { expect, test } from '@playwright/test';

const member = {
  id: 'usr-invited-e2e',
  email: 'guest@example.com',
  displayName: 'Invited Guest',
  role: 'member',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

test('activates through the public deep link and opens the personal first-device wizard', async ({ page }) => {
  const publicAuthorizationHeaders: Array<string | undefined> = [];
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
    });
    if (path.startsWith('/v1/invitations/')) {
      publicAuthorizationHeaders.push(request.headers().authorization);
    }
    if (path === '/v1/invitations/validate') {
      return json({ invitationId: 'inv-e2e', expiresAt: '2026-01-08T00:00:00Z' });
    }
    if (path === '/v1/invitations/email-verifications') {
      return json({
        verificationId: 'ivf-e2e', email: 'guest@example.com',
        expiresAt: '2026-01-01T00:15:00Z', resendAfterSeconds: 60,
      }, 201);
    }
    if (path === '/v1/invitations/email-verifications/ivf-e2e/confirm') {
      return json({
        invitationId: 'inv-e2e', email: 'guest@example.com',
        activationToken: 'iva-e2e', expiresAt: '2026-01-01T00:15:00Z',
      });
    }
    if (path === '/v1/invitations/activate') {
      return json({ token: 'adm-invited-e2e', expiresAt: '2026-01-01T12:00:00Z', user: member }, 201);
    }
    if (path === '/v1/me/desktop-devices') return json({ devices: [] });
    if (path === '/v1/me/pairing-codes') return json({ codes: [] });
    return json({ v: 1, error: { code: 'not_found', message: 'unexpected test route', retryable: false } }, 404);
  });

  await page.goto('/activate#code=DSHC-E2E-CODE');
  await expect(page.getByLabel('邀请码')).toHaveValue('DSHC-E2E-CODE');
  await page.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }).click();
  await expect(page.getByLabel('邮箱')).toBeVisible();
  await expect(page).toHaveURL(/\/activate$/);
  await page.getByLabel('邮箱').fill('guest@example.com');
  await page.getByRole('button', { name: /发\s*送\s*验\s*证\s*码/ }).click();
  await page.getByLabel('6 位验证码').fill('123456');
  await page.getByRole('button', { name: /确\s*认\s*邮\s*箱\s*并\s*继\s*续/ }).click();
  await page.getByLabel('显示名称').fill('Invited Guest');
  await page.getByLabel('密码', { exact: true }).fill('password-123');
  await page.getByLabel('确认密码').fill('password-123');
  await page.getByRole('checkbox', { name: '我已阅读并同意服务条款' }).check();
  await page.getByRole('checkbox', { name: '我已阅读并同意隐私政策' }).check();
  await page.getByRole('button', { name: /完\s*成\s*激\s*活/ }).click();

  await expect(page).toHaveURL(/\/my\/devices\?guide=first-device$/);
  await expect(page.getByText('账号已激活，接入你的第一台桌面设备')).toBeVisible();
  await expect(page.getByRole('button', { name: /生成配对码/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('dsh-connect.admin.session'))).toBe('adm-invited-e2e');
  expect(publicAuthorizationHeaders).toHaveLength(4);
  expect(publicAuthorizationHeaders.every((value) => value === undefined)).toBe(true);
});

test('shows an invalid-code state and keeps the narrow activation page usable', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/v1/invitations/validate', async (route) => {
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ v: 1, error: { code: 'invitation_invalid', message: 'invalid', retryable: false } }),
    });
  });
  await page.goto('/activate#code=BAD-CODE');
  await page.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }).click();
  await expect(page.getByText('邀请码无效，请检查后重试')).toBeVisible();
  await expect(page.getByLabel('邀请码')).toHaveValue('BAD-CODE');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('activation-invalid-narrow.png'), fullPage: true });
});
