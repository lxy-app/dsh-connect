// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App.js'
import type { ShellConnectionSnapshot, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'
import type { DesktopShellApi } from '../../src/shared/shell-contract.js'

const A = '00000000-0000-4000-8000-000000000001'
const B = '00000000-0000-4000-8000-000000000002'
const C = '00000000-0000-4000-8000-000000000003'

function snapshot(connectionId: string, displayName: string, phase: ShellConnectionSnapshot['runtime']['phase'] = 'ready'): ShellConnectionSnapshot {
  const localPort = 41000 + Number(connectionId.at(-1))
  return {
    profile: {
      connectionId,
      profileRevision: 1,
      displayName,
      color: '#928bff',
      favorite: false,
      ssh: { target: `${displayName.toLowerCase()}.example.com`, port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: 3080 },
      local: { host: '127.0.0.1', port: localPort },
      partitionKey: `persist:dshc-instance-${connectionId}`,
      reconnect: { enabled: true, maxAttempts: 5 },
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
    },
    runtime: {
      connectionId,
      profileRevision: 1,
      generation: 1,
      attemptId: `attempt-${displayName}`,
      desiredState: phase === 'disconnected' ? 'disconnected' : 'connected',
      phase,
      localOrigin: `http://127.0.0.1:${localPort}`,
      retryCount: 0,
      viewState: 'none',
    },
  }
}

interface Harness {
  api: DesktopShellApi
  connect: ReturnType<typeof vi.fn>
  closeInstanceView: ReturnType<typeof vi.fn>
  reloadView: ReturnType<typeof vi.fn>
  setPresentation: ReturnType<typeof vi.fn>
  focusedViews: string[]
  emitConnection(snapshot: ShellConnectionSnapshot): void
  emitPrompt(prompt: ShellInteractionPrompt): void
}

function installApi(items: ShellConnectionSnapshot[]): Harness {
  let connectionListener: ((snapshot: ShellConnectionSnapshot) => void) | undefined
  let promptListener: ((prompt: ShellInteractionPrompt) => void) | undefined
  const connect = vi.fn().mockResolvedValue(undefined)
  const closeInstanceView = vi.fn().mockResolvedValue(undefined)
  const reloadView = vi.fn().mockResolvedValue(undefined)
  const setPresentation = vi.fn((state) => Promise.resolve(state))
  let activeViewId: string | null = null
  const focusedViews: string[] = []
  const api = {
    listConnections: vi.fn().mockResolvedValue(items),
    connect,
    disconnect: vi.fn().mockResolvedValue(undefined),
    setActiveView: vi.fn((connectionId: string | null) => {
      activeViewId = connectionId
      return Promise.resolve()
    }),
    focusView: vi.fn((connectionId: string) => {
      if (connectionId === activeViewId) focusedViews.push(connectionId)
      return Promise.resolve()
    }),
    closeInstanceView,
    reloadView,
    setPresentation,
    saveProfile: vi.fn(),
    deleteProfile: vi.fn(),
    clearWebData: vi.fn(),
    testConnection: vi.fn(),
    respondHostKey: vi.fn().mockResolvedValue(undefined),
    respondAuthPrompt: vi.fn().mockResolvedValue(undefined),
    exportDiagnostics: vi.fn(),
    onConnectionChanged: vi.fn((listener: (value: ShellConnectionSnapshot) => void) => {
      connectionListener = listener
      return () => { connectionListener = undefined }
    }),
    onInteractionRequired: vi.fn((listener: (value: ShellInteractionPrompt) => void) => {
      promptListener = listener
      return () => { promptListener = undefined }
    }),
    onWorkspaceCommand: vi.fn(() => () => undefined),
  } as unknown as DesktopShellApi
  window.dshcDesktop = api
  return {
    api,
    connect,
    closeInstanceView,
    reloadView,
    setPresentation,
    focusedViews,
    emitConnection: (value) => connectionListener?.(value),
    emitPrompt: (value) => promptListener?.(value),
  }
}

function restoreTabs(openTabs: string[], activeTabId: string, sidebarMode: 'expanded' | 'rail' = 'expanded'): void {
  window.localStorage.setItem('dshc.desktop.workspace-ui.v1', JSON.stringify({ openTabs, activeTabId, sidebarMode }))
}

beforeEach(() => {
  window.localStorage.clear()
  document.body.className = ''
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  document.body.className = ''
})

describe('workspace tabs and presentation', () => {
  it('opens a new instance tab and connects only the newly created tab', async () => {
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B')])
    render(<App />)
    await screen.findByRole('tab', { name: /Home/ })
    expect(harness.connect).not.toHaveBeenCalled()

    const directory = screen.getByRole('navigation', { name: 'DSH 实例' })
    fireEvent.click(within(directory).getByRole('button', { name: /^Remote B/ }))
    await waitFor(() => expect(harness.connect).toHaveBeenCalledWith(B))
    expect(screen.getByRole('tab', { name: /Remote B/ }).getAttribute('aria-selected')).toBe('true')
    expect(harness.connect).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(harness.focusedViews).toContain(B))
  })

  it('closes a background tab without changing the active connection', async () => {
    restoreTabs([A, B], A)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B')])
    let finishClose = (): void => {}
    const pendingClose = new Promise<void>((resolve) => { finishClose = resolve })
    harness.closeInstanceView.mockReturnValue(pendingClose)
    render(<App />)
    await screen.findByRole('tab', { name: /Remote B/ })
    fireEvent.click(screen.getByRole('button', { name: '关闭 Remote B 页签并断开' }))
    expect(screen.queryByRole('tab', { name: /Remote B/ })).toBeNull()
    await waitFor(() => expect(harness.closeInstanceView).toHaveBeenCalledWith(B))
    expect(screen.getByRole('tab', { name: /Home/ }).getAttribute('aria-selected')).toBe('true')
    finishClose()
  })

  it('activates the right neighbor after closing the active tab', async () => {
    restoreTabs([A, B, C], B)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B'), snapshot(C, 'Remote C')])
    render(<App />)
    await screen.findByRole('tab', { name: /Remote C/ })
    fireEvent.click(screen.getByRole('button', { name: '关闭 Remote B 页签并断开' }))
    await waitFor(() => expect(harness.closeInstanceView).toHaveBeenCalledWith(B))
    expect(screen.getByRole('tab', { name: /Remote C/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('collapses the instance sidebar and persists the preference', async () => {
    installApi([snapshot(A, 'Home')])
    render(<App />)
    await screen.findByRole('tab', { name: /Home/ })
    fireEvent.click(screen.getByRole('button', { name: '收起实例栏', expanded: true }))
    await screen.findByRole('button', { name: '展开实例栏', expanded: false })
    const saved = JSON.parse(window.localStorage.getItem('dshc.desktop.workspace-ui.v1') ?? '{}') as { sidebarMode?: string }
    expect(saved.sidebarMode).toBe('rail')
  })

  it('enters and exits immersive mode without losing the other open tab', async () => {
    restoreTabs([A, B], A)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B')])
    render(<App />)
    await screen.findByRole('tab', { name: /Remote B/ })
    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    await screen.findByRole('button', { name: '退出沉浸' })
    expect(harness.setPresentation).toHaveBeenCalledWith({ mode: 'immersive', controls: 'expanded' })
    const saved = JSON.parse(window.localStorage.getItem('dshc.desktop.workspace-ui.v1') ?? '{}') as { openTabs?: string[] }
    expect(saved.openTabs).toEqual([A, B])
    fireEvent.click(screen.getByRole('button', { name: '退出沉浸' }))
    await screen.findByRole('tab', { name: /Remote B/ })
    expect(harness.setPresentation).toHaveBeenLastCalledWith({ mode: 'normal', controls: 'collapsed' })
  })

  it('reloads from the always-visible instance menu without reconnecting or clearing Web data', async () => {
    const active = snapshot(A, 'Home')
    active.runtime.viewState = 'active'
    active.runtime.webContentsId = 101
    restoreTabs([A], A)
    const harness = installApi([active])
    render(<App />)
    const topbar = document.querySelector('.topbar') as HTMLElement
    fireEvent.click(await within(topbar).findByRole('button', { name: '管理实例 Home' }))
    const menu = await screen.findByRole('menu', { name: '管理实例 Home' })
    const reload = within(menu).getByRole('menuitem', { name: '重新加载页面' })
    fireEvent.click(reload)
    await waitFor(() => expect(harness.reloadView).toHaveBeenCalledWith(A))
    expect(harness.connect).not.toHaveBeenCalled()
    expect(harness.api.clearWebData).not.toHaveBeenCalled()
  })

  it('routes a background prompt only after the user selects that instance', async () => {
    restoreTabs([A, B], A)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B', 'ssh_connecting')])
    render(<App />)
    await screen.findByRole('tab', { name: /Remote B/ })
    const prompt: ShellInteractionPrompt = {
      promptId: 'prompt-b', connectionId: B, kind: 'auth_secret', title: '输入 SSH 认证秘密',
      detail: 'test-only prompt', phase: 'ssh_connecting', generation: 1,
    }
    act(() => harness.emitPrompt(prompt))
    fireEvent.click(await screen.findByRole('button', { name: 'Remote B 需要确认' }))
    expect(await screen.findByText('当前实例：Remote B')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Remote B/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('leaves immersive mode when the active connection can no longer be shown', async () => {
    restoreTabs([A, B], A)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B')])
    render(<App />)
    await screen.findByRole('tab', { name: /Home/ })
    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    await screen.findByRole('button', { name: '退出沉浸' })
    act(() => harness.emitConnection(snapshot(A, 'Home', 'reconnecting')))
    await screen.findByRole('tab', { name: /Remote B/ })
    expect(harness.setPresentation).toHaveBeenLastCalledWith({ mode: 'normal', controls: 'collapsed' })
  })

  it('does not enter immersive mode while a local overlay is open', async () => {
    const harness = installApi([snapshot(A, 'Home')])
    render(<App />)
    await screen.findByRole('tab', { name: /Home/ })
    fireEvent.click(screen.getByRole('button', { name: '打开实例' }))
    const dialog = await screen.findByRole('dialog', { name: '打开实例' })
    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    expect(screen.queryByRole('button', { name: '退出沉浸' })).toBeNull()
    expect(harness.setPresentation).not.toHaveBeenCalledWith({ mode: 'immersive', controls: 'expanded' })
    const focusCount = harness.focusedViews.length
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(harness.focusedViews.length).toBeGreaterThan(focusCount))
    expect(harness.focusedViews.at(-1)).toBe(A)
  })

  it('keeps a background prompt visible in immersive controls', async () => {
    restoreTabs([A, B], A)
    const harness = installApi([snapshot(A, 'Home'), snapshot(B, 'Remote B', 'ssh_connecting')])
    render(<App />)
    await screen.findByRole('tab', { name: /Remote B/ })
    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    await screen.findByRole('button', { name: '退出沉浸' })
    const chrome = document.querySelector('.immersive-chrome')
    expect(chrome).not.toBeNull()
    fireEvent.mouseLeave(chrome as Element)
    await waitFor(() => expect(document.querySelector('.immersive-hotstrip')).not.toBeNull())
    act(() => harness.emitPrompt({
      promptId: 'prompt-b', connectionId: B, kind: 'auth_secret', title: '输入 SSH 认证秘密',
      detail: 'test-only prompt', phase: 'ssh_connecting', generation: 1,
    }))
    await screen.findByRole('button', { name: '处理 Remote B' })
    expect(harness.setPresentation).toHaveBeenLastCalledWith({ mode: 'immersive', controls: 'expanded' })
  })
})
