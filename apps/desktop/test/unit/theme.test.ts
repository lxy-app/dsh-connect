// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import {
  THEME_PREFERENCE_KEY,
  applyTheme,
  isThemePreference,
  readThemePreference,
  resolveTheme,
  systemPrefersDark,
  writeThemePreference,
} from '../../src/renderer/theme.js'

afterEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

describe('theme preference', () => {
  it('accepts only system, light and dark', () => {
    expect(isThemePreference('system')).toBe(true)
    expect(isThemePreference('light')).toBe(true)
    expect(isThemePreference('dark')).toBe(true)
    expect(isThemePreference('Dark')).toBe(false)
    expect(isThemePreference(null)).toBe(false)
  })

  it('resolves system against the OS appearance and honours explicit choices', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
  })

  it('persists and reads the preference, falling back to system for missing or invalid values', () => {
    expect(readThemePreference()).toBe('system')
    writeThemePreference('light')
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBe('"light"')
    expect(readThemePreference()).toBe('light')
    window.localStorage.setItem(THEME_PREFERENCE_KEY, '"purple"')
    expect(readThemePreference()).toBe('system')
    window.localStorage.setItem(THEME_PREFERENCE_KEY, '{')
    expect(readThemePreference()).toBe('system')
  })

  it('applies the resolved theme to the document element', () => {
    applyTheme('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    applyTheme('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(typeof systemPrefersDark()).toBe('boolean')
  })
})
