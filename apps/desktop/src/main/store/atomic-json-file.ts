import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export class AtomicJsonFile<T> {
  private readonly filePath: string
  private readonly createDefault: () => T
  private readonly parse: (value: unknown) => T
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string, createDefault: () => T, parse: (value: unknown) => T) {
    this.filePath = filePath
    this.createDefault = createDefault
    this.parse = parse
  }

  async load(): Promise<T> {
    try {
      const fileStat = await lstat(this.filePath)
      if (!fileStat.isFile()) throw new Error('profile_store_corrupt')
      const text = await readFile(this.filePath, 'utf8')
      return this.parse(JSON.parse(text))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.createDefault()
      if (error instanceof Error && error.message === 'profile_store_corrupt') throw error
      throw new Error('profile_store_corrupt', { cause: error })
    }
  }

  async save(value: T): Promise<void> {
    const validated = this.parse(value)
    const task = async (): Promise<void> => {
      const directory = dirname(this.filePath)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = join(directory, `.${randomUUID()}.tmp`)
      try {
        const handle = await open(temporary, 'wx', 0o600)
        try {
          await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(temporary, this.filePath)
      } catch (error) {
        await unlink(temporary).catch(() => undefined)
        throw error
      }
    }
    this.writeQueue = this.writeQueue.catch(() => undefined).then(task)
    return this.writeQueue
  }
}
