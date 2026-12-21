import { App as AntApp } from 'antd';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminApi, ApiError } from '../api/client';
import type { AdminUser, CreatedInvitation, Invitation } from '../api/client';
import { formatDateTime } from '../utils/format';
import { InvitationsPage } from './InvitationsPage';

const useAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../auth/AuthProvider', () => ({
  useAuth: useAuthMock,
}));

const invitationsSpy = vi.spyOn(adminApi, 'invitations');
const createInvitationSpy = vi.spyOn(adminApi, 'createInvitation');
const revokeInvitationSpy = vi.spyOn(adminApi, 'revokeInvitation');
const writeTextMock = vi.fn();

const admin: AdminUser = {
  id: 'admin-id',
  email: 'admin@example.com',
  displayName: 'Admin One',
  role: 'admin',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const activeInvitation: Invitation = {
  invitationId: 'inv-active',
  codeSuffix: '7K2P',
  status: 'active',
  createdBy: 'owner@example.com',
  internalNote: 'Beta testers',
  createdAt: '2026-01-01T00:00:00Z',
  expiresAt: '2026-01-08T00:00:00Z',
};

const redeemedInvitation: Invitation = {
  invitationId: 'inv-redeemed',
  codeSuffix: 'Q9XZ',
  status: 'redeemed',
  createdBy: 'owner@example.com',
  internalNote: 'Engineering invite',
  createdAt: '2026-01-02T00:00:00Z',
  expiresAt: '2026-01-09T00:00:00Z',
  redeemedAt: '2026-01-03T12:30:00Z',
  redeemedBy: {
    id: 'member-id',
    email: 'member@example.com',
    displayName: 'Member One',
  },
};

const createdInvitation: CreatedInvitation = {
  invitation: {
    invitationId: 'inv-created',
    codeSuffix: 'W4XY',
    status: 'active',
    createdBy: admin.email,
    internalNote: 'Release testers',
    createdAt: '2026-01-04T00:00:00Z',
    expiresAt: '2026-01-07T00:00:00Z',
  },
  code: 'INVITE-+/码',
};

function mockCurrentUser(user: AdminUser) {
  useAuthMock.mockReturnValue({
    user,
    loading: false,
    error: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
  });
}

function renderInvitationsPage() {
  return render(
    <AntApp>
      <InvitationsPage />
    </AntApp>,
  );
}

function rowFor(note: string) {
  const row = screen.getByText(note).closest('tr');
  if (!row) throw new Error(`No invitation row found for ${note}`);
  return row;
}

async function createWithDefaults(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /新建邀请/ }));
  const dialog = await screen.findByRole('dialog', { name: '新建邀请' });
  await user.click(within(dialog).getByRole('button', { name: /创\s*建/ }));
  await screen.findByText(createdInvitation.code, { exact: true });
}

beforeEach(() => {
  invitationsSpy.mockReset();
  createInvitationSpy.mockReset();
  revokeInvitationSpy.mockReset();
  useAuthMock.mockReset();
  writeTextMock.mockReset();
  writeTextMock.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock },
  });
  mockCurrentUser(admin);
  invitationsSpy.mockResolvedValue([activeInvitation, redeemedInvitation]);
  createInvitationSpy.mockResolvedValue(createdInvitation);
  revokeInvitationSpy.mockImplementation(async (invitationId) => ({
    ...activeInvitation,
    invitationId,
    status: 'revoked',
    revokedBy: admin.id,
    revokedAt: '2026-01-05T00:00:00Z',
  }));
});

describe('InvitationsPage', () => {
  it('renders invitation metadata and only allows active rows to be revoked', async () => {
    renderInvitationsPage();

    await screen.findByText(activeInvitation.internalNote!);
    expect(screen.getByText('•••• 7K2P')).toBeInTheDocument();
    expect(screen.getByText('待激活')).toBeInTheDocument();
    expect(screen.getByText('已激活')).toBeInTheDocument();
    expect(screen.getByText('Member One')).toBeInTheDocument();
    expect(screen.getByText('member@example.com')).toBeInTheDocument();
    expect(screen.getByText(formatDateTime(activeInvitation.createdAt))).toBeInTheDocument();
    expect(screen.getByText(formatDateTime(redeemedInvitation.redeemedAt))).toBeInTheDocument();

    expect(within(rowFor(activeInvitation.internalNote!)).getByRole('button', { name: '作废' })).toBeEnabled();
    expect(within(rowFor(redeemedInvitation.internalNote!)).queryByRole('button', { name: '作废' })).not.toBeInTheDocument();
  });

  it('submits the configured creation payload and shows the full code and activation link once', async () => {
    invitationsSpy.mockResolvedValue([]);
    const user = userEvent.setup();
    renderInvitationsPage();
    await screen.findByText('暂无邀请记录');

    await user.click(screen.getByRole('button', { name: /新建邀请/ }));
    const dialog = await screen.findByRole('dialog', { name: '新建邀请' });
    const expiresInput = within(dialog).getByLabelText('有效期（小时）');
    expect(expiresInput).toHaveDisplayValue('168');
    await user.clear(expiresInput);
    await user.type(expiresInput, '72');
    await user.type(within(dialog).getByLabelText('内部备注'), 'Release testers');
    await user.click(within(dialog).getByRole('button', { name: /创\s*建/ }));

    await waitFor(() => {
      expect(createInvitationSpy).toHaveBeenCalledWith({
        expiresInHours: 72,
        internalNote: 'Release testers',
      });
    });
    expect(await screen.findByText(createdInvitation.code, { exact: true })).toBeInTheDocument();
    const activationLink = `${window.location.origin}/activate#code=${encodeURIComponent(createdInvitation.code)}`;
    expect(screen.getByRole('link', { name: activationLink })).toHaveAttribute('href', activationLink);
    expect(screen.getByText('邀请码仅显示这一次')).toBeInTheDocument();
    expect(screen.getByText(/关闭此窗口后无法再次查看/)).toBeInTheDocument();
  });

  it('copies both plaintext values from the one-time success dialog', async () => {
    const user = userEvent.setup();
    // userEvent installs its own clipboard stub; replace it after setup so the
    // assertion observes the same writeText function as the component.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    renderInvitationsPage();
    await screen.findByText(activeInvitation.internalNote!);
    await createWithDefaults(user);

    await user.click(screen.getByRole('button', { name: /复制邀请码/ }));
    await user.click(screen.getByRole('button', { name: /复制激活链接/ }));
    const activationLink = `${window.location.origin}/activate#code=${encodeURIComponent(createdInvitation.code)}`;
    expect(writeTextMock).toHaveBeenNthCalledWith(1, createdInvitation.code);
    expect(writeTextMock).toHaveBeenNthCalledWith(2, activationLink);
  });

  it('discards the plaintext code and link when the success dialog closes', async () => {
    const user = userEvent.setup();
    renderInvitationsPage();
    await screen.findByText(activeInvitation.internalNote!);
    await createWithDefaults(user);
    const activationLink = `${window.location.origin}/activate#code=${encodeURIComponent(createdInvitation.code)}`;

    const successDialog = screen.getByText(createdInvitation.code, { exact: true }).closest('[role="dialog"]');
    if (!(successDialog instanceof HTMLElement)) throw new Error('No one-time invitation dialog found');
    await user.click(within(successDialog).getByRole('button', { name: /关\s*闭/ }));
    await waitFor(() => {
      expect(screen.queryByText(createdInvitation.code, { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: activationLink })).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /新建邀请/ }));
    expect(await screen.findByRole('dialog', { name: '新建邀请' })).toBeInTheDocument();
    expect(screen.queryByText(createdInvitation.code, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: activationLink })).not.toBeInTheDocument();
  });

  it('revokes an active invitation after confirmation and updates its row', async () => {
    const user = userEvent.setup();
    renderInvitationsPage();
    await screen.findByText(activeInvitation.internalNote!);

    await user.click(within(rowFor(activeInvitation.internalNote!)).getByRole('button', { name: '作废' }));
    await user.click(await screen.findByRole('button', { name: '确认作废' }));

    await waitFor(() => {
      expect(revokeInvitationSpy).toHaveBeenCalledWith(activeInvitation.invitationId);
    });
    await within(rowFor(activeInvitation.internalNote!)).findByText('已作废');
    expect(within(rowFor(activeInvitation.internalNote!)).queryByRole('button', { name: '作废' })).not.toBeInTheDocument();
  });

  it('keeps an invitation active and reports a failed revoke operation', async () => {
    revokeInvitationSpy.mockRejectedValue(new ApiError(409, 'invitation_conflict', '邀请状态已变化'));
    const user = userEvent.setup();
    renderInvitationsPage();
    await screen.findByText(activeInvitation.internalNote!);

    await user.click(within(rowFor(activeInvitation.internalNote!)).getByRole('button', { name: '作废' }));
    await user.click(await screen.findByRole('button', { name: '确认作废' }));

    expect(await screen.findByText('邀请状态已变化')).toBeInTheDocument();
    expect(within(rowFor(activeInvitation.internalNote!)).getByText('待激活')).toBeInTheDocument();
    expect(within(rowFor(activeInvitation.internalNote!)).getByRole('button', { name: '作废' })).toBeEnabled();
  });

  it('reports list failures and renders an explicit empty state after retry', async () => {
    invitationsSpy.mockReset();
    invitationsSpy
      .mockRejectedValueOnce(new ApiError(503, 'unavailable', '邀请服务暂不可用'))
      .mockResolvedValueOnce([]);
    const user = userEvent.setup();
    renderInvitationsPage();

    expect(await screen.findByText('无法加载邀请列表')).toBeInTheDocument();
    expect(screen.getByText('邀请服务暂不可用')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(await screen.findByText('暂无邀请记录')).toBeInTheDocument();
    expect(invitationsSpy).toHaveBeenCalledTimes(2);
  });

  it('lets an auditor read the list without create or revoke actions', async () => {
    mockCurrentUser({ ...admin, id: 'auditor-id', role: 'auditor', displayName: 'Auditor One' });
    renderInvitationsPage();

    expect(await screen.findByText(activeInvitation.internalNote!)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /刷\s*新/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /新建邀请/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: '操作' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '作废' })).not.toBeInTheDocument();
  });
});
