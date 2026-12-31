import type { ColorTheme } from "./derive"

let themes: readonly ColorTheme[] = []
let loading: Promise<readonly ColorTheme[]> | null = null

export const rexThemes = (): readonly ColorTheme[] => themes

export function loadRex(): Promise<readonly ColorTheme[]> {
  loading ??= import("./rex-themes").then((m) => {
    themes = m.REX_THEMES
    return themes
  })
  return loading
}
