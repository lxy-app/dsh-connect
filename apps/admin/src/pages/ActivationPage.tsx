import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Checkbox, Form, Input, Space, Steps, Typography, theme } from 'antd';
import { KeyOutlined, LockOutlined, MailOutlined, UserOutlined } from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError, publicApi } from '../api/client';
import { useAuth } from '../auth/AuthProvider';

const { Paragraph, Text, Title } = Typography;

const API_ERROR_MESSAGES: Record<string, string> = {
  invitation_invalid: '邀请码无效，请检查后重试',
  invitation_expired: '邀请码已过期，请联系邀请人重新邀请',
  invitation_used: '邀请码已被使用，请联系邀请人重新邀请',
  invitation_revoked: '邀请码已撤销，请联系邀请人重新邀请',
  email_verification_invalid: '邮箱验证码不正确，请检查后重试',
  email_verification_expired: '邮箱验证码已过期，请重新发送',
  email_verification_attempts_exceeded: '验证码错误次数过多，请重新发送验证码',
  invitation_activation_invalid: '激活信息已失效，请返回上一步重新验证邮箱',
  invitation_activation_conflict: '激活请求与之前不一致，请保持账号信息不变后重试；如已激活请直接登录',
  rate_limited: '操作过于频繁，请稍后重试',
  invitation_email_unavailable: '当前未配置验证邮件服务，请联系邀请人或管理员',
  invitation_email_failed: '验证码发送失败，请稍后重试',
  conflict: '该邮箱可能已有账号，请直接登录或更换邮箱',
};

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return API_ERROR_MESSAGES[cause.code] ?? cause.message;
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

interface InvitationFormValues {
  code: string;
}

interface EmailFormValues {
  email: string;
  code: string;
}

interface AccountFormValues {
  displayName: string;
  password: string;
  confirmPassword: string;
  acceptedTerms: boolean;
  acceptedPrivacy: boolean;
}

interface Invitation {
  invitationId: string;
  expiresAt: string;
}

interface EmailVerification {
  verificationId: string;
  email: string;
  expiresAt: string;
  resendAfterSeconds: number;
}

interface Activation {
  verificationId: string;
  activationToken: string;
  expiresAt: string;
}

export function ActivationPage() {
  const { activate } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { token } = theme.useToken();
  const [invitationForm] = Form.useForm<InvitationFormValues>();
  const [emailForm] = Form.useForm<EmailFormValues>();
  const [accountForm] = Form.useForm<AccountFormValues>();
  const [current, setCurrent] = useState(0);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [verification, setVerification] = useState<EmailVerification | null>(null);
  const [activation, setActivation] = useState<Activation | null>(null);
  const [validating, setValidating] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resendRemaining, setResendRemaining] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  const initialCode = new URLSearchParams(location.search).get('code')
    ?? new URLSearchParams(location.hash.replace(/^#/, '')).get('code')
    ?? '';

  useEffect(() => {
    if (resendRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setResendRemaining((remaining) => Math.max(0, remaining - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendRemaining > 0]);

  const validateInvitation = async (values: InvitationFormValues) => {
    setValidating(true);
    setError(null);
    setNotice(null);
    try {
      const validated = await publicApi.validateInvitation(values.code.trim());
      setInvitation(validated);
      setVerification(null);
      setActivation(null);
      requestIdRef.current = null;
      setResendRemaining(0);
      setCurrent(1);
      // A validated invitation code must not remain in browser history or URLs.
      navigate(location.pathname, { replace: true });
    } catch (cause) {
      setError(errorMessage(cause, '邀请码验证失败，请稍后重试'));
    } finally {
      setValidating(false);
    }
  };

  const sendVerification = async () => {
    if (!invitation) return;
    try {
      const values = await emailForm.validateFields(['email']);
      setSending(true);
      setError(null);
      setNotice(null);
      const created = await publicApi.createInvitationEmailVerification({
        invitationId: invitation.invitationId,
        email: values.email.trim(),
      });
      setVerification(created);
      setActivation(null);
      requestIdRef.current = null;
      emailForm.setFieldValue('code', '');
      setResendRemaining(created.resendAfterSeconds);
      setNotice(`验证码已发送至 ${created.email}`);
    } catch (cause) {
      // Form validation errors are rendered beside their fields.
      if (cause && typeof cause === 'object' && 'errorFields' in cause) return;
      setError(errorMessage(cause, '验证码发送失败，请稍后重试'));
    } finally {
      setSending(false);
    }
  };

  const confirmVerification = async (values: EmailFormValues) => {
    if (!verification) {
      setError('请先发送邮箱验证码');
      return;
    }
    setConfirming(true);
    setError(null);
    setNotice(null);
    try {
      const confirmed = await publicApi.confirmInvitationEmailVerification(
        verification.verificationId,
        values.code,
      );
      setActivation({
        verificationId: verification.verificationId,
        activationToken: confirmed.activationToken,
        expiresAt: confirmed.expiresAt,
      });
      requestIdRef.current = null;
      setCurrent(2);
    } catch (cause) {
      setError(errorMessage(cause, '邮箱验证失败，请稍后重试'));
    } finally {
      setConfirming(false);
    }
  };

  const goBack = () => {
    requestIdRef.current = null;
    setError(null);
    setNotice(null);
    if (current === 2) {
      setCurrent(1);
      return;
    }
    setCurrent(0);
    setInvitation(null);
    setVerification(null);
    setActivation(null);
    setResendRemaining(0);
  };

  const submitActivation = async (values: AccountFormValues) => {
    if (!activation || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    requestIdRef.current ??= globalThis.crypto.randomUUID();
    try {
      await activate({
        requestId: requestIdRef.current,
        verificationId: activation.verificationId,
        activationToken: activation.activationToken,
        displayName: values.displayName.trim(),
        password: values.password,
        acceptedTerms: values.acceptedTerms,
        acceptedPrivacy: values.acceptedPrivacy,
      });
      navigate('/my/devices?guide=first-device', { replace: true });
    } catch (cause) {
      setError(errorMessage(cause, '账号激活失败，请稍后重试'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        gridTemplateColumns: 'minmax(0, 1fr)',
        width: '100%',
        boxSizing: 'border-box',
        background: `linear-gradient(160deg, ${token.colorBgLayout} 0%, ${token.colorBgContainer} 100%)`,
        padding: 24,
      }}
    >
      <Card style={{ width: 560, maxWidth: '100%', boxShadow: '0 18px 60px rgba(23, 33, 63, 0.12)' }}>
        <div style={{ marginBottom: 24 }}>
          <Title level={3} style={{ marginBottom: 4 }}>
            DSH Connect
          </Title>
          <Text type="secondary">受邀访客 · 三步激活账号</Text>
        </div>
        <Steps
          current={current}
          size="small"
          items={[{ title: '邀请码' }, { title: '邮箱验证' }, { title: '设置账号' }]}
          style={{ marginBottom: 24 }}
        />
        {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} /> : null}
        {notice ? <Alert type="success" showIcon title={notice} style={{ marginBottom: 16 }} /> : null}

        {current === 0 ? (
          <>
            <Paragraph type="secondary">请输入邀请人提供的一次性邀请码。</Paragraph>
            <Form<InvitationFormValues>
              form={invitationForm}
              layout="vertical"
              requiredMark={false}
              preserve={false}
              disabled={validating}
              onFinish={(values) => void validateInvitation(values)}
              initialValues={{ code: initialCode }}
            >
              <Form.Item name="code" label="邀请码" rules={[{ required: true, whitespace: true, message: '请输入邀请码' }]}>
                <Input size="large" prefix={<KeyOutlined />} placeholder="请输入邀请码" autoComplete="off" />
              </Form.Item>
              <Button type="primary" htmlType="submit" size="large" block loading={validating}>
                验证邀请码
              </Button>
            </Form>
          </>
        ) : null}

        {current === 1 ? (
          <>
            <Paragraph type="secondary">验证邮箱后，即可设置账号显示名称和密码。</Paragraph>
            <Form<EmailFormValues>
              form={emailForm}
              layout="vertical"
              requiredMark={false}
              preserve={false}
              disabled={sending || confirming}
              onFinish={(values) => void confirmVerification(values)}
              onValuesChange={(changed) => {
                if ('email' in changed && verification) {
                  setVerification(null);
                  setActivation(null);
                  setNotice(null);
                  setResendRemaining(0);
                  emailForm.setFieldValue('code', '');
                  requestIdRef.current = null;
                }
              }}
            >
              <Form.Item
                name="email"
                label="邮箱"
                rules={[{ required: true, message: '请输入邮箱' }, { type: 'email', message: '邮箱格式不正确' }]}
              >
                <Input size="large" prefix={<MailOutlined />} placeholder="you@example.com" autoComplete="email" />
              </Form.Item>
              <Button
                type="default"
                block
                loading={sending}
                disabled={confirming || resendRemaining > 0}
                onClick={() => void sendVerification()}
                style={{ marginBottom: 16 }}
              >
                {verification ? '重新发送验证码' : '发送验证码'}
                {resendRemaining > 0 ? `（${resendRemaining} 秒）` : ''}
              </Button>
              <Form.Item
                name="code"
                label="6 位验证码"
                rules={[
                  { required: true, message: '请输入邮箱验证码' },
                  { pattern: /^\d{6}$/, message: '请输入 6 位数字验证码' },
                ]}
              >
                <Input
                  size="large"
                  placeholder="请输入 6 位验证码"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  disabled={!verification || confirming}
                />
              </Form.Item>
              <Space orientation="vertical" size={12} style={{ width: '100%' }}>
                <Button type="primary" htmlType="submit" size="large" block loading={confirming} disabled={!verification}>
                  确认邮箱并继续
                </Button>
                <Button type="link" block disabled={sending || confirming} onClick={goBack}>
                  返回上一步
                </Button>
              </Space>
            </Form>
          </>
        ) : null}

        {current === 2 ? (
          <Form<AccountFormValues>
            form={accountForm}
            layout="vertical"
            requiredMark={false}
            preserve={false}
            disabled={submitting}
            onFinish={(values) => void submitActivation(values)}
            onValuesChange={() => {
              // A changed payload needs a new idempotency key; retries do not.
              requestIdRef.current = null;
            }}
            initialValues={{ acceptedTerms: false, acceptedPrivacy: false }}
          >
            <Form.Item
              name="displayName"
              label="显示名称"
              rules={[
                { required: true, whitespace: true, message: '请输入显示名称' },
                { max: 128, message: '显示名称最多 128 个字符' },
              ]}
            >
              <Input size="large" prefix={<UserOutlined />} placeholder="你的名称" autoComplete="name" />
            </Form.Item>
            <Form.Item
              name="password"
              label="密码"
              rules={[
                { required: true, message: '请输入密码' },
                { min: 8, message: '密码至少 8 位' },
                {
                  validator: (_, value: string | undefined) => {
                    if (!value || new TextEncoder().encode(value).length <= 72) return Promise.resolve();
                    return Promise.reject(new Error('密码的 UTF-8 编码最多 72 字节'));
                  },
                },
              ]}
              extra="密码长度为 8–72 字节；中文等多字节字符会占用更多字节"
            >
              <Input.Password size="large" prefix={<LockOutlined />} placeholder="至少 8 位" autoComplete="new-password" />
            </Form.Item>
            <Form.Item
              name="confirmPassword"
              label="确认密码"
              dependencies={['password']}
              rules={[
                { required: true, message: '请再次输入密码' },
                ({ getFieldValue }) => ({
                  validator(_, value: string | undefined) {
                    if (!value || getFieldValue('password') === value) return Promise.resolve();
                    return Promise.reject(new Error('两次输入的密码不一致'));
                  },
                }),
              ]}
            >
              <Input.Password size="large" prefix={<LockOutlined />} placeholder="再次输入密码" autoComplete="new-password" />
            </Form.Item>
            <Form.Item
              name="acceptedTerms"
              valuePropName="checked"
              rules={[{
                validator: (_, value: boolean | undefined) => value
                  ? Promise.resolve()
                  : Promise.reject(new Error('请阅读并同意服务条款')),
              }]}
              style={{ marginBottom: 8 }}
            >
              <Checkbox>我已阅读并同意服务条款</Checkbox>
            </Form.Item>
            <Form.Item
              name="acceptedPrivacy"
              valuePropName="checked"
              rules={[{
                validator: (_, value: boolean | undefined) => value
                  ? Promise.resolve()
                  : Promise.reject(new Error('请阅读并同意隐私政策')),
              }]}
            >
              <Checkbox>我已阅读并同意隐私政策</Checkbox>
            </Form.Item>
            <Space orientation="vertical" size={12} style={{ width: '100%' }}>
              <Button type="primary" htmlType="submit" size="large" block loading={submitting}>
                完成激活
              </Button>
              <Button type="link" block disabled={submitting} onClick={goBack}>
                返回上一步
              </Button>
            </Space>
          </Form>
        ) : null}
      </Card>
    </div>
  );
}
