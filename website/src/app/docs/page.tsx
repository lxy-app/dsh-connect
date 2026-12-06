import { chapterMetadata } from '@/components/manual';

export const metadata = chapterMetadata('');

export default function ChapterPage() {
  return (
    <article>
      <h1>快速上手</h1>
      <p>已有团队服务时，向管理员索取 Server 地址、登录邮箱和密码，并确认管理员已为你的账号配置访问策略。自建服务请先完成<a href="deploy/">Docker 部署手册</a>；手机上尚无 App，请按<a href="mobile/">手机安装指南</a>选择平台。</p>
      <h2>先让桌面上线</h2>
      <p>管理员在后台“设备管理” → “桌面 Connector” → “添加桌面”生成桌面配对码。桌面用户打开 DSH Connect 面板，填写地址和桌面配对码，核对指纹，选择含有会话的工作区并确认上线。可跟随<a href="desktop/">DSH 插件安装与授权步骤</a>操作。桌面 Connector 仍使用一次性配对码，手机登录不需要扫码。</p>
      <h2>登录并查看授权会话</h2>
      <ol>
        <li>管理员在后台“访问策略”中为你的账号分配桌面、工作区和允许的动作。同一账号的登录手机继承相同策略，单台手机设备可以独立吊销。</li>
        <li>手机打开 App 的“登录”，填写 Server 地址、用户邮箱和密码。密码只用于本次登录，App 保存移动 Access / Refresh Token。</li>
        <li>登录后进入“会话”，从工作区抽屉选择已有会话。若看不到桌面或工作区，请管理员核对用户策略，并由桌面用户核对 Connector 当前开放范围；两边取交集后才可访问。</li>
      </ol>
      <h2>验证第一条回复</h2>
      <p>打开该工作区里已有的会话，先确认能读到历史，再发送“请简要总结当前进度”。保持桌面 DSH 在线，等待本轮回复结束。若输入框只读，请核对用户策略与桌面范围中是否都有发送权限。继续阅读<a href="sessions/">会话与审批操作</a>。</p>
    </article>
  );
}
