import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AtomicJsonFile } from '../../src/main/store/atomic-json-file.js'

interface TestStore {
  schemaVersion: 1
  values: number[]
}

const directories = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (directory) => rm(directory, { recursive: true, force: true })))
  directories.clear()
})

function parse(value: unknown): TestStore {
  if (typeof value !== 'object' || value === null) throw new Error('invalid')
  const candidate = value as Partial<TestStore>
  if (candidate.schemaVersion !== 1 || !Array.isArray(candidate.values) || candidate.values.some((item) => typeof item !== 'number')) {
    throw new Error('invalid')
  }
  return { schemaVersion: 1, values: [...candidate.values] }
}

async function testFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-atomic-json-'))
  directories.add(directory)
  return join(directory, 'nested', 'store.json')
}

describe('AtomicJsonFile', () => {
  it('returns a default for a missing file and persists validated JSON', async () => {
    const path = await testFile()
    const store = new AtomicJsonFile(path, () => ({ schemaVersion: 1 as const, values: [] }), parse)
    expect(await store.load()).toEqual({ schemaVersion: 1, values: [] })
    await store.save({ schemaVersion: 1, values: [1, 2, 3] })
    expect(await store.load()).toEqual({ schemaVersion: 1, values: [1, 2, 3] })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ schemaVersion: 1, values: [1, 2, 3] })
  })

  it('fails closed on corrupt JSON instead of resetting the store', async () => {
    const path = await testFile()
    const store = new AtomicJsonFile(path, () => ({ schemaVersion: 1 as const, values: [] }), parse)
    await store.save({ schemaVersion: 1, values: [42] })
    await writeFile(path, '{broken', 'utf8')
    await expect(store.load()).rejects.toThrow('profile_store_corrupt')
    expect(await readFile(path, 'utf8')).toBe('{broken')
  })

  it('serializes concurrent writes without losing earlier values', async () => {
    const path = await testFile()
    const store = new AtomicJsonFile(path, () => ({ schemaVersion: 1 as const, values: [] }), parse)
    const writes = Array.from({ length: 12 }, (_, index) => store.save({ schemaVersion: 1, values: [index] }))
    await Promise.all(writes)
    const result = await store.load()
    expect(result.values).toEqual([11])
    expect(writes).toHaveLength(12)
  })
})
