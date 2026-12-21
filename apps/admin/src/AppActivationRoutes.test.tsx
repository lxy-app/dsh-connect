import { App as AntApp } from 'antd';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { App } from './App';

const useAuthMock = vi.hoisted(() => vi.fn());
const activateMock = vi.hoisted(() => vi.fn());

vi.mock('./auth/AuthProvider', () => ({ useAuth: useAuthMock }));
vi.mock('./theme/ThemeProvider', () => ({
  useAdminTheme: () => ({ dark: false, toggle: vi.fn() }),
}));

beforeEach(() => {
  activateMock.mockReset();
  useAuthMock.mockReset();
  useAuthMock.mockReturnValue({
    user: null,
    loading: false,
    error: null,
    activate: activateMock,
    signIn: vi.fn(),
    signOut: vi.fn(),
  });
});

it('exposes the invitation activation deep link without an authenticated shell', async () => {
  render(
    <MemoryRouter initialEntries={['/activate#code=DSHC-TEST']}>
      <AntApp><App /></AntApp>
    </MemoryRouter>,
  );

  expect(await screen.findByText('受邀访客 · 三步激活账号')).toBeInTheDocument();
  expect(screen.getByLabelText('邀请码')).toHaveValue('DSHC-TEST');
  expect(screen.queryByRole('button', { name: /^登\s*录$/ })).not.toBeInTheDocument();
});

it('keeps the existing login route and its invitation entry', async () => {
  render(
    <MemoryRouter initialEntries={['/login']}>
      <AntApp><App /></AntApp>
    </MemoryRouter>,
  );

  expect(await screen.findByRole('button', { name: /登\s*录/ })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '有邀请码？加入内测' })).toHaveAttribute('href', '/activate');
  expect(screen.getByText('邀请制内测中')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '切换为深色主题' })).toBeInTheDocument();
  expect(screen.getByPlaceholderText('请输入密码')).toBeInTheDocument();
  expect(screen.queryByText('受邀访客 · 三步激活账号')).not.toBeInTheDocument();
});
