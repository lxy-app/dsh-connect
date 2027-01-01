// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SshConfigDialog } from '../../src/renderer/SshConfigDialog.js'
import type { DesktopShellApi } from '../../src/shared/shell-contract.js'

afterEach(() => {
  cleanup()
  delete window.dshcDesktop
})

describe('SshConfigDialog', () => {
  it('selects hosts, preflights, edits profile identity and imports through Main tokens', async () => {
    const previewSshConfigHosts = vi.fn(async () => ({
      canceled: false as const,
      previewToken: 'preview-token',
      items: [
        { alias: 'dev', hostname: 'dev.example.com', port: 2222, user: 'default-user', supported: true, addressDuplicate: true },
        { alias: 'blocked', hostname: 'blocked', port: 22, supported: false, reasonCode: 'ssh_option_unsupported', addressDuplicate: false },
      ],
    }))
    const importSshConfigHosts = vi.fn(async () => [{ alias: 'dev', connectionId: 'new-id', ok: true }])
    window.dshcDesktop = {
      selectSshConfigHosts: async () => ({
        canceled: false as const, selectionToken: 'selection-token', configPath: '/tmp/test-config',
        hosts: [{ alias: 'dev', line: 1 }, { alias: 'blocked', line: 2 }], hasIncludes: true, truncated: false,
      }),
      previewSshConfigHosts,
      importSshConfigHosts,
    } as unknown as DesktopShellApi
    const onSaved = vi.fn(async () => undefined)
    render(<SshConfigDialog onCancel={vi.fn()} onSaved={onSaved} />)

    fireEvent.click(await screen.findByRole('checkbox', { name: /dev/ }))
    fireEvent.click(screen.getByRole('button', { name: '预检所选 Host' }))
    await screen.findByDisplayValue('dev')
    expect(previewSshConfigHosts).toHaveBeenCalledWith('selection-token', ['dev'])
    expect(screen.getByText('同地址实例已存在')).toBeTruthy()
    expect(screen.getByText('ssh_option_unsupported')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('名称 dev'), { target: { value: '开发环境' } })
    fireEvent.change(screen.getByLabelText('DSH 端口 dev'), { target: { value: '3081' } })
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }))

    await screen.findByText('已导入，保持断开')
    expect(importSshConfigHosts).toHaveBeenCalledWith('preview-token', [
      { alias: 'dev', displayName: '开发环境', sshPort: 2222, remotePort: 3081 },
    ])
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it('closes a cancelled native selection without showing an error', async () => {
    const onCancel = vi.fn()
    window.dshcDesktop = { selectSshConfigHosts: async () => ({ canceled: true }) } as unknown as DesktopShellApi
    render(<SshConfigDialog onCancel={onCancel} onSaved={async () => undefined} />)
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows pre-trusted Agent single-hop notice for ProxyJump preview items', async () => {
    window.dshcDesktop = {
      selectSshConfigHosts: async () => ({
        canceled: false as const, selectionToken: 'selection-token', configPath: '/tmp/proxy-config',
        hosts: [{ alias: 'jump-target', line: 1 }], hasIncludes: false, truncated: false,
      }),
      previewSshConfigHosts: async () => ({
        canceled: false as const, previewToken: 'preview-token',
        items: [
          {
            alias: 'jump-target', hostname: 'target.internal', port: 22, proxyJump: 'bastion.example.com',
            supported: true, addressDuplicate: false,
          },
        ],
      }),
      importSshConfigHosts: async () => [{ alias: 'jump-target', connectionId: 'id-jt', ok: true }],
    } as unknown as DesktopShellApi
    render(<SshConfigDialog onCancel={vi.fn()} onSaved={async () => undefined} />)

    fireEvent.click(await screen.findByRole('checkbox', { name: /jump-target/ }))
    fireEvent.click(screen.getByRole('button', { name: '预检所选 Host' }))
    await screen.findByDisplayValue('jump-target')

    expect(screen.getByText('仅预信任 Agent 单跳')).toBeTruthy()
    expect(screen.getByText('经跳板 bastion.example.com 连接；跳板与目标主机密钥须已预先信任。')).toBeTruthy()
    expect(screen.getByText(/未预信任密钥时连接会安全失败（proxy_host_key_unverified）/u)).toBeTruthy()
  })

  it('disables close controls and intercepts Escape while busy', async () => {
    let resolveImport: ((value: Array<{ alias: string; connectionId: string; ok: boolean }>) => void) | undefined
    const onCancel = vi.fn()
    const outerBubbleEscape = vi.fn()
    window.addEventListener('keydown', outerBubbleEscape)
    try {
      window.dshcDesktop = {
        selectSshConfigHosts: async () => ({
          canceled: false as const, selectionToken: 'selection-token', configPath: '/tmp/config',
          hosts: [{ alias: 'dev', line: 1 }], hasIncludes: false, truncated: false,
        }),
        previewSshConfigHosts: async () => ({
          canceled: false as const, previewToken: 'preview-token',
          items: [{ alias: 'dev', hostname: 'dev.example.com', port: 22, supported: true, addressDuplicate: false }],
        }),
        importSshConfigHosts: async () => new Promise((resolve) => { resolveImport = resolve }),
      } as unknown as DesktopShellApi
      render(<SshConfigDialog onCancel={onCancel} onSaved={async () => undefined} />)
      fireEvent.click(await screen.findByRole('checkbox', { name: /dev/ }))
      fireEvent.click(screen.getByRole('button', { name: '预检所选 Host' }))
      await screen.findByDisplayValue('dev')

      fireEvent.click(screen.getByRole('button', { name: '确认导入' }))
      expect((screen.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByRole('button', { name: '返回选择' }) as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByText(/无法撤销已执行的操作/u)).toBeTruthy()

      outerBubbleEscape.mockClear()
      fireEvent.keyDown(document.body, { key: 'Escape', bubbles: true })
      expect(outerBubbleEscape).not.toHaveBeenCalled()
      expect(onCancel).not.toHaveBeenCalled()

      resolveImport?.([{ alias: 'dev', connectionId: 'new-id', ok: true }])
      await screen.findByText('已导入，保持断开')
    } finally {
      window.removeEventListener('keydown', outerBubbleEscape)
    }
  })

  it('allows editing failed items and resubmits only unsubmitted items', async () => {
    const importSshConfigHosts = vi.fn()
      .mockResolvedValueOnce([
        { alias: 'dev', connectionId: 'id-dev', ok: true },
        { alias: 'other', ok: false, errorCode: 'profile_invalid' },
      ])
      .mockResolvedValueOnce([{ alias: 'other', connectionId: 'id-other', ok: true }])
    const onSaved = vi.fn(async () => undefined)
    window.dshcDesktop = {
      selectSshConfigHosts: async () => ({
        canceled: false as const, selectionToken: 'selection-token', configPath: '/tmp/config',
        hosts: [{ alias: 'dev', line: 1 }, { alias: 'other', line: 2 }], hasIncludes: false, truncated: false,
      }),
      previewSshConfigHosts: async () => ({
        canceled: false as const, previewToken: 'preview-token',
        items: [
          { alias: 'dev', hostname: 'dev.example.com', port: 22, supported: true, addressDuplicate: false },
          { alias: 'other', hostname: 'other.example.com', port: 22, supported: true, addressDuplicate: false },
        ],
      }),
      importSshConfigHosts,
    } as unknown as DesktopShellApi
    render(<SshConfigDialog onCancel={vi.fn()} onSaved={onSaved} />)

    fireEvent.click(await screen.findByRole('checkbox', { name: /dev/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /other/ }))
    fireEvent.click(screen.getByRole('button', { name: '预检所选 Host' }))
    await screen.findByDisplayValue('other')
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }))

    await screen.findByRole('button', { name: '返回修改失败项' })
    fireEvent.click(screen.getByRole('button', { name: '返回修改失败项' }))
    await screen.findByLabelText('名称 other')
    expect(screen.queryByLabelText('名称 dev')).toBeNull()
    fireEvent.change(screen.getByLabelText('名称 other'), { target: { value: '修复后' } })
    fireEvent.click(screen.getByRole('button', { name: '重试未导入项' }))

    await screen.findAllByText('已导入，保持断开')
    expect(importSshConfigHosts).toHaveBeenLastCalledWith('preview-token', [
      { alias: 'other', displayName: '修复后', sshPort: 22, remotePort: 3080 },
    ])
  })

  it('offers re-selecting the config file when a selection or preview token has expired', async () => {
    const selectSshConfigHosts = vi.fn()
      .mockResolvedValueOnce({
        canceled: false, selectionToken: 'expired-selection', configPath: '/tmp/old-config',
        hosts: [{ alias: 'dev', line: 1 }], hasIncludes: false, truncated: false,
      })
      .mockResolvedValueOnce({
        canceled: false, selectionToken: 'fresh-selection', configPath: '/tmp/new-config',
        hosts: [{ alias: 'dev', line: 1 }], hasIncludes: false, truncated: false,
      })
    window.dshcDesktop = {
      selectSshConfigHosts,
      previewSshConfigHosts: async () => { throw new Error('Error invoking remote method: Error: ssh_config_selection_expired') },
    } as unknown as DesktopShellApi
    render(<SshConfigDialog onCancel={vi.fn()} onSaved={async () => undefined} />)

    fireEvent.click(await screen.findByRole('checkbox', { name: /dev/ }))
    fireEvent.click(screen.getByRole('button', { name: '预检所选 Host' }))
    await screen.findByRole('button', { name: '重新选择文件' })
    fireEvent.click(screen.getByRole('button', { name: '重新选择文件' }))

    await screen.findByText('/tmp/new-config')
    expect(selectSshConfigHosts).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: '预检所选 Host' })).toBeTruthy()
  })
})
