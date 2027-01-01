import { Buffer } from 'node:buffer'
import { isValidConfigPath } from '../../shared/profile.js'

export const SYSTEM_SSH_PATH = '/usr/bin/ssh'
export const SYSTEM_SSH_KEYSCAN_PATH = '/usr/bin/ssh-keyscan'
export const MAX_CONTROL_PATH_BYTES = 90

export type SshAuthMode = 'batch' | 'interactive'

export interface OpenSshOptions {
  target: string
  user?: string
  port: number
  privateKeyPath?: string
  configPath?: string
  /** Env-only isolated HOME override applied by supervisor (never alters OpenSSH argv). */
  homePath?: string
  controlPath: string
  systemKnownHostsPath: string
  appKnownHostsPath: string
  globalKnownHostsPath?: string
}

export interface OpenSshChannelOptions extends OpenSshOptions {
  remoteHost: '127.0.0.1' | '::1'
  remotePort: number
}

export interface AskpassEnvironment {
  helperPath: string
}

function assertSafeValue(value: string, field: string, allowLeadingDash = false): void {
  if (value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${field}_invalid`)
  }
  if (!allowLeadingDash && value.startsWith('-')) throw new Error(`${field}_invalid`)
}

function assertPort(port: number, field: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${field}_invalid`)
}

export function quoteSshConfigValue(value: string): string {
  assertSafeValue(value, 'ssh_config_value', true)
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function validateControlPath(controlPath: string): void {
  assertSafeValue(controlPath, 'control_path', true)
  if (!controlPath.startsWith('/')) throw new Error('control_path_invalid')
  if (Buffer.byteLength(controlPath, 'utf8') > MAX_CONTROL_PATH_BYTES) {
    throw new Error('control_path_too_long')
  }
}

function knownHostsValue(options: OpenSshOptions): string {
  return [options.systemKnownHostsPath, options.appKnownHostsPath]
    .map(quoteSshConfigValue)
    .join(' ')
}

function appendTargetOptions(args: string[], options: OpenSshOptions): void {
  assertSafeValue(options.target, 'ssh_target')
  assertPort(options.port, 'ssh_port')
  validateControlPath(options.controlPath)
  if (options.configPath !== undefined) {
    if (!isValidConfigPath(options.configPath)) throw new Error('ssh_config_path_invalid')
    args.push('-F', options.configPath)
  }
  if (options.user !== undefined) {
    assertSafeValue(options.user, 'ssh_user')
    args.push('-l', options.user)
  }
  args.push('-p', String(options.port))
  if (options.privateKeyPath !== undefined) {
    assertSafeValue(options.privateKeyPath, 'private_key_path')
    args.push('-i', options.privateKeyPath)
  }
}

function appendCommonOptions(args: string[], options: OpenSshOptions): void {
  args.push(
    '-o', 'UpdateHostKeys=no',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsValue(options)}`,
    '-o', `GlobalKnownHostsFile=${options.globalKnownHostsPath ?? '/etc/ssh/ssh_known_hosts'}`,
    '-o', 'CheckHostIP=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'Tunnel=no',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RemoteCommand=none',
    '-o', 'KnownHostsCommand=none',
  )
}

export function buildMasterArgs(options: OpenSshOptions, authMode: SshAuthMode): string[] {
  const args: string[] = ['-M', '-N', '-T', '-a', '-x']
  appendTargetOptions(args, options)
  args.push(
    '-S', options.controlPath,
    '-o', 'ControlMaster=yes',
    '-o', 'ControlPersist=no',
  )
  appendCommonOptions(args, options)
  if (authMode === 'batch') {
    args.push('-o', 'BatchMode=yes', '-o', 'NumberOfPasswordPrompts=0')
  } else {
    args.push('-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1')
  }
  args.push(
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'TCPKeepAlive=yes',
    options.target,
  )
  return args
}

function remoteForwardTarget(remoteHost: string, remotePort: number): string {
  assertPort(remotePort, 'remote_port')
  if (remoteHost === '::1') return `[::1]:${remotePort}`
  if (remoteHost !== '127.0.0.1') throw new Error('remote_host_invalid')
  return `127.0.0.1:${remotePort}`
}

export function buildChannelArgs(options: OpenSshChannelOptions): string[] {
  const args: string[] = ['-T']
  appendTargetOptions(args, options)
  args.push(
    '-S', options.controlPath,
    '-o', 'ControlMaster=no',
    '-o', `ControlPath=${options.controlPath}`,
    '-o', 'BatchMode=yes',
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'ConnectTimeout=5',
  )
  appendCommonOptions(args, options)
  args.push('-W', remoteForwardTarget(options.remoteHost, options.remotePort), options.target)
  return args
}

export function buildMasterCheckArgs(options: OpenSshOptions): string[] {
  const args: string[] = ['-T']
  appendTargetOptions(args, options)
  args.push(
    '-S', options.controlPath,
    '-o', 'BatchMode=yes',
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'ConnectTimeout=5',
    '-O', 'check',
    options.target,
  )
  return args
}

export function buildKeyscanArgs(hostname: string, port: number): string[] {
  assertSafeValue(hostname, 'ssh_hostname')
  assertPort(port, 'ssh_port')
  return ['-T', '5', '-p', String(port), hostname]
}

export function buildOpenSshEnvironment(
  source: NodeJS.ProcessEnv,
  askpass?: AskpassEnvironment,
): NodeJS.ProcessEnv {
  const allowed = ['HOME', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'USER', 'LOGNAME'] as const
  const environment: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  }
  for (const key of allowed) {
    const value = source[key]
    if (value !== undefined && !/[\u0000]/u.test(value)) environment[key] = value
  }
  if (askpass !== undefined) {
    assertSafeValue(askpass.helperPath, 'askpass_path', true)
    environment.SSH_ASKPASS = askpass.helperPath
    environment.SSH_ASKPASS_REQUIRE = 'force'
  }
  return environment
}
