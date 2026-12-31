import { describe, expect, it } from 'vitest'
import {
  DSH_ENTRY_PATH,
  DSH_REMOTE_MUX_PATH,
  isExpectedInstanceUrl,
  isExternalLinkAllowed,
  remoteWebPreferences,
} from '../../src/main/web/web-request-policy.js'

const origin = 'http://127.0.0.1:23080'

describe('instance URL policy', () => {
  it('accepts only the exact HTTP origin and its WebSocket equivalent', () => {
    expect(isExpectedInstanceUrl(`${origin}/`, origin)).toBe(true)
    expect(isExpectedInstanceUrl(`${origin}/?token=secret`, origin)).toBe(true)
    expect(isExpectedInstanceUrl('ws://127.0.0.1:23080/api/remote.mux', origin)).toBe(true)
    expect(isExpectedInstanceUrl('http://127.0.0.1:23081/', origin)).toBe(false)
    expect(isExpectedInstanceUrl('http://127.0.0.1.evil.example/', origin)).toBe(false)
    expect(isExpectedInstanceUrl('https://127.0.0.1:23080/', origin)).toBe(false)
    expect(isExpectedInstanceUrl('file:///etc/passwd', origin)).toBe(false)
    expect(isExpectedInstanceUrl('http://user:pass@127.0.0.1:23080/', origin)).toBe(false)
  })

  it('never opens loopback token links or other local services externally', () => {
    expect(isExternalLinkAllowed('http://127.0.0.1:3080/?token=secret', origin)).toBe(false)
    expect(isExternalLinkAllowed('http://127.0.0.1:23081/', origin)).toBe(false)
    expect(isExternalLinkAllowed('http://localhost:23080/', origin)).toBe(false)
    expect(isExternalLinkAllowed('http://127.0.0.2:23080/', origin)).toBe(false)
    expect(isExternalLinkAllowed('file:///tmp/example', origin)).toBe(false)
    expect(isExternalLinkAllowed('javascript:alert(1)', origin)).toBe(false)
    expect(isExternalLinkAllowed('https://user:pass@example.com/', origin)).toBe(false)
    expect(isExternalLinkAllowed('https://example.com/docs', origin)).toBe(true)
  })

  it('uses the current DSH root and mux contracts', () => {
    expect(DSH_ENTRY_PATH).toBe('/')
    expect(DSH_REMOTE_MUX_PATH).toBe('/api/remote.mux')
  })

  it('creates unprivileged remote web preferences', () => {
    const preferences = remoteWebPreferences('persist:dshc-instance-test', false)
    expect(preferences).toMatchObject({
      partition: 'persist:dshc-instance-test',
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      navigateOnDragDrop: false,
      devTools: false,
    })
    expect(preferences.preload).toBeUndefined()
  })
})
