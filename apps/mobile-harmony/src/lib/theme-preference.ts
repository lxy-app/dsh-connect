export type ThemePreference = 'system' | 'light' | 'dark';
export type AppColorScheme = Exclude<ThemePreference, 'system'>;

export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';

export function parseThemePreference(value: string | null): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
    ? value
    : DEFAULT_THEME_PREFERENCE;
}

export function trackSystemColorScheme(
  preference: ThemePreference,
  candidate: 'light' | 'dark' | 'unspecified' | null | undefined,
  current: AppColorScheme | null,
): AppColorScheme | null {
  // While an app override is active, Appearance events describe that override,
  // not the system. Keep the last real system value for restoring "system".
  if (preference !== 'system') return current;
  return candidate === 'light' || candidate === 'dark' ? candidate : current;
}

export function resolveColorScheme(
  preference: ThemePreference,
  systemColorScheme: 'light' | 'dark' | null | undefined,
): AppColorScheme {
  if (preference !== 'system') return preference;
  return systemColorScheme === 'dark' ? 'dark' : 'light';
}
