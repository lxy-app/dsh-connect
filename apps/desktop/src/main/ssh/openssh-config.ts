import { spawn } from 'node:child_process'
import { buildOpenSshEnvironment, SYSTEM_SSH_PATH } from './openssh-args.js'

export interface ResolvedSshConfig {
  hostname: string
  port: number
  user?: string
  hostKeyAlias?: string
  hostKeyAlgorithms: string[]
  identityFiles: string[]
}

export interface SshConfigRunner {
  (target: string): Promise<string>
}

export function parseSshConfig(output: string): ResolvedSshConfig {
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
  for (const option of ['proxyjump', 'proxycommand'] as const) {
    const value = values.get(option)?.[0]
    if (value !== undefined && value !== '' && value !== 'none') throw new Error('ssh_option_unsupported')
  }
  const remoteCommand = values.get('remotecommand')?.[0]
  if (remoteCommand !== undefined && remoteCommand !== '' && remoteCommand !== 'none') {
    throw new Error('ssh_option_unsupported')
  }
  return {
    hostname,
    port,
    ...(values.get('user')?.[0] !== undefined ? { user: values.get('user')?.[0] } : {}),
    ...(values.get('hostkeyalias')?.[0] !== undefined ? { hostKeyAlias: values.get('hostkeyalias')?.[0] } : {}),
    hostKeyAlgorithms: (values.get('hostkeyalgorithms')?.[0] ?? '').split(',').filter(Boolean),
    identityFiles: values.get('identityfile') ?? [],
  }
}

async function runSshConfig(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(SYSTEM_SSH_PATH, ['-G', target], {
      shell: false,
      env: buildOpenSshEnvironment(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000)
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength
      if (outputBytes <= 1024 * 1024) stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.reduce((total, item) => total + item.byteLength, 0) < 8_192) stderr.push(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timeout)
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
      else reject(new Error('profile_invalid', { cause: { code, signal, stderr: Buffer.concat(stderr).toString('utf8') } }))
    })
  })
}

export async function preflightSshConfig(target: string, runner: SshConfigRunner = runSshConfig): Promise<ResolvedSshConfig> {
  const output = await runner(target)
  return parseSshConfig(output)
}
