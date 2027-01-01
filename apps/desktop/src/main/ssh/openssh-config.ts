import { spawn } from 'node:child_process'
import { checkSshOptionSupport } from '../../shared/connection.js'
import {
  AUTH_METHODS,
  isValidConfigPath,
  isValidSshTarget,
  isValidSshUser,
  type AuthMethod,
} from '../../shared/profile.js'
import { buildOpenSshEnvironment, SYSTEM_SSH_PATH } from './openssh-args.js'

export const MAX_SSH_CONFIG_OUTPUT_BYTES = 1024 * 1024
export const DEFAULT_SSH_CONFIG_TIMEOUT_MS = 5_000

export interface ResolvedSshConfig {
  hostname: string
  port: number
  user?: string
  proxyJump?: string
  hostKeyAlias?: string
  hostKeyAlgorithms: string[]
  identityFiles: string[]
}

/** Target-affecting flags that must match the Master invocation during ssh_config / Match evaluation. */
export interface SshConfigPreflightOptions {
  configPath?: string
  user?: string
  port?: number
  /** Profile/import auth method: ProxyJump is allowed only for agent (or omitted, defaulting to agent). */
  authMethod?: AuthMethod
  /** Explicit override (e.g. false during bastion preflight to forbid nested/multi-hop ProxyJump). */
  allowProxyJump?: boolean
}

export interface SshConfigRunner {
  (target: string, options?: SshConfigPreflightOptions): Promise<string>
}

export interface SshConfigProcessOptions {
  /** Defaults to /usr/bin/ssh; tests may inject a non-SSH executable (e.g. process.execPath). */
  commandPath?: string
  timeoutMs?: number
  maxStdoutBytes?: number
  /** Observation hook used by tests to assert child reaping without touching real ssh configs. */
  onSpawn?: (pid: number) => void
}

export interface ParseSshConfigOptions {
  /** Defaults to true for parseSshConfig; preflight derives it from authMethod/allowProxyJump. */
  allowProxyJump?: boolean
}

/**
 * Builds `/usr/bin/ssh` arguments for read-only `ssh -G` evaluation.
 * `-F <configPath>` is passed as two independent argv entries; `-l`/`-p` mirror the
 * explicit Master overrides so `Match user` and `%u`/`%p` token expansion match the Master.
 * ProxyJump / ProxyCommand are intentionally NOT masked here: they must remain visible to inspect.
 */
export function buildSshConfigArgs(target: string, options: SshConfigPreflightOptions = {}): string[] {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('profile_invalid')
  }
  if (!isValidSshTarget(target)) throw new Error('profile_invalid')
  if (options.configPath !== undefined && !isValidConfigPath(options.configPath)) {
    throw new Error('profile_invalid')
  }
  if (options.user !== undefined && !isValidSshUser(options.user)) {
    throw new Error('profile_invalid')
  }
  if (
    options.port !== undefined &&
    (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535)
  ) {
    throw new Error('profile_invalid')
  }
  if (
    options.authMethod !== undefined &&
    !(AUTH_METHODS as readonly string[]).includes(options.authMethod)
  ) {
    throw new Error('profile_invalid')
  }
  if (options.allowProxyJump !== undefined && typeof options.allowProxyJump !== 'boolean') {
    throw new Error('profile_invalid')
  }

  const args: string[] = ['-G']
  if (options.configPath !== undefined) args.push('-F', options.configPath)
  if (options.user !== undefined) args.push('-l', options.user)
  if (options.port !== undefined) args.push('-p', String(options.port))
  args.push(target)
  return args
}

export function parseSshConfig(output: string, options?: ParseSshConfigOptions): ResolvedSshConfig {
  const allowProxyJump = options?.allowProxyJump ?? true
  const values = new Map<string, string[]>()
  for (const line of output.split('\n')) {
    const match = /^([a-z][a-z0-9]*)\s+(.*)$/u.exec(line.trim())
    if (match === null) continue
    const [, key, value] = match
    if (key === undefined || value === undefined) continue
    const current = values.get(key) ?? []
    current.push(value)
    values.set(key, current)
  }
  const hostname = values.get('hostname')?.[0]
  const portText = values.get('port')?.[0] ?? '22'
  const port = Number(portText)
  if (hostname === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('profile_invalid')
  }

  // Single production option-support policy (shared/connection.ts). Never mask proxyjump/proxycommand.
  const effective: Record<string, string | undefined> = Object.create(null) as Record<string, string | undefined>
  for (const [key, list] of values) {
    const first = list[0]
    if (first !== undefined) effective[key] = first
  }
  if (checkSshOptionSupport(effective, { allowProxyJump }) !== null) throw new Error('ssh_option_unsupported')

  const rawProxyJump = values.get('proxyjump')?.[0]?.trim()
  const hasActiveProxyJump =
    rawProxyJump !== undefined && rawProxyJump !== '' && rawProxyJump.toLowerCase() !== 'none'

  return {
    hostname,
    port,
    ...(values.get('user')?.[0] !== undefined ? { user: values.get('user')?.[0] } : {}),
    ...(allowProxyJump && hasActiveProxyJump ? { proxyJump: rawProxyJump } : {}),
    ...(values.get('hostkeyalias')?.[0] !== undefined ? { hostKeyAlias: values.get('hostkeyalias')?.[0] } : {}),
    hostKeyAlgorithms: (values.get('hostkeyalgorithms')?.[0] ?? '').split(',').filter(Boolean),
    identityFiles: values.get('identityfile') ?? [],
  }
}

/**
 * Executes a fixed argv with `shell: false` and a private process group (`detached: true`).
 * On timeout or stdout overflow the whole process group (including any Match exec children)
 * is SIGKILLed and stdio handles are closed so grandchildren cannot hold parent pipes open.
 * Raw stderr is drained and discarded, never retained in errors.
 */
export function runSshConfigProcess(args: readonly string[], options: SshConfigProcessOptions = {}): Promise<string> {
  const commandPath = options.commandPath ?? SYSTEM_SSH_PATH
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSH_CONFIG_TIMEOUT_MS
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_SSH_CONFIG_OUTPUT_BYTES

  return new Promise<string>((resolve, reject) => {
    let settled = false
    let outputBytes = 0
    const stdout: Buffer[] = []

    const child = spawn(commandPath, [...args], {
      shell: false,
      env: buildOpenSshEnvironment(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })

    const terminateProcessGroup = (): void => {
      const pid = child.pid
      if (pid !== undefined && pid > 0) {
        try {
          process.kill(-pid, 'SIGKILL')
          return
        } catch {
          // Fall back to direct child kill if the group is already gone or unavailable.
        }
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // Child already exited.
      }
    }

    const closeStreamsAndReject = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      terminateProcessGroup()
      child.stdout.destroy()
      child.stderr.destroy()
      reject(error)
    }

    const timeout = setTimeout(() => {
      closeStreamsAndReject(new Error('ssh_timeout'))
    }, timeoutMs)

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      outputBytes += chunk.byteLength
      if (outputBytes > maxStdoutBytes) {
        // Fail closed on overflow: truncated ssh -G output must never be parsed for option support.
        closeStreamsAndReject(new Error('profile_invalid'))
        return
      }
      stdout.push(chunk)
    })
    // Drain stderr continuously so a verbose child cannot deadlock on a full pipe, without storing it.
    child.stderr.resume()
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
      else reject(new Error('profile_invalid', { cause: { code, signal } }))
    })

    if (child.pid !== undefined && child.pid > 0) options.onSpawn?.(child.pid)
  })
}

async function runSshConfig(target: string, options: SshConfigPreflightOptions = {}): Promise<string> {
  return runSshConfigProcess(buildSshConfigArgs(target, options))
}

export function preflightSshConfig(target: string, runner?: SshConfigRunner): Promise<ResolvedSshConfig>
export function preflightSshConfig(
  target: string,
  options?: SshConfigPreflightOptions,
  runner?: SshConfigRunner,
): Promise<ResolvedSshConfig>
export async function preflightSshConfig(
  target: string,
  optionsOrRunner: SshConfigPreflightOptions | SshConfigRunner = {},
  maybeRunner?: SshConfigRunner,
): Promise<ResolvedSshConfig> {
  const options = typeof optionsOrRunner === 'function' ? {} : optionsOrRunner
  const runner: SshConfigRunner =
    typeof optionsOrRunner === 'function' ? optionsOrRunner : (maybeRunner ?? runSshConfig)
  // Validate target/options before invoking even a custom runner so callers get one strict boundary.
  buildSshConfigArgs(target, options)
  // ProxyJump is permitted by preflight only for SSH Agent auth (explicit authMethod or omitted = import default agent).
  const allowProxyJump =
    options.allowProxyJump ?? (options.authMethod === undefined || options.authMethod === 'agent')
  return parseSshConfig(await runner(target, options), { allowProxyJump })
}
