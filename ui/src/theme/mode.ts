import type { Prefs } from "~/model"

export function showMode(mode: Prefs["theme"]): void {
  const root = document.documentElement
  if (mode === "system") delete root.dataset.theme
  else root.dataset.theme = mode
}
