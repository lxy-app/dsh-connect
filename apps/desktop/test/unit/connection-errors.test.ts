import { describe, expect, it } from 'vitest'
import {
  CONNECTION_PHASES,
  RuntimeValidationError,
  SAFE_ERROR_CODES,
  checkSshOptionSupport,
  classifyChannelFailure,
  classifySshFailure,
  classifyWebProbeOutcome,
  createSafeConnectionError,
  isAutoRetryableError,
  isBenignCleanupCode,
  isConnectionPhase,
  isRuntimeConnection,
  isSafeConnectionError,
  isSafeErrorCode,
  mapSupervisorErrorCode,
  parseRuntimeConnection,
  parseSafeConnectionError,
  safeErrorFromSupervisor,
  safeParseRuntimeConnection,
  validateRuntimeConnection,
  type ConnectionPhase,
  type RuntimeConnection,
  type SafeErrorCode,
} from '../../src/shared/connection.js'
import { deriveLocalOrigin } from '../../src/shared/profile.js'

const CONNECTION_ID = '123e4567-e89b-42d3-a456-426614174000'
const NOW = '2026-12-29T12:00:00.000Z'

function runtimeReady(): RuntimeConnection {
  return {
    connectionId: CONNECTION_ID,
    profileRevision: 3,
    generation: 2,
    attemptId: 'attempt-label-1',
    desiredState: 'connected',
    phase: 'ready',
    localOrigin: deriveLocalOrigin('127.0.0.1', 41000),
    listener: { owner: 'electron-main', activeChannels: 0 },
    tunnel: { masterPid: 4242, controlPath: '/tmp/dshc-abc/sock', startedAt: NOW },
    webContentsId: 7,
    viewState: 'active',
    retryCount: 0,
  }
}

describe('ConnectionPhase and SafeErrorCode completeness', () => {
  it('contains all 11 phases from docs/34 §6.1 and no invented auth/tunnel subphases', () => {
    expect(CONNECTION_PHASES).toEqual([
      'disconnected',
      'validating',
      'listener_starting',
      'ssh_connecting',
      'host_key_confirmation',
      'web_checking',
      'ready',
      'degraded',
      'reconnecting',
      'error',
      'disconnecting',
    ])
    for (const phase of CONNECTION_PHASES) {
      expect(isConnectionPhase(phase)).toBe(true)
    }
    for (const nonPhase of ['authenticating', 'tunnel_starting', 'idle', '']) {
      expect(isConnectionPhase(nonPhase)).toBe(false)
    }
  })

  it('includes every stable error code from docs/34 §9.1 plus ssh_unknown_failure and proxy_host_key_unverified', () => {
    const expected: SafeErrorCode[] = [
      'profile_invalid',
      'ssh_option_unsupported',
      'host_key_unknown',
      'host_key_changed',
      'proxy_host_key_unverified',
      'dns_failed',
      'network_unreachable',
      'ssh_auth_failed',
      'ssh_auth_cancelled',
      'credential_unavailable',
      'local_port_unavailable',
      'listener_lost',
      'tunnel_start_failed',
      'tunnel_lost',
      'ssh_channel_failed',
      'ssh_channel_limit_exceeded',
      'ssh_timeout',
      'stale_event_ignored',
      'web_unreachable',
      'web_identity_mismatch',
      'web_incompatible',
      'web_contents_crashed',
      'profile_store_corrupt',
      'web_data_clear_failed',
      'ssh_unknown_failure',
    ]
    for (const code of expected) {
      expect(isSafeErrorCode(code)).toBe(true)
    }
    expect(SAFE_ERROR_CODES).toHaveLength(expected.length)
    expect(isSafeErrorCode('EADDRINUSE')).toBe(false)
    expect(isSafeErrorCode('')).toBe(false)
  })
})

describe('RuntimeConnection & SafeConnectionError strict DTO validation', () => {
  it('round-trips a valid ready runtime DTO and returns fresh copies', () => {
    const ready = runtimeReady()
    expect(isRuntimeConnection(ready)).toBe(true)
    expect(validateRuntimeConnection(ready)).toEqual([])
    const parsed = parseRuntimeConnection(ready)
    expect(parsed).toEqual(ready)
    expect(parsed).not.toBe(ready)
    expect(parsed.tunnel).not.toBe(ready.tunnel)
  })

  it('rejects unknown fields in runtime root, listener, tunnel and lastError', () => {
    const ready = runtimeReady()
    const bad: Record<string, unknown>[] = [
      { ...ready, extra: 1 },
      { ...ready, secret: 'token' },
      { ...ready, listener: { ...ready.listener, fd: 12 } },
      { ...ready, tunnel: { ...ready.tunnel, password: 'x' } },
      { ...ready, lastError: { code: 'tunnel_lost', stderr: 'raw stderr' } },
    ]
    for (const item of bad) {
      expect(() => parseRuntimeConnection(item)).toThrow(RuntimeValidationError)
      expect(isRuntimeConnection(item)).toBe(false)
      expect(safeParseRuntimeConnection(item).ok).toBe(false)
    }
  })

  it('enforces ready and disconnected invariants, localOrigin format and error code union', () => {
    const ready = runtimeReady()
    expect(isRuntimeConnection({ ...ready, tunnel: undefined })).toBe(false)
    expect(isRuntimeConnection({ ...ready, listener: undefined })).toBe(false)
    expect(isRuntimeConnection({ ...ready, desiredState: 'disconnected' })).toBe(false)

    const disconnected: RuntimeConnection = {
      connectionId: CONNECTION_ID,
      profileRevision: 3,
      generation: 5,
      attemptId: '',
      desiredState: 'disconnected',
      phase: 'disconnected',
      localOrigin: 'http://127.0.0.1:41000',
      viewState: 'none',
      retryCount: 0,
    }
    expect(isRuntimeConnection(disconnected)).toBe(true)
    expect(isRuntimeConnection({ ...disconnected, listener: ready.listener })).toBe(false)
    expect(isRuntimeConnection({ ...disconnected, webContentsId: 12 })).toBe(false)
    expect(isRuntimeConnection({ ...disconnected, localOrigin: 'http://127.0.0.1:041000' })).toBe(false)
    expect(isRuntimeConnection({ ...disconnected, localOrigin: 'http://localhost:41000' })).toBe(false)
    expect(isRuntimeConnection({ ...disconnected, localOrigin: 'http://127.0.0.1:41000/' })).toBe(false)

    for (const generation of [-1, 1.5, NaN]) {
      expect(isRuntimeConnection({ ...disconnected, generation })).toBe(false)
    }
    expect(() => parseSafeConnectionError({ code: 'made_up_code' })).toThrow(RuntimeValidationError)
    expect(isSafeConnectionError({ code: 'tunnel_lost', message: 'line1\nline2' })).toBe(false)
    expect(isSafeConnectionError({ code: 'tunnel_lost' })).toBe(true)
  })

})

describe('SSH failure classification (bounded, redacted, fail-closed)', () => {
  it('classifies unknown host key vs changed host key with fail-closed ambiguity handling', () => {
    expect(
      classifySshFailure({
        stderr:
          'No ED25519 host key is known for example.com and you have requested strict checking.\r\nHost key verification failed.\r\n',
        exitCode: 255,
      }).code,
    ).toBe('host_key_unknown')

    expect(
      classifySshFailure({
        stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
        exitCode: 255,
      }).code,
    ).toBe('host_key_changed')

    // Bare verification failure without changed-key banner maps to unknown host -> explicit prompt flow.
    expect(classifySshFailure({ stderr: 'Host key verification failed.\n', exitCode: 255 }).code).toBe(
      'host_key_unknown',
    )
    // Changed banner always wins even when followed by Host key verification failed.
    expect(
      classifySshFailure({
        stderr: '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n' +
          '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n' +
          'Host key verification failed.',
        exitCode: 255,
      }).code,
    ).toBe('host_key_changed')
  })

  it('classifies auth, credential, dns, timeout and network errors', () => {
    const cases: Array<[string, string]> = [
      ['Permission denied (publickey,password).\n', 'ssh_auth_failed'],
      ['Permission denied, please try again.', 'ssh_auth_failed'],
      ['Too many authentication failures', 'ssh_auth_failed'],
      ['Could not open a connection to your authentication agent.', 'credential_unavailable'],
      ['Could not resolve hostname foo.example: nodename nor servname provided, or not known', 'dns_failed'],
      ['Connection timed out during banner exchange', 'ssh_timeout'],
      ['connect to host 10.0.0.1 port 22: Network is unreachable', 'network_unreachable'],
      ['connect to host 10.0.0.1 port 22: Connection refused', 'network_unreachable'],
      ['Bad configuration option: proxycommand', 'ssh_option_unsupported'],
    ]
    for (const [stderr, expectedCode] of cases) {
      expect(classifySshFailure({ stderr, exitCode: 255 }).code).toBe(expectedCode)
    }
    expect(classifySshFailure({ timedOut: true }).code).toBe('ssh_timeout')
    expect(classifySshFailure({ authCancelled: true }).code).toBe('ssh_auth_cancelled')
  })

  it('falls back to tunnel_lost for established master exit and ssh_unknown_failure otherwise', () => {
    expect(classifySshFailure({ exitCode: 255, signal: 'SIGKILL', masterEstablished: true }).code).toBe('tunnel_lost')
    const unknown = classifySshFailure({
      stderr: 'some totally novel ssh message with token=super_secret_should_never_leak',
      exitCode: 255,
      signal: 'SIGTERM',
    })
    expect(unknown.code).toBe('ssh_unknown_failure')
    expect(unknown.sshExitCode).toBe(255)
    expect(unknown.sshSignal).toBe('SIGTERM')
    expect(JSON.stringify(unknown)).not.toContain('super_secret_should_never_leak')
  })

  it('bounds stderr inspection to the tail window', () => {
    const prefix = 'Permission denied (publickey).\n'
    const hugeNoise = `${prefix}${'x'.repeat(50_000)}`
    // Pattern only in the beginning beyond 8 KiB tail -> not matched.
    expect(classifySshFailure({ stderr: hugeNoise }).code).toBe('ssh_unknown_failure')
  })

  it('marks only transport-level failures as auto-retryable for Master reconnect', () => {
    for (const code of ['tunnel_lost', 'ssh_timeout', 'network_unreachable', 'dns_failed', 'tunnel_start_failed'] as const) {
      expect(isAutoRetryableError(code)).toBe(true)
    }
    for (const code of [
      'web_unreachable',
      'web_identity_mismatch',
      'ssh_channel_limit_exceeded',
      'web_contents_crashed',
      'host_key_unknown',
      'host_key_changed',
      'ssh_auth_failed',
      'local_port_unavailable',
      'listener_lost',
      'profile_invalid',
      'ssh_option_unsupported',
      'ssh_unknown_failure',
    ] as const) {
      expect(isAutoRetryableError(code)).toBe(false)
    }
  })

  it('classifies -W channel failures separately from Master failures', () => {
    expect(classifyChannelFailure({ stderr: 'channel 0: open failed: connect failed: Connection refused' }).code).toBe(
      'web_unreachable',
    )
    expect(classifyChannelFailure({ stderr: 'open failed: administratively prohibited: open refused' }).code).toBe(
      'web_unreachable',
    )
    expect(classifyChannelFailure({ stderr: 'some unexpected mux failure' }).code).toBe('ssh_channel_failed')
    expect(classifyChannelFailure({ stderr: 'ignored', supervisorErrorCode: 'web_unreachable' }).code).toBe(
      'web_unreachable',
    )
  })

  it('classifies web probe outcomes without confusing 401 login with failure or 200 with success', () => {
    expect(classifyWebProbeOutcome({ ok: true })).toBeNull()
    expect(classifyWebProbeOutcome({ ok: false, kind: 'non_dsh_content', status: 200 })?.code).toBe('web_identity_mismatch')
    expect(classifyWebProbeOutcome({ ok: false, kind: 'fingerprint_mismatch', status: 401 })?.code).toBe(
      'web_identity_mismatch',
    )
    expect(classifyWebProbeOutcome({ ok: false, kind: 'unexpected_status', status: 403 })?.code).toBe(
      'web_identity_mismatch',
    )
    expect(classifyWebProbeOutcome({ ok: false, kind: 'unexpected_status', status: 503 })?.code).toBe('web_unreachable')
    expect(classifyWebProbeOutcome({ ok: false, kind: 'unsupported_version' })?.code).toBe('web_incompatible')
    expect(classifyWebProbeOutcome({ ok: false, kind: 'connection_refused' })?.code).toBe('web_unreachable')
    expect(classifyWebProbeOutcome({ ok: false, kind: 'timeout' })?.code).toBe('web_unreachable')
  })

  it('rejects unsupported ssh -G proxyjump / proxycommand / remotecommand options', () => {
    expect(checkSshOptionSupport({ hostname: 'example.com', proxyjump: 'jump.example.com' })?.code).toBe(
      'ssh_option_unsupported',
    )
    expect(checkSshOptionSupport({ ProxyCommand: 'nc %h %p' })?.code).toBe('ssh_option_unsupported')
    expect(checkSshOptionSupport({ proxyjump: 'none', proxycommand: 'none', remotecommand: 'none' })).toBeNull()
    expect(checkSshOptionSupport({ proxyjump: '', proxycommand: '' })).toBeNull()
    expect(checkSshOptionSupport({ remotecommand: '/bin/sh -c evil' })?.code).toBe('ssh_option_unsupported')
  })

  it('maps supervisor codes per agreed contract and handles idempotent cleanup codes', () => {
    expect(mapSupervisorErrorCode('channel_not_found')).toBeNull()
    expect(safeErrorFromSupervisor('channel_not_found')).toBeNull()
    expect(mapSupervisorErrorCode('protocol_error')).toBe('tunnel_lost')
    expect(mapSupervisorErrorCode('master_not_ready')).toBe('tunnel_start_failed')
    expect(mapSupervisorErrorCode('master_not_running')).toBe('tunnel_lost')
    expect(mapSupervisorErrorCode('channel_bridge_unavailable')).toBe('tunnel_start_failed')
    expect(mapSupervisorErrorCode('shutdown_in_progress')).toBe('stale_event_ignored')
    expect(mapSupervisorErrorCode('some_unexpected_supervisor_code')).toBe('ssh_unknown_failure')
    expect(safeErrorFromSupervisor('tunnel_lost')?.code).toBe('tunnel_lost')
    expect(isBenignCleanupCode('attempt_not_found')).toBe(true)
    expect(isBenignCleanupCode('master_not_running')).toBe(true)
    expect(isBenignCleanupCode('protocol_error')).toBe(false)
  })

  it('createSafeConnectionError produces valid strict runtime errors with safe defaults', () => {
    const err = createSafeConnectionError('tunnel_lost', { at: NOW, sshExitCode: 255, sshSignal: 'SIGKILL' })
    expect(parseSafeConnectionError(err)).toEqual(err)
    expect(err.retryable).toBe(true)
    const phase: ConnectionPhase = 'ready'
    expect(phase).toBe('ready')
  })
})
