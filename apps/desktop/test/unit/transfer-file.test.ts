import { chmod, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_TRANSFER_FILE_BYTES,
  readProfileTransferText,
  writeProfileTransferText,
} from '../../src/main/store/transfer-file.js'

const directories = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dshc-transfer-file-'))
  directories.add(path)
  return path
}

describe('profile transfer files', () => {
  it('atomically replaces an existing export and enforces 0600 even for a previously broad mode', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'profiles.json')
    await writeFile(path, 'old', { mode: 0o644 })
    await chmod(path, 0o644)
    await writeProfileTransferText(path, '{"new":true}\n')
    expect(await readFile(path, 'utf8')).toBe('{"new":true}\n')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    await expect(readProfileTransferText(path)).resolves.toBe('{"new":true}\n')
  })

  it('rejects oversized input and output before reading or writing content', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'oversized.json')
    await writeFile(path, '')
    await truncate(path, MAX_TRANSFER_FILE_BYTES + 1)
    await expect(readProfileTransferText(path)).rejects.toThrow('profile_invalid')
    await expect(writeProfileTransferText(path, 'x'.repeat(MAX_TRANSFER_FILE_BYTES + 1))).rejects.toThrow('profile_invalid')
    expect((await stat(path)).size).toBe(MAX_TRANSFER_FILE_BYTES + 1)
  })

  it('rejects a directory instead of treating it as a transfer file', async () => {
    const directory = await temporaryDirectory()
    await expect(readProfileTransferText(directory)).rejects.toThrow('profile_invalid')
  })
})
