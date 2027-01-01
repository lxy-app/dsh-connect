import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isConnectionOpen, type ConnectionPhase, type RuntimeConnection, type ViewState } from '../shared/connection.js'
import type { ConnectionProfileV1, SaveProfileInput } from '../shared/profile.js'
import type { BatchConnectionResult, ShellCommand, ShellConnectionSnapshot, ShellInteractionPrompt } from '../shared/shell-contract.js'
import { desktopApi } from './api.js'
import { SshConfigDialog } from './SshConfigDialog.js'
import { ProfileTransferDialog } from './ProfileTransferDialog.js'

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

const viewStateLabels: Record<ViewState, string> = {
  none: '无打开页面',
  creating: '页面加载中',
  active: '页面运行中',
  hibernated: '页面已休眠',
}

export function keyboardEventToShellCommand(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
): ShellCommand | null {
  const modifier = event.metaKey || event.ctrlKey
  if (!modifier || event.altKey) return null
  if (!event.shiftKey && event.key.toLowerCase() === 'k') return { type: 'open-switcher' }
  if (event.shiftKey) {
    if (event.code === 'BracketLeft' || event.key === '[' || event.key === '{') return { type: 'previous-tab' }
    if (event.code === 'BracketRight' || event.key === ']' || event.key === '}') return { type: 'next-tab' }
    return null
  }
  if (/^[1-9]$/u.test(event.key)) return { type: 'select-tab', index: Number(event.key) }
  const codeMatch = /^Digit([1-9])$/u.exec(event.code)
  if (codeMatch !== null && codeMatch[1] !== undefined) return { type: 'select-tab', index: Number(codeMatch[1]) }
  return null
}

export function profileMatchesQuery(profile: ConnectionProfileV1, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = [
    profile.displayName,
    profile.group ?? '',
    profile.ssh.target,
    String(profile.remote.port),
  ].join('\n').toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

function normalizedGroup(group: string | undefined): string | undefined {
  const trimmed = group?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

interface GroupSection {
  key: string
  label: string
  group: string | undefined
  items: ShellConnectionSnapshot[]
}

const UNGROUPED_KEY = '__ungrouped__'

function buildGroupSections(items: ShellConnectionSnapshot[]): GroupSection[] {
  const named = new Map<string, GroupSection>()
  const ungrouped: ShellConnectionSnapshot[] = []
  for (const item of items) {
    const group = normalizedGroup(item.profile.group)
    if (group === undefined) {
      ungrouped.push(item)
      continue
    }
    const existing = named.get(group)
    if (existing !== undefined) existing.items.push(item)
    else named.set(group, { key: `group:${group}`, label: group, group, items: [item] })
  }
  const sections = [...named.values()]
  if (ungrouped.length > 0 || sections.length > 0) {
    sections.push({ key: UNGROUPED_KEY, label: '未分组', group: undefined, items: ungrouped })
  }
  return sections
}

/**
 * Minimal metadata patch input: carries identity + profileRevision optimistic lock and only the
 * caller's patch fields. `ssh` keeps only target + optional configPath because Main's profile.save
 * handler reads `value.ssh.configPath` and `SaveProfileInput` types `ssh.target`; profileRevision
 * rejects stale transport/config refs instead of rolling back concurrent edits.
 */
export function toSaveProfileInput(
  profile: Pick<ConnectionProfileV1, 'connectionId' | 'profileRevision' | 'ssh'>,
  patch: Partial<SaveProfileInput>,
): SaveProfileInput {
  const sshRef: { target: string; configPath?: string } = { target: profile.ssh.target }
  if (profile.ssh.configPath !== undefined) sshRef.configPath = profile.ssh.configPath
  return { connectionId: profile.connectionId, profileRevision: profile.profileRevision, ssh: sshRef, ...patch } as SaveProfileInput
}

function sameSshDraft(a: NonNullable<SaveProfileInput['ssh']>, b: ConnectionProfileV1['ssh']): boolean {
  return a.target === b.target &&
    a.port === b.port &&
    a.user === b.user &&
    a.authMethod === b.authMethod &&
    a.privateKeyPath === b.privateKeyPath &&
    a.configPath === b.configPath &&
    a.credentialId === b.credentialId
}

/** Profile whose endpoint the live tunnel actually uses when saved profile is pending reconnect. */
export function liveEndpointProfile(snapshot: Pick<ShellConnectionSnapshot, 'profile' | 'runtimeProfile' | 'needsReconnectForProfile'>): ConnectionProfileV1 {
  return snapshot.needsReconnectForProfile && snapshot.runtimeProfile !== undefined ? snapshot.runtimeProfile : snapshot.profile
}

/** True while the import dialog is busy previewing or applying; Escape must not dismiss it then. */
export function isImportDialogBusyLayer(layer: HTMLElement | null): boolean {
  if (layer === null) return false
  if (layer.textContent?.includes('正在等待你选择配置包') === true) return true
  return Array.from(layer.querySelectorAll('button.primary')).some(
    (button) => button instanceof HTMLButtonElement && button.disabled,
  )
}

/** Builds create payload or dirty-only edit patch carrying profileRevision (never stale favorite). */
export function buildProfileFormPatch(initial: ConnectionProfileV1 | undefined, form: SaveProfileInput): SaveProfileInput {
  const group = (form.group ?? '').trim()
  const note = form.note !== undefined && form.note.trim() !== '' ? form.note : ''
  const normalizedSsh = { ...(form.ssh ?? { target: '' }) }
  // Own-property undefined instructs updateConnectionProfile to delete stale privateKeyPath;
  // createConnectionProfile also omits undefined values.
  if (normalizedSsh.authMethod !== 'private_key') normalizedSsh.privateKeyPath = undefined
  if (initial === undefined) {
    const input: SaveProfileInput = {
      displayName: form.displayName,
      ssh: { ...normalizedSsh },
      group,
      note,
    }
    if (form.color !== undefined) input.color = form.color
    if (form.favorite !== undefined) input.favorite = form.favorite
    if (form.remote !== undefined) input.remote = { ...form.remote }
    if (form.local !== undefined) input.local = { ...form.local }
    if (form.reconnect !== undefined) input.reconnect = { ...form.reconnect }
    return input
  }

  const sshDirty = !sameSshDraft(normalizedSsh, initial.ssh)
  const patch = toSaveProfileInput(initial, {})
  patch.profileRevision = form.profileRevision ?? initial.profileRevision
  if (sshDirty) patch.ssh = normalizedSsh
  if (form.displayName !== initial.displayName) patch.displayName = form.displayName
  if (form.color !== undefined && form.color !== initial.color) patch.color = form.color
  if (group !== (initial.group ?? '')) patch.group = group
  if ((form.note ?? '') !== (initial.note ?? '')) patch.note = note
  if ((form.remote?.port ?? initial.remote.port) !== initial.remote.port || (form.remote?.host ?? initial.remote.host) !== initial.remote.host) {
    patch.remote = { host: '127.0.0.1', port: form.remote?.port ?? initial.remote.port }
  }
  if ((form.local?.port ?? initial.local.port) !== initial.local.port) {
    patch.local = { host: '127.0.0.1', port: form.local?.port ?? initial.local.port }
  }
  if (
    (form.reconnect?.enabled ?? initial.reconnect.enabled) !== initial.reconnect.enabled ||
    (form.reconnect?.maxAttempts ?? initial.reconnect.maxAttempts) !== initial.reconnect.maxAttempts
  ) {
    patch.reconnect = {
      enabled: form.reconnect?.enabled ?? initial.reconnect.enabled,
      maxAttempts: form.reconnect?.maxAttempts ?? initial.reconnect.maxAttempts,
    }
  }
  return patch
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

export function isPromptNotFoundError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return message.includes('prompt_not_found')
}

/** Merges a live push without duplicating promptIds, superseding older generations or appending stale ones. */
export function enqueuePrompt(current: ShellInteractionPrompt[], next: ShellInteractionPrompt): ShellInteractionPrompt[] {
  if (current.some((item) => item.connectionId === next.connectionId && item.generation > next.generation)) return current
  const remaining = current.filter(
    (item) => item.connectionId !== next.connectionId || item.generation >= next.generation,
  )
  const existingIndex = remaining.findIndex((item) => item.promptId === next.promptId)
  if (existingIndex >= 0) {
    const nextQueue = [...remaining]
    nextQueue[existingIndex] = next
    return nextQueue
  }
  return [...remaining, next]
}

/** Merges pending prompts fetched on mount with live pushes without reordering already-shown head prompts. */
export function mergeFetchedPrompts(
  current: ShellInteractionPrompt[],
  fetched: readonly ShellInteractionPrompt[],
): ShellInteractionPrompt[] {
  return fetched.reduce<ShellInteractionPrompt[]>((acc, item) => enqueuePrompt(acc, item), current)
}

/** Drops prompts invalidated by a newer generation or changed phase on the owning connection only. */
export function filterPromptsForRuntime(
  prompts: ShellInteractionPrompt[],
  connectionId: string,
  runtime: Pick<RuntimeConnection, 'generation' | 'phase'>,
): ShellInteractionPrompt[] {
  const next = prompts.filter(
    (item) => item.connectionId !== connectionId || (item.generation === runtime.generation && item.phase === runtime.phase),
  )
  return next.length === prompts.length ? prompts : next
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
}

function handleFocusTrap(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return
  const container = event.currentTarget
  const items = focusableElements(container)
  const first = items[0]
  const last = items[items.length - 1]
  if (first === undefined || last === undefined) {
    event.preventDefault()
    return
  }
  const active = document.activeElement
  const outside = !(active instanceof Node) || !container.contains(active)
  if (event.shiftKey && (outside || active === first)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (outside || active === last)) {
    event.preventDefault()
    first.focus()
  }
}

function useModalFocus<T extends HTMLElement>(initialFocusRef?: React.RefObject<HTMLElement | null>): {
  containerRef: React.RefObject<T | null>
  onKeyDown: (event: React.KeyboardEvent<T>) => void
} {
  const containerRef = useRef<T>(null)
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = containerRef.current
    const target = initialFocusRef?.current ?? (container !== null ? focusableElements(container)[0] ?? null : null)
    target?.focus()
    return () => {
      if (previous !== null && document.contains(previous)) previous.focus()
    }
  }, [initialFocusRef])
  return { containerRef, onKeyDown: handleFocusTrap }
}

function ProfileForm({ initial, onCancel, onSaved }: {
  initial?: ConnectionProfileV1
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [form, setForm] = useState<SaveProfileInput>(() => initial === undefined ? blankForm() : {
    connectionId: initial.connectionId,
    profileRevision: initial.profileRevision,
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
  const nameInputRef = useRef<HTMLInputElement>(null)
  const { containerRef, onKeyDown } = useModalFocus<HTMLFormElement>(nameInputRef)
  const updateSsh = (patch: Partial<SaveProfileInput['ssh']>): void => setForm((current) => ({ ...current, ssh: { ...current.ssh, ...patch } }))
  const updateAuthMethod = (method: 'agent' | 'private_key' | 'password'): void => {
    setForm((current) => {
      const ssh = { ...current.ssh, authMethod: method }
      if (method !== 'private_key') ssh.privateKeyPath = undefined
      return { ...current, ssh }
    })
  }
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setSaving(true)
    setError(undefined)
    try {
      await desktopApi().saveProfile(buildProfileFormPatch(initial, form))
      await onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'profile_save_failed')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <form ref={containerRef} onKeyDown={onKeyDown} role="dialog" aria-modal="true" className="profile-form" onSubmit={(event) => void submit(event)} aria-label={initial === undefined ? '添加 DSH' : '编辑实例'}>
        <div className="form-heading">
          <div><span className="eyebrow">CONNECTION PROFILE</span><h2>{initial === undefined ? '添加 DSH' : '编辑实例'}</h2></div>
          <button type="button" className="icon-button" onClick={onCancel} aria-label="关闭">×</button>
        </div>
        <p className="muted">连接已经运行的远端 DSH Web。不会启动 Connect Server、Connector 或远端进程。</p>
        <label>实例名称<input ref={nameInputRef} required value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="例如：开发 · 训练平台" /></label>
        <div className="form-grid">
          <label>SSH Host / Alias<input required value={form.ssh.target} onChange={(event) => updateSsh({ target: event.target.value })} placeholder="dev.example.com 或 dev-alias" /></label>
          <label>SSH 用户<input value={form.ssh.user ?? ''} onChange={(event) => updateSsh({ user: event.target.value || undefined })} placeholder="使用 SSH Config 默认值" /></label>
          <label>SSH 端口<input type="number" min={1} max={65535} value={form.ssh.port ?? 22} onChange={(event) => updateSsh({ port: Number(event.target.value) })} /></label>
          <label>远端 DSH 端口<input type="number" min={1} max={65535} value={form.remote?.port ?? 3080} onChange={(event) => setForm({ ...form, remote: { host: '127.0.0.1', port: Number(event.target.value) } })} /></label>
          <label>认证方式<select value={form.ssh.authMethod ?? 'agent'} onChange={(event) => updateAuthMethod(event.target.value as 'agent' | 'private_key' | 'password')}><option value="agent">SSH Agent / 默认身份</option><option value="private_key">私钥</option><option value="password">密码（默认不保存）</option></select></label>
          <label>分组<input maxLength={64} value={form.group ?? ''} onChange={(event) => setForm({ ...form, group: event.target.value })} placeholder="开发 / 测试 / 生产" /></label>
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
  const [submitting, setSubmitting] = useState(false)
  const [localError, setLocalError] = useState<string>()
  const { containerRef, onKeyDown } = useModalFocus<HTMLDivElement>()

  useEffect(() => {
    setSecret('')
    setLocalError(undefined)
  }, [prompt.promptId])

  const submit = async (request: () => Promise<void>): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setLocalError(undefined)
    try {
      await request()
      setSecret('')
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'interaction_response_failed'
      onError(message)
      if (isPromptNotFoundError(cause)) {
        setSecret('')
        onClose()
      } else {
        // Keep the prompt and secret input so transient write/internal failures can be retried.
        setLocalError(message)
      }
    } finally {
      setSubmitting(false)
    }
  }
  const respond = async (decision: 'trust' | 'cancel'): Promise<void> => {
    await submit(() => desktopApi().respondHostKey(prompt.connectionId, prompt.promptId, decision))
  }
  const respondSecret = async (cancel: boolean): Promise<void> => {
    const value = secret
    await submit(() => desktopApi().respondAuthPrompt(prompt.promptId, cancel ? { kind: 'cancel' } : { kind: 'secret', value }))
  }
  return (
    <div className="modal-backdrop"><div ref={containerRef} onKeyDown={onKeyDown} className="prompt-card" role="dialog" aria-modal="true" aria-label={prompt.title}>
      <span className="eyebrow">需要你的确认</span><h2>{prompt.title}</h2><p>{prompt.detail}</p>
      {prompt.fingerprint !== undefined && <code className="fingerprint">{prompt.fingerprint}</code>}
      {prompt.kind === 'auth_secret' && <label>密码 / 私钥口令<input type="password" value={secret} disabled={submitting} onChange={(event) => setSecret(event.target.value)} autoComplete="off" /></label>}
      {localError !== undefined && <div className="error-banner" role="alert">{localError}</div>}
      <div className="form-actions"><button type="button" className="button secondary" disabled={submitting} onClick={() => void (prompt.kind === 'host_key' ? respond('cancel') : respondSecret(true))}>取消</button><button type="button" className="button primary" disabled={submitting} onClick={() => void (prompt.kind === 'host_key' ? respond('trust') : respondSecret(false))}>{prompt.kind === 'host_key' ? '信任并重新连接' : '继续'}</button></div>
    </div></div>
  )
}

interface BatchFailureItem {
  connectionId: string
  label: string
  errorCode: string
}

interface BatchFailureSummary {
  title: string
  total: number
  items: BatchFailureItem[]
}

const switcherOptionId = (connectionId: string): string => `switcher-option-${connectionId}`

function SwitcherDialog({ connections, onClose, onOpenInstance }: {
  connections: ShellConnectionSnapshot[]
  onClose: () => void
  onOpenInstance: (connectionId: string) => void
}) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const { containerRef, onKeyDown: trapKeyDown } = useModalFocus<HTMLDivElement>(inputRef)
  const results = useMemo(
    () => connections.filter((item) => profileMatchesQuery(item.profile, query)).slice(0, 50),
    [connections, query],
  )
  const activeIndex = results.length === 0 ? 0 : Math.min(index, results.length - 1)
  const activeOption = results[activeIndex]
  const activeOptionId = activeOption !== undefined ? switcherOptionId(activeOption.profile.connectionId) : undefined

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (results.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex(activeIndex + 1 < results.length ? activeIndex + 1 : 0)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex(activeIndex > 0 ? activeIndex - 1 : results.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (activeOption !== undefined) onOpenInstance(activeOption.profile.connectionId)
    }
  }

  return (
    <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div ref={containerRef} onKeyDown={trapKeyDown} className="switcher-card" role="dialog" aria-modal="true" aria-label="实例切换器">
        <div className="form-heading">
          <div><span className="eyebrow">QUICK SWITCHER</span><h2>切换实例</h2></div>
          <button type="button" className="icon-button" aria-label="关闭切换器" onClick={onClose}>×</button>
        </div>
        <input
          ref={inputRef}
          role="combobox"
          aria-label="切换器搜索"
          aria-expanded={true}
          aria-controls="switcher-listbox"
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0) }}
          onKeyDown={handleInputKeyDown}
          placeholder="搜索名称、分组、SSH 目标或远端端口…"
        />
        <div id="switcher-listbox" className="switcher-list" role="listbox" aria-label="实例候选">
          {results.map((item, itemIndex) => (
            <div
              key={item.profile.connectionId}
              id={switcherOptionId(item.profile.connectionId)}
              role="option"
              aria-selected={itemIndex === activeIndex}
              className={`switcher-item ${itemIndex === activeIndex ? 'active' : ''}`}
              onMouseEnter={() => setIndex(itemIndex)}
              onClick={() => onOpenInstance(item.profile.connectionId)}
            >
              <span className="instance-dot" style={{ backgroundColor: item.profile.color }} />
              <span className="switcher-copy">
                <strong>{item.profile.displayName}</strong>
                <small>{item.profile.ssh.target}:{item.profile.remote.port}{normalizedGroup(item.profile.group) !== undefined ? ` · ${normalizedGroup(item.profile.group)}` : ''}</small>
              </span>
              <span className="switcher-phase">{isConnectionOpen(item.runtime) ? '已打开 · ' : ''}{phaseLabels[item.runtime.phase]}</span>
            </div>
          ))}
          {results.length === 0 && <p className="sidebar-empty">没有匹配的实例</p>}
        </div>
        <div className="switcher-hint">↑↓ 选择 · Enter 打开 · Esc 关闭</div>
      </div>
    </div>
  )
}

export function App() {
  const [connections, setConnections] = useState<ShellConnectionSnapshot[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editing, setEditing] = useState<ConnectionProfileV1 | 'new' | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [prompts, setPrompts] = useState<ShellInteractionPrompt[]>([])
  const [query, setQuery] = useState('')
  const [favoriteOnly, setFavoriteOnly] = useState(false)
  const [batchSelected, setBatchSelected] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState<'disconnect' | 'reconnect' | null>(null)
  const [batchFailures, setBatchFailures] = useState<BatchFailureSummary | null>(null)
  const [batchNotice, setBatchNotice] = useState<string>()
  const [autoHibernationTimeout, setAutoHibernationTimeout] = useState(0)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [sshConfigOpen, setSshConfigOpen] = useState(false)
  const [profileImportOpen, setProfileImportOpen] = useState(false)
  const workspaceRef = useRef<HTMLElement>(null)
  const profileImportLayerRef = useRef<HTMLDivElement>(null)
  const allowAutoSelectOpenRef = useRef(true)

  const activePrompt = prompts[0]
  const overlayOpen = editing !== null || activePrompt !== undefined || switcherOpen || sshConfigOpen || profileImportOpen
  const selected = connections.find((item) => item.profile.connectionId === selectedId)
  const promptIdentityInstance = activePrompt !== undefined
    ? connections.find((item) => item.profile.connectionId === activePrompt.connectionId)
    : undefined
  const headerIdentity = promptIdentityInstance ?? selected
  const openTabs = useMemo(() => connections.filter((item) => isConnectionOpen(item.runtime)), [connections])
  const filteredItems = useMemo(
    () => connections.filter((item) => (!favoriteOnly || item.profile.favorite) && profileMatchesQuery(item.profile, query)),
    [connections, favoriteOnly, query],
  )
  const groupSections = useMemo(() => buildGroupSections(filteredItems), [filteredItems])

  const action = useCallback(async (callback: () => Promise<void>): Promise<void> => {
    setError(undefined)
    try { await callback() } catch (cause) { setError(cause instanceof Error ? cause.message : 'connection_action_failed') }
  }, [])

  const refresh = useCallback(async () => {
    const items = await desktopApi().listConnections()
    setConnections(items)
    setSelectedId((current) => (
      current !== null && items.some((item) => item.profile.connectionId === current)
        ? current
        : allowAutoSelectOpenRef.current
          ? items.find((item) => isConnectionOpen(item.runtime))?.profile.connectionId ?? null
          : null
    ))
  }, [])

  useEffect(() => {
    let mounted = true
    const api = desktopApi()
    // Pull this shell's own window context from Main (race-free and not forgeable via windowId args).
    const loadWindowContext = typeof api.getWindowContext === 'function'
      ? api.getWindowContext().catch(() => null)
      : Promise.resolve(null)
    Promise.all([api.listConnections(), loadWindowContext]).then(([items, windowContext]) => {
      if (!mounted) return
      setConnections(items)
      if (windowContext !== null) {
        allowAutoSelectOpenRef.current = windowContext.autoSelectOpen
        if (windowContext.initialConnectionId !== null && items.some((item) => item.profile.connectionId === windowContext.initialConnectionId)) {
          setSelectedId(windowContext.initialConnectionId)
        } else if (windowContext.autoSelectOpen) {
          setSelectedId(items.find((item) => isConnectionOpen(item.runtime))?.profile.connectionId ?? null)
        } else {
          setSelectedId(null)
        }
      } else {
        allowAutoSelectOpenRef.current = true
        setSelectedId(items.find((item) => isConnectionOpen(item.runtime))?.profile.connectionId ?? null)
      }
    }).catch((cause: unknown) => {
      if (mounted) setError(cause instanceof Error ? cause.message : 'connection_list_failed')
    }).finally(() => {
      if (mounted) setLoading(false)
    })
    const unsubscribe = desktopApi().onConnectionChanged((snapshot) => {
      setPrompts((current) => filterPromptsForRuntime(current, snapshot.profile.connectionId, snapshot.runtime))
      setConnections((current) => {
        const index = current.findIndex((item) => item.profile.connectionId === snapshot.profile.connectionId)
        if (index < 0) return [...current, snapshot]
        const next = [...current]
        next[index] = snapshot
        return next
      })
    })
    const unsubscribePrompt = desktopApi().onInteractionRequired((nextPrompt) => {
      setPrompts((current) => enqueuePrompt(current, nextPrompt))
    })
    // Subscribe before fetching pending prompts so live pushes during the query are never lost;
    // merge dedupes by promptId and generation and keeps any already-displayed head prompt stable.
    const listPending = desktopApi().listInteractionPrompts
    if (typeof listPending === 'function') {
      void desktopApi().listInteractionPrompts().then((pending) => {
        if (!mounted) return
        setPrompts((current) => mergeFetchedPrompts(current, pending))
      }).catch((cause: unknown) => {
        if (mounted) setError(cause instanceof Error ? cause.message : 'interaction_list_failed')
      })
    }
    return () => { mounted = false; unsubscribe(); unsubscribePrompt() }
  }, [])

  useEffect(() => {
    let mounted = true
    void desktopApi().getAutoHibernationTimeout().then((value) => {
      if (mounted) setAutoHibernationTimeout(value)
    }).catch((cause: unknown) => {
      if (mounted) setError(cause instanceof Error ? cause.message : 'settings_load_failed')
    })
    return () => { mounted = false }
  }, [])

  useEffect(() => {
    const element = workspaceRef.current
    if (element === null) return
    const activeViewId = overlayOpen ? null : selectedId
    const publish = (): void => {
      const rect = element.getBoundingClientRect()
      const options = overlayOpen ? { preserveIdentity: true } : undefined
      void desktopApi().setActiveView(activeViewId, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, options).catch(() => undefined)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(element)
    return () => observer.disconnect()
  }, [selectedId, overlayOpen])

  const openInstance = useCallback((connectionId: string): void => {
    const item = connections.find((entry) => entry.profile.connectionId === connectionId)
    if (item === undefined) return
    setSelectedId(connectionId)
    if (!isConnectionOpen(item.runtime)) void action(() => desktopApi().connect(connectionId))
  }, [action, connections])

  const commandHandlerRef = useRef<(command: ShellCommand) => void>(() => undefined)
  const escapeHandlerRef = useRef<() => boolean>(() => false)

  useEffect(() => {
    escapeHandlerRef.current = (): boolean => {
      // Security prompts require an explicit user decision; Escape never dismisses them or modals beneath them.
      if (activePrompt !== undefined) return false
      if (switcherOpen) {
        setSwitcherOpen(false)
        return true
      }
      if (editing !== null) {
        setEditing(null)
        return true
      }
      if (sshConfigOpen) {
        setSshConfigOpen(false)
        return true
      }
      if (profileImportOpen) {
        if (isImportDialogBusyLayer(profileImportLayerRef.current)) return false
        setProfileImportOpen(false)
        return true
      }
      return false
    }
    commandHandlerRef.current = (command: ShellCommand): void => {
      if (command.type === 'clear-active') {
        setSelectedId((current) => (
          command.connectionId === undefined || current === null || current === command.connectionId ? null : current
        ))
        return
      }
      if (command.type === 'activate-instance') {
        setSwitcherOpen(false)
        setSelectedId(command.connectionId)
        return
      }
      if (command.type === 'open-switcher') {
        if (!switcherOpen && (editing !== null || activePrompt !== undefined || sshConfigOpen || profileImportOpen)) return
        setSwitcherOpen((current) => !current)
        return
      }
      if (editing !== null || activePrompt !== undefined || sshConfigOpen || profileImportOpen || openTabs.length === 0) return
      if (command.type === 'select-tab') {
        const target = openTabs[command.index - 1]
        if (target !== undefined) {
          setSwitcherOpen(false)
          setSelectedId(target.profile.connectionId)
        }
        return
      }
      const ids = openTabs.map((item) => item.profile.connectionId)
      const currentIndex = selectedId === null ? -1 : ids.indexOf(selectedId)
      const nextId = command.type === 'next-tab'
        ? ids[currentIndex < 0 ? 0 : (currentIndex + 1) % ids.length]
        : ids[currentIndex < 0 ? ids.length - 1 : (currentIndex - 1 + ids.length) % ids.length]
      if (nextId !== undefined) {
        setSwitcherOpen(false)
        setSelectedId(nextId)
      }
    }
  })

  useEffect(() => {
    const bridge = desktopApi().onShellCommand
    const hasBridge = typeof bridge === 'function'
    const unsubscribeBridge = hasBridge ? bridge((command) => commandHandlerRef.current(command)) : undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        // Global Escape works in both production bridge mode and DOM fallback mode.
        if (escapeHandlerRef.current()) event.preventDefault()
        return
      }
      if (hasBridge) {
      // Main menu / shell bridge owns accelerators: subscribe once and never attach DOM keydown,
      // so a single shortcut cannot be dispatched twice.
        return
      }
      const command = keyboardEventToShellCommand(event)
      if (command === null) return
      event.preventDefault()
      commandHandlerRef.current(command)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unsubscribeBridge?.()
    }
  }, [])

  const mergeSavedProfile = useCallback((saved: ConnectionProfileV1): void => {
    setConnections((current) => current.map((entry) => entry.profile.connectionId === saved.connectionId ? { ...entry, profile: saved } : entry))
  }, [])

  const saveMetadata = async (input: SaveProfileInput): Promise<boolean> => {
    setError(undefined)
    try {
      const saved = await desktopApi().saveProfile(input)
      mergeSavedProfile(saved)
      return true
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'profile_save_failed'
      setError(message)
      if (message.includes('stale_profile_revision')) {
        // Reload fresh profileRevision so the next user retry does not loop on a stale lock.
        await refresh().catch(() => undefined)
      }
      return false
    }
  }

  const openEditor = (value: ConnectionProfileV1 | 'new' | null): void => {
    setSwitcherOpen(false)
    setSshConfigOpen(false)
    setProfileImportOpen(false)
    setEditing(value)
  }

  const openSshConfig = (): void => {
    setSwitcherOpen(false)
    setEditing(null)
    setProfileImportOpen(false)
    setSshConfigOpen(true)
  }

  const openProfileImport = (): void => {
    setSwitcherOpen(false)
    setEditing(null)
    setSshConfigOpen(false)
    setProfileImportOpen(true)
  }

  const toggleFavorite = (item: ShellConnectionSnapshot): void => {
    void saveMetadata(toSaveProfileInput(item.profile, { favorite: !item.profile.favorite }))
  }

  const changeItemGroup = (connectionId: string, targetGroup: string | undefined): void => {
    const item = connections.find((entry) => entry.profile.connectionId === connectionId)
    if (item === undefined) return
    const currentGroup = normalizedGroup(item.profile.group)
    if (currentGroup === targetGroup) return
    void saveMetadata(toSaveProfileInput(item.profile, { group: targetGroup ?? '' }))
  }

  const dropOnGroup = (event: React.DragEvent, targetGroup: string | undefined): void => {
    event.preventDefault()
    const fallbackId = event.dataTransfer ? event.dataTransfer.getData('text/plain') : ''
    const connectionId = draggingId ?? (fallbackId !== '' ? fallbackId : null)
    setDraggingId(null)
    setDropTargetKey(null)
    if (connectionId !== null) changeItemGroup(connectionId, targetGroup)
  }

  const closeTab = (item: ShellConnectionSnapshot): void => {
    const id = item.profile.connectionId
    if (selectedId === id) {
      const index = openTabs.findIndex((entry) => entry.profile.connectionId === id)
      const remaining = openTabs.filter((entry) => entry.profile.connectionId !== id)
      const next = remaining.length === 0 ? undefined : remaining[Math.min(Math.max(index, 0), remaining.length - 1)]
      setSelectedId(next?.profile.connectionId ?? null)
    }
    void action(() => desktopApi().closeInstanceView(id))
  }

  const hibernateSelected = (): void => {
    if (selected === undefined) return
    const id = selected.profile.connectionId
    if (!window.confirm('休眠会销毁本地页面并可能丢失未提交草稿；SSH 隧道和远端任务会继续运行。确定休眠吗？')) return
    void action(() => desktopApi().hibernateView(id))
  }

  const wakeSelected = (): void => {
    if (selected === undefined) return
    void action(() => desktopApi().wakeView(selected.profile.connectionId))
  }

  const updateAutoHibernation = async (timeoutMs: number): Promise<void> => {
    try {
      setAutoHibernationTimeout(await desktopApi().setAutoHibernationTimeout(timeoutMs))
      setError(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'settings_save_failed')
    }
  }

  const toggleBatchSelection = (connectionId: string): void => {
    setBatchSelected((current) => {
      const next = new Set(current)
      if (next.has(connectionId)) next.delete(connectionId)
      else next.add(connectionId)
      return next
    })
  }

  const applyBatchResults = (title: string, results: BatchConnectionResult[]): void => {
    const failures: BatchFailureItem[] = results
      .filter((result) => !result.ok)
      .map((result) => ({
        connectionId: result.connectionId,
        label: connections.find((item) => item.profile.connectionId === result.connectionId)?.profile.displayName ?? result.connectionId,
        errorCode: result.errorCode ?? 'connection_action_failed',
      }))
    if (failures.length > 0) {
      setBatchFailures({ title, total: results.length, items: failures })
      setBatchNotice(undefined)
    } else {
      setBatchFailures(null)
      setBatchNotice(results.length === 0 ? '当前没有已打开的实例可重连' : `${title}完成：共 ${results.length} 项`)
    }
  }

  const runDisconnectMany = async (): Promise<void> => {
    if (batchBusy !== null) return
    const ids = [...batchSelected].filter((id) => connections.some((item) => item.profile.connectionId === id))
    if (ids.length === 0) return
    setBatchBusy('disconnect')
    setError(undefined)
    setBatchFailures(null)
    setBatchNotice(undefined)
    try {
      const results = await desktopApi().disconnectMany(ids)
      applyBatchResults('批量断开', results)
      setBatchSelected((current) => {
        const next = new Set(current)
        for (const result of results) if (result.ok) next.delete(result.connectionId)
        return next
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'connection_action_failed')
    } finally {
      setBatchBusy(null)
    }
  }

  const runReconnectAll = async (): Promise<void> => {
    if (batchBusy !== null) return
    const confirmed = window.confirm('全部重连将重新连接所有已打开实例（包含已连接和失败实例），会重建实例页面并可能丢失页面内未发送草稿，但不会先断开全部监听，也不会停止远端任务。确定继续吗？')
    if (!confirmed) return
    setBatchBusy('reconnect')
    setError(undefined)
    setBatchFailures(null)
    setBatchNotice(undefined)
    try {
      const results = await desktopApi().reconnectAll()
      applyBatchResults('全部重连', results)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'connection_action_failed')
    } finally {
      setBatchBusy(null)
    }
  }

  const dismissPrompt = (promptId: string): void => {
    setPrompts((current) => current.filter((item) => item.promptId !== promptId))
  }

  const firstConnection = connections[0]

  return (
    <div className="app-shell">
      <aside className="sidebar" inert={overlayOpen ? true : undefined}>
        <div className="brand"><div className="brand-mark">D</div><div><strong>DSH</strong><span>桌面连接中心</span></div></div>
        <button type="button" className="button add-button" onClick={() => openEditor('new')}><span>＋</span> 添加 DSH</button>
        <button type="button" className="button add-button ssh-config-button" onClick={openSshConfig}>导入 SSH Config</button>
        <div className="transfer-actions"><button type="button" className="button secondary" onClick={openProfileImport}>导入配置包</button><button type="button" className="button secondary" onClick={() => void (async () => {
          try {
            const exported = await desktopApi().exportConnectionProfiles()
            if (!exported.canceled) setBatchNotice(`已导出 ${exported.count} 个实例：${exported.path}`)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'profile_export_failed')
          }
        })()}>导出配置</button></div>
        <div className="sidebar-search">
          <input
            type="search"
            aria-label="搜索实例"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索名称、分组、SSH 目标或端口"
          />
        </div>
        <div className="catalog-filter" role="group" aria-label="收藏筛选">
          <button type="button" className={favoriteOnly ? '' : 'active'} aria-pressed={!favoriteOnly} onClick={() => setFavoriteOnly(false)}>全部</button>
          <button type="button" className={favoriteOnly ? 'active' : ''} aria-pressed={favoriteOnly} onClick={() => setFavoriteOnly(true)}>收藏</button>
        </div>
        <div className="batch-bar">
          <div className="batch-meta">
            <span>{batchBusy !== null ? '批量处理中…' : `已选 ${batchSelected.size} 项`}</span>
            <button
              type="button"
              className="link-button"
              disabled={filteredItems.length === 0 || batchBusy !== null}
              onClick={() => setBatchSelected(new Set(filteredItems.map((item) => item.profile.connectionId)))}
            >全选筛选</button>
            <button type="button" className="link-button" disabled={batchSelected.size === 0 || batchBusy !== null} onClick={() => setBatchSelected(new Set())}>清空</button>
          </div>
          <div className="batch-actions">
            <button type="button" className="button secondary" disabled={batchSelected.size === 0 || batchBusy !== null} onClick={() => void runDisconnectMany()}>批量断开</button>
            <button
              type="button"
              className="button secondary"
              disabled={batchBusy !== null}
              title="重连所有已打开实例（含已连接和失败实例，会重建页面）"
              onClick={() => void runReconnectAll()}
            >全部重连</button>
          </div>
        </div>
        {batchFailures !== null && (
          <div className="batch-failures" role="alert">
            <div className="batch-failures-head">
              <strong>{batchFailures.title}：{batchFailures.items.length}/{batchFailures.total} 项失败</strong>
              <button type="button" className="icon-button" aria-label="关闭失败提示" onClick={() => setBatchFailures(null)}>×</button>
            </div>
            <ul>
              {batchFailures.items.map((failure) => <li key={failure.connectionId}>{failure.label}：{failure.errorCode}</li>)}
            </ul>
          </div>
        )}
        {batchFailures === null && batchNotice !== undefined && (
          <div className="batch-notice" role="status">
            <span>{batchNotice}</span>
            <button type="button" className="icon-button" aria-label="关闭操作提示" onClick={() => setBatchNotice(undefined)}>×</button>
          </div>
        )}
        <div className="section-label">{favoriteOnly ? '收藏实例' : '全部实例'} <span>{filteredItems.length}</span></div>
        <nav className="instance-list" aria-label="DSH 实例">
          {groupSections.map((section) => (
            <div
              key={section.key}
              role="group"
              aria-label={`分组 ${section.label}`}
              className={`instance-group ${dropTargetKey === section.key ? 'drop-target' : ''} ${draggingId !== null ? 'drag-active' : ''}`}
              onDragOver={(event) => {
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                if (dropTargetKey !== section.key) setDropTargetKey(section.key)
              }}
              onDrop={(event) => dropOnGroup(event, section.group)}
            >
              <div className="group-header"><span>{section.label}</span><span>{section.items.length}</span></div>
              {section.items.map(({ profile, runtime }) => (
                <div
                  key={profile.connectionId}
                  className={`instance-row ${draggingId === profile.connectionId ? 'dragging' : ''}`}
                  draggable
                  onDragStart={(event) => {
                    setDraggingId(profile.connectionId)
                    if (event.dataTransfer) {
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData('text/plain', profile.connectionId)
                    }
                  }}
                  onDragEnd={() => { setDraggingId(null); setDropTargetKey(null) }}
                >
                  <input
                    type="checkbox"
                    className="instance-check"
                    aria-label={`选择 ${profile.displayName}`}
                    checked={batchSelected.has(profile.connectionId)}
                    onChange={() => toggleBatchSelection(profile.connectionId)}
                  />
                  <button
                    type="button"
                    className={`instance-item ${selectedId === profile.connectionId ? 'selected' : ''}`}
                    aria-current={selectedId === profile.connectionId ? 'page' : undefined}
                    onClick={() => openInstance(profile.connectionId)}
                  >
                    <span className="instance-dot" style={{ backgroundColor: profile.color }} />
                    <span className="instance-copy"><strong>{profile.displayName}</strong><small>{profile.ssh.target} · :{profile.remote.port}</small></span>
                    <span className={`status-dot ${runtime.phase}`} title={phaseLabels[runtime.phase]} />
                  </button>
                  <button
                    type="button"
                    className={`favorite-button ${profile.favorite ? 'active' : ''}`}
                    aria-label={profile.favorite ? `取消收藏 ${profile.displayName}` : `收藏 ${profile.displayName}`}
                    aria-pressed={profile.favorite}
                    onClick={() => toggleFavorite({ profile, runtime })}
                  >{profile.favorite ? '★' : '☆'}</button>
                </div>
              ))}
              {section.items.length === 0 && <p className="group-drop-hint">将实例拖入此分组移出分组</p>}
            </div>
          ))}
          {filteredItems.length === 0 && <p className="sidebar-empty">{query.trim() !== '' || favoriteOnly ? '没有匹配的实例' : '暂无实例'}</p>}
        </nav>
        <div className="sidebar-footer"><span className="security-icon">⌁</span><div>独立 SSH 直连<small>无中心服务 · 无 Connect 授权继承</small></div></div>
      </aside>
      <main className="main-area" inert={overlayOpen ? true : undefined}>
        <header className="topbar">
          <div className="topbar-identity">
            {headerIdentity !== undefined && <span className="instance-dot" style={{ backgroundColor: headerIdentity.profile.color }} />}
            <div><span className="eyebrow">WORKSPACE</span><h1>{headerIdentity?.profile.displayName ?? '连接你的 DSH'}</h1>{headerIdentity !== undefined && <small>{liveEndpointProfile(headerIdentity).ssh.target} · {headerIdentity.runtime.localOrigin}</small>}</div>
          </div>
          <div className="topbar-actions">
            {headerIdentity !== undefined && <div className="runtime-badges"><span className={`phase-badge ${headerIdentity.runtime.phase}`}><span />{phaseLabels[headerIdentity.runtime.phase]}</span><span className={`view-badge ${headerIdentity.runtime.viewState}`}>{viewStateLabels[headerIdentity.runtime.viewState]}</span></div>}
            <button
              type="button"
              className="button secondary new-window-button"
              onClick={() => {
                void action(async () => {
                  const api = desktopApi()
                  if (typeof api.openWindow === 'function') await api.openWindow(null)
                })
              }}
            >新建窗口</button>
          </div>
        </header>
        <div className="tab-strip" role="group" aria-label="已打开实例标签">
          {openTabs.length === 0 ? <span className="tab-strip-empty">暂无已打开标签 · 点击左侧实例即可打开</span> : openTabs.map((item) => (
            <div key={item.profile.connectionId} className={`tab-chip ${selectedId === item.profile.connectionId ? 'active' : ''}`}>
              <button
                type="button"
                className="tab-select"
                aria-pressed={selectedId === item.profile.connectionId}
                onClick={() => setSelectedId(item.profile.connectionId)}
              >
                <span className="instance-dot" style={{ backgroundColor: item.profile.color }} />
                <span>{item.profile.displayName}</span>
                <span className={`status-dot ${item.runtime.phase}`} title={phaseLabels[item.runtime.phase]} />
              </button>
              <button type="button" className="tab-close" aria-label={`关闭标签 ${item.profile.displayName}`} onClick={() => closeTab(item)}>×</button>
            </div>
          ))}
        </div>
        {error !== undefined && <div className="error-banner global" role="alert">{error}<button type="button" aria-label="关闭错误提示" onClick={() => setError(undefined)}>×</button></div>}
        <section className="workspace" ref={workspaceRef}>
          {loading ? <div className="empty-state"><span className="loading-ring" /><p>正在读取本地实例…</p></div> : selected === undefined ? (
            <div className="empty-state">
              <div className="empty-illustration"><span>⌘</span></div>
              <span className="eyebrow">MULTI-INSTANCE WORKSPACE</span>
              <h2>一个窗口，分清并连接所有 DSH。</h2>
              <p>保存 SSH 连接，建立固定回环隧道，并在独立 Web 分区中打开远端 DSH。</p>
              {firstConnection !== undefined ? (
                <button type="button" className="button primary" onClick={() => openInstance(firstConnection.profile.connectionId)}>打开第一个实例</button>
              ) : (
                <button type="button" className="button primary" onClick={() => openEditor('new')}>添加你的第一套 DSH</button>
              )}
              <div className="prerequisites"><span>需要远端已运行 DSH Web</span><span>默认端口 3080</span><span>不会自动执行远端命令</span></div>
            </div>
          ) : (
            <div className="connection-stage">
              <div className="identity-card"><span className="large-instance-dot" style={{ backgroundColor: selected.profile.color }} /><div><span className="eyebrow">当前实例</span><h2>{selected.profile.displayName}</h2><p>{liveEndpointProfile(selected).ssh.user === undefined ? '' : `${liveEndpointProfile(selected).ssh.user}@`}{liveEndpointProfile(selected).ssh.target} <span>→</span> {selected.runtime.localOrigin}{normalizedGroup(selected.profile.group) !== undefined ? ` · ${normalizedGroup(selected.profile.group)}` : ''}</p></div><span className="origin-chip">{selected.runtime.localOrigin}</span></div>
              {selected.needsReconnectForProfile && selected.runtimeProfile !== undefined && (
                <div className="hibernation-banner import-pending-banner" role="status">
                  <strong>已导入新配置（未自动重连）</strong>
                  <p>当前 SSH 隧道仍连接原目标 {selected.runtimeProfile.ssh.target}（远端 :{selected.runtimeProfile.remote.port}，本地 {selected.runtime.localOrigin}）；已保存的新目标为 {selected.profile.ssh.target}（远端 :{selected.profile.remote.port}）。配置包导入不会自动连接或重连；请手动「断开连接」后再「连接 DSH」以应用新目标。</p>
                </div>
              )}
              {selected.runtime.viewState === 'hibernated' && <div className="hibernation-banner"><strong>本地页面已休眠</strong><p>页面已销毁以释放资源；SSH 隧道和远端任务继续运行。唤醒会重新加载页面，未提交草稿不会保留。</p></div>}
              {selected.runtime.lastError !== undefined && <div className="error-banner"><strong>{selected.runtime.lastError.code}</strong><span>{selected.runtime.lastError.message}</span></div>}
              <div className="stage-actions">
                {['ready', 'degraded'].includes(selected.runtime.phase) ? <button type="button" className="button secondary" onClick={() => void action(() => desktopApi().disconnect(selected.profile.connectionId))}>断开连接</button> : <button type="button" className="button primary" onClick={() => void action(() => desktopApi().connect(selected.profile.connectionId))}>{selected.runtime.phase === 'disconnected' || selected.runtime.phase === 'error' ? '连接 DSH' : '正在连接…'}</button>}
                <button type="button" className="button secondary" onClick={() => toggleFavorite(selected)}>{selected.profile.favorite ? '取消收藏' : '收藏实例'}</button>
                {selected.runtime.viewState === 'active' && ['ready', 'degraded'].includes(selected.runtime.phase) && <button type="button" className="button secondary" onClick={hibernateSelected}>休眠页面</button>}
                {['hibernated', 'none'].includes(selected.runtime.viewState) && ['ready', 'degraded'].includes(selected.runtime.phase) && <button type="button" className="button secondary" onClick={wakeSelected}>唤醒页面</button>}
                <button type="button" className="button secondary" onClick={() => openEditor(selected.profile)}>实例设置</button>
                <button type="button" className="button danger" onClick={() => { if (window.confirm('删除实例将断开连接并清除该实例的本地 Web 数据，不会影响远端 DSH。确定继续吗？')) void action(() => desktopApi().deleteProfile(selected.profile.connectionId).then(async () => { setSelectedId(null); await refresh() })) }}>删除</button>
              </div>
              <label className="auto-hibernate-setting">后台自动休眠<select aria-label="后台自动休眠" value={autoHibernationTimeout} onChange={(event) => void updateAutoHibernation(Number(event.target.value))}><option value={0}>关闭</option><option value={300000}>5 分钟不可见</option><option value={900000}>15 分钟不可见</option><option value={1800000}>30 分钟不可见</option></select></label>
              <div className="stage-explainer"><div><span>01</span><strong>严格 SSH 主机验证</strong><p>首次指纹需确认，密钥变化失败关闭。</p></div><div><span>02</span><strong>固定本地 Origin</strong><p>重连不换端口，避免 Cookie 与站点数据错位。</p></div><div><span>03</span><strong>独立 Web 会话分区</strong><p>实例之间不共享登录状态或本地存储。</p></div></div>
            </div>
          )}
        </section>
        <footer className="statusbar"><span><i className="status-dot ready" /> 本地连接层</span><span>Cmd/Ctrl+K 切换 · Cmd/Ctrl+1…9 标签 · Cmd/Ctrl+Shift+[ ] 前后切换</span><span className="build-label">P1</span></footer>
      </main>
      {editing !== null && (
        <div className="modal-layer" hidden={activePrompt !== undefined}>
          <ProfileForm initial={editing === 'new' ? undefined : editing} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await refresh() }} />
        </div>
      )}
      {sshConfigOpen && (
        <div className="modal-layer" hidden={activePrompt !== undefined}>
          <SshConfigDialog onCancel={() => setSshConfigOpen(false)} onSaved={refresh} />
        </div>
      )}
      {profileImportOpen && (
        <div ref={profileImportLayerRef} className="modal-layer" hidden={activePrompt !== undefined}>
          <ProfileTransferDialog onCancel={() => setProfileImportOpen(false)} onSaved={refresh} />
        </div>
      )}
      {switcherOpen && (
        <div className="modal-layer" hidden={activePrompt !== undefined || editing !== null}>
          <SwitcherDialog
            connections={connections}
            onClose={() => setSwitcherOpen(false)}
            onOpenInstance={(connectionId) => { setSwitcherOpen(false); openInstance(connectionId) }}
          />
        </div>
      )}
      {activePrompt !== undefined && (
        <>
          <InteractionDialog
            key={activePrompt.promptId}
            prompt={activePrompt}
            onClose={() => dismissPrompt(activePrompt.promptId)}
            onError={setError}
          />
          {prompts.length > 1 && <div className="prompt-queue-hint" role="status">还有 {prompts.length - 1} 个确认请求待处理</div>}
        </>
      )}
    </div>
  )
}
