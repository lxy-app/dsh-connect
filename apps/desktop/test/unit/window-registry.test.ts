import { describe, expect, it } from 'vitest'
import type { BaseWindow, IpcMainInvokeEvent, WebContents, WebContentsView } from 'electron'
import {
  DEFAULT_SHELL_BOUNDS,
  WindowContextRegistry,
  assertShellSenderContext,
  isExpectedShellFrameUrl,
  isValidShellRect,
  promptOverlayWindowSelection,
  windowTitleForDisplayName,
} from '../../src/main/window/window-registry.js'

interface FakeNativeWindow {
  id: number
  destroyed: boolean
  visible: boolean
  minimized: boolean
  isDestroyed: () => boolean
  isVisible: () => boolean
  isMinimized: () => boolean
}

function makeNativeWindow(id: number): FakeNativeWindow {
  return {
    id,
    destroyed: false,
    visible: true,
    minimized: false,
    isDestroyed() { return this.destroyed },
    isVisible() { return this.visible },
    isMinimized() { return this.minimized },
  }
}

function makeShellView(senderId: number): { view: WebContentsView; sender: WebContents } {
  const sender = {
    id: senderId,
    destroyed: false,
    mainFrame: { url: 'dsh-shell://app/index.html' },
    isDestroyed() { return this.destroyed },
  }
  return {
    sender: sender as unknown as WebContents,
    view: { webContents: sender } as unknown as WebContentsView,
  }
}

function registerWindow(registry: WindowContextRegistry, id: number, senderId: number, opts?: { initialConnectionId?: string | null; autoSelectOpen?: boolean; expectedUrl?: string }) {
  const native = makeNativeWindow(id)
  const { view, sender } = makeShellView(senderId)
  const ctx = registry.register({
    window: native as unknown as BaseWindow,
    shellView: view,
    expectedUrl: opts?.expectedUrl ?? 'dsh-shell://app/index.html',
    ...(opts?.initialConnectionId !== undefined ? { initialConnectionId: opts.initialConnectionId } : {}),
    ...(opts?.autoSelectOpen !== undefined ? { autoSelectOpen: opts.autoSelectOpen } : {}),
  })
  return { ctx, native, sender, view }
}

const asEvent = (sender: WebContents, frame?: unknown): Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'> => ({
  sender,
  senderFrame: frame === undefined ? sender.mainFrame : frame as IpcMainInvokeEvent['senderFrame'],
})

describe('WindowContextRegistry sender authentication (production assertShellSenderContext)', () => {
  it('resolves registered shell main frame by sender, never trusting caller windowId arguments', () => {
    const registry = new WindowContextRegistry()
    const w1 = registerWindow(registry, 11, 101)
    const w2 = registerWindow(registry, 22, 202)

    // Simulate handleWithWindow: extra args may contain a forged windowId=22 from window 11's renderer.
    const handlerArgs = [22, 'connectionId-value']
    const resolvedFromW1 = assertShellSenderContext(registry, asEvent(w1.sender))
    const resolvedFromW2 = assertShellSenderContext(registry, asEvent(w2.sender))
    expect(resolvedFromW1.windowId).toBe(11)
    expect(resolvedFromW2.windowId).toBe(22)
    expect(handlerArgs[0]).toBe(22) // forged arg exists, never used for context lookup
    expect(registry.list().map((ctx) => ctx.windowId)).toEqual([11, 22])
  })

  it('rejects unregistered senders, spoofed same-id sender objects, subframes, null frames and foreign URLs', () => {
    const registry = new WindowContextRegistry()
    const w1 = registerWindow(registry, 11, 101, { expectedUrl: 'dsh-shell://app/index.html' })

    // Unregistered webContents.
    const stranger = makeShellView(999).sender
    expect(() => assertShellSenderContext(registry, asEvent(stranger))).toThrow('ipc_sender_forbidden')

    // Spoofed object with same numeric id but different WebContents instance.
    const spoofed = { ...w1.sender, id: w1.sender.id, mainFrame: w1.sender.mainFrame } as unknown as WebContents
    expect(() => assertShellSenderContext(registry, { sender: spoofed, senderFrame: w1.sender.mainFrame })).toThrow('ipc_sender_forbidden')

    // Subframe senderFrame !== sender.mainFrame.
    const childFrame = { url: 'dsh-shell://app/index.html' }
    expect(() => assertShellSenderContext(registry, asEvent(w1.sender, childFrame))).toThrow('ipc_sender_forbidden')

    // Null senderFrame (detached frame).
    expect(() => assertShellSenderContext(registry, { sender: w1.sender, senderFrame: null })).toThrow('ipc_sender_forbidden')

    // Foreign / wrong host URLs tested through the real resolveSender mainFrame check too.
    const mutableSender = w1.sender as unknown as { mainFrame: { url: string } }
    const originalFrame = mutableSender.mainFrame
    for (const url of ['https://evil.example/', 'dsh-shell://evil/index.html', 'dsh-shell://app/other.html', 'file:///tmp/index.html']) {
      const foreignFrame = { url }
      mutableSender.mainFrame = foreignFrame
      expect(isExpectedShellFrameUrl(url, 'dsh-shell://app/index.html')).toBe(false)
      expect(() => assertShellSenderContext(registry, { sender: w1.sender, senderFrame: foreignFrame as never })).toThrow('ipc_sender_forbidden')
    }
    mutableSender.mainFrame = originalFrame

    // Destroyed window or destroyed sender.
    w1.native.destroyed = true
    expect(() => assertShellSenderContext(registry, asEvent(w1.sender))).toThrow('ipc_sender_forbidden')
    w1.native.destroyed = false
    ;(w1.sender as unknown as { destroyed: boolean }).destroyed = true
    expect(() => assertShellSenderContext(registry, asEvent(w1.sender))).toThrow('ipc_sender_forbidden')
  })

  it('supports dev server expected URL by exact origin and rejects lookalike origins', () => {
    expect(isExpectedShellFrameUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
    expect(isExpectedShellFrameUrl('http://localhost:5173/src/main.tsx', 'http://localhost:5173')).toBe(true)
    expect(isExpectedShellFrameUrl('http://localhost:5173.evil.example/', 'http://localhost:5173')).toBe(false)
    expect(isExpectedShellFrameUrl('http://evil.example/', 'http://localhost:5173')).toBe(false)
    expect(isExpectedShellFrameUrl('not a url', 'dsh-shell://app/index.html')).toBe(false)
    expect(isExpectedShellFrameUrl('dsh-shell://app/index.html?x=1', 'dsh-shell://app/index.html')).toBe(true)

    const registry = new WindowContextRegistry()
    const w = registerWindow(registry, 5, 555, { expectedUrl: 'http://localhost:5173' })
    ;(w.sender as unknown as { mainFrame: { url: string } }).mainFrame = { url: 'http://localhost:5173/' }
    expect(assertShellSenderContext(registry, asEvent(w.sender)).windowId).toBe(5)
  })

  it('tracks most recently focused window for menu routing and skips destroyed windows', () => {
    const registry = new WindowContextRegistry()
    registerWindow(registry, 1, 11)
    const w2 = registerWindow(registry, 2, 22)
    const w3 = registerWindow(registry, 3, 33)
    expect(registry.mostRecentlyFocused()?.windowId).toBe(3)
    registry.markFocused(1)
    expect(registry.mostRecentlyFocused()?.windowId).toBe(1)
    registry.markFocused(w3.ctx.windowId)
    expect(registry.mostRecentlyFocused()?.windowId).toBe(3)
    registry.markFocused(w2.ctx.windowId)
    expect(registry.mostRecentlyFocused()?.windowId).toBe(2)
    w2.native.destroyed = true
    expect(registry.mostRecentlyFocused()?.windowId).toBe(3)
    expect(registry.unregister(2)?.windowId).toBe(2)
    expect(registry.getByWebContentsId(22)).toBeUndefined()
    expect(registry.isRetiredShellSender(w2.sender)).toBe(true)
    expect(() => assertShellSenderContext(registry, asEvent(w2.sender))).toThrow('ipc_sender_forbidden')
    const stranger = makeShellView(999).sender
    expect(registry.isRetiredShellSender(stranger)).toBe(false)
  })
})

describe('WindowContextRegistry per-window identity, title and visibility helpers', () => {
  it('keeps per-window active/bounds independent and computes visibility across all windows', () => {
    const registry = new WindowContextRegistry()
    const w1 = registerWindow(registry, 1, 10, { initialConnectionId: 'conn-a', autoSelectOpen: false })
    const w2 = registerWindow(registry, 2, 20, { initialConnectionId: 'conn-b', autoSelectOpen: false })

    // New window does not inherit another window's bounds or active instance.
    expect(w2.ctx.bounds).toEqual(DEFAULT_SHELL_BOUNDS)
    expect(w2.ctx.bounds).not.toBe(w1.ctx.bounds)
    registry.setWindowSelection(1, { activeConnectionId: 'conn-x', displayedConnectionId: 'conn-x', bounds: { x: 300, y: 120, width: 500, height: 400 } })
    expect(w1.ctx.bounds).toEqual({ x: 300, y: 120, width: 500, height: 400 })
    expect(w2.ctx.bounds).toEqual(DEFAULT_SHELL_BOUNDS)
    expect(w2.ctx.activeConnectionId).toBe('conn-b')

    expect(registry.isInstanceVisibleInAnyWindow('conn-x')).toBe(true)
    expect(registry.isInstanceVisibleInAnyWindow('conn-b')).toBe(true)
    expect(registry.isInstanceVisibleInAnyWindow('conn-a')).toBe(false)

    // Same instance displayed by a second visible window: hiding one window still keeps it visible via the other.
    registry.setWindowSelection(2, { activeConnectionId: 'conn-x', displayedConnectionId: 'conn-x' })
    w1.native.visible = false
    expect(registry.isInstanceVisibleInAnyWindow('conn-x')).toBe(true)
    // Modal overlay on the second window (displayedConnectionId null, logical activeConnectionId preserved).
    registry.setWindowSelection(2, { displayedConnectionId: null })
    expect(registry.isInstanceVisibleInAnyWindow('conn-x')).toBe(false)
    expect(w2.ctx.activeConnectionId).toBe('conn-x')
    expect(windowTitleForDisplayName('生产实例')).toBe('生产实例 — DSH 桌面连接中心')
    expect(windowTitleForDisplayName(undefined)).toBe('DSH 桌面连接中心')

    // Window minimized -> not counted visible.
    registry.setWindowSelection(2, { displayedConnectionId: 'conn-x' })
    w2.native.minimized = true
    expect(registry.isInstanceVisibleInAnyWindow('conn-x')).toBe(false)
  })

  it('promptOverlayWindowSelection keeps prompt instance identity and window title while hiding native view', () => {
    const registry = new WindowContextRegistry()
    const w = registerWindow(registry, 9, 90, { initialConnectionId: 'conn-b', autoSelectOpen: false })
    registry.setWindowSelection(w.ctx.windowId, promptOverlayWindowSelection('conn-prompt-a'))
    expect(w.ctx.activeConnectionId).toBe('conn-prompt-a')
    expect(w.ctx.displayedConnectionId).toBeNull()
    const displayNames = new Map([['conn-b', '其他实例B'], ['conn-prompt-a', '核对指纹生产实例']])
    const title = windowTitleForDisplayName(w.ctx.activeConnectionId === null ? undefined : displayNames.get(w.ctx.activeConnectionId))
    expect(title).toBe('核对指纹生产实例 — DSH 桌面连接中心')
    expect(title).not.toContain('其他实例B')
    expect(registry.isInstanceVisibleInAnyWindow('conn-prompt-a')).toBe(false)
  })

  it('validates finite ShellRect values strictly', () => {
    expect(isValidShellRect({ x: 0, y: 0, width: 100, height: 50 })).toBe(true)
    expect(isValidShellRect({ x: -10, y: -20, width: 100, height: 50 })).toBe(true)
    expect(isValidShellRect({ x: 0, y: 0, width: 0, height: 50 })).toBe(false)
    expect(isValidShellRect({ x: 0, y: 0, width: 100, height: -1 })).toBe(false)
    expect(isValidShellRect({ x: Number.NaN, y: 0, width: 100, height: 50 })).toBe(false)
    expect(isValidShellRect({ x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 50 })).toBe(false)
    expect(isValidShellRect(null)).toBe(false)
    expect(isValidShellRect({ width: 100 })).toBe(false)
  })
})
