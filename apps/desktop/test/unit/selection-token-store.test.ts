import { describe, expect, it } from 'vitest'
import { SelectionTokenStore } from '../../src/main/selection-token-store.js'

describe('Main selection tokens', () => {
  it('returns only unexpired Main-owned values and consumes them once', () => {
    let now = 1000
    const tokens = new SelectionTokenStore<string>(100, 2, () => now, () => 'token')
    tokens.issue('selected-path')
    expect(tokens.get('token')).toBe('selected-path')
    expect(tokens.get('token')).toBe('selected-path')
    now = 1099
    expect(tokens.consume('token')).toBe('selected-path')
    expect(tokens.consume('token')).toBeUndefined()
    tokens.issue('expired-path')
    now = 1199
    expect(tokens.get('token')).toBeUndefined()
  })

  it('evicts the oldest selection beyond capacity and can clear all selections', () => {
    let index = 0
    const tokens = new SelectionTokenStore<number>(1000, 2, () => 0, () => `token-${index++}`)
    tokens.issue(1)
    tokens.issue(2)
    tokens.issue(3)
    expect(tokens.get('token-0')).toBeUndefined()
    expect(tokens.get('token-1')).toBe(2)
    expect(tokens.get('token-2')).toBe(3)
    tokens.clear()
    expect(tokens.get('token-2')).toBeUndefined()
  })
})
