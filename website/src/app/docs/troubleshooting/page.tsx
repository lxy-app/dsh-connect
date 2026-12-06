import { chapterMetadata } from '@/components/manual';

export const metadata = chapterMetadata('troubleshooting/');

export default function ChapterPage() {
  return (
    <article>
      <h1>常见问题与恢复</h1>
      <h2>登录时连不上 Server</h2>
      <p>先用手机浏览器打开登录时填写的 Server 地址。127.0.0.1 在手机上指向手机自身，应改为手机可达的 HTTPS 地址。若浏览器也打不开，检查网络、反向代理和证书；若可以打开，再核对登录邮箱、密码，以及账号是否已被管理员启用。</p>
      <h2>已登录却看不到工作区</h2>
      <p>在后台检查桌面是否在线 → 在“访问策略”检查该账号是否获得桌面、工作区和读取动作 → 在桌面 Connector 检查对应工作区是否开放 → 回到手机刷新。有效权限是用户策略与桌面当前开放范围的交集；已看到工作区但没有会话时，在 DSH 核对会话所属的工作区。</p>
      <h2>能阅读但不能发送或审批</h2>
      <p>同时检查后台用户策略和桌面 Connector 开放范围，确认发送或审批动作在两边都已开放。策略收窄会立即收紧后续访问；调整后先刷新会话，再核对当前状态，不重复提交结果不确定的请求。</p>
      <h2>桌面离线或回复中断</h2>
      <p>确认桌面没有休眠、DSH 正在运行、插件 active，再在 DSH Connect 面板检查连接。若浏览器可打开后台而 Connector 无法保持在线，检查代理的 WebSocket 转发。恢复后重新打开会话读取历史，再判断是否需要继续操作。</p>
      <h2>审批卡消失或已失效</h2>
      <p>先核对桌面是否已接管、请求是否过期或被撤回，再查看该会话最新事件。若仍需执行，由桌面根据当前任务发起新的请求。</p>
      <h2>开发包打不开或找不到 Metro</h2>
      <p>iPhone 检查开发团队、设备信任和开发者模式；Android 用 adb devices 确认已授权；鸿蒙用 hdc list targets 核对设备，并确认安装的是为该设备签名的 HAP。已安装但无法加载代码时，在对应 App 目录运行 npm start，确认手机可访问构建机的 Metro 地址。加载到“连接 Server”之后，才检查业务服务地址。</p>
    </article>
  );
}
