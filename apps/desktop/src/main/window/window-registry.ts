/**
 * Multi-window registry and pure window-context helpers (Model A).
 *
 * Type-only Electron imports: safe to import from Node/Vitest without loading Electron.
 * Window identity is ALWAYS derived from registered BaseWindow.id and verified IPC sender frames;
 * Renderer-supplied windowId values are never consulted.
 */

import type { BaseWindow, IpcMainInvokeEvent, WebContents, WebContentsView } from 'electron'
import type { ShellPresentationState, ShellRect } from '../../shared/shell-contract.js'

export const DEFAULT_SHELL_BOUNDS: ShellRect = { x: 252, y: 112, width: 900, height: 600 }

export function isValidShellRect(value: unknown): value is ShellRect {
  if (value === null || typeof value !== 'object') return false
  const rect = value as Partial<ShellRect>
  return (
    typeof rect.x === 'number' && Number.isFinite(rect.x) &&
    typeof rect.y === 'number' && Number.isFinite(rect.y) &&
    typeof rect.width === 'number' && Number.isFinite(rect.width) && rect.width >= 1 &&
    typeof rect.height === 'number' && Number.isFinite(rect.height) && rect.height >= 1
  )
}

/** Strict frame URL check: exact shell protocol host/path in prod, exact origin in dev server. */
export function isExpectedShellFrameUrl(frameUrl: string, expectedUrl: string): boolean {
  try {
    const target = new URL(frameUrl)
    const expected = new URL(expectedUrl)
    if (expected.protocol === 'dsh-shell:') {
      return target.protocol === 'dsh-shell:' && target.host === expected.host && target.pathname === expected.pathname
    }
    return target.origin !== 'null' && target.origin === expected.origin
  } catch {
    return false
  }
}

export function windowTitleForDisplayName(displayName?: string): string {
  return displayName !== undefined && displayName.trim() !== '' ? `${displayName} — DSH 桌面连接中心` : 'DSH 桌面连接中心'
}

/**
 * Prompt overlay hides the native remote view while KEEPING logical window identity on the prompt's
 * connection so window title and topbar environment context stay visible during fingerprint/auth review.
 */
export function promptOverlayWindowSelection(promptConnectionId: string): {
  activeConnectionId: string
  displayedConnectionId: null
} {
  return { activeConnectionId: promptConnectionId, displayedConnectionId: null }
}

export interface ShellWindowContext {
  readonly windowId: number
  readonly window: BaseWindow
  readonly shellView: WebContentsView
  readonly expectedUrl: string
  /** Logical active instance identity for this window (title / topbar identity). */
  activeConnectionId: string | null
  /** Instance whose native view is currently displayed in this window (null while modal overlays). */
  displayedConnectionId: string | null
  initialConnectionId: string | null
  autoSelectOpen: boolean
  bounds: ShellRect
  presentation: ShellPresentationState
  normalBounds: ShellRect
  shellBackground: string
  lastFocusedOrder: number
  readonly registrationOrder: number
}

export interface RegisterShellWindowInput {
  window: BaseWindow
  shellView: WebContentsView
  expectedUrl: string
  initialConnectionId?: string | null
  autoSelectOpen?: boolean
}

export class WindowContextRegistry {
  private readonly byWindowId = new Map<number, ShellWindowContext>()
  private readonly windowIdBySenderId = new Map<number, number>()
  private readonly retiredSenderIds = new Set<number>()
  private sequence = 0

  register(input: RegisterShellWindowInput): ShellWindowContext {
    const windowId = input.window.id
    if (!Number.isInteger(windowId) || windowId < 1) throw new Error('window_id_invalid')
    if (this.byWindowId.has(windowId)) throw new Error('window_already_registered')
    const order = ++this.sequence
    const ctx: ShellWindowContext = {
      windowId,
      window: input.window,
      shellView: input.shellView,
      expectedUrl: input.expectedUrl,
      activeConnectionId: input.initialConnectionId ?? null,
      displayedConnectionId: input.initialConnectionId ?? null,
      initialConnectionId: input.initialConnectionId ?? null,
      autoSelectOpen: input.autoSelectOpen ?? false,
      bounds: { ...DEFAULT_SHELL_BOUNDS },
      presentation: { mode: 'normal', controls: 'collapsed' },
      normalBounds: { ...DEFAULT_SHELL_BOUNDS },
      shellBackground: '#101013',
      lastFocusedOrder: order,
      registrationOrder: order,
    }
    this.byWindowId.set(windowId, ctx)
    this.windowIdBySenderId.set(input.shellView.webContents.id, windowId)
    this.retiredSenderIds.delete(input.shellView.webContents.id)
    return ctx
  }

  unregister(windowId: number): ShellWindowContext | undefined {
    const ctx = this.byWindowId.get(windowId)
    if (ctx === undefined) return undefined
    this.byWindowId.delete(windowId)
    if (this.windowIdBySenderId.get(ctx.shellView.webContents.id) === windowId) {
      this.windowIdBySenderId.delete(ctx.shellView.webContents.id)
    }
    this.retiredSenderIds.add(ctx.shellView.webContents.id)
    if (this.retiredSenderIds.size > 64) {
      const oldest = this.retiredSenderIds.values().next().value as number | undefined
      if (oldest !== undefined) this.retiredSenderIds.delete(oldest)
    }
    return ctx
  }

  get(windowId: number): ShellWindowContext | undefined {
    return this.byWindowId.get(windowId)
  }

  getByWebContentsId(webContentsId: number): ShellWindowContext | undefined {
    const windowId = this.windowIdBySenderId.get(webContentsId)
    return windowId === undefined ? undefined : this.byWindowId.get(windowId)
  }

  list(): ShellWindowContext[] {
    return [...this.byWindowId.values()].sort((a, b) => a.registrationOrder - b.registrationOrder)
  }

  /**
   * Resolves a Shell IPC sender to its owning window. Never trusts caller-provided windowId.
   * Requires registered live shell WebContents, mainFrame identity and expected shell URL.
   */
  resolveSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): ShellWindowContext | undefined {
    const sender = event.sender
    if (sender === undefined || sender === null) return undefined
    const windowId = this.windowIdBySenderId.get(sender.id)
    if (windowId === undefined) return undefined
    const ctx = this.byWindowId.get(windowId)
    if (ctx === undefined || ctx.shellView.webContents !== sender) return undefined
    if (ctx.window.isDestroyed() || sender.isDestroyed()) return undefined
    const frame = event.senderFrame
    if (frame == null || frame !== sender.mainFrame) return undefined
    if (!isExpectedShellFrameUrl(frame.url, ctx.expectedUrl)) return undefined
    return ctx
  }

  markFocused(windowId: number): void {
    const ctx = this.byWindowId.get(windowId)
    if (ctx === undefined) return
    ctx.lastFocusedOrder = ++this.sequence
  }

  mostRecentlyFocused(): ShellWindowContext | undefined {
    let best: ShellWindowContext | undefined
    for (const ctx of this.byWindowId.values()) {
      if (ctx.window.isDestroyed()) continue
      if (
        best === undefined ||
        ctx.lastFocusedOrder > best.lastFocusedOrder ||
        (ctx.lastFocusedOrder === best.lastFocusedOrder && ctx.registrationOrder > best.registrationOrder)
      ) {
        best = ctx
      }
    }
    return best
  }

  /** Updates logical/displayed active selection and bounds for one window only. */
  setWindowSelection(
    windowId: number,
    options: { activeConnectionId?: string | null; displayedConnectionId?: string | null; bounds?: ShellRect },
  ): void {
    const ctx = this.byWindowId.get(windowId)
    if (ctx === undefined) return
    if ('activeConnectionId' in options) ctx.activeConnectionId = options.activeConnectionId ?? null
    if ('displayedConnectionId' in options) ctx.displayedConnectionId = options.displayedConnectionId ?? null
    if (options.bounds !== undefined && isValidShellRect(options.bounds)) ctx.bounds = { ...options.bounds }
  }

  /** True only when a shown, non-minimized window currently displays this instance's native view. */
  isInstanceVisibleInAnyWindow(connectionId: string): boolean {
    for (const ctx of this.byWindowId.values()) {
      if (ctx.displayedConnectionId !== connectionId) continue
      if (ctx.window.isDestroyed() || !ctx.window.isVisible() || ctx.window.isMinimized()) continue
      return true
    }
    return false
  }

  hasSender(sender: WebContents): boolean {
    return this.windowIdBySenderId.has(sender.id)
  }

  /** Only a closed Shell can be stale; its late layout IPC is a no-op, never a new authorization. */
  isRetiredShellSender(sender: WebContents): boolean {
    return this.retiredSenderIds.has(sender.id)
  }
}

/** Single production sender-auth gate shared by both handle and handleWithWindow. */
export function assertShellSenderContext(
  registry: WindowContextRegistry,
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
): ShellWindowContext {
  const ctx = registry.resolveSender(event)
  if (ctx === undefined) throw new Error('ipc_sender_forbidden')
  return ctx
}
