// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProfileTransferDialog } from '../../src/renderer/ProfileTransferDialog.js'
import type { ProfileImportPreviewResult } from '../../src/shared/profile-transfer-shell.js'
import type { ProfileTransferImportResult } from '../../src/shared/profile-transfer.js'
import type { DesktopShellApi } from '../../src/shared/shell-contract.js'

const sourceId = '11111111-1111-4111-8111-111111111111'

const importedResult: ProfileTransferImportResult = {
  added: [], updated: [], skipped: [], copied: [], skippedConnectionIds: [], outcomes: [], profiles: [], changed: true,
}

function previewResult(sameId = false): ProfileImportPreviewResult {
  return {
    canceled: false,
    importToken: 'import-token',
    envelope: {
      format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: '2026-12-31T00:00:00.000Z',
      profiles: [{
        connectionId: sourceId, displayName: '开发环境', color: '#123456', favorite: false,
        ssh: { target: 'dev', port: 2222, authMethod: 'private_key', configPath: '/tmp/old-config', privateKeyPath: '/tmp/old-key' },
        remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: 43000 },
        reconnect: { enabled: true, maxAttempts: 5 },
      }],
    },
    preview: {
      format: 'dsh-desktop-profiles', schemaVersion: 1, exportedAt: '2026-12-31T00:00:00.000Z',
      profileCount: 1, sourceFingerprint: 'fingerprint', baseline: [],
      items: [{
        index: 0, connectionId: sourceId,
        categories: sameId ? ['sameId'] : ['new', 'sameAddress', 'portConflict'],
        isNew: !sameId, isSameId: sameId, sameAddress: !sameId, portConflict: !sameId,
        sameAddressMatches: sameId ? [] : ['other'], portConflictConnectionIds: sameId ? [] : ['other'],
        allowedDecisions: sameId ? ['skip', 'update', 'keep_both'] : ['reassign', 'skip'],
        defaultDecision: sameId ? 'skip' : undefined, requiresDecision: !sameId,
      }],
    },
    requiredReferences: [
      { sourceConnectionId: sourceId, kind: 'ssh_config', originalPath: '/tmp/old-config' },
      { sourceConnectionId: sourceId, kind: 'private_key', originalPath: '/tmp/old-key' },
    ],
    osPortConflicts: [],
    clearedLocalReferences: [],
  }
}

afterEach(() => {
  cleanup()
  delete window.dshcDesktop
})

describe('ProfileTransferDialog', () => {
  it('requires unresolved decisions and reauthorized paths before applying the whole import', async () => {
    const applyConnectionProfileImport = vi.fn(async () => importedResult)
    window.dshcDesktop = {
      previewConnectionProfileImport: async () => previewResult(),
      selectLocalFileReference: async (kind: 'ssh_config' | 'private_key') => ({
        canceled: false as const, referenceToken: `${kind}-token`, kind, path: `/tmp/new-${kind}`,
      }),
      applyConnectionProfileImport,
    } as unknown as DesktopShellApi
    const onSaved = vi.fn(async () => undefined)
    render(<ProfileTransferDialog onCancel={() => undefined} onSaved={onSaved} />)

    fireEvent.click(await screen.findByRole('button', { name: '确认整批导入' }))
    expect((await screen.findByRole('alert')).textContent).toContain('transfer_decision_required')
    fireEvent.change(screen.getByLabelText('决策 开发环境'), { target: { value: 'reassign' } })
    fireEvent.click(screen.getByRole('button', { name: '确认整批导入' }))
    expect((await screen.findByRole('alert')).textContent).toContain('local_file_reference_required')

    fireEvent.click(screen.getByRole('button', { name: '重新选择 Config' }))
    await screen.findByText('/tmp/new-ssh_config')
    fireEvent.click(screen.getByRole('button', { name: '重新选择私钥' }))
    await screen.findByText('/tmp/new-private_key')
    fireEvent.click(screen.getByRole('button', { name: '确认整批导入' }))
    await screen.findByText('导入完成')
    expect(applyConnectionProfileImport).toHaveBeenCalledWith({
      importToken: 'import-token',
      decisions: { [sourceId]: 'reassign' },
      references: { [`${sourceId}:ssh_config`]: 'ssh_config-token', [`${sourceId}:private_key`]: 'private_key-token' },
    })
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it('applies default-skipped duplicates without accessing changed local references', async () => {
    const applyConnectionProfileImport = vi.fn(async () => ({ ...importedResult, changed: false, skippedConnectionIds: [sourceId] }))
    const selectLocalFileReference = vi.fn()
    window.dshcDesktop = {
      previewConnectionProfileImport: async () => previewResult(true),
      selectLocalFileReference,
      applyConnectionProfileImport,
    } as unknown as DesktopShellApi
    render(<ProfileTransferDialog onCancel={() => undefined} onSaved={async () => undefined} />)
    fireEvent.click(await screen.findByRole('button', { name: '确认整批导入' }))
    await screen.findByText('导入完成')
    expect(applyConnectionProfileImport).toHaveBeenCalledWith({ importToken: 'import-token', decisions: { [sourceId]: 'skip' }, references: {} })
    expect(selectLocalFileReference).not.toHaveBeenCalled()
  })

  it('closes a cancelled native import selection without an error banner', async () => {
    const onCancel = vi.fn()
    window.dshcDesktop = { previewConnectionProfileImport: async () => ({ canceled: true }) } as unknown as DesktopShellApi
    render(<ProfileTransferDialog onCancel={onCancel} onSaved={async () => undefined} />)
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('disables cancel and close and blocks Escape during busy apply', async () => {
    let resolveApply: ((value: ProfileTransferImportResult) => void) | undefined
    const onCancel = vi.fn()
    const outerBubbleEscape = vi.fn()
    window.addEventListener('keydown', outerBubbleEscape)
    try {
      const base = previewResult(true)
      window.dshcDesktop = {
        previewConnectionProfileImport: async () => ({
          ...base,
          preview: {
            ...base.preview,
            items: base.preview.items.map((item) => ({ ...item, defaultDecision: 'skip' as const, allowedDecisions: ['skip', 'update'] })),
          },
        }),
        applyConnectionProfileImport: async () => new Promise((resolve) => { resolveApply = resolve }),
      } as unknown as DesktopShellApi
      render(<ProfileTransferDialog onCancel={onCancel} onSaved={async () => undefined} />)

      fireEvent.click(await screen.findByRole('button', { name: '确认整批导入' }))
      expect((screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true)

      outerBubbleEscape.mockClear()
      fireEvent.keyDown(document.body, { key: 'Escape', bubbles: true })
      expect(outerBubbleEscape).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()

      resolveApply?.({ ...importedResult, changed: true })
      await screen.findByText('导入完成')
    } finally {
      window.removeEventListener('keydown', outerBubbleEscape)
    }
  })

  it('warns about OS port conflicts guiding reassign and explains TOCTOU', async () => {
    const base = previewResult(false)
    const osPreview: ProfileImportPreviewResult = {
      ...base,
      preview: {
        ...base.preview,
        items: [{
          ...base.preview.items[0]!,
          portConflict: false,
          categories: ['new'],
          allowedDecisions: ['add', 'reassign', 'skip'],
          defaultDecision: 'add',
          requiresDecision: false,
        }],
      },
      requiredReferences: [],
      osPortConflicts: [{ sourceConnectionId: sourceId, localPort: 43000 }],
    }
    const applyConnectionProfileImport = vi.fn(async () => { throw new Error('local_port_unavailable') })
    window.dshcDesktop = {
      previewConnectionProfileImport: async () => osPreview,
      applyConnectionProfileImport,
    } as unknown as DesktopShellApi
    render(<ProfileTransferDialog onCancel={vi.fn()} onSaved={async () => undefined} />)

    await screen.findByText(/本地端口 43000 已被系统其他进程占用/u)
    expect(screen.getByText(/当前仍选择「新增」，导入提交时会失败关闭/u)).toBeTruthy()
    expect(screen.getByText(/TOCTOU/u)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('决策 开发环境'), { target: { value: 'reassign' } })
    expect(screen.queryByText(/当前仍选择「新增」/u)).toBeNull()

    fireEvent.change(screen.getByLabelText('决策 开发环境'), { target: { value: 'add' } })
    fireEvent.click(screen.getByRole('button', { name: '确认整批导入' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('local_port_unavailable')
    expect(alert.textContent).toContain('分配新端口')
  })

  it('warns when update will clear local ssh_config or private_key references', async () => {
    const base = previewResult(true)
    const updatePreview: ProfileImportPreviewResult = {
      ...base,
      requiredReferences: [],
      clearedLocalReferences: [
        { sourceConnectionId: sourceId, kind: 'ssh_config', localPath: '/tmp/local-only-config' },
        { sourceConnectionId: sourceId, kind: 'private_key', localPath: '/tmp/local-only-key' },
      ],
    }
    window.dshcDesktop = {
      previewConnectionProfileImport: async () => updatePreview,
    } as unknown as DesktopShellApi
    render(<ProfileTransferDialog onCancel={vi.fn()} onSaved={async () => undefined} />)

    await screen.findByLabelText('决策 开发环境')
    expect(screen.queryByText(/将清除本机当前的/u)).toBeNull()
    fireEvent.change(screen.getByLabelText('决策 开发环境'), { target: { value: 'update' } })

    expect(screen.getByText('/tmp/local-only-config')).toBeTruthy()
    expect(screen.getByText('/tmp/local-only-key')).toBeTruthy()
    expect(screen.getAllByText(/将清除本机当前的/u)).toHaveLength(2)
  })

  it('offers re-selecting the transfer package when importToken has expired', async () => {
    const previewConnectionProfileImport = vi.fn()
      .mockResolvedValueOnce(previewResult(true))
      .mockResolvedValueOnce({
        ...previewResult(true),
        envelope: {
          ...previewResult(true).envelope,
          profiles: previewResult(true).envelope.profiles.map((item) => ({ ...item, displayName: '新配置包实例' })),
        },
      })
    window.dshcDesktop = {
      previewConnectionProfileImport,
      applyConnectionProfileImport: async () => { throw new Error('Error invoking remote method: Error: profile_import_expired') },
    } as unknown as DesktopShellApi
    render(<ProfileTransferDialog onCancel={vi.fn()} onSaved={async () => undefined} />)

    fireEvent.click(await screen.findByRole('button', { name: '确认整批导入' }))
    await screen.findByRole('button', { name: '重新选择配置包' })
    fireEvent.click(screen.getByRole('button', { name: '重新选择配置包' }))

    await screen.findByText('新配置包实例')
    expect(previewConnectionProfileImport).toHaveBeenCalledTimes(2)
  })
})
