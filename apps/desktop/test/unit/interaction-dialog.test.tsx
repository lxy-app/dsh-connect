// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InteractionDialog } from '../../src/renderer/App.js'
import type { DesktopShellApi, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

afterEach(() => {
  cleanup()
  delete window.dshcDesktop
})

describe('InteractionDialog', () => {
  it('closes an invalidated prompt and reports the static error', async () => {
    const onClose = vi.fn()
    const onError = vi.fn()
    const respondAuthPrompt = vi.fn().mockRejectedValue(new Error('prompt_not_found'))
    window.dshcDesktop = { respondAuthPrompt } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'stale-prompt', connectionId: 'connection-1', kind: 'auth_secret',
      title: '输入 SSH 认证秘密', detail: 'test-only prompt', phase: 'ssh_connecting', generation: 3,
    }
    render(<InteractionDialog prompt={prompt} onClose={onClose} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onError).toHaveBeenCalledWith('prompt_not_found')
    expect(respondAuthPrompt).toHaveBeenCalledWith('stale-prompt', { kind: 'cancel' })
  })

  it('keeps prompt and secret input on internal failure, clears only on successful retry', async () => {
    const onClose = vi.fn()
    const onError = vi.fn()
    const respondAuthPrompt = vi.fn()
      .mockRejectedValueOnce(new Error('profile_store_corrupt'))
      .mockResolvedValueOnce(undefined)
    window.dshcDesktop = { respondAuthPrompt } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'auth-retry-1', connectionId: 'connection-1', kind: 'auth_secret',
      title: '输入 SSH 认证秘密', detail: 'test-only prompt', phase: 'ssh_connecting', generation: 2,
    }
    render(<InteractionDialog prompt={prompt} onClose={onClose} onError={onError} />)
    const input = screen.getByLabelText('密码 / 私钥口令') as HTMLInputElement
    expect(document.activeElement).toBe(input)

    fireEvent.change(input, { target: { value: 's3cr3t-keep-me' } })
    fireEvent.click(screen.getByRole('button', { name: '继续' }))

    await waitFor(() => expect(onError).toHaveBeenCalledWith('profile_store_corrupt'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '输入 SSH 认证秘密' })).toBeTruthy()
    expect(input.value).toBe('s3cr3t-keep-me')
    expect(screen.getByRole('alert').textContent).toContain('profile_store_corrupt')

    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(respondAuthPrompt).toHaveBeenCalledTimes(2)
    expect(respondAuthPrompt).toHaveBeenNthCalledWith(1, 'auth-retry-1', { kind: 'secret', value: 's3cr3t-keep-me' })
    expect(respondAuthPrompt).toHaveBeenNthCalledWith(2, 'auth-retry-1', { kind: 'secret', value: 's3cr3t-keep-me' })
    expect(input.value).toBe('')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('keeps host-key prompt open on write failure and closes on retry success', async () => {
    const onClose = vi.fn()
    const onError = vi.fn()
    const respondHostKey = vi.fn()
      .mockRejectedValueOnce(new Error('known_hosts_write_failed'))
      .mockResolvedValueOnce(undefined)
    window.dshcDesktop = { respondHostKey } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'hostkey-retry-1', connectionId: 'connection-1', kind: 'host_key',
      title: '核对 SSH 主机密钥', detail: '核对指纹', fingerprint: 'SHA256:fixture',
      phase: 'host_key_confirmation', generation: 4,
    }
    render(<InteractionDialog prompt={prompt} onClose={onClose} onError={onError} />)
    const trust = screen.getByRole('button', { name: '信任并重新连接' })
    // Focus defaults to first focusable control (取消), never auto-trust on Enter.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(trust)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('known_hosts_write_failed'))
    expect(onClose).not.toHaveBeenCalled()
    expect(trust.textContent).toBe('信任并重新连接')

    fireEvent.click(trust)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(respondHostKey).toHaveBeenCalledTimes(2)
    expect(respondHostKey).toHaveBeenLastCalledWith('connection-1', 'hostkey-retry-1', 'trust')
  })

  it('treats Electron-wrapped prompt_not_found rejection as invalidated prompt', async () => {
    const onClose = vi.fn()
    const onError = vi.fn()
    const wrapped = "Error invoking remote method 'prompt.auth': Error: prompt_not_found"
    const respondAuthPrompt = vi.fn().mockRejectedValue(new Error(wrapped))
    window.dshcDesktop = { respondAuthPrompt } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'stale-wrapped', connectionId: 'connection-1', kind: 'auth_secret',
      title: '输入 SSH 认证秘密', detail: 'wrapped error', phase: 'ssh_connecting', generation: 1,
    }
    render(<InteractionDialog prompt={prompt} onClose={onClose} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onError).toHaveBeenCalledWith(wrapped)
  })

  it('traps Tab focus inside dialog without handling Escape as dismissal', () => {
    window.dshcDesktop = { respondAuthPrompt: vi.fn() } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'focus-trap-1', connectionId: 'connection-1', kind: 'auth_secret',
      title: '输入 SSH 认证秘密', detail: 'focus trap', phase: 'ssh_connecting', generation: 1,
    }
    render(<InteractionDialog prompt={prompt} onClose={vi.fn()} onError={vi.fn()} />)
    const input = screen.getByLabelText('密码 / 私钥口令')
    const cancel = screen.getByRole('button', { name: '取消' })
    const submit = screen.getByRole('button', { name: '继续' })
    expect(document.activeElement).toBe(input)

    submit.focus()
    fireEvent.keyDown(submit, { key: 'Tab' })
    expect(document.activeElement).toBe(input)

    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submit)

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: '输入 SSH 认证秘密' })).toBeTruthy()
    expect(cancel).toBeTruthy()
  })
})
