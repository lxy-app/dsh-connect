import { Icon } from './Icon';

export function LatestUpdates() {
  return (
    <section className="section updates-section" id="whats-new">
      <div className="container">
        <div className="section-head reveal">
          <div>
            <div className="section-kicker">Latest capabilities</div>
            <h2 className="section-title">新的屏幕，<br />更顺手的推进方式。</h2>
          </div>
          <p className="section-copy">鸿蒙 Pad 横屏布局、回复操作与真实反馈、指令排队和会话模式选择，已经融入同一套移动端体验。</p>
        </div>

        <div className="updates-grid">
          <article className="update-pad reveal">
            <div className="update-pad-copy">
              <div className="update-badge"><span />NEW · HarmonyOS Pad</div>
              <h3>平板打开，<br />整个会话现场。</h3>
              <p>为鸿蒙 Pad 加入自适应横屏布局。导航、会话列表与回复详情同屏呈现，不再只是把手机页面放大。</p>
              <ul className="update-points">
                <li><Icon name="check" size={16} />宽屏展开主从视图，窄分屏回到紧凑布局</li>
                <li><Icon name="check" size={16} />模型与输入弹层居中限宽，长回复保留舒适阅读宽度</li>
              </ul>
              <div className="pad-proof"><Icon name="tablet" size={18} /><span><strong>真机已验证</strong>签名 HAP 安装、冷启动、横屏导航与会话界面</span></div>
            </div>

            <div className="pad-stage" aria-label="鸿蒙 Pad 横屏会话布局示意，内容为模拟数据">
              <div className="pad-device">
                <div className="pad-camera" />
                <div className="pad-screen">
                  <div className="pad-rail" aria-hidden="true">
                    <span className="pad-rail-logo" />
                    <span className="pad-rail-item active"><Icon name="chat" size={14} /></span>
                    <span className="pad-rail-item"><Icon name="check" size={14} /></span>
                    <span className="pad-rail-item"><Icon name="monitor" size={14} /></span>
                    <span className="pad-rail-avatar" />
                  </div>
                  <div className="pad-session-list">
                    <div className="pad-list-heading"><strong>会话</strong><Icon name="plus" size={12} /></div>
                    <div className="pad-workspace-label"><Icon name="folder" size={10} />dsh-connect<span>2</span></div>
                    <div className="pad-session active"><strong>官网新特性宣传</strong><span>刚刚</span><small>整理鸿蒙 Pad 与回复操作…</small></div>
                    <div className="pad-session"><strong>移动端体验检查</strong><span>周一</span><small>核对横屏与分屏布局</small></div>
                    <div className="pad-list-status"><span className="online-dot" />桌面在线 · 已授权</div>
                  </div>
                  <div className="pad-conversation">
                    <div className="pad-chat-head"><div><strong>官网新特性宣传</strong><span>dsh-connect</span></div><span className="pad-mode">创作模式</span></div>
                    <div className="pad-chat-body">
                      <div className="pad-demo-time">今天 10:24 · 模拟会话</div>
                      <div className="pad-user-message">把近期的新特性整理到官网，重点突出鸿蒙 Pad。</div>
                      <div className="pad-assistant-message"><strong>DSH Assistant</strong><p>已整理近期能力。鸿蒙 Pad 采用主从布局，回复尾部也可以直接复制、评价和朗读。</p><div className="pad-reply-actions"><Icon name="copy" size={12} /><Icon name="thumbUp" size={12} /><Icon name="thumbDown" size={12} /><Icon name="volume" size={12} /><span>10:26</span></div></div>
                    </div>
                    <div className="pad-composer"><span>继续补充下一条指令…</span><Icon name="send" size={12} /></div>
                  </div>
                </div>
              </div>
              <div className="pad-caption"><span>Expanded 横屏布局</span><span>界面示意 · 非真实会话</span></div>
            </div>
          </article>

          <article className="update-card update-replies reveal">
            <div className="update-card-top"><span className="card-icon"><Icon name="copy" /></span><span className="update-label">Reply actions</span></div>
            <h3>每一条回复，<br />都能继续用。</h3>
            <p>复制正文、点赞或点踩、朗读回复；滚离原回复后仍可定位与控制播放，暂停能力取决于语音提供方。消息评价写回 DSH Session Log，重新进入会话也能恢复。</p>
            <div className="reply-demo" aria-label="回复操作与播放控制示意">
              <div className="reply-demo-copy">已整理完成，可以从这里继续复制、评价或朗读。</div>
              <div className="reply-demo-actions"><span title="复制"><Icon name="copy" size={16} /></span><span title="点赞"><Icon name="thumbUp" size={16} /></span><span title="点踩"><Icon name="thumbDown" size={16} /></span><span className="playing" title="暂停朗读"><Icon name="volume" size={16} /></span><small>10:26</small></div>
              <div className="playback-demo"><span className="sound-bars" aria-hidden="true"><i /><i /><i /><i /></span><strong>正在朗读回复</strong><span>暂停</span><span>停止</span></div>
            </div>
            <div className="update-tags"><span>iOS</span><span>Android</span><span>HarmonyOS</span></div>
          </article>

          <article className="update-card update-queue reveal">
            <div className="update-card-top"><span className="card-icon mint"><Icon name="layers" /></span><span className="update-label">Prompt queue</span></div>
            <h3>Agent 在忙，<br />想法先进队。</h3>
            <p>当前轮次运行时，先把后续指令加入队列；需要调整时，可以删除排队消息，或选择插话进入当前轮。</p>
            <div className="queue-demo" aria-label="两条排队指令示意">
              <div className="queue-running"><span className="pulse-dot" />当前轮次执行中<strong>正在检查页面</strong></div>
              <div className="queue-entry"><span>01</span><div><strong>补充鸿蒙 Pad 宣传</strong><small>等待当前轮次完成</small></div><Icon name="arrow" size={14} /></div>
              <div className="queue-entry"><span>02</span><div><strong>再检查移动端布局</strong><small>排队中 · 可调整</small></div><Icon name="arrow" size={14} /></div>
            </div>
          </article>

          <article className="update-card update-presets reveal">
            <div className="update-card-top"><span className="card-icon"><Icon name="sliders" /></span><span className="update-label">Session presets</span></div>
            <h3>新会话，<br />从合适的模式开始。</h3>
            <p>跟随桌面默认，或明确选择标准 / 创作模式；进入会话后，标题栏继续显示实际预设。模型与推理强度也可按权限调整。</p>
            <div className="preset-demo" aria-label="会话模式选择示意">
              <div><span className="preset-radio" /><strong>跟随桌面默认</strong><small>由当前桌面配置决定</small></div>
              <div><span className="preset-radio" /><strong>标准模式</strong><small>Standard Agent</small></div>
              <div className="selected"><span className="preset-radio"><i /></span><strong>创作模式</strong><small>Cordis Agent</small><Icon name="check" size={15} /></div>
            </div>
          </article>

          <article className="update-card update-wide reveal">
            <div className="update-card-top"><span className="card-icon mint"><Icon name="file" /></span><span className="update-label">Attachments & preview</span></div>
            <h3>从手机发出文件，<br />也把交付读完。</h3>
            <p>拍照、相册图片与普通文件可随指令发送；桌面 Agent 交付的图片与文档，也能在移动端查看、预览和保存。</p>
            <div className="attachment-demo" aria-label="附件上传与文档预览示意">
              <div><span className="attachment-icon"><Icon name="file" size={16} /></span><strong>现场照片.jpg</strong><small><Icon name="check" size={12} />已附加到指令</small></div>
              <div><span className="attachment-icon"><Icon name="file" size={16} /></span><strong>交付文档.pdf</strong><small>应用内预览<Icon name="arrow" size={12} /></small></div>
            </div>
            <p className="update-footnote">上传需开启 Server 附件写入；Office 预览依赖可选 preview-worker。</p>
          </article>

          <article className="update-card update-wide reveal">
            <div className="update-card-top"><span className="card-icon"><Icon name="volume" /></span><span className="update-label">Voice input & TTS</span></div>
            <h3>说出来，<br />也能继续推进。</h3>
            <p>按住说话，边录边获得转写文本，确认后再发送；回复可通过云端 PCM 流式播放，无需等待整篇 MP3 合成。</p>
            <div className="voice-demo" aria-label="实时语音转写与回复朗读示意">
              <div className="voice-transcript"><span className="sound-bars" aria-hidden="true"><i /><i /><i /><i /></span><div><small>正在转写</small><strong>“帮我总结当前进度”</strong></div></div>
              <div className="voice-confirm"><Icon name="check" size={13} />确认文本后再发送<span>流式朗读<Icon name="volume" size={13} /></span></div>
            </div>
            <p className="update-footnote">平台与语音提供方能力有所不同；云端 ASR / TTS 需自行配置。</p>
          </article>
        </div>
        <p className="updates-note reveal">以上界面为能力示意，不连接真实 DSH；具体原生能力与真机验收范围以各移动端说明为准。</p>
      </div>
    </section>
  );
}
