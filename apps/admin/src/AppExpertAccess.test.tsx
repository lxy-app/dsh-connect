import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { AdminUser, Role } from './api/client';
import { AdminThemeProvider } from './theme/ThemeProvider';

const useAuthMock = vi.hoisted(() => vi.fn());
const overviewRouteMock = vi.hoisted(() => vi.fn(() => <div>管理概览已加载</div>));

vi.mock('./auth/AuthProvider', () => ({ useAuth: useAuthMock }));
vi.mock('./pages/OverviewPage', () => ({ OverviewPage: overviewRouteMock }));

function renderRetiredRoute(role: Role) {
  const user: AdminUser = {
    id: `${role}-1`,
    email: `${role}@example.com`,
    displayName: role,
    role,
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  useAuthMock.mockReturnValue({ user, loading: false, signOut: vi.fn() });
  return render(
    <AdminThemeProvider>
      <MemoryRouter initialEntries={['/experts']}>
        <App />
      </MemoryRouter>
    </AdminThemeProvider>,
  );
}

beforeEach(() => {
  useAuthMock.mockReset();
  overviewRouteMock.mockClear();
});

describe('retired expert review route', () => {
  it.each(['owner', 'admin', 'auditor'] as const)('redirects %s away from /experts without navigation', async (role) => {
    renderRetiredRoute(role);

    expect(await screen.findByText('管理概览已加载')).toBeInTheDocument();
    expect(screen.queryByText('专家库与审核')).not.toBeInTheDocument();
    expect(overviewRouteMock).toHaveBeenCalled();
  });

  it('does not expose the retired route to Member', async () => {
    renderRetiredRoute('member');

    expect(await screen.findByText('当前账号没有全局管理权限')).toBeInTheDocument();
    expect(screen.queryByText('专家库与审核')).not.toBeInTheDocument();
    expect(overviewRouteMock).not.toHaveBeenCalled();
  });
});
