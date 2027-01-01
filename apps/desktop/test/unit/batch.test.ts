import { describe, expect, it } from 'vitest'
import {
  CONNECTION_BATCH_LIMIT,
  normalizeConnectionIds,
  openedConnectionIds,
  runConnectionBatch,
} from '../../src/main/connection/batch.js'

const firstId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'

describe('connection batch controls', () => {
  it('deduplicates canonical connection ids without changing their order', () => {
    expect(normalizeConnectionIds([firstId, secondId, firstId])).toEqual([firstId, secondId])
  })

  it.each([
    null,
    'not-an-array',
    [firstId, 'not-a-uuid'],
    Array.from({ length: CONNECTION_BATCH_LIMIT + 1 }, () => firstId),
  ])('rejects an invalid or oversized batch: %j', (input) => {
    expect(() => normalizeConnectionIds(input)).toThrow('profile_invalid')
  })

  it('selects only connections that were already opened by the user', () => {
    expect(openedConnectionIds([
      { profile: { connectionId: firstId }, runtime: { desiredState: 'connected', phase: 'ready' } },
      { profile: { connectionId: secondId }, runtime: { desiredState: 'disconnected', phase: 'disconnected' } },
    ])).toEqual([firstId])
  })

  it('includes failed user attempts but not clean disconnected profiles', () => {
    expect(openedConnectionIds([
      { profile: { connectionId: firstId }, runtime: { desiredState: 'disconnected', phase: 'error' } },
      { profile: { connectionId: secondId }, runtime: { desiredState: 'disconnected', phase: 'disconnected' } },
    ])).toEqual([firstId])
  })

  it('bounds concurrency, preserves result order and isolates individual failures', async () => {
    let active = 0
    let maximumActive = 0
    const connectionIds = Array.from({ length: 12 }, (_, index) => `connection-${index}`)
    const results = await runConnectionBatch(connectionIds, async (connectionId) => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      await new Promise((resolve) => setTimeout(resolve, connectionId === 'connection-0' ? 15 : 2))
      active -= 1
      if (connectionId === 'connection-3') throw new Error('profile_not_found')
      if (connectionId === 'connection-5') throw new Error('unsafe detail must not escape')
    })
    expect(maximumActive).toBe(4)
    expect(results.map(({ connectionId }) => connectionId)).toEqual(connectionIds)
    expect(results[3]).toEqual({ connectionId: 'connection-3', ok: false, errorCode: 'profile_not_found' })
    expect(results[5]).toEqual({ connectionId: 'connection-5', ok: false, errorCode: 'connection_action_failed' })
    expect(results.filter(({ ok }) => ok)).toHaveLength(10)
  })
})
