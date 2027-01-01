import { randomUUID } from 'node:crypto'

interface SelectionRecord<T> {
  value: T
  expiresAt: number
}

/** Bounded in-memory proof that a path/content value came from a Main-owned native dialog. */
export class SelectionTokenStore<T> {
  private readonly records = new Map<string, SelectionRecord<T>>()

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly capacity = 16,
    private readonly now: () => number = () => Date.now(),
    private readonly createToken: () => string = () => randomUUID(),
  ) {}

  issue(value: T): string {
    this.prune()
    while (this.records.size >= this.capacity) {
      const oldest = this.records.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    const token = this.createToken()
    this.records.set(token, { value, expiresAt: this.now() + this.ttlMs })
    return token
  }

  get(token: string): T | undefined {
    const record = this.records.get(token)
    if (record === undefined) return undefined
    if (record.expiresAt <= this.now()) {
      this.records.delete(token)
      return undefined
    }
    return record.value
  }

  consume(token: string): T | undefined {
    const value = this.get(token)
    this.records.delete(token)
    return value
  }

  clear(): void {
    this.records.clear()
  }

  private prune(): void {
    for (const [token, record] of this.records) {
      if (record.expiresAt <= this.now()) this.records.delete(token)
    }
  }
}
