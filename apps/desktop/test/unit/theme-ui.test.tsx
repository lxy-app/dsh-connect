// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App.js'
import brandDark from '../../src/renderer/assets/brand-dark.png'
import brandLight from '../../src/renderer/assets/brand-light.png'
import { THEME_PREFERENCE_KEY } from '../../src/renderer/theme.js'
import type { DesktopShellApi } from '../../src/shared/shell-contract.js'

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver

/** Only the bridge calls App makes on mount; everything else is guarded or user-triggered. */
function setupDesktop(): void {
  window.dshcDesktop = {
    listConnections: vi.fn(async () => []),
    listInteractionPrompts: vi.fn(async () => []),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    setActiveView: vi.fn(async () => undefined),
    closeInstanceView: vi.fn(async () => undefined),
    getAutoHibernationTimeout: vi.fn(async () => 0),
    setAutoHibernationTimeout: vi.fn(async (timeoutMs: number) => timeoutMs),
    onConnectionChanged: vi.fn(() => () => undefined),
    onInteractionRequired: vi.fn(() => () => undefined),
  } as unknown as DesktopShellApi
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

describe('appearance switch', () => {
  it('shows the dark app icon in the dark theme and switches icon, document theme and preference together', async () => {
    window.localStorage.setItem(THEME_PREFERENCE_KEY, '"dark"')
    setupDesktop()
    render(<App />)
    expect(screen.queryByRole('group', { name: '外观主题' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '外观设置' }))
    await waitFor(() => expect(screen.getByRole('group', { name: '外观主题' })).toBeTruthy())
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.querySelector('.brand-mark')?.getAttribute('src')).toBe(brandDark)

    fireEvent.click(screen.getByRole('button', { name: '浅色' }))
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    expect(document.querySelector('.brand-mark')?.getAttribute('src')).toBe(brandLight)
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBe('"light"')
    fireEvent.click(screen.getByRole('button', { name: '外观设置' }))
    expect(screen.getByRole('button', { name: '浅色' }).getAttribute('aria-pressed')).toBe('true')
  })
})
