import type { CSSProperties, ReactNode } from 'react';
import { MoonOutlined, SunOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import appIcon from '../assets/app-icon-192.png';
import { useAdminTheme } from '../theme/ThemeProvider';

interface AuthLayoutProps {
  title: string;
  subtitle: string;
  /** Card width in px; the card still shrinks to the viewport on narrow screens. */
  width?: number;
  children: ReactNode;
}

/** Shared shell for the unauthenticated screens: atmosphere, brand lockup, card and theme toggle. */
export function AuthLayout({ title, subtitle, width = 420, children }: AuthLayoutProps) {
  const { dark, toggle } = useAdminTheme();
  const toggleLabel = dark ? '切换为浅色主题' : '切换为深色主题';
  return (
    <div className="auth-page">
      <div className="auth-atmo" aria-hidden="true" />
      <div className="auth-card" style={{ '--auth-card-width': `${width}px` } as CSSProperties}>
        <Button
          className="auth-theme-toggle"
          type="text"
          icon={dark ? <SunOutlined /> : <MoonOutlined />}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={toggle}
        />
        <header className="auth-brand">
          <img className="auth-brand-icon" src={appIcon} alt="" />
          <div>
            <h1 className="auth-title">{title}</h1>
            <p className="auth-subtitle">{subtitle}</p>
          </div>
        </header>
        {children}
      </div>
    </div>
  );
}
