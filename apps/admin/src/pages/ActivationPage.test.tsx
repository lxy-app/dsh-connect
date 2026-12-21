import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { AdminThemeProvider } from '../theme/ThemeProvider';
import { ActivationPage } from './ActivationPage';

const apiMocks = vi.hoisted(() => ({
  validateInvitation: vi.fn(),
  createInvitationEmailVerification: vi.fn(),
  confirmInvitationEmailVerification: vi.fn(),
}));
const activateMock = vi.hoisted(() => vi.fn());
const useAuthMock = vi.hoisted(() => vi.fn());
const randomUUIDMock = vi.hoisted(() => vi.fn());

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    publicApi: {
      validateInvitation: apiMocks.validateInvitation,
      createInvitationEmailVerification: apiMocks.createInvitationEmailVerification,
      confirmInvitationEmailVerification: apiMocks.confirmInvitationEmailVerification,
    },
  };
});

vi.mock('../auth/AuthProvider', () => ({ useAuth: useAuthMock }));

const REQUEST_ID = '00000000-0000-4000-8000-000000000001' as const;
const INVITATION_ID = 'invitation-1';
const VERIFICATION_ID = 'verification-1';
const ACTIVATION_TOKEN = 'activation-token-1';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

function renderPage(initialEntry = '/activate') {
  return render(
    <AdminThemeProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes>
          <Route path="/activate" element={<ActivationPage />} />
          <Route path="/my/devices" element={<div>首台设备引导</div>} />
        </Routes>
      </MemoryRouter>
    </AdminThemeProvider>,
  );
}

async function advanceToEmail(user: ReturnType<typeof userEvent.setup>, code = 'INVITE-1') {
  await user.type(screen.getByLabelText('邀请码'), code);
  await user.click(screen.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }));
  await screen.findByLabelText('邮箱');
}

async function advanceToAccount(user: ReturnType<typeof userEvent.setup>) {
  await advanceToEmail(user);
  await user.type(screen.getByLabelText('邮箱'), 'guest@example.com');
  await user.click(screen.getByRole('button', { name: /发\s*送\s*验\s*证\s*码/ }));
  await screen.findByText('验证码已发送至 guest@example.com');
  await user.type(screen.getByLabelText('6 位验证码'), '123456');
  await user.click(screen.getByRole('button', { name: /确\s*认\s*邮\s*箱\s*并\s*继\s*续/ }));
  await screen.findByLabelText('显示名称');
}

async function fillAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('显示名称'), 'Guest User');
  await user.type(screen.getByLabelText('密码', { selector: 'input' }), 'password-1');
  await user.type(screen.getByLabelText('确认密码'), 'password-1');
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意服务条款' }));
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意隐私政策' }));
}

beforeEach(() => {
  Object.values(apiMocks).forEach((mock) => mock.mockReset());
  activateMock.mockReset();
  useAuthMock.mockReset();
  randomUUIDMock.mockReset();
  useAuthMock.mockReturnValue({ activate: activateMock });
  randomUUIDMock.mockReturnValue(REQUEST_ID);
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(randomUUIDMock);
  apiMocks.validateInvitation.mockResolvedValue({
    invitationId: INVITATION_ID,
    expiresAt: '2026-01-01T00:10:00Z',
  });
  apiMocks.createInvitationEmailVerification.mockResolvedValue({
    verificationId: VERIFICATION_ID,
    email: 'guest@example.com',
    expiresAt: '2026-01-01T00:10:00Z',
    resendAfterSeconds: 60,
  });
  apiMocks.confirmInvitationEmailVerification.mockResolvedValue({
    invitationId: INVITATION_ID,
    email: 'guest@example.com',
    activationToken: ACTIVATION_TOKEN,
    expiresAt: '2026-01-01T00:15:00Z',
  });
  activateMock.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('prefills the invitation code from query and removes it after validation', async () => {
  const user = userEvent.setup();
  renderPage('/activate?code=INVITE-FROM-QUERY&source=email');

  expect(screen.getByLabelText('邀请码')).toHaveValue('INVITE-FROM-QUERY');
  await user.click(screen.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }));

  await screen.findByLabelText('邮箱');
  expect(apiMocks.validateInvitation).toHaveBeenCalledWith('INVITE-FROM-QUERY');
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/activate$/));
  expect(screen.getByTestId('location')).not.toHaveTextContent('code=');
  expect(screen.getByTestId('location')).not.toHaveTextContent('source=');
});

it('prefills a fragment invitation code without exposing it in the URL after validation', async () => {
  const user = userEvent.setup();
  renderPage('/activate#code=INVITE-FROM-FRAGMENT');

  expect(screen.getByLabelText('邀请码')).toHaveValue('INVITE-FROM-FRAGMENT');
  await user.click(screen.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }));

  await screen.findByLabelText('邮箱');
  expect(apiMocks.validateInvitation).toHaveBeenCalledWith('INVITE-FROM-FRAGMENT');
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/activate$/));
  expect(screen.getByTestId('location')).not.toHaveTextContent('INVITE-FROM-FRAGMENT');
});

it('completes all three steps and navigates to the first-device guide', async () => {
  const user = userEvent.setup();
  renderPage();
  await advanceToAccount(user);

  expect(apiMocks.createInvitationEmailVerification).toHaveBeenCalledWith({
    invitationId: INVITATION_ID,
    email: 'guest@example.com',
  });
  expect(apiMocks.confirmInvitationEmailVerification).toHaveBeenCalledWith(VERIFICATION_ID, '123456');
  await fillAccount(user);
  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));

  await screen.findByText('首台设备引导');
  expect(activateMock).toHaveBeenCalledWith({
    requestId: REQUEST_ID,
    verificationId: VERIFICATION_ID,
    activationToken: ACTIVATION_TOKEN,
    displayName: 'Guest User',
    password: 'password-1',
    acceptedTerms: true,
    acceptedPrivacy: true,
  });
  expect(screen.getByTestId('location')).toHaveTextContent('/my/devices?guide=first-device');
  expect(screen.queryByLabelText('密码', { selector: 'input' })).not.toBeInTheDocument();
});

it('validates password strength, confirmation and required agreements', async () => {
  const user = userEvent.setup();
  renderPage();
  await advanceToAccount(user);

  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));
  expect(await screen.findByText('请输入显示名称')).toBeInTheDocument();
  expect(screen.getByText('请输入密码')).toBeInTheDocument();
  expect(screen.getByText('请阅读并同意服务条款')).toBeInTheDocument();
  expect(screen.getByText('请阅读并同意隐私政策')).toBeInTheDocument();
  expect(activateMock).not.toHaveBeenCalled();

  await user.type(screen.getByLabelText('显示名称'), 'Guest User');
  await user.type(screen.getByLabelText('密码', { selector: 'input' }), 'short');
  await user.type(screen.getByLabelText('确认密码'), 'different');
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意服务条款' }));
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意隐私政策' }));
  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));

  expect(await screen.findByText('密码至少 8 位', { selector: '.ant-form-item-explain-error' })).toBeInTheDocument();
  expect(screen.getByText('两次输入的密码不一致')).toBeInTheDocument();
  expect(activateMock).not.toHaveBeenCalled();
});

it('maps an invalid invitation code and remains on the first step', async () => {
  apiMocks.validateInvitation.mockRejectedValue(new ApiError(400, 'invitation_invalid', 'invalid'));
  const user = userEvent.setup();
  renderPage('/activate?code=BAD-CODE');

  await user.click(screen.getByRole('button', { name: /验\s*证\s*邀\s*请\s*码/ }));

  expect(await screen.findByText('邀请码无效，请检查后重试')).toBeInTheDocument();
  expect(screen.getByLabelText('邀请码')).toHaveValue('BAD-CODE');
  expect(screen.queryByLabelText('邮箱')).not.toBeInTheDocument();
  expect(screen.getByTestId('location')).toHaveTextContent('code=BAD-CODE');
});

it('rejects passwords beyond the bcrypt byte limit before submission', async () => {
  const user = userEvent.setup();
  renderPage();
  await advanceToAccount(user);

  const password = 'p'.repeat(73);
  await user.type(screen.getByLabelText('显示名称'), 'Guest User');
  await user.type(screen.getByLabelText('密码', { selector: 'input' }), password);
  await user.type(screen.getByLabelText('确认密码'), password);
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意服务条款' }));
  await user.click(screen.getByRole('checkbox', { name: '我已阅读并同意隐私政策' }));
  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));

  expect(await screen.findByText('密码的 UTF-8 编码最多 72 字节')).toBeInTheDocument();
  expect(activateMock).not.toHaveBeenCalled();
});

it('validates email format and maps an unavailable email error', async () => {
  const user = userEvent.setup();
  renderPage();
  await advanceToEmail(user);

  await user.type(screen.getByLabelText('邮箱'), 'not-an-email');
  await user.click(screen.getByRole('button', { name: /发\s*送\s*验\s*证\s*码/ }));
  expect(await screen.findByText('邮箱格式不正确')).toBeInTheDocument();
  expect(apiMocks.createInvitationEmailVerification).not.toHaveBeenCalled();

  apiMocks.createInvitationEmailVerification.mockRejectedValue(
    new ApiError(409, 'invitation_email_unavailable', 'unavailable'),
  );
  await user.clear(screen.getByLabelText('邮箱'));
  await user.type(screen.getByLabelText('邮箱'), 'other@example.com');
  await user.click(screen.getByRole('button', { name: /发\s*送\s*验\s*证\s*码/ }));

  expect(await screen.findByText('当前未配置验证邮件服务，请联系邀请人或管理员')).toBeInTheDocument();
  expect(screen.getByLabelText('6 位验证码')).toBeDisabled();
});

it('maps an invalid email verification code without advancing', async () => {
  apiMocks.confirmInvitationEmailVerification.mockRejectedValue(
    new ApiError(400, 'email_verification_invalid', 'invalid'),
  );
  const user = userEvent.setup();
  renderPage();
  await advanceToEmail(user);
  await user.type(screen.getByLabelText('邮箱'), 'guest@example.com');
  await user.click(screen.getByRole('button', { name: /发\s*送\s*验\s*证\s*码/ }));
  await screen.findByText('验证码已发送至 guest@example.com');
  await user.type(screen.getByLabelText('6 位验证码'), '000000');
  await user.click(screen.getByRole('button', { name: /确\s*认\s*邮\s*箱\s*并\s*继\s*续/ }));

  expect(await screen.findByText('邮箱验证码不正确，请检查后重试')).toBeInTheDocument();
  expect(screen.queryByLabelText('显示名称')).not.toBeInTheDocument();
});

it('keeps the same requestId when an activation attempt is retried', async () => {
  activateMock.mockRejectedValueOnce(new Error('网络异常')).mockResolvedValueOnce(undefined);
  const user = userEvent.setup();
  renderPage();
  await advanceToAccount(user);
  await fillAccount(user);

  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));
  expect(await screen.findByText('网络异常')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /完\s*成\s*激\s*活/ }));
  await screen.findByText('首台设备引导');

  expect(activateMock).toHaveBeenCalledTimes(2);
  expect(activateMock.mock.calls[0]?.[0].requestId).toBe(REQUEST_ID);
  expect(activateMock.mock.calls[1]?.[0].requestId).toBe(REQUEST_ID);
  expect(randomUUIDMock).toHaveBeenCalledTimes(1);
});

it('prevents duplicate submissions while activation is in flight', async () => {
  let finishActivation: (() => void) | undefined;
  activateMock.mockImplementation(() => new Promise<void>((resolve) => {
    finishActivation = resolve;
  }));
  const user = userEvent.setup();
  renderPage();
  await advanceToAccount(user);
  await fillAccount(user);

  const submit = screen.getByRole('button', { name: /完\s*成\s*激\s*活/ });
  await user.click(submit);
  await waitFor(() => expect(activateMock).toHaveBeenCalledTimes(1));
  expect(submit).toBeDisabled();
  await user.click(submit);
  expect(activateMock).toHaveBeenCalledTimes(1);

  await act(async () => finishActivation?.());
  await screen.findByText('首台设备引导');
  expect(activateMock).toHaveBeenCalledTimes(1);
});
