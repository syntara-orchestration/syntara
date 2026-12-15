import { describe, expect, it, vi } from 'vitest'

import { createMonacoSetTheme } from './shiki-monaco-theme'
import { SHIKI_THEME_DARK, SHIKI_THEME_LIGHT } from './shiki-theme'

describe('createMonacoSetTheme', () => {
  it.each([
    ['pf-v6-theme-dark', SHIKI_THEME_DARK],
    ['pf-v6-theme-light', SHIKI_THEME_LIGHT],
  ])('maps the PatternFly theme %s to its loaded Shiki theme', (patternFlyTheme, shikiTheme) => {
    const setShikiTheme = vi.fn<(themeName: string) => void>()
    const setMonacoTheme = vi.fn<(themeName: string) => void>()
    const setTheme = createMonacoSetTheme(setShikiTheme, setMonacoTheme, [SHIKI_THEME_DARK, SHIKI_THEME_LIGHT])

    setTheme(patternFlyTheme)

    expect(setShikiTheme).toHaveBeenCalledWith(shikiTheme)
    expect(setMonacoTheme).not.toHaveBeenCalled()
  })

  it('passes loaded Shiki themes through the Shiki setter', () => {
    const setShikiTheme = vi.fn<(themeName: string) => void>()
    const setMonacoTheme = vi.fn<(themeName: string) => void>()
    const setTheme = createMonacoSetTheme(setShikiTheme, setMonacoTheme, [SHIKI_THEME_DARK, SHIKI_THEME_LIGHT])

    setTheme(SHIKI_THEME_DARK)

    expect(setShikiTheme).toHaveBeenCalledWith(SHIKI_THEME_DARK)
    expect(setMonacoTheme).not.toHaveBeenCalled()
  })

  it('keeps unknown Monaco themes on Monaco’s original setter', () => {
    const setShikiTheme = vi.fn<(themeName: string) => void>()
    const setMonacoTheme = vi.fn<(themeName: string) => void>()
    const setTheme = createMonacoSetTheme(setShikiTheme, setMonacoTheme, [SHIKI_THEME_DARK, SHIKI_THEME_LIGHT])

    setTheme('custom-monaco-theme')

    expect(setMonacoTheme).toHaveBeenCalledWith('custom-monaco-theme')
    expect(setShikiTheme).not.toHaveBeenCalled()
  })
})
