import { readFile, stat } from 'node:fs/promises'

export const MAX_SSH_CONFIG_BYTES = 1024 * 1024
export const MAX_SSH_CONFIG_HOSTS = 256

export interface SshConfigHostEntry {
  alias: string
  line: number
}

export interface SshConfigHostListing {
  hosts: SshConfigHostEntry[]
  hasIncludes: boolean
  truncated: boolean
}

interface ParsedLine {
  keyword: string
  arguments: string[]
}

function parseArguments(input: string): string[] {
  const result: string[] = []
  let value = ''
  let quoted = false
  let escaped = false
  let present = false
  const push = (): void => {
    if (!present) return
    result.push(value)
    value = ''
    present = false
  }
  for (const character of input) {
    if (escaped) {
      value += character
      escaped = false
      present = true
      continue
    }
    if (character === '\\' && quoted) {
      escaped = true
      present = true
      continue
    }
    if (character === '"') {
      quoted = !quoted
      present = true
      continue
    }
    if (!quoted && character === '#') break
    if (!quoted && /\s/u.test(character)) {
      push()
      continue
    }
    value += character
    present = true
  }
  if (quoted || escaped) throw new Error('profile_invalid')
  push()
  return result
}

function parseLine(line: string): ParsedLine | null {
  const trimmed = line.trimStart()
  if (trimmed === '' || trimmed.startsWith('#')) return null
  const keywordMatch = /^([^\s=]+)([\s\S]*)$/u.exec(trimmed)
  const rawKeyword = keywordMatch?.[1]
  if (rawKeyword === undefined) return null
  let remainder = keywordMatch?.[2] ?? ''
  remainder = remainder.trimStart()
  if (remainder.startsWith('=')) remainder = remainder.slice(1).trimStart()
  return { keyword: rawKeyword.toLowerCase(), arguments: parseArguments(remainder) }
}

/** Conservative alias validation aligned with native OpenSSH target argv rules. */
export function isSafeSshConfigAlias(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !value.startsWith('-') &&
    !/[\s\p{Cc}\p{Cf}\u2028\u2029@/\\"'`$;&|<>]/u.test(value)
}

export function parseSshConfigHosts(input: string): SshConfigHostListing {
  if (input.length > MAX_SSH_CONFIG_BYTES || input.includes('\0')) throw new Error('profile_invalid')
  const hosts: SshConfigHostEntry[] = []
  const seen = new Set<string>()
  let hasIncludes = false
  let truncated = false
  const lines = input.split(/\r?\n/u)
  if (lines.length > 65_536) throw new Error('profile_invalid')

  for (const [index, line] of lines.entries()) {
    if (line.length > 16_384) throw new Error('profile_invalid')
    const parsed = parseLine(line)
    if (parsed === null) continue
    if (parsed.keyword === 'include') {
      hasIncludes = true
      continue
    }
    if (parsed.keyword === 'match') {
      continue
    }
    if (parsed.keyword !== 'host') continue
    if (parsed.arguments.length === 0) continue
    // A block mixing literal names and patterns is skipped as a whole: importing only part of
    // its aliases could give the user a false idea of which effective stanza was selected.
    if (parsed.arguments.some((alias) => alias.includes('*') || alias.includes('?') || alias.startsWith('!'))) continue
    for (const alias of parsed.arguments) {
      if (!isSafeSshConfigAlias(alias) || seen.has(alias)) continue
      if (hosts.length >= MAX_SSH_CONFIG_HOSTS) {
        truncated = true
        continue
      }
      seen.add(alias)
      hosts.push({ alias, line: index + 1 })
    }
  }
  return { hosts, hasIncludes, truncated }
}

/** Called only with a path returned by Main's native file picker, never a Renderer-provided path. */
export async function readSelectedSshConfigHosts(path: string): Promise<SshConfigHostListing> {
  const metadata = await stat(path)
  if (!metadata.isFile() || metadata.size > MAX_SSH_CONFIG_BYTES) throw new Error('profile_invalid')
  return parseSshConfigHosts(await readFile(path, 'utf8'))
}
