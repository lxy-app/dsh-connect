import {
  Alert,
  Button,
  Card,
  Col,
  Progress,
  Row,
  Space,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import {
  DashboardOutlined,
  HddOutlined,
  QuestionCircleOutlined,
  SyncOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';
import type { AdminPreviewWorkerMetrics } from '../api/client';
import { formatDateTime } from '../utils/format';
import type { PreviewWorkerMetricsErrorKind, PreviewWorkerTerminalStatus } from './usePreviewWorkerMetricsPolling';

const { Text } = Typography;

const CPU_TOOLTIP = '当前 Worker 主进程全部线程的 CPU 使用率，按 sysinfo 可见 CPU 数归一化到 0–100%，不含 LibreOffice 子进程';
const RSS_TOOLTIP = '当前 Worker 主进程常驻物理内存，不含 Swap 与 LibreOffice 子进程，不推断容器限额';
const ACTIVE_TOOLTIP = '已占用并发槽位的任务，包括输入落盘、文档转换、结果读取与取消清理';
const QUEUED_TOOLTIP = '已通过 Worker 请求校验、正在等待并发槽位的任务数';

function formatRssBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unit = 'B';
  for (const nextUnit of units) {
    if (size < 1024) break;
    size /= 1024;
    unit = nextUnit;
  }
  return `${size.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

function formatUptime(value: number): string {
  const total = Math.max(0, Math.floor(value));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days >= 1) return `${days} 天 ${hours} 小时`;
  if (hours >= 1) return `${hours} 小时 ${minutes} 分`;
  if (minutes >= 1) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

function formatCpuPercent(value: number): string {
  return `${Number(value.toFixed(1))}%`;
}

export interface PreviewWorkerMetricsCardProps {
  metrics: AdminPreviewWorkerMetrics | null;
  initialLoading: boolean;
  refreshing: boolean;
  error: PreviewWorkerMetricsErrorKind;
  terminalStatus: PreviewWorkerTerminalStatus;
  stale: boolean;
  onRefresh: () => void;
}

export function PreviewWorkerMetricsCard({
  metrics,
  initialLoading,
  refreshing,
  error,
  terminalStatus,
  stale,
  onRefresh,
}: PreviewWorkerMetricsCardProps) {
  const { token } = theme.useToken();

  const metricValueStyle = {
    fontSize: 28,
    fontWeight: 600,
    lineHeight: 1.2,
    color: token.colorText,
    overflowWrap: 'anywhere' as const,
  };
  const metricUnitStyle = {
    fontSize: 16,
    fontWeight: 500,
    color: token.colorTextSecondary,
  };
  const metricFootStyle = {
    marginTop: 'auto',
    paddingTop: 12,
    whiteSpace: 'normal' as const,
    lineHeight: 1.5,
  };
  const metricCardBodyStyle = {
    minHeight: 148,
    display: 'flex',
    flexDirection: 'column' as const,
  };
  const metaItemStyle = {
    padding: '12px 16px',
    borderRadius: token.borderRadius,
    background: token.colorFillQuaternary,
    minWidth: 0,
    height: '100%',
  };
  const metaValueStyle = {
    marginTop: 4,
    color: token.colorText,
    fontSize: 13,
    lineHeight: 1.5,
    overflowWrap: 'anywhere' as const,
  };

  let extra = <Text type="secondary" style={{ fontSize: 12 }}>正在加载…</Text>;
  if (error === 'forbidden') {
    extra = <Tag color="warning" style={{ marginInlineEnd: 0 }}>无权限</Tag>;
  } else if (error === 'unauthorized') {
    extra = <Text type="secondary" style={{ fontSize: 12 }}>已停止刷新</Text>;
  } else if (terminalStatus === 'not_configured') {
    extra = (
      <Space wrap size={8}>
        <Tag style={{ marginInlineEnd: 0 }}>未配置</Tag>
        <Text type="secondary" style={{ fontSize: 12 }}>已停止自动刷新</Text>
      </Space>
    );
  } else if (terminalStatus === 'unsupported') {
    extra = (
      <Space wrap size={8}>
        <Tag style={{ marginInlineEnd: 0 }}>不支持</Tag>
        <Text type="secondary" style={{ fontSize: 12 }}>已停止自动刷新</Text>
      </Space>
    );
  } else if (metrics) {
    const statusTag = stale ? (
      <Tag color="warning" style={{ marginInlineEnd: 0 }}>数据可能已过期</Tag>
    ) : error === 'unavailable' ? (
      <Tag color="warning" style={{ marginInlineEnd: 0 }}>刷新失败</Tag>
    ) : metrics.status === 'warming_up' ? (
      <Tag color="processing" style={{ marginInlineEnd: 0 }}>采样中</Tag>
    ) : (
      <Tag color="success" style={{ marginInlineEnd: 0 }}>指标可用</Tag>
    );
    extra = (
      <Space wrap size={12}>
        {statusTag}
        <Text type="secondary" style={{ fontSize: 12 }}>每 10 秒自动刷新</Text>
        <Text type="secondary" style={{ fontSize: 12 }}>采样于 {formatDateTime(metrics.sampledAt)}</Text>
      </Space>
    );
  } else if (error === 'unavailable') {
    extra = <Tag color="warning" style={{ marginInlineEnd: 0 }}>暂不可用</Tag>;
  }

  const showUnavailableBody = !metrics && error === 'unavailable' && !terminalStatus;

  return (
    <Card
      data-testid="preview-worker-card"
      title={(
        <Space wrap size={8}>
          <span>Preview Worker 资源与任务</span>
          <Tag style={{ marginInlineEnd: 0 }}>独立服务 · 当前 Worker 进程</Tag>
        </Space>
      )}
      extra={extra}
      styles={{ header: { flexWrap: 'wrap', rowGap: 8, columnGap: 12 } }}
      loading={initialLoading && !metrics && !terminalStatus}
      style={{ marginBottom: 16 }}
    >
      {error === 'forbidden' ? (
        <Alert
          type="warning"
          showIcon
          title="当前账号无权限查看 Preview Worker 指标"
          description="Preview Worker 指标仅向 Owner / Admin 开放，权限由 Server 强制校验；Server 配置、Server 指标与数据库状态不受影响。"
          action={(
            <Button size="small" loading={refreshing} onClick={onRefresh}>
              重试
            </Button>
          )}
        />
      ) : error === 'unauthorized' ? (
        <Alert type="info" showIcon title="登录状态已失效，请重新登录" />
      ) : terminalStatus === 'not_configured' ? (
        <Alert
          type="info"
          showIcon
          title="未配置 Office 转换 Worker"
          description={(
            <div>
              <div>未配置 Office 转换 Worker；PDF 原文件预览不受影响</div>
              <div>自动刷新已停止；如需启用 Office 转换，请配置 Worker 后手动重新检测。</div>
            </div>
          )}
          action={(
            <Button size="small" loading={refreshing} onClick={onRefresh}>
              重新检测
            </Button>
          )}
        />
      ) : terminalStatus === 'unsupported' ? (
        <Alert
          type="info"
          showIcon
          title="当前 Server 或 Worker 不支持进程资源监控"
          description={(
            <div>
              <div>当前 Server 或 Worker 不支持进程资源监控，可手动重新检测</div>
              <div>可能为旧版 Server、health-only 模式或旧版 Worker；PDF 原文件预览与 Server 指标不受影响。</div>
            </div>
          )}
          action={(
            <Button size="small" loading={refreshing} onClick={onRefresh}>
              重新检测
            </Button>
          )}
        />
      ) : metrics ? (
        <Space orientation="vertical" size={16} style={{ width: '100%' }}>
          {metrics.status === 'warming_up' ? (
            <Alert type="info" showIcon title="正在建立 CPU 采样窗口，其余可用指标正常显示" />
          ) : null}
          {error === 'unavailable' ? (
            <Alert
              type="warning"
              showIcon
              title="Worker 监控暂不可用"
              description={(
                <div>
                  <div>Worker 监控暂时不可用；Server 指标与数据库状态不受影响</div>
                  <div>当前显示最后一次成功响应中的数据，采样于 {formatDateTime(metrics.sampledAt)}</div>
                  <div>检查 office-preview profile、Server–Worker 内网连通和 Token 配置</div>
                </div>
              )}
            />
          ) : null}

          <div
            data-testid="preview-worker-metrics-grid"
            data-stale={stale ? 'true' : 'false'}
            style={{ opacity: stale ? 0.6 : 1 }}
          >
            <Row gutter={[16, 16]}>
              <Col xs={24} sm={12} xl={6}>
                <Card size="small" data-testid="preview-worker-metric-cpu" styles={{ body: metricCardBodyStyle }}>
                  <Space size={6}>
                    <DashboardOutlined style={{ color: token.colorPrimary }} />
                    <Text type="secondary">CPU 使用率</Text>
                    <Tooltip title={CPU_TOOLTIP}>
                      <QuestionCircleOutlined aria-label="Worker CPU 使用率口径说明" style={{ color: token.colorTextTertiary }} />
                    </Tooltip>
                  </Space>
                  <div style={{ marginTop: 14 }}>
                    {metrics.cpuUsagePercent !== null ? (
                      <div style={metricValueStyle}>{formatCpuPercent(metrics.cpuUsagePercent)}</div>
                    ) : (
                      <Space size={8} align="center">
                        <span style={metricValueStyle}>—</span>
                        <Tag color="processing" style={{ marginInlineEnd: 0 }}>采样中</Tag>
                      </Space>
                    )}
                  </div>
                  {metrics.cpuUsagePercent !== null ? (
                    <Progress
                      percent={Math.min(100, Math.max(0, metrics.cpuUsagePercent))}
                      showInfo={false}
                      size={['100%', 4]}
                      style={{ marginTop: 12, marginBottom: 0 }}
                    />
                  ) : null}
                  <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                    {metrics.cpuUsagePercent !== null
                      ? `最近采样窗口 · ${metrics.logicalCpuCount} 个逻辑核`
                      : `${metrics.logicalCpuCount} 个逻辑核 · 采样窗口未形成`}
                  </Text>
                </Card>
              </Col>

              <Col xs={24} sm={12} xl={6}>
                <Card size="small" data-testid="preview-worker-metric-memory" styles={{ body: metricCardBodyStyle }}>
                  <Space size={6}>
                    <HddOutlined style={{ color: token.colorPrimary }} />
                    <Text type="secondary">内存占用 RSS</Text>
                    <Tooltip title={RSS_TOOLTIP}>
                      <QuestionCircleOutlined aria-label="Worker 内存占用 RSS 口径说明" style={{ color: token.colorTextTertiary }} />
                    </Tooltip>
                  </Space>
                  <div style={{ ...metricValueStyle, marginTop: 14 }}>{formatRssBytes(metrics.memoryRssBytes)}</div>
                  <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                    Worker 主进程 · 不含 LibreOffice
                  </Text>
                </Card>
              </Col>

              <Col xs={24} sm={12} xl={6}>
                <Card size="small" data-testid="preview-worker-metric-active" styles={{ body: metricCardBodyStyle }}>
                  <Space size={6}>
                    <SyncOutlined style={{ color: token.colorPrimary }} />
                    <Text type="secondary">处理中任务</Text>
                    <Tooltip title={ACTIVE_TOOLTIP}>
                      <QuestionCircleOutlined aria-label="处理中任务口径说明" style={{ color: token.colorTextTertiary }} />
                    </Tooltip>
                  </Space>
                  <div style={{ marginTop: 14, ...metricValueStyle }}>
                    {metrics.activeJobs}
                    <span style={metricUnitStyle}>{` / ${metrics.maxConcurrency} 个槽位`}</span>
                  </div>
                  <Progress
                    percent={Math.min(100, Math.max(0, (metrics.activeJobs / metrics.maxConcurrency) * 100))}
                    showInfo={false}
                    strokeColor={metrics.activeJobs >= metrics.maxConcurrency ? token.colorWarning : token.colorSuccess}
                    size={['100%', 4]}
                    style={{ marginTop: 12, marginBottom: 0 }}
                  />
                  <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                    已占槽位 · 含上传、转换与读取
                  </Text>
                </Card>
              </Col>

              <Col xs={24} sm={12} xl={6}>
                <Card size="small" data-testid="preview-worker-metric-queued" styles={{ body: metricCardBodyStyle }}>
                  <Space size={6}>
                    <UnorderedListOutlined style={{ color: token.colorPrimary }} />
                    <Text type="secondary">排队任务</Text>
                    <Tooltip title={QUEUED_TOOLTIP}>
                      <QuestionCircleOutlined aria-label="排队任务口径说明" style={{ color: token.colorTextTertiary }} />
                    </Tooltip>
                  </Space>
                  <div style={{ marginTop: 14 }}>
                    <Space size={8} align="center" wrap>
                      <span
                        style={{
                          ...metricValueStyle,
                          color: metrics.queuedJobs > 0 ? token.colorWarning : metricValueStyle.color,
                        }}
                      >
                        {metrics.queuedJobs}
                        <span style={metricUnitStyle}> 个</span>
                      </span>
                      {metrics.queuedJobs > 0 ? (
                        <Tag color="warning" style={{ marginInlineEnd: 0 }}>排队中</Tag>
                      ) : null}
                    </Space>
                  </div>
                  <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                    {metrics.queuedJobs > 0 && metrics.activeJobs >= metrics.maxConcurrency
                      ? '并发槽位已满 · 正在等待可用并发槽位'
                      : '正在等待可用并发槽位'}
                  </Text>
                </Card>
              </Col>
            </Row>
          </div>

          <Row gutter={[12, 12]}>
            <Col xs={24} sm={12} xl={6}>
              <div style={metaItemStyle}>
                <Text type="secondary" style={{ fontSize: 12 }}>Worker 版本</Text>
                <div data-testid="preview-worker-version" style={metaValueStyle}>{metrics.workerVersion}</div>
              </div>
            </Col>
            <Col xs={24} sm={12} xl={6}>
              <div style={metaItemStyle}>
                <Text type="secondary" style={{ fontSize: 12 }}>运行时长</Text>
                <div data-testid="preview-worker-uptime" style={metaValueStyle}>{formatUptime(metrics.uptimeSeconds)}</div>
              </div>
            </Col>
            <Col xs={24} sm={12} xl={6}>
              <div style={metaItemStyle}>
                <Text type="secondary" style={{ fontSize: 12 }}>线程数</Text>
                <div style={metaValueStyle}>
                  <span data-testid="preview-worker-threads">
                    {metrics.threadCount !== null ? `${metrics.threadCount} 个` : '—'}
                  </span>
                  {metrics.threadCount === null ? (
                    <Text type="secondary" style={{ fontSize: 12 }}>（当前平台不支持采集）</Text>
                  ) : null}
                </div>
              </div>
            </Col>
            <Col xs={24} sm={12} xl={6}>
              <div style={metaItemStyle}>
                <Text type="secondary" style={{ fontSize: 12 }}>启动时间</Text>
                <div data-testid="preview-worker-started-at" style={metaValueStyle}>{formatDateTime(metrics.processStartedAt)}</div>
              </div>
            </Col>
          </Row>

          <div style={{ padding: '10px 14px', borderRadius: token.borderRadius, background: token.colorFillQuaternary }}>
            <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.6 }}>
              <strong style={{ color: token.colorTextSecondary, fontWeight: 500 }}>统计口径：</strong>
              CPU/RSS 仅统计 Worker 主进程，不含 LibreOffice 子进程；处理中任务表示已占用并发槽位，排队任务表示等待槽位。指标可用不代表每一次文档转换均成功。
            </Text>
          </div>
        </Space>
      ) : showUnavailableBody ? (
        <Alert
          type="warning"
          showIcon
          title="Worker 监控暂不可用"
          description={(
            <div>
              <div>Worker 监控暂时不可用；Server 指标与数据库状态不受影响</div>
              <div>检查 office-preview profile、Server–Worker 内网连通和 Token 配置</div>
            </div>
          )}
          action={(
            <Button size="small" loading={refreshing} onClick={onRefresh}>
              重试
            </Button>
          )}
        />
      ) : null}
    </Card>
  );
}
