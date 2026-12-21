import { useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { ArrowRightOutlined, LockOutlined, MailOutlined } from '@ant-design/icons';
import { useAuth } from '../auth/AuthProvider';
import { ApiError } from '../api/client';
import { Link } from 'react-router-dom';
import { AuthLayout } from '../components/AuthLayout';

interface LoginForm {
  email: string;
  password: string;
}

export function LoginPage() {
  const { signIn } = useAuth();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (values: LoginForm) => {
    setSubmitting(true);
    setError(null);
    try {
      await signIn(values.email, values.password);
    } catch (cause) {
      if (cause instanceof ApiError) {
        setError(cause.status === 401 ? '邮箱或密码不正确' : cause.message);
      } else {
        setError(cause instanceof Error ? cause.message : '登录失败');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout title="DSH Connect" subtitle="登录后管理你的设备与远程任务">
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Form<LoginForm> layout="vertical" onFinish={submit} requiredMark={false} disabled={submitting}>
        <Form.Item
          name="email"
          label="邮箱"
          rules={[{ required: true, message: '请输入邮箱' }, { type: 'email', message: '邮箱格式不正确' }]}
        >
          <Input size="large" prefix={<MailOutlined />} placeholder="owner@example.com" autoComplete="username" />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
          <Input.Password size="large" prefix={<LockOutlined />} placeholder="请输入密码" autoComplete="current-password" />
        </Form.Item>
        <Button type="primary" htmlType="submit" size="large" block loading={submitting}>
          {submitting ? '登录中…' : '登录'}
        </Button>
      </Form>
      <div className="auth-aux">
        <span className="auth-aux-note">邀请制内测中</span>
        <Link className="auth-aux-link" to="/activate">
          有邀请码？加入内测
          <ArrowRightOutlined aria-hidden="true" />
        </Link>
      </div>
    </AuthLayout>
  );
}
