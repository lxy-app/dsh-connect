import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConnectionPhase } from '../shared/connection.js'
import type { ConnectionProfileV1, SaveProfileInput } from '../shared/profile.js'
import type { ShellConnectionSnapshot, ShellInteractionPrompt } from '../shared/shell-contract.js'
import { desktopApi } from './api.js'

const phaseLabels: Record<ConnectionPhase, string> = {
  disconnected: '未连接',
  validating: '校验配置',
  listener_starting: '准备本地监听',
  ssh_connecting: '连接 SSH',
  host_key_confirmation: '核对主机密钥',
  web_checking: '检查 DSH Web',
  ready: '已连接',
  degraded: 'Web 异常',
  reconnecting: '正在重连',
  error: '连接失败',
  disconnecting: '正在断开',
}

const blankForm = (): SaveProfileInput => ({
  displayName: '',
  color: '#928BFF',
  favorite: false,
  group: '',
  note: '',
  ssh: { target: '', user: '', port: 22, authMethod: 'agent' },
  remote: { host: '127.0.0.1', port: 3080 },
  reconnect: { enabled: true, maxAttempts: 5 },
})

function ProfileForm({ initial, onCancel, onSaved }: {
  initial?: ConnectionProfileV1
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [form, setForm] = useState<SaveProfileInput>(() => initial === undefined ? blankForm() : {
    connectionId: initial.connectionId,
    displayName: initial.displayName,
    color: initial.color,
    group: initial.group,
    favorite: initial.favorite,
    note: initial.note,
    ssh: { ...initial.ssh },
    remote: { ...initial.remote },
    local: { ...initial.local },
    reconnect: { ...initial.reconnect },
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const updateSsh = (patch: Partial<SaveProfileInput['ssh']>): void => setForm((current) => ({ ...current, ssh: { ...current.ssh, ...patch } }))
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setSaving(true)
    setError(undefined)
    try {
      await desktopApi().saveProfile(form)
      await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'profile_save_failed')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <form className="profile-form" onSubmit={(event) => void submit(event)} aria-label={initial === undefined ? '添加 DSH' : '编辑实例'}>
        <div className="form-heading">
          <div><span className="eyebrow">CONNECTION PROFILE</span><h2>{initial === undefined ? '添加 DSH' : '编辑实例'}</h2></div>
          <button type="button" className="icon-button" onClick={onCancel} aria-label="关闭">×</button>
        </div>
        <p className="muted">连接已经运行的远端 DSH Web。不会启动 Connect Server、Connector 或远端进程。</p>
        <label>实例名称<input required value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="例如：开发 · 训练平台" /></label>
        <div className="form-grid">
          <label>SSH Host / Alias<input required value={form.ssh.target} onChange={(event) => updateSsh({ target: event.target.value })} placeholder="dev.example.com 或 dev-alias" /></label>
          <label>SSH 用户<input value={form.ssh.user ?? ''} onChange={(event) => updateSsh({ user: event.target.value || undefined })} placeholder="使用 SSH Config 默认值" /></label>
          <label>SSH 端口<input type="number" min={1} max={65535} value={form.ssh.port ?? 22} onChange={(event) => updateSsh({ port: Number(event.target.value) })} /></label>
          <label>远端 DSH 端口<input type="number" min={1} max={65535} value={form.remote?.port ?? 3080} onChange={(event) => setForm({ ...form, remote: { host: '127.0.0.1', port: Number(event.target.value) } })} /></label>
          <label>认证方式<select value={form.ssh.authMethod ?? 'agent'} onChange={(event) => updateSsh({ authMethod: event.target.value as 'agent' | 'private_key' | 'password' })}><option value="agent">SSH Agent / 默认身份</option><option value="private_key">私钥</option><option value="password">密码（默认不保存）</option></select></label>
          <label>分组<input value={form.group ?? ''} onChange={(event) => setForm({ ...form, group: event.target.value })} placeholder="开发 / 测试 / 生产" /></label>
        </div>
        {form.ssh.authMethod === 'private_key' && <label>私钥路径<input required value={form.ssh.privateKeyPath ?? ''} onChange={(event) => updateSsh({ privateKeyPath: event.target.value })} placeholder="/Users/you/.ssh/id_ed25519" /></label>}
        <label>备注<textarea value={form.note ?? ''} onChange={(event) => setForm({ ...form, note: event.target.value })} placeholder="用途、环境或责任人（不会发送到远端）" rows={3} /></label>
        <div className="form-note"><span>固定回环 Origin</span><code>{form.local === undefined ? '保存时自动分配端口' : `http://127.0.0.1:${form.local.port}`}</code></div>
        {error !== undefined && <div className="error-banner" role="alert">{error}</div>}
        <div className="form-actions"><button type="button" className="button secondary" onClick={onCancel}>取消</button><button className="button primary" disabled={saving}>{saving ? '保存中…' : '保存实例'}</button></div>
      </form>
    </div>
  )
}

export function InteractionDialog({ prompt, onClose, onError }: {
  prompt: ShellInteractionPrompt
  onClose: () => void
  onError: (message: string) => void
}) {
  const [secret, setSecret] = useState('')
  const submit = async (request: () => Promise<void>): Promise<void> => {
    try {
      await request()
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : 'interaction_response_failed')
    } finally {
      onClose()
    }
  }
  const respond = async (decision: 'trust' | 'cancel'): Promise<void> => {
    await submit(() => desktopApi().respondHostKey(prompt.connectionId, prompt.promptId, decision))
  }
  const respondSecret = async (cancel: boolean): Promise<void> => {
    const value = secret
    setSecret('')
    await submit(() => desktopApi().respondAuthPrompt(prompt.promptId, cancel ? { kind: 'cancel' } : { kind: 'secret', value }))
  }
  return (
    <div className="modal-backdrop"><div className="prompt-card" role="dialog" aria-modal="true" aria-label={prompt.title}>
      <span className="eyebrow">需要你的确认</span><h2>{prompt.title}</h2><p>{prompt.detail}</p>
      {prompt.fingerprint !== undefined && <code className="fingerprint">{prompt.fingerprint}</code>}
      {prompt.kind === 'auth_secret' && <label>密码 / 私钥口令<input autoFocus type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" /></label>}
      <div className="form-actions"><button className="button secondary" onClick={() => void (prompt.kind === 'host_key' ? respond('cancel') : respondSecret(true))}>取消</button><button className="button primary" onClick={() => void (prompt.kind === 'host_key' ? respond('trust') : respondSecret(false))}>{prompt.kind === 'host_key' ? '信任并重新连接' : '继续'}</button></div>
    </div></div>
  )
}

export function App() {
  const [connections, setConnections] = useState<ShellConnectionSnapshot[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editing, setEditing] = useState<ConnectionProfileV1 | 'new' | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [prompt, setPrompt] = useState<ShellInteractionPrompt>()
  const workspaceRef = useRef<HTMLElement>(null)
  const selected = connections.find((item) => item.profile.connectionId === selectedId)

  const refresh = useCallback(async () => {
    const items = await desktopApi().listConnections()
    setConnections(items)
    setSelectedId((current) => current ?? items[0]?.profile.connectionId ?? null)
  }, [])

  useEffect(() => {
    let mounted = true
    desktopApi().listConnections().then((items) => {
      if (!mounted) return
      setConnections(items)
      setSelectedId(items[0]?.profile.connectionId ?? null)
    }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'connection_list_failed')).finally(() => {
      if (mounted) setLoading(false)
    })
    const unsubscribe = desktopApi().onConnectionChanged((snapshot) => {
      setPrompt((current) => current !== undefined &&
        current.connectionId === snapshot.profile.connectionId &&
        current.phase !== snapshot.runtime.phase ? undefined : current)
      setConnections((current) => {
        const index = current.findIndex((item) => item.profile.connectionId === snapshot.profile.connectionId)
        if (index < 0) return [...current, snapshot]
        const next = [...current]
        next[index] = snapshot
        return next
      })
    })
    const unsubscribePrompt = desktopApi().onInteractionRequired(setPrompt)
    return () => { mounted = false; unsubscribe(); unsubscribePrompt() }
  }, [])

  useEffect(() => {
    const element = workspaceRef.current
    if (element === null) return
    const publish = (): void => {
      const rect = element.getBoundingClientRect()
      void desktopApi().setActiveView(selectedId, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }).catch(() => undefined)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(element)
    return () => observer.disconnect()
  }, [selectedId])

  const action = async (callback: () => Promise<void>): Promise<void> => {
    setError(undefined)
    try { await callback() } catch (cause) { setError(cause instanceof Error ? cause.message : 'connection_action_failed') }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><div className="brand-mark">D</div><div><strong>DSH</strong><span>桌面连接中心</span></div></div>
        <button className="button add-button" onClick={() => setEditing('new')}><span>＋</span> 添加 DSH</button>
        <div className="section-label">全部实例 <span>{connections.length}</span></div>
        <nav className="instance-list" aria-label="DSH 实例">
          {connections.map(({ profile, runtime }) => (
            <button key={profile.connectionId} className={`instance-item ${selectedId === profile.connectionId ? 'selected' : ''}`} onClick={() => setSelectedId(profile.connectionId)}>
              <span className="instance-dot" style={{ backgroundColor: profile.color }} />
              <span className="instance-copy"><strong>{profile.displayName}</strong><small>{profile.ssh.target} · :{profile.remote.port}</small></span>
              <span className={`status-dot ${runtime.phase}`} title={phaseLabels[runtime.phase]} />
            </button>
          ))}
        </nav>
        <div className="sidebar-footer"><span className="security-icon">⌁</span><div>独立 SSH 直连<small>无中心服务 · 无 Connect 授权继承</small></div></div>
      </aside>
      <main className="main-area">
        <header className="topbar"><div><span className="eyebrow">WORKSPACE</span><h1>{selected?.profile.displayName ?? '连接你的 DSH'}</h1></div>{selected !== undefined && <span className={`phase-badge ${selected.runtime.phase}`}><span />{phaseLabels[selected.runtime.phase]}</span>}</header>
        {error !== undefined && <div className="error-banner global" role="alert">{error}<button onClick={() => setError(undefined)}>×</button></div>}
        <section className="workspace" ref={workspaceRef}>
          {loading ? <div className="empty-state"><span className="loading-ring" /><p>正在读取本地实例…</p></div> : selected === undefined ? (
            <div className="empty-state"><div className="empty-illustration"><span>⌘</span></div><span className="eyebrow">MULTI-INSTANCE WORKSPACE</span><h2>一个窗口，分清并连接所有 DSH。</h2><p>保存 SSH 连接，建立固定回环隧道，并在独立 Web 分区中打开远端 DSH。</p><button className="button primary" onClick={() => setEditing('new')}>添加你的第一套 DSH</button><div className="prerequisites"><span>需要远端已运行 DSH Web</span><span>默认端口 3080</span><span>不会自动执行远端命令</span></div></div>
          ) : (
            <div className="connection-stage">
              <div className="identity-card"><span className="large-instance-dot" style={{ backgroundColor: selected.profile.color }} /><div><span className="eyebrow">当前实例</span><h2>{selected.profile.displayName}</h2><p>{selected.profile.ssh.user === undefined ? '' : `${selected.profile.ssh.user}@`}{selected.profile.ssh.target} <span>→</span> 127.0.0.1:{selected.profile.remote.port}</p></div><span className="origin-chip">127.0.0.1:{selected.profile.local.port}</span></div>
              {selected.runtime.lastError !== undefined && <div className="error-banner"><strong>{selected.runtime.lastError.code}</strong><span>{selected.runtime.lastError.message}</span></div>}
              <div className="stage-actions">
                {['ready', 'degraded'].includes(selected.runtime.phase) ? <button className="button secondary" onClick={() => void action(() => desktopApi().disconnect(selected.profile.connectionId))}>断开连接</button> : <button className="button primary" onClick={() => void action(() => desktopApi().connect(selected.profile.connectionId))}>{selected.runtime.phase === 'disconnected' || selected.runtime.phase === 'error' ? '连接 DSH' : '正在连接…'}</button>}
                <button className="button secondary" onClick={() => setEditing(selected.profile)}>实例设置</button>
                <button className="button danger" onClick={() => { if (window.confirm('删除实例将断开连接并清除该实例的本地 Web 数据，不会影响远端 DSH。确定继续吗？')) void action(() => desktopApi().deleteProfile(selected.profile.connectionId).then(async () => { setSelectedId(null); await refresh() })) }}>删除</button>
              </div>
              <div className="stage-explainer"><div><span>01</span><strong>严格 SSH 主机验证</strong><p>首次指纹需确认，密钥变化失败关闭。</p></div><div><span>02</span><strong>固定本地 Origin</strong><p>重连不换端口，避免 Cookie 与站点数据错位。</p></div><div><span>03</span><strong>独立 Web 会话分区</strong><p>实例之间不共享登录状态或本地存储。</p></div></div>
            </div>
          )}
        </section>
        <footer className="statusbar"><span><i className="status-dot ready" /> 本地连接层</span><span>远端任务不会因本地断开而停止</span><span className="build-label">P0</span></footer>
      </main>
      {editing !== null && <ProfileForm initial={editing === 'new' ? undefined : editing} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await refresh() }} />}
      {prompt !== undefined && <InteractionDialog prompt={prompt} onClose={() => setPrompt(undefined)} onError={setError} />}
    </div>
  )
}
