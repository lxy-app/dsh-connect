import { App as AntApp } from 'antd';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AdminUser, Device } from '../api/client';
import { MyDevicesPage } from './MyDevicesPage';
import { MemoryRouter } from 'react-router-dom';

dayjs.extend(relativeTime);

const apiMocks = vi.hoisted(() => ({
  devices: vi.fn(),
  pairingCodes: vi.fn(),
  createPairingCode: vi.fn(),
  renameDevice: vi.fn(),
  revokeDevice: vi.fn(),
  updateVisibility: vi.fn(),
  adminDevices: vi.fn(),
  adminPairingCodes: vi.fn(),
  adminCreatePairingCode: vi.fn(),
  adminRenameDevice: vi.fn(),
  adminRevokeDevice: vi.fn(),
  adminDeleteDevice: vi.fn(),
}));

const useAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    adminApi: {
      ...actual.adminApi,
      devices: apiMocks.adminDevices,
      pairingCodes: apiMocks.adminPairingCodes,
      createPairingCode: apiMocks.adminCreatePairingCode,
      renameDevice: apiMocks.adminRenameDevice,
      revokeDevice: apiMocks.adminRevokeDevice,
      deleteDevice: apiMocks.adminDeleteDevice,
    },
    meApi: {
      ...actual.meApi,
      devices: apiMocks.devices,
      pairingCodes: apiMocks.pairingCodes,
      createPairingCode: apiMocks.createPairingCode,
      renameDevice: apiMocks.renameDevice,
      revokeDevice: apiMocks.revokeDevice,
      updateWorkspaceMobileVisibility: apiMocks.updateVisibility,
    },
  };
});

vi.mock('../auth/AuthProvider', () => ({ useAuth: useAuthMock }));

const member: AdminUser = {
  id: 'member-1',
  email: 'member@example.com',
  displayName: 'Member One',
  role: 'member',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const desktop: Device = {
  deviceId: 'desktop-1',
  deviceName: 'Member MacBook',
  fingerprint: 'fingerprint-1',
  connectorVersion: '0.3.0',
  status: 'online',
  workspaces: [
    { id: 'workspace-visible', name: 'Visible Workspace', path: '/work/visible' },
    { id: 'workspace-hidden', name: 'Hidden Workspace', path: '/work/hidden', mobileVisible: false },
  ],
  scopes: ['read'],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  lastSeenAt: '2026-01-01T00:00:00Z',
  hasToken: true,
  ownerUserId: member.id,
};

function renderPage(initialEntry = '/') {
  return render(<MemoryRouter initialEntries={[initialEntry]}><AntApp><MyDevicesPage /></AntApp></MemoryRouter>);
}

async function openDetails() {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: desktop.deviceName }));
  return user;
}

beforeEach(() => {
  Object.values(apiMocks).forEach((mock) => mock.mockReset());
  useAuthMock.mockReset();
  useAuthMock.mockReturnValue({ user: member, loading: false, signOut: vi.fn() });
  apiMocks.devices.mockResolvedValue([structuredClone(desktop)]);
  apiMocks.pairingCodes.mockResolvedValue([]);
  apiMocks.createPairingCode.mockResolvedValue({
    pairingId: 42,
    code: 'DC-MEMBER-42',
    expiresAt: '2026-01-01T00:10:00Z',
    serverUrl: 'https://connect.example.com',
  });
  apiMocks.renameDevice.mockResolvedValue(desktop);
  apiMocks.revokeDevice.mockResolvedValue({ status: 'revoked' });
  apiMocks.updateVisibility.mockResolvedValue({});
});

it('loads only current-account devices and offers no permanent deletion', async () => {
  const { container } = renderPage();

  expect(await screen.findByText(desktop.deviceName)).toBeInTheDocument();
  expect(screen.getByText('0.3.0')).toBeInTheDocument();
  expect(screen.getByText('2 个')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /添加设备/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /解除接入/ })).toBeInTheDocument();
  expect(container.querySelector('.anticon-delete')).not.toBeInTheDocument();
  expect(apiMocks.devices).toHaveBeenCalledTimes(1);
  expect(apiMocks.adminDevices).not.toHaveBeenCalled();
  expect(apiMocks.adminPairingCodes).not.toHaveBeenCalled();
});

it('defaults workspace visibility to true and rolls back a failed autosave', async () => {
  apiMocks.updateVisibility.mockRejectedValueOnce(new Error('网络异常'));
  const user = await openDetails();

  const visible = await screen.findByRole('switch', { name: 'Visible Workspace：在手机端显示' });
  const hidden = screen.getByRole('switch', { name: 'Hidden Workspace：在手机端显示' });
  expect(visible).toBeChecked();
  expect(hidden).not.toBeChecked();
  expect(screen.getByText(/隐藏的空间仍可在 Web 中查看/)).toBeInTheDocument();

  await user.click(visible);
  await waitFor(() => {
    expect(apiMocks.updateVisibility).toHaveBeenCalledWith(desktop.deviceId, 'workspace-visible', false);
  });
  await waitFor(() => expect(visible).toBeChecked());
  expect(await screen.findByText('保存失败，已恢复原设置')).toBeInTheDocument();
});

it('disables a workspace switch while its autosave is in flight', async () => {
  let resolveSave: ((value: unknown) => void) | undefined;
  apiMocks.updateVisibility.mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));
  const user = await openDetails();
  const visible = await screen.findByRole('switch', { name: 'Visible Workspace：在手机端显示' });

  await user.click(visible);
  expect(visible).toBeDisabled();
  await user.click(visible);
  expect(apiMocks.updateVisibility).toHaveBeenCalledTimes(1);
  resolveSave?.({});
  await waitFor(() => expect(visible).not.toBeDisabled());
  expect(visible).not.toBeChecked();
});

it('uses self endpoints for pairing, renaming and revoking', async () => {
  const user = userEvent.setup();
  renderPage();
  await screen.findByText(desktop.deviceName);

  await user.click(screen.getByRole('button', { name: /添加设备/ }));
  await user.click(screen.getByRole('button', { name: /生成配对码/ }));
  expect(await screen.findByText('DC-MEMBER-42')).toBeInTheDocument();
  expect(apiMocks.createPairingCode).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: /关\s*闭/ }));

  await user.click(screen.getByRole('button', { name: /改\s*名/ }));
  const input = screen.getByPlaceholderText('例如：李伟的 MacBook Pro');
  await user.clear(input);
  await user.type(input, 'Renamed MacBook');
  await user.click(screen.getByRole('button', { name: /保\s*存/ }));
  await waitFor(() => expect(apiMocks.renameDevice).toHaveBeenCalledWith(desktop.deviceId, 'Renamed MacBook'));

  await user.click(screen.getByRole('button', { name: /解除接入/ }));
  await user.click(screen.getByRole('button', { name: /^(?:OK|确\s*定)$/ }));
  await waitFor(() => expect(apiMocks.revokeDevice).toHaveBeenCalledWith(desktop.deviceId));
  expect(apiMocks.adminCreatePairingCode).not.toHaveBeenCalled();
  expect(apiMocks.adminRenameDevice).not.toHaveBeenCalled();
  expect(apiMocks.adminRevokeDevice).not.toHaveBeenCalled();
  expect(apiMocks.adminDeleteDevice).not.toHaveBeenCalled();
});

it('shows display-safe shared workspaces with a restorable switch but no owner actions', async () => {
  const shared: Device = {
    ...structuredClone(desktop),
    deviceId: 'shared-1',
    deviceName: 'Shared Desktop',
    ownerUserId: 'another-user',
    ownership: 'shared',
    fingerprint: undefined,
    hasToken: undefined,
    workspaces: [{ id: 'shared-workspace', name: 'Shared Workspace', mobileVisible: false }],
  };
  apiMocks.devices.mockResolvedValue([structuredClone(desktop), shared]);
  const user = userEvent.setup();
  renderPage();

  const sharedButton = await screen.findByRole('button', { name: shared.deviceName });
  const row = sharedButton.closest('tr');
  expect(row).not.toBeNull();
  expect(within(row!).getByRole('button', { name: /改\s*名/ })).toBeDisabled();
  expect(within(row!).getByRole('button', { name: /解除接入/ })).toBeDisabled();
  await user.click(sharedButton);

  const toggle = await screen.findByRole('switch', { name: 'Shared Workspace：在手机端显示' });
  expect(toggle).not.toBeChecked();
  expect(screen.getByText('共享设备不显示凭据信息')).toBeInTheDocument();
  await user.click(toggle);
  await waitFor(() => expect(apiMocks.updateVisibility).toHaveBeenCalledWith(shared.deviceId, 'shared-workspace', true));
});

it('opens the existing personal pairing wizard for the first-device guide', async () => {
  renderPage('/my/devices?guide=first-device');

  expect(await screen.findByText('账号已激活，接入你的第一台桌面设备')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /生成配对码/ })).toBeInTheDocument();
  expect(apiMocks.devices).toHaveBeenCalledTimes(1);
  expect(apiMocks.adminDevices).not.toHaveBeenCalled();
});
