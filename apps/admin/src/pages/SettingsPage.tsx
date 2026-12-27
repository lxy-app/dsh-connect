import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Progress,
  Result,
  Row,
  Space,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import {
  ApartmentOutlined,
  ClockCircleOutlined,
  DashboardOutlined,
  HddOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { adminApi, ApiError } from '../api/client';
import type { AdminSettings, AdminSystemMetrics } from '../api/client';
import { useAuth } from '../auth/AuthProvider';
import { formatDateTime } from '../utils/format';
import { PreviewWorkerMetricsCard } from './PreviewWorkerMetricsCard';
import { usePreviewWorkerMetricsPolling } from './usePreviewWorkerMetricsPolling';

const { Title, Text } = Typography;

const METRICS_POLL_INTERVAL_MS = 10_000;
const METRICS_STALE_MS = 30_000;

const CPU_TOOLTIP = '当前 Server 进程全部线程的 CPU 使用率，按 sysinfo 可见 CPU 数归一化到 0–100%，基于最近一次采样窗口计算';
const RSS_TOOLTIP = '当前 Server 进程占用的常驻物理内存，不含 Swap，也不包含数据库、Connector 或 preview-worker';

function formatSeconds(value: number): string {
  return `${value.toLocaleString()} 秒`;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unit = 'B';
  for (const nextUnit of units) {
    if (size < 1024) break;
    size /= 1024;
    unit = nextUnit;
  }
  return `${size.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit} (${value.toLocaleString()} B)`;
}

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

type MetricsErrorKind = 'unavailable' | 'forbidden' | 'unauthorized' | null;

export function SettingsPage() {
  const { user } = useAuth();
  const canView = user?.role === 'owner' || user?.role === 'admin';
  const { token } = theme.useToken();

  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [loading, setLoading] = useState(canView);
  const [error, setError] = useState<string | null>(null);

  const [metrics, setMetrics] = useState<AdminSystemMetrics | null>(null);
  const [metricsInitialLoading, setMetricsInitialLoading] = useState(canView);
  const [metricsRefreshing, setMetricsRefreshing] = useState(false);
  const [metricsError, setMetricsError] = useState<MetricsErrorKind>(null);
  const [metricsUnsupported, setMetricsUnsupported] = useState(false);
  const [metricsStale, setMetricsStale] = useState(false);

  const canViewRef = useRef(canView);
  canViewRef.current = canView;
  const mountedRef = useRef(false);
  const settingsControllerRef = useRef<AbortController | null>(null);
  const metricsControllerRef = useRef<AbortController | null>(null);
  const metricsInFlightRef = useRef<Promise<void> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSuccessMonoRef = useRef<number | null>(null);
  const settingsSettledRef = useRef(false);
  const unsupportedRef = useRef(false);
  const authBlockedRef = useRef(false);
  const fetchMetricsRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const clearStaleTimer = useCallback(() => {
    if (staleTimerRef.current !== null) {
      clearTimeout(staleTimerRef.current);
      staleTimerRef.current = null;
    }
  }, []);

  const abortSettingsRequest = useCallback(() => {
    if (settingsControllerRef.current) {
      settingsControllerRef.current.abort();
      settingsControllerRef.current = null;
    }
  }, []);

  const abortMetricsRequest = useCallback(() => {
    if (metricsControllerRef.current) {
      metricsControllerRef.current.abort();
      metricsControllerRef.current = null;
    }
    metricsInFlightRef.current = null;
  }, []);

  const scheduleStaleCheck = useCallback(() => {
    clearStaleTimer();
    if (!mountedRef.current || lastSuccessMonoRef.current === null) return;
    if (document.visibilityState === 'hidden') return;

    const tick = () => {
      staleTimerRef.current = null;
      if (!mountedRef.current || lastSuccessMonoRef.current === null) return;
      if (document.visibilityState === 'hidden') return;
      const elapsed = performance.now() - lastSuccessMonoRef.current;
      const stale = elapsed > METRICS_STALE_MS;
      setMetricsStale(stale);
      const nextDelay = stale ? 1_000 : Math.min(1_000, Math.max(100, METRICS_STALE_MS - elapsed + 10));
      staleTimerRef.current = setTimeout(tick, nextDelay);
    };

    const elapsed = performance.now() - lastSuccessMonoRef.current;
    staleTimerRef.current = setTimeout(tick, Math.min(1_000, Math.max(100, METRICS_STALE_MS - elapsed + 10)));
  }, [clearStaleTimer]);

  const schedulePoll = useCallback(() => {
    clearPollTimer();
    if (!mountedRef.current || !canViewRef.current) return;
    if (document.visibilityState === 'hidden') return;
    if (unsupportedRef.current || authBlockedRef.current) return;
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      void fetchMetricsRef.current();
    }, METRICS_POLL_INTERVAL_MS);
  }, [clearPollTimer]);

  const fetchMetrics = useCallback((): Promise<void> => {
    if (metricsInFlightRef.current) return metricsInFlightRef.current;

    const controller = new AbortController();
    metricsControllerRef.current = controller;
    setMetricsRefreshing(true);

    const requestPromise = adminApi.systemMetrics(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        lastSuccessMonoRef.current = performance.now();
        unsupportedRef.current = false;
        authBlockedRef.current = false;
        setMetrics(snapshot);
        setMetricsUnsupported(false);
        setMetricsError(null);
        setMetricsStale(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (cause instanceof ApiError && cause.status === 401) {
          // Global onUnauthorized already clears the session; do not retry or show local retry loops.
          authBlockedRef.current = true;
          clearPollTimer();
          setMetricsError('unauthorized');
          return;
        }
        if (cause instanceof ApiError && cause.status === 403) {
          authBlockedRef.current = true;
          clearPollTimer();
          setMetricsError('forbidden');
          return;
        }
        if (cause instanceof ApiError && cause.status === 404) {
          unsupportedRef.current = true;
          clearPollTimer();
          setMetricsUnsupported(true);
          setMetricsError(null);
          setMetricsStale(false);
          return;
        }
        setMetricsError('unavailable');
        if (lastSuccessMonoRef.current !== null) {
          setMetricsStale(performance.now() - lastSuccessMonoRef.current > METRICS_STALE_MS);
        }
      })
      .finally(() => {
        if (metricsInFlightRef.current === requestPromise) metricsInFlightRef.current = null;
        if (metricsControllerRef.current === controller) metricsControllerRef.current = null;
        if (!mountedRef.current) return;
        if (!controller.signal.aborted) setMetricsInitialLoading(false);
        setMetricsRefreshing(false);
        scheduleStaleCheck();
        schedulePoll();
      });

    metricsInFlightRef.current = requestPromise;
    return requestPromise;
  }, [clearPollTimer, schedulePoll, scheduleStaleCheck]);

  fetchMetricsRef.current = fetchMetrics;

  const loadSettings = useCallback(async () => {
    if (!canViewRef.current) return;
    abortSettingsRequest();
    const controller = new AbortController();
    settingsControllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const response = await adminApi.settings(controller.signal);
      if (!controller.signal.aborted && mountedRef.current) {
        settingsSettledRef.current = true;
        setSettings(response);
      }
    } catch (cause) {
      if (!controller.signal.aborted && mountedRef.current) {
        settingsSettledRef.current = true;
        if (cause instanceof ApiError && cause.status === 401) return;
        setError(cause instanceof Error ? cause.message : '加载运行配置失败');
      }
    } finally {
      if (!controller.signal.aborted && mountedRef.current) setLoading(false);
      if (settingsControllerRef.current === controller) settingsControllerRef.current = null;
    }
  }, [abortSettingsRequest]);

  useEffect(() => {
    if (!canView) {
      setSettings(null);
      setError(null);
      setLoading(false);
      setMetrics(null);
      setMetricsInitialLoading(true);
      setMetricsRefreshing(false);
      setMetricsError(null);
      setMetricsUnsupported(false);
      setMetricsStale(false);
      return;
    }

    mountedRef.current = true;
    settingsSettledRef.current = false;
    unsupportedRef.current = false;
    authBlockedRef.current = false;
    lastSuccessMonoRef.current = null;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearPollTimer();
        clearStaleTimer();
        abortSettingsRequest();
        abortMetricsRequest();
        return;
      }
      if (!canViewRef.current) return;
      if (!settingsSettledRef.current) void loadSettings();
      if (!unsupportedRef.current && !authBlockedRef.current) {
        void fetchMetrics();
      } else {
        scheduleStaleCheck();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    void loadSettings();
    void fetchMetrics();

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearPollTimer();
      clearStaleTimer();
      abortSettingsRequest();
      abortMetricsRequest();
      unsupportedRef.current = false;
      authBlockedRef.current = false;
    };
  }, [
    abortMetricsRequest,
    abortSettingsRequest,
    canView,
    clearPollTimer,
    clearStaleTimer,
    fetchMetrics,
    loadSettings,
    scheduleStaleCheck,
  ]);

  const workerMetrics = usePreviewWorkerMetricsPolling(canView);
  const refreshWorkerMetrics = workerMetrics.refresh;

  const handleManualRefresh = useCallback(() => {
    void loadSettings();
    void fetchMetrics();
    void refreshWorkerMetrics();
  }, [fetchMetrics, loadSettings, refreshWorkerMetrics]);

  const handleRetryMetrics = useCallback(() => {
    void fetchMetrics();
  }, [fetchMetrics]);

  const handleRefreshWorker = useCallback(() => {
    void refreshWorkerMetrics();
  }, [refreshWorkerMetrics]);

  if (!canView) {
    return (
      <Result
        status="403"
        title="当前账号没有系统设置权限"
        subTitle="运行配置仅向 Owner / Admin 开放；Server 会独立强制相同权限。"
      />
    );
  }

  const metricValueStyle = {
    fontSize: 28,
    fontWeight: 600,
    lineHeight: 1.2,
    color: token.colorText,
    overflowWrap: 'anywhere' as const,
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

  let metricsExtra = <Text type="secondary" style={{ fontSize: 12 }}>正在加载…</Text>;
  if (metricsUnsupported) {
    metricsExtra = (
      <Space wrap size={8}>
        <Tag style={{ marginInlineEnd: 0 }}>不支持</Tag>
        <Text type="secondary" style={{ fontSize: 12 }}>已停止自动刷新</Text>
      </Space>
    );
  } else if (metricsError === 'forbidden') {
    metricsExtra = <Tag color="warning" style={{ marginInlineEnd: 0 }}>无权限</Tag>;
  } else if (metricsError === 'unauthorized') {
    metricsExtra = <Text type="secondary" style={{ fontSize: 12 }}>已停止刷新</Text>;
  } else if (metrics) {
    const statusTag = metricsStale ? (
      <Tag color="warning" style={{ marginInlineEnd: 0 }}>数据可能已过期</Tag>
    ) : metricsError === 'unavailable' ? (
      <Tag color="warning" style={{ marginInlineEnd: 0 }}>刷新失败</Tag>
    ) : (
      <Tag color="success" style={{ marginInlineEnd: 0 }}>指标可用</Tag>
    );
    metricsExtra = (
      <Space wrap size={12}>
        {statusTag}
        <Text type="secondary" style={{ fontSize: 12 }}>每 10 秒自动刷新</Text>
        <Text type="secondary" style={{ fontSize: 12 }}>采样于 {formatDateTime(metrics.sampledAt)}</Text>
      </Space>
    );
  } else if (metricsError === 'unavailable') {
    metricsExtra = <Tag color="warning" style={{ marginInlineEnd: 0 }}>暂不可用</Tag>;
  }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 20, gap: 16, flexWrap: 'wrap' }}>
        <div>
          <Title level={4} style={{ marginBottom: 2 }}>系统设置</Title>
          <Text type="secondary">查看 Server 与 Preview Worker 的只读运行配置、服务资源和数据库健康状态</Text>
        </div>
        <Button icon={<ReloadOutlined />} onClick={handleManualRefresh} loading={loading}>刷新</Button>
      </div>

      <Alert
        type="info"
        showIcon
        title="运行配置由部署管理"
        description="此页不提供在线修改，也不展示配对码、Token、数据库凭据或推送密钥。需要变更时请调整部署配置。"
        style={{ marginBottom: 16 }}
      />

      {error ? (
        <Alert
          type="error"
          showIcon
          title="无法加载运行配置"
          description={error}
          action={<Button size="small" onClick={() => void loadSettings()}>重试</Button>}
          style={{ marginBottom: 16 }}
        />
      ) : null}

      <Card title="Server 运行配置" extra={<Tag>只读</Tag>} loading={loading && !settings} style={{ marginBottom: 16 }}>
        {settings ? (
          <Descriptions
            bordered
            column={{ xs: 1, md: 2 }}
            items={[
              { key: 'serverUrl', label: 'Server 地址', children: <Text copyable={{ text: settings.serverUrl }}>{settings.serverUrl}</Text> },
              { key: 'generatedAt', label: '生成时间', children: formatDateTime(settings.generatedAt) },
              { key: 'pairingCodeTTL', label: '配对码有效期', children: formatSeconds(settings.pairingCodeTTLSeconds) },
              { key: 'mobileAccessTokenTTL', label: '手机 Access Token 有效期', children: formatSeconds(settings.mobileAccessTokenTTLSeconds) },
              { key: 'adminSessionTTL', label: 'Admin 会话有效期', children: formatSeconds(settings.adminSessionTTLSeconds) },
              { key: 'commandTimeout', label: '命令超时', children: formatSeconds(settings.commandTimeoutSeconds) },
              { key: 'attachmentsMode', label: '附件模式', children: <Text code>{settings.attachmentsMode}</Text> },
              { key: 'maxAttachmentBytes', label: '单附件上限', children: formatBytes(settings.maxAttachmentBytes) },
              { key: 'attachmentTTL', label: '附件保留时间', children: formatSeconds(settings.attachmentTTLSeconds) },
              {
                key: 'goVersion',
                label: 'Rust 版本',
                children: <Text code style={{ wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>{settings.goVersion}</Text>,
              },
            ]}
          />
        ) : null}
      </Card>

      <Card
        data-testid="system-metrics-card"
        title={
          <Space wrap size={8}>
            <span>Server 资源占用</span>
            <Tag style={{ marginInlineEnd: 0 }}>当前 Server 进程</Tag>
          </Space>
        }
        extra={metricsExtra}
        styles={{ header: { flexWrap: 'wrap', rowGap: 8, columnGap: 12 } }}
        loading={metricsInitialLoading && !metrics}
        style={{ marginBottom: 16 }}
      >
        {metricsUnsupported ? (
          <Alert
            type="info"
            showIcon
            title="当前后端不支持进程资源指标"
            description="当前 Server 未提供进程资源指标接口；可能为未启用 API 模式、较早版本或未开放该扩展的后端"
            action={(
              <Button size="small" loading={metricsRefreshing} onClick={handleRetryMetrics}>
                重新检测
              </Button>
            )}
          />
        ) : metricsError === 'forbidden' ? (
          <Alert
            type="warning"
            showIcon
            title="当前账号无权限查看进程资源指标"
            description="进程资源指标仅向 Owner / Admin 开放，权限由 Server 强制校验；配置与数据库状态不受影响。"
            action={(
              <Button size="small" loading={metricsRefreshing} onClick={handleRetryMetrics}>
                重试
              </Button>
            )}
          />
        ) : metricsError === 'unauthorized' ? (
          <Alert type="info" showIcon title="登录状态已失效，请重新登录" />
        ) : metrics ? (
          <Space orientation="vertical" size={16} style={{ width: '100%' }}>
            {metrics.status === 'warming_up' ? (
              <Alert type="info" showIcon title="正在建立 CPU 采样窗口，其余可用指标正常显示" />
            ) : null}
            {metricsError === 'unavailable' ? (
              <Alert
                type="warning"
                showIcon
                title="资源指标暂时不可用；配置与数据库状态不受影响"
                description={`当前显示最后一次成功响应中的数据，采样于 ${formatDateTime(metrics.sampledAt)}`}
              />
            ) : null}

            <div data-testid="system-metrics-grid" data-stale={metricsStale ? 'true' : 'false'} style={{ opacity: metricsStale ? 0.6 : 1 }}>
              <Row gutter={[16, 16]}>
                <Col xs={24} sm={12} xl={6}>
                  <Card size="small" data-testid="metric-cpu" styles={{ body: metricCardBodyStyle }}>
                    <Space size={6}>
                      <DashboardOutlined style={{ color: token.colorPrimary }} />
                      <Text type="secondary">CPU 使用率</Text>
                      <Tooltip title={CPU_TOOLTIP}>
                        <QuestionCircleOutlined aria-label="CPU 使用率口径说明" style={{ color: token.colorTextTertiary }} />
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
                  <Card size="small" data-testid="metric-memory" styles={{ body: metricCardBodyStyle }}>
                    <Space size={6}>
                      <HddOutlined style={{ color: token.colorPrimary }} />
                      <Text type="secondary">内存占用 RSS</Text>
                      <Tooltip title={RSS_TOOLTIP}>
                        <QuestionCircleOutlined aria-label="内存占用 RSS 口径说明" style={{ color: token.colorTextTertiary }} />
                      </Tooltip>
                    </Space>
                    <div style={{ ...metricValueStyle, marginTop: 14 }}>{formatRssBytes(metrics.memoryRssBytes)}</div>
                    <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                      常驻物理内存 · 不含 Swap
                    </Text>
                  </Card>
                </Col>

                <Col xs={24} sm={12} xl={6}>
                  <Card size="small" data-testid="metric-uptime" styles={{ body: metricCardBodyStyle }}>
                    <Space size={6}>
                      <ClockCircleOutlined style={{ color: token.colorPrimary }} />
                      <Text type="secondary">运行时长</Text>
                    </Space>
                    <div style={{ ...metricValueStyle, fontSize: 24, marginTop: 14 }}>{formatUptime(metrics.uptimeSeconds)}</div>
                    <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                      启动于 {formatDateTime(metrics.processStartedAt)}
                    </Text>
                  </Card>
                </Col>

                <Col xs={24} sm={12} xl={6}>
                  <Card size="small" data-testid="metric-threads" styles={{ body: metricCardBodyStyle }}>
                    <Space size={6}>
                      <ApartmentOutlined style={{ color: token.colorPrimary }} />
                      <Text type="secondary">线程数</Text>
                    </Space>
                    <div style={{ ...metricValueStyle, marginTop: 14 }}>
                      {metrics.threadCount !== null ? metrics.threadCount : '—'}
                    </div>
                    <Text type="secondary" style={{ ...metricFootStyle, fontSize: 12 }}>
                      {metrics.threadCount !== null ? 'Server 进程当前线程总数' : '当前平台不支持线程数采集'}
                    </Text>
                  </Card>
                </Col>
              </Row>
            </div>

            <div style={{ padding: '10px 14px', borderRadius: token.borderRadius, background: token.colorFillQuaternary }}>
              <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.6 }}>
                <strong style={{ color: token.colorTextSecondary, fontWeight: 500 }}>统计口径：</strong>
                Rust 实现仅统计当前 Server 主进程，不含数据库、Connector 与 preview-worker；CPU 已按全部可见逻辑核归一化。首版仅展示 RSS 绝对值，不推断容器限额，不计算内存占用百分比。
              </Text>
            </div>
          </Space>
        ) : metricsError === 'unavailable' ? (
          <Alert
            type="warning"
            showIcon
            title="资源指标暂不可用"
            description="资源指标暂时不可用；配置与数据库状态不受影响"
            action={(
              <Button size="small" loading={metricsRefreshing} onClick={handleRetryMetrics}>
                重试
              </Button>
            )}
          />
        ) : null}
      </Card>

      <PreviewWorkerMetricsCard
        metrics={workerMetrics.metrics}
        initialLoading={workerMetrics.initialLoading}
        refreshing={workerMetrics.refreshing}
        error={workerMetrics.error}
        terminalStatus={workerMetrics.terminalStatus}
        stale={workerMetrics.stale}
        onRefresh={handleRefreshWorker}
      />

      <Card
        title="数据库健康"
        extra={<Text type="secondary" style={{ fontSize: 12 }}>随页面加载/手动刷新，不自动轮询</Text>}
        styles={{ header: { flexWrap: 'wrap', rowGap: 8, columnGap: 12 } }}
        style={{ marginBottom: 16 }}
        loading={loading && !settings}
      >
        {settings ? (
          <Space orientation="vertical" size={12} style={{ width: '100%' }}>
            <Space wrap>
              <Text strong>数据库方言</Text>
              <Tag>{settings.databaseDialect}</Tag>
              <Text strong>连接状态</Text>
              <Tag color={settings.databaseConnected ? 'success' : 'error'}>{settings.databaseConnected ? '已连接' : '连接失败'}</Tag>
            </Space>
            <Alert
              type={settings.databaseConnected ? 'success' : 'error'}
              showIcon
              title={settings.databaseConnected ? 'Server 当前可连接数据库' : 'Server 当前无法连接数据库，请检查部署与数据库状态'}
            />
          </Space>
        ) : null}
      </Card>

      <Card title="尚未接入的能力" extra={<Tag>不可在此编辑</Tag>}>
        <Descriptions
          bordered
          column={1}
          items={[
            {
              key: 'push',
              label: 'APNs / FCM 推送',
              children: <Space wrap><Tag>未接入</Tag><Text type="secondary">由部署配置管理；本页不读取或保存推送凭据。</Text></Space>,
            },
            {
              key: 'lockScreen',
              label: '锁屏通知隐私',
              children: <Space wrap><Tag>未接入</Tag><Text type="secondary">由部署配置管理；当前没有可编辑的锁屏通知设置。</Text></Space>,
            },
          ]}
        />
      </Card>
    </div>
  );
}
