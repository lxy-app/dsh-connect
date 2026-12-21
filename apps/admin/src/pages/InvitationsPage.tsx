import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { CopyOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { adminApi, ApiError } from '../api/client';
import type { CreatedInvitation, Invitation, InvitationStatus } from '../api/client';
import { useAuth } from '../auth/AuthProvider';
import { formatDateTime } from '../utils/format';

const { Link, Paragraph, Text, Title } = Typography;

const statusMeta: Record<InvitationStatus, { color: string; label: string }> = {
  active: { color: 'processing', label: '待激活' },
  redeemed: { color: 'success', label: '已激活' },
  expired: { color: 'default', label: '已过期' },
  revoked: { color: 'error', label: '已作废' },
};

interface InvitationFormValues {
  expiresInHours: number;
  internalNote?: string;
}

export function InvitationsPage() {
  const { message } = AntApp.useApp();
  const { user } = useAuth();
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<CreatedInvitation | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [createForm] = Form.useForm<InvitationFormValues>();

  const canManage = user?.role === 'owner' || user?.role === 'admin';

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setInvitations(await adminApi.invitations());
    } catch (cause) {
      setLoadError(cause instanceof ApiError ? cause.message : '加载邀请列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    createForm.resetFields();
    createForm.setFieldsValue({ expiresInHours: 168, internalNote: undefined });
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    const values = await createForm.validateFields();
    const internalNote = values.internalNote?.trim();
    setCreating(true);
    try {
      const result = await adminApi.createInvitation({
        expiresInHours: values.expiresInHours,
        ...(internalNote ? { internalNote } : {}),
      });
      setCreateOpen(false);
      createForm.resetFields();
      setIssued(result);
      setInvitations((current) => [
        result.invitation,
        ...current.filter((row) => row.invitationId !== result.invitation.invitationId),
      ]);
      message.success('邀请已创建');
    } catch (cause) {
      message.error(cause instanceof ApiError ? cause.message : '创建邀请失败');
    } finally {
      setCreating(false);
    }
  };

  const closeIssued = () => {
    // The server stores only a hash. Discard our sole plaintext copy as soon as
    // this dialog closes so it cannot be recovered by reopening the page UI.
    setIssued(null);
  };

  const revoke = async (target: Invitation) => {
    setRevokingId(target.invitationId);
    try {
      const revoked = await adminApi.revokeInvitation(target.invitationId);
      setInvitations((current) => current.map((row) => (
        row.invitationId === revoked.invitationId ? revoked : row
      )));
      message.success('邀请已作废');
    } catch (cause) {
      message.error(cause instanceof ApiError ? cause.message : '作废邀请失败');
    } finally {
      setRevokingId(null);
    }
  };

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      message.success('已复制到剪贴板');
    } catch {
      message.warning('复制失败，请手动选中复制');
    }
  };

  const columns: ColumnsType<Invitation> = [
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 110,
      render: (status: InvitationStatus) => {
        const meta = statusMeta[status];
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    {
      title: '尾号',
      dataIndex: 'codeSuffix',
      key: 'codeSuffix',
      width: 130,
      render: (suffix: string) => <Text code>•••• {suffix}</Text>,
    },
    {
      title: '备注',
      dataIndex: 'internalNote',
      key: 'internalNote',
      width: 220,
      ellipsis: true,
      render: (note?: string) => note
        ? <Text title={note}>{note}</Text>
        : <Text type="secondary">—</Text>,
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 180,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: '过期时间',
      dataIndex: 'expiresAt',
      key: 'expiresAt',
      width: 180,
      render: (value: string) => formatDateTime(value),
    },
    {
      title: '激活账号',
      key: 'redeemedBy',
      width: 220,
      render: (_, row) => row.redeemedBy ? (
        <div>
          <div>{row.redeemedBy.displayName}</div>
          <Text type="secondary" style={{ fontSize: 12 }}>{row.redeemedBy.email}</Text>
        </div>
      ) : <Text type="secondary">—</Text>,
    },
    {
      title: '激活时间',
      dataIndex: 'redeemedAt',
      key: 'redeemedAt',
      width: 180,
      render: (value?: string) => formatDateTime(value),
    },
  ];

  if (canManage) {
    columns.push({
      title: '操作',
      key: 'actions',
      width: 100,
      render: (_, row) => row.status === 'active' ? (
        <Popconfirm
          title="作废该邀请？"
          description="作废后，此邀请码将无法再用于激活账号。"
          okText="确认作废"
          cancelText="取消"
          okButtonProps={{ danger: true, loading: revokingId === row.invitationId }}
          onConfirm={() => void revoke(row)}
        >
          <Button type="link" size="small" danger>
            作废
          </Button>
        </Popconfirm>
      ) : <Text type="secondary">—</Text>,
    });
  }

  const activationLink = issued
    ? `${window.location.origin}/activate#code=${encodeURIComponent(issued.code)}`
    : null;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 20, gap: 16 }}>
        <div>
          <Title level={4} style={{ marginBottom: 2 }}>
            邀请管理
          </Title>
          <Text type="secondary">
            创建并跟踪账号邀请；完整邀请码仅在创建成功时显示一次，列表不展示邀请码明文
          </Text>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
          {canManage ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建邀请
            </Button>
          ) : null}
        </Space>
      </div>

      <Card>
        {loadError ? (
          <Alert
            type="error"
            showIcon
            title="无法加载邀请列表"
            description={loadError}
            action={<Button size="small" onClick={() => void load()}>重试</Button>}
          />
        ) : (
          <Table<Invitation>
            rowKey="invitationId"
            size="middle"
            loading={loading}
            columns={columns}
            dataSource={invitations}
            scroll={{ x: 1260 }}
            locale={{ emptyText: <Empty description="暂无邀请记录" /> }}
            pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
          />
        )}
      </Card>

      <Modal
        open={createOpen}
        title="新建邀请"
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void submitCreate()}
        onCancel={() => setCreateOpen(false)}
        destroyOnHidden
      >
        <Form<InvitationFormValues>
          form={createForm}
          layout="vertical"
          requiredMark={false}
          preserve={false}
          initialValues={{ expiresInHours: 168 }}
        >
          <Form.Item
            name="expiresInHours"
            label="有效期（小时）"
            rules={[{ required: true, message: '请输入有效期' }]}
            extra="可设置 1–720 小时，默认 7 天"
          >
            <InputNumber min={1} max={720} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            name="internalNote"
            label="内部备注"
            rules={[{ max: 256, message: '内部备注最多 256 个字符' }]}
          >
            <Input.TextArea
              rows={3}
              maxLength={256}
              showCount
              placeholder="可选，仅用于内部识别，最多 256 个字符"
            />
          </Form.Item>
        </Form>
      </Modal>

      {issued && activationLink ? (
        <Modal
          open
          title="邀请创建成功"
          onCancel={closeIssued}
          footer={<Button type="primary" onClick={closeIssued}>关闭</Button>}
        >
          <Alert
            type="warning"
            showIcon
            title="邀请码仅显示这一次"
            description="关闭此窗口后无法再次查看完整邀请码或激活链接，请先复制并妥善保存。"
            style={{ marginBottom: 20 }}
          />
          <Paragraph strong>完整邀请码</Paragraph>
          <Space size={12} wrap>
            <Text code style={{ fontSize: 20, padding: '8px 12px', userSelect: 'all' }}>
              {issued.code}
            </Text>
            <Button icon={<CopyOutlined />} onClick={() => void copy(issued.code)}>
              复制邀请码
            </Button>
          </Space>
          <Paragraph strong style={{ marginTop: 24 }}>激活链接</Paragraph>
          <Paragraph style={{ marginBottom: 8, overflowWrap: 'anywhere' }}>
            <Link href={activationLink} target="_blank" rel="noreferrer">
              {activationLink}
            </Link>
          </Paragraph>
          <Button icon={<CopyOutlined />} onClick={() => void copy(activationLink)}>
            复制激活链接
          </Button>
        </Modal>
      ) : null}
    </div>
  );
}
