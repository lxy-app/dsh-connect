import { useLayoutEffect, useRef, type ReactNode } from 'react'

export type SidebarPanel = 'add' | 'more' | 'theme' | 'info'

export function SidebarPopover({ panel, current, onChange, label, trigger, children }: {
  panel: SidebarPanel
  current: SidebarPanel | null
  onChange: (value: SidebarPanel | null) => void
  label: string
  trigger: ReactNode
  children: ReactNode
}) {
  const button = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const open = panel === current
  useLayoutEffect(() => {
    if (open) content.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [open])

  return (
    <div
      className={`sidebar-popover sidebar-${panel}`}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) onChange(null)
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation()
          button.current?.focus()
          onChange(null)
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className={panel === 'add' || panel === 'info' ? 'button' : 'icon-button'}
        aria-label={label}
        title={label}
        aria-expanded={open}
        onClick={() => onChange(open ? null : panel)}
      >{trigger}</button>
      {open && (
        <div
          ref={content}
          className="sidebar-popup"
          role="group"
          aria-label={panel === 'theme' ? '外观主题' : label}
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('button')) {
              button.current?.focus()
              onChange(null)
            }
          }}
        >{children}</div>
      )}
    </div>
  )
}

export const DEFAULT_SIDEBAR_WIDTH = 300
const MIN_WIDTH = 280
const MAX_WIDTH = 320

export function sidebarWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(value)))
    : DEFAULT_SIDEBAR_WIDTH
}

export function SidebarResizeHandle({ width, onChange }: { width: number; onChange: (width: number) => void }) {
  const origin = useRef(0)
  return (
    <div
      role="separator"
      aria-label="调整实例栏宽度"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      tabIndex={0}
      className="sidebar-handle"
      onDoubleClick={() => onChange(DEFAULT_SIDEBAR_WIDTH)}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        origin.current = event.clientX - width
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) onChange(sidebarWidth(event.clientX - origin.current))
      }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          onChange(sidebarWidth(width + (event.key === 'ArrowLeft' ? -4 : 4)))
        }
      }}
    />
  )
}
