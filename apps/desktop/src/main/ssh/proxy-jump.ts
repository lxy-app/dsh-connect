import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isValidConfigPath } from '../../shared/profile.js'
import { quoteSshConfigValue } from './openssh-args.js'

export { parseProxyJump, type ProxyJumpSpec } from '../../shared/connection.js'

export const PROXY_JUMP_HOME_PREFIX = 'dshc-pj-home-'

export interface ProxyJumpHomeConfigOptions {
  /** User-selected SSH Config file to Include AFTER hardened Host * defaults (optional). */
  configPath?: string
  /** Real system user known_hosts path (never a path inside the temporary isolated HOME). */
  systemKnownHostsPath: string
  /** App managed known_hosts path (pre-trusted bastion/target keys). */
  appKnownHostsPath?: string
  globalKnownHostsPath?: string
}

export interface PrepareProxyJumpHomeOptions extends ProxyJumpHomeConfigOptions {
  homePath: string
}

const ownedHomes = new Set<string>()

function assertAbsoluteSafePath(value: string, field: string): void {
  if (!isValidConfigPath(value) || value === '/' || value === tmpdir() || value === homedir()) {
    throw new Error(`${field}_invalid`)
  }
}

function assertNeverSymlinkDirectory(path: string, field: string): Promise<void> {
  return lstat(path).then(
    (stat) => {
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${field}_invalid`)
    },
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    },
  )
}

export function defaultSystemKnownHostsPath(): string {
  return join(homedir(), '.ssh', 'known_hosts')
}

export function proxyJumpHomeConfigPath(homePath: string): string {
  return join(homePath, '.ssh', 'config')
}

/**
 * Builds the private ssh_config used by BOTH outer Master and inner ProxyJump child
 * (OpenSSH propagates outer `-F` to the implicit inner jump ssh command).
 *
 * Order is security-critical: OpenSSH uses first-obtained-value-wins, so hardened `Host *`
 * lines come FIRST and `Include <userConfigPath>` comes AFTER. Consequently inner jump ssh
 * cannot enable ControlMaster/ControlPersist, agent/X11 forwarding, user local/remote commands,
 * KnownHostsCommand, password prompts, or relax StrictHostKeyChecking even if the included
 * user config tries to. `Include` MUST NOT be nested inside a `Host <target>` stanza.
 */
export function buildProxyJumpHomeConfig(options: ProxyJumpHomeConfigOptions): string {
  assertAbsoluteSafePath(options.systemKnownHostsPath, 'system_known_hosts_path')
  const knownHostsValues = [quoteSshConfigValue(options.systemKnownHostsPath)]
  if (options.appKnownHostsPath !== undefined) {
    assertAbsoluteSafePath(options.appKnownHostsPath, 'app_known_hosts_path')
    if (options.appKnownHostsPath !== options.systemKnownHostsPath) {
      knownHostsValues.push(quoteSshConfigValue(options.appKnownHostsPath))
    }
  }
  const globalKnownHosts = options.globalKnownHostsPath ?? '/etc/ssh/ssh_known_hosts'
  assertAbsoluteSafePath(globalKnownHosts, 'global_known_hosts_path')

  const lines = [
    'Host *',
    '    StrictHostKeyChecking yes',
    '    UpdateHostKeys no',
    '    ControlMaster no',
    '    ControlPersist no',
    '    ForwardAgent no',
    '    ForwardX11 no',
    '    PermitLocalCommand no',
    '    RemoteCommand none',
    '    KnownHostsCommand none',
    '    BatchMode yes',
    '    NumberOfPasswordPrompts 0',
    `    UserKnownHostsFile ${knownHostsValues.join(' ')}`,
    `    GlobalKnownHostsFile ${quoteSshConfigValue(globalKnownHosts)}`,
  ]
  if (options.configPath !== undefined) {
    if (!isValidConfigPath(options.configPath)) throw new Error('config_path_invalid')
    lines.push('', `Include ${quoteSshConfigValue(options.configPath)}`)
  }
  lines.push('')
  return lines.join('\n')
}

export async function createProxyJumpHomeDir(baseDir?: string): Promise<string> {
  const parent = baseDir ?? tmpdir()
  if (!isValidConfigPath(parent)) throw new Error('proxy_jump_home_base_invalid')
  const homePath = await mkdtemp(join(parent, PROXY_JUMP_HOME_PREFIX))
  await chmod(homePath, 0o700)
  ownedHomes.add(homePath)
  return homePath
}

/**
 * Creates/ensures a private isolated HOME (`0700`), `.ssh` (`0700`, non-symlink) and
 * `config` (`0600`, atomically written via temp+rename so existing symlinks are never followed).
 * Registers the directory as process-owned so removeProxyJumpHome can clean it safely.
 */
export async function prepareProxyJumpHome(options: PrepareProxyJumpHomeOptions): Promise<string> {
  assertAbsoluteSafePath(options.homePath, 'proxy_jump_home')
  const content = buildProxyJumpHomeConfig(options)
  const { homePath } = options
  const sshDir = join(homePath, '.ssh')
  const configFile = proxyJumpHomeConfigPath(homePath)

  await mkdir(homePath, { recursive: true, mode: 0o700 })
  await assertNeverSymlinkDirectory(homePath, 'proxy_jump_home')
  await chmod(homePath, 0o700)
  ownedHomes.add(homePath)

  await mkdir(sshDir, { recursive: true, mode: 0o700 })
  await assertNeverSymlinkDirectory(sshDir, 'proxy_jump_ssh_dir')
  await chmod(sshDir, 0o700)

  const temporary = join(sshDir, `.config.${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, configFile)
    await chmod(configFile, 0o600)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  return configFile
}

/**
 * Removes an isolated attempt HOME only when this process registered it via create/prepare.
 * Never touches arbitrary caller paths, root, tmpdir root, or the user's real HOME.
 */
export async function removeProxyJumpHome(homePath: string): Promise<void> {
  if (!ownedHomes.has(homePath)) return
  ownedHomes.delete(homePath)
  if (
    !isValidConfigPath(homePath) ||
    homePath === '/' ||
    homePath === tmpdir() ||
    homePath === homedir() ||
    dirname(homePath) === '/' ||
    basename(homePath).length === 0
  ) {
    return
  }
  await rm(homePath, { recursive: true, force: true }).catch(() => undefined)
}
