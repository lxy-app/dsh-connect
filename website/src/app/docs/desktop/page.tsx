import { chapterMetadata } from '@/components/manual';

export const metadata = chapterMetadata('desktop/');

export default function ChapterPage() {
  return (
    <article>
      <h1>安装 DSH 插件并连接桌面</h1>
      <p>在运行 DeepSeek Harness 的电脑上安装 Connector。开始配对前，向管理员索取 Server 地址和桌面配对码；自行搭建服务请先阅读<a href="../deploy/">Docker 部署手册</a>。</p>
      <p>插件版本必须与 DSH 版本对应：DSH 升级后请重新安装匹配的插件版本，否则插件会被 DSH 的兼容性检查禁用，侧边栏不会出现 Connector 面板。</p>
      <h2>从 npm 安装</h2>
      <ol>
        <li>在 DSH 桌面打开 Plugins（插件管理），进入安装已有插件的界面。</li>
        <li>按下表选择安装包，将对应的一行粘贴到“包名或地址”，核对包名和版本后确认安装。</li>
      </ol>
      <table>
        <thead><tr><th>DSH 版本</th><th>Connector 安装包</th></tr></thead>
        <tbody>
          <tr><td><code>0.3.0-rc.1</code> 及以上</td><td><code>@lxyapp/dsh-connect@0.3.0</code></td></tr>
          <tr><td><code>0.2.x</code></td><td><code>@lxyapp/dsh-connect@0.2.x</code></td></tr>
        </tbody>
      </table>
      <p>DSH <code>0.3.0-rc.1</code> 及以上：</p>
      <pre><code>@lxyapp/dsh-connect@0.3.0</code></pre>
      <p>DSH <code>0.2.x</code>：</p>
      <pre><code>@lxyapp/dsh-connect@0.2.x</code></pre>
      <p>不要将 0.3.x Connector 安装到 DSH 0.2.x，也不要在 DSH 0.3.0-rc.1 及以上继续使用 0.2.x Connector。</p>
      <p><a href="https://www.npmjs.com/package/@lxyapp/dsh-connect">查看 npm 包主页</a> · <a href="https://registry.npmjs.org/@lxyapp/dsh-connect/-/dsh-connect-0.3.0.tgz">下载 0.3.0 插件包（.tgz）</a></p>
      <p>回到已安装插件列表，启用 DSH Connect，确认插件状态为 active，并打开 DSH Connect 面板。若安装源找不到 0.3.0，可将上面的 .tgz 下载链接粘贴到同一个“包名或地址”框，或下载后使用本地包安装；DSH 0.2.x 请使用上方 0.2.x 安装包名。</p>
      <details>
        <summary>从仓库源码打包安装</summary>
        <p>使用 Node.js 24，从仓库根目录执行下列命令。将输出的 .tgz 文件作为本地 npm bundle 安装，随后在 Plugins 页启用。</p>
        <pre><code>{`cd connector/dsh-plugin
npm ci
npm pack`}</code></pre>
        <p>macOS Desktop 使用内置 CLI 安装本地包的命令见<a href="https://github.com/lxy-app/dsh-connect/blob/main/connector/dsh-plugin/README.md">Connector 说明</a>。</p>
      </details>
      <h2>配对桌面并开放工作区</h2>
      <ol>
        <li>管理员在“设备管理” → “桌面 Connector” → “添加桌面”生成一次性桌面配对码。桌面用户在面板填写 Server 地址、桌面名称和该码，选择“保存并配对”。</li>
        <li>在桌面核对设备指纹，勾选希望从手机使用的工作区和动作，选择“确认授权并上线”。回到后台设备列表确认这台桌面在线。</li>
        <li>日后要调整可开放的工作区或动作，在“桌面授权范围”修改并保存。桌面应持续运行 DSH 并能主动连接 Server。</li>
      </ol>
      <h2>配置用户访问策略</h2>
      <p>管理员在后台“访问策略”中按用户分配桌面、工作区和动作。仅查看进展时授予读取即可；发送、取消和审批分别选择。有效范围是用户策略与桌面 Connector 当前开放范围的交集，登录本身不会授予桌面权限。</p>
      <p>手机按<a href="../">快速上手</a>使用邮箱和密码登录，无需扫码或逐手机提交访问申请。设备遗失时，管理员可单独吊销该手机；需要收紧整个账号或某个工作区时，调整用户策略或桌面开放范围即可。DSH 本地会话会保留。</p>
    </article>
  );
}
