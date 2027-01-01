// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App.js'
import type { ConnectionPhase, DesiredState, RuntimeConnection, ViewState } from '../../src/shared/connection.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'
import type { DesktopShellApi, ShellCommand, ShellConnectionSnapshot, ShellWindowContextInfo, WorkspaceCommand } from '../../src/shared/shell-contract.js'

const NOW = '2026-12-31T12:00:00.000Z'
const CONN_A = '123e4567-e89b-42d3-a456-4266141700a1'
const CONN_B = '123e4567-e89b-42d3-a456-4266141700b2'

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function makeProfile(n: 1 | 2, name: string): ConnectionProfileV1 {
  const connectionId = n === 1 ? CONN_A : CONN_B
  return {
    connectionId,
    profileRevision: 1,
    displayName: name,
    color: n === 1 ? '#928BFF' : '#5AC8FA',
    favorite: false,
    ssh: { target: `host${n}.invalid`, port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: 26000 + n },
    partitionKey: `persist:dshc-instance-${connectionId}`,
    reconnect: { enabled: true, maxAttempts: 5 },
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makeSnapshot(profile: ConnectionProfileV1, phase: ConnectionPhase, viewState: ViewState = 'none'): ShellConnectionSnapshot {
  const desiredState: DesiredState = phase === 'disconnected' ? 'disconnected' : 'connected'
  const runtime: RuntimeConnection = {
    connectionId: profile.connectionId,
    profileRevision: 1,
    generation: 1,
    attemptId: 'attempt-1',
    desiredState,
    phase,
    localOrigin: `http://127.0.0.1:${profile.local.port}`,
    viewState,
    retryCount: 0,
  }
  if (phase !== 'disconnected' && phase !== 'disconnecting' && phase !== 'error') {
    runtime.listener = { owner: 'electron-main', activeChannels: 0 }
  }
  if (phase === 'ready' || phase === 'degraded' || phase === 'web_checking') {
    runtime.tunnel = { masterPid: 4242, controlPath: `/tmp/dshc-mw-${profile.local.port}.sock`, startedAt: NOW }
  }
  if (viewState === 'active') runtime.webContentsId = 501
  return { profile, runtime }
}

function setupWindowApp(windowContext: ShellWindowContextInfo | undefined, items: ShellConnectionSnapshot[]) {
  let commandListener: ((command: ShellCommand) => void) | undefined
  let workspaceListener: ((command: WorkspaceCommand) => void) | undefined
  const openWindow = vi.fn(async () => 999)
  const api = {
    listConnections: vi.fn(async () => items),
    listInteractionPrompts: vi.fn(async () => []),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    disconnectMany: vi.fn(async () => []),
    reconnectMany: vi.fn(async () => []),
    reconnectAll: vi.fn(async () => []),
    setActiveView: vi.fn(async () => undefined),
    closeInstanceView: vi.fn(async () => undefined),
    reloadView: vi.fn(async () => undefined),
    hibernateView: vi.fn(async () => undefined),
    wakeView: vi.fn(async () => undefined),
    getAutoHibernationTimeout: vi.fn(async () => 0),
    setAutoHibernationTimeout: vi.fn(async (value: number) => value),
    saveProfile: vi.fn(),
    deleteProfile: vi.fn(async () => undefined),
    clearWebData: vi.fn(async () => undefined),
    respondHostKey: vi.fn(async () => undefined),
    respondAuthPrompt: vi.fn(async () => undefined),
    exportDiagnostics: vi.fn(),
    onConnectionChanged: vi.fn(() => () => undefined),
    onInteractionRequired: vi.fn(() => () => undefined),
    onShellCommand: vi.fn((listener: (command: ShellCommand) => void) => {
      commandListener = listener
      return () => { commandListener = undefined }
    }),
    onWorkspaceCommand: vi.fn((listener: (command: WorkspaceCommand) => void) => {
      workspaceListener = listener
      return () => { workspaceListener = undefined }
    }),
    ...(windowContext !== undefined ? { getWindowContext: vi.fn(async () => windowContext) } : {}),
    openWindow,
  } as unknown as DesktopShellApi
  window.dshcDesktop = api
  return {
    api,
    openWindow,
    emitCommand: (command: ShellCommand) => { commandListener?.(command) },
    emitWorkspace: (command: WorkspaceCommand) => { workspaceListener?.(command) },
  }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver)
  window.confirm = vi.fn(() => true)
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete window.dshcDesktop
})

describe('App multi-window identity and owner-redirect commands', () => {
  it('uses explicit initialConnectionId from getWindowContext instead of borrowing first open instance', async () => {
    const a = makeSnapshot(makeProfile(1, '主窗实例A'), 'ready', 'active')
    const b = makeSnapshot(makeProfile(2, '新窗目标B'), 'disconnected')
    const { api } = setupWindowApp({ windowId: 2, initialConnectionId: b.profile.connectionId, autoSelectOpen: false }, [a, b])
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('新窗目标B'))
    expect(api.setActiveView).toHaveBeenCalled()
    await waitFor(() => {
      const calls = (api.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.at(-1)?.[0]).toBe(b.profile.connectionId)
    })
  })

  it('keeps clean non-instance state for new window with no initialConnectionId and autoSelectOpen=false', async () => {
    const a = makeSnapshot(makeProfile(1, '已在主窗打开的A'), 'ready', 'active')
    setupWindowApp({ windowId: 3, initialConnectionId: null, autoSelectOpen: false }, [a])
    render(<App />)
    await waitFor(() => expect(screen.getByText('连接你的 DSH')).toBeTruthy())
    await waitFor(() => {
      const calls = (window.dshcDesktop?.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.at(-1)?.[0]).toBeNull()
    })
    // Does not render instance identity header belonging to window 1 (no instance dot in topbar identity).
    expect(document.querySelector('.topbar-identity .instance-dot')).toBeNull()
    expect(document.querySelector('.topbar-identity h1')?.textContent).toBe('连接你的 DSH')
  })

  it('preserves legacy first-open fallback when getWindowContext is absent (single window mocks)', async () => {
    const a = makeSnapshot(makeProfile(1, '旧兼容A'), 'ready', 'active')
    setupWindowApp(undefined, [a])
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('旧兼容A'))
  })

  it('handles Main clear-active and activate-instance commands with guarded clear semantics', async () => {
    const a = makeSnapshot(makeProfile(1, '主窗A'), 'ready', 'active')
    const b = makeSnapshot(makeProfile(2, '本窗B'), 'ready', 'active')
    const { api, emitCommand } = setupWindowApp(
      { windowId: 2, initialConnectionId: b.profile.connectionId, autoSelectOpen: false },
      [a, b],
    )
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('本窗B'))

    // Unrelated clear-active for another instance does not wipe current selection.
    act(() => emitCommand({ type: 'clear-active', connectionId: a.profile.connectionId }))
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('本窗B')

    // Redirect clear-active for the requested instance clears identity and layout view.
    act(() => emitCommand({ type: 'clear-active', connectionId: b.profile.connectionId }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('连接你的 DSH'))
    await waitFor(() => {
      const calls = (api.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.at(-1)?.[0]).toBeNull()
    })

    // Main activate-instance (e.g. owner window instructed to display an instance) selects it.
    act(() => emitCommand({ type: 'activate-instance', connectionId: a.profile.connectionId }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('主窗A'))
  })

  it('sends preserveIdentity while modal overlays selected instance and exposes topbar openWindow button', async () => {
    const b = makeSnapshot(makeProfile(2, '带弹窗实例'), 'ready', 'active')
    const { api, openWindow } = setupWindowApp(
      { windowId: 1, initialConnectionId: b.profile.connectionId, autoSelectOpen: true },
      [b],
    )
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('带弹窗实例'))

    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    await screen.findByRole('dialog')
    await waitFor(() => {
      const calls = (api.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      const last = calls.at(-1)
      expect(last?.[0]).toBeNull()
      expect(last?.[2]).toEqual({ preserveIdentity: true })
    })

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      const calls = (api.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.at(-1)?.[0]).toBe(b.profile.connectionId)
    })

    fireEvent.click(screen.getByRole('button', { name: '新建窗口' }))
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith(null))
  })

  it('restores persisted tab order in the main auto-select window without auto-connecting', async () => {
    const a = makeSnapshot(makeProfile(1, '持久化A'), 'disconnected')
    const b = makeSnapshot(makeProfile(2, '持久化B'), 'disconnected')
    window.localStorage.setItem('dshc.desktop.workspace-ui.v1', JSON.stringify({
      openTabs: [b.profile.connectionId, a.profile.connectionId],
      activeTabId: b.profile.connectionId,
      sidebarMode: 'expanded',
      writerSession: 'previous-page-load',
    }))
    const { api } = setupWindowApp(
      { windowId: 1, initialConnectionId: null, autoSelectOpen: true },
      [a, b],
    )
    render(<App />)

    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('持久化B'))
    const tabs = await screen.findAllByRole('tab')
    expect(tabs).toHaveLength(2)
    expect(tabs[0]?.textContent).toContain('持久化B')
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.textContent).toContain('持久化A')
    expect(api.connect).not.toHaveBeenCalled()
  })

  it('publishes the newly selected native view when a command changes tabs in immersive mode', async () => {
    const a = makeSnapshot(makeProfile(1, '沉浸A'), 'ready', 'active')
    const b = makeSnapshot(makeProfile(2, '沉浸B'), 'ready', 'active')
    const { api, emitCommand } = setupWindowApp(
      { windowId: 1, initialConnectionId: b.profile.connectionId, autoSelectOpen: true },
      [a, b],
    )
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('沉浸B'))

    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    await screen.findByRole('button', { name: '退出沉浸' })
    act(() => emitCommand({ type: 'next-tab' }))

    await waitFor(() => expect(document.querySelector('.immersive-instance')?.textContent).toBe('沉浸A'))
    await waitFor(() => {
      const calls = (api.setActiveView as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.at(-1)?.[0]).toBe(a.profile.connectionId)
    })
  })

  it('removes a deleted profile, its tab and stale editor when another window broadcasts deletion', async () => {
    const a = makeSnapshot(makeProfile(1, '待删除A'), 'ready', 'active')
    const b = makeSnapshot(makeProfile(2, '保留B'), 'ready', 'active')
    const { emitWorkspace } = setupWindowApp(
      { windowId: 2, initialConnectionId: a.profile.connectionId, autoSelectOpen: true },
      [a, b],
    )
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('待删除A'))
    fireEvent.click(screen.getByTitle('编辑或删除当前实例'))
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑实例' }))
    await screen.findByRole('dialog', { name: '编辑实例' })

    act(() => emitWorkspace({ type: 'profile-deleted', connectionId: a.profile.connectionId }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑实例' })).toBeNull())
    expect(screen.queryByText('待删除A')).toBeNull()
    expect(screen.queryByRole('tab', { name: /待删除A/u })).toBeNull()
    expect(screen.getAllByText('保留B').length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('连接你的 DSH')
  })
})
