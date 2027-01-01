import { randomUUID } from 'node:crypto'
import { open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const MAX_TRANSFER_FILE_BYTES = 5 * 1024 * 1024

export async function readProfileTransferText(path: string): Promise<string> {
  const metadata = await stat(path)
  if (!metadata.isFile() || metadata.size > MAX_TRANSFER_FILE_BYTES) throw new Error('profile_invalid')
  return readFile(path, 'utf8')
}

/** Writes beside a Main-dialog-selected destination so rename is atomic and existing modes are replaced. */
export async function writeProfileTransferText(path: string, content: string): Promise<void> {
  if (Buffer.byteLength(content, 'utf8') > MAX_TRANSFER_FILE_BYTES) throw new Error('profile_invalid')
  const temporary = join(dirname(path), `.dsh-desktop-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}
