/**
 * Pure state model for multi-connection workspace tabs (docs/36 §3, §4).
 *
 * Boundary rules:
 * - Pure ECMAScript only (no Node, Electron or React imports).
 * - At most one tab per Profile / `connectionId`: `openTabs` is an ordered list of unique
 *   `connectionId`s capped at `MAX_WORKSPACE_TABS`; `activeTabId` is `connectionId | null`.
 * - For states produced by this module, `activeTabId === null` iff `openTabs` is empty.
 * - The model stores tab identity and order only, never connection runtime / SSH phase.
 *   Tabs restored from local preferences are "pending connection" placeholders: restoring
 *   never initiates connections, and callers must only connect after an explicit user action
 *   (docs/36 §4.5). Whether a tab is currently connected comes from runtime snapshots outside
 *   this model.
 * - All transitions are immutable and return the same `state` reference on no-ops so React
 *   `useState` / `useReducer` can bail out without re-rendering.
 */

import { isCanonicalUuid, isPlainRecord } from './profile.js'

/** Maximum simultaneously open connection tabs (docs/36 §4.4). */
export const MAX_WORKSPACE_TABS = 9

export interface WorkspaceTabsState {
  /** Ordered unique `connectionId`s of open tabs. */
  readonly openTabs: readonly string[]
  /** Active `connectionId`, or `null` when no tab is active (empty state). */
  readonly activeTabId: string | null
}

/** Minimal non-sensitive shape persisted in local UI preferences (docs/36 §9.1). */
export interface WorkspaceTabsPreference {
  readonly openTabs: readonly string[]
  readonly activeTabId: string | null
}

export type OpenTabRejectionReason = 'limit_reached' | 'invalid_connection_id'

export interface OpenTabResult {
  readonly state: WorkspaceTabsState
  /**
   * True only when a brand-new tab was added and activated.
   * Callers should initiate a connection only when `created` is true; reopening an
   * already-open tab (even a disconnected one) must not implicitly reconnect (docs/36 §4.1).
   */
  readonly created: boolean
  /** True when `connectionId` is the active tab after this call. False only when rejected. */
  readonly activated: boolean
  /** Present when the tab could not be opened or activated. */
  readonly reason?: OpenTabRejectionReason
}

export type WorkspaceTabsAction =
  | { readonly type: 'openTab'; readonly connectionId: string }
  | { readonly type: 'activateTab'; readonly connectionId: string }
  | { readonly type: 'closeTab'; readonly connectionId: string }
  | { readonly type: 'activateNextTab' }
  | { readonly type: 'activatePreviousTab' }
  | { readonly type: 'activateTabAtIndex'; readonly index: number }
  | {
      readonly type: 'restoreWorkspaceTabs'
      readonly preference: unknown
      readonly knownConnectionIds?: Iterable<string>
    }

export function createInitialWorkspaceTabs(): WorkspaceTabsState {
  return { openTabs: [], activeTabId: null }
}

/**
 * Opens a new tab at the end and activates it, or only activates it when already open.
 * When `MAX_WORKSPACE_TABS` tabs are already open, opening a *new* `connectionId` is rejected
 * without touching existing tabs or the active tab; opening an already-open tab still activates it.
 */
export function openTab(state: WorkspaceTabsState, connectionId: string): OpenTabResult {
  if (typeof connectionId !== 'string' || connectionId.length === 0) {
    return { state, created: false, activated: false, reason: 'invalid_connection_id' }
  }
  if (state.openTabs.includes(connectionId)) {
    return { state: activateTab(state, connectionId), created: false, activated: true }
  }
  if (state.openTabs.length >= MAX_WORKSPACE_TABS) {
    return { state, created: false, activated: false, reason: 'limit_reached' }
  }
  return {
    state: { openTabs: [...state.openTabs, connectionId], activeTabId: connectionId },
    created: true,
    activated: true,
  }
}

/** Activates `connectionId` only if it is already an open tab; otherwise a no-op. */
export function activateTab(state: WorkspaceTabsState, connectionId: string): WorkspaceTabsState {
  if (state.activeTabId === connectionId) return state
  if (!state.openTabs.includes(connectionId)) return state
  return { openTabs: state.openTabs, activeTabId: connectionId }
}

/**
 * Closes an open tab (caller is responsible for tearing down its view / connection).
 * - Closing a background tab keeps `activeTabId` unchanged.
 * - Closing the active tab activates the right neighbor, else the left neighbor,
 *   else `null` when the last tab was closed.
 * - Closing a tab that is not open is a no-op.
 */
export function closeTab(state: WorkspaceTabsState, connectionId: string): WorkspaceTabsState {
  const index = state.openTabs.indexOf(connectionId)
  if (index < 0) return state

  const nextOpenTabs = [...state.openTabs.slice(0, index), ...state.openTabs.slice(index + 1)]
  if (state.activeTabId !== connectionId) {
    return { openTabs: nextOpenTabs, activeTabId: state.activeTabId }
  }

  const nextActiveId = nextOpenTabs[index] ?? nextOpenTabs[nextOpenTabs.length - 1] ?? null
  return { openTabs: nextOpenTabs, activeTabId: nextActiveId }
}

/** Activates the next open tab, wrapping from the last tab to the first. */
export function activateNextTab(state: WorkspaceTabsState): WorkspaceTabsState {
  const length = state.openTabs.length
  if (length === 0) return state
  const activeIndex = state.activeTabId === null ? -1 : state.openTabs.indexOf(state.activeTabId)
  const nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % length
  const nextId = state.openTabs[nextIndex]
  if (nextId === undefined) return state
  return activateTab(state, nextId)
}

/** Activates the previous open tab, wrapping from the first tab to the last. */
export function activatePreviousTab(state: WorkspaceTabsState): WorkspaceTabsState {
  const length = state.openTabs.length
  if (length === 0) return state
  const activeIndex = state.activeTabId === null ? -1 : state.openTabs.indexOf(state.activeTabId)
  const prevIndex = activeIndex < 0 ? length - 1 : (activeIndex - 1 + length) % length
  const prevId = state.openTabs[prevIndex]
  if (prevId === undefined) return state
  return activateTab(state, prevId)
}

/**
 * Activates the open tab at a 0-based `index` (e.g. `Cmd/Ctrl + 1…9` passes `digit - 1`).
 * Out-of-range or non-integer indices never wrap and are no-ops.
 */
export function activateTabAtIndex(state: WorkspaceTabsState, index: number): WorkspaceTabsState {
  if (!Number.isInteger(index) || index < 0 || index >= state.openTabs.length) return state
  const targetId = state.openTabs[index]
  if (targetId === undefined) return state
  return activateTab(state, targetId)
}

/**
 * Restores tab state from an untrusted local preference value (parsed JSON, `unknown`).
 * Never throws; malformed roots or `openTabs` produce an empty initial state.
 *
 * Sanitization rules:
 * - Extra sibling fields in the preference object (such as `instanceSidebar`) are ignored.
 * - Non-string / malformed entries and non-canonical UUIDs are skipped. When
 *   `knownConnectionIds` is provided (existing Profile ids), membership in that set is
 *   authoritative so deleted/unknown profiles are dropped; otherwise `isCanonicalUuid` is used.
 * - Duplicate `connectionId`s keep their first position; order is preserved.
 * - At most `MAX_WORKSPACE_TABS` tabs are kept (first valid unique entries win).
 * - `activeTabId` is kept only if present in the final `openTabs`; otherwise it falls back
 *   to the first restored tab, or `null` when nothing was restored.
 *
 * All restored tabs are pending-connection placeholders; this function never triggers SSH.
 */
export function restoreWorkspaceTabs(
  preference: unknown,
  knownConnectionIds?: Iterable<string>,
): WorkspaceTabsState {
  if (!isPlainRecord(preference) || !Array.isArray(preference.openTabs)) {
    return createInitialWorkspaceTabs()
  }

  const allowedIds = knownConnectionIds === undefined ? null : new Set(knownConnectionIds)
  const seen = new Set<string>()
  const openTabs: string[] = []
  const rawTabs: readonly unknown[] = preference.openTabs

  for (const candidate of rawTabs) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    const isKnown = allowedIds !== null ? allowedIds.has(candidate) : isCanonicalUuid(candidate)
    if (!isKnown || seen.has(candidate)) continue
    seen.add(candidate)
    openTabs.push(candidate)
    if (openTabs.length >= MAX_WORKSPACE_TABS) break
  }

  const rawActive: unknown = preference.activeTabId
  const activeTabId =
    typeof rawActive === 'string' && openTabs.includes(rawActive) ? rawActive : (openTabs[0] ?? null)

  return { openTabs, activeTabId }
}

/** Builds a fresh, JSON-serializable preference payload without sharing mutable arrays. */
export function serializeWorkspaceTabs(state: WorkspaceTabsState): WorkspaceTabsPreference {
  return { openTabs: [...state.openTabs], activeTabId: state.activeTabId }
}

/**
 * React `useReducer` adapter. Note that reducer actions cannot return `created`; in event
 * handlers that must start a connection on creation, call `openTab(state, id)` directly,
 * apply `result.state` via `setState`, and connect only when `result.created` is true
 * (never trigger side effects inside a `setState` updater).
 */
export function workspaceTabsReducer(
  state: WorkspaceTabsState,
  action: WorkspaceTabsAction,
): WorkspaceTabsState {
  switch (action.type) {
    case 'openTab':
      return openTab(state, action.connectionId).state
    case 'activateTab':
      return activateTab(state, action.connectionId)
    case 'closeTab':
      return closeTab(state, action.connectionId)
    case 'activateNextTab':
      return activateNextTab(state)
    case 'activatePreviousTab':
      return activatePreviousTab(state)
    case 'activateTabAtIndex':
      return activateTabAtIndex(state, action.index)
    case 'restoreWorkspaceTabs':
      return restoreWorkspaceTabs(action.preference, action.knownConnectionIds)
  }
}
