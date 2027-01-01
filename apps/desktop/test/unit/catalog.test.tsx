// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  App,
  buildProfileFormPatch,
  enqueuePrompt,
  filterPromptsForRuntime,
  keyboardEventToShellCommand,
  mergeFetchedPrompts,
  normalizeProfileColorHex,
  profileColorTextColor,
  profileFormRequiresReconnect,
  toSaveProfileInput,
} from '../../src/renderer/App.js'
import type { ConnectionPhase, DesiredState, RuntimeConnection, ViewState } from '../../src/shared/connection.js'
import { updateConnectionProfile, type ConnectionProfileV1, type SaveProfileInput } from '../../src/shared/profile.js'
import type { BatchConnectionResult, DesktopShellApi, ShellCommand, ShellConnectionSnapshot, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

const NOW = '2026-12-31T00:00:00.000Z'

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface FixtureOptions {
  name: string
  group?: string
  favorite?: boolean
  note?: string
  profileRevision?: number
  generation?: number
  viewState?: ViewState
  target?: string
  remotePort?: number
  phase?: ConnectionPhase
  desiredState?: DesiredState
}

function makeSnapshot(n: number, options: FixtureOptions): ShellConnectionSnapshot {
  const id = uuid(n)
  const profileRevision = options.profileRevision ?? 1
  const profile: ConnectionProfileV1 = {
    connectionId: id,
    profileRevision,
    displayName: options.name,
    color: '#928BFF',
    favorite: options.favorite ?? false,
    ssh: { target: options.target ?? `host-${n}.example.com`, port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: options.remotePort ?? 3080 },
    local: { host: '127.0.0.1', port: 13000 + n },
    partitionKey: `persist:dshc-instance-${id}`,
    reconnect: { enabled: true, maxAttempts: 5 },
    createdAt: NOW,
    updatedAt: NOW,
  }
  if (options.group !== undefined) profile.group = options.group
  if (options.note !== undefined) profile.note = options.note
  const phase = options.phase ?? 'disconnected'
  const desiredState = options.desiredState ?? (
    phase === 'disconnected' || phase === 'error' || phase === 'disconnecting' ? 'disconnected' : 'connected'
  )
  const runtime: RuntimeConnection = {
    connectionId: id,
    profileRevision,
    generation: options.generation ?? 1,
    attemptId: `attempt-${n}`,
    desiredState,
    phase,
    localOrigin: `http://127.0.0.1:${13000 + n}`,
    viewState: options.viewState ?? 'none',
    retryCount: 0,
  }
  if (phase !== 'disconnected' && phase !== 'disconnecting' && phase !== 'error') {
    runtime.listener = { owner: 'electron-main', activeChannels: 0 }
  }
  if (phase === 'ready' || phase === 'degraded' || phase === 'web_checking') {
    runtime.tunnel = { masterPid: 4000 + n, controlPath: `/tmp/dshc-test-${n}.sock`, startedAt: NOW }
  }
  if (phase === 'error') runtime.lastError = { code: 'tunnel_lost', message: '隧道断开', retryable: true }
  return { profile, runtime }
}

function disconnectedSnapshot(item: ShellConnectionSnapshot): ShellConnectionSnapshot {
  return {
    profile: item.profile,
    runtime: {
      connectionId: item.profile.connectionId,
      profileRevision: item.profile.profileRevision,
      generation: item.runtime.generation + 1,
      attemptId: item.runtime.attemptId,
      desiredState: 'disconnected',
      phase: 'disconnected',
      localOrigin: item.runtime.localOrigin,
      viewState: 'none',
      retryCount: 0,
    },
  }
}

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function setupDesktop(initial: ShellConnectionSnapshot[], initialPrompts: ShellInteractionPrompt[] = []): {
  api: DesktopShellApi
  emitConnection: (snapshot: ShellConnectionSnapshot) => void
  emitPrompt: (prompt: ShellInteractionPrompt) => void
  getItems: () => ShellConnectionSnapshot[]
  replaceStoreProfile: (profile: ConnectionProfileV1) => void
} {
  let items = initial.map((item) => ({ ...item }))
  let onConnection: ((snapshot: ShellConnectionSnapshot) => void) | undefined
  let onPrompt: ((prompt: ShellInteractionPrompt) => void) | undefined
  // Omit onShellCommand by default so DOM keydown fallback is exercised; bridge test attaches it explicitly.
  const optionalApiKeys = ['onShellCommand', 'focusView', 'setPresentation', 'onWorkspaceCommand'] as const
  const mock: Omit<DesktopShellApi, typeof optionalApiKeys[number]> & Partial<Pick<DesktopShellApi, typeof optionalApiKeys[number]>> = {
    listConnections: vi.fn(async () => items.map((item) => ({ ...item }))),
    listInteractionPrompts: vi.fn(async () => initialPrompts),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    disconnectMany: vi.fn(async (ids: string[]): Promise<BatchConnectionResult[]> => ids.map((connectionId) => ({ connectionId, ok: true }))),
    reconnectMany: vi.fn(async (ids: string[]): Promise<BatchConnectionResult[]> => ids.map((connectionId) => ({ connectionId, ok: true }))),
    reconnectAll: vi.fn(async (): Promise<BatchConnectionResult[]> => []),
    setActiveView: vi.fn(async () => undefined),
    closeInstanceView: vi.fn(async () => undefined),
    reloadView: vi.fn(async () => undefined),
    hibernateView: vi.fn(async () => undefined),
    wakeView: vi.fn(async () => undefined),
    getAutoHibernationTimeout: vi.fn(async () => 0),
    setAutoHibernationTimeout: vi.fn(async (timeoutMs: number) => timeoutMs),
    saveProfile: vi.fn(async (input: SaveProfileInput) => {
      // Mirror Main profile.save handler's unconditional value.ssh.configPath read.
      const configPathRef = input.ssh.configPath
      void configPathRef
      const index = items.findIndex((item) => item.profile.connectionId === input.connectionId)
      if (index < 0) throw new Error('profile_not_found')
      const existing = items[index]
      if (existing === undefined) throw new Error('profile_not_found')
      const nextProfile = updateConnectionProfile(existing.profile, input)
      items = items.map((item, idx) => idx === index ? { ...item, profile: nextProfile } : item)
      return nextProfile
    }),
    deleteProfile: vi.fn(async (connectionId: string) => {
      items = items.filter((item) => item.profile.connectionId !== connectionId)
    }),
    clearWebData: vi.fn(async () => undefined),
    testConnection: vi.fn(async () => undefined),
    respondHostKey: vi.fn(async () => undefined),
    respondAuthPrompt: vi.fn(async () => undefined),
    exportDiagnostics: vi.fn(async () => ({ path: '/tmp/diag.json', exportedAt: NOW })),
    selectSshConfigHosts: vi.fn(async () => ({ canceled: true as const })),
    previewSshConfigHosts: vi.fn(async () => { throw new Error('not_mocked') }),
    importSshConfigHosts: vi.fn(async () => []),
    exportConnectionProfiles: vi.fn(async () => ({ canceled: true as const })),
    previewConnectionProfileImport: vi.fn(async () => ({ canceled: true as const })),
    selectLocalFileReference: vi.fn(async () => ({ canceled: true as const })),
    applyConnectionProfileImport: vi.fn(async () => { throw new Error('not_mocked') }),
    onConnectionChanged: vi.fn((listener) => {
      onConnection = listener
      return () => { onConnection = undefined }
    }),
    onInteractionRequired: vi.fn((listener) => {
      onPrompt = listener
      return () => { onPrompt = undefined }
    }),
  }
  const api = mock as DesktopShellApi
  window.dshcDesktop = api
  return {
    api,
    emitConnection: (snapshot) => {
      items = items.map((item) => item.profile.connectionId === snapshot.profile.connectionId ? snapshot : item)
      onConnection?.(snapshot)
    },
    emitPrompt: (prompt) => {
      onPrompt?.(prompt)
    },
    getItems: () => items,
    replaceStoreProfile: (profile) => {
      items = items.map((item) => item.profile.connectionId === profile.connectionId
        ? { ...item, profile, runtime: { ...item.runtime, profileRevision: profile.profileRevision } }
        : item)
    },
  }
}

const sidebarNav = (): HTMLElement => screen.getByRole('navigation', { name: 'DSH 实例' })
const tabStrip = (): HTMLElement => screen.getByRole('group', { name: '已打开实例标签' })
const setActiveMock = (api: DesktopShellApi): ReturnType<typeof vi.fn> => api.setActiveView as ReturnType<typeof vi.fn>
const lastActiveViewId = (api: DesktopShellApi): unknown => {
  const calls = setActiveMock(api).mock.calls
  return calls[calls.length - 1]?.[0]
}

const must = <T,>(value: T | null | undefined): NonNullable<T> => {
  if (value === null || value === undefined) throw new Error('expected non-null value')
  return value as NonNullable<T>
}

const isElementInert = (element: HTMLElement | null): boolean => (
  element !== null && (element.hasAttribute('inert') || (element as HTMLElement & { inert?: boolean }).inert === true)
)

function makePrompt(
  n: number,
  connectionNum: number,
  generation: number,
  phase: ConnectionPhase = 'ssh_connecting',
  kind: 'host_key' | 'auth_secret' = 'auth_secret',
): ShellInteractionPrompt {
  return {
    promptId: uuid(1000 + n),
    connectionId: uuid(connectionNum),
    kind,
    title: `确认请求 ${n}`,
    detail: `detail ${n}`,
    phase,
    generation,
  }
}

describe('catalog shortcuts pure mapping', () => {
  it('maps Cmd/Ctrl+K, digits and bracket combinations to ShellCommand', () => {
    const base = { code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }
    expect(keyboardEventToShellCommand({ ...base, key: 'k', metaKey: true })).toEqual({ type: 'open-switcher' })
    expect(keyboardEventToShellCommand({ ...base, key: 'K', ctrlKey: true })).toEqual({ type: 'open-switcher' })
    expect(keyboardEventToShellCommand({ ...base, key: '4', code: 'Digit4', metaKey: true })).toEqual({ type: 'select-tab', index: 4 })
    expect(keyboardEventToShellCommand({ ...base, key: '4', code: 'Digit4', ctrlKey: true })).toEqual({ type: 'select-tab', index: 4 })
    expect(keyboardEventToShellCommand({ ...base, key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true })).toEqual({ type: 'previous-tab' })
    expect(keyboardEventToShellCommand({ ...base, key: '[', code: 'BracketLeft', ctrlKey: true, shiftKey: true })).toEqual({ type: 'previous-tab' })
    expect(keyboardEventToShellCommand({ ...base, key: '}', code: 'BracketRight', metaKey: true, shiftKey: true })).toEqual({ type: 'next-tab' })
    expect(keyboardEventToShellCommand({ ...base, key: 'k', metaKey: true, altKey: true })).toBeNull()
    expect(keyboardEventToShellCommand({ ...base, key: '1' })).toBeNull()
  })
})

describe('catalog metadata patch and prompt queue pure helpers', () => {
  it('toSaveProfileInput sends profileRevision and minimal patch without full snapshot rollback fields', () => {
    const profile = makeSnapshot(1, { name: '实例甲', group: '开发', favorite: false, note: '备注甲', profileRevision: 7 }).profile
    profile.ssh.configPath = '/Users/test/.ssh/config'
    const favPatch = toSaveProfileInput(profile, { favorite: true })
    expect(favPatch.profileRevision).toBe(7)
    expect(favPatch.connectionId).toBe(profile.connectionId)
    expect(favPatch.favorite).toBe(true)
    expect(favPatch.ssh).toEqual({ target: profile.ssh.target, configPath: '/Users/test/.ssh/config' })
    for (const key of ['displayName', 'group', 'note', 'color', 'remote', 'local', 'reconnect']) {
      expect(favPatch).not.toHaveProperty(key)
    }

    const groupPatch = toSaveProfileInput(profile, { group: '运维' })
    expect(groupPatch.profileRevision).toBe(7)
    expect(groupPatch.group).toBe('运维')
    expect(groupPatch).not.toHaveProperty('favorite')
    expect(groupPatch).not.toHaveProperty('note')
  })

  it('buildProfileFormPatch carries profileRevision and sends dirty fields only, never form favorite', () => {
    const initial = makeSnapshot(1, { name: '原名称', group: '开发', favorite: true, profileRevision: 5 }).profile
    const form: SaveProfileInput = {
      connectionId: initial.connectionId,
      profileRevision: initial.profileRevision,
      displayName: '新名称',
      color: initial.color,
      group: '开发',
      favorite: false,
      ssh: { ...initial.ssh },
      remote: { ...initial.remote },
      local: { ...initial.local },
      reconnect: { ...initial.reconnect },
    }
    const patch = buildProfileFormPatch(initial, form)
    expect(patch.profileRevision).toBe(5)
    expect(patch.displayName).toBe('新名称')
    expect(patch).not.toHaveProperty('favorite')
    expect(patch).not.toHaveProperty('group')
    expect(patch).not.toHaveProperty('note')
    expect(patch).not.toHaveProperty('color')
    expect(patch.ssh).not.toHaveProperty('port')

    const colorPatch = buildProfileFormPatch(initial, { ...form, color: '#2A9D8F' })
    expect(colorPatch.color).toBe('#2A9D8F')
    expect(colorPatch.profileRevision).toBe(5)

    const changed = buildProfileFormPatch(initial, { ...form, group: '  测试  ', ssh: { ...form.ssh, port: 2222 } })
    expect(changed.group).toBe('测试')
    expect(changed.ssh?.port).toBe(2222)
    expect(buildProfileFormPatch(initial, { ...form, group: '' }).group).toBe('')
    expect(buildProfileFormPatch(initial, { ...form, group: '  ' }).group).toBe('')
  })

  it('distinguishes metadata edits from transport edits that require reconnect', () => {
    const profile = makeSnapshot(1, { name: '训练平台', phase: 'ready' }).profile
    const form: SaveProfileInput = {
      connectionId: profile.connectionId,
      profileRevision: profile.profileRevision,
      displayName: profile.displayName,
      color: profile.color,
      group: profile.group,
      favorite: profile.favorite,
      ssh: { ...profile.ssh },
      remote: { ...profile.remote },
      local: { ...profile.local },
      reconnect: { ...profile.reconnect },
    }
    expect(profileFormRequiresReconnect(profile, form)).toBe(false)
    expect(profileFormRequiresReconnect(profile, { ...form, displayName: '改名' })).toBe(false)
    expect(profileFormRequiresReconnect(profile, { ...form, group: '新分组' })).toBe(false)
    expect(profileFormRequiresReconnect(profile, { ...form, color: '#2A9D8F' })).toBe(false)
    expect(profileFormRequiresReconnect(profile, { ...form, ssh: { ...form.ssh, port: 2222 } })).toBe(true)
    expect(profileFormRequiresReconnect(profile, { ...form, remote: { ...form.remote, port: 3081 } })).toBe(true)
    expect(profileFormRequiresReconnect(profile, { ...form, local: { ...form.local, port: 14001 } })).toBe(true)
    expect(profileFormRequiresReconnect(profile, { ...form, reconnect: { enabled: false, maxAttempts: 0 } })).toBe(true)
  })

  it('normalizes custom hex input and chooses readable avatar ink', () => {
    expect(normalizeProfileColorHex(' #2a9d8f ')).toBe('#2A9D8F')
    expect(normalizeProfileColorHex('#ABC')).toBeUndefined()
    expect(normalizeProfileColorHex('red')).toBeUndefined()
    expect(profileColorTextColor('#2A9D8F')).toBe('#0f1115')
    expect(profileColorTextColor('#B84A50')).toBe('#ffffff')
    expect(profileColorTextColor('#fff')).toBe('#0f1115')
    expect(profileColorTextColor('red')).toBe('#ffffff')
  })

  it('enqueue/merge/filter prompt helpers dedupe by id and generation and keep valid prompts', () => {
    const pOld = makePrompt(1, 1, 3)
    const pNew = makePrompt(2, 1, 4)
    // Newer generation supersedes older prompt on the same connection.
    let queue = enqueuePrompt([pOld], pNew)
    expect(queue.map((p) => p.promptId)).toEqual([pNew.promptId])
    // Late push from older generation is ignored when newer generation already queued.
    queue = enqueuePrompt(queue, pOld)
    expect(queue.map((p) => p.promptId)).toEqual([pNew.promptId])
    // Same promptId from fetch + live push dedupes into one entry.
    queue = mergeFetchedPrompts(queue, [pNew, makePrompt(3, 2, 1)])
    expect(queue.map((p) => p.promptId)).toEqual([pNew.promptId, makePrompt(3, 2, 1).promptId])

    // New runtime generation clears old attempt prompts even if phase is still ssh_connecting;
    // same generation + phase stays (Main prompt still valid).
    const sameGenFiltered = filterPromptsForRuntime(queue, uuid(1), { generation: 4, phase: 'ssh_connecting' })
    expect(sameGenFiltered).toHaveLength(2)
    const nextGenFiltered = filterPromptsForRuntime(queue, uuid(1), { generation: 5, phase: 'ssh_connecting' })
    expect(nextGenFiltered.map((p) => p.connectionId)).toEqual([uuid(2)])
  })
})

describe('App P1 instance catalog', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', NoopResizeObserver)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete window.dshcDesktop
  })

  it('temporarily reveals collapsed matches and offers the empty ungrouped target only when dragging', async () => {
    setupDesktop([makeSnapshot(1, { name: '训练平台', group: '开发' })])
    render(<App />)
    const nav = within(sidebarNav())
    await nav.findByText('训练平台')
    expect(nav.queryByText('未分组')).toBeNull()
    const row = must(nav.getByText('训练平台').closest('.instance-row'))
    fireEvent.dragStart(row)
    expect(nav.getByText('未分组')).toBeTruthy()
    fireEvent.dragEnd(row)
    expect(nav.queryByText('未分组')).toBeNull()
    fireEvent.click(nav.getByText('开发'))
    expect(nav.queryByText('训练平台')).toBeNull()
    const search = screen.getByLabelText('搜索实例')
    fireEvent.change(search, { target: { value: '训练' } })
    expect(nav.getByText('训练平台')).toBeTruthy()
    fireEvent.change(search, { target: { value: '' } })
    expect(nav.queryByText('训练平台')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '收起实例栏' }))
    expect(nav.getByText('训练平台')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开实例栏' }))
  })

  it('keeps only visible selections, confirms scoped reconnect and exits on success or Escape', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'error' })
    const c = makeSnapshot(3, { name: '实验沙盒' })
    const { api } = setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    const click = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })) }
    click('选择')
    click('全选')
    expect((screen.getByRole('button', { name: '重连所选' }) as HTMLButtonElement).disabled).toBe(true)
    const search = screen.getByLabelText('搜索实例')
    fireEvent.change(search, { target: { value: '结算' } })
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByText('已选 1 项')).toBeTruthy()
    vi.mocked(window.confirm).mockReturnValueOnce(false)
    click('重连所选')
    expect(api.reconnectMany).not.toHaveBeenCalled()
    click('重连所选')
    await waitFor(() => expect(screen.queryByLabelText('选择 结算环境')).toBeNull())
    expect(api.reconnectMany).toHaveBeenCalledWith([b.profile.connectionId])
    expect(api.reconnectAll).not.toHaveBeenCalled()
    click('选择')
    fireEvent.click(within(sidebarNav()).getByText('实验沙盒'))
    expect(screen.getByText('已选 1 项')).toBeTruthy()
    expect(api.connect).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    click('选择')
    expect(screen.getByText('已选 0 项')).toBeTruthy()
  })

  it('hides secondary actions until requested and supports keyboard dismissal and resizing', async () => {
    const { api } = setupDesktop([makeSnapshot(1, { name: '训练平台', phase: 'ready' })])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    expect(screen.queryByText('导出配置')).toBeNull()
    expect(screen.queryByText('导入 SSH Config')).toBeNull()
    const add = screen.getByRole('button', { name: '添加或导入 DSH' })
    fireEvent.click(add)
    const manual = screen.getByRole('button', { name: '手动添加 DSH' })
    expect(document.activeElement).toBe(manual)
    fireEvent.keyDown(manual, { key: 'Escape' })
    expect(document.activeElement).toBe(add)
    expect(screen.queryByText('导入 SSH Config')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByText('导出配置'))
    await waitFor(() => expect(api.exportConnectionProfiles).toHaveBeenCalledOnce())
    expect(screen.queryByText('导出配置')).toBeNull()
    const handle = screen.getByRole('separator', { name: '调整实例栏宽度' })
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(handle.getAttribute('aria-valuenow')).toBe('304')
    fireEvent.doubleClick(handle)
    expect(handle.getAttribute('aria-valuenow')).toBe('300')
  })

  it('filters sidebar by name, group, SSH target and remote port without losing selected workspace', async () => {
    const a = makeSnapshot(1, { name: '训练平台', group: '开发', target: 'Dev-GPU-01', remotePort: 3080, phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', group: '生产', target: 'prod-billing', remotePort: 3081, phase: 'disconnected' })
    const c = makeSnapshot(3, { name: '实验沙盒', target: 'lab-host', remotePort: 4090, phase: 'disconnected' })
    setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    const input = screen.getByLabelText('搜索实例')
    fireEvent.change(input, { target: { value: '3081' } })
    expect(within(sidebarNav()).queryByText('结算环境')).not.toBeNull()
    expect(within(sidebarNav()).queryByText('训练平台')).toBeNull()

    fireEvent.change(input, { target: { value: '生产 3081' } })
    expect(within(sidebarNav()).queryByText('结算环境')).not.toBeNull()
    expect(within(sidebarNav()).queryByText('实验沙盒')).toBeNull()

    fireEvent.change(input, { target: { value: 'PROD-BILLING' } })
    expect(within(sidebarNav()).queryByText('结算环境')).not.toBeNull()

    fireEvent.change(input, { target: { value: '开发' } })
    expect(within(sidebarNav()).queryByText('训练平台')).not.toBeNull()
    expect(within(sidebarNav()).queryByText('结算环境')).toBeNull()

    fireEvent.change(input, { target: { value: 'no-such-instance' } })
    expect(within(sidebarNav()).getByText('没有匹配的实例')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('训练平台')

    fireEvent.change(input, { target: { value: '' } })
    expect(within(sidebarNav()).getByText('训练平台')).toBeTruthy()
    expect(within(sidebarNav()).getByText('结算环境')).toBeTruthy()
    expect(within(sidebarNav()).getByText('实验沙盒')).toBeTruthy()
  })

  it('toggles favorite via saveProfile without connect/disconnect and supports favorite filter + error rollback', async () => {
    const a = makeSnapshot(1, { name: '训练平台', favorite: false, phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', favorite: false, phase: 'ready' })
    const c = makeSnapshot(3, { name: '实验沙盒', favorite: true, phase: 'disconnected' })
    const { api } = setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    fireEvent.click(screen.getByRole('button', { name: '收藏 结算环境' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏 结算环境' })).toBeTruthy())
    expect(api.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ connectionId: b.profile.connectionId, favorite: true }))
    expect(api.connect).not.toHaveBeenCalled()
    expect(api.disconnect).not.toHaveBeenCalled()
    expect(api.disconnectMany).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('训练平台')

    const filterGroup = screen.getByRole('group', { name: '收藏筛选' })
    fireEvent.click(within(filterGroup).getByRole('button', { name: '收藏' }))
    expect(within(sidebarNav()).queryByText('训练平台')).toBeNull()
    expect(within(sidebarNav()).queryByText('结算环境')).not.toBeNull()
    expect(within(sidebarNav()).queryByText('实验沙盒')).not.toBeNull()

    fireEvent.click(within(filterGroup).getByRole('button', { name: '全部' }))
    expect(within(sidebarNav()).queryByText('训练平台')).not.toBeNull()

    vi.mocked(api.saveProfile).mockRejectedValueOnce(new Error('profile_invalid'))
    fireEvent.click(screen.getByRole('button', { name: '收藏 训练平台' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('profile_invalid'))
    expect(screen.getByRole('button', { name: '收藏 训练平台' })).toBeTruthy()
  })

  it('renders groups and drag-drops items to another group or ungrouped only when group changes', async () => {
    const a = makeSnapshot(1, { name: '训练平台', group: '开发', phase: 'disconnected' })
    const b = makeSnapshot(2, { name: '结算环境', group: '生产', phase: 'disconnected' })
    const c = makeSnapshot(3, { name: '实验沙盒', phase: 'disconnected' })
    const { api } = setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    expect(within(screen.getByRole('group', { name: '分组 开发' })).getByText('训练平台')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: '分组 生产' })).getByText('结算环境')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: '分组 未分组' })).getByText('实验沙盒')).toBeTruthy()

    const aRow = within(sidebarNav()).getByText('训练平台').closest('.instance-row')
    if (aRow === null) throw new Error('row missing')
    fireEvent.dragStart(aRow)
    const prodGroup = screen.getByRole('group', { name: '分组 生产' })
    fireEvent.dragOver(prodGroup)
    fireEvent.drop(prodGroup)

    await waitFor(() => expect(within(screen.getByRole('group', { name: '分组 生产' })).queryByText('训练平台')).not.toBeNull())
    expect(api.saveProfile).toHaveBeenCalledTimes(1)
    expect(api.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ connectionId: a.profile.connectionId, group: '生产' }))
    expect(api.connect).not.toHaveBeenCalled()
    expect(api.disconnect).not.toHaveBeenCalled()

    const bRow = within(sidebarNav()).getByText('结算环境').closest('.instance-row')
    if (bRow === null) throw new Error('row missing')
    fireEvent.dragStart(bRow)
    fireEvent.drop(screen.getByRole('group', { name: '分组 未分组' }))
    await waitFor(() => expect(within(screen.getByRole('group', { name: '分组 未分组' })).queryByText('结算环境')).not.toBeNull())
    expect(api.saveProfile).toHaveBeenCalledTimes(2)
    expect(api.saveProfile).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: b.profile.connectionId, group: '' }))

    const movedARow = within(sidebarNav()).getByText('训练平台').closest('.instance-row')
    if (movedARow === null) throw new Error('moved row missing')
    fireEvent.dragStart(movedARow)
    fireEvent.drop(screen.getByRole('group', { name: '分组 生产' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(api.saveProfile).toHaveBeenCalledTimes(2)
  })

  it('derives open tabs from isConnectionOpen, opens closed items and closes tabs via closeInstanceView', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'disconnected' })
    const c = makeSnapshot(3, { name: '失败实例', phase: 'error' })
    const { api, emitConnection } = setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    expect(within(tabStrip()).queryByText('训练平台')).not.toBeNull()
    expect(within(tabStrip()).queryByText('失败实例')).not.toBeNull()
    expect(within(tabStrip()).queryByText('结算环境')).toBeNull()

    fireEvent.click(within(sidebarNav()).getByText('结算环境'))
    expect(api.connect).toHaveBeenCalledWith(b.profile.connectionId)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('结算环境')

    act(() => emitConnection({ ...b, runtime: { ...b.runtime, desiredState: 'connected', phase: 'ssh_connecting' } }))
    expect(within(tabStrip()).queryByText('结算环境')).not.toBeNull()

    fireEvent.click(within(tabStrip()).getByText('训练平台'))
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('训练平台')
    expect(api.connect).toHaveBeenCalledTimes(1)

    fireEvent.click(within(tabStrip()).getByRole('button', { name: '关闭标签 训练平台' }))
    expect(api.closeInstanceView).toHaveBeenCalledWith(a.profile.connectionId)
    act(() => emitConnection(disconnectedSnapshot(a)))
    expect(within(tabStrip()).queryByText('训练平台')).toBeNull()
    expect(within(tabStrip()).queryByText('失败实例')).not.toBeNull()
    expect(within(tabStrip()).queryByText('结算环境')).not.toBeNull()
  })

  it('opens switcher with Cmd/Ctrl+K, hides remote view while overlay open and restores on close', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', group: '财务', target: 'billing-host', remotePort: 3099, phase: 'disconnected' })
    const { api } = setupDesktop([a, b])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    const dialog = await screen.findByRole('dialog', { name: '实例切换器' })
    await waitFor(() => expect(lastActiveViewId(api)).toBeNull())

    const switcherInput = within(dialog).getByLabelText('切换器搜索')
    fireEvent.change(switcherInput, { target: { value: '财务 3099' } })
    expect(within(dialog).queryByText('训练平台')).toBeNull()
    expect(within(dialog).getByText('结算环境')).toBeTruthy()
    fireEvent.keyDown(switcherInput, { key: 'Enter' })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull())
    expect(api.connect).toHaveBeenCalledWith(b.profile.connectionId)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('结算环境')
    await waitFor(() => expect(lastActiveViewId(api)).toBe(b.profile.connectionId))

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    expect(await screen.findByRole('dialog', { name: '实例切换器' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull())

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    await screen.findByRole('dialog', { name: '实例切换器' })
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull())
  })

  it('switches tabs by open-tab index and wraps prev/next ignoring closed items between them', async () => {
    const b1 = makeSnapshot(1, { name: '关闭甲', phase: 'disconnected' })
    const a2 = makeSnapshot(2, { name: '打开一', phase: 'ready' })
    const b3 = makeSnapshot(3, { name: '关闭乙', phase: 'disconnected' })
    const c4 = makeSnapshot(4, { name: '打开二', phase: 'ready' })
    const d5 = makeSnapshot(5, { name: '打开三', phase: 'error' })
    const { api } = setupDesktop([b1, a2, b3, c4, d5])
    render(<App />)
    await within(sidebarNav()).findByText('关闭甲')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开一')

    fireEvent.keyDown(window, { key: '2', code: 'Digit2', metaKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开二')

    fireEvent.keyDown(window, { key: '9', code: 'Digit9', metaKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开二')

    fireEvent.keyDown(window, { key: '3', code: 'Digit3', ctrlKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开三')

    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', metaKey: true, shiftKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开一')

    fireEvent.keyDown(window, { key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开三')

    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', ctrlKey: true, shiftKey: true })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('打开二')
    expect(api.connect).not.toHaveBeenCalled()
    expect(api.disconnect).not.toHaveBeenCalled()
  })

  it('uses optional onShellCommand bridge without double-firing DOM keydown and unsubscribes on unmount', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ready' })
    const { api } = setupDesktop([a, b])
    let bridgeListener: ((command: ShellCommand) => void) | undefined
    const unsubscribe = vi.fn()
    const onShellCommand = vi.fn((listener: (command: ShellCommand) => void) => {
      bridgeListener = listener
      return unsubscribe
    })
    Object.assign(api, { onShellCommand })

    const view = render(<App />)
    await within(sidebarNav()).findByText('结算环境')
    expect(onShellCommand).toHaveBeenCalledTimes(1)

    act(() => bridgeListener?.({ type: 'select-tab', index: 2 }))
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('结算环境')

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull()

    act(() => bridgeListener?.({ type: 'open-switcher' }))
    expect(screen.getByRole('dialog', { name: '实例切换器' })).toBeTruthy()

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('queues interaction prompts without overwriting unreachable ones and drains stale prompts', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ssh_connecting' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ssh_connecting' })
    const { api, emitPrompt, emitConnection } = setupDesktop([a, b])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    const p1: ShellInteractionPrompt = { promptId: uuid(101), connectionId: a.profile.connectionId, kind: 'auth_secret', title: '认证请求一', detail: '密码一', phase: 'ssh_connecting', generation: a.runtime.generation }
    const p2: ShellInteractionPrompt = { promptId: uuid(102), connectionId: b.profile.connectionId, kind: 'host_key', title: '指纹请求二', detail: '指纹二', phase: 'ssh_connecting', generation: b.runtime.generation }
    const p3: ShellInteractionPrompt = { promptId: uuid(103), connectionId: a.profile.connectionId, kind: 'auth_secret', title: '认证请求三', detail: '密码三', phase: 'ssh_connecting', generation: a.runtime.generation }

    act(() => { emitPrompt(p1); emitPrompt(p2); emitPrompt(p3) })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('认证请求一')
    expect(screen.getByText('还有 2 个确认请求待处理')).toBeTruthy()
    await waitFor(() => expect(lastActiveViewId(api)).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('指纹请求二'))
    expect(screen.getByText('还有 1 个确认请求待处理')).toBeTruthy()

    // Stale prompt disappears when its connection phase moves on, revealing next queued prompt.
    const bReady = { ...b, runtime: { ...b.runtime, desiredState: 'connected' as const, phase: 'ready' as const } }
    act(() => emitConnection(bReady))
    await waitFor(() => expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('认证请求三'))

    // Failed prompt response also closes only that prompt and advances queue.
    vi.mocked(api.respondAuthPrompt).mockRejectedValueOnce(new Error('prompt_not_found'))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('alert').textContent).toContain('prompt_not_found')
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))
  })

  it('disconnects selected multiple items via disconnectMany and reports per-item failures', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ready' })
    const c = makeSnapshot(3, { name: '实验沙盒', phase: 'disconnected' })
    const { api } = setupDesktop([a, b, c])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    const disconnectButton = screen.getByRole('button', { name: '批量断开' })
    expect((disconnectButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText('选择 训练平台'))
    fireEvent.click(screen.getByLabelText('选择 结算环境'))
    expect((disconnectButton as HTMLButtonElement).disabled).toBe(false)

    vi.mocked(api.disconnectMany).mockResolvedValueOnce([
      { connectionId: a.profile.connectionId, ok: true },
      { connectionId: b.profile.connectionId, ok: false, errorCode: 'tunnel_lost' },
    ])
    fireEvent.click(disconnectButton)

    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(alert.textContent).toContain('批量断开：1/2 项失败'))
    expect(alert.textContent).toContain('结算环境：tunnel_lost')
    expect(alert.textContent).not.toContain('训练平台：')
    expect(api.disconnectMany).toHaveBeenCalledTimes(1)
    expect(api.disconnectMany).toHaveBeenCalledWith(expect.arrayContaining([a.profile.connectionId, b.profile.connectionId]))
    expect(api.disconnect).not.toHaveBeenCalled()
    expect((screen.getByLabelText('选择 训练平台') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('选择 结算环境') as HTMLInputElement).checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '关闭失败提示' }))
    expect(screen.queryByRole('alert')).toBeNull()

    vi.mocked(api.disconnectMany).mockResolvedValueOnce([{ connectionId: b.profile.connectionId, ok: true }])
    fireEvent.click(screen.getByRole('button', { name: '批量断开' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('批量断开完成'))
    expect(screen.queryByLabelText('选择 结算环境')).toBeNull()
  })

  it('confirms reconnectAll (ready + error rebuild warning) and never disconnects first; lists failures', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '失败实例', phase: 'error' })
    const { api } = setupDesktop([a, b])

    vi.mocked(window.confirm).mockReturnValueOnce(false)
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '全部重连' }))
    expect(window.confirm).toHaveBeenCalledTimes(1)
    expect(api.reconnectAll).not.toHaveBeenCalled()
    expect(api.disconnect).not.toHaveBeenCalled()
    expect(api.disconnectMany).not.toHaveBeenCalled()

    vi.mocked(api.reconnectAll).mockResolvedValueOnce([
      { connectionId: a.profile.connectionId, ok: true },
      { connectionId: b.profile.connectionId, ok: false, errorCode: 'ssh_auth_failed' },
    ])
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '全部重连' }))

    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(alert.textContent).toContain('全部重连：1/2 项失败'))
    expect(alert.textContent).toContain('失败实例：ssh_auth_failed')
    expect(alert.textContent).not.toContain('训练平台：')
    expect(window.confirm).toHaveBeenCalledTimes(2)
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('重建实例页面'))
    expect(api.reconnectAll).toHaveBeenCalledTimes(1)
    expect(api.disconnect).not.toHaveBeenCalled()
    expect(api.disconnectMany).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '关闭失败提示' }))
    vi.mocked(api.reconnectAll).mockResolvedValueOnce([])
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '全部重连' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('当前没有已打开的实例可重连'))
  })

  it('sends minimal favorite/group patches with profileRevision and recovers after stale_profile_revision', async () => {
    const a = makeSnapshot(1, { name: '训练平台', group: '开发', favorite: false, note: '初始备注', profileRevision: 4, phase: 'ready' })
    const b = makeSnapshot(2, { name: '目标实例', group: '生产', phase: 'disconnected' })
    const { api, emitConnection, getItems, replaceStoreProfile } = setupDesktop([a, b])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    // Concurrent metadata edit (keeps profileRevision) arrives before user toggles star.
    act(() => emitConnection({ ...a, profile: { ...a.profile, note: '并发备注', group: '并发组' } }))
    fireEvent.click(screen.getByRole('button', { name: '收藏 训练平台' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏 训练平台' })).toBeTruthy())

    const favPayload = must(vi.mocked(api.saveProfile).mock.calls[0]?.[0])
    expect(Object.keys(favPayload).sort()).toEqual(['connectionId', 'favorite', 'profileRevision', 'ssh'])
    expect(favPayload.profileRevision).toBe(4)
    expect(favPayload.favorite).toBe(true)

    const storedAfterFav = must(getItems().find((item) => item.profile.connectionId === a.profile.connectionId)).profile
    expect(storedAfterFav.note).toBe('并发备注')
    expect(storedAfterFav.group).toBe('并发组')
    expect(storedAfterFav.favorite).toBe(true)

    // Drag group patch is also minimal and carries profileRevision.
    const bRow = must(within(sidebarNav()).getByText('目标实例').closest<HTMLElement>('.instance-row'))
    fireEvent.dragStart(bRow)
    fireEvent.drop(screen.getByRole('group', { name: '分组 并发组' }))
    await waitFor(() => expect(api.saveProfile).toHaveBeenCalledTimes(2))
    const groupPayload = must(vi.mocked(api.saveProfile).mock.calls[1]?.[0])
    expect(Object.keys(groupPayload).sort()).toEqual(['connectionId', 'group', 'profileRevision', 'ssh'])
    expect(groupPayload.group).toBe('并发组')
    expect(groupPayload.profileRevision).toBe(b.profile.profileRevision)

    // External transport edit bumps stored profileRevision to 9 without pushing to stale renderer snapshot.
    replaceStoreProfile({ ...storedAfterFav, profileRevision: 9, ssh: { ...storedAfterFav.ssh, port: 2222 } })
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 训练平台' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('stale_profile_revision'))
    await waitFor(() => expect(vi.mocked(api.listConnections).mock.calls.length).toBeGreaterThanOrEqual(2))

    // Refresh brought fresh revision into UI; next retry succeeds with profileRevision 9.
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏 训练平台' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 训练平台' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏 训练平台' })).toBeTruthy())
    const retryPayload = must(vi.mocked(api.saveProfile).mock.calls.at(-1)?.[0])
    expect(retryPayload.profileRevision).toBe(9)
    const storedFinal = must(getItems().find((item) => item.profile.connectionId === a.profile.connectionId)).profile
    expect(storedFinal.ssh.port).toBe(2222)
    expect(storedFinal.note).toBe('并发备注')
  })

  it('ProfileForm is modal dialog with initial focus, focus trap, revision and dirty-only patch', async () => {
    const a = makeSnapshot(1, { name: '训练平台', group: '开发', favorite: true, profileRevision: 5, phase: 'ready' })
    const { api, emitConnection, getItems } = setupDesktop([a])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const formDialog = await screen.findByRole('dialog', { name: '编辑实例' })
    expect(formDialog.getAttribute('aria-modal')).toBe('true')
    const sidebarEl = document.querySelector<HTMLElement>('aside.sidebar')
    expect(isElementInert(sidebarEl)).toBe(true)

    const nameInput = screen.getByLabelText('实例名称') as HTMLInputElement
    expect(document.activeElement).toBe(nameInput)

    const closeBtn = within(formDialog).getByRole('button', { name: '关闭' })
    const submitBtn = within(formDialog).getByRole('button', { name: '保存实例' })
    submitBtn.focus()
    fireEvent.keyDown(submitBtn, { key: 'Tab' })
    expect(document.activeElement).toBe(closeBtn)
    fireEvent.keyDown(closeBtn, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submitBtn)

    // Star toggled elsewhere while form open: form submit must not carry stale favorite=true back.
    act(() => emitConnection({ ...a, profile: { ...a.profile, favorite: false } }))
    fireEvent.change(nameInput, { target: { value: '改名后' } })
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())

    const payload = must(vi.mocked(api.saveProfile).mock.calls.at(-1)?.[0])
    expect(payload.profileRevision).toBe(5)
    expect(payload.displayName).toBe('改名后')
    expect(payload).not.toHaveProperty('favorite')
    expect(payload).not.toHaveProperty('group')
    expect(payload.ssh).not.toHaveProperty('port')
    const stored = must(getItems().find((item) => item.profile.connectionId === a.profile.connectionId)).profile
    expect(stored.displayName).toBe('改名后')
    expect(stored.favorite).toBe(false)
    expect(isElementInert(sidebarEl)).toBe(false)

    // Dirty group edit in form still works.
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(screen.getByLabelText('分组'), { target: { value: '  运维  ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存实例' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
    expect(must(vi.mocked(api.saveProfile).mock.calls.at(-1)?.[0]).group).toBe('运维')
  })

  it('opens a non-active card editor without connecting or changing the current tab', async () => {
    const active = makeSnapshot(1, { name: '当前实例', phase: 'ready', viewState: 'active' })
    const other = makeSnapshot(2, { name: '后台实例', phase: 'disconnected' })
    const { api } = setupDesktop([active, other])
    render(<App />)
    await within(sidebarNav()).findByText('后台实例')

    fireEvent.click(screen.getByRole('button', { name: '管理实例 后台实例' }))
    const menu = screen.getByRole('menu', { name: '管理实例 后台实例' })
    expect(lastActiveViewId(api)).toBeNull()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '编辑实例' }))

    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '后台实例')
    expect(vi.mocked(api.connect)).not.toHaveBeenCalled()
    expect(screen.queryByRole('tab', { name: /后台实例/u })).toBeNull()
    expect(lastActiveViewId(api)).toBeNull()

    fireEvent.change(within(dialog).getByLabelText('SSH 端口'), { target: { value: '2222' } })
    expect(within(dialog).getByRole('button', { name: '保存实例' })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '保存并重连' })).toBeNull()
  })

  it('groups basic and connection fields and warns only before an active transport rebuild', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })

    expect(within(dialog).getByText('基本信息')).toBeTruthy()
    expect(within(dialog).getByText('连接配置')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '保存实例' })).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '仅修改名称' } })
    expect(within(dialog).getByRole('button', { name: '保存实例' })).toBeTruthy()
    expect(within(dialog).queryByText(/保存后将重建本地连接和页面/u)).toBeNull()

    fireEvent.change(within(dialog).getByLabelText('SSH 端口'), { target: { value: '2222' } })
    expect(within(dialog).getByRole('button', { name: '保存并重连' })).toBeTruthy()
    expect(within(dialog).getByText(/保存后将重建本地连接和页面/u).textContent).toContain('远端 DSH 与 Agent 会继续运行')
  })

  it('previews and saves color as metadata without reconnecting or reloading the page', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api, getItems } = setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })

    // Legacy default purple resolves to DSH blue without being rewritten on open.
    expect(within(dialog).getByRole('radio', { name: 'DSH 蓝' }).getAttribute('aria-checked')).toBe('true')
    const blue = within(dialog).getByRole('radio', { name: 'DSH 蓝' })
    blue.focus()
    fireEvent.keyDown(blue, { key: 'ArrowRight' })
    expect(within(dialog).getByRole('radio', { name: '青色' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(dialog).getByRole('radio', { name: '青绿色' }))

    const preview = within(dialog).getByRole('group', { name: '实例颜色预览' })
    expect(preview.querySelector<HTMLElement>('.instance-dot')?.style.backgroundColor).toBe('rgb(42, 157, 143)')
    expect(preview.querySelector<HTMLElement>('.instance-avatar')?.style.color).toBe('rgb(15, 17, 21)')
    expect(within(dialog).getByRole('button', { name: '保存实例' })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '保存并重连' })).toBeNull()
    expect(within(dialog).queryByText(/保存后将重建本地连接和页面/u)).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
    const payload = must(vi.mocked(api.saveProfile).mock.calls.at(-1)?.[0])
    expect(Object.keys(payload).sort()).toEqual(['color', 'connectionId', 'profileRevision', 'ssh'])
    expect(payload.color).toBe('#2A9D8F')
    expect(must(getItems().find((item) => item.profile.connectionId === active.profile.connectionId)).profile.color).toBe('#2A9D8F')
    expect(api.connect).not.toHaveBeenCalled()
    expect(api.disconnect).not.toHaveBeenCalled()
    expect(api.reloadView).not.toHaveBeenCalled()
  })

  it('validates custom hex without losing drafts and protects invalid color edits on cancel', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    const hex = within(dialog).getByLabelText('自定义色值')

    fireEvent.change(hex, { target: { value: '#B84A50' } })
    const preview = within(dialog).getByRole('group', { name: '实例颜色预览' })
    expect(preview.querySelector<HTMLElement>('.instance-dot')?.style.backgroundColor).toBe('rgb(184, 74, 80)')
    expect(preview.querySelector<HTMLElement>('.instance-avatar')?.style.color).toBe('rgb(255, 255, 255)')
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '保留的颜色草稿' } })
    fireEvent.change(hex, { target: { value: '#bad' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', '请输入 6 位十六进制颜色，例如 #4176E6')
    expect(api.saveProfile).not.toHaveBeenCalled()
    expect(hex).toHaveProperty('value', '#bad')
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '保留的颜色草稿')

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    const confirm = await screen.findByRole('alertdialog', { name: '放弃未保存的修改' })
    fireEvent.click(within(confirm).getByRole('button', { name: '继续编辑' }))
    expect(hex).toHaveProperty('value', '#bad')
    fireEvent.change(hex, { target: { value: '#C65D2E' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
    const payload = must(vi.mocked(api.saveProfile).mock.calls.at(-1)?.[0])
    expect(payload.color).toBe('#C65D2E')
    expect(payload.displayName).toBe('保留的颜色草稿')
    expect(api.reloadView).not.toHaveBeenCalled()
  })

  it('protects unsaved edits across cancel and Escape until the user explicitly discards them', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '未保存名称' } })

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    const confirm = await screen.findByRole('alertdialog', { name: '放弃未保存的修改' })
    fireEvent.click(within(confirm).getByRole('button', { name: '继续编辑' }))
    expect(screen.queryByRole('alertdialog', { name: '放弃未保存的修改' })).toBeNull()
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '未保存名称')

    fireEvent.keyDown(window, { key: 'Escape' })
    await screen.findByRole('alertdialog', { name: '放弃未保存的修改' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: '放弃未保存的修改' })).toBeNull())
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '未保存名称')

    fireEvent.keyDown(window, { key: 'Escape' })
    const thirdConfirm = await screen.findByRole('alertdialog', { name: '放弃未保存的修改' })
    fireEvent.click(within(thirdConfirm).getByRole('button', { name: '放弃修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
  })

  it('does not treat clearing an initially empty group or note as an unsaved change', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    for (const label of ['分组', '备注']) {
      const input = within(dialog).getByLabelText(label)
      fireEvent.change(input, { target: { value: '临时内容' } })
      fireEvent.change(input, { target: { value: '' } })
    }
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
    expect(screen.queryByRole('alertdialog', { name: '放弃未保存的修改' })).toBeNull()
  })

  it('does not warn about reconnect while the edited instance is disconnecting', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'disconnecting' })
    setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '管理实例 训练平台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑实例' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(within(dialog).getByLabelText('SSH 端口'), { target: { value: '2222' } })
    expect(within(dialog).getByRole('button', { name: '保存实例' })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '保存并重连' })).toBeNull()
  })

  it('keeps a pending save and its draft open when global Escape is pressed while busy', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const { api } = setupDesktop([active])
    let resolveSave!: (profile: ConnectionProfileV1) => void
    vi.mocked(api.saveProfile).mockImplementationOnce(async () => new Promise((resolve) => { resolveSave = resolve }))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '保存中的草稿' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: '编辑实例' })).toBeTruthy()
    expect(screen.getByLabelText('实例名称')).toHaveProperty('value', '保存中的草稿')
    expect(screen.queryByRole('alertdialog', { name: '放弃未保存的修改' })).toBeNull()
    resolveSave(active.profile)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
  })

  it('preserves a stale draft and reloads the latest revision only on explicit confirmation', async () => {
    const active = makeSnapshot(1, { name: '训练平台', profileRevision: 5, phase: 'ready', viewState: 'active' })
    const { api, replaceStoreProfile } = setupDesktop([active])
    vi.mocked(api.saveProfile).mockRejectedValueOnce(new Error('stale_profile_revision'))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '本地草稿' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('当前修改已保留'))
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '本地草稿')
    expect(within(dialog).queryByText(/stale_profile_revision/u)).toBeNull()
    replaceStoreProfile({ ...active.profile, displayName: '其他窗口最新名称', updatedAt: '2027-01-01T00:00:00.000Z' })
    fireEvent.click(within(dialog).getByRole('button', { name: '加载最新配置（放弃当前草稿）' }))

    await waitFor(() => expect(screen.getByLabelText('实例名称')).toHaveProperty('value', '其他窗口最新名称'))
    expect(screen.getByRole('dialog', { name: '编辑实例' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /加载最新配置/u })).toBeNull()
    expect(vi.mocked(api.listConnections).mock.calls.length).toBeGreaterThan(1)
  })

  it('keeps the stale draft and explains when the edited instance disappears during reload', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const { api } = setupDesktop([active])
    vi.mocked(api.saveProfile).mockRejectedValueOnce(new Error('stale_profile_revision'))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.change(within(dialog).getByLabelText('实例名称'), { target: { value: '保留草稿' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))
    await within(dialog).findByRole('alert')
    vi.mocked(api.listConnections).mockResolvedValue([])
    fireEvent.click(within(dialog).getByRole('button', { name: '加载最新配置（放弃当前草稿）' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('该实例已不存在，当前修改仍保留'))
    expect(within(dialog).getByLabelText('实例名称')).toHaveProperty('value', '保留草稿')
    expect(screen.getByRole('dialog', { name: '编辑实例' })).toBeTruthy()
  })

  it.each([
    ['local_port_unavailable', '固定本地端口已被其他实例占用'],
    ['local_file_reference_required', '通过系统文件选择器重新授权'],
    ['profile_save_failed', '当前修改已保留，请重试'],
  ])('presents an actionable save error for %s without exposing the raw code', async (code, copy) => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active])
    vi.mocked(api.saveProfile).mockRejectedValueOnce(new Error(code))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑实例' })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存实例' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', expect.stringContaining(copy))
    expect(within(dialog).queryByText(new RegExp(code, 'u'))).toBeNull()
    expect(screen.getByRole('dialog', { name: '编辑实例' })).toBeTruthy()
  })

  it('opens instance management from the persistent topbar while the remote view is active', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    fireEvent.click(screen.getByTitle('编辑或删除当前实例'))
    const menu = screen.getByRole('menu', { name: '管理实例 训练平台' })
    expect(lastActiveViewId(api)).toBeNull()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '编辑实例' }))
    expect(await screen.findByRole('dialog', { name: '编辑实例' })).toBeTruthy()
    expect(lastActiveViewId(api)).toBeNull()
  })

  it('supports card context menu, menu keyboard navigation and Escape', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    setupDesktop([active])
    render(<App />)
    const item = await within(sidebarNav()).findByRole('button', { name: /^训练平台/u })

    fireEvent.contextMenu(item, { clientX: 80, clientY: 120 })
    const menu = screen.getByRole('menu', { name: '管理实例 训练平台' })
    const reload = within(menu).getByRole('menuitem', { name: '重新加载页面' })
    const edit = within(menu).getByRole('menuitem', { name: '编辑实例' })
    const remove = within(menu).getByRole('menuitem', { name: '删除实例' })
    expect(document.activeElement).toBe(reload)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(edit)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(remove)
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(edit)
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '管理实例 训练平台' })).toBeNull()
  })

  it('deletes through the named confirmation dialog and removes the instance and tab', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const other = makeSnapshot(2, { name: '保留实例', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active, other])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    const cardAction = must(screen.getAllByRole('button', { name: '管理实例 训练平台' })
      .find((element) => element.title === '编辑或删除实例'))
    fireEvent.click(cardAction)
    fireEvent.click(screen.getByRole('menuitem', { name: '删除实例' }))
    const dialog = screen.getByRole('dialog', { name: '删除实例 训练平台' })
    expect(dialog.textContent).toContain('不会停止远端 DSH 或 Agent')
    expect(lastActiveViewId(api)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除实例' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除实例 训练平台' })).toBeNull())
    expect(vi.mocked(api.deleteProfile)).toHaveBeenCalledWith(active.profile.connectionId)
    expect(screen.queryByText('训练平台')).toBeNull()
    expect(screen.getAllByText('保留实例').length).toBeGreaterThan(0)
    expect(vi.mocked(api.deleteProfile)).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['profile_disconnect_failed', '实例配置和 Web 数据仍保留'],
    ['profile_web_data_clear_failed', '本地 Web 数据未清除，实例配置仍保留'],
    ['profile_store_delete_failed', '本地 Web 数据已清除，但实例配置删除失败'],
  ])('keeps the deletion dialog open with stage-specific feedback for %s', async (code, copy) => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active])
    vi.mocked(api.deleteProfile).mockRejectedValueOnce(new Error(code))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')

    fireEvent.click(screen.getByTitle('编辑或删除当前实例'))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除实例' }))
    const dialog = screen.getByRole('dialog', { name: '删除实例 训练平台' })
    fireEvent.click(within(dialog).getByRole('button', { name: '删除实例' }))

    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', expect.stringContaining(copy))
    expect(within(dialog).getByRole('button', { name: '删除实例' })).toHaveProperty('disabled', false)
    expect(screen.getByRole('dialog', { name: '删除实例 训练平台' })).toBeTruthy()
  })

  it('keeps instance menus mounted but hidden and inert behind a security prompt', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { emitPrompt } = setupDesktop([active])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByTitle('编辑或删除当前实例'))
    const menu = screen.getByRole('menu', { name: '管理实例 训练平台' })

    act(() => emitPrompt(makePrompt(90, 1, 1, 'ready', 'host_key')))

    expect(await screen.findByRole('dialog', { name: '确认请求 90' })).toBeTruthy()
    const layer = menu.closest('.modal-layer')
    expect(layer?.hasAttribute('hidden')).toBe(true)
    expect(isElementInert(layer instanceof HTMLElement ? layer : null)).toBe(true)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('closes and refreshes when deletion reports that the profile no longer exists', async () => {
    const active = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const { api } = setupDesktop([active])
    vi.mocked(api.deleteProfile).mockRejectedValueOnce(new Error('profile_not_found'))
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    fireEvent.click(screen.getByTitle('编辑或删除当前实例'))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除实例' }))
    const dialog = screen.getByRole('dialog', { name: '删除实例 训练平台' })
    fireEvent.click(within(dialog).getByRole('button', { name: '删除实例' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除实例 训练平台' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(vi.mocked(api.listConnections).mock.calls.length).toBeGreaterThan(1)
  })

  it('cleans prompt queue by generation even when phase stays identical and ignores late older prompts', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ssh_connecting', generation: 5 })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ssh_connecting', generation: 2 })
    const { emitPrompt, emitConnection } = setupDesktop([a, b])
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    const currentA = { ...makePrompt(30, 1, 5, 'ssh_connecting'), title: 'A当前代确认' }
    const lateOldA = { ...makePrompt(31, 1, 4, 'ssh_connecting'), title: 'A旧代迟到确认' }
    const promptB = { ...makePrompt(32, 2, 2, 'ssh_connecting'), title: 'B连接确认' }

    act(() => { emitPrompt(currentA); emitPrompt(lateOldA); emitPrompt(promptB) })
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('A当前代确认')
    expect(screen.getByText('还有 1 个确认请求待处理')).toBeTruthy()
    expect(screen.queryByText('A旧代迟到确认')).toBeNull()

    // New attempt on A starts at generation 6 while phase remains ssh_connecting -> A's gen 5 prompt dropped,
    // B's unrelated prompt survives and becomes head.
    act(() => emitConnection({ ...a, runtime: { ...a.runtime, generation: 6 } }))
    await waitFor(() => expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('B连接确认'))
    expect(screen.queryByText(/还有 \d+ 个确认请求待处理/u)).toBeNull()
  })

  it('restores pending prompts via listInteractionPrompts on mount and merges live push race without duplicates', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ssh_connecting', generation: 5 })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ssh_connecting', generation: 1 })

    // Simple mount restore.
    const restored1 = { ...makePrompt(40, 1, 5, 'ssh_connecting'), title: '重载恢复一' }
    const restored2 = { ...makePrompt(41, 2, 1, 'ssh_connecting'), title: '重载恢复二' }
    const first = setupDesktop([a, b], [restored1, restored2])
    const firstView = render(<App />)
    await screen.findByRole('dialog', { name: '重载恢复一' })
    expect(screen.getByText('还有 1 个确认请求待处理')).toBeTruthy()
    expect(first.api.listInteractionPrompts).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(lastActiveViewId(first.api)).toBeNull())
    firstView.unmount()

    // Race: live push arrives while listInteractionPrompts is still in flight.
    const second = setupDesktop([a, b])
    let resolveFetch: (value: ShellInteractionPrompt[]) => void = () => undefined
    const deferred = new Promise<ShellInteractionPrompt[]>((resolve) => { resolveFetch = resolve })
    vi.mocked(second.api.listInteractionPrompts).mockReturnValueOnce(deferred)
    render(<App />)
    await within(sidebarNav()).findByText('结算环境')

    const live = { ...makePrompt(42, 1, 5, 'ssh_connecting'), title: '实时队首' }
    act(() => second.emitPrompt(live))
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('实时队首')

    const olderFromFetch = makePrompt(43, 1, 4, 'ssh_connecting')
    const otherFromFetch = { ...makePrompt(44, 2, 1, 'ssh_connecting'), title: '查询补回的二号' }
    await act(async () => {
      resolveFetch([{ ...live, detail: 'fetch-duplicate' }, olderFromFetch, otherFromFetch])
      await deferred
    })

    // Head prompt stays live (not swapped), older generation dropped, duplicate promptId merged.
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('实时队首')
    expect(screen.getByText('还有 1 个确认请求待处理')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('查询补回的二号'))
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('supports global Escape in bridge mode, switcher combobox ARIA, no dual modal and prompt precedence', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'disconnected' })
    const { api, emitPrompt } = setupDesktop([a, b])
    let bridgeListener: ((command: ShellCommand) => void) | undefined
    const onShellCommand = vi.fn((listener: (command: ShellCommand) => void) => {
      bridgeListener = listener
      return () => undefined
    })
    Object.assign(api, { onShellCommand })

    const { container } = render(<App />)
    await within(sidebarNav()).findByText('结算环境')
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))

    act(() => bridgeListener?.({ type: 'open-switcher' }))
    await screen.findByRole('dialog', { name: '实例切换器' })
    const combobox = screen.getByRole('combobox', { name: '切换器搜索' })
    expect(combobox.getAttribute('aria-expanded')).toBe('true')
    expect(combobox.getAttribute('aria-autocomplete')).toBe('list')
    expect(combobox.getAttribute('aria-controls')).toBe('switcher-listbox')
    expect(screen.getByRole('listbox').id).toBe('switcher-listbox')
    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options).toHaveLength(2)
    const activeOption = must(options.find((option) => option.getAttribute('aria-selected') === 'true'))
    expect(combobox.getAttribute('aria-activedescendant')).toBe(activeOption.id)
    expect(activeOption.id).toBe(`switcher-option-${a.profile.connectionId}`)

    fireEvent.keyDown(combobox, { key: 'ArrowDown' })
    expect(combobox.getAttribute('aria-activedescendant')).toBe(`switcher-option-${b.profile.connectionId}`)

    // Global Escape closes switcher even with production bridge present (and bridge subscribed once).
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull())
    expect(onShellCommand).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))

    // Open editing form; switcher command while editing is blocked (no dual modal).
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    await screen.findByRole('dialog', { name: '编辑实例' })
    act(() => bridgeListener?.({ type: 'open-switcher' }))
    expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    // Draft inside form is preserved while security prompt takes precedence, with only one visible dialog.
    const nameInput = screen.getByLabelText('实例名称') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '未保存草稿名称' } })
    const securityPrompt = makePrompt(50, 1, a.runtime.generation, 'ssh_connecting', 'auth_secret')
    act(() => emitPrompt(securityPrompt))
    await screen.findByRole('dialog', { name: securityPrompt.title })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const formInput = must(container.querySelector('form.profile-form input') ?? undefined) as HTMLInputElement
    expect(formInput.value).toBe('未保存草稿名称')
    expect(formInput.closest('[hidden]')).not.toBeNull()

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.getByRole('dialog', { name: securityPrompt.title })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await screen.findByRole('dialog', { name: '编辑实例' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect((screen.getByLabelText('实例名称') as HTMLInputElement).value).toBe('未保存草稿名称')

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    const discard = await screen.findByRole('alertdialog', { name: '放弃未保存的修改' })
    fireEvent.click(within(discard).getByRole('button', { name: '放弃修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(isElementInert(document.querySelector<HTMLElement>('aside.sidebar'))).toBe(false)
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))
  })

  it('covers SshConfigDialog and ProfileTransferDialog in overlayOpen and keeps hibernation UI intact', async () => {
    const a = makeSnapshot(1, { name: '训练平台', phase: 'ready', viewState: 'active' })
    const b = makeSnapshot(2, { name: '结算环境', phase: 'ready', viewState: 'hibernated' })
    const { api } = setupDesktop([a, b])
    render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    expect(screen.getByRole('button', { name: '休眠页面' })).toBeTruthy()

    let resolveSshSelect!: (value: { canceled: true }) => void
    const pendingSshSelect = new Promise<{ canceled: true }>((resolve) => { resolveSshSelect = resolve })
    vi.mocked(api.selectSshConfigHosts).mockReturnValueOnce(pendingSshSelect)
    fireEvent.click(screen.getByRole('button', { name: '添加或导入 DSH' }))
    fireEvent.click(screen.getByRole('button', { name: '导入 SSH Config' }))
    await screen.findByRole('dialog', { name: '导入 SSH Config' })
    await waitFor(() => expect(lastActiveViewId(api)).toBeNull())
    // Busy file picker: Escape does not dismiss dialog; resolving cancel closes it via its own onCancel path.
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('dialog', { name: '导入 SSH Config' })).not.toBeNull()
    resolveSshSelect({ canceled: true })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入 SSH Config' })).toBeNull())
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))

    let resolvePreview!: (value: unknown) => void
    const deferredPreview = new Promise<unknown>((resolve) => { resolvePreview = resolve })
    vi.mocked(api.previewConnectionProfileImport).mockReturnValueOnce(
      deferredPreview as ReturnType<typeof api.previewConnectionProfileImport>,
    )
    fireEvent.click(screen.getByRole('button', { name: '添加或导入 DSH' }))
    fireEvent.click(screen.getByRole('button', { name: '导入配置包' }))
    await screen.findByRole('dialog', { name: '导入配置包' })
    await waitFor(() => expect(lastActiveViewId(api)).toBeNull())
    // While busy (preview pending), global Escape must NOT close the import dialog.
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('dialog', { name: '导入配置包' })).not.toBeNull()
    // Once preview settles (not busy), Escape closes normally and restores active view.
    resolvePreview({
      canceled: false,
      importToken: 'import-token-1',
      envelope: {
        format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: NOW,
        profiles: [{
          connectionId: a.profile.connectionId, displayName: a.profile.displayName, color: a.profile.color, favorite: false,
          ssh: { target: a.profile.ssh.target, port: 22, authMethod: 'agent' },
          remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: a.profile.local.port },
          reconnect: { enabled: true, maxAttempts: 5 },
        }],
      },
      preview: {
        format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: NOW, profileCount: 1,
        sourceFingerprint: 'fp', baseline: [],
        items: [{
          index: 0, connectionId: a.profile.connectionId, categories: ['sameId'], isNew: false, isSameId: true,
          sameAddress: false, portConflict: false, sameAddressMatches: [], portConflictConnectionIds: [],
          allowedDecisions: ['skip'], defaultDecision: 'skip', requiresDecision: false,
        }],
      },
      requiredReferences: [],
      osPortConflicts: [],
      clearedLocalReferences: [],
    })
    await waitFor(() => {
      const dialog = screen.getByRole('dialog', { name: '导入配置包' })
      const closeButton = within(dialog).getByRole('button', { name: '关闭' }) as HTMLButtonElement
      expect(closeButton.disabled).toBe(false)
    })
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入配置包' })).toBeNull())
    await waitFor(() => expect(lastActiveViewId(api)).toBe(a.profile.connectionId))
  })

  it('never nests buttons inside buttons in catalog, tabs, switcher and forms', async () => {
    const a = makeSnapshot(1, { name: '训练平台', group: '开发', favorite: true, phase: 'ready' })
    const b = makeSnapshot(2, { name: '结算环境', group: '生产', phase: 'disconnected' })
    setupDesktop([a, b])
    const { container } = render(<App />)
    await within(sidebarNav()).findByText('训练平台')
    expect(container.querySelectorAll('button button')).toHaveLength(0)

    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true })
    await screen.findByRole('dialog', { name: '实例切换器' })
    expect(container.querySelectorAll('button button')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: '关闭切换器' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '实例切换器' })).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    await screen.findByLabelText('编辑实例')
    expect(container.querySelectorAll('button button')).toHaveLength(0)
  })
})
