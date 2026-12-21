import { useCallback, useState } from 'react';
import { Alert, Typography } from 'antd';
import { useSearchParams } from 'react-router-dom';
import { meApi } from '../api/client';
import { DesktopDevicesPanel } from '../components/DesktopDevicesPanel';
import { DesktopPairingWizard } from './PairingPage';

const { Title, Text } = Typography;

export function MyDevicesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const firstDeviceGuide = searchParams.get('guide') === 'first-device';
  const [wizardOpen, setWizardOpen] = useState(firstDeviceGuide);
  const [refreshKey, setRefreshKey] = useState(0);
  const handlePaired = useCallback(() => setRefreshKey((value) => value + 1), []);

  const closeWizard = useCallback(() => {
    setWizardOpen(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('guide');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Title level={4} style={{ marginBottom: 2 }}>我的设备</Title>
        <Text type="secondary">管理当前账号接入的 DSH 桌面，以及各空间在你所有手机上的可见性</Text>
      </div>
      {firstDeviceGuide ? (
        <Alert
          type="success"
          showIcon
          title="账号已激活，接入你的第一台桌面设备"
          description="先生成一次性桌面连接码，再在 DSH Connect Connector 中确认空间与动作，最后用手机登录同一账号。邀请码只用于账号激活，不能代替桌面连接码。"
          style={{ marginBottom: 20 }}
        />
      ) : null}
      <DesktopDevicesPanel personal refreshKey={refreshKey} onAddDesktop={() => setWizardOpen(true)} />
      <DesktopPairingWizard
        api={meApi}
        personal
        open={wizardOpen}
        onClose={closeWizard}
        onPaired={handlePaired}
      />
    </div>
  );
}
