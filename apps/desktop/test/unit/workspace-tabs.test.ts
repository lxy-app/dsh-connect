import { describe, expect, it } from 'vitest'
import {
  MAX_WORKSPACE_TABS,
  activateNextTab,
  activatePreviousTab,
  activateTab,
  activateTabAtIndex,
  closeTab,
  createInitialWorkspaceTabs,
  openTab,
  restoreWorkspaceTabs,
  serializeWorkspaceTabs,
  workspaceTabsReducer,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
} from '../../src/shared/workspace-tabs.js'

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

const A = uuid(1)
const B = uuid(2)
const C = uuid(3)
const D = uuid(4)
const E = uuid(5)
const F = uuid(6)
const G = uuid(7)
const H = uuid(8)
const I = uuid(9)
const J = uuid(10)
const K = uuid(11)
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

function openAll(ids: readonly string[]): WorkspaceTabsState {
  let state = createInitialWorkspaceTabs()
  for (const id of ids) {
    state = openTab(state, id).state
  }
  return state
}

function deepFreezeState(state: WorkspaceTabsState): WorkspaceTabsState {
  Object.freeze(state.openTabs)
  return Object.freeze(state)
}

describe('createInitialWorkspaceTabs', () => {
  it('starts with no open tabs and a null activeTabId', () => {
    expect(createInitialWorkspaceTabs()).toEqual({ openTabs: [], activeTabId: null })
  })

  it('returns a fresh array per call', () => {
    const first = createInitialWorkspaceTabs()
    const second = createInitialWorkspaceTabs()
    expect(first.openTabs).not.toBe(second.openTabs)
  })
})

describe('openTab', () => {
  it('appends a new tab in order, activates it and reports created=true', () => {
    const s0 = createInitialWorkspaceTabs()
    const r1 = openTab(s0, A)
    expect(r1.created).toBe(true)
    expect(r1.activated).toBe(true)
    expect(r1.reason).toBeUndefined()
    expect(r1.state).toEqual({ openTabs: [A], activeTabId: A })

    const r2 = openTab(r1.state, B)
    expect(r2.created).toBe(true)
    expect(r2.state).toEqual({ openTabs: [A, B], activeTabId: B })
    // Original state was not mutated.
    expect(s0).toEqual({ openTabs: [], activeTabId: null })
    expect(r1.state).toEqual({ openTabs: [A], activeTabId: A })
  })

  it('only activates an already-open background tab without duplicating or recreating it', () => {
    const s = openAll([A, B, C]) // active C
    const result = openTab(s, A)
    expect(result.created).toBe(false)
    expect(result.activated).toBe(true)
    expect(result.state.activeTabId).toBe(A)
    expect(result.state.openTabs).toEqual([A, B, C])
    expect(result.state.openTabs).toBe(s.openTabs)
    expect(s.activeTabId).toBe(C)
  })

  it('is a reference-preserving no-op when opening the already-active tab', () => {
    const s = openAll([A, B])
    const result = openTab(s, B)
    expect(result.created).toBe(false)
    expect(result.activated).toBe(true)
    expect(result.state).toBe(s)
  })

  it('keeps at most one tab per connectionId across repeated opens', () => {
    let state = openAll([A, B])
    for (let i = 0; i < 5; i++) {
      state = openTab(state, A).state
      state = openTab(state, B).state
    }
    expect(state.openTabs).toEqual([A, B])
    expect(state.activeTabId).toBe(B)
  })

  it('rejects new tabs at MAX_WORKSPACE_TABS without changing existing tabs or active tab', () => {
    const ids = [A, B, C, D, E, F, G, H, I]
    expect(MAX_WORKSPACE_TABS).toBe(9)
    const full = openAll(ids)
    expect(full.openTabs).toHaveLength(9)
    expect(full.activeTabId).toBe(I)

    const result = openTab(full, J)
    expect(result.created).toBe(false)
    expect(result.activated).toBe(false)
    expect(result.reason).toBe('limit_reached')
    expect(result.state).toBe(full)
    expect(result.state.openTabs).toEqual(ids)
    expect(result.state.activeTabId).toBe(I)
  })

  it('still activates already-open tabs when at the 9-tab limit', () => {
    const full = openAll([A, B, C, D, E, F, G, H, I])
    const backgroundOpen = openTab(full, C)
    expect(backgroundOpen.created).toBe(false)
    expect(backgroundOpen.activated).toBe(true)
    expect(backgroundOpen.state.activeTabId).toBe(C)
    expect(backgroundOpen.state.openTabs).toEqual(full.openTabs)

    const overflow = openTab(backgroundOpen.state, K)
    expect(overflow.created).toBe(false)
    expect(overflow.activated).toBe(false)
    expect(overflow.state.activeTabId).toBe(C)
  })

  it('allows opening a new tab again after closing one from a full tab set', () => {
    const full = openAll([A, B, C, D, E, F, G, H, I])
    const closed = closeTab(full, E)
    expect(closed.openTabs).toHaveLength(8)
    const reopened = openTab(closed, J)
    expect(reopened.created).toBe(true)
    expect(reopened.state.openTabs).toEqual([A, B, C, D, F, G, H, I, J])
    expect(reopened.state.activeTabId).toBe(J)
  })

  it('rejects empty or non-string connectionIds defensively', () => {
    const s = openAll([A])
    for (const bad of ['', null, undefined, 123, {}] as unknown[]) {
      const result = openTab(s, bad as string)
      expect(result.created).toBe(false)
      expect(result.activated).toBe(false)
      expect(result.reason).toBe('invalid_connection_id')
      expect(result.state).toBe(s)
    }
  })
})

describe('activateTab', () => {
  it('activates an open tab without reordering or mutating input', () => {
    const s = openAll([A, B, C])
    const next = activateTab(s, A)
    expect(next.activeTabId).toBe(A)
    expect(next.openTabs).toEqual([A, B, C])
    expect(next.openTabs).toBe(s.openTabs)
    expect(s.activeTabId).toBe(C)
  })

  it('only activates open tabs and preserves reference for unknown or already-active ids', () => {
    const s = openAll([A, B])
    expect(activateTab(s, C)).toBe(s)
    expect(activateTab(s, '')).toBe(s)
    expect(activateTab(s, B)).toBe(s)
  })
})

describe('closeTab', () => {
  it('closing a background tab keeps the active tab and remaining order unchanged', () => {
    const s = openAll([A, B, C, D])
    const activeC = activateTab(s, C)

    const closeBefore = closeTab(activeC, A)
    expect(closeBefore.openTabs).toEqual([B, C, D])
    expect(closeBefore.activeTabId).toBe(C)

    const closeAfter = closeTab(activeC, D)
    expect(closeAfter.openTabs).toEqual([A, B, C])
    expect(closeAfter.activeTabId).toBe(C)

    expect(activeC.openTabs).toEqual([A, B, C, D])
    expect(activeC.activeTabId).toBe(C)
  })

  it('closing an unknown or already-closed tab is a reference-preserving no-op', () => {
    const s = openAll([A, B, C])
    expect(closeTab(s, D)).toBe(s)
    expect(closeTab(s, '')).toBe(s)
  })

  it('closing the active tab prefers the right neighbor', () => {
    const s = openAll([A, B, C, D]) // active D
    const activeB = activateTab(s, B)
    const next = closeTab(activeB, B)
    expect(next.openTabs).toEqual([A, C, D])
    expect(next.activeTabId).toBe(C)

    const activeA = activateTab(s, A)
    expect(closeTab(activeA, A).activeTabId).toBe(B)
  })

  it('closing the rightmost active tab falls back to the left neighbor', () => {
    const s = openAll([A, B, C, D]) // active D (rightmost)
    const next = closeTab(s, D)
    expect(next.openTabs).toEqual([A, B, C])
    expect(next.activeTabId).toBe(C)
  })

  it('closing the only open tab resets activeTabId to null', () => {
    const s = openAll([A])
    const next = closeTab(s, A)
    expect(next.openTabs).toEqual([])
    expect(next.activeTabId).toBeNull()
  })

  it('supports closing every tab sequentially down to an empty state', () => {
    let s = openAll([A, B, C])
    s = closeTab(s, B) // right neighbor C
    expect(s).toEqual({ openTabs: [A, C], activeTabId: C })
    s = closeTab(s, C) // left neighbor A
    expect(s).toEqual({ openTabs: [A], activeTabId: A })
    s = closeTab(s, A)
    expect(s).toEqual({ openTabs: [], activeTabId: null })
    expect(closeTab(s, A)).toBe(s)
  })

  it('never mutates frozen state or openTabs arrays', () => {
    const frozen = deepFreezeState(openAll([A, B, C]))
    expect(closeTab(frozen, B)).toEqual({ openTabs: [A, C], activeTabId: C })
    expect(closeTab(frozen, C)).toEqual({ openTabs: [A, B], activeTabId: B })
    expect(openTab(frozen, D).state.openTabs).toEqual([A, B, C, D])
    expect(activateTab(frozen, A)).toEqual({ openTabs: [A, B, C], activeTabId: A })
    expect(activateNextTab(frozen).activeTabId).toBe(A)
    expect(activatePreviousTab(frozen).activeTabId).toBe(B)
    expect(activateTabAtIndex(frozen, 0).activeTabId).toBe(A)
    expect(frozen).toEqual({ openTabs: [A, B, C], activeTabId: C })
  })
})

describe('activateNextTab / activatePreviousTab (cycle switching)', () => {
  it('cycles forward and wraps from last to first', () => {
    let s = openAll([A, B, C]) // active C
    s = activateNextTab(s) // wraps to A
    expect(s.activeTabId).toBe(A)
    expect(s.openTabs).toEqual([A, B, C])
    s = activateNextTab(s)
    expect(s.activeTabId).toBe(B)
    s = activateNextTab(s)
    expect(s.activeTabId).toBe(C)
  })

  it('cycles backward and wraps from first to last', () => {
    let s = activateTab(openAll([A, B, C]), A)
    s = activatePreviousTab(s) // wraps to C
    expect(s.activeTabId).toBe(C)
    s = activatePreviousTab(s)
    expect(s.activeTabId).toBe(B)
    s = activatePreviousTab(s)
    expect(s.activeTabId).toBe(A)
  })

  it('is a reference-preserving no-op for empty or single-tab lists', () => {
    const empty = createInitialWorkspaceTabs()
    expect(activateNextTab(empty)).toBe(empty)
    expect(activatePreviousTab(empty)).toBe(empty)

    const single = openAll([A])
    expect(activateNextTab(single)).toBe(single)
    expect(activatePreviousTab(single)).toBe(single)
  })

  it('handles a defensive null activeTabId on a non-empty hand-built state', () => {
    const s: WorkspaceTabsState = { openTabs: [A, B, C], activeTabId: null }
    expect(activateNextTab(s).activeTabId).toBe(A)
    expect(activatePreviousTab(s).activeTabId).toBe(C)
  })
})

describe('activateTabAtIndex (Cmd/Ctrl + 1…9)', () => {
  it('activates tabs by 0-based index', () => {
    const s = openAll([A, B, C, D])
    expect(activateTabAtIndex(s, 0).activeTabId).toBe(A)
    expect(activateTabAtIndex(s, 2).activeTabId).toBe(C)
    expect(activateTabAtIndex(s, 3).activeTabId).toBe(D)
    expect(activateTabAtIndex(s, 2).openTabs).toEqual([A, B, C, D])
    expect(activateTabAtIndex(s, 3)).toBe(s) // already active at 3
  })

  it('supports index 8 on a full 9-tab set and ignores out-of-range or fractional indices', () => {
    const full = openAll([A, B, C, D, E, F, G, H, I])
    expect(activateTabAtIndex(full, 8).activeTabId).toBe(I)

    for (const badIndex of [-1, 9, 100, 1.5, NaN, Infinity, -Infinity]) {
      expect(activateTabAtIndex(full, badIndex)).toBe(full)
    }

    const three = openAll([A, B, C])
    for (const badIndex of [-1, 3, 8]) {
      expect(activateTabAtIndex(three, badIndex)).toBe(three)
    }
    expect(activateTabAtIndex(createInitialWorkspaceTabs(), 0).activeTabId).toBeNull()
  })
})

describe('restoreWorkspaceTabs', () => {
  it('restores order and valid activeTabId while ignoring unrelated preference fields', () => {
    const preference = {
      openTabs: [A, B, C],
      activeTabId: B,
      instanceSidebar: 'rail',
      schemaVersion: 1,
    }
    const restored = restoreWorkspaceTabs(preference)
    expect(restored).toEqual({ openTabs: [A, B, C], activeTabId: B })
    expect(restored.openTabs).not.toBe(preference.openTabs)
  })

  it('returns an empty state for malformed roots or non-array openTabs', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      true,
      42,
      'not json object',
      [],
      [A, B],
      {},
      { openTabs: 'not-an-array', activeTabId: A },
      { openTabs: null },
      { activeTabId: A },
    ]
    for (const input of badInputs) {
      expect(restoreWorkspaceTabs(input)).toEqual({ openTabs: [], activeTabId: null })
    }
  })

  it('filters unknown values and non-canonical / nil UUIDs when no known set is supplied', () => {
    const preference = {
      openTabs: [A, 123, null, undefined, {}, [B], '', 'conn-1', A.toUpperCase(), NIL_UUID, B, ` ${C}`, C],
      activeTabId: B,
    }
    expect(restoreWorkspaceTabs(preference)).toEqual({
      openTabs: [A, B, C],
      activeTabId: B,
    })
  })

  it('drops deleted / unknown connectionIds when knownConnectionIds is given (array or Set)', () => {
    const preference = { openTabs: [A, 'conn-gone', B, C, 'deleted-uuid'], activeTabId: 'conn-gone' }
    const knownArray = [A, B, C]
    const knownSet = new Set([A, B, C])

    expect(restoreWorkspaceTabs(preference, knownArray)).toEqual({
      openTabs: [A, B, C],
      activeTabId: A,
    })
    expect(restoreWorkspaceTabs(preference, knownSet)).toEqual({
      openTabs: [A, B, C],
      activeTabId: A,
    })

    // Known-set membership is authoritative and all known tabs filtered out -> null active.
    expect(restoreWorkspaceTabs(preference, [D])).toEqual({
      openTabs: [],
      activeTabId: null,
    })
  })

  it('deduplicates repeated connectionIds preserving first occurrence order', () => {
    const preference = { openTabs: [B, A, B, C, A, B], activeTabId: B }
    expect(restoreWorkspaceTabs(preference)).toEqual({
      openTabs: [B, A, C],
      activeTabId: B,
    })
  })

  it('caps restored tabs at 9 after filtering duplicates and invalid ids', () => {
    const preference = {
      openTabs: ['bad', A, A, B, C, D, E, F, G, H, I, J, K],
      activeTabId: J, // 10th valid unique id, beyond cap
    }
    const restored = restoreWorkspaceTabs(preference)
    expect(restored.openTabs).toEqual([A, B, C, D, E, F, G, H, I])
    expect(restored.openTabs).toHaveLength(MAX_WORKSPACE_TABS)
    expect(restored.activeTabId).toBe(A)
  })

  it('validates activeTabId and falls back to the first restored tab when invalid', () => {
    const openTabs = [A, B, C]
    const invalidActiveValues: unknown[] = [
      D, // not open
      'missing-profile',
      null,
      undefined,
      123,
      { connectionId: A },
      true,
    ]
    for (const activeTabId of invalidActiveValues) {
      expect(restoreWorkspaceTabs({ openTabs, activeTabId })).toEqual({
        openTabs: [A, B, C],
        activeTabId: A,
      })
    }
  })

  it('restores only pending-connection identity data with no runtime state attached', () => {
    const rawTabs: unknown[] = [
      { connectionId: A, phase: 'ready', connected: true },
      A,
      B,
    ]
    const preference = { openTabs: rawTabs, activeTabId: A }
    const restored = restoreWorkspaceTabs(preference)

    expect(Object.keys(restored).sort()).toEqual(['activeTabId', 'openTabs'])
    expect(restored.openTabs).toEqual([A, B])
    expect(restored.openTabs.every((id) => typeof id === 'string')).toBe(true)

    // Mutating the source preference later must not affect the restored state.
    rawTabs.push(C)
    rawTabs.reverse()
    expect(restored.openTabs).toEqual([A, B])
  })
})

describe('serializeWorkspaceTabs', () => {
  it('round-trips through restoreWorkspaceTabs and JSON without sharing arrays', () => {
    const s = activateTab(openAll([A, B, C]), C)
    const serialized = serializeWorkspaceTabs(s)
    expect(JSON.parse(JSON.stringify(serialized))).toEqual({ openTabs: [A, B, C], activeTabId: C })
    expect(restoreWorkspaceTabs(JSON.parse(JSON.stringify(serialized)), [A, B, C])).toEqual(s)

    const mutableCopy = serialized.openTabs as string[]
    mutableCopy.push(D)
    expect(s.openTabs).toEqual([A, B, C])
    expect(serializeWorkspaceTabs(createInitialWorkspaceTabs())).toEqual({
      openTabs: [],
      activeTabId: null,
    })
  })
})

describe('workspaceTabsReducer', () => {
  it('supports useReducer-style dispatch for all actions and preserves no-op references', () => {
    const actions: WorkspaceTabsAction[] = [
      { type: 'openTab', connectionId: A },
      { type: 'openTab', connectionId: B },
      { type: 'openTab', connectionId: C },
      { type: 'activatePreviousTab' }, // B
      { type: 'activateNextTab' }, // C
      { type: 'activateTabAtIndex', index: 0 }, // A
      { type: 'activateTab', connectionId: B }, // B
    ]
    let s = actions.reduce(workspaceTabsReducer, createInitialWorkspaceTabs())
    expect(s).toEqual({ openTabs: [A, B, C], activeTabId: B })

    expect(workspaceTabsReducer(s, { type: 'activateTab', connectionId: 'not-open' })).toBe(s)
    expect(workspaceTabsReducer(s, { type: 'openTab', connectionId: '' })).toBe(s)

    s = workspaceTabsReducer(s, { type: 'closeTab', connectionId: B })
    expect(s).toEqual({ openTabs: [A, C], activeTabId: C })

    s = workspaceTabsReducer(s, {
      type: 'restoreWorkspaceTabs',
      preference: { openTabs: [D, E, D, 'junk'], activeTabId: E },
      knownConnectionIds: new Set([D, E]),
    })
    expect(s).toEqual({ openTabs: [D, E], activeTabId: E })
  })
})
