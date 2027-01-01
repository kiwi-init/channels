const OLD_KEYS = [
  "kiwi:v2",
  "kiwi:v2:off",
  "mc.panes",
  "mc.hidden-places",
  "mc.sidebar-hidden",
  "mc.debug-options",
  "mc.back-dismissed",
  "mc.panel.width",
  "channels.panel.width",
  "channels.side.width",
  "kiwi.limit-shown",
  "mc.tint",
  "mc.accent",
  "ui.prefs.oled",
  "ui.prefs.cinder",
  "ui.prefs.channels-dark",
] as const

export function dropOldKeys(): void {
  try {
    for (const key of OLD_KEYS) localStorage.removeItem(key)
  } catch {
    // Storage is off: nothing old is in it.
  }
}
