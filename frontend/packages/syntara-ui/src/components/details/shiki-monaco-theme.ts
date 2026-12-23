import { SHIKI_THEME_DARK, SHIKI_THEME_LIGHT } from './shiki-theme'

const patternFlyThemeAliases = new Map<string, string>([
  ['pf-v6-theme-dark', SHIKI_THEME_DARK],
  ['pf-v6-theme-light', SHIKI_THEME_LIGHT],
])

type SetTheme = (themeName: string) => void

/** Keeps Monaco theme names compatible with Shiki's global theme setter. */
export function createMonacoSetTheme(
  setShikiTheme: SetTheme,
  setMonacoTheme: SetTheme,
  loadedShikiThemes: readonly string[]
): SetTheme {
  const loadedThemes = new Set(loadedShikiThemes)

  return (themeName) => {
    const shikiThemeName = patternFlyThemeAliases.get(themeName) ?? themeName
    if (loadedThemes.has(shikiThemeName)) {
      setShikiTheme(shikiThemeName)
      return
    }

    setMonacoTheme(themeName)
  }
}
