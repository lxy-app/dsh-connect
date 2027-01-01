import { isCanonicalUuid } from '../../shared/profile.js'
import type { BatchConnectionResult } from '../../shared/shell-contract.js'
import { isConnectionOpen, type RuntimeConnection } from '../../shared/connection.js'

export const CONNECTION_BATCH_LIMIT = 1000
export const CONNECTION_BATCH_CONCURRENCY = 4

export function normalizeConnectionIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > CONNECTION_BATCH_LIMIT) throw new Error('profile_invalid')
  const result: string[] = []
  const seen = new Set<string>()
  for (const connectionId of value) {
    if (!isCanonicalUuid(connectionId)) throw new Error('profile_invalid')
    if (seen.has(connectionId)) continue
    seen.add(connectionId)
    result.push(connectionId)
  }
  return result
}

export function openedConnectionIds(snapshots: ReadonlyArray<{
  profile: { connectionId: string }
  runtime: Pick<RuntimeConnection, 'desiredState' | 'phase'>
}>): string[] {
  return snapshots
    .filter(({ runtime }) => isConnectionOpen(runtime))
    .map(({ profile }) => profile.connectionId)
}

function safeBatchErrorCode(error: unknown): string {
  if (error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/u.test(error.message)) return error.message
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code)) return code
  }
  return 'connection_action_failed'
}

export async function runConnectionBatch(
  connectionIds: readonly string[],
  action: (connectionId: string) => Promise<void | BatchConnectionResult>,
  concurrency = CONNECTION_BATCH_CONCURRENCY,
): Promise<BatchConnectionResult[]> {
  const results = new Array<BatchConnectionResult>(connectionIds.length)
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < connectionIds.length) {
      const index = nextIndex
      nextIndex += 1
      const connectionId = connectionIds[index]
      if (connectionId === undefined) return
      try {
        const outcome = await action(connectionId)
        if (outcome !== undefined && outcome.ok === false) {
          results[index] = {
            connectionId,
            ok: false,
            errorCode: typeof outcome.errorCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(outcome.errorCode)
              ? outcome.errorCode
              : 'connection_action_failed',
          }
        } else {
          results[index] = { connectionId, ok: true }
        }
      } catch (error) {
        results[index] = { connectionId, ok: false, errorCode: safeBatchErrorCode(error) }
      }
    }
  }
  const workerCount = Math.min(Math.max(1, concurrency), connectionIds.length)
  await Promise.all(Array.from({ length: workerCount }, async () => worker()))
  return results
}
