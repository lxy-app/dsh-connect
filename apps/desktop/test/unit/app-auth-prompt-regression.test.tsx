// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App, buildProfileFormPatch, isImportDialogBusyLayer, liveEndpointProfile } from '../../src/renderer/App.js'
import type { RuntimeConnection } from '../../src/shared/connection.js'
import { createConnectionProfile, updateConnectionProfile, type ConnectionProfileV1, type SaveProfileInput } from '../../src/shared/profile.js'
import type { DesktopShellApi, ShellConnectionSnapshot, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

const NOW = '2026-12-31T12:00:00.000Z'
const CONN_ID = '123e4567-e89b-42d3-a456-42661417aaaa'
const OTHER_ID = '123e4567-e89b-42d3-a456-42661417bbbb'

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function privateKeyProfile(): ConnectionProfileV1 {
  return createConnectionProfile({
    displayName: '私钥实例',
    color: '#928BFF',
    ssh: { target: 'key-host.invalid', port: 22, authMethod: 'private_key', privateKeyPath: '/tmp/test-only-id_ed25519' },
    remote: { host: '127.0.0.1', port: 3080 },
  }, { connectionId: CONN_ID, now: NOW, allocateLocalPort: () => 26111 })
}

function snapshotFor(profile: ConnectionProfileV1): ShellConnectionSnapshot {
  const runtime: RuntimeConnection = {
    connectionId: profile.connectionId,
    profileRevision: profile.profileRevision,
    generation: 1,
    attemptId: 'attempt-1',
    desiredState: 'connected',
    phase: 'ready',
    localOrigin: `http://127.0.0.1:${profile.local.port}`,
    listener: { owner: 'electron-main', activeChannels: 0 },
    tunnel: { masterPid: 4242, controlPath: '/tmp/dshc-reg.sock', startedAt: NOW },
    viewState: 'active',
    webContentsId: 42,
    retryCount: 0,
  }
  return { profile, runtime }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver)
  window.confirm = vi.fn(() => true)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete window.dshcDesktop
})

describe('private_key auth method switch clears privateKeyPath cleanly', () => {
  it('pure buildProfileFormPatch carries own undefined privateKeyPath for agent/password so store deletes key', () => {
    const initial = privateKeyProfile()
    for (const method of ['agent', 'password'] as const) {
      const form: SaveProfileInput = {
        ...initial,
        ssh: { target: initial.ssh.target, port: 22, authMethod: method, privateKeyPath: undefined },
      }
      const patch = buildProfileFormPatch(initial, form)
      expect(Object.prototype.hasOwnProperty.call(patch.ssh, 'privateKeyPath')).toBe(true)
      expect(patch.ssh.privateKeyPath).toBeUndefined()
      const saved = updateConnectionProfile(initial, patch)
      expect(saved.ssh.authMethod).toBe(method)
      expect(saved.ssh.privateKeyPath).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(saved.ssh, 'privateKeyPath')).toBe(false)
    }
  })

  it('ProfileForm auth select switch to agent submits payload that saves without old privateKeyPath', async () => {
    const profile = privateKeyProfile()
    const snap = snapshotFor(profile)
    const savedProfiles: ConnectionProfileV1[] = []
    window.dshcDesktop = {
      listConnections: async () => [snap],
      listInteractionPrompts: async () => [],
      getAutoHibernationTimeout: async () => 0,
      saveProfile: async (input: SaveProfileInput) => {
        const saved = updateConnectionProfile(profile, input)
        savedProfiles.push(saved)
        return saved
      },
      onConnectionChanged: () => () => undefined,
      onInteractionRequired: () => () => undefined,
      setActiveView: async () => undefined,
    } as unknown as DesktopShellApi

    render(<App />)
    await screen.findByRole('heading', { level: 1, name: '私钥实例' })
    fireEvent.click(screen.getByRole('button', { name: '实例设置' }))
    const dialog = await screen.findByRole('dialog')
    const authSelect = Array.from(dialog.querySelectorAll('select')).find((s) => s.value === 'private_key') as HTMLSelectElement
    expect(authSelect).toBeDefined()
    fireEvent.change(authSelect, { target: { value: 'agent' } })
    fireEvent.submit(dialog as HTMLFormElement)
    await waitFor(() => expect(savedProfiles).toHaveLength(1))
    expect(savedProfiles[0]?.ssh.authMethod).toBe('agent')
    expect(savedProfiles[0]?.ssh.privateKeyPath).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(savedProfiles[0]?.ssh ?? {}, 'privateKeyPath')).toBe(false)
  })
})

describe('import dialog busy Escape and prompt window identity context', () => {
  it('isImportDialogBusyLayer distinguishes busy states from settled states', () => {
    const busyDiv = document.createElement('div')
    busyDiv.innerHTML = '<button type="button" class="button primary" disabled>导入中…</button>'
    expect(isImportDialogBusyLayer(busyDiv)).toBe(true)
    const pickerDiv = document.createElement('div')
    pickerDiv.innerHTML = '<p>正在等待你选择配置包…</p>'
    expect(isImportDialogBusyLayer(pickerDiv)).toBe(true)
    const idleDiv = document.createElement('div')
    idleDiv.innerHTML = '<button type="button" class="button primary">确认整批导入</button>'
    expect(isImportDialogBusyLayer(idleDiv)).toBe(false)
    expect(isImportDialogBusyLayer(null)).toBe(false)
  })

  it('global Escape in App does not close import dialog while busy and closes after non-busy settle', async () => {
    const snap = snapshotFor(privateKeyProfile())
    let resolvePreview!: (value: unknown) => void
    const pendingPreview = new Promise<unknown>((resolve) => { resolvePreview = resolve })
    window.dshcDesktop = {
      listConnections: async () => [snap],
      listInteractionPrompts: async () => [],
      getAutoHibernationTimeout: async () => 0,
      previewConnectionProfileImport: async () => pendingPreview,
      onConnectionChanged: () => () => undefined,
      onInteractionRequired: () => () => undefined,
      setActiveView: async () => undefined,
    } as unknown as DesktopShellApi

    render(<App />)
    await screen.findByRole('heading', { level: 1, name: '私钥实例' })
    fireEvent.click(screen.getByRole('button', { name: '添加或导入 DSH' }))
    fireEvent.click(screen.getByRole('button', { name: '导入配置包' }))
    await screen.findByRole('dialog', { name: '导入配置包' })

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('dialog', { name: '导入配置包' })).not.toBeNull()

    resolvePreview({
      canceled: false,
      importToken: 'tok-busy-escape',
      envelope: { format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: NOW, profiles: [snap.profile] },
      preview: {
        format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: NOW, profileCount: 1, sourceFingerprint: 'fp', baseline: [],
        items: [{
          index: 0, connectionId: snap.profile.connectionId, categories: ['sameId'], isNew: false, isSameId: true,
          sameAddress: false, portConflict: false, sameAddressMatches: [], portConflictConnectionIds: [],
          allowedDecisions: ['skip'], defaultDecision: 'skip', requiresDecision: false,
        }],
      },
      requiredReferences: [],
      osPortConflicts: [],
      clearedLocalReferences: [],
    })
    await waitFor(() => {
      const closeBtn = screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement
      expect(closeBtn.disabled).toBe(false)
    })
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入配置包' })).toBeNull())
  })

  it('HostKey prompt keeps prompt instance in topbar identity and hides native view without clearing identity', async () => {
    const selectedProfile = createConnectionProfile({
      displayName: '窗口原选中实例', ssh: { target: 'selected.invalid', port: 22, authMethod: 'agent' },
    }, { connectionId: CONN_ID, now: NOW, allocateLocalPort: () => 26221 })
    const promptProfile = createConnectionProfile({
      displayName: '待核对生产实例', ssh: { target: 'prod.invalid', port: 22, authMethod: 'agent' },
    }, { connectionId: OTHER_ID, now: NOW, allocateLocalPort: () => 26222 })
    const promptSnap = {
      ...snapshotFor(promptProfile),
      runtime: { ...snapshotFor(promptProfile).runtime, phase: 'host_key_confirmation' as const, generation: 3, viewState: 'none' as const },
    }
    delete promptSnap.runtime.webContentsId
    const items = [snapshotFor(selectedProfile), promptSnap]
    let onPrompt: ((prompt: ShellInteractionPrompt) => void) | undefined
    window.dshcDesktop = {
      listConnections: async () => items,
      listInteractionPrompts: async () => [],
      getWindowContext: async () => ({ windowId: 1, initialConnectionId: CONN_ID, autoSelectOpen: true }),
      getAutoHibernationTimeout: async () => 0,
      respondHostKey: async () => undefined,
      onConnectionChanged: () => () => undefined,
      onInteractionRequired: (listener: (prompt: ShellInteractionPrompt) => void) => {
        onPrompt = listener
        return () => undefined
      },
      setActiveView: async () => undefined,
    } as unknown as DesktopShellApi

    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('窗口原选中实例'))
    const prompt: ShellInteractionPrompt = {
      promptId: 'hk-prompt-1',
      connectionId: OTHER_ID,
      kind: 'host_key',
      title: '核对 SSH 主机密钥',
      detail: '请核对指纹',
      fingerprint: 'SHA256:prod-env-fingerprint',
      phase: 'host_key_confirmation',
      generation: 3,
    }
    onPrompt?.(prompt)
    await screen.findByRole('dialog', { name: '核对 SSH 主机密钥' })
    expect(document.querySelector('.topbar-identity h1')?.textContent).toBe('待核对生产实例')
    expect(document.querySelector('.topbar-identity small')?.textContent).toContain('prod.invalid')
    expect(screen.getByText('SHA256:prod-env-fingerprint')).toBeTruthy()
  })

  it('liveEndpointProfile returns runtimeProfile target when needsReconnectForProfile is set', () => {
    const profile = privateKeyProfile()
    const applied = { ...profile, remote: { ...profile.remote, port: 30001 } }
    const snap = { ...snapshotFor(profile), needsReconnectForProfile: true, runtimeProfile: applied }
    expect(liveEndpointProfile(snap).remote.port).toBe(30001)
    expect(liveEndpointProfile({ ...snap, needsReconnectForProfile: false }).remote.port).toBe(profile.remote.port)
  })
})
