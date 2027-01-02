import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isConnectionOpen, type ConnectionPhase, type RuntimeConnection, type ViewState } from '../shared/connection.js'
import { DEFAULT_PROFILE_COLOR, resolveProfileColor } from '../shared/profile.js'
import type { ConnectionProfileV1, SaveProfileInput } from '../shared/profile.js'
import type {
  BatchConnectionResult,
  ShellCommand,
  ShellConnectionSnapshot,
  ShellInteractionPrompt,
  ShellPresentationMode,
  ShellWindowContextInfo,
  WorkspaceCommand,
} from '../shared/shell-contract.js'
import {
  closeTab,
  createInitialWorkspaceTabs,
  MAX_WORKSPACE_TABS,
  openTab,
  restoreWorkspaceTabs,
  serializeWorkspaceTabs,
  type WorkspaceTabsState,
} from '../shared/workspace-tabs.js'
import { SidebarPopover, SidebarResizeHandle, sidebarWidth, type SidebarPanel } from './SidebarControls.js'
import { desktopApi } from './api.js'
import { SshConfigDialog } from './SshConfigDialog.js'
import { ProfileTransferDialog } from './ProfileTransferDialog.js'
import brandDark from './assets/brand-dark.png'
import brandLight from './assets/brand-light.png'
import { applyTheme, readThemePreference, resolveTheme, subscribeSystemTheme, systemPrefersDark, writeThemePreference, type ThemePreference } from './theme.js'

const THEME_OPTIONS: readonly (readonly [ThemePreference, string])[] = [['system', '系统'], ['light', '浅色'], ['dark', '深色']]

const phaseLabels: Record<ConnectionPhase, string> = {
  disconnected: '未连接',
  validating: '校验配置',
  listener_starting: '准备本地监听',
  ssh_connecting: '连接 SSH',
  host_key_confirmation: '核对主机密钥',
  web_checking: '检查 DSH Web',
  ready: '已连接',
  degraded: 'Web 异常',
  reconnecting: '正在重连',
  error: '连接失败',
  disconnecting: '正在断开',
}

const viewStateLabels: Record<ViewState, string> = {
  none: '无打开页面',
  creating: '页面加载中',
  active: '页面运行中',
  hibernated: '页面已休眠',
}

const UI_PREFERENCES_KEY = 'dshc.desktop.workspace-ui.v1'
// Unique per JS page load: distinguishes preferences persisted by a previous page load (cold start restore)
// from leftovers written by an earlier App mount within the same page lifetime (e.g. test remounts).
const PAGE_SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
type SidebarMode = 'expanded' | 'rail'

function readUiPreferences(): { tabsPreference: unknown; sidebarMode: SidebarMode; width?: number; fromCurrentPageSession: boolean } {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(UI_PREFERENCES_KEY) ?? 'null')
    if (typeof value !== 'object' || value === null) return { tabsPreference: null, sidebarMode: 'expanded', fromCurrentPageSession: false }
    const sidebarMode = Reflect.get(value, 'sidebarMode') === 'rail' ? 'rail' : 'expanded'
    return {
      tabsPreference: value,
      sidebarMode,
      width: sidebarWidth(Reflect.get(value, 'sidebarWidth')),
      fromCurrentPageSession: Reflect.get(value, 'writerSession') === PAGE_SESSION_ID,
    }
  } catch {
    return { tabsPreference: null, sidebarMode: 'expanded', fromCurrentPageSession: false }
  }
}

function hostSummary(profile: ConnectionProfileV1): string {
  const user = profile.ssh.user === undefined ? '' : `${profile.ssh.user}@`
  return `${user}${profile.ssh.target} · :${profile.remote.port}`
}

function avatarLetter(profile: ConnectionProfileV1): string {
  return Array.from(profile.displayName.trim())[0]?.toUpperCase() ?? 'D'
}

export function keyboardEventToShellCommand(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
): ShellCommand | null {
  const modifier = event.metaKey || event.ctrlKey
  if (!modifier || event.altKey) return null
  if (!event.shiftKey && event.key.toLowerCase() === 'k') return { type: 'open-switcher' }
  if (event.shiftKey) {
    if (event.code === 'BracketLeft' || event.key === '[' || event.key === '{') return { type: 'previous-tab' }
    if (event.code === 'BracketRight' || event.key === ']' || event.key === '}') return { type: 'next-tab' }
    return null
  }
  if (/^[1-9]$/u.test(event.key)) return { type: 'select-tab', index: Number(event.key) }
  const codeMatch = /^Digit([1-9])$/u.exec(event.code)
  if (codeMatch !== null && codeMatch[1] !== undefined) return { type: 'select-tab', index: Number(codeMatch[1]) }
  return null
}

export function profileMatchesQuery(profile: ConnectionProfileV1, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = [
    profile.displayName,
    profile.group ?? '',
    profile.ssh.target,
    String(profile.remote.port),
  ].join('\n').toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

function normalizedGroup(group: string | undefined): string | undefined {
  const trimmed = group?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

interface GroupSection {
  key: string
  label: string
  group: string | undefined
  items: ShellConnectionSnapshot[]
}

const UNGROUPED_KEY = '__ungrouped__'

function buildGroupSections(items: ShellConnectionSnapshot[], dragging: boolean): GroupSection[] {
  const named = new Map<string, GroupSection>()
  const ungrouped: ShellConnectionSnapshot[] = []
  for (const item of items) {
    const group = normalizedGroup(item.profile.group)
    if (group === undefined) {
      ungrouped.push(item)
      continue
    }
    const existing = named.get(group)
    if (existing !== undefined) existing.items.push(item)
    else named.set(group, { key: `group:${group}`, label: group, group, items: [item] })
  }
  const sections = [...named.values()]
  if (ungrouped.length > 0 || dragging) {
    sections.push({ key: UNGROUPED_KEY, label: '未分组', group: undefined, items: ungrouped })
  }
  return sections
}

/**
 * Minimal metadata patch input: carries identity + profileRevision optimistic lock and only the
 * caller's patch fields. `ssh` keeps only target + optional configPath because Main's profile.save
 * handler reads `value.ssh.configPath` and `SaveProfileInput` types `ssh.target`; profileRevision
 * rejects stale transport/config refs instead of rolling back concurrent edits.
 */
export function toSaveProfileInput(
  profile: Pick<ConnectionProfileV1, 'connectionId' | 'profileRevision' | 'ssh'>,
  patch: Partial<SaveProfileInput>,
): SaveProfileInput {
  const sshRef: { target: string; configPath?: string } = { target: profile.ssh.target }
  if (profile.ssh.configPath !== undefined) sshRef.configPath = profile.ssh.configPath
  return { connectionId: profile.connectionId, profileRevision: profile.profileRevision, ssh: sshRef, ...patch } as SaveProfileInput
}

function sameSshDraft(a: NonNullable<SaveProfileInput['ssh']>, b: ConnectionProfileV1['ssh']): boolean {
  return a.target === b.target &&
    a.port === b.port &&
    a.user === b.user &&
    a.authMethod === b.authMethod &&
    a.privateKeyPath === b.privateKeyPath &&
    a.configPath === b.configPath &&
    a.credentialId === b.credentialId
}

/** Profile whose endpoint the live tunnel actually uses when saved profile is pending reconnect. */
export function liveEndpointProfile(snapshot: Pick<ShellConnectionSnapshot, 'profile' | 'runtimeProfile' | 'needsReconnectForProfile'>): ConnectionProfileV1 {
  return snapshot.needsReconnectForProfile && snapshot.runtimeProfile !== undefined ? snapshot.runtimeProfile : snapshot.profile
}

/** True while the import dialog is busy previewing or applying; Escape must not dismiss it then. */
export function isImportDialogBusyLayer(layer: HTMLElement | null): boolean {
  if (layer === null) return false
  if (layer.textContent?.includes('正在等待你选择配置包') === true) return true
  return Array.from(layer.querySelectorAll('button.primary')).some(
    (button) => button instanceof HTMLButtonElement && button.disabled,
  )
}

/** Builds create payload or dirty-only edit patch carrying profileRevision (never stale favorite). */
export function buildProfileFormPatch(initial: ConnectionProfileV1 | undefined, form: SaveProfileInput): SaveProfileInput {
  const group = (form.group ?? '').trim()
  const note = form.note !== undefined && form.note.trim() !== '' ? form.note : ''
  const normalizedSsh = { ...(form.ssh ?? { target: '' }) }
  // Own-property undefined instructs updateConnectionProfile to delete stale privateKeyPath;
  // createConnectionProfile also omits undefined values.
  if (normalizedSsh.authMethod !== 'private_key') normalizedSsh.privateKeyPath = undefined
  if (initial === undefined) {
    const input: SaveProfileInput = {
      displayName: form.displayName,
      ssh: { ...normalizedSsh },
      group,
      note,
    }
    if (form.color !== undefined) input.color = form.color
    if (form.favorite !== undefined) input.favorite = form.favorite
    if (form.remote !== undefined) input.remote = { ...form.remote }
    if (form.local !== undefined) input.local = { ...form.local }
    if (form.reconnect !== undefined) input.reconnect = { ...form.reconnect }
    return input
  }

  const sshDirty = !sameSshDraft(normalizedSsh, initial.ssh)
  const patch = toSaveProfileInput(initial, {})
  patch.profileRevision = form.profileRevision ?? initial.profileRevision
  if (sshDirty) patch.ssh = normalizedSsh
  if (form.displayName !== initial.displayName) patch.displayName = form.displayName
  if (form.color !== undefined && form.color !== initial.color) patch.color = form.color
  if (group !== (initial.group ?? '')) patch.group = group
  if ((form.note ?? '') !== (initial.note ?? '')) patch.note = note
  if ((form.remote?.port ?? initial.remote.port) !== initial.remote.port || (form.remote?.host ?? initial.remote.host) !== initial.remote.host) {
    patch.remote = { host: '127.0.0.1', port: form.remote?.port ?? initial.remote.port }
  }
  if ((form.local?.port ?? initial.local.port) !== initial.local.port) {
    patch.local = { host: '127.0.0.1', port: form.local?.port ?? initial.local.port }
  }
  if (
    (form.reconnect?.enabled ?? initial.reconnect.enabled) !== initial.reconnect.enabled ||
    (form.reconnect?.maxAttempts ?? initial.reconnect.maxAttempts) !== initial.reconnect.maxAttempts
  ) {
    patch.reconnect = {
      enabled: form.reconnect?.enabled ?? initial.reconnect.enabled,
      maxAttempts: form.reconnect?.maxAttempts ?? initial.reconnect.maxAttempts,
    }
  }
  return patch
}

const blankForm = (): SaveProfileInput => ({
  displayName: '',
  color: DEFAULT_PROFILE_COLOR,
  favorite: false,
  group: '',
  note: '',
  ssh: { target: '', user: '', port: 22, authMethod: 'agent' },
  remote: { host: '127.0.0.1', port: 3080 },
  reconnect: { enabled: true, maxAttempts: 5 },
})

const PROFILE_COLOR_OPTIONS = [
  { color: '#4176E6', name: 'DSH 蓝', shortName: '蓝色' },
  { color: '#168AAD', name: '青色', shortName: '青色' },
  { color: '#2A9D8F', name: '青绿色', shortName: '青绿' },
  { color: '#4B9560', name: '绿色', shortName: '绿色' },
  { color: '#B7791F', name: '琥珀色', shortName: '琥珀' },
  { color: '#C65D2E', name: '橙色', shortName: '橙色' },
  { color: '#B84A50', name: '红色', shortName: '红色' },
  { color: '#64748B', name: '石灰色', shortName: '石灰' },
] as const

/** The color picker writes canonical six-digit hex while legacy Profile values remain readable. */
export function normalizeProfileColorHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toUpperCase()
  return /^#[0-9A-F]{6}$/u.test(normalized) ? normalized : undefined
}

/** Chooses the more readable ink for hex avatars; named legacy colors keep the existing white ink. */
export function profileColorTextColor(value: string): '#0f1115' | '#ffffff' {
  const hex = value.trim().replace(/^#/u, '')
  if (![3, 4, 6, 8].includes(hex.length) || !/^[0-9a-fA-F]+$/u.test(hex)) return '#ffffff'
  const rgbHex = hex.length <= 4
    ? Array.from(hex.slice(0, 3), (channel) => channel + channel).join('')
    : hex.slice(0, 6)
  const channels = [0, 2, 4].map((index) => parseInt(rgbHex.slice(index, index + 2), 16) / 255)
  const linear = channels.map((channel) => channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4))
  const [red = 0, green = 0, blue = 0] = linear
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
  const whiteContrast = 1.05 / (luminance + 0.05)
  const darkContrast = (luminance + 0.05) / 0.05
  return darkContrast > whiteContrast ? '#0f1115' : '#ffffff'
}

function profileColorKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  const group = event.currentTarget.closest('[role="radiogroup"]')
  if (group === null) return
  const options = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
  const currentIndex = options.indexOf(event.currentTarget)
  if (currentIndex < 0) return
  event.preventDefault()
  const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
  const next = options[(currentIndex + delta + options.length) % options.length]
  if (next === undefined) return
  next.focus()
  next.click()
}

export function isPromptNotFoundError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return message.includes('prompt_not_found')
}

/** Merges a live push without duplicating promptIds, superseding older generations or appending stale ones. */
export function enqueuePrompt(current: ShellInteractionPrompt[], next: ShellInteractionPrompt): ShellInteractionPrompt[] {
  if (current.some((item) => item.connectionId === next.connectionId && item.generation > next.generation)) return current
  const remaining = current.filter(
    (item) => item.connectionId !== next.connectionId || item.generation >= next.generation,
  )
  const existingIndex = remaining.findIndex((item) => item.promptId === next.promptId)
  if (existingIndex >= 0) {
    const nextQueue = [...remaining]
    nextQueue[existingIndex] = next
    return nextQueue
  }
  return [...remaining, next]
}

/** Merges pending prompts fetched on mount with live pushes without reordering already-shown head prompts. */
export function mergeFetchedPrompts(
  current: ShellInteractionPrompt[],
  fetched: readonly ShellInteractionPrompt[],
): ShellInteractionPrompt[] {
  return fetched.reduce<ShellInteractionPrompt[]>((acc, item) => enqueuePrompt(acc, item), current)
}

/** Drops prompts invalidated by a newer generation or changed phase on the owning connection only. */
export function filterPromptsForRuntime(
  prompts: ShellInteractionPrompt[],
  connectionId: string,
  runtime: Pick<RuntimeConnection, 'generation' | 'phase'>,
): ShellInteractionPrompt[] {
  const next = prompts.filter(
    (item) => item.connectionId !== connectionId || (item.generation === runtime.generation && item.phase === runtime.phase),
  )
  return next.length === prompts.length ? prompts : next
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
}

function handleFocusTrap(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return
  const container = event.currentTarget
  const items = focusableElements(container)
  const first = items[0]
  const last = items[items.length - 1]
  if (first === undefined || last === undefined) {
    event.preventDefault()
    return
  }
  const active = document.activeElement
  const outside = !(active instanceof Node) || !container.contains(active)
  if (event.shiftKey && (outside || active === first)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (outside || active === last)) {
    event.preventDefault()
    first.focus()
  }
}

function useModalFocus<T extends HTMLElement>(initialFocusRef?: React.RefObject<HTMLElement | null>): {
  containerRef: React.RefObject<T | null>
  onKeyDown: (event: React.KeyboardEvent<T>) => void
} {
  const containerRef = useRef<T>(null)
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = containerRef.current
    const target = initialFocusRef?.current ?? (container !== null ? focusableElements(container)[0] ?? null : null)
    target?.focus()
    return () => {
      if (previous !== null && document.contains(previous)) previous.focus()
    }
  }, [initialFocusRef])
  return { containerRef, onKeyDown: handleFocusTrap }
}

interface InstanceMenuState {
  profile: ConnectionProfileV1
  x: number
  y: number
}

function InstanceActionMenu({ state, canReload, onClose, onReload, onEdit, onDelete }: {
  state: InstanceMenuState
  canReload: boolean
  onClose: () => void
  onReload: (profile: ConnectionProfileV1) => void
  onEdit: (profile: ConnectionProfileV1) => void
  onDelete: (profile: ConnectionProfileV1) => void
}) {
  const { containerRef, onKeyDown } = useModalFocus<HTMLDivElement>()
  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>, direction: 1 | -1): void => {
    const items = focusableElements(containerRef.current as HTMLElement)
    if (items.length === 0) return
    const current = items.findIndex((item) => item === document.activeElement)
    const next = (current + direction + items.length) % items.length
    event.preventDefault()
    items[next]?.focus()
  }
  return (
    <div className="instance-menu-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        ref={containerRef}
        className="instance-menu"
        role="menu"
        aria-label={`管理实例 ${state.profile.displayName}`}
        style={{ left: state.x, top: state.y }}
        onKeyDown={(event) => {
          onKeyDown(event)
          if (event.key === 'ArrowDown') moveFocus(event, 1)
          else if (event.key === 'ArrowUp') moveFocus(event, -1)
        }}
      >
        <div className="instance-menu-heading">
          <strong>{state.profile.displayName}</strong>
          <span>{hostSummary(state.profile)}</span>
        </div>
        {canReload && <button type="button" role="menuitem" title="保留 SSH、登录状态和页面数据；未提交草稿可能丢失" onClick={() => onReload(state.profile)}>重新加载页面</button>}
        <button type="button" role="menuitem" onClick={() => onEdit(state.profile)}>编辑实例</button>
        <div className="instance-menu-separator" role="separator" />
        <button type="button" role="menuitem" className="danger" onClick={() => onDelete(state.profile)}>删除实例</button>
      </div>
    </div>
  )
}

function deleteFailureMessage(cause: unknown): string {
  const code = cause instanceof Error ? cause.message : ''
  if (code.includes('profile_disconnect_failed')) return '本地连接未能正常关闭，实例配置和 Web 数据仍保留。请重试。'
  if (code.includes('profile_web_data_clear_failed')) return '本地 Web 数据未清除，实例配置仍保留。请重试；不会继续删除配置。'
  if (code.includes('profile_store_delete_failed')) return '本地 Web 数据已清除，但实例配置删除失败。请重试删除配置。'
  if (code.includes('profile_not_found')) return '该实例已不存在，关闭弹窗即可。'
  return '删除未完成，无法确认各步骤结果。请重试；持续失败时请导出脱敏诊断。'
}

function DeleteInstanceDialog({ profile, busy, error, onCancel, onConfirm }: {
  profile: ConnectionProfileV1
  busy: boolean
  error?: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { containerRef, onKeyDown } = useModalFocus<HTMLDivElement>(cancelRef)
  return (
    <div className="modal-backdrop">
      <div
        ref={containerRef}
        className="delete-instance-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`删除实例 ${profile.displayName}`}
        onKeyDown={onKeyDown}
      >
        <span className="eyebrow">DELETE LOCAL INSTANCE</span>
        <h2>删除“{profile.displayName}”实例？</h2>
        <p className="delete-instance-target">{hostSummary(profile)}</p>
        <div className="delete-impact">
          <strong>将删除：</strong>
          <ul>
            <li>本机保存的实例配置；</li>
            <li>该实例的本地登录状态、缓存及其他 Web 数据；</li>
            <li>对应的本地连接和页签。</li>
          </ul>
        </div>
        <p className="delete-remote-note">不会停止远端 DSH 或 Agent，也不会删除远端会话和文件。当前未提交的本地页面草稿可能丢失。</p>
        {error !== undefined && <div className="error-banner" role="alert">{error}</div>}
        <div className="form-actions">
          <button ref={cancelRef} type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button>
          <button type="button" className="button danger" disabled={busy} onClick={onConfirm}>{busy ? '删除中…' : '删除实例'}</button>
        </div>
      </div>
    </div>
  )
}

export function profileFormRequiresReconnect(initial: ConnectionProfileV1 | undefined, form: SaveProfileInput): boolean {
  if (initial === undefined) return false
  return !sameSshDraft(form.ssh ?? { target: '' }, initial.ssh) ||
    JSON.stringify(form.remote) !== JSON.stringify(initial.remote) ||
    JSON.stringify(form.local) !== JSON.stringify(initial.local) ||
    JSON.stringify(form.reconnect) !== JSON.stringify(initial.reconnect)
}

function profileFormDraftSnapshot(form: SaveProfileInput): string {
  return JSON.stringify({
    ...form,
    group: form.group ?? '',
    note: form.note ?? '',
    ssh: {
      ...form.ssh,
      privateKeyPath: form.ssh.authMethod === 'private_key' ? form.ssh.privateKeyPath : undefined,
    },
  })
}

function profileFormErrorMessage(cause: unknown): string {
  const code = cause instanceof Error ? cause.message : ''
  if (code.includes('stale_profile_revision')) return '实例已在其他窗口更新。当前修改已保留，可加载最新配置后重新编辑，或继续核对后重试。'
  if (code.includes('local_port_unavailable')) return '固定本地端口已被其他实例占用。请释放冲突端口后再保存，不会自动更换端口。'
  if (code.includes('local_file_reference_required')) return 'SSH Config 或私钥路径需要通过系统文件选择器重新授权。'
  if (code.includes('profile_not_found')) return '该实例已不存在。请关闭编辑窗口。'
  if (code.includes('profile_save_failed')) return '保存失败，当前修改已保留，请重试。'
  return '配置未通过校验或暂时无法保存。请检查名称、SSH 目标、端口和认证方式；当前修改已保留。'
}

function DiscardChangesDialog({ onContinue, onDiscard }: {
  onContinue: () => void
  onDiscard: () => void
}) {
  const continueRef = useRef<HTMLButtonElement>(null)
  const { containerRef, onKeyDown } = useModalFocus<HTMLDivElement>(continueRef)
  return (
    <div className="modal-backdrop discard-backdrop">
      <div
        ref={containerRef}
        className="discard-changes-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label="放弃未保存的修改"
        onKeyDown={(event) => {
          onKeyDown(event)
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onContinue()
          }
        }}
      >
        <h2>放弃未保存的修改？</h2>
        <p>当前实例的文字、颜色和认证配置尚未保存。放弃后将无法恢复本次修改。</p>
        <div className="form-actions">
          <button ref={continueRef} type="button" className="button secondary" onClick={onContinue}>继续编辑</button>
          <button type="button" className="button danger" onClick={onDiscard}>放弃修改</button>
        </div>
      </div>
    </div>
  )
}

function ProfileForm({ initial, runtime, cancelHandlerRef, onCancel, onSaved, onReload }: {
  initial?: ConnectionProfileV1
  runtime?: RuntimeConnection
  cancelHandlerRef: React.MutableRefObject<(() => void) | null>
  onCancel: () => void
  onSaved: (saved: ConnectionProfileV1) => Promise<void>
  onReload: () => Promise<void>
}) {
  const [form, setForm] = useState<SaveProfileInput>(() => initial === undefined ? blankForm() : {
    connectionId: initial.connectionId,
    profileRevision: initial.profileRevision,
    displayName: initial.displayName,
    color: initial.color,
    group: initial.group,
    favorite: initial.favorite,
    note: initial.note,
    ssh: { ...initial.ssh },
    remote: { ...initial.remote },
    local: { ...initial.local },
    reconnect: { ...initial.reconnect },
  })
  const [saving, setSaving] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [error, setError] = useState<string>()
  const [conflict, setConflict] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState(false)
  const [colorInput, setColorInput] = useState(() => normalizeProfileColorHex(resolveProfileColor(initial?.color ?? DEFAULT_PROFILE_COLOR)) ?? '')
  const [colorError, setColorError] = useState(false)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const colorInputRef = useRef<HTMLInputElement>(null)
  const initialColorInput = useRef(colorInput).current
  const { containerRef, onKeyDown } = useModalFocus<HTMLFormElement>(nameInputRef)
  const initialFormJson = useRef(profileFormDraftSnapshot(form))
  const colorInputInvalid = colorInput !== initialColorInput && normalizeProfileColorHex(colorInput) === undefined
  const dirty = useMemo(() => profileFormDraftSnapshot(form) !== initialFormJson.current || colorInputInvalid, [form, colorInputInvalid])
  const busy = saving || reloading
  const requiresReconnect = profileFormRequiresReconnect(initial, form)
  const activeConnection = runtime?.desiredState === 'connected' && runtime.phase !== 'error'
  const saveAndReconnect = requiresReconnect && activeConnection
  const discardWasOpen = useRef(false)
  const previewColor = resolveProfileColor(form.color ?? DEFAULT_PROFILE_COLOR)
  const selectedPresetColor = normalizeProfileColorHex(previewColor)
  const customColorSelected = !PROFILE_COLOR_OPTIONS.some((option) => option.color === selectedPresetColor)
  const updateColor = (color: string): void => {
    const normalized = normalizeProfileColorHex(color) ?? DEFAULT_PROFILE_COLOR
    setColorInput(normalized)
    setColorError(false)
    setForm((current) => normalizeProfileColorHex(current.color) === normalized ? current : { ...current, color: normalized })
  }
  const updateColorInput = (value: string): void => {
    setColorInput(value)
    const normalized = normalizeProfileColorHex(value)
    if (normalized !== undefined) {
      setForm((current) => normalizeProfileColorHex(current.color) === normalized ? current : { ...current, color: normalized })
      setColorError(false)
    } else {
      setColorError(value.length >= 7)
    }
  }
  const updateSsh = (patch: Partial<SaveProfileInput['ssh']>): void => setForm((current) => ({ ...current, ssh: { ...current.ssh, ...patch } }))
  const updateAuthMethod = (method: 'agent' | 'private_key' | 'password'): void => {
    setForm((current) => {
      const ssh = { ...current.ssh, authMethod: method }
      if (method !== 'private_key') ssh.privateKeyPath = undefined
      return { ...current, ssh }
    })
  }
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    if (colorInputInvalid) {
      setColorError(true)
      colorInputRef.current?.focus()
      return
    }
    setSaving(true)
    setError(undefined)
    setConflict(false)
    try {
      const saved = await desktopApi().saveProfile(buildProfileFormPatch(initial, form))
      await onSaved(saved)
    } catch (cause) {
      setConflict(cause instanceof Error && cause.message.includes('stale_profile_revision'))
      setError(profileFormErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }
  const requestCancel = useCallback((): void => {
    if (busy) return
    if (discardConfirm) {
      setDiscardConfirm(false)
      return
    }
    if (dirty) setDiscardConfirm(true)
    else onCancel()
  }, [busy, discardConfirm, dirty, onCancel])
  useLayoutEffect(() => {
    cancelHandlerRef.current = requestCancel
    return () => {
      if (cancelHandlerRef.current === requestCancel) cancelHandlerRef.current = null
    }
  }, [cancelHandlerRef, requestCancel])
  useEffect(() => {
    if (discardWasOpen.current && !discardConfirm) nameInputRef.current?.focus()
    discardWasOpen.current = discardConfirm
  }, [discardConfirm])
  const reloadLatest = async (): Promise<void> => {
    if (busy) return
    setReloading(true)
    setError(undefined)
    try {
      await onReload()
      setConflict(false)
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('profile_not_found')) {
        setConflict(false)
        setError('该实例已不存在，当前修改仍保留。请关闭编辑窗口。')
      } else {
        setError('无法读取最新配置，当前修改仍保留。请稍后重试。')
      }
    } finally {
      setReloading(false)
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <form
        ref={containerRef}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            requestCancel()
            return
          }
          onKeyDown(event)
        }}
        role="dialog"
        aria-modal="true"
        aria-hidden={discardConfirm ? true : undefined}
        inert={discardConfirm ? true : undefined}
        className="profile-form"
        onSubmit={(event) => void submit(event)}
        aria-label={initial === undefined ? '添加 DSH' : '编辑实例'}
      >
        <div className="form-heading">
          <div><span className="eyebrow">CONNECTION PROFILE</span><h2>{initial === undefined ? '添加 DSH' : '编辑实例'}</h2></div>
          <button type="button" className="icon-button" onClick={requestCancel} disabled={busy} aria-label="关闭">×</button>
        </div>
        <p className="muted">连接已经运行的远端 DSH Web。不会启动 Connect Server、Connector 或远端进程。</p>
        <fieldset className="form-section">
          <legend>基本信息</legend>
          <div className="form-grid">
            <label>实例名称<input ref={nameInputRef} required value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="例如：开发 · 训练平台" /></label>
            <label>分组<input maxLength={64} value={form.group ?? ''} onChange={(event) => setForm({ ...form, group: event.target.value })} placeholder="开发 / 测试 / 生产" /></label>
          </div>
          <div className="profile-color-setting">
            <div className="profile-color-heading"><span>标识颜色</span><small>用于区分实例，不表示连接状态</small></div>
            <div className="profile-color-swatches" role="radiogroup" aria-label="实例标识颜色">
              {PROFILE_COLOR_OPTIONS.map((option) => {
                const selected = selectedPresetColor === option.color
                return (
                  <button
                    key={option.color}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={option.name}
                    className={`profile-color-swatch ${selected ? 'selected' : ''}`}
                    disabled={busy}
                    onClick={() => updateColor(option.color)}
                    onKeyDown={profileColorKeyDown}
                  >
                    <span className="profile-color-swatch-dot" style={{ backgroundColor: option.color }}>{selected && <span aria-hidden="true">✓</span>}</span>
                    <span>{option.shortName}</span>
                  </button>
                )
              })}
              <button
                type="button"
                role="radio"
                aria-checked={customColorSelected}
                aria-label="自定义颜色"
                className={`profile-color-swatch ${customColorSelected ? 'selected' : ''}`}
                disabled={busy}
                onClick={() => { colorInputRef.current?.focus(); colorInputRef.current?.select() }}
                onKeyDown={profileColorKeyDown}
              >
                <span className={`profile-color-swatch-dot ${customColorSelected ? '' : 'custom-color'}`} style={{ background: customColorSelected ? previewColor : undefined }}>{customColorSelected && <span aria-hidden="true">✓</span>}</span>
                <span>自定义</span>
              </button>
            </div>
            <div className="profile-color-custom-row">
              <label className="profile-color-input-label" htmlFor="profile-color-hex">自定义色值</label>
              <input
                className="profile-color-native"
                type="color"
                aria-label="选择自定义颜色"
                value={selectedPresetColor ?? DEFAULT_PROFILE_COLOR}
                disabled={busy}
                onChange={(event) => updateColor(event.target.value)}
              />
              <input
                ref={colorInputRef}
                id="profile-color-hex"
                className="profile-color-hex"
                value={colorInput}
                placeholder="#RRGGBB"
                maxLength={7}
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
                aria-invalid={colorError || undefined}
                aria-describedby={colorError ? 'profile-color-error' : undefined}
                onChange={(event) => updateColorInput(event.target.value)}
                onBlur={() => setColorError(colorInputInvalid)}
              />
              <button type="button" className="link-button profile-color-reset" disabled={busy} onClick={() => updateColor(DEFAULT_PROFILE_COLOR)}>↺ 恢复默认</button>
            </div>
            {colorError && <p className="profile-color-error" id="profile-color-error" role="alert">请输入 6 位十六进制颜色，例如 #4176E6</p>}
            <div className="profile-color-preview" role="group" aria-label="实例颜色预览">
              <div>
                <span className="profile-color-preview-label">展开实例栏</span>
                <div className="profile-color-preview-row">
                  <span className="instance-dot" style={{ backgroundColor: previewColor }} />
                  <span className="instance-copy"><strong>{form.displayName.trim() || '未命名实例'}</strong><small>{form.ssh.target || 'SSH Host'} · :{form.remote?.port ?? 3080}</small></span>
                  <span className="profile-color-preview-status"><i className={`status-dot ${runtime?.phase ?? 'disconnected'}`} />{phaseLabels[runtime?.phase ?? 'disconnected']}</span>
                </div>
              </div>
              <div>
                <span className="profile-color-preview-label">64px 窄栏</span>
                <div className="profile-color-preview-rail"><span className="instance-avatar" style={{ backgroundColor: previewColor, color: profileColorTextColor(previewColor) }}>{Array.from(form.displayName.trim())[0]?.toUpperCase() ?? 'D'}</span><small>首字母保留<br />文字自动适配对比度</small></div>
              </div>
            </div>
            <p className="profile-color-note">选择后立即预览，保存后生效；仅修改颜色不会重连。</p>
          </div>
          <label>备注<textarea value={form.note ?? ''} onChange={(event) => setForm({ ...form, note: event.target.value })} placeholder="用途、环境或责任人（不会发送到远端）" rows={3} /></label>
        </fieldset>
        <fieldset className="form-section">
          <legend>连接配置</legend>
          <div className="form-grid">
            <label>SSH Host / Alias<input required value={form.ssh.target} onChange={(event) => updateSsh({ target: event.target.value })} placeholder="dev.example.com 或 dev-alias" /></label>
            <label>SSH 用户<input value={form.ssh.user ?? ''} onChange={(event) => updateSsh({ user: event.target.value || undefined })} placeholder="使用 SSH Config 默认值" /></label>
            <label>SSH 端口<input type="number" min={1} max={65535} value={form.ssh.port ?? 22} onChange={(event) => updateSsh({ port: Number(event.target.value) })} /></label>
            <label>远端 DSH 端口<input type="number" min={1} max={65535} value={form.remote?.port ?? 3080} onChange={(event) => setForm({ ...form, remote: { host: '127.0.0.1', port: Number(event.target.value) } })} /></label>
            <label>认证方式<select value={form.ssh.authMethod ?? 'agent'} onChange={(event) => updateAuthMethod(event.target.value as 'agent' | 'private_key' | 'password')}><option value="agent">SSH Agent / 默认身份</option><option value="private_key">私钥</option><option value="password">密码（默认不保存）</option></select></label>
          </div>
          {form.ssh.authMethod === 'private_key' && <label>私钥路径<input required value={form.ssh.privateKeyPath ?? ''} onChange={(event) => updateSsh({ privateKeyPath: event.target.value })} placeholder="/Users/you/.ssh/id_ed25519" /></label>}
          <div className="form-note"><span>固定回环 Origin</span><code>{form.local === undefined ? '保存时自动分配端口' : `http://127.0.0.1:${form.local.port}`}</code></div>
        </fieldset>
        {saveAndReconnect && <div className="reconnect-warning" role="status">保存后将重建本地连接和页面，未提交草稿可能丢失；远端 DSH 与 Agent 会继续运行。</div>}
        {error !== undefined && <div className="error-banner" role="alert">{error}</div>}
        {conflict && <button type="button" className="button secondary form-reload" disabled={busy} onClick={() => void reloadLatest()}>{reloading ? '正在读取最新配置…' : '加载最新配置（放弃当前草稿）'}</button>}
        <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={requestCancel}>取消</button><button className="button primary" disabled={busy}>{saving ? '保存中…' : saveAndReconnect ? '保存并重连' : '保存实例'}</button></div>
      </form>
      {discardConfirm && <DiscardChangesDialog onContinue={requestCancel} onDiscard={onCancel} />}
    </div>
  )
}

export function InteractionDialog({ prompt, instanceName, onClose, onError }: {
  prompt: ShellInteractionPrompt
  instanceName?: string
  onClose: () => void
  onError: (message: string) => void
}) {
  const [secret, setSecret] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [localError, setLocalError] = useState<string>()
  const { containerRef, onKeyDown } = useModalFocus<HTMLDivElement>()

  useEffect(() => {
    setSecret('')
    setLocalError(undefined)
  }, [prompt.promptId])

  const submit = async (request: () => Promise<void>): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setLocalError(undefined)
    try {
      await request()
      setSecret('')
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'interaction_response_failed'
      onError(message)
      if (isPromptNotFoundError(cause)) {
        setSecret('')
        onClose()
      } else {
        // Keep the prompt and secret input so transient write/internal failures can be retried.
        setLocalError(message)
      }
    } finally {
      setSubmitting(false)
    }
  }
  const respond = async (decision: 'trust' | 'cancel'): Promise<void> => {
    await submit(() => desktopApi().respondHostKey(prompt.connectionId, prompt.promptId, decision))
  }
  const respondSecret = async (cancel: boolean): Promise<void> => {
    const value = secret
    await submit(() => desktopApi().respondAuthPrompt(prompt.promptId, cancel ? { kind: 'cancel' } : { kind: 'secret', value }))
  }
  return (
    <div className="modal-backdrop"><div ref={containerRef} onKeyDown={onKeyDown} className="prompt-card" role="dialog" aria-modal="true" aria-label={prompt.title}>
      <span className="eyebrow">需要你的确认</span><h2>{prompt.title}</h2>
      {instanceName !== undefined && <p className="prompt-instance">当前实例：{instanceName}</p>}
      <p>{prompt.detail}</p>
      {prompt.fingerprint !== undefined && <code className="fingerprint">{prompt.fingerprint}</code>}
      {prompt.kind === 'auth_secret' && <label>密码 / 私钥口令<input type="password" value={secret} disabled={submitting} onChange={(event) => setSecret(event.target.value)} autoComplete="off" /></label>}
      {localError !== undefined && <div className="error-banner" role="alert">{localError}</div>}
      <div className="form-actions"><button type="button" className="button secondary" disabled={submitting} onClick={() => void (prompt.kind === 'host_key' ? respond('cancel') : respondSecret(true))}>取消</button><button type="button" className="button primary" disabled={submitting} onClick={() => void (prompt.kind === 'host_key' ? respond('trust') : respondSecret(false))}>{prompt.kind === 'host_key' ? '信任并重新连接' : '继续'}</button></div>
    </div></div>
  )
}

interface BatchFailureItem {
  connectionId: string
  label: string
  errorCode: string
}

interface BatchFailureSummary {
  title: string
  total: number
  items: BatchFailureItem[]
}

const switcherOptionId = (connectionId: string): string => `switcher-option-${connectionId}`

/** Unified instance switcher / tab picker dialog (Cmd/Ctrl+K, ＋ 打开实例 and open-tab-picker). */
function SwitcherDialog({ connections, variant, openTabIds, onClose, onOpenInstance }: {
  connections: ShellConnectionSnapshot[]
  variant: 'switcher' | 'picker'
  openTabIds: readonly string[]
  onClose: () => void
  onOpenInstance: (connectionId: string) => void
}) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const { containerRef, onKeyDown: trapKeyDown } = useModalFocus<HTMLDivElement>(inputRef)
  const results = useMemo(
    () => connections.filter((item) => profileMatchesQuery(item.profile, query)).slice(0, 50),
    [connections, query],
  )
  const activeIndex = results.length === 0 ? 0 : Math.min(index, results.length - 1)
  const activeOption = results[activeIndex]
  const activeOptionId = activeOption !== undefined ? switcherOptionId(activeOption.profile.connectionId) : undefined

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (results.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex(activeIndex + 1 < results.length ? activeIndex + 1 : 0)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex(activeIndex > 0 ? activeIndex - 1 : results.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (activeOption !== undefined) onOpenInstance(activeOption.profile.connectionId)
    }
  }

  const dialogLabel = variant === 'switcher' ? '实例切换器' : '打开实例'

  return (
    <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div ref={containerRef} onKeyDown={trapKeyDown} className="switcher-card" role="dialog" aria-modal="true" aria-label={dialogLabel}>
        <div className="form-heading">
          <div><span className="eyebrow">{variant === 'switcher' ? 'QUICK SWITCHER' : 'OPEN CONNECTION'}</span><h2>{variant === 'switcher' ? '切换实例' : '打开实例'}</h2></div>
          <button type="button" className="icon-button" aria-label={variant === 'switcher' ? '关闭切换器' : '关闭'} onClick={onClose}>×</button>
        </div>
        {variant === 'picker' && <p className="muted">已打开的实例只会激活原页签，不会重复连接。最多 {MAX_WORKSPACE_TABS} 个页签。</p>}
        <input
          ref={inputRef}
          role="combobox"
          aria-label="切换器搜索"
          aria-expanded={true}
          aria-controls="switcher-listbox"
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0) }}
          onKeyDown={handleInputKeyDown}
          placeholder="搜索名称、分组、SSH 目标或远端端口…"
        />
        <div id="switcher-listbox" className="switcher-list" role="listbox" aria-label="实例候选">
          {results.map((item, itemIndex) => {
            const opened = openTabIds.includes(item.profile.connectionId)
            return (
              <div
                key={item.profile.connectionId}
                id={switcherOptionId(item.profile.connectionId)}
                role="option"
                aria-selected={itemIndex === activeIndex}
                className={`switcher-item ${itemIndex === activeIndex ? 'active' : ''}`}
                onMouseEnter={() => setIndex(itemIndex)}
                onClick={() => onOpenInstance(item.profile.connectionId)}
              >
                <span className="instance-dot" style={{ backgroundColor: resolveProfileColor(item.profile.color) }} />
                <span className="switcher-copy">
                  <strong>{item.profile.displayName}</strong>
                  <small>{item.profile.ssh.target}:{item.profile.remote.port}{normalizedGroup(item.profile.group) !== undefined ? ` · ${normalizedGroup(item.profile.group)}` : ''}</small>
                </span>
                <span className="switcher-phase">{opened ? '已打开 · ' : ''}{phaseLabels[item.runtime.phase]}</span>
              </div>
            )
          })}
          {results.length === 0 && <p className="sidebar-empty">没有匹配的实例</p>}
        </div>
        <div className="switcher-hint">↑↓ 选择 · Enter 打开 · Esc 关闭</div>
      </div>
    </div>
  )
}

/**
 * Resolves initial workspace tabs from persisted preference, window context and runtime snapshots.
 * Restored placeholders never initiate SSH connections; only active identity and tab identity are restored.
 */
function computeInitialTabs(
  items: ShellConnectionSnapshot[],
  windowContext: ShellWindowContextInfo | null,
  preferences: { tabsPreference: unknown; fromCurrentPageSession: boolean },
): WorkspaceTabsState {
  const knownIds = items.map((item) => item.profile.connectionId)
  const firstOpenId = items.find((item) => isConnectionOpen(item.runtime))?.profile.connectionId

  if (windowContext !== null) {
    if (windowContext.initialConnectionId !== null && knownIds.includes(windowContext.initialConnectionId)) {
      return { openTabs: [windowContext.initialConnectionId], activeTabId: windowContext.initialConnectionId }
    }
    if (!windowContext.autoSelectOpen) {
      return { openTabs: [], activeTabId: null }
    }
    // Main window autoSelectOpen=true falls through to preference restore / first-open fallback.
  }

  if (!preferences.fromCurrentPageSession) {
    // Cold start or explicitly seeded preference: restore full tab identities and order as pending tabs
    // without initiating SSH (docs/36 §4.5). Also works when runtime states are all disconnected on boot.
    const restored = restoreWorkspaceTabs(preferences.tabsPreference, knownIds)
    if (restored.openTabs.length > 0) return restored
    const initialId = firstOpenId ?? items[0]?.profile.connectionId
    return initialId !== undefined ? { openTabs: [initialId], activeTabId: initialId } : { openTabs: [], activeTabId: null }
  }

  // Same-page remount: behave like a freshly opened shell window over current runtime state.
  return firstOpenId !== undefined ? { openTabs: [firstOpenId], activeTabId: firstOpenId } : { openTabs: [], activeTabId: null }
}

export function App() {
  const [initialPreferences] = useState(readUiPreferences)
  const [connections, setConnections] = useState<ShellConnectionSnapshot[]>([])
  const [tabs, setTabs] = useState<WorkspaceTabsState>(createInitialWorkspaceTabs)
  const [closedTabIds, setClosedTabIds] = useState<Set<string>>(() => new Set())
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(initialPreferences.sidebarMode)
  const [width, setWidth] = useState(() => sidebarWidth(initialPreferences.width))
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())
  const [selecting, setSelecting] = useState(false)
  const [themePreference, setThemePreference] = useState<ThemePreference>(readThemePreference)
  const [systemDark, setSystemDark] = useState(() => systemPrefersDark())
  const theme = resolveTheme(themePreference, systemDark)
  const [presentationMode, setPresentationMode] = useState<ShellPresentationMode>('normal')
  const [immersiveControls, setImmersiveControls] = useState<'expanded' | 'collapsed'>('collapsed')
  const [editing, setEditing] = useState<ConnectionProfileV1 | 'new' | null>(null)
  const [actionMenu, setActionMenu] = useState<InstanceMenuState | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ConnectionProfileV1 | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string>()
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [switcherVariant, setSwitcherVariant] = useState<'switcher' | 'picker'>('picker')
  const [loading, setLoading] = useState(true)
  const [hydrated, setHydrated] = useState(false)
  const [error, setError] = useState<string>()
  const [prompts, setPrompts] = useState<ShellInteractionPrompt[]>([])
  const [queueEngaged, setQueueEngaged] = useState(false)
  const [chosenPromptId, setChosenPromptId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [favoriteOnly, setFavoriteOnly] = useState(false)
  const [batchSelected, setBatchSelected] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState<'disconnect' | 'reconnect' | null>(null)
  const [batchFailures, setBatchFailures] = useState<BatchFailureSummary | null>(null)
  const [batchNotice, setBatchNotice] = useState<string>()
  const [autoHibernationTimeout, setAutoHibernationTimeout] = useState(0)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)
  const [sshConfigOpen, setSshConfigOpen] = useState(false)
  const [profileImportOpen, setProfileImportOpen] = useState(false)
  const workspaceRef = useRef<HTMLElement>(null)
  const lastWorkspaceRectRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null)
  const profileImportLayerRef = useRef<HTMLDivElement>(null)
  const immersiveHover = useRef(false)

  const activeId = tabs.activeTabId
  const selected = connections.find((item) => item.profile.connectionId === activeId)
  const editingRuntime = editing === null || editing === 'new'
    ? undefined
    : connections.find((item) => item.profile.connectionId === editing.connectionId)?.runtime
  const runtimeOpenIds = useMemo(
    () => connections.filter((item) => isConnectionOpen(item.runtime)).map((item) => item.profile.connectionId),
    [connections],
  )
  // Single ordered workspace tab list: tabs.openTabs order first, then remaining runtime-open instances, minus closed ones.
  const displayedIds = useMemo(() => {
    const result: string[] = []
    const seen = new Set<string>()
    const knownIds = new Set(connections.map((item) => item.profile.connectionId))
    for (const id of [...tabs.openTabs, ...runtimeOpenIds]) {
      if (seen.has(id) || closedTabIds.has(id) || !knownIds.has(id)) continue
      seen.add(id)
      result.push(id)
    }
    return result
  }, [tabs.openTabs, runtimeOpenIds, closedTabIds, connections])

  const displayedConnections = useMemo(
    () => displayedIds.flatMap((id) => {
      const item = connections.find((entry) => entry.profile.connectionId === id)
      return item === undefined ? [] : [item]
    }),
    [displayedIds, connections],
  )

  const headPrompt = prompts[0]
  const chosenPrompt = chosenPromptId !== null ? prompts.find((item) => item.promptId === chosenPromptId) : undefined
  const autoHeadPrompt = headPrompt !== undefined && (headPrompt.connectionId === activeId || headPrompt.kind === 'host_key')
  // Background prompts (e.g. another tab's auth secret) stay behind an explicit badge until clicked,
  // unless the user is already advancing the prompt queue or the prompt belongs to the active tab / host key check.
  const modalPrompt = chosenPrompt ?? ((queueEngaged || autoHeadPrompt) ? headPrompt : undefined)
  const modalPromptInstance = modalPrompt !== undefined
    ? connections.find((item) => item.profile.connectionId === modalPrompt.connectionId)
    : undefined
  const headerIdentity = modalPromptInstance ?? selected
  const backgroundPrompt = prompts.find((item) => item.connectionId !== activeId && item.promptId !== modalPrompt?.promptId)
  const backgroundPromptProfile = backgroundPrompt === undefined
    ? undefined
    : connections.find((item) => item.profile.connectionId === backgroundPrompt.connectionId)?.profile

  const overlayOpen = actionMenu !== null || deleteTarget !== null || editing !== null || modalPrompt !== undefined || switcherOpen || sshConfigOpen || profileImportOpen
  const immersive = presentationMode === 'immersive' && selected !== undefined
  const canImmerse = selected !== undefined && ['ready', 'degraded'].includes(selected.runtime.phase)

  const rail = sidebarMode === 'rail'
  const filteredItems = useMemo(
    () => rail ? connections : connections.filter((item) => (!favoriteOnly || item.profile.favorite) && profileMatchesQuery(item.profile, query)),
    [connections, favoriteOnly, query, rail],
  )
  const groupSections = useMemo(() => buildGroupSections(filteredItems, draggingId !== null), [filteredItems, draggingId])
  const canCollapse = !rail && !selecting && query.trim() === '' && !favoriteOnly
  const panelProps = { current: sidebarPanel, onChange: setSidebarPanel }
  const endSelection = (): void => {
    setSelecting(false)
    setBatchSelected(new Set())
  }

  useEffect(() => {
    if (overlayOpen || immersive || rail) setSidebarPanel(null)
    if (rail || immersive) endSelection()
  }, [overlayOpen, immersive, rail])

  // A filtered-out instance must never be affected by a later selection action.
  useEffect(() => {
    if (!selecting) return
    const visible = new Set(filteredItems.map(({ profile }) => profile.connectionId))
    setBatchSelected((current) => {
      const remaining = [...current].filter((id) => visible.has(id))
      return remaining.length === current.size ? current : new Set(remaining)
    })
  }, [filteredItems, selecting])

  const action = useCallback(async (callback: () => Promise<void>): Promise<void> => {
    setError(undefined)
    try { await callback() } catch (cause) { setError(cause instanceof Error ? cause.message : 'connection_action_failed') }
  }, [])

  const refresh = useCallback(async () => {
    const items = await desktopApi().listConnections()
    setConnections(items)
    const knownIds = new Set(items.map((item) => item.profile.connectionId))
    setTabs((current) => ({
      openTabs: current.openTabs.filter((id) => knownIds.has(id)),
      activeTabId: current.activeTabId !== null && knownIds.has(current.activeTabId) ? current.activeTabId : null,
    }))
    return items
  }, [])

  useEffect(() => {
    let mounted = true
    const api = desktopApi()
    // Pull this shell's own window context from Main (race-free and not forgeable via windowId args).
    const loadWindowContext = typeof api.getWindowContext === 'function'
      ? api.getWindowContext().catch(() => null)
      : Promise.resolve(null)
    Promise.all([api.listConnections(), loadWindowContext]).then(([items, windowContext]) => {
      if (!mounted) return
      setConnections(items)
      setTabs(computeInitialTabs(items, windowContext, initialPreferences))
    }).catch((cause: unknown) => {
      if (mounted) setError(cause instanceof Error ? cause.message : 'connection_list_failed')
    }).finally(() => {
      if (!mounted) return
      setLoading(false)
      setHydrated(true)
    })
    const unsubscribe = desktopApi().onConnectionChanged((snapshot) => {
      setPrompts((current) => filterPromptsForRuntime(current, snapshot.profile.connectionId, snapshot.runtime))
      setConnections((current) => {
        const index = current.findIndex((item) => item.profile.connectionId === snapshot.profile.connectionId)
        if (index < 0) return [...current, snapshot]
        const next = [...current]
        next[index] = snapshot
        return next
      })
    })
    const unsubscribePrompt = desktopApi().onInteractionRequired((nextPrompt) => {
      setPrompts((current) => enqueuePrompt(current, nextPrompt))
    })
    // Subscribe before fetching pending prompts so live pushes during the query are never lost.
    if (typeof api.listInteractionPrompts === 'function') {
      void api.listInteractionPrompts().then((pending) => {
        if (!mounted) return
        setPrompts((current) => mergeFetchedPrompts(current, pending))
      }).catch((cause: unknown) => {
        if (mounted) setError(cause instanceof Error ? cause.message : 'interaction_list_failed')
      })
    }
    return () => { mounted = false; unsubscribe(); unsubscribePrompt() }
  }, [initialPreferences])

  useEffect(() => {
    if (!hydrated) return
    try {
      window.localStorage.setItem(UI_PREFERENCES_KEY, JSON.stringify({ ...serializeWorkspaceTabs(tabs), sidebarMode, sidebarWidth: width, writerSession: PAGE_SESSION_ID }))
    } catch {
      // A preference failure must not interrupt a live connection.
    }
  }, [tabs, sidebarMode, width, hydrated])

  // Theme: paint the resolved palette before the first frame, follow the OS while set to "system".
  useLayoutEffect(() => { applyTheme(theme) }, [theme])
  useEffect(() => subscribeSystemTheme(setSystemDark), [])
  useEffect(() => { writeThemePreference(themePreference) }, [themePreference])

  useEffect(() => {
    let mounted = true
    const api = desktopApi()
    if (typeof api.getAutoHibernationTimeout !== 'function') return
    void api.getAutoHibernationTimeout().then((value) => {
      if (mounted) setAutoHibernationTimeout(value)
    }).catch((cause: unknown) => {
      if (mounted) setError(cause instanceof Error ? cause.message : 'settings_load_failed')
    })
    return () => { mounted = false }
  }, [])

  // Clear close tombstones once the runtime has actually left the open state (or profile disappeared).
  useEffect(() => {
    setClosedTabIds((current) => {
      if (current.size === 0) return current
      let changed = false
      const next = new Set(current)
      for (const id of current) {
        const item = connections.find((entry) => entry.profile.connectionId === id)
        if (item === undefined || !isConnectionOpen(item.runtime)) {
          next.delete(id)
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [connections])

  useEffect(() => {
    document.body.classList.toggle('immersive-body', immersive)
    document.documentElement.classList.toggle('immersive-root', immersive)
    const api = desktopApi()
    if (typeof api.setPresentation !== 'function') return
    let cancelled = false
    api.setPresentation({ mode: immersive ? 'immersive' : 'normal', controls: immersive ? immersiveControls : 'collapsed' }).then((actual) => {
      if (cancelled) return
      setPresentationMode(actual.mode)
      setImmersiveControls(actual.mode === 'immersive' ? actual.controls : 'collapsed')
    }).catch((cause: unknown) => {
      if (cancelled) return
      setPresentationMode('normal')
      setImmersiveControls('collapsed')
      setError(cause instanceof Error ? cause.message : 'presentation_update_failed')
    })
    return () => { cancelled = true }
  }, [immersive, immersiveControls])

  useEffect(() => () => {
    document.body.classList.remove('immersive-body')
    document.documentElement.classList.remove('immersive-root')
  }, [])

  useEffect(() => {
    if (!immersive || immersiveControls !== 'expanded') return
    const timer = window.setTimeout(() => {
      if (!immersiveHover.current && backgroundPrompt === undefined) setImmersiveControls('collapsed')
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [immersive, immersiveControls, backgroundPrompt])

  useEffect(() => {
    if (immersive && backgroundPrompt !== undefined) setImmersiveControls('expanded')
  }, [immersive, backgroundPrompt])

  useEffect(() => {
    if (!immersive) return
    if (!canImmerse || modalPrompt !== undefined || actionMenu !== null || deleteTarget !== null || editing !== null || sshConfigOpen || profileImportOpen || switcherOpen) {
      setPresentationMode('normal')
      setImmersiveControls('collapsed')
    }
  }, [immersive, canImmerse, modalPrompt, actionMenu, deleteTarget, editing, sshConfigOpen, profileImportOpen, switcherOpen])

  useEffect(() => {
    if (modalPrompt !== undefined && !queueEngaged) setQueueEngaged(true)
  }, [modalPrompt, queueEngaged])

  useEffect(() => {
    if (prompts.length === 0) {
      if (queueEngaged) setQueueEngaged(false)
      if (chosenPromptId !== null) setChosenPromptId(null)
    }
  }, [prompts.length, queueEngaged, chosenPromptId])

  useEffect(() => {
    if (immersive) return
    const element = workspaceRef.current
    if (element === null) return
    const targetId = overlayOpen ? null : activeId
    const modalPromptConnectionId = modalPrompt?.connectionId ?? null
    const options = overlayOpen
      ? modalPromptConnectionId === null
        ? { preserveIdentity: true }
        : { preserveIdentity: true, modalPromptConnectionId }
      : undefined
    const publish = (): void => {
      const rect = element.getBoundingClientRect()
      const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      lastWorkspaceRectRef.current = bounds
      void desktopApi().setActiveView(targetId, bounds, options).catch(() => undefined)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(element)
    return () => observer.disconnect()
  }, [activeId, immersive, overlayOpen, modalPrompt?.connectionId])

  // In immersive mode Main keeps fullContentBounds for connection.set-active; publishing the last normal
  // workspace rect when activeId changes (or on entry) keeps Main's active/displayed identity on the shown tab.
  useEffect(() => {
    if (!immersive || overlayOpen || activeId === null) return
    const bounds = lastWorkspaceRectRef.current
    if (bounds === null) return
    void desktopApi().setActiveView(activeId, bounds).catch(() => undefined)
  }, [activeId, immersive, overlayOpen])

  useEffect(() => {
    if (immersive || overlayOpen || activeId === null) return
    const api = desktopApi()
    if (typeof api.focusView !== 'function') return
    void api.focusView(activeId).catch(() => undefined)
  }, [activeId, immersive, overlayOpen, presentationMode])

  useEffect(() => {
    if (!immersive || immersiveControls !== 'collapsed' || activeId === null) return
    const api = desktopApi()
    if (typeof api.focusView !== 'function') return
    void api.focusView(activeId).catch(() => undefined)
  }, [immersive, immersiveControls, activeId])

  useEffect(() => {
    document.title = headerIdentity !== undefined ? `${headerIdentity.profile.displayName} — DSH Connect` : 'DSH Connect'
  }, [headerIdentity])

  const activateWorkspaceTab = useCallback((connectionId: string): void => {
    setTabs((current) => openTab(current, connectionId).state)
    setClosedTabIds((current) => {
      if (!current.has(connectionId)) return current
      const next = new Set(current)
      next.delete(connectionId)
      return next
    })
  }, [])

  const selectDisplayedTabAt = (zeroBasedIndex: number): void => {
    const targetId = displayedIds[zeroBasedIndex]
    if (targetId === undefined) return
    setSwitcherOpen(false)
    activateWorkspaceTab(targetId)
  }

  const stepDisplayedTab = (delta: 1 | -1): void => {
    const length = displayedIds.length
    if (length === 0) return
    const currentIndex = activeId === null ? -1 : displayedIds.indexOf(activeId)
    const nextIndex = delta === 1
      ? (currentIndex < 0 ? 0 : (currentIndex + 1) % length)
      : (currentIndex < 0 ? length - 1 : (currentIndex - 1 + length) % length)
    const targetId = displayedIds[nextIndex]
    if (targetId === undefined) return
    setSwitcherOpen(false)
    activateWorkspaceTab(targetId)
  }

  const toggleImmersive = (): void => {
    if (presentationMode === 'immersive') {
      setPresentationMode('normal')
      setImmersiveControls('collapsed')
      return
    }
    if (!canImmerse || overlayOpen) return
    setSwitcherOpen(false)
    setImmersiveControls('expanded')
    setPresentationMode('immersive')
  }

  const exitImmersive = (): void => {
    setPresentationMode('normal')
    setImmersiveControls('collapsed')
  }

  const canOpenSwitcherNow = (): boolean => (
    switcherOpen || (actionMenu === null && deleteTarget === null && editing === null && modalPrompt === undefined && !sshConfigOpen && !profileImportOpen)
  )

  const openSwitcher = (variant: 'switcher' | 'picker'): void => {
    setSwitcherVariant(variant)
    setSwitcherOpen(true)
  }

  const toggleSwitcher = (variant: 'switcher' | 'picker'): void => {
    if (!canOpenSwitcherNow()) return
    setSwitcherVariant(variant)
    setSwitcherOpen((current) => !current)
  }

  const workspaceCommandRef = useRef<(command: WorkspaceCommand) => void>(() => undefined)
  const shellCommandRef = useRef<(command: ShellCommand) => void>(() => undefined)
  const escapeHandlerRef = useRef<() => boolean>(() => false)
  const profileFormCancelRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    escapeHandlerRef.current = (): boolean => {
      // Security prompts require an explicit user decision; Escape never dismisses them or modals beneath them.
      if (modalPrompt !== undefined) return false
      if (deleteTarget !== null) {
        if (!deleting) setDeleteTarget(null)
        return true
      }
      if (actionMenu !== null) {
        setActionMenu(null)
        return true
      }
      if (switcherOpen) {
        setSwitcherOpen(false)
        return true
      }
      if (editing !== null) {
        profileFormCancelRef.current?.()
        return true
      }
      if (sshConfigOpen) {
        setSshConfigOpen(false)
        return true
      }
      if (profileImportOpen) {
        if (isImportDialogBusyLayer(profileImportLayerRef.current)) return false
        setProfileImportOpen(false)
        return true
      }
      if (sidebarPanel !== null) {
        setSidebarPanel(null)
        return true
      }
      if (selecting && batchBusy === null) {
        endSelection()
        return true
      }
      return false
    }

    shellCommandRef.current = (command: ShellCommand): void => {
      if (command.type === 'clear-active') {
        setTabs((current) => (
          command.connectionId === undefined || current.activeTabId === null || current.activeTabId === command.connectionId
            ? { ...current, activeTabId: null }
            : current
        ))
        return
      }
      if (command.type === 'activate-instance') {
        setSwitcherOpen(false)
        activateWorkspaceTab(command.connectionId)
        return
      }
      if (command.type === 'open-switcher') {
        toggleSwitcher('switcher')
        return
      }
      if (actionMenu !== null || deleteTarget !== null || editing !== null || modalPrompt !== undefined || sshConfigOpen || profileImportOpen || displayedIds.length === 0) return
      if (command.type === 'select-tab') {
        // ShellCommand keeps P1's 1-based index convention.
        selectDisplayedTabAt(command.index - 1)
        return
      }
      stepDisplayedTab(command.type === 'next-tab' ? 1 : -1)
    }

    workspaceCommandRef.current = (command: WorkspaceCommand): void => {
      if (command.type === 'profile-deleted') {
        setConnections((current) => current.filter((item) => item.profile.connectionId !== command.connectionId))
        setTabs((current) => closeTab(current, command.connectionId))
        setClosedTabIds((current) => new Set(current).add(command.connectionId))
        setBatchSelected((current) => {
          const next = new Set(current)
          next.delete(command.connectionId)
          return next
        })
        setPrompts((current) => current.filter((item) => item.connectionId !== command.connectionId))
        setActionMenu((current) => current?.profile.connectionId === command.connectionId ? null : current)
        setDeleteTarget((current) => current?.connectionId === command.connectionId ? null : current)
        setEditing((current) => current !== null && current !== 'new' && current.connectionId === command.connectionId ? null : current)
        return
      }
      if (command.type === 'toggle-immersive') {
        toggleImmersive()
        return
      }
      if (presentationMode === 'immersive') return
      if (command.type === 'toggle-sidebar') {
        setSidebarMode((current) => current === 'expanded' ? 'rail' : 'expanded')
        return
      }
      if (command.type === 'open-tab-picker') {
        toggleSwitcher('picker')
        return
      }
      if (actionMenu !== null || deleteTarget !== null || editing !== null || modalPrompt !== undefined || sshConfigOpen || profileImportOpen || displayedIds.length === 0) return
      if (command.type === 'select-tab') {
        // WorkspaceCommand uses 0-based indices (Main sends 0..8 for Cmd/Ctrl+1..9).
        selectDisplayedTabAt(command.index)
        return
      }
      stepDisplayedTab(command.type === 'next-tab' ? 1 : -1)
    }
  })

  useEffect(() => {
    const api = desktopApi()
    const unsubscribeWorkspace = typeof api.onWorkspaceCommand === 'function'
      ? api.onWorkspaceCommand((command) => workspaceCommandRef.current(command))
      : undefined
    return () => { unsubscribeWorkspace?.() }
  }, [])

  useEffect(() => {
    const api = desktopApi()
    const shellBridge = typeof api.onShellCommand === 'function'
      ? (listener: (command: ShellCommand) => void): (() => void) => api.onShellCommand(listener)
      : undefined
    const unsubscribeShell = shellBridge !== undefined
      ? shellBridge((command) => shellCommandRef.current(command))
      : undefined
    // DOM shortcut fallback only when no menu/IPC command bridge owns accelerators, so one key press never fires twice.
    const hasCommandBridge = shellBridge !== undefined || typeof api.onWorkspaceCommand === 'function'
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (escapeHandlerRef.current()) event.preventDefault()
        return
      }
      if (hasCommandBridge) return
      const command = keyboardEventToShellCommand(event)
      if (command === null) return
      event.preventDefault()
      shellCommandRef.current(command)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unsubscribeShell?.()
    }
  }, [])

  const mergeSavedProfile = useCallback((saved: ConnectionProfileV1): void => {
    setConnections((current) => current.map((entry) => entry.profile.connectionId === saved.connectionId ? { ...entry, profile: saved } : entry))
  }, [])

  const saveMetadata = async (input: SaveProfileInput): Promise<boolean> => {
    setError(undefined)
    try {
      const saved = await desktopApi().saveProfile(input)
      mergeSavedProfile(saved)
      return true
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'profile_save_failed'
      setError(message)
      if (message.includes('stale_profile_revision')) {
        await refresh().catch(() => undefined)
      }
      return false
    }
  }

  const openEditor = (value: ConnectionProfileV1 | 'new' | null): void => {
    setActionMenu(null)
    setSwitcherOpen(false)
    setSshConfigOpen(false)
    setProfileImportOpen(false)
    setEditing(value)
  }

  const openInstanceMenu = (profile: ConnectionProfileV1, x: number, y: number): void => {
    const menuWidth = 196
    const menuHeight = 196
    setActionMenu({
      profile,
      x: Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
    })
  }

  const openInstanceMenuFrom = (profile: ConnectionProfileV1, element: HTMLElement): void => {
    const rect = element.getBoundingClientRect()
    openInstanceMenu(profile, rect.right - 196, rect.bottom + 5)
  }

  const openDeleteConfirmation = (profile: ConnectionProfileV1): void => {
    setActionMenu(null)
    setDeleteError(undefined)
    setDeleteTarget(profile)
  }

  const confirmDelete = async (): Promise<void> => {
    const target = deleteTarget
    if (target === null || deleting) return
    setDeleting(true)
    setDeleteError(undefined)
    try {
      await desktopApi().deleteProfile(target.connectionId)
      setDeleteTarget(null)
      setTabs((current) => closeTab(current, target.connectionId))
      setBatchSelected((current) => {
        const next = new Set(current)
        next.delete(target.connectionId)
        return next
      })
      await refresh().catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'profile_list_refresh_failed')
      })
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('profile_not_found')) {
        setDeleteTarget(null)
        await refresh().catch((refreshCause: unknown) => {
          setError(refreshCause instanceof Error ? refreshCause.message : 'profile_list_refresh_failed')
        })
        return
      }
      setDeleteError(deleteFailureMessage(cause))
    } finally {
      setDeleting(false)
    }
  }

  const openSshConfig = (): void => {
    setSwitcherOpen(false)
    setEditing(null)
    setProfileImportOpen(false)
    setSshConfigOpen(true)
  }

  const openProfileImport = (): void => {
    setSwitcherOpen(false)
    setEditing(null)
    setSshConfigOpen(false)
    setProfileImportOpen(true)
  }

  const toggleFavorite = (item: ShellConnectionSnapshot): void => {
    void saveMetadata(toSaveProfileInput(item.profile, { favorite: !item.profile.favorite }))
  }

  const changeItemGroup = (connectionId: string, targetGroup: string | undefined): void => {
    const item = connections.find((entry) => entry.profile.connectionId === connectionId)
    if (item === undefined) return
    const currentGroup = normalizedGroup(item.profile.group)
    if (currentGroup === targetGroup) return
    void saveMetadata(toSaveProfileInput(item.profile, { group: targetGroup ?? '' }))
  }

  const dropOnGroup = (event: React.DragEvent, targetGroup: string | undefined): void => {
    event.preventDefault()
    const connectionId = draggingId
    setDraggingId(null)
    setDropTargetKey(null)
    if (connectionId !== null) changeItemGroup(connectionId, targetGroup)
  }

  const openInstance = (connectionId: string): void => {
    if (!connections.some((item) => item.profile.connectionId === connectionId)) return
    const result = openTab(tabs, connectionId)
    setTabs(result.state)
    setClosedTabIds((current) => {
      if (!current.has(connectionId)) return current
      const next = new Set(current)
      next.delete(connectionId)
      return next
    })
    setSwitcherOpen(false)
    setError(undefined)
    if (result.created) void action(() => desktopApi().connect(connectionId))
    else if (result.reason === 'limit_reached') setError(`最多同时打开 ${MAX_WORKSPACE_TABS} 个连接页签，请先关闭一个页签。`)
  }

  const closeConnectionTab = (connectionId: string): void => {
    const remainingDisplayed = displayedIds.filter((id) => id !== connectionId)
    const closedIndex = displayedIds.indexOf(connectionId)
    setClosedTabIds((current) => {
      const next = new Set(current)
      next.add(connectionId)
      return next
    })
    setPrompts((current) => current.filter((item) => item.connectionId !== connectionId))
    setTabs((current) => {
      const closed = closeTab(current, connectionId)
      if (current.activeTabId !== connectionId) return closed
      const nextActiveId = remainingDisplayed[closedIndex] ?? remainingDisplayed[remainingDisplayed.length - 1] ?? null
      const openTabs = nextActiveId !== null && !closed.openTabs.includes(nextActiveId)
        ? [...closed.openTabs, nextActiveId]
        : closed.openTabs
      return { openTabs, activeTabId: nextActiveId }
    })
    void action(async () => {
      const api = desktopApi()
      if (typeof api.closeInstanceView === 'function') await api.closeInstanceView(connectionId)
    })
  }

  const processBackgroundPrompt = (prompt: ShellInteractionPrompt): void => {
    exitImmersive()
    setQueueEngaged(true)
    setChosenPromptId(prompt.promptId)
    activateWorkspaceTab(prompt.connectionId)
  }

  const hibernateSelected = (): void => {
    if (selected === undefined) return
    const id = selected.profile.connectionId
    if (!window.confirm('休眠会销毁本地页面并可能丢失未提交草稿；SSH 隧道和远端任务会继续运行。确定休眠吗？')) return
    void action(async () => {
      const api = desktopApi()
      if (typeof api.hibernateView === 'function') await api.hibernateView(id)
    })
  }

  const wakeSelected = (): void => {
    if (selected === undefined) return
    const id = selected.profile.connectionId
    void action(async () => {
      const api = desktopApi()
      if (typeof api.wakeView === 'function') await api.wakeView(id)
    })
  }

  const updateAutoHibernation = async (timeoutMs: number): Promise<void> => {
    const api = desktopApi()
    if (typeof api.setAutoHibernationTimeout !== 'function') return
    try {
      setAutoHibernationTimeout(await api.setAutoHibernationTimeout(timeoutMs))
      setError(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'settings_save_failed')
    }
  }

  const toggleBatchSelection = (connectionId: string): void => {
    setBatchSelected((current) => {
      const next = new Set(current)
      if (next.has(connectionId)) next.delete(connectionId)
      else next.add(connectionId)
      return next
    })
  }

  const applyBatchResults = (title: string, results: BatchConnectionResult[]): void => {
    const failures: BatchFailureItem[] = results
      .filter((result) => !result.ok)
      .map((result) => ({
        connectionId: result.connectionId,
        label: connections.find((item) => item.profile.connectionId === result.connectionId)?.profile.displayName ?? result.connectionId,
        errorCode: result.errorCode ?? 'connection_action_failed',
      }))
    if (failures.length > 0) {
      setBatchFailures({ title, total: results.length, items: failures })
      setBatchNotice(undefined)
    } else {
      setBatchFailures(null)
      setBatchNotice(results.length === 0 ? '当前没有已打开的实例可重连' : `${title}完成：共 ${results.length} 项`)
    }
  }

  const runSelected = async (operation: 'disconnect' | 'reconnect'): Promise<void> => {
    if (batchBusy !== null) return
    const ids = filteredItems.map(({ profile }) => profile.connectionId).filter((id) => batchSelected.has(id))
    if (ids.length === 0) return
    if (operation === 'reconnect' && !window.confirm(`重连所选的 ${ids.length} 个实例会重建页面，可能丢失未发送草稿。确定继续吗？`)) return
    setBatchBusy(operation)
    setError(undefined)
    setBatchFailures(null)
    setBatchNotice(undefined)
    try {
      const results = operation === 'disconnect' ? await desktopApi().disconnectMany(ids) : await desktopApi().reconnectMany(ids)
      applyBatchResults(operation === 'disconnect' ? '批量断开' : '批量重连', results)
      if (results.length === ids.length && results.every((result) => result.ok)) setSelecting(false)
      setBatchSelected((current) => {
        const next = new Set(current)
        for (const result of results) if (result.ok) next.delete(result.connectionId)
        return next
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'connection_action_failed')
    } finally {
      setBatchBusy(null)
    }
  }

  const runReconnectAll = async (): Promise<void> => {
    if (batchBusy !== null) return
    const confirmed = window.confirm('全部重连将重新连接所有已打开实例（包含已连接和失败实例），会重建实例页面并可能丢失页面内未发送草稿，但不会先断开全部监听，也不会停止远端任务。确定继续吗？')
    if (!confirmed) return
    setBatchBusy('reconnect')
    setError(undefined)
    setBatchFailures(null)
    setBatchNotice(undefined)
    try {
      const results = await desktopApi().reconnectAll()
      applyBatchResults('全部重连', results)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'connection_action_failed')
    } finally {
      setBatchBusy(null)
    }
  }

  const exportProfiles = async (): Promise<void> => {
    const exported = await desktopApi().exportConnectionProfiles()
    if (!exported.canceled) setBatchNotice(`已导出 ${exported.count} 个实例：${exported.path}`)
  }

  const dismissPrompt = (promptId: string): void => {
    setQueueEngaged(true)
    setChosenPromptId((current) => current === promptId ? null : current)
    setPrompts((current) => current.filter((item) => item.promptId !== promptId))
  }

  const promptModal = modalPrompt !== undefined ? (
    <>
      <InteractionDialog
        key={modalPrompt.promptId}
        prompt={modalPrompt}
        instanceName={connections.find((item) => item.profile.connectionId === modalPrompt.connectionId)?.profile.displayName}
        onClose={() => dismissPrompt(modalPrompt.promptId)}
        onError={setError}
      />
      {prompts.length > 1 && <div className="prompt-queue-hint" role="status">还有 {prompts.length - 1} 个确认请求待处理</div>}
    </>
  ) : null

  if (immersive) {
    return (
      <>
        <div
          className="immersive-chrome"
          onMouseEnter={() => { immersiveHover.current = true; setImmersiveControls('expanded') }}
          onMouseLeave={() => { immersiveHover.current = false; if (backgroundPrompt === undefined) setImmersiveControls('collapsed') }}
        >
          {immersiveControls === 'expanded' ? (
            <div className="immersive-control-bar">
              <span className="instance-dot" style={{ backgroundColor: resolveProfileColor(selected.profile.color) }} />
              <span className="immersive-instance">{selected.profile.displayName}</span>
              <span className="immersive-status">{phaseLabels[selected.runtime.phase]}</span>
              {backgroundPromptProfile !== undefined && backgroundPrompt !== undefined && (
                <button type="button" className="immersive-alert" onClick={() => processBackgroundPrompt(backgroundPrompt)}>处理 {backgroundPromptProfile.displayName}</button>
              )}
              <span className="immersive-shortcut">⇧⌘Enter</span>
              <button type="button" className="immersive-exit" onClick={exitImmersive}>退出沉浸</button>
            </div>
          ) : <div className="immersive-hotstrip" aria-hidden="true" />}
        </div>
        {promptModal}
      </>
    )
  }

  const firstConnection = connections[0]

  return (
    <div className={`app-shell ${rail ? 'sidebar-rail' : ''}`} style={{ '--sidebar-width': `${width}px` } as React.CSSProperties}>
      <aside className={`sidebar ${sidebarMode === 'rail' ? 'rail' : ''}`} inert={overlayOpen ? true : undefined}>
        <div className="brand">
          <img className="brand-mark" src={theme === 'dark' ? brandDark : brandLight} alt="" draggable={false} />
          {rail ? (
            <button type="button" className="button rail-add" aria-label="添加 DSH" title="添加 DSH" onClick={() => openEditor('new')}>＋</button>
          ) : (
            <>
              <strong>DSH</strong>
              {!selecting && (
                <>
                  <SidebarPopover {...panelProps} panel="add" label="添加或导入 DSH" trigger={<><span aria-hidden="true">＋</span>添加</>}>
                    <button type="button" onClick={() => openEditor('new')}>手动添加 DSH</button>
                    <div className="instance-menu-separator" role="separator" />
                    <button type="button" onClick={openSshConfig}>导入 SSH Config</button>
                    <button type="button" onClick={openProfileImport}>导入配置包</button>
                  </SidebarPopover>
                  <SidebarPopover {...panelProps} panel="more" label="更多操作" trigger="⋯">
                    <button type="button" disabled={batchBusy !== null} onClick={() => void runReconnectAll()}>全部重连</button>
                    <button type="button" onClick={() => void action(exportProfiles)}>导出配置</button>
                  </SidebarPopover>
                </>
              )}
            </>
          )}
        </div>
        <div className="sidebar-search">
          <input
            type="search"
            aria-label="搜索实例"
            title="搜索名称、分组、SSH 目标或端口"
            value={query}
            disabled={selecting && batchBusy !== null}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索连接"
          />
        </div>
        {selecting ? (
          <div className="batch-meta">
            <button
              type="button"
              className="link-button"
              disabled={filteredItems.length === 0 || batchBusy !== null}
              onClick={() => setBatchSelected(batchSelected.size === filteredItems.length
                ? new Set()
                : new Set(filteredItems.map((item) => item.profile.connectionId)))}
            >{batchSelected.size > 0 && batchSelected.size === filteredItems.length ? '清空' : '全选'}</button>
            <span aria-live="polite">{batchBusy !== null ? '批量处理中…' : `已选 ${batchSelected.size} 项`}</span>
            <button type="button" className="link-button" disabled={batchBusy !== null} onClick={endSelection}>取消</button>
          </div>
        ) : (
          <div className="catalog-filter" role="group" aria-label="收藏筛选">
            <button type="button" aria-pressed={!favoriteOnly} onClick={() => setFavoriteOnly(false)}>
              全部 <span aria-hidden="true">{connections.length}</span>
            </button>
            <button type="button" aria-pressed={favoriteOnly} onClick={() => setFavoriteOnly(true)}>
              收藏 <span aria-hidden="true">{connections.filter((item) => item.profile.favorite).length}</span>
            </button>
            <button type="button" disabled={batchBusy !== null || !filteredItems.length} onClick={() => setSelecting(true)}>
              {batchBusy === 'reconnect' ? '重连中…' : '选择'}
            </button>
          </div>
        )}
        {batchFailures !== null && (
          <div className="batch-failures" role="alert">
            <div className="batch-failures-head">
              <strong>{batchFailures.title}：{batchFailures.items.length}/{batchFailures.total} 项失败</strong>
              <button type="button" className="icon-button" aria-label="关闭失败提示" onClick={() => setBatchFailures(null)}>×</button>
            </div>
            <ul>
              {batchFailures.items.map((failure) => <li key={failure.connectionId}>{failure.label}：{failure.errorCode}</li>)}
            </ul>
          </div>
        )}
        {batchFailures === null && batchNotice !== undefined && (
          <div className="batch-notice" role="status">
            <span>{batchNotice}</span>
            <button type="button" className="icon-button" aria-label="关闭操作提示" onClick={() => setBatchNotice(undefined)}>×</button>
          </div>
        )}
        <nav className="instance-catalog" aria-label="DSH 实例">
          {groupSections.map((section) => {
            const collapsed = canCollapse && collapsedGroups.has(section.key)
            const heading = <><span>{section.label}</span><span>{section.items.length}</span></>
            return (
              <div
                key={section.key}
                role="group"
                aria-label={`分组 ${section.label}`}
                className={`instance-group ${dropTargetKey === section.key ? 'drop-target' : ''}`}
                onDragOver={(event) => {
                  if (draggingId === null) return
                  event.preventDefault()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                  setDropTargetKey(section.key)
                }}
                onDrop={(event) => dropOnGroup(event, section.group)}
              >
                {canCollapse && section.items.length > 0 ? (
                  <button
                    type="button"
                    className="group-header"
                    aria-label={`${section.label}，${section.items.length} 个实例`}
                    aria-expanded={!collapsed}
                    onClick={() => setCollapsedGroups((current) => {
                      const next = new Set(current)
                      if (collapsed) next.delete(section.key)
                      else next.add(section.key)
                      return next
                    })}
                  >{heading}</button>
                ) : <div className="group-header">{heading}</div>}
                {!collapsed && section.items.map((item) => {
                  const { profile, runtime } = item
                  const id = profile.connectionId
                  const checked = batchSelected.has(id)
                  const isSelected = selecting ? checked : activeId === id
                  return (
                    <div
                      key={id}
                      className={`instance-row ${isSelected ? 'selected' : ''} ${draggingId === id ? 'dragging' : ''}`}
                      draggable={!selecting && !rail}
                      onDragStart={(event) => {
                        setDraggingId(id)
                        if (event.dataTransfer) {
                          event.dataTransfer.effectAllowed = 'move'
                          event.dataTransfer.setData('text/plain', id)
                        }
                      }}
                      onDragEnd={() => { setDraggingId(null); setDropTargetKey(null) }}
                    >
                      {selecting && (
                        <input
                          type="checkbox"
                          aria-label={`选择 ${profile.displayName}`}
                          checked={checked}
                          disabled={batchBusy !== null}
                          onChange={() => toggleBatchSelection(id)}
                        />
                      )}
                      <button
                        type="button"
                        className="instance-item"
                        aria-label={`${profile.displayName} · ${hostSummary(profile)} · ${phaseLabels[runtime.phase]}`}
                        aria-current={!selecting && isSelected ? 'page' : undefined}
                        aria-pressed={selecting ? checked : undefined}
                        disabled={selecting && batchBusy !== null}
                        title={`${profile.displayName}\n${hostSummary(profile)}\n${phaseLabels[runtime.phase]}`}
                        onClick={() => selecting ? toggleBatchSelection(id) : openInstance(id)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          if (!selecting) openInstanceMenu(profile, event.clientX, event.clientY)
                        }}
                      >
                        <span className="instance-dot" style={{ backgroundColor: resolveProfileColor(profile.color) }} />
                        <span className="instance-avatar" style={{ backgroundColor: resolveProfileColor(profile.color), color: profileColorTextColor(resolveProfileColor(profile.color)) }}>{avatarLetter(profile)}<span className={`status-dot ${runtime.phase}`} /></span>
                        <span className="instance-copy">
                          <span className="instance-heading">
                            <strong>{profile.displayName}</strong>
                            <span className={`instance-phase ${runtime.phase}`}><span className={`status-dot ${runtime.phase}`} />{phaseLabels[runtime.phase]}</span>
                          </span>
                          <small className="instance-endpoint"><span>{profile.ssh.target}</span>:{profile.remote.port}</small>
                        </span>
                      </button>
                      {!selecting && !rail && (
                        <div className="instance-row-actions">
                          <button
                            type="button"
                            className={`favorite-button ${profile.favorite ? 'active' : ''}`}
                            aria-label={profile.favorite ? `取消收藏 ${profile.displayName}` : `收藏 ${profile.displayName}`}
                            aria-pressed={profile.favorite}
                            onClick={() => toggleFavorite(item)}
                          >{profile.favorite ? '★' : '☆'}</button>
                          <button
                            type="button"
                            className="instance-menu-button"
                            aria-label={`管理实例 ${profile.displayName}`}
                            title="编辑或删除实例"
                            onClick={(event) => openInstanceMenuFrom(profile, event.currentTarget)}
                          >⋯</button>
                        </div>
                      )}
                    </div>
                  )
                })}
                {section.items.length === 0 && <p className="group-drop-hint">拖到这里移出分组</p>}
              </div>
            )
          })}
          {filteredItems.length === 0 && (
            <p className="sidebar-empty">{query.trim() !== '' ? '没有匹配的实例' : favoriteOnly ? '暂无收藏' : '暂无实例'}</p>
          )}
        </nav>
        {selecting ? (
          <div className="batch-actions">
            <button type="button" className="button secondary" disabled={batchSelected.size === 0 || batchBusy !== null} onClick={() => void runSelected('disconnect')}>批量断开</button>
            <button
              type="button"
              className="button secondary"
              disabled={batchSelected.size === 0 || batchBusy !== null || filteredItems.some((item) => batchSelected.has(item.profile.connectionId) && !isConnectionOpen(item.runtime))}
              title="仅支持重连已打开的实例（包括连接失败的实例）"
              onClick={() => void runSelected('reconnect')}
            >重连所选</button>
          </div>
        ) : !rail && (
          <div className="sidebar-footer">
            <SidebarPopover {...panelProps} panel="info" label="独立 SSH 直连" trigger={<>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="M9 15l6-6m-5-2 2-2a5 5 0 017 7l-2 2m-3 3-2 2a5 5 0 01-7-7l2-2" />
              </svg>独立 SSH 直连
            </>}>
              <p>通过 SSH 直接连接桌面，不经过中心服务，也不继承 Connect 授权。</p>
            </SidebarPopover>
            <SidebarPopover {...panelProps} panel="theme" label="外观设置" trigger={
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
                <path d="m10 2-.6 2.5L7 6 4.5 5.3 2.4 9l2 1.8v2.4l-2 1.8 2.1 3.7L7 18l2.4 1.5L10 22h4l.6-2.5L17 18l2.5.7 2.1-3.7-2-1.8v-2.4l2-1.8-2.1-3.7L17 6l-2.4-1.5L14 2z" />
                <circle cx="12" cy="12" r="3.5" />
              </svg>
            }>
              {THEME_OPTIONS.map(([value, label]) => (
                <button key={value} type="button" aria-pressed={themePreference === value} onClick={() => setThemePreference(value)}>{label}</button>
              ))}
            </SidebarPopover>
          </div>
        )}
        {!rail && <SidebarResizeHandle width={width} onChange={setWidth} />}
      </aside>
      <main className="main-area" inert={overlayOpen ? true : undefined}>
        <header className="topbar">
          <div className="topbar-leading">
            <button
              type="button"
              className="icon-button"
              onClick={() => setSidebarMode((current) => current === 'expanded' ? 'rail' : 'expanded')}
              aria-expanded={!rail}
              aria-label={rail ? '展开实例栏' : '收起实例栏'}
              title={`${rail ? '展开' : '收起'}实例栏 (⇧⌘\\)`}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="1" y="2" width="14" height="12" rx="2.25" />
                <path d="M5.5 2v12" />
                <path d={rail ? 'M9.25 6l2 2-2 2' : 'M11.25 6l-2 2 2 2'} />
              </svg>
            </button>
            <div className="topbar-identity">
              {headerIdentity !== undefined && <span className="instance-dot" style={{ backgroundColor: resolveProfileColor(headerIdentity.profile.color) }} />}
              <div>
                <span className="eyebrow">WORKSPACE</span>
                <h1>{headerIdentity?.profile.displayName ?? '连接你的 DSH'}</h1>
                {headerIdentity !== undefined && <small>{liveEndpointProfile(headerIdentity).ssh.target} · {headerIdentity.runtime.localOrigin}</small>}
              </div>
            </div>
          </div>
          <div className="topbar-actions">
            {backgroundPromptProfile !== undefined && backgroundPrompt !== undefined && (
              <button type="button" className="pending-prompts" onClick={() => processBackgroundPrompt(backgroundPrompt)}>{backgroundPromptProfile.displayName} 需要确认</button>
            )}
            {headerIdentity !== undefined && (
              <div className="runtime-badges">
                <span className={`phase-badge ${headerIdentity.runtime.phase}`}><span />{phaseLabels[headerIdentity.runtime.phase]}</span>
                <span className={`view-badge ${headerIdentity.runtime.viewState ?? 'none'}`}>{viewStateLabels[headerIdentity.runtime.viewState ?? 'none']}</span>
              </div>
            )}
            {selected !== undefined && (
              <button
                type="button"
                className="icon-button"
                aria-label={`管理实例 ${selected.profile.displayName}`}
                title="编辑或删除当前实例"
                onClick={(event) => openInstanceMenuFrom(selected.profile, event.currentTarget)}
              >⋯</button>
            )}
            <button type="button" className="icon-button" onClick={toggleImmersive} disabled={!canImmerse} aria-label="进入沉浸模式" title={canImmerse ? '进入沉浸模式 (⇧⌘Enter)' : '连接 DSH 后可进入沉浸模式'}>⛶</button>
            <button
              type="button"
              className="button secondary new-window-button"
              onClick={() => {
                void action(async () => {
                  const api = desktopApi()
                  if (typeof api.openWindow === 'function') await api.openWindow(null)
                })
              }}
            >新建窗口</button>
          </div>
        </header>
        <div className="connection-tabs tab-strip" role="group" aria-label="已打开实例标签">
          <div className="tab-list" role="tablist" aria-label="DSH 连接页签">
            {displayedConnections.length === 0 && <span className="tab-strip-empty">暂无已打开标签 · 点击左侧实例即可打开</span>}
            {displayedConnections.map(({ profile, runtime }) => (
              <div
                key={profile.connectionId}
                className={`connection-tab tab-chip ${activeId === profile.connectionId ? 'active' : ''}`}
                role="tab"
                tabIndex={0}
                aria-selected={activeId === profile.connectionId}
                title={`${profile.displayName}\n${hostSummary(profile)}\n${phaseLabels[runtime.phase]}`}
                onClick={() => activateWorkspaceTab(profile.connectionId)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  activateWorkspaceTab(profile.connectionId)
                }}
              >
                <span className="tab-color" style={{ backgroundColor: resolveProfileColor(profile.color) }} />
                <span className="tab-name">{profile.displayName}</span>
                <span className={`status-dot ${runtime.phase}`} title={phaseLabels[runtime.phase]} />
                <span className="tab-phase">{phaseLabels[runtime.phase]}</span>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`关闭标签 ${profile.displayName}`}
                  title="关闭页签并断开（不会停止远端 DSH 或 Agent）"
                  onClick={(event) => { event.stopPropagation(); void closeConnectionTab(profile.connectionId) }}
                >×</button>
                {/* Accessible-name alias for the workspace-tabs close contract; visually hidden, single visible × above. */}
                <button
                  type="button"
                  className="tab-close sr-only-close"
                  tabIndex={-1}
                  aria-label={`关闭 ${profile.displayName} 页签并断开`}
                  onClick={(event) => { event.stopPropagation(); void closeConnectionTab(profile.connectionId) }}
                >×</button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="icon-button tab-open-button"
            onClick={() => openSwitcher('picker')}
            aria-label="打开实例"
            title={displayedIds.length >= MAX_WORKSPACE_TABS ? `最多打开 ${MAX_WORKSPACE_TABS} 个页签` : '打开实例'}
          >＋</button>
        </div>
        {error !== undefined && <div className="error-banner global" role="alert">{error}<button type="button" aria-label="关闭错误提示" onClick={() => setError(undefined)}>×</button></div>}
        <section className="workspace" ref={workspaceRef}>
          {loading ? <div className="empty-state"><span className="loading-ring" /><p>正在读取本地实例…</p></div> : selected === undefined ? (
            <div className="empty-state">
              <div className="empty-illustration"><span>⌘</span></div><span className="eyebrow">MULTI-INSTANCE WORKSPACE</span>
              <h2>{connections.length === 0 ? '一个窗口，分清并连接所有 DSH。' : '打开一个 DSH 连接页签。'}</h2>
              <p>{connections.length === 0 ? '保存 SSH 连接，建立固定回环隧道，并在独立 Web 分区中打开远端 DSH。' : '从已保存实例中打开连接；切换页签不会断开其他实例。'}</p>
              <div className="empty-actions">
                {firstConnection !== undefined && <button type="button" className="button primary" onClick={() => openInstance(firstConnection.profile.connectionId)}>打开第一个实例</button>}
                {connections.length > 0 && <button type="button" className="button secondary" onClick={() => openSwitcher('picker')}>选择实例</button>}
                {connections.length === 0 && <button type="button" className="button secondary" onClick={openSshConfig}>导入 SSH Config</button>}
                <button type="button" className={`button ${connections.length === 0 ? 'primary' : 'secondary'}`} onClick={() => openEditor('new')}>{connections.length === 0 ? '添加你的第一套 DSH' : '添加 DSH'}</button>
              </div>
              <div className="prerequisites"><span>需要远端已运行 DSH Web</span><span>默认端口 3080</span><span>不会自动执行远端命令</span></div>
            </div>
          ) : (
            <div className="connection-stage">
              <div className="identity-card"><span className="large-instance-dot" style={{ backgroundColor: resolveProfileColor(selected.profile.color) }} /><div><span className="eyebrow">当前实例</span><h2>{selected.profile.displayName}</h2><p>{liveEndpointProfile(selected).ssh.user === undefined ? '' : `${liveEndpointProfile(selected).ssh.user}@`}{liveEndpointProfile(selected).ssh.target} <span>→</span> {selected.runtime.localOrigin}{normalizedGroup(selected.profile.group) !== undefined ? ` · ${normalizedGroup(selected.profile.group)}` : ''}</p></div><span className="origin-chip">{selected.runtime.localOrigin}</span></div>
              {selected.needsReconnectForProfile && selected.runtimeProfile !== undefined && (
                <div className="hibernation-banner import-pending-banner" role="status">
                  <strong>已导入新配置（未自动重连）</strong>
                  <p>当前 SSH 隧道仍连接原目标 {selected.runtimeProfile.ssh.target}（远端 :{selected.runtimeProfile.remote.port}，本地 {selected.runtime.localOrigin}）；已保存的新目标为 {selected.profile.ssh.target}（远端 :{selected.profile.remote.port}）。配置包导入不会自动连接或重连；请手动「断开连接」后再「连接 DSH」以应用新目标。</p>
                </div>
              )}
              {selected.runtime.viewState === 'hibernated' && <div className="hibernation-banner"><strong>本地页面已休眠</strong><p>页面已销毁以释放资源；SSH 隧道和远端任务继续运行。唤醒会重新加载页面，未提交草稿不会保留。</p></div>}
              {selected.runtime.lastError !== undefined && <div className="error-banner"><strong>{selected.runtime.lastError.code}</strong><span>{selected.runtime.lastError.message}</span></div>}
              <div className="stage-actions">
                {['ready', 'degraded'].includes(selected.runtime.phase) ? <button type="button" className="button secondary" onClick={() => void action(() => desktopApi().disconnect(selected.profile.connectionId))}>断开连接（保留页签）</button> : <button type="button" className="button primary" onClick={() => void action(() => desktopApi().connect(selected.profile.connectionId))}>{selected.runtime.phase === 'disconnected' || selected.runtime.phase === 'error' ? '连接 DSH' : '正在连接…'}</button>}
                <button type="button" className="button secondary" onClick={() => toggleFavorite(selected)}>{selected.profile.favorite ? '取消收藏' : '收藏实例'}</button>
                {selected.runtime.viewState === 'active' && ['ready', 'degraded'].includes(selected.runtime.phase) && <button type="button" className="button secondary" title="保留 SSH、登录状态和页面数据；未提交草稿可能丢失" onClick={() => void action(() => desktopApi().reloadView(selected.profile.connectionId))}>重新加载页面</button>}
                {selected.runtime.viewState === 'active' && ['ready', 'degraded'].includes(selected.runtime.phase) && <button type="button" className="button secondary" onClick={hibernateSelected}>休眠页面</button>}
                {['hibernated', 'none'].includes(selected.runtime.viewState ?? 'none') && ['ready', 'degraded'].includes(selected.runtime.phase) && <button type="button" className="button secondary" onClick={wakeSelected}>唤醒页面</button>}
                <button type="button" className="button secondary" onClick={() => openEditor(selected.profile)}>实例设置</button>
                <button type="button" className="button danger" onClick={() => openDeleteConfirmation(selected.profile)}>删除</button>
              </div>
              <label className="auto-hibernate-setting">后台自动休眠<select aria-label="后台自动休眠" value={autoHibernationTimeout} onChange={(event) => void updateAutoHibernation(Number(event.target.value))}><option value={0}>关闭</option><option value={300000}>5 分钟不可见</option><option value={900000}>15 分钟不可见</option><option value={1800000}>30 分钟不可见</option></select></label>
              <div className="stage-explainer"><div><span>01</span><strong>严格 SSH 主机验证</strong><p>首次指纹需确认，密钥变化失败关闭。</p></div><div><span>02</span><strong>固定本地 Origin</strong><p>重连不换端口，避免 Cookie 与站点数据错位。</p></div><div><span>03</span><strong>独立 Web 会话分区</strong><p>实例之间不共享登录状态或本地存储。</p></div></div>
            </div>
          )}
        </section>
        <footer className="statusbar"><span><i className="status-dot ready" /> 本地连接层</span><span>Cmd/Ctrl+K 切换 · Cmd/Ctrl+1…9 页签 · 远端任务不会因本地断开而停止</span><span className="build-label">v1.1 P1</span></footer>
      </main>
      {editing !== null && (
        <div className="modal-layer" hidden={modalPrompt !== undefined} inert={modalPrompt !== undefined ? true : undefined}>
          <ProfileForm
            key={editing === 'new' ? 'new' : `${editing.connectionId}:${editing.profileRevision}:${editing.updatedAt}`}
            initial={editing === 'new' ? undefined : editing}
            runtime={editingRuntime}
            cancelHandlerRef={profileFormCancelRef}
            onCancel={() => setEditing(null)}
            onReload={async () => {
              if (editing === 'new') return
              const items = await refresh()
              const latest = items.find((item) => item.profile.connectionId === editing.connectionId)?.profile
              if (latest === undefined) throw new Error('profile_not_found')
              setEditing(latest)
            }}
            onSaved={async (saved) => {
              const wasNew = editing === 'new'
              setEditing(null)
              await refresh()
              if (wasNew) activateWorkspaceTab(saved.connectionId)
            }}
          />
        </div>
      )}
      {sshConfigOpen && (
        <div className="modal-layer" hidden={modalPrompt !== undefined}>
          <SshConfigDialog onCancel={() => setSshConfigOpen(false)} onSaved={async () => { await refresh() }} />
        </div>
      )}
      {profileImportOpen && (
        <div ref={profileImportLayerRef} className="modal-layer" hidden={modalPrompt !== undefined}>
          <ProfileTransferDialog onCancel={() => setProfileImportOpen(false)} onSaved={async () => { await refresh() }} />
        </div>
      )}
      <div className="modal-layer" hidden={modalPrompt !== undefined} inert={modalPrompt !== undefined ? true : undefined}>
        {actionMenu !== null && (
          <InstanceActionMenu
            state={actionMenu}
            canReload={connections.some((item) =>
              item.profile.connectionId === actionMenu.profile.connectionId &&
              item.runtime.viewState === 'active' && ['ready', 'degraded'].includes(item.runtime.phase)
            )}
            onClose={() => setActionMenu(null)}
            onReload={(profile) => {
              setActionMenu(null)
              void action(() => desktopApi().reloadView(profile.connectionId))
            }}
            onEdit={(profile) => openEditor(profile)}
            onDelete={(profile) => openDeleteConfirmation(profile)}
          />
        )}
        {deleteTarget !== null && (
          <DeleteInstanceDialog
            profile={deleteTarget}
            busy={deleting}
            error={deleteError}
            onCancel={() => { if (!deleting) setDeleteTarget(null) }}
            onConfirm={() => void confirmDelete()}
          />
        )}
      </div>
      {switcherOpen && (
        <div className="modal-layer" hidden={modalPrompt !== undefined}>
          <SwitcherDialog
            connections={connections}
            variant={switcherVariant}
            openTabIds={displayedIds}
            onClose={() => setSwitcherOpen(false)}
            onOpenInstance={(connectionId) => { setSwitcherOpen(false); openInstance(connectionId) }}
          />
        </div>
      )}
      {promptModal}
    </div>
  )
}
