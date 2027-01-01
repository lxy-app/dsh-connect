import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConnectionPhase } from '../shared/connection.js'
import type { ConnectionProfileV1, SaveProfileInput } from '../shared/profile.js'
import type {
  ShellConnectionSnapshot,
  ShellInteractionPrompt,
  ShellPresentationMode,
  WorkspaceCommand,
} from '../shared/shell-contract.js'
import {
  activateNextTab,
  activatePreviousTab,
  activateTab,
  activateTabAtIndex,
  closeTab,
  createInitialWorkspaceTabs,
  MAX_WORKSPACE_TABS,
  openTab,
  restoreWorkspaceTabs,
  serializeWorkspaceTabs,
  type WorkspaceTabsState,
} from '../shared/workspace-tabs.js'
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

const UI_PREFERENCES_KEY = 'dshc.desktop.workspace-ui.v1'
type SidebarMode = 'expanded' | 'rail'

function readUiPreferences(): { tabsPreference: unknown; sidebarMode: SidebarMode } {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(UI_PREFERENCES_KEY) ?? 'null')
    if (typeof value !== 'object' || value === null) return { tabsPreference: null, sidebarMode: 'expanded' }
    const sidebarMode = Reflect.get(value, 'sidebarMode') === 'rail' ? 'rail' : 'expanded'
    return { tabsPreference: value, sidebarMode }
  } catch {
    return { tabsPreference: null, sidebarMode: 'expanded' }
  }
}

function hostSummary(profile: ConnectionProfileV1): string {
  const user = profile.ssh.user === undefined ? '' : `${profile.ssh.user}@`
  return `${user}${profile.ssh.target} · :${profile.remote.port}`
}

function avatarLetter(profile: ConnectionProfileV1): string {
  return Array.from(profile.displayName.trim())[0]?.toUpperCase() ?? 'D'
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
  onSaved: (profile: ConnectionProfileV1) => Promise<void>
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
      const profile = await desktopApi().saveProfile(form)
      await onSaved(profile)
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

export function InteractionDialog({ prompt, instanceName, onClose, onError }: {
  prompt: ShellInteractionPrompt
  instanceName?: string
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
      <span className="eyebrow">需要你的确认</span><h2>{prompt.title}</h2>
      {instanceName !== undefined && <p className="prompt-instance">当前实例：{instanceName}</p>}
      <p>{prompt.detail}</p>
      {prompt.fingerprint !== undefined && <code className="fingerprint">{prompt.fingerprint}</code>}
      {prompt.kind === 'auth_secret' && <label>密码 / 私钥口令<input autoFocus type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" /></label>}
      <div className="form-actions"><button className="button secondary" onClick={() => void (prompt.kind === 'host_key' ? respond('cancel') : respondSecret(true))}>取消</button><button className="button primary" onClick={() => void (prompt.kind === 'host_key' ? respond('trust') : respondSecret(false))}>{prompt.kind === 'host_key' ? '信任并重新连接' : '继续'}</button></div>
    </div></div>
  )
}

export function App() {
  const [initialPreferences] = useState(readUiPreferences)
  const [connections, setConnections] = useState<ShellConnectionSnapshot[]>([])
  const [tabs, setTabs] = useState<WorkspaceTabsState>(createInitialWorkspaceTabs)
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(initialPreferences.sidebarMode)
  const [presentationMode, setPresentationMode] = useState<ShellPresentationMode>('normal')
  const [immersiveControls, setImmersiveControls] = useState<'expanded' | 'collapsed'>('collapsed')
  const [editing, setEditing] = useState<ConnectionProfileV1 | 'new' | null>(null)
  const [tabPickerOpen, setTabPickerOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [hydrated, setHydrated] = useState(false)
  const [error, setError] = useState<string>()
  const [promptQueue, setPromptQueue] = useState<ShellInteractionPrompt[]>([])
  const workspaceRef = useRef<HTMLElement>(null)
  const immersiveHover = useRef(false)
  const commandRef = useRef<(command: WorkspaceCommand) => void>(() => undefined)
  const activeId = tabs.activeTabId
  const selected = connections.find((item) => item.profile.connectionId === activeId)
  const openConnections = tabs.openTabs.flatMap((connectionId) => {
    const snapshot = connections.find((item) => item.profile.connectionId === connectionId)
    return snapshot === undefined ? [] : [snapshot]
  })
  const activePrompt = promptQueue.find((prompt) => prompt.connectionId === activeId)
  const backgroundPrompt = promptQueue.find((prompt) => prompt.connectionId !== activeId)
  const backgroundPromptProfile = backgroundPrompt === undefined ? undefined : connections.find((item) => item.profile.connectionId === backgroundPrompt.connectionId)?.profile
  const localOverlayOpen = tabPickerOpen || editing !== null || activePrompt !== undefined
  const immersive = presentationMode === 'immersive' && selected !== undefined
  const canImmerse = selected !== undefined && ['ready', 'degraded'].includes(selected.runtime.phase)

  const refresh = useCallback(async () => {
    const items = await desktopApi().listConnections()
    setConnections(items)
    const knownIds = items.map((item) => item.profile.connectionId)
    setTabs((current) => restoreWorkspaceTabs(serializeWorkspaceTabs(current), knownIds))
  }, [])

  useEffect(() => {
    let mounted = true
    desktopApi().listConnections().then((items) => {
      if (!mounted) return
      setConnections(items)
      const knownIds = items.map((item) => item.profile.connectionId)
      const restored = restoreWorkspaceTabs(initialPreferences.tabsPreference, knownIds)
      const firstId = items[0]?.profile.connectionId
      setTabs(restored.openTabs.length === 0 && firstId !== undefined ? openTab(restored, firstId).state : restored)
    }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'connection_list_failed')).finally(() => {
      if (!mounted) return
      setLoading(false)
      setHydrated(true)
    })
    const unsubscribe = desktopApi().onConnectionChanged((snapshot) => {
      setPromptQueue((current) => current.filter((prompt) => prompt.connectionId !== snapshot.profile.connectionId || prompt.phase === snapshot.runtime.phase))
      setConnections((current) => {
        const index = current.findIndex((item) => item.profile.connectionId === snapshot.profile.connectionId)
        if (index < 0) return [...current, snapshot]
        const next = [...current]
        next[index] = snapshot
        return next
      })
    })
    const unsubscribePrompt = desktopApi().onInteractionRequired((prompt) => {
      setPromptQueue((current) => current.some((item) => item.promptId === prompt.promptId) ? current : [...current, prompt])
    })
    return () => { mounted = false; unsubscribe(); unsubscribePrompt() }
  }, [initialPreferences])

  useEffect(() => {
    if (!hydrated) return
    try {
      window.localStorage.setItem(UI_PREFERENCES_KEY, JSON.stringify({ ...serializeWorkspaceTabs(tabs), sidebarMode }))
    } catch {
      // A preference failure must not interrupt a live connection.
    }
  }, [tabs, sidebarMode, hydrated])

  useEffect(() => {
    document.body.classList.toggle('immersive-body', immersive)
    document.documentElement.classList.toggle('immersive-root', immersive)
    let cancelled = false
    desktopApi().setPresentation({ mode: immersive ? 'immersive' : 'normal', controls: immersive ? immersiveControls : 'collapsed' }).then((actual) => {
      if (cancelled) return
      setPresentationMode(actual.mode)
      setImmersiveControls(actual.mode === 'immersive' ? actual.controls : 'collapsed')
    }).catch((cause: unknown) => {
      if (cancelled) return
      setPresentationMode('normal')
      setImmersiveControls('collapsed')
      setError(cause instanceof Error ? cause.message : 'presentation_update_failed')
    })
    return () => { cancelled = true }
  }, [immersive, immersiveControls])

  useEffect(() => () => {
    document.body.classList.remove('immersive-body')
    document.documentElement.classList.remove('immersive-root')
  }, [])

  useEffect(() => {
    if (!immersive || immersiveControls !== 'expanded') return
    const timer = window.setTimeout(() => {
      if (!immersiveHover.current && backgroundPrompt === undefined) setImmersiveControls('collapsed')
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [immersive, immersiveControls, backgroundPrompt])

  useEffect(() => {
    if (immersive && backgroundPrompt !== undefined) setImmersiveControls('expanded')
  }, [immersive, backgroundPrompt])

  useEffect(() => {
    if (!immersive) return
    if (!canImmerse || activePrompt !== undefined || editing !== null) {
      setPresentationMode('normal')
      setImmersiveControls('collapsed')
    }
  }, [immersive, canImmerse, activePrompt, editing])

  useEffect(() => {
    if (immersive) return
    const element = workspaceRef.current
    if (element === null) return
    const publish = (): void => {
      const rect = element.getBoundingClientRect()
      void desktopApi().setActiveView(localOverlayOpen ? null : activeId, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, { preserveIdentity: localOverlayOpen }).catch(() => undefined)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(element)
    return () => observer.disconnect()
  }, [activeId, immersive, localOverlayOpen])

  useEffect(() => {
    if (!localOverlayOpen && activeId !== null) void desktopApi().focusView(activeId).catch(() => undefined)
  }, [activeId, presentationMode, localOverlayOpen])

  useEffect(() => {
    if (!immersive || immersiveControls !== 'collapsed' || activeId === null) return
    void desktopApi().focusView(activeId).catch(() => undefined)
  }, [immersive, immersiveControls, activeId])

  useEffect(() => desktopApi().onWorkspaceCommand((command) => commandRef.current(command)), [])

  const action = async (callback: () => Promise<void>): Promise<void> => {
    setError(undefined)
    try { await callback() } catch (cause) { setError(cause instanceof Error ? cause.message : 'connection_action_failed') }
  }

  const openInstance = (connectionId: string): void => {
    const result = openTab(tabs, connectionId)
    setTabs(result.state)
    setTabPickerOpen(false)
    setError(undefined)
    if (result.created) void action(() => desktopApi().connect(connectionId))
    else if (result.reason === 'limit_reached') setError(`最多同时打开 ${MAX_WORKSPACE_TABS} 个连接页签，请先关闭一个页签。`)
  }

  const closeConnectionTab = (connectionId: string): void => {
    setPromptQueue((current) => current.filter((prompt) => prompt.connectionId !== connectionId))
    setTabs((current) => closeTab(current, connectionId))
    void action(() => desktopApi().closeInstanceView(connectionId))
  }

  const exitImmersive = (): void => {
    setPresentationMode('normal')
    setImmersiveControls('collapsed')
  }

  const toggleImmersive = (): void => {
    if (presentationMode === 'immersive') {
      exitImmersive()
      return
    }
    if (!canImmerse || localOverlayOpen) return
    setTabPickerOpen(false)
    setImmersiveControls('expanded')
    setPresentationMode('immersive')
  }

  const processBackgroundPrompt = (): void => {
    if (backgroundPrompt === undefined) return
    exitImmersive()
    setTabs((current) => activateTab(current, backgroundPrompt.connectionId))
  }

  const handleWorkspaceCommand = (command: WorkspaceCommand): void => {
    if (command.type === 'toggle-immersive') {
      toggleImmersive()
      return
    }
    if (presentationMode === 'immersive') return
    if (command.type === 'toggle-sidebar') setSidebarMode((current) => current === 'expanded' ? 'rail' : 'expanded')
    else if (command.type === 'open-tab-picker') setTabPickerOpen(true)
    else if (command.type === 'next-tab') setTabs((current) => activateNextTab(current))
    else if (command.type === 'previous-tab') setTabs((current) => activatePreviousTab(current))
    else if (command.type === 'select-tab') setTabs((current) => activateTabAtIndex(current, command.index))
  }
  commandRef.current = handleWorkspaceCommand

  if (immersive) {
    return (
      <div
        className="immersive-chrome"
        onMouseEnter={() => { immersiveHover.current = true; setImmersiveControls('expanded') }}
        onMouseLeave={() => { immersiveHover.current = false; if (backgroundPrompt === undefined) setImmersiveControls('collapsed') }}
      >
        {immersiveControls === 'expanded' ? (
          <div className="immersive-control-bar">
            <span className="instance-dot" style={{ backgroundColor: selected.profile.color }} />
            <span className="immersive-instance">{selected.profile.displayName}</span>
            <span className="immersive-status">{phaseLabels[selected.runtime.phase]}</span>
            {backgroundPromptProfile !== undefined && <button className="immersive-alert" onClick={processBackgroundPrompt}>处理 {backgroundPromptProfile.displayName}</button>}
            <span className="immersive-shortcut">⇧⌘Enter</span>
            <button className="immersive-exit" onClick={exitImmersive}>退出沉浸</button>
          </div>
        ) : <div className="immersive-hotstrip" aria-hidden="true" />}
      </div>
    )
  }

  return (
    <div className={`app-shell ${sidebarMode === 'rail' ? 'sidebar-rail' : ''}`}>
      <aside className={`sidebar ${sidebarMode === 'rail' ? 'rail' : ''}`}>
        <div className="brand"><div className="brand-mark">D</div><div className="brand-copy"><strong>DSH</strong><span>桌面连接中心</span></div></div>
        <button className="button add-button" onClick={() => setEditing('new')} title="添加 DSH"><span>＋</span><span className="add-label">添加 DSH</span></button>
        <div className="section-label">全部实例 <span>{connections.length}</span></div>
        <nav className="instance-list" aria-label="DSH 实例">
          {connections.map(({ profile, runtime }) => {
            const opened = tabs.openTabs.includes(profile.connectionId)
            return (
              <button
                key={profile.connectionId}
                className={`instance-item ${activeId === profile.connectionId ? 'selected' : ''} ${opened ? 'open' : ''}`}
                onClick={() => openInstance(profile.connectionId)}
                title={`${profile.displayName}\n${hostSummary(profile)}\n${phaseLabels[runtime.phase]}`}
              >
                <span className="instance-dot" style={{ backgroundColor: profile.color }} />
                <span className="instance-avatar" style={{ backgroundColor: profile.color }}>{avatarLetter(profile)}<span className={`status-dot ${runtime.phase}`} /></span>
                <span className="instance-copy"><strong>{profile.displayName}</strong><small>{profile.ssh.target} · :{profile.remote.port}</small></span>
                <span className={`status-dot ${runtime.phase}`} title={phaseLabels[runtime.phase]} />
              </button>
            )
          })}
        </nav>
        <div className="sidebar-footer" title="独立 SSH 直连 · 无中心服务 · 无 Connect 授权继承"><span className="security-icon">⌁</span><div className="sidebar-footer-copy">独立 SSH 直连<small>无中心服务 · 无 Connect 授权继承</small></div></div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <div className="topbar-leading">
            <button className="icon-button" onClick={() => setSidebarMode((current) => current === 'expanded' ? 'rail' : 'expanded')} aria-label={sidebarMode === 'expanded' ? '收起实例栏' : '展开实例栏'} title={`${sidebarMode === 'expanded' ? '收起' : '展开'}实例栏 (⇧⌘\\)`}>◧</button>
            <div className="topbar-identity">
              <h1>{selected?.profile.displayName ?? '连接你的 DSH'}</h1>
              <span className="host-line">{selected === undefined ? 'MULTI-INSTANCE WORKSPACE' : hostSummary(selected.profile)}</span>
            </div>
          </div>
          <div className="topbar-actions">
            {backgroundPromptProfile !== undefined && <button className="pending-prompts" onClick={processBackgroundPrompt}>{backgroundPromptProfile.displayName} 需要确认</button>}
            {selected !== undefined && <span className={`phase-badge ${selected.runtime.phase}`}><span />{phaseLabels[selected.runtime.phase]}</span>}
            <button className="icon-button" onClick={toggleImmersive} disabled={!canImmerse} aria-label="进入沉浸模式" title={canImmerse ? '进入沉浸模式 (⇧⌘Enter)' : '连接 DSH 后可进入沉浸模式'}>⛶</button>
          </div>
        </header>
        {error !== undefined && <div className="error-banner global" role="alert">{error}<button onClick={() => setError(undefined)}>×</button></div>}
        <div className="connection-tabs">
          <div className="tab-list" role="tablist" aria-label="DSH 连接页签">
            {openConnections.map(({ profile, runtime }) => (
              <div
                key={profile.connectionId}
                className={`connection-tab ${activeId === profile.connectionId ? 'active' : ''}`}
                role="tab"
                tabIndex={0}
                aria-selected={activeId === profile.connectionId}
                title={`${profile.displayName}\n${hostSummary(profile)}\n${phaseLabels[runtime.phase]}`}
                onClick={() => setTabs((current) => activateTab(current, profile.connectionId))}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  setTabs((current) => activateTab(current, profile.connectionId))
                }}
              >
                <span className="tab-color" style={{ backgroundColor: profile.color }} />
                <span className="tab-name">{profile.displayName}</span>
                <span className="tab-phase">{phaseLabels[runtime.phase]}</span>
                <button
                  className="tab-close"
                  aria-label={`关闭 ${profile.displayName} 页签并断开`}
                  title="关闭页签并断开（不会停止远端 DSH 或 Agent）"
                  onClick={(event) => { event.stopPropagation(); void closeConnectionTab(profile.connectionId) }}
                >×</button>
              </div>
            ))}
          </div>
          <button className="icon-button tab-open-button" onClick={() => setTabPickerOpen(true)} aria-label="打开实例" title={tabs.openTabs.length >= MAX_WORKSPACE_TABS ? `最多打开 ${MAX_WORKSPACE_TABS} 个页签` : '打开实例'}>＋</button>
        </div>
        <section className="workspace" ref={workspaceRef}>
          {loading ? <div className="empty-state"><span className="loading-ring" /><p>正在读取本地实例…</p></div> : selected === undefined ? (
            <div className="empty-state">
              <div className="empty-illustration"><span>⌘</span></div><span className="eyebrow">MULTI-INSTANCE WORKSPACE</span>
              <h2>{connections.length === 0 ? '一个窗口，分清并连接所有 DSH。' : '打开一个 DSH 连接页签。'}</h2>
              <p>{connections.length === 0 ? '保存 SSH 连接，建立固定回环隧道，并在独立 Web 分区中打开远端 DSH。' : '从已保存实例中打开连接；切换页签不会断开其他实例。'}</p>
              <div className="empty-actions">
                {connections.length > 0 && <button className="button primary" onClick={() => setTabPickerOpen(true)}>打开实例</button>}
                <button className={`button ${connections.length === 0 ? 'primary' : 'secondary'}`} onClick={() => setEditing('new')}>{connections.length === 0 ? '添加你的第一套 DSH' : '添加 DSH'}</button>
              </div>
              <div className="prerequisites"><span>需要远端已运行 DSH Web</span><span>默认端口 3080</span><span>不会自动执行远端命令</span></div>
            </div>
          ) : (
            <div className="connection-stage">
              <div className="identity-card"><span className="large-instance-dot" style={{ backgroundColor: selected.profile.color }} /><div><span className="eyebrow">当前实例</span><h2>{selected.profile.displayName}</h2><p>{selected.profile.ssh.user === undefined ? '' : `${selected.profile.ssh.user}@`}{selected.profile.ssh.target} <span>→</span> 127.0.0.1:{selected.profile.remote.port}</p></div><span className="origin-chip">127.0.0.1:{selected.profile.local.port}</span></div>
              {selected.runtime.lastError !== undefined && <div className="error-banner"><strong>{selected.runtime.lastError.code}</strong><span>{selected.runtime.lastError.message}</span></div>}
              <div className="stage-actions">
                {['ready', 'degraded'].includes(selected.runtime.phase) ? <button className="button secondary" onClick={() => void action(() => desktopApi().disconnect(selected.profile.connectionId))}>断开连接（保留页签）</button> : <button className="button primary" onClick={() => void action(() => desktopApi().connect(selected.profile.connectionId))}>{selected.runtime.phase === 'disconnected' || selected.runtime.phase === 'error' ? '连接 DSH' : '正在连接…'}</button>}
                <button className="button secondary" onClick={() => setEditing(selected.profile)}>实例设置</button>
                <button className="button danger" onClick={() => { if (window.confirm('删除实例将断开连接并清除该实例的本地 Web 数据，不会影响远端 DSH。确定继续吗？')) void action(async () => { await desktopApi().deleteProfile(selected.profile.connectionId); setTabs((current) => closeTab(current, selected.profile.connectionId)); await refresh() }) }}>删除</button>
              </div>
              <div className="stage-explainer"><div><span>01</span><strong>严格 SSH 主机验证</strong><p>首次指纹需确认，密钥变化失败关闭。</p></div><div><span>02</span><strong>固定本地 Origin</strong><p>重连不换端口，避免 Cookie 与站点数据错位。</p></div><div><span>03</span><strong>独立 Web 会话分区</strong><p>实例之间不共享登录状态或本地存储。</p></div></div>
            </div>
          )}
        </section>
        <footer className="statusbar"><span><i className="status-dot ready" /> 本地连接层</span><span>远端任务不会因本地断开而停止</span><span className="build-label">v1.1</span></footer>
      </main>
      {tabPickerOpen && (
        <div className="modal-backdrop"><div className="tab-picker-card" role="dialog" aria-modal="true" aria-label="打开实例">
          <div className="form-heading"><div><span className="eyebrow">OPEN CONNECTION</span><h2>打开实例</h2></div><button className="icon-button" onClick={() => setTabPickerOpen(false)} aria-label="关闭">×</button></div>
          <p className="muted">已打开的实例只会激活原页签，不会重复连接。最多 {MAX_WORKSPACE_TABS} 个页签。</p>
          <div className="tab-picker-list">
            {connections.length === 0 && <div className="tab-picker-empty">还没有保存的实例，请先添加 DSH。</div>}
            {connections.map(({ profile, runtime }) => {
              const opened = tabs.openTabs.includes(profile.connectionId)
              const disabled = !opened && tabs.openTabs.length >= MAX_WORKSPACE_TABS
              return <button key={profile.connectionId} className="tab-picker-item" disabled={disabled} onClick={() => openInstance(profile.connectionId)}><span className="instance-dot" style={{ backgroundColor: profile.color }} /><span className="instance-copy"><strong>{profile.displayName}</strong><small>{hostSummary(profile)}</small></span><span>{opened ? '已打开' : phaseLabels[runtime.phase]}</span></button>
            })}
          </div>
        </div></div>
      )}
      {editing !== null && <ProfileForm initial={editing === 'new' ? undefined : editing} onCancel={() => setEditing(null)} onSaved={async (profile) => { setEditing(null); await refresh(); const result = openTab(tabs, profile.connectionId); setTabs(result.state); if (result.reason !== undefined) setError(`实例已保存，但页签已达到 ${MAX_WORKSPACE_TABS} 个上限。`) }} />}
      {activePrompt !== undefined && <InteractionDialog prompt={activePrompt} instanceName={connections.find((item) => item.profile.connectionId === activePrompt.connectionId)?.profile.displayName} onClose={() => setPromptQueue((current) => current.filter((item) => item.promptId !== activePrompt.promptId))} onError={setError} />}
    </div>
  )
}
