/** Appearance preference: follow the OS, or pin the shell to light or dark. */
export type ThemePreference = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export const THEME_PREFERENCE_KEY = 'dshc.desktop.theme.v1'
const DARK_QUERY = '(prefers-color-scheme: dark)'

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === 'system') return systemPrefersDark ? 'dark' : 'light'
  return preference
}

export function readThemePreference(): ThemePreference {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(THEME_PREFERENCE_KEY) ?? 'null')
    return isThemePreference(value) ? value : 'system'
  } catch {
    return 'system'
  }
}

export function writeThemePreference(preference: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_PREFERENCE_KEY, JSON.stringify(preference))
  } catch {
    // A preference failure must not interrupt a live connection.
  }
}

export function systemPrefersDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
}

/** Notifies when the OS appearance changes; returns the unsubscribe function. */
export function subscribeSystemTheme(listener: (systemPrefersDark: boolean) => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined
  const query = window.matchMedia(DARK_QUERY)
  const onChange = (event: MediaQueryListEvent): void => listener(event.matches)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

/** styles.css keys both palettes off this attribute: `:root[data-theme="light"]`. */
export function applyTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme
}
