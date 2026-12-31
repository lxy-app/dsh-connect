// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { InteractionDialog } from '../../src/renderer/App.js'
import type { DesktopShellApi, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

describe('InteractionDialog', () => {
  it('closes an invalidated prompt and reports the static error', async () => {
    const onClose = vi.fn()
    const onError = vi.fn()
    const respondAuthPrompt = vi.fn().mockRejectedValue(new Error('prompt_not_found'))
    window.dshcDesktop = { respondAuthPrompt } as unknown as DesktopShellApi
    const prompt: ShellInteractionPrompt = {
      promptId: 'stale-prompt', connectionId: 'connection-1', kind: 'auth_secret',
      title: '输入 SSH 认证秘密', detail: 'test-only prompt', phase: 'ssh_connecting',
    }
    render(<InteractionDialog prompt={prompt} onClose={onClose} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onError).toHaveBeenCalledWith('prompt_not_found')
    expect(respondAuthPrompt).toHaveBeenCalledWith('stale-prompt', { kind: 'cancel' })
  })
})
